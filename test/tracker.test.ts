import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
    createSummaryJob,
    getSummaryIncrement,
    getSummaryMessages,
    JobQueue,
    prepareSummaryJob,
    runPreparedJob,
    Tracker,
    type TrackerRuntimeOptions,
} from "../src/tracker.ts"
import type { SessionEntry } from "@earendil-works/pi-coding-agent"
import type { SummaryJob, SummaryReason } from "../src/type.ts"
import {
    type Harness,
    assistantEntry,
    branchFixture,
    createFakeContext,
    createFakeSessionManager,
    createHarness,
    createLogger,
    createTreeSession,
    userEntry,
} from "./helpers.ts"

const SESSION_ID = "session-1"
const MINUTE = 60 * 1000

function makeJob(endEntryId: string, summaryReason: SummaryReason = "turn"): SummaryJob {
    return {
        sessionId: SESSION_ID,
        taskTitle: "deploy-api",
        summaryReason,
        endEntryId,
        session: createFakeSessionManager(),
    }
}

const PROBE_ID = "__queue-probe__"

/**
 * Prove the queue holds no job without leaving a waiting consumer behind
 * (a raw dequeue() would steal the next enqueued job) and without real
 * timers (which never fire under vi.useFakeTimers).
 */
async function expectNoJob(queue: JobQueue): Promise<void> {
    queue.enqueue(makeJob(PROBE_ID))
    const job = await queue.dequeue()
    // Release the probe from the dedup set so later probes can be enqueued.
    queue.complete(job!)
    expect(job?.endEntryId).toBe(PROBE_ID)
}

function bindTask(harness: Harness, sessionId: string, baseline: string) {
    if (harness.taskManager.getTask("deploy-api") === undefined) {
        harness.taskManager.createTask({ title: "deploy-api", goal: "ship it" })
    }
    harness.taskManager.bindTask(
        { sessionId, title: "deploy-api" },
        { sessionFile: "/sessions/s1.jsonl", cwd: "/tmp", bindingBaselineEntryId: baseline },
    )
}

/** Move the watermark the way a finished summary job does. */
function moveWatermark(harness: Harness, sessionId: string, from: string, to: string) {
    const applied = harness.taskManager.applySummaryAndAdvanceWatermark({
        sessionId,
        title: "deploy-api",
        expectedRevision: 1,
        expectedLastSummarizedEntryId: from,
        endEntryId: to,
        shouldUpdateTask: false,
        patch: {},
    })
    expect(applied).toBe(true)
}

describe("JobQueue", () => {
    it("delivers jobs in FIFO order", async () => {
        const queue = new JobQueue()
        const first = makeJob("e1")
        const second = makeJob("e2")

        expect(queue.enqueue(first)).toBe(true)
        expect(queue.enqueue(second)).toBe(true)

        expect(await queue.dequeue()).toBe(first)
        expect(await queue.dequeue()).toBe(second)
    })

    it("rejects a duplicate endEntryId while the job is queued", async () => {
        const queue = new JobQueue()
        const job = makeJob("e1")

        expect(queue.enqueue(job)).toBe(true)
        expect(queue.enqueue(makeJob("e1"))).toBe(false)

        expect(await queue.dequeue()).toBe(job)
    })

    it("keeps rejecting a duplicate endEntryId while the job runs, and allows it after complete()", async () => {
        const queue = new JobQueue()
        const first = makeJob("e1")
        queue.enqueue(first)
        expect(await queue.dequeue()).toBe(first)

        expect(queue.enqueue(makeJob("e1"))).toBe(false)
        queue.complete(first)

        const second = makeJob("e1")
        expect(queue.enqueue(second)).toBe(true)
        expect(await queue.dequeue()).toBe(second)
    })

    it("resolves a waiting dequeue as soon as a job arrives", async () => {
        const queue = new JobQueue()
        const pending = queue.dequeue()

        const job = makeJob("e1")
        queue.enqueue(job)

        expect(await pending).toBe(job)
    })

    it("resolves waiting consumers with undefined on close and rejects new jobs afterwards", async () => {
        const queue = new JobQueue()
        const consumerA = queue.dequeue()
        const consumerB = queue.dequeue()

        queue.close()

        expect(await consumerA).toBeUndefined()
        expect(await consumerB).toBeUndefined()
        expect(queue.enqueue(makeJob("e1"))).toBe(false)
    })

    describe("tree jobs", () => {
        it("are never deduplicated, so every /tree attempt can wait for its own result", async () => {
            const queue = new JobQueue()
            const first = makeJob("e1", "tree")
            const second = makeJob("e1", "tree")

            expect(queue.enqueue(first)).toBe(true)
            expect(queue.enqueue(second)).toBe(true)

            expect(await queue.dequeue()).toBe(first)
            expect(await queue.dequeue()).toBe(second)
        })

        it("neither block nor release the dedup mark of a normal job with the same endEntryId", () => {
            const queue = new JobQueue()
            const tree = makeJob("e1", "tree")

            expect(queue.enqueue(makeJob("e1"))).toBe(true)
            expect(queue.enqueue(tree)).toBe(true)
            queue.complete(tree)

            expect(queue.enqueue(makeJob("e1"))).toBe(false)
        })

        it("report the job outcome to the waiter on complete()", () => {
            const queue = new JobQueue()
            const succeeded = makeJob("e1", "tree")
            const failed = makeJob("e2", "tree")
            succeeded.resolve = vi.fn()
            failed.resolve = vi.fn()

            queue.complete(succeeded, true)
            queue.complete(failed, false)

            expect(succeeded.resolve).toHaveBeenCalledWith(true)
            expect(failed.resolve).toHaveBeenCalledWith(false)
        })

        it("fail the waiters of queued jobs when the queue closes", () => {
            const queue = new JobQueue()
            const queued = makeJob("e1", "tree")
            queued.resolve = vi.fn()
            queue.enqueue(queued)

            queue.close()

            expect(queued.resolve).toHaveBeenCalledWith(false)
        })
    })
})

describe("getSummaryMessages", () => {
    it("keeps only the role and the text of user and assistant messages", () => {
        const { session, user, assistant } = createTreeSession()
        user("question")
        session.appendMessage({
            role: "assistant",
            content: [
                { type: "thinking", thinking: "secret reasoning", thinkingSignature: "sig" },
                { type: "text", text: "first part" },
                { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls -la" } },
                { type: "text", text: "second part" },
            ],
            api: "anthropic-messages",
            provider: "anthropic",
            model: "test",
            usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
        })
        assistant("done")

        const messages = getSummaryMessages(session.getBranch())

        expect(messages).toEqual([
            { role: "user", text: "question" },
            { role: "assistant", text: "first part\nsecond part" },
            { role: "assistant", text: "done" },
        ])
        expect(JSON.stringify(messages)).not.toMatch(/secret reasoning|ls -la|usage|sig/)
    })

    it("drops messages without text, other roles and non-message entries", () => {
        const { session, user } = createTreeSession()
        user("question")
        session.appendMessage({
            role: "user",
            content: [{ type: "image", data: "abc", mimeType: "image/png" }],
            timestamp: Date.now(),
        })
        session.appendMessage({
            role: "toolResult",
            toolCallId: "t1",
            toolName: "bash",
            content: [{ type: "text", text: "tool output" }],
            isError: false,
            timestamp: Date.now(),
        })
        session.appendCustomEntry("note", {})

        expect(getSummaryMessages(session.getBranch())).toEqual([{ role: "user", text: "question" }])
    })
})

describe("increment calculation", () => {
    function chain(...edges: Array<[id: string, parentId: string | null]>) {
        const entries = edges.map(([id, parentId]) => ({ ...userEntry(id), id, parentId }) as SessionEntry)
        const byId = new Map(entries.map((entry) => [entry.id, entry]))
        return { byId, get: (id: string) => byId.get(id) }
    }

    it("uses the whole path when nothing has been summarized yet", () => {
        const { byId, get } = chain(["a", null], ["b", "a"])

        expect(getSummaryIncrement("b", "", get)).toEqual([byId.get("a"), byId.get("b")])
    })

    it("starts after the watermark when it lies on the path", () => {
        const { byId, get } = chain(["a", null], ["b", "a"], ["c", "b"])

        expect(getSummaryIncrement("c", "a", get)).toEqual([byId.get("b"), byId.get("c")])
    })

    it("is empty when the watermark is the end entry or lies beyond it", () => {
        const { get } = chain(["a", null], ["b", "a"], ["c", "b"])

        expect(getSummaryIncrement("b", "b", get)).toEqual([])
        expect(getSummaryIncrement("b", "c", get)).toEqual([])
    })

    it("is empty for an empty end entry", () => {
        const { get } = chain(["a", null])

        expect(getSummaryIncrement("", "", get)).toEqual([])
    })

    it("uses the nearest common ancestor when the watermark is on another branch", () => {
        const { byId, get } = chain(["a", null], ["b", "a"], ["c", "b"], ["d", "a"], ["e", "d"])

        expect(getSummaryIncrement("e", "c", get)).toEqual([byId.get("d"), byId.get("e")])
    })

    it("uses the full path when the watermark belongs to another root", () => {
        const { byId, get } = chain(["a", null], ["b", "a"], ["x", null], ["y", "x"])

        expect(getSummaryIncrement("y", "b", get)).toEqual([byId.get("x"), byId.get("y")])
    })

    it("fails instead of guessing when the watermark entry is missing", () => {
        const { get } = chain(["a", null], ["b", "a"])

        expect(() => getSummaryIncrement("b", "gone", get)).toThrow("Session entry not found: gone")
    })

    it("fails instead of guessing when a parent on the watermark chain is missing", () => {
        const { get } = chain(["a", null], ["b", "a"], ["x", "gone"])

        expect(() => getSummaryIncrement("b", "x", get)).toThrow("Session entry not found: gone")
    })

    it("fails when a parent on the end entry path is missing", () => {
        const { get } = chain(["b", "gone"])

        expect(() => getSummaryIncrement("b", "", get)).toThrow("Session entry not found: b")
    })
})

describe("summary job lifecycle", () => {
    let harness: Harness

    beforeEach(() => {
        harness = createHarness()
    })

    afterEach(() => {
        harness.cleanup()
    })

    describe("createSummaryJob", () => {
        it("freezes only the job boundary and reads no task data", () => {
            const { session, user } = createTreeSession()
            bindTask(harness, session.getSessionId(), user("start"))
            const end = user("more")

            const job = createSummaryJob(harness.taskManager, session, "turn")

            expect(job).toEqual({
                sessionId: session.getSessionId(),
                taskTitle: "deploy-api",
                summaryReason: "turn",
                endEntryId: end,
                session,
            })
        })

        it("creates no job without a binding", () => {
            const { session, user } = createTreeSession()
            user("start")

            expect(createSummaryJob(harness.taskManager, session, "turn")).toBeUndefined()
        })

        it("creates no job when the watermark already covers the leaf", () => {
            const { session, user } = createTreeSession()
            user("start")
            bindTask(harness, session.getSessionId(), user("more"))

            expect(createSummaryJob(harness.taskManager, session, "timer")).toBeUndefined()
        })

        it("creates no job for an empty session bound with the empty watermark", () => {
            const { session } = createTreeSession()
            bindTask(harness, session.getSessionId(), "")

            expect(createSummaryJob(harness.taskManager, session, "timer")).toBeUndefined()
        })

        it("throws when the watermark entry cannot be found, so callers can fail loudly", () => {
            const { session, user } = createTreeSession()
            user("start")
            bindTask(harness, session.getSessionId(), "entry-from-nowhere")

            expect(() => createSummaryJob(harness.taskManager, session, "turn")).toThrow(
                "Session entry not found: entry-from-nowhere",
            )
        })
    })

    describe("prepareSummaryJob", () => {
        it("returns a new object with the latest task state and keeps only user and assistant messages", () => {
            const { session, user, assistant } = createTreeSession()
            const baseline = user("start")
            bindTask(harness, session.getSessionId(), baseline)
            assistant("reply")
            session.appendCustomEntry("note", {})
            user("follow-up")
            const job = createSummaryJob(harness.taskManager, session, "turn")!

            const prepared = prepareSummaryJob(harness.taskManager, job)!

            expect(prepared).not.toBe(job)
            expect(job).not.toHaveProperty("entries")
            expect(prepared).toMatchObject({
                goal: "ship it",
                expectedRevision: 1,
                lastSummarizedEntryId: baseline,
                currentSummary: null,
            })
            expect(prepared.entries.map((message) => message.text)).toEqual(["reply", "follow-up"])
        })

        it("reads the watermark at consume time, not at job creation time", () => {
            const { session, user, assistant } = createTreeSession()
            const baseline = user("start")
            bindTask(harness, session.getSessionId(), baseline)
            const middle = assistant("reply")
            user("follow-up")
            const job = createSummaryJob(harness.taskManager, session, "turn")!
            moveWatermark(harness, session.getSessionId(), baseline, middle)

            const prepared = prepareSummaryJob(harness.taskManager, job)!

            expect(prepared.lastSummarizedEntryId).toBe(middle)
            expect(prepared.entries.map((message) => message.text)).toEqual(["follow-up"])
        })

        it("returns undefined when an earlier job already covered the boundary", () => {
            const { session, user } = createTreeSession()
            const baseline = user("start")
            bindTask(harness, session.getSessionId(), baseline)
            const end = user("more")
            const job = createSummaryJob(harness.taskManager, session, "turn")!
            moveWatermark(harness, session.getSessionId(), baseline, end)

            expect(prepareSummaryJob(harness.taskManager, job)).toBeUndefined()
        })

        it("fails when the task no longer exists", () => {
            const { session, user } = createTreeSession()
            bindTask(harness, session.getSessionId(), user("start"))
            user("more")
            const job = createSummaryJob(harness.taskManager, session, "turn")!

            expect(() => prepareSummaryJob(harness.taskManager, { ...job, taskTitle: "ghost" })).toThrow(
                "Task not found",
            )
        })

        it("fails when the session binding no longer exists", () => {
            const { session, user } = createTreeSession()
            bindTask(harness, session.getSessionId(), user("start"))
            user("more")
            const job = createSummaryJob(harness.taskManager, session, "turn")!

            expect(() => prepareSummaryJob(harness.taskManager, { ...job, sessionId: "other-session" })).toThrow(
                "Binding not found",
            )
        })
    })

    describe("runPreparedJob", () => {
        it("advances the watermark without the summary agent when the increment has no messages", async () => {
            const { session, user } = createTreeSession()
            bindTask(harness, session.getSessionId(), user("start"))
            const note = session.appendCustomEntry("note", {})
            const prepared = prepareSummaryJob(
                harness.taskManager,
                createSummaryJob(harness.taskManager, session, "tree")!,
            )!
            const summarizer = { runSummaryAgent: vi.fn() }
            const taskBefore = harness.taskManager.getTask("deploy-api")

            await runPreparedJob(harness.taskManager, summarizer as never, prepared, { useGate: false }, createLogger())

            expect(prepared.entries).toEqual([])
            expect(summarizer.runSummaryAgent).not.toHaveBeenCalled()
            expect(harness.taskManager.getActiveBinding(session.getSessionId())!.lastSummarizedEntryId).toBe(note)
            expect(harness.taskManager.getTask("deploy-api")).toEqual(taskBefore)
        })

        it("fails loudly when another writer moved the watermark first", async () => {
            const { session, user } = createTreeSession()
            const baseline = user("start")
            bindTask(harness, session.getSessionId(), baseline)
            const note = session.appendCustomEntry("note", {})
            const prepared = prepareSummaryJob(
                harness.taskManager,
                createSummaryJob(harness.taskManager, session, "tree")!,
            )!
            moveWatermark(harness, session.getSessionId(), baseline, "someone-else")

            await expect(
                runPreparedJob(
                    harness.taskManager,
                    { runSummaryAgent: vi.fn() } as never,
                    prepared,
                    { useGate: false },
                    createLogger(),
                ),
            ).rejects.toThrow("Failed to advance summary watermark")
            expect(harness.taskManager.getActiveBinding(session.getSessionId())!.lastSummarizedEntryId).not.toBe(note)
        })

        it("forwards the job, logger and deadline to the summary agent", async () => {
            const { session, user } = createTreeSession()
            bindTask(harness, session.getSessionId(), user("start"))
            user("more")
            const prepared = prepareSummaryJob(
                harness.taskManager,
                createSummaryJob(harness.taskManager, session, "shutdown")!,
            )!
            const summarizer = { runSummaryAgent: vi.fn() }
            const log = createLogger()

            await runPreparedJob(
                harness.taskManager,
                summarizer as never,
                prepared,
                { useGate: false, timeoutMs: 123 },
                log,
            )

            expect(summarizer.runSummaryAgent).toHaveBeenCalledWith(prepared, log, 123)
        })
    })
})

describe("Tracker", () => {
    let harness: Harness
    let jobQueue: JobQueue
    let summarizer: { runSummaryAgent: ReturnType<typeof vi.fn> }

    function buildTracker(overrides: Partial<TrackerRuntimeOptions> = {}): Tracker {
        return new Tracker({
            taskManager: harness.taskManager,
            jobQueue,
            summarizer: summarizer as never,
            turnsThreshold: 2,
            initialIntervalMin: 30,
            maxIntervalMin: 120,
            treeTimeoutMs: 1000,
            ...overrides,
        })
    }

    function seedBoundSession(branch: ReturnType<typeof branchFixture>, baseline: string) {
        bindTask(harness, SESSION_ID, baseline)
        return createFakeSessionManager({ sessionFile: "/sessions/s1.jsonl", branch })
    }

    /** A real session bound at its first entry, followed by one completed turn. */
    function seedTreeSession() {
        const tree = createTreeSession()
        const baseline = tree.user("start")
        bindTask(harness, tree.session.getSessionId(), baseline)
        tree.assistant("first answer")
        return { ...tree, baseline, ctx: createFakeContext(tree.session) }
    }

    /** Same as seedTreeSession, but the watermark already covers the leaf. */
    function seedIdleTreeSession() {
        const seeded = seedTreeSession()
        moveWatermark(harness, seeded.session.getSessionId(), seeded.baseline, seeded.session.getLeafId()!)
        return seeded
    }

    /** A branch whose leaf is a completed assistant turn. */
    function settledBranch(...texts: string[]) {
        return [...branchFixture(...texts), assistantEntry("final answer")]
    }

    beforeEach(() => {
        harness = createHarness()
        jobQueue = new JobQueue()
        summarizer = { runSummaryAgent: vi.fn() }
    })

    afterEach(() => {
        harness.cleanup()
    })

    describe("turn trigger", () => {
        it("counts only completed assistant turns and enqueues one job at the threshold", async () => {
            const tracker = buildTracker()
            const branch = settledBranch("q1", "a1")
            const ctx = createFakeContext(seedBoundSession(branch, branch[0]!.id))

            // First settled turn: leaf is a "stop" assistant message -> counted.
            tracker.onAgentSettled(ctx)
            await expectNoJob(jobQueue)

            // A turn ending in "aborted" is not counted.
            const abortedBranch = [...branch.slice(0, -1), assistantEntry("cut off", "aborted")]
            const abortedManager = createFakeSessionManager({
                sessionFile: "/sessions/s1.jsonl",
                branch: abortedBranch,
            })
            tracker.onAgentSettled(createFakeContext(abortedManager))
            await expectNoJob(jobQueue)

            // Second completed turn reaches the threshold of 2.
            tracker.onAgentSettled(ctx)

            const job = await jobQueue.dequeue()
            expect(job).toBeDefined()
            expect(job!.summaryReason).toBe("turn")
            expect(job!.endEntryId).toBe(branch.at(-1)!.id)
        })

        it("resets the turn counter after a threshold job is enqueued", async () => {
            const tracker = buildTracker()
            const branch = settledBranch("q1", "a1")
            const ctx = createFakeContext(seedBoundSession(branch, branch[0]!.id))

            tracker.onAgentSettled(ctx)
            tracker.onAgentSettled(ctx)
            expect(await jobQueue.dequeue()).toBeDefined()

            // One more completed turn must not immediately produce another job.
            tracker.onAgentSettled(ctx)
            await expectNoJob(jobQueue)
        })

        it("skips silently when the session has no binding", async () => {
            const tracker = buildTracker()
            const branch = settledBranch("q1", "a1")
            const ctx = createFakeContext(createFakeSessionManager({ sessionFile: "/sessions/s1.jsonl", branch }))

            tracker.onAgentSettled(ctx)
            tracker.onAgentSettled(ctx)

            await expectNoJob(jobQueue)
        })

        it("skips when the bound task was deleted (binding removed with the task)", async () => {
            const tracker = buildTracker()
            const branch = settledBranch("q1", "a1")
            const ctx = createFakeContext(seedBoundSession(branch, branch[0]!.id))

            harness.taskManager.delTask({ title: "deploy-api" })
            tracker.onAgentSettled(ctx)
            tracker.onAgentSettled(ctx)

            await expectNoJob(jobQueue)
        })

        it("enqueues nothing when the watermark already covers the leaf", async () => {
            const tracker = buildTracker({ turnsThreshold: 1 })
            const branch = settledBranch("q1", "a1")

            tracker.onAgentSettled(createFakeContext(seedBoundSession(branch, branch.at(-1)!.id)))

            await expectNoJob(jobQueue)
        })

        it("summarizes only the new branch after the user navigated away from the watermark", async () => {
            const tracker = buildTracker({ turnsThreshold: 1 })
            const { session, user, assistant, baseline, ctx } = seedIdleTreeSession()
            session.branch(baseline)
            user("other idea")
            assistant("other answer")

            tracker.onAgentSettled(ctx)

            const job = await jobQueue.dequeue()
            expect(job).toBeDefined()
            const prepared = prepareSummaryJob(harness.taskManager, job!)!
            expect(prepared.entries.map((message) => message.text)).toEqual(["other idea", "other answer"])
        })

        it("does not throw when the summary job cannot be created", async () => {
            const tracker = buildTracker({ turnsThreshold: 1 })
            const { ctx } = seedTreeSession()
            vi.spyOn(harness.taskManager, "getActiveBinding").mockImplementation(() => {
                throw new Error("database is locked")
            })

            expect(() => tracker.onAgentSettled(ctx)).not.toThrow()
            await expectNoJob(jobQueue)
        })
    })

    describe("timer trigger", () => {
        beforeEach(() => {
            vi.useFakeTimers()
        })

        afterEach(() => {
            vi.useRealTimers()
        })

        it("enqueues a timer job when the interval elapses and the session has new entries", async () => {
            const tracker = buildTracker()
            const { ctx } = seedTreeSession()

            tracker.start(ctx)
            await vi.advanceTimersByTimeAsync(29 * MINUTE)
            await expectNoJob(jobQueue)
            await vi.advanceTimersByTimeAsync(MINUTE)

            const job = await jobQueue.dequeue()
            expect(job).toBeDefined()
            expect(job!.summaryReason).toBe("timer")
        })

        it("keeps the interval after a successful enqueue", async () => {
            const tracker = buildTracker()
            const { ctx, assistant } = seedTreeSession()

            tracker.start(ctx)
            await vi.advanceTimersByTimeAsync(30 * MINUTE)
            const first = await jobQueue.dequeue()
            expect(first!.summaryReason).toBe("timer")
            jobQueue.complete(first!)
            assistant("more work")

            await vi.advanceTimersByTimeAsync(30 * MINUTE)

            const second = await jobQueue.dequeue()
            expect(second!.summaryReason).toBe("timer")
            expect(second!.endEntryId).not.toBe(first!.endEntryId)
        })

        it("doubles the interval after an idle fire, so the next fire waits longer", async () => {
            const tracker = buildTracker()
            const { assistant, ctx } = seedIdleTreeSession()

            tracker.start(ctx)
            // Idle fire at 30 min: nothing to summarize, so the next fire moves to 90 min.
            await vi.advanceTimersByTimeAsync(30 * MINUTE)
            await expectNoJob(jobQueue)
            assistant("new work")

            await vi.advanceTimersByTimeAsync(59 * MINUTE)
            await expectNoJob(jobQueue)
            await vi.advanceTimersByTimeAsync(MINUTE)

            expect((await jobQueue.dequeue())!.summaryReason).toBe("timer")
        })

        it("caps the backoff at maxIntervalMin", async () => {
            const tracker = buildTracker({ initialIntervalMin: 30, maxIntervalMin: 45 })
            const { assistant, ctx } = seedIdleTreeSession()

            tracker.start(ctx)
            // Idle fires at 30 min (interval -> 45) and 75 min (interval stays 45), so the next fire is at 120 min.
            await vi.advanceTimersByTimeAsync(75 * MINUTE)
            await expectNoJob(jobQueue)
            assistant("new work")

            await vi.advanceTimersByTimeAsync(44 * MINUTE)
            await expectNoJob(jobQueue)
            await vi.advanceTimersByTimeAsync(MINUTE)

            expect((await jobQueue.dequeue())!.summaryReason).toBe("timer")
        })

        it("keeps its schedule when creating a job fails", async () => {
            const tracker = buildTracker()
            const { ctx } = seedTreeSession()
            tracker.start(ctx)
            const failure = vi.spyOn(harness.taskManager, "getActiveBinding").mockImplementationOnce(() => {
                throw new Error("database is locked")
            })
            // The failed fire at 30 min counts as not enqueued, so the next fire is at 90 min.
            await vi.advanceTimersByTimeAsync(30 * MINUTE)
            await expectNoJob(jobQueue)
            expect(failure).toHaveBeenCalled()
            await vi.advanceTimersByTimeAsync(60 * MINUTE)

            expect((await jobQueue.dequeue())!.summaryReason).toBe("timer")
        })

        it("does not fire after shutDown()", async () => {
            const tracker = buildTracker()
            const { ctx } = seedTreeSession()

            tracker.start(ctx)
            tracker.shutDown()

            await vi.advanceTimersByTimeAsync(60 * MINUTE)
            await expectNoJob(jobQueue)
        })
    })

    describe("flushTree", () => {
        it("lets the navigation proceed without queueing when the session has no binding", async () => {
            const tracker = buildTracker()
            const { session, user } = createTreeSession()
            user("start")

            await expect(tracker.flushTree(createFakeContext(session))).resolves.toBe("ok")
            await expectNoJob(jobQueue)
        })

        it("lets the navigation proceed without queueing when nothing is left to summarize", async () => {
            const tracker = buildTracker()
            const { ctx } = seedIdleTreeSession()

            await expect(tracker.flushTree(ctx)).resolves.toBe("ok")
            await expectNoJob(jobQueue)
        })

        it("waits for the queued job and reports success", async () => {
            const tracker = buildTracker()
            const { ctx, session } = seedTreeSession()
            const settled = vi.fn()

            const flush = tracker.flushTree(ctx).then(settled)
            const job = await jobQueue.dequeue()
            expect(job!.summaryReason).toBe("tree")
            expect(job!.endEntryId).toBe(session.getLeafId())
            await Promise.resolve()
            expect(settled).not.toHaveBeenCalled()

            jobQueue.complete(job!, true)
            await flush

            expect(settled).toHaveBeenCalledWith("ok")
            expect(job!.signal?.aborted).toBe(false)
        })

        it("reports a failed job so the navigation can be cancelled", async () => {
            const tracker = buildTracker()
            const { ctx } = seedTreeSession()

            const flush = tracker.flushTree(ctx)
            jobQueue.complete((await jobQueue.dequeue())!, false)

            await expect(flush).resolves.toBe("failed")
        })

        it("reports failure when the queue is closed", async () => {
            const tracker = buildTracker()
            const { ctx } = seedTreeSession()
            jobQueue.close()

            await expect(tracker.flushTree(ctx)).resolves.toBe("failed")
        })

        it("reports failure instead of throwing when the job cannot be created", async () => {
            const tracker = buildTracker()
            const { session, user } = createTreeSession()
            user("start")
            bindTask(harness, session.getSessionId(), "entry-from-nowhere")

            await expect(tracker.flushTree(createFakeContext(session))).resolves.toBe("failed")
            await expectNoJob(jobQueue)
        })

        it("gives up after treeTimeoutMs and ignores the late result", async () => {
            vi.useFakeTimers()
            try {
                const tracker = buildTracker({ treeTimeoutMs: 5_000 })
                const { ctx } = seedTreeSession()

                const flush = tracker.flushTree(ctx)
                const job = await jobQueue.dequeue()
                await vi.advanceTimersByTimeAsync(4_999)
                expect(await Promise.race([flush, "pending"])).toBe("pending")
                await vi.advanceTimersByTimeAsync(1)

                await expect(flush).resolves.toBe("timed_out")
                expect(job!.signal?.aborted).toBe(true)
                expect(() => jobQueue.complete(job!, true)).not.toThrow()
            } finally {
                vi.useRealTimers()
            }
        })

        it("stops waiting when the signal aborts", async () => {
            const tracker = buildTracker()
            const { ctx } = seedTreeSession()
            const controller = new AbortController()

            const flush = tracker.flushTree(ctx, controller.signal)
            const job = await jobQueue.dequeue()
            controller.abort()

            await expect(flush).resolves.toBe("aborted")
            expect(job!.signal?.aborted).toBe(true)
        })

        it("does not queue anything when the signal is already aborted", async () => {
            const tracker = buildTracker()
            const { ctx } = seedTreeSession()

            await expect(tracker.flushTree(ctx, AbortSignal.abort())).resolves.toBe("aborted")
            await expectNoJob(jobQueue)
        })

        it("clears the turn counter after a successful flush only", async () => {
            const tracker = buildTracker()
            const { ctx } = seedTreeSession()

            tracker.onAgentSettled(ctx)
            const ok = tracker.flushTree(ctx)
            jobQueue.complete((await jobQueue.dequeue())!, true)
            await ok
            tracker.onAgentSettled(ctx)
            await expectNoJob(jobQueue)

            const failed = tracker.flushTree(ctx)
            jobQueue.complete((await jobQueue.dequeue())!, false)
            await failed
            tracker.onAgentSettled(ctx)
            expect((await jobQueue.dequeue())!.summaryReason).toBe("turn")
        })
    })

    describe("flushOnShutdown", () => {
        it("runs the summary agent directly with the deadline, bypassing the queue", async () => {
            const tracker = buildTracker()
            const { ctx, session } = seedTreeSession()

            await tracker.flushOnShutdown(ctx, 4_000)

            expect(summarizer.runSummaryAgent).toHaveBeenCalledTimes(1)
            const [job, , timeoutMs] = summarizer.runSummaryAgent.mock.calls[0]!
            expect(job).toMatchObject({ summaryReason: "shutdown", endEntryId: session.getLeafId() })
            expect(timeoutMs).toBe(4_000)
            await expectNoJob(jobQueue)
        })

        it("does nothing when there is no binding or nothing new", async () => {
            const tracker = buildTracker()
            const { session, user } = createTreeSession()
            const leaf = user("start")
            const ctx = createFakeContext(session)

            await tracker.flushOnShutdown(ctx, 1_000)
            bindTask(harness, session.getSessionId(), leaf)
            await tracker.flushOnShutdown(ctx, 1_000)

            expect(summarizer.runSummaryAgent).not.toHaveBeenCalled()
        })

        it("does not throw when the agent fails", async () => {
            const tracker = buildTracker()
            const { ctx } = seedTreeSession()
            summarizer.runSummaryAgent.mockRejectedValue(new Error("agent crashed"))

            await expect(tracker.flushOnShutdown(ctx, 1_000)).resolves.toBeUndefined()
        })
    })

    it("shows the task widget on start when an active binding exists and the context has a UI", () => {
        const tracker = buildTracker()
        const branch = settledBranch("q1", "a1")
        const ctx = createFakeContext(seedBoundSession(branch, branch[0]!.id), { hasUI: true })
        ctx.ui.setWidget = vi.fn()

        tracker.start(ctx)

        expect(ctx.ui.setWidget).toHaveBeenCalledWith("tracker-task", ["▸ task: deploy-api | sessid: session-1"], {
            placement: "aboveEditor",
        })
    })
})
