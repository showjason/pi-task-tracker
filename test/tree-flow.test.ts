import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { Summarizer } from "../src/summary.ts"
import { JobQueue, Tracker } from "../src/tracker.ts"
import { type Harness, createFakeContext, createHarness, createTreeSession } from "./helpers.ts"

// Drives the real Tracker, JobQueue and Summarizer consumer over a real Pi
// session tree. Only the `pi` child process is replaced: the stand-in records
// the increment it receives and commits the watermark like the update tool.

describe("/tree summary flow", () => {
    let harness: Harness
    let jobQueue: JobQueue
    let tracker: Tracker
    let summarizer: Summarizer
    let received: string[][]
    let agent: MockInstance<Summarizer["runSummaryAgent"]>

    beforeEach(() => {
        harness = createHarness()
        jobQueue = new JobQueue()
        summarizer = new Summarizer({
            summarizerProvider: "test-provider",
            summarizerModel: "test-model",
            jobQueue,
            taskManager: harness.taskManager,
            useGate: false,
        })
        received = []
        agent = vi.spyOn(summarizer, "runSummaryAgent").mockImplementation(async (job) => {
            received.push(job.entries.map((message) => message.text))
            const applied = harness.taskManager.applySummaryAndAdvanceWatermark({
                sessionId: job.sessionId,
                title: job.taskTitle,
                expectedRevision: job.expectedRevision,
                expectedLastSummarizedEntryId: job.lastSummarizedEntryId,
                endEntryId: job.endEntryId,
                shouldUpdateTask: false,
                patch: {},
            })
            if (!applied) throw new Error("conflict")
        })
        summarizer.start()
        tracker = new Tracker({
            taskManager: harness.taskManager,
            jobQueue,
            summarizer,
            turnsThreshold: 99,
            initialIntervalMin: 30,
            maxIntervalMin: 120,
            treeTimeoutMs: 2000,
        })
    })

    afterEach(async () => {
        await summarizer.stopAndWait(1000)
        harness.cleanup()
    })

    function bound() {
        const tree = createTreeSession()
        const root = tree.user("A")
        harness.taskManager.createTask({ title: "deploy-api", goal: "ship it" })
        harness.taskManager.bindTask(
            { sessionId: tree.session.getSessionId(), title: "deploy-api" },
            { sessionFile: "/sessions/s1.jsonl", cwd: "/tmp", bindingBaselineEntryId: root },
        )
        return {
            ...tree,
            root,
            ctx: createFakeContext(tree.session),
            watermark: () => harness.taskManager.getActiveBinding(tree.session.getSessionId())!.lastSummarizedEntryId,
        }
    }

    it("never loses messages when the user hops between branches, and may repeat shared ones", async () => {
        const { session, assistant, user, root, ctx, watermark } = bound()
        assistant("B")
        const c = user("C")

        await expect(tracker.flushTree(ctx)).resolves.toBe("ok")
        expect(received).toEqual([["B", "C"]])
        expect(watermark()).toBe(c)

        session.branch(root)
        user("D")
        const e = assistant("E")
        await expect(tracker.flushTree(ctx)).resolves.toBe("ok")
        expect(received.at(-1)).toEqual(["D", "E"])
        expect(watermark()).toBe(e)

        session.branch(c)
        assistant("F")
        await expect(tracker.flushTree(ctx)).resolves.toBe("ok")
        // B and C are summarized again because one watermark cannot remember both branches.
        expect(received.at(-1)).toEqual(["B", "C", "F"])
    })

    it("uses the whole new path when the user starts a new root", async () => {
        const { session, user, assistant, ctx } = bound()
        assistant("B")
        await tracker.flushTree(ctx)

        session.resetLeaf()
        user("X")
        assistant("Y")
        await expect(tracker.flushTree(ctx)).resolves.toBe("ok")

        expect(received.at(-1)).toEqual(["X", "Y"])
    })

    it("skips the agent when the user only moves back to an already summarized entry", async () => {
        const { session, user, assistant, root, ctx } = bound()
        assistant("B")
        user("C")
        await tracker.flushTree(ctx)
        const calls = agent.mock.calls.length

        session.branch(root)

        await expect(tracker.flushTree(ctx)).resolves.toBe("ok")
        expect(agent.mock.calls).toHaveLength(calls)
    })

    it("only moves the watermark when the new entries hold no user or assistant message", async () => {
        const { session, ctx, watermark } = bound()
        const note = session.appendCustomEntry("note", {})

        await expect(tracker.flushTree(ctx)).resolves.toBe("ok")

        expect(agent).not.toHaveBeenCalled()
        expect(watermark()).toBe(note)
    })

    it("reports a failed summary without moving the watermark, and a retry covers the same messages", async () => {
        const { assistant, user, ctx, root, watermark } = bound()
        assistant("B")
        user("C")
        agent.mockRejectedValueOnce(new Error("provider down"))

        await expect(tracker.flushTree(ctx)).resolves.toBe("failed")
        expect(watermark()).toBe(root)

        await expect(tracker.flushTree(ctx)).resolves.toBe("ok")
        expect(received.at(-1)).toEqual(["B", "C"])
    })

    it("waits behind a running turn job, which already covers the boundary", async () => {
        const { assistant, ctx, watermark } = bound()
        const end = assistant("B")
        let release: () => void = () => {}
        agent.mockImplementationOnce(
            (job) =>
                new Promise<void>((resolve) => {
                    release = () => {
                        harness.taskManager.applySummaryAndAdvanceWatermark({
                            sessionId: job.sessionId,
                            title: job.taskTitle,
                            expectedRevision: job.expectedRevision,
                            expectedLastSummarizedEntryId: job.lastSummarizedEntryId,
                            endEntryId: job.endEntryId,
                            shouldUpdateTask: false,
                            patch: {},
                        })
                        resolve()
                    }
                }),
        )
        const turnTracker = new Tracker({
            taskManager: harness.taskManager,
            jobQueue,
            summarizer,
            turnsThreshold: 1,
            initialIntervalMin: 30,
            maxIntervalMin: 120,
            treeTimeoutMs: 2000,
        })
        turnTracker.onAgentSettled(ctx)
        await vi.waitFor(() => expect(agent).toHaveBeenCalledTimes(1))
        const settled = vi.fn()

        const flush = tracker.flushTree(ctx).then(settled)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(settled).not.toHaveBeenCalled()
        release()

        await expect(flush).resolves.toBeUndefined()
        expect(settled).toHaveBeenCalledWith("ok")
        expect(agent).toHaveBeenCalledTimes(1)
        expect(watermark()).toBe(end)
    })
})
