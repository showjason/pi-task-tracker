import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { openDatabase, TaskManager } from "../src/sqlite.ts"
import { createFakeApi, createFakeContext, createFakeSessionManager, createTreeSession } from "./helpers.ts"

// index.ts reads trackerConfig at import time and starts a real Summarizer
// consumer loop, so each case runs in its own TRACKER_HOME temp dir and
// re-imports the factory fresh. Only the `pi` child process is faked: the
// fake runs the real tracker_apply_summary tool against the real database.

const ENV_KEYS = [
    "TRACKER_HOME",
    "TURNS_THRESHOLD",
    "INITIAL_INTERVAL_MIN",
    "MAX_INTERVAL_MIN",
    "USE_GATE",
    "SUMMARY_TIMEOUT_MS",
] as const
const savedEnv: Record<string, string | undefined> = {}

const SUCCESS_OUTPUT = JSON.stringify({ role: "toolResult", toolName: "tracker_apply_summary", isError: false }) + "\n"

type MockChild = ChildProcess & { stdout: PassThrough; stderr: PassThrough }
type AgentScript = (child: MockChild, prompt: string) => void

let tempDir: string
let database: DatabaseSync | undefined

beforeAll(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
})

beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "tracker-ext-test-"))
    process.env.TRACKER_HOME = tempDir
    process.env.TURNS_THRESHOLD = "1"
    process.env.SUMMARY_TIMEOUT_MS = "1000"
    delete process.env.USE_GATE
})

afterEach(() => {
    vi.doUnmock("node:child_process")
    database?.close()
    database = undefined
    for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key]
        else process.env[key] = savedEnv[key]
    }
    rmSync(tempDir, { recursive: true, force: true })
})

/** Read the frozen values from the prompt, call the real update tool like the `pi` child would, then end the child. */
const applyUpdate: AgentScript = (child, prompt) => {
    queueMicrotask(async () => {
        const { applySummaryTool } = await import("../src/tools/summary-update-tool.ts")
        const frozen = JSON.parse(prompt.slice(prompt.indexOf("\n\n") + 2)) as {
            sessionId: string
            taskTitle: string
            expectedRevision: number
            lastSummarizedEntryId: string
            endEntryId: string
        }
        try {
            await applySummaryTool().execute(
                "t1",
                {
                    sessionId: frozen.sessionId,
                    taskTitle: frozen.taskTitle,
                    expectedRevision: frozen.expectedRevision,
                    lastSummarizedEntryId: frozen.lastSummarizedEntryId,
                    endEntryId: frozen.endEntryId,
                    shouldUpdateTask: false,
                    decisionReason: "test",
                    proposedPatch: {},
                },
                undefined,
            )
            child.stdout.emit("data", Buffer.from(SUCCESS_OUTPUT))
            child.emit("close", 0, null)
        } catch {
            child.emit("close", 1, null)
        }
    })
}

const failAgent: AgentScript = (child) => queueMicrotask(() => child.emit("close", 1, null))
const hangAgent: AgentScript = () => {}

async function loadExtension(...scripts: AgentScript[]) {
    const children: MockChild[] = []
    const spawn = vi.fn((_command: string, args: string[], _options: unknown) => {
        const child = new EventEmitter() as MockChild
        Object.assign(child, {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: vi.fn(() => queueMicrotask(() => child.emit("close", null, "SIGTERM"))),
        })
        children.push(child)
        ;(scripts[children.length - 1] ?? hangAgent)(child, args.at(-1)!)
        return child as ChildProcess
    })
    vi.doMock("node:child_process", () => ({ spawn }))
    vi.resetModules()
    const factory = (await import("../index.ts")).default
    const fakeApi = createFakeApi()
    factory(fakeApi.api)
    return { fakeApi, spawn, children }
}

/** A real session bound to a task, with one completed turn after the bound baseline. */
function seedBoundSession() {
    database = openDatabase(join(tempDir, "tracker.db"))
    const taskManager = new TaskManager(database)
    const tree = createTreeSession()
    const baseline = tree.user("start")
    taskManager.createTask({ title: "deploy-api", goal: "ship it" })
    taskManager.bindTask(
        { sessionId: tree.session.getSessionId(), title: "deploy-api" },
        { sessionFile: "/sessions/s1.jsonl", cwd: "/tmp", bindingBaselineEntryId: baseline },
    )
    tree.assistant("first answer")
    const watermark = () => taskManager.getActiveBinding(tree.session.getSessionId())!.lastSummarizedEntryId
    return { ...tree, baseline, watermark, leaf: () => tree.session.getLeafId()! }
}

function uiContext(session: ReturnType<typeof createTreeSession>["session"], continueAnswer = false) {
    const ctx = createFakeContext(session, { hasUI: true })
    ctx.ui.confirm = vi.fn().mockResolvedValue(continueAnswer)
    return ctx
}

describe("tracker extension factory", () => {
    it("throws on invalid config and notifies the user via session_start", async () => {
        process.env.TURNS_THRESHOLD = "not-a-number"
        vi.resetModules()
        const factory = (await import("../index.ts")).default
        const fakeApi = createFakeApi()

        expect(() => factory(fakeApi.api)).toThrow("Invalid tracker configuration")

        const ctx = createFakeContext(createFakeSessionManager(), { hasUI: true })
        ctx.ui.notify = vi.fn()
        await fakeApi.emit("session_start", ctx)
        expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("tracker start failed"))
    })

    it("registers the full event, command, and tool surface", async () => {
        const { fakeApi } = await loadExtension()

        expect([...fakeApi.handlers.keys()].sort()).toEqual(
            ["agent_settled", "agent_start", "session_before_tree", "session_shutdown", "session_start"].sort(),
        )
        expect([...fakeApi.commands.keys()]).toEqual(["tasks"])
        expect([...fakeApi.tools.keys()].sort()).toEqual(["tracker_bind_task", "tracker_create_task"])
    })
})

describe("turn trigger", () => {
    it("summarizes a completed turn through the queue and advances the watermark", async () => {
        const { fakeApi, spawn } = await loadExtension(applyUpdate)
        const { session, watermark, leaf } = seedBoundSession()

        await fakeApi.emit("agent_settled", createFakeContext(session))

        await vi.waitFor(() => expect(watermark()).toBe(leaf()))
        expect(spawn).toHaveBeenCalledTimes(1)
    })
})

describe("session_before_tree", () => {
    it("lets the navigation proceed once the old branch is summarized", async () => {
        const { fakeApi, spawn } = await loadExtension(applyUpdate)
        const { session, watermark, leaf } = seedBoundSession()
        const ctx = uiContext(session)

        await expect(
            fakeApi.emit("session_before_tree", ctx, { signal: new AbortController().signal }),
        ).resolves.toEqual([undefined])

        expect(watermark()).toBe(leaf())
        expect(spawn).toHaveBeenCalledTimes(1)
        expect(ctx.ui.confirm).not.toHaveBeenCalled()
    })

    it("lets the navigation proceed without a summary when the session has no task", async () => {
        const { fakeApi, spawn } = await loadExtension()
        const tree = createTreeSession()
        tree.user("start")

        await expect(
            fakeApi.emit("session_before_tree", createFakeContext(tree.session), {
                signal: new AbortController().signal,
            }),
        ).resolves.toEqual([undefined])
        expect(spawn).not.toHaveBeenCalled()
    })

    it("asks the user and cancels the navigation when the summary fails and the user declines", async () => {
        const { fakeApi } = await loadExtension(failAgent)
        const { session, watermark, baseline } = seedBoundSession()
        const ctx = uiContext(session, false)

        await expect(
            fakeApi.emit("session_before_tree", ctx, { signal: new AbortController().signal }),
        ).resolves.toEqual([{ cancel: true }])

        expect(watermark()).toBe(baseline)
        expect(ctx.ui.confirm).toHaveBeenCalledWith(
            expect.any(String),
            expect.stringContaining("The task summary failed"),
            expect.anything(),
        )
    })

    it("lets the navigation proceed when the summary fails and the user continues", async () => {
        const { fakeApi } = await loadExtension(failAgent)
        const { session, watermark, baseline } = seedBoundSession()

        await expect(
            fakeApi.emit("session_before_tree", uiContext(session, true), { signal: new AbortController().signal }),
        ).resolves.toEqual([undefined])

        expect(watermark()).toBe(baseline)
    })

    it("lets the navigation proceed when the summary fails and there is no UI", async () => {
        const { fakeApi } = await loadExtension(failAgent)
        const { session } = seedBoundSession()
        // The headless context has no confirm function, so a call would throw.
        const ctx = createFakeContext(session)

        await expect(
            fakeApi.emit("session_before_tree", ctx, { signal: new AbortController().signal }),
        ).resolves.toEqual([undefined])
    })

    it("kills the summary process and asks the user when the summary takes too long", async () => {
        process.env.SUMMARY_TIMEOUT_MS = "50"
        const { fakeApi, children } = await loadExtension(hangAgent)
        const { session } = seedBoundSession()
        const ctx = uiContext(session, false)

        await expect(
            fakeApi.emit("session_before_tree", ctx, { signal: new AbortController().signal }),
        ).resolves.toEqual([{ cancel: true }])

        expect(ctx.ui.confirm).toHaveBeenCalledWith(
            expect.any(String),
            expect.stringContaining("did not finish in time"),
            expect.anything(),
        )
        expect(children[0]!.kill).toHaveBeenCalledWith("SIGTERM")
    })

    it("kills the summary process and cancels quietly when the user aborts the wait", async () => {
        const { fakeApi, children } = await loadExtension(hangAgent)
        const { session } = seedBoundSession()
        const ctx = uiContext(session, true)
        const controller = new AbortController()

        const result = fakeApi.emit("session_before_tree", ctx, { signal: controller.signal })
        await vi.waitFor(() => expect(children).toHaveLength(1))
        controller.abort()

        await expect(result).resolves.toEqual([{ cancel: true }])
        expect(ctx.ui.confirm).not.toHaveBeenCalled()
        expect(children[0]!.kill).toHaveBeenCalledWith("SIGTERM")
    })
})

describe("session_shutdown", () => {
    it.each(["quit", "reload", "new", "resume", "fork"] as const)(
        "runs the final summary for a %s shutdown within the deadline",
        async (reason) => {
            const { fakeApi, spawn } = await loadExtension(applyUpdate)
            const { Tracker } = await import("../src/tracker.ts")
            const finalRun = vi.spyOn(Tracker.prototype, "flushOnShutdown")
            const { session, watermark, leaf } = seedBoundSession()

            await fakeApi.emit("session_shutdown", createFakeContext(session), { reason })

            expect(finalRun).toHaveBeenCalledTimes(1)
            const [, timeoutMs] = finalRun.mock.calls[0]!
            expect(timeoutMs).toBeGreaterThan(0)
            expect(timeoutMs).toBeLessThanOrEqual(1000)
            expect(spawn).toHaveBeenCalledTimes(1)
            expect(watermark()).toBe(leaf())
        },
    )

    it("stops the tracker timer", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        try {
            const { fakeApi } = await loadExtension(applyUpdate)
            const { session } = seedBoundSession()
            const ctx = createFakeContext(session)
            await fakeApi.emit("session_start", ctx)
            expect(vi.getTimerCount()).toBe(1)

            await fakeApi.emit("session_shutdown", ctx, { reason: "quit" })

            expect(vi.getTimerCount()).toBe(0)
        } finally {
            vi.useRealTimers()
        }
    })

    it("waits for the running job, so the final run finds nothing left to do", async () => {
        let release: () => void = () => {}
        const heldUpdate: AgentScript = (child, env) => {
            release = () => applyUpdate(child, env)
        }
        const { fakeApi, spawn } = await loadExtension(heldUpdate)
        const { session, watermark, leaf } = seedBoundSession()
        await fakeApi.emit("agent_settled", createFakeContext(session))
        await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))
        const finished = vi.fn()

        const shutdown = fakeApi.emit("session_shutdown", createFakeContext(session), { reason: "quit" }).then(finished)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(finished).not.toHaveBeenCalled()
        release()
        await shutdown

        expect(spawn).toHaveBeenCalledTimes(1)
        expect(watermark()).toBe(leaf())
    })

    it("stays within one deadline: a job that outlives it leaves no time for the final run", async () => {
        process.env.SUMMARY_TIMEOUT_MS = "50"
        const { fakeApi, spawn, children } = await loadExtension(hangAgent)
        const { session, watermark, baseline } = seedBoundSession()
        await fakeApi.emit("agent_settled", createFakeContext(session))
        await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))

        await fakeApi.emit("session_shutdown", createFakeContext(session), { reason: "quit" })

        expect(children[0]!.kill).toHaveBeenCalledWith("SIGTERM")
        expect(spawn).toHaveBeenCalledTimes(1)
        expect(watermark()).toBe(baseline)
    })
})
