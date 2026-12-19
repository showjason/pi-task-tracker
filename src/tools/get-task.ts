import { Type } from "typebox"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import type { TaskManager } from "../sqlite.ts"

export function createGetTaskTool(taskManager: TaskManager) {
    return {
        name: "tracker_get_task",
        label: "Get task",
        description:
            "Get the full details of one task by its exact title, including the sessions currently bound to it. " +
            "Use it to expand a candidate returned by tracker_find_tasks.",
        promptSnippet: "Get one task's full details by exact title.",
        parameters: Type.Object({
            title: Type.String({ description: "Exact task title" }),
        }),
        executionMode: "sequential" as const,
        async execute(_toolCallId: string, params: { title: string }, signal: AbortSignal | undefined) {
            if (signal?.aborted) {
                throw new Error("Task lookup was cancelled")
            }

            const detail = taskManager.getTaskDetail(params.title)
            if (detail === undefined) {
                throw new Error(`No task found with title "${params.title}"`)
            }

            return { content: [{ type: "text" as const, text: JSON.stringify(detail, null, 2) }], details: detail }
        },
    }
}

export function registerGetTaskTool(api: ExtensionAPI, taskManager: TaskManager): void {
    api.registerTool(createGetTaskTool(taskManager))
}

export default registerGetTaskTool
