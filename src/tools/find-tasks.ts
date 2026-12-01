import { Type } from "typebox"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import type { TaskManager } from "../sqlite.ts"
import { trackerLogger } from "../logger.ts"

export function createFindTasksTool(taskManager: TaskManager) {
    return {
        name: "tracker_find_tasks",
        label: "Find tasks",
        description:
            "Search tracked tasks by keywords. Returns the best match with full details and up to two more candidates " +
            "with only title, status, and Jira keys. Use tracker_get_task to expand a candidate.",
        promptSnippet: "Search tracked tasks by 2 to 4 keywords.",
        parameters: Type.Object({
            query: Type.String({
                minLength: 1,
                maxLength: 200,
                description:
                    "2 to 4 space-separated keywords from a previous task, such as a project name, a Jira key, or a tool name. " +
                    "Do not pass a full sentence. A task must contain ALL keywords. " +
                    "Keywords shorter than 3 characters are ignored when at least one keyword has 3 or more characters. " +
                    "If nothing matches, retry with fewer keywords or in the language the task text is written in. " +
                    "Searches task title, Jira keys, goal, description, summary, next action, and blocker.",
            }),
        }),
        executionMode: "sequential" as const,
        async execute(_toolCallId: string, params: { query: string }, signal: AbortSignal | undefined) {
            if (signal?.aborted) {
                throw new Error("Task search was cancelled")
            }

            const result = taskManager.findTasks({ query: params.query })
            trackerLogger.info("task_search_completed", {
                resultCount: result === undefined ? 0 : 1 + result.others.length,
            })
            const text = result === undefined ? "No task matched all keywords." : JSON.stringify(result, null, 2)
            return { content: [{ type: "text" as const, text }], details: { result } }
        },
    }
}

export function registerFindTasksTool(api: ExtensionAPI, taskManager: TaskManager): void {
    api.registerTool(createFindTasksTool(taskManager))
}

export default registerFindTasksTool
