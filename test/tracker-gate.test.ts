import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type Harness, createFakeContext, createHarness, createLogger, createTreeSession } from "./helpers.ts"

// This file must NOT statically import tracker.ts: vi.doMock of the gate only
// affects a freshly imported module, and a static import would cache the real
// one (with the real, network-bound gateChecker) for the whole file.

describe("runPreparedJob gate integration", () => {
    let harness: Harness

    beforeEach(() => {
        harness = createHarness()
    })

    afterEach(() => {
        harness.cleanup()
        vi.doUnmock("../src/gate.ts")
    })

    /** Load tracker.ts with its gate mocked and run one prepared job that holds a message. */
    async function run(gateChecker: ReturnType<typeof vi.fn>, useGate: boolean) {
        vi.doMock("../src/gate.ts", () => ({ gateChecker }))
        const tracker = await import("../src/tracker.ts")
        const { session, user, assistant } = createTreeSession()
        const baseline = user("start")
        harness.taskManager.createTask({ title: "deploy-api", goal: "ship it" })
        harness.taskManager.bindTask(
            { sessionId: session.getSessionId(), title: "deploy-api" },
            { sessionFile: "/sessions/s1.jsonl", cwd: "/tmp", bindingBaselineEntryId: baseline },
        )
        const end = assistant("reply")
        const prepared = tracker.prepareSummaryJob(
            harness.taskManager,
            tracker.createSummaryJob(harness.taskManager, session, "turn")!,
        )!
        const summarizer = { runSummaryAgent: vi.fn() }
        const taskBefore = harness.taskManager.getTask("deploy-api")
        const log = createLogger()

        await tracker.runPreparedJob(harness.taskManager, summarizer as never, prepared, { useGate }, log)

        return {
            prepared,
            summarizer,
            taskBefore,
            log,
            watermark: () => harness.taskManager.getActiveBinding(session.getSessionId())!.lastSummarizedEntryId,
            baseline,
            end,
        }
    }

    it("runs the summary agent when the gate approves", async () => {
        const gateChecker = vi.fn().mockResolvedValue(true)

        const { summarizer, prepared, baseline, watermark } = await run(gateChecker, true)

        expect(gateChecker).toHaveBeenCalledWith(prepared)
        expect(summarizer.runSummaryAgent).toHaveBeenCalledTimes(1)
        expect(watermark()).toBe(baseline)
    })

    it("advances the watermark without updating the task when the gate rejects", async () => {
        const gateChecker = vi.fn().mockResolvedValue(false)

        const { summarizer, taskBefore, watermark, end, log } = await run(gateChecker, true)

        expect(gateChecker).toHaveBeenCalledTimes(1)
        expect(summarizer.runSummaryAgent).not.toHaveBeenCalled()
        expect(harness.taskManager.getTask("deploy-api")).toEqual(taskBefore)
        expect(watermark()).toBe(end)
        expect(log.info).toHaveBeenCalledWith("summary_job_skipped_by_gate")
    })

    it("still runs the summary agent when the gate throws (fail-open)", async () => {
        const gateChecker = vi.fn().mockRejectedValue(new Error("network down"))

        const { summarizer, watermark, baseline } = await run(gateChecker, true)

        expect(gateChecker).toHaveBeenCalledTimes(1)
        expect(summarizer.runSummaryAgent).toHaveBeenCalledTimes(1)
        expect(watermark()).toBe(baseline)
    })

    it("does not consult the gate when it is disabled", async () => {
        const gateChecker = vi.fn().mockResolvedValue(false)

        const { summarizer } = await run(gateChecker, false)

        expect(gateChecker).not.toHaveBeenCalled()
        expect(summarizer.runSummaryAgent).toHaveBeenCalledTimes(1)
    })

    it("never consults the gate for the final shutdown run", async () => {
        const gateChecker = vi.fn().mockResolvedValue(false)
        vi.doMock("../src/gate.ts", () => ({ gateChecker }))
        const { Tracker, JobQueue } = await import("../src/tracker.ts")
        const { session, user, assistant } = createTreeSession()
        const baseline = user("start")
        harness.taskManager.createTask({ title: "deploy-api", goal: "ship it" })
        harness.taskManager.bindTask(
            { sessionId: session.getSessionId(), title: "deploy-api" },
            { sessionFile: "/sessions/s1.jsonl", cwd: "/tmp", bindingBaselineEntryId: baseline },
        )
        assistant("reply")
        const summarizer = { runSummaryAgent: vi.fn() }
        const tracker = new Tracker({
            taskManager: harness.taskManager,
            jobQueue: new JobQueue(),
            summarizer: summarizer as never,
            turnsThreshold: 1,
            initialIntervalMin: 30,
            maxIntervalMin: 120,
            treeTimeoutMs: 1000,
        })

        await tracker.flushOnShutdown(createFakeContext(session), "quit", 1000)

        expect(gateChecker).not.toHaveBeenCalled()
        expect(summarizer.runSummaryAgent).toHaveBeenCalledTimes(1)
    })
})
