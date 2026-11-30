import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PreparedSummaryJob, SummaryReason } from "../src/type.ts"
import { assistantEntry, createFakeSessionManager, userEntry } from "./helpers.ts"

const systemOne = vi.hoisted(() => vi.fn())

vi.mock("@typesafe-ai/sdk", () => ({
    TypeSafeClient: class {
        systemOne = systemOne
    },
    choice: () => ({}),
}))

function makeJob(summaryReason: SummaryReason): PreparedSummaryJob {
    return {
        sessionId: "session-1",
        taskTitle: "deploy-api",
        summaryReason,
        endEntryId: "e2",
        session: createFakeSessionManager(),
        goal: "ship it",
        nextAction: "run migrations",
        blocker: null,
        expectedRevision: 1,
        lastSummarizedEntryId: "e0",
        currentSummary: "halfway",
        entries: [userEntry("deploy now"), assistantEntry("deployed")],
    }
}

describe("gateChecker", () => {
    beforeEach(() => {
        systemOne.mockReset()
    })

    afterEach(() => {
        vi.clearAllMocks()
    })

    it.each<SummaryReason>(["turn", "timer"])("asks the model for %s jobs and follows its answer", async (reason) => {
        const { gateChecker } = await import("../src/gate.ts")

        systemOne.mockResolvedValueOnce({ answers: { summary_needed: { choice: "changed" } } })
        await expect(gateChecker(makeJob(reason))).resolves.toBe(true)

        systemOne.mockResolvedValueOnce({ answers: { summary_needed: { choice: "unchanged" } } })
        await expect(gateChecker(makeJob(reason))).resolves.toBe(false)
    })

    it.each<SummaryReason>(["tree", "fork", "switch", "quit"])(
        "approves %s jobs without asking the model",
        async (reason) => {
            const { gateChecker } = await import("../src/gate.ts")

            await expect(gateChecker(makeJob(reason))).resolves.toBe(true)
            expect(systemOne).not.toHaveBeenCalled()
        },
    )

    it("sends the task state and the filtered messages as the gate state", async () => {
        const { gateChecker } = await import("../src/gate.ts")
        const job = makeJob("turn")
        systemOne.mockResolvedValueOnce({ answers: { summary_needed: { choice: "changed" } } })

        await gateChecker(job)

        const request = systemOne.mock.calls[0]![0] as { state: { task: unknown; increments: unknown[] } }
        expect(request.state.task).toEqual({
            goal: "ship it",
            blocker: null,
            nextAction: "run migrations",
            summary: "halfway",
        })
        expect(request.state.increments).toHaveLength(2)
    })

    it("lets model errors propagate so the caller can fail open", async () => {
        const { gateChecker } = await import("../src/gate.ts")
        systemOne.mockRejectedValueOnce(new Error("network down"))

        await expect(gateChecker(makeJob("turn"))).rejects.toThrow("network down")
    })
})
