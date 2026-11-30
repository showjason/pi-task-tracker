import type { ExtensionAPI, SessionShutdownEvent } from "@earendil-works/pi-coding-agent"
import type { ShutdownSummaryReason, TreeFlushOutcome } from "./src/type.ts"
import { getConfigWarnings, trackerConfig } from "./src/config.ts"
import { trackerLogger } from "./src/logger.ts"
import { TaskManager, openDatabase } from "./src/sqlite.ts"
import { Summarizer } from "./src/summary.ts"
import { JobQueue, Tracker } from "./src/tracker.ts"
import registerBindTaskTool from "./src/tools/bind-task.ts"
import registerCreateTaskTool from "./src/tools/create-task.ts"
import registerTaskListCommand from "./src/commands/tasks.ts"

const SHUTDOWN_SUMMARY_REASONS: Record<SessionShutdownEvent["reason"], ShutdownSummaryReason> = {
    quit: "quit",
    reload: "quit",
    new: "switch",
    resume: "switch",
    fork: "fork",
}

const TREE_CANCEL_MESSAGES: Record<Exclude<TreeFlushOutcome, "ok" | "aborted">, string> = {
    failed: "Tree navigation cancelled: the task summary failed. See the tracker log, then try again.",
    timed_out: "Tree navigation cancelled: the task summary did not finish in time. Try again later.",
}

export default function (pi: ExtensionAPI) {
    const configWarnings = getConfigWarnings()
    if (configWarnings.length > 0) {
        trackerLogger.error("tracker_config_invalid", { warnings: configWarnings })
        startTrackerError(pi, configWarnings.join("; "))
        throw new Error(`Invalid tracker configuration: ${configWarnings.join("; ")}`)
    }

    // Initialize the database and task manager
    const database = openDatabase(trackerConfig.database)
    const taskManager = new TaskManager(database)

    // Register task management commands
    registerTaskListCommand(pi, taskManager)

    // Register task management tools for the main-session LLM
    registerCreateTaskTool(pi, taskManager)
    registerBindTaskTool(pi, taskManager)

    // Start the tracker
    const jobQueue = new JobQueue()
    const summarizer = new Summarizer({
        summarizerProvider: trackerConfig.summarizerProvider,
        summarizerModel: trackerConfig.summarizerModel,
        jobQueue,
        taskManager,
        useGate: trackerConfig.useGate,
    })
    summarizer.start()

    const tracker = new Tracker({
        taskManager,
        jobQueue,
        summarizer,
        turnsThreshold: trackerConfig.turnsThreshold,
        initialIntervalMin: trackerConfig.initialIntervalMin,
        maxIntervalMin: trackerConfig.maxIntervalMin,
        treeTimeoutMs: trackerConfig.summaryTimeoutMs,
    })

    pi.on("session_start", async (_event, ctx) => {
        tracker.start(ctx)
    })

    pi.on("agent_start", async (_event, ctx) => {
        tracker.onAgentStart(ctx)
    })

    pi.on("agent_settled", async (_event, ctx) => {
        tracker.onAgentSettled(ctx)
    })

    pi.on("session_before_tree", async (event, ctx) => {
        const outcome = await tracker.flushTree(ctx, event.signal)
        if (outcome === "ok") return
        if (outcome !== "aborted" && ctx.hasUI) ctx.ui.notify(TREE_CANCEL_MESSAGES[outcome], "warning")
        return { cancel: true }
    })

    // Pi replaces the session after this event, so the last increment runs here.
    // One deadline covers both waiting for the running job and the final run.
    pi.on("session_shutdown", async (event, ctx) => {
        const deadline = Date.now() + trackerConfig.summaryTimeoutMs
        tracker.shutDown()
        await summarizer.stopAndWait(trackerConfig.summaryTimeoutMs)
        await tracker.flushOnShutdown(ctx, SHUTDOWN_SUMMARY_REASONS[event.reason], deadline - Date.now())
    })
}

function startTrackerError(pi: ExtensionAPI, message: string) {
    pi.on("session_start", async (_event, ctx) => {
        if (ctx.hasUI) {
            ctx.ui.notify(`tracker start failed: ${String(message)}`)
        }
    })
}
