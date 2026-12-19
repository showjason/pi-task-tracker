import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type Harness, createHarness, createLogger, createTreeSession } from "./helpers.ts"

type MockChildProcess = ChildProcess & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> }
type ChildScript = (child: MockChildProcess) => void

const SUCCESS_OUTPUT =
    JSON.stringify({
        type: "message_end",
        message: { role: "toolResult", toolName: "tracker_apply_summary", isError: false },
    }) + "\n"
const ERROR_OUTPUT = JSON.stringify({ role: "toolResult", toolName: "tracker_apply_summary", isError: true }) + "\n"

function createChild(): MockChildProcess {
    const child = new EventEmitter() as MockChildProcess
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() })
    return child
}

/** Finish the child right after the parent attached its listeners. */
function finishWith(code: number, output = "", errorOutput = ""): ChildScript {
    return (child) =>
        queueMicrotask(() => {
            child.stdout.emit("data", Buffer.from(output))
            child.stderr.emit("data", Buffer.from(errorOutput))
            child.emit("close", code, null)
        })
}

const hang: ChildScript = () => {}

describe("Summarizer", () => {
    let harness: Harness

    beforeEach(() => {
        harness = createHarness()
    })

    afterEach(() => {
        harness.cleanup()
        vi.useRealTimers()
        vi.doUnmock("node:child_process")
        vi.doUnmock("../src/gate.ts")
    })

    /** Load the real Summarizer with a scripted `pi` child process and start its consumer. */
    async function setup(
        scripts: ChildScript[],
        options: { useGate?: boolean; gateChecker?: () => Promise<boolean> } = {},
    ) {
        const children: MockChildProcess[] = []
        const spawn = vi.fn((_command: string, _args: string[], _options: unknown) => {
            const child = createChild()
            children.push(child)
            ;(scripts[children.length - 1] ?? hang)(child)
            return child as ChildProcess
        })
        vi.doMock("node:child_process", () => ({ spawn }))
        if (options.gateChecker !== undefined) vi.doMock("../src/gate.ts", () => ({ gateChecker: options.gateChecker }))
        const { Summarizer } = await import("../src/summary.ts")
        const tracker = await import("../src/tracker.ts")
        const jobQueue = new tracker.JobQueue()
        const summarizer = new Summarizer({
            summarizerProvider: "test-provider",
            summarizerModel: "test-model",
            jobQueue,
            taskManager: harness.taskManager,
            useGate: options.useGate ?? false,
        })
        summarizer.start()

        const tree = createTreeSession()
        const baseline = tree.user("start")
        harness.taskManager.createTask({ title: "deploy-api", goal: "ship it" })
        harness.taskManager.bindTask(
            { sessionId: tree.session.getSessionId(), title: "deploy-api" },
            { sessionFile: "/sessions/s1.jsonl", cwd: "/tmp", bindingBaselineEntryId: baseline },
        )
        tree.assistant("reply")

        /** Enqueue a job for the current leaf and resolve with the consumer's verdict. */
        const submit = (reason: "tree" | "turn" = "tree") => {
            const job = tracker.createSummaryJob(harness.taskManager, tree.session, reason)!
            const verdict = new Promise<boolean>((resolve) => (job.resolve = resolve))
            expect(jobQueue.enqueue(job)).toBe(true)
            return { job, verdict }
        }

        return {
            ...tree,
            ...tracker,
            summarizer,
            jobQueue,
            spawn,
            children,
            baseline,
            submit,
            watermark: () => harness.taskManager.getActiveBinding(tree.session.getSessionId())!.lastSummarizedEntryId,
            prepare: (reason: "shutdown" | "turn" = "shutdown") =>
                tracker.prepareSummaryJob(
                    harness.taskManager,
                    tracker.createSummaryJob(harness.taskManager, tree.session, reason)!,
                )!,
        }
    }

    describe("consumer", () => {
        it("runs the pi child with an isolated tool set", async () => {
            const ctx = await setup([finishWith(0, SUCCESS_OUTPUT)])

            const { verdict } = ctx.submit()

            await expect(verdict).resolves.toBe(true)
            expect(ctx.spawn).toHaveBeenCalledTimes(1)
            const [command, args, options] = ctx.spawn.mock.calls[0] as unknown as [
                string,
                string[],
                { shell: boolean },
            ]
            expect(command).toBe("pi")
            expect(options.shell).toBe(false)
            expect(args).toEqual(
                expect.arrayContaining(["--no-session", "--no-extensions", "--no-builtin-tools", "--print"]),
            )
            expect(args[args.indexOf("--tools") + 1]).toBe("tracker_apply_summary")
            expect(args[args.indexOf("--extension") + 1]).toMatch(/summary-update-tool\.ts$/)
            expect(args[args.indexOf("--provider") + 1]).toBe("test-provider")
            expect(args[args.indexOf("--model") + 1]).toBe("test-model")
        })

        it("sends the frozen CAS values, the goal, the current summary and the new messages in the prompt", async () => {
            const ctx = await setup([finishWith(0, SUCCESS_OUTPUT)])
            ctx.session.appendCustomEntry("note", {})
            ctx.user("follow-up")

            await ctx.submit().verdict

            const prompt = ctx.spawn.mock.calls[0]![1].at(-1)!
            const payloadText = prompt.slice(prompt.indexOf("\n\n") + 2)
            const payload = JSON.parse(payloadText) as { entries: unknown[] }
            expect(payload).toMatchObject({
                sessionId: ctx.session.getSessionId(),
                taskTitle: "deploy-api",
                goal: "ship it",
                expectedRevision: 1,
                lastSummarizedEntryId: ctx.baseline,
                endEntryId: ctx.session.getLeafId(),
                currentSummary: null,
            })
            expect(payload.entries).toEqual([
                { role: "assistant", text: "reply" },
                { role: "user", text: "follow-up" },
            ])
            expect(payloadText).toBe(JSON.stringify(payload))
        })

        it("reports failure for a non-zero exit and keeps serving later jobs", async () => {
            const ctx = await setup([finishWith(1, "", "boom"), finishWith(0, SUCCESS_OUTPUT)])

            const first = ctx.submit()
            await expect(first.verdict).resolves.toBe(false)
            ctx.user("more work")
            const second = ctx.submit()

            await expect(second.verdict).resolves.toBe(true)
            expect(ctx.spawn).toHaveBeenCalledTimes(2)
        })

        it("reports failure when the child exits without a successful update tool result", async () => {
            const ctx = await setup([finishWith(0, "not json\n{}\n")])

            await expect(ctx.submit().verdict).resolves.toBe(false)
        })

        it("reports failure when the update tool result is an error", async () => {
            const ctx = await setup([finishWith(0, ERROR_OUTPUT)])

            await expect(ctx.submit().verdict).resolves.toBe(false)
        })

        it("reports failure when the child cannot be started", async () => {
            const ctx = await setup([
                (child) => queueMicrotask(() => child.emit("error", new Error("spawn pi ENOENT"))),
            ])

            await expect(ctx.submit().verdict).resolves.toBe(false)
        })

        it("reports failure and keeps running when the job cannot be prepared", async () => {
            const ctx = await setup([finishWith(0, SUCCESS_OUTPUT)])
            const doomed = ctx.createSummaryJob(harness.taskManager, ctx.session, "tree")!
            const verdict = new Promise<boolean>((resolve) => (doomed.resolve = resolve))
            harness.taskManager.delTask({ title: "deploy-api" })
            ctx.jobQueue.enqueue(doomed)

            await expect(verdict).resolves.toBe(false)
            expect(ctx.spawn).not.toHaveBeenCalled()
        })

        it("fails a job that was aborted while it waited in the queue, without starting a child", async () => {
            const ctx = await setup([])
            const job = ctx.createSummaryJob(harness.taskManager, ctx.session, "tree")!
            job.signal = AbortSignal.abort()
            const verdict = new Promise<boolean>((resolve) => (job.resolve = resolve))

            ctx.jobQueue.enqueue(job)

            await expect(verdict).resolves.toBe(false)
            expect(ctx.spawn).not.toHaveBeenCalled()
        })

        it("completes without a child when an earlier job already covered the boundary", async () => {
            const ctx = await setup([])
            const end = ctx.session.getLeafId()!
            const job = ctx.createSummaryJob(harness.taskManager, ctx.session, "tree")!
            const verdict = new Promise<boolean>((resolve) => (job.resolve = resolve))
            harness.taskManager.applySummaryAndAdvanceWatermark({
                sessionId: job.sessionId,
                title: "deploy-api",
                expectedRevision: 1,
                expectedLastSummarizedEntryId: ctx.baseline,
                endEntryId: end,
                shouldUpdateTask: false,
                patch: {},
            })
            ctx.jobQueue.enqueue(job)

            await expect(verdict).resolves.toBe(true)
            expect(ctx.spawn).not.toHaveBeenCalled()
        })

        it("skips the child and advances the watermark when the gate rejects a turn job", async () => {
            const gateChecker = vi.fn().mockResolvedValue(false)
            const ctx = await setup([], { useGate: true, gateChecker })

            await expect(ctx.submit("turn").verdict).resolves.toBe(true)

            expect(gateChecker).toHaveBeenCalledTimes(1)
            expect(ctx.spawn).not.toHaveBeenCalled()
            expect(ctx.watermark()).toBe(ctx.session.getLeafId())
        })

        it("runs the child when the gate approves", async () => {
            const gateChecker = vi.fn().mockResolvedValue(true)
            const ctx = await setup([finishWith(0, SUCCESS_OUTPUT)], { useGate: true, gateChecker })

            await expect(ctx.submit("turn").verdict).resolves.toBe(true)

            expect(ctx.spawn).toHaveBeenCalledTimes(1)
        })

        it("does not consult the gate when it is disabled", async () => {
            const gateChecker = vi.fn().mockResolvedValue(false)
            const ctx = await setup([finishWith(0, SUCCESS_OUTPUT)], { useGate: false, gateChecker })

            await expect(ctx.submit("turn").verdict).resolves.toBe(true)

            expect(gateChecker).not.toHaveBeenCalled()
            expect(ctx.spawn).toHaveBeenCalledTimes(1)
        })
    })

    describe("runSummaryAgent", () => {
        it("kills a child that outlives the deadline and fails the run", async () => {
            vi.useFakeTimers()
            const ctx = await setup([hang])
            const run = ctx.summarizer.runSummaryAgent(ctx.prepare(), createLogger(), 1_000)
            const outcome = run.then(
                () => "resolved",
                (error: Error) => error.message,
            )

            await vi.advanceTimersByTimeAsync(999)
            expect(ctx.children[0]!.kill).not.toHaveBeenCalled()
            await vi.advanceTimersByTimeAsync(1)
            expect(ctx.children[0]!.kill).toHaveBeenCalledWith("SIGTERM")
            ctx.children[0]!.emit("close", null, "SIGTERM")

            await expect(outcome).resolves.toBe("Summary agent timed out")
        })

        it("does not start a child when the deadline is already over", async () => {
            const ctx = await setup([])

            await expect(ctx.summarizer.runSummaryAgent(ctx.prepare(), createLogger(), 0)).rejects.toThrow(
                "Summary deadline exceeded",
            )
            expect(ctx.spawn).not.toHaveBeenCalled()
        })

        it("kills the child when the job is aborted and fails the run", async () => {
            const ctx = await setup([hang])
            const controller = new AbortController()
            const prepared = { ...ctx.prepare(), signal: controller.signal }
            const run = ctx.summarizer.runSummaryAgent(prepared, createLogger())
            const outcome = run.then(
                () => "resolved",
                (error: Error) => error.message,
            )

            controller.abort()
            expect(ctx.children[0]!.kill).toHaveBeenCalledWith("SIGTERM")
            ctx.children[0]!.emit("close", null, "SIGTERM")

            await expect(outcome).resolves.toBe("Summary agent cancelled")
        })

        it("does not start a child for a job that is already aborted", async () => {
            const ctx = await setup([])
            const prepared = { ...ctx.prepare(), signal: AbortSignal.abort() }

            await expect(ctx.summarizer.runSummaryAgent(prepared, createLogger())).rejects.toThrow("Summary cancelled")
            expect(ctx.spawn).not.toHaveBeenCalled()
        })

        it("escalates cancellation from SIGTERM to SIGKILL after five seconds", async () => {
            vi.useFakeTimers()
            const ctx = await setup([hang])
            const completion = ctx.summarizer.runSummaryAgent(ctx.prepare(), createLogger())
            const outcome = completion.then(
                () => "resolved",
                (error: Error) => error.message,
            )

            ctx.summarizer.cancel()
            expect(ctx.children[0]!.kill).toHaveBeenCalledWith("SIGTERM")
            await vi.advanceTimersByTimeAsync(5_000)
            expect(ctx.children[0]!.kill).toHaveBeenCalledWith("SIGKILL")
            ctx.children[0]!.emit("close", 1, "SIGKILL")

            await expect(outcome).resolves.toContain("Summary agent exited with 1")
        })
    })

    describe("stopAndWait", () => {
        it("closes the queue and waits for the running job", async () => {
            const ctx = await setup([hang])
            const { verdict } = ctx.submit()
            await vi.waitFor(() => expect(ctx.spawn).toHaveBeenCalledTimes(1))
            const stopped = vi.fn()

            const stop = ctx.summarizer.stopAndWait(10_000).then(stopped)
            await Promise.resolve()

            expect(ctx.jobQueue.enqueue(ctx.createSummaryJob(harness.taskManager, ctx.session, "turn")!)).toBe(false)
            expect(stopped).not.toHaveBeenCalled()
            ctx.children[0]!.stdout.emit("data", Buffer.from(SUCCESS_OUTPUT))
            ctx.children[0]!.emit("close", 0, null)
            await stop

            await expect(verdict).resolves.toBe(true)
            expect(stopped).toHaveBeenCalledTimes(1)
        })

        it("cancels the running child after the timeout and still returns", async () => {
            // AbortSignal.timeout is not controlled by fake timers, so this test waits in real time.
            const ctx = await setup([hang])
            const { verdict } = ctx.submit()
            await vi.waitFor(() => expect(ctx.spawn).toHaveBeenCalledTimes(1))

            const stop = ctx.summarizer.stopAndWait(30)
            expect(ctx.children[0]!.kill).not.toHaveBeenCalled()
            await vi.waitFor(() => expect(ctx.children[0]!.kill).toHaveBeenCalledWith("SIGTERM"))
            ctx.children[0]!.emit("close", null, "SIGTERM")
            await stop

            await expect(verdict).resolves.toBe(false)
        })

        it("fails queued tree jobs that never started", async () => {
            const ctx = await setup([hang])
            ctx.submit()
            await vi.waitFor(() => expect(ctx.spawn).toHaveBeenCalledTimes(1))
            ctx.user("more work")
            const queued = ctx.submit()

            const stop = ctx.summarizer.stopAndWait(10_000)
            await expect(queued.verdict).resolves.toBe(false)
            ctx.children[0]!.stdout.emit("data", Buffer.from(SUCCESS_OUTPUT))
            ctx.children[0]!.emit("close", 0, null)
            await stop

            expect(ctx.spawn).toHaveBeenCalledTimes(1)
        })
    })
})
