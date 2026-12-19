import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { initSchema } from "../src/sqlite.ts"
import { createFindTasksTool, registerFindTasksTool } from "../src/tools/find-tasks.ts"
import { createGetTaskTool, registerGetTaskTool } from "../src/tools/get-task.ts"
import { type FakeApi, type Harness, createFakeApi, createHarness } from "./helpers.ts"

describe("TaskManager.findTasks", () => {
    let harness: Harness

    beforeEach(() => {
        harness = createHarness()
    })

    afterEach(() => {
        harness.cleanup()
    })

    const find = (query: string) => harness.taskManager.findTasks({ query })

    it("ranks a title hit above a description hit", () => {
        harness.taskManager.createTask({ title: "b-notes", description: "rollout plan" })
        harness.taskManager.createTask({ title: "a-rollout" })

        const result = find("rollout")!
        expect(result.best.task.title).toBe("a-rollout")
        expect(result.others.map((o) => o.title)).toEqual(["b-notes"])
    })

    it("requires every keyword (AND)", () => {
        harness.taskManager.createTask({ title: "argocd-migration", goal: "move to ArgoCD" })
        harness.taskManager.createTask({ title: "cloud-armor", goal: "install armor" })

        expect(find("ArgoCD migration")!.best.task.title).toBe("argocd-migration")
        expect(find("ArgoCD armor")).toBeUndefined()
    })

    it("ignores keywords shorter than 3 characters when FTS5 can search another keyword", () => {
        harness.taskManager.createTask({ title: "argocd-migration" })

        expect(find("ArgoCD 迁移")!.best.task.title).toBe("argocd-migration")
    })

    it("falls back to LIKE when every keyword is shorter than 3 characters", () => {
        harness.taskManager.createTask({ title: "log-fix", goal: "修复日志缺失" })
        harness.taskManager.createTask({ title: "other", goal: "unrelated" })

        const result = find("日志")!
        expect(result.best.task.title).toBe("log-fix")
        expect(result.others).toEqual([])
    })

    it("requires every short keyword in the LIKE fallback", () => {
        harness.taskManager.createTask({ title: "a", goal: "日志 迁移" })
        harness.taskManager.createTask({ title: "b", goal: "日志" })

        const result = find("日志 迁移")!
        expect(result.best.task.title).toBe("a")
        expect(result.others).toEqual([])
    })

    it("treats LIKE wildcards and FTS5 syntax characters as plain text", () => {
        harness.taskManager.createTask({ title: "plain", goal: "nothing special" })
        harness.taskManager.createTask({ title: "percent", goal: "reach 50% coverage" })

        expect(find("%")!.best.task.title).toBe("percent")
        expect(find("_")).toBeUndefined()
        expect(find('say "hi" AND OR')).toBeUndefined()
    })

    it("finds a Jira key", () => {
        harness.taskManager.createTask({ title: "x", jiraKeys: ["PASHA-12868"] })

        expect(find("PASHA-12868")!.best.task.jiraKeys).toEqual(["PASHA-12868"])
    })

    it("rejects a query without keywords", () => {
        expect(() => find("   ")).toThrow("at least one keyword")
    })

    it("returns undefined when nothing matches", () => {
        harness.taskManager.createTask({ title: "deploy-api" })

        expect(find("zebra-unknown")).toBeUndefined()
    })

    it("returns at most 3 distinct tasks: one in full, two as summaries", () => {
        for (const prefix of ["a", "b", "c", "d", "e"]) harness.taskManager.createTask({ title: `${prefix}-rollout` })

        const result = find("rollout")!
        expect(result.others).toHaveLength(2)
        const titles = [result.best.task.title, ...result.others.map((o) => o.title)]
        expect(new Set(titles).size).toBe(3)
        expect(Object.keys(result.others[0]!).sort()).toEqual(["jiraKeys", "status", "title"])
    })

    it("returns the active sessions of the best task only", () => {
        harness.taskManager.createTask({ title: "a-rollout" })
        harness.taskManager.createTask({ title: "b-rollout" })
        const metadata = { sessionFile: "/s.jsonl", cwd: "/w", bindingBaselineEntryId: "e1" }
        harness.taskManager.bindTask({ title: "a-rollout", sessionId: "s1" }, metadata)
        harness.taskManager.bindTask({ title: "b-rollout", sessionId: "s2" }, metadata)

        const { best } = find("rollout")!
        expect(best.activeSessions).toHaveLength(1)
        expect(best.activeSessions[0]!.taskTitle).toBe(best.task.title)
    })

    it("keeps the index in sync on update and delete", () => {
        harness.taskManager.createTask({ title: "t", goal: "alpha-goal" })
        harness.taskManager.updateTask({ title: "t", summary: "zebra-note" })
        expect(find("zebra-note")!.best.task.title).toBe("t")

        harness.taskManager.updateTask({ title: "t", summary: "other-text" })
        expect(find("zebra-note")).toBeUndefined()

        harness.taskManager.delTask({ title: "t" })
        expect(find("alpha-goal")).toBeUndefined()
    })
})

describe("schema v2 -> v3 migration", () => {
    let harness: Harness

    beforeEach(() => {
        harness = createHarness()
    })

    afterEach(() => {
        harness.cleanup()
    })

    const makeV2 = (path: string): DatabaseSync => {
        const db = new DatabaseSync(path)
        db.exec("PRAGMA journal_mode = WAL")
        db.exec(`
            CREATE TABLE tasks (
                title TEXT PRIMARY KEY NOT NULL, jira_keys TEXT NOT NULL DEFAULT '[]', goal TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo', priority TEXT NOT NULL DEFAULT 'p2',
                progress TEXT NOT NULL DEFAULT '0', summary TEXT, next_action TEXT, blocker TEXT, due_date TEXT,
                revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE session_bindings (
                session_id TEXT PRIMARY KEY NOT NULL, task_title TEXT NOT NULL REFERENCES tasks(title),
                session_file TEXT NOT NULL, cwd TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
                bound_at TEXT NOT NULL, unbound_at TEXT, binding_baseline_entry_id TEXT NOT NULL,
                last_summarized_entry_id TEXT NOT NULL
            );
            INSERT INTO tasks (title, goal, summary) VALUES ('old-task', 'migrate me', 'zebra-old');
            INSERT INTO session_bindings VALUES ('s1', 'old-task', '/s', '/w', 1, 'now', NULL, 'e1', 'e1');
            PRAGMA user_version = 2;
        `)
        return db
    }

    const snapshot = (db: DatabaseSync) => [
        db.prepare("SELECT * FROM tasks ORDER BY title").all(),
        db.prepare("SELECT * FROM session_bindings ORDER BY session_id").all(),
    ]

    const backupsIn = (dir: string) => readdirSync(dir).filter((file) => file.includes(".v2-backup-"))

    it("migrates in place, keeps data identical, and leaves a v2 backup", () => {
        const db = makeV2(join(harness.tempDir, "v2.db"))
        const before = snapshot(db)

        initSchema(db)

        expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 3 })
        expect(snapshot(db)).toEqual(before)
        expect(db.prepare(`SELECT title FROM task_search WHERE task_search MATCH '"zebra-old"'`).all()).toHaveLength(1)

        const backups = backupsIn(harness.tempDir)
        expect(backups).toHaveLength(1)
        const backup = new DatabaseSync(join(harness.tempDir, backups[0]!), { readOnly: true })
        expect(backup.prepare("PRAGMA user_version").get()).toEqual({ user_version: 2 })
        expect(snapshot(backup)).toEqual(before)
    })

    it("does not back up again once migrated", () => {
        const db = makeV2(join(harness.tempDir, "v2.db"))

        initSchema(db)
        initSchema(db)

        expect(backupsIn(harness.tempDir)).toHaveLength(1)
    })

    it("rolls back and stays at v2 when the migration fails", () => {
        const db = makeV2(join(harness.tempDir, "v2.db"))
        db.exec("CREATE TABLE task_search (x)")

        expect(() => initSchema(db)).toThrow("task_search already exists")

        expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 2 })
        expect(db.isTransaction).toBe(false)
        expect(db.prepare("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 1 })
    })

    it("lets a second connection that opened at v2 finish without error", () => {
        const path = join(harness.tempDir, "v2.db")
        const first = makeV2(path)
        const second = new DatabaseSync(path)
        initSchema(first)

        expect(() => initSchema(second)).not.toThrow()
        expect(second.prepare("SELECT count(*) AS n FROM task_search").get()).toEqual({ n: 1 })
    })

    it.each([1, 4])("rejects schema version %i without changing the database", (version) => {
        const db = new DatabaseSync(":memory:")
        db.exec(`PRAGMA user_version = ${version}`)

        expect(() => initSchema(db)).toThrow("Unsupported database schema version")
        expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: version })
    })

    it("does not back up a brand-new or in-memory database", () => {
        const fresh = join(harness.tempDir, "fresh.db")
        initSchema(new DatabaseSync(fresh))
        initSchema(new DatabaseSync(":memory:"))

        expect(existsSync(fresh)).toBe(true)
        expect(backupsIn(harness.tempDir)).toHaveLength(0)
    })
})

describe("tracker_find_tasks and tracker_get_task tools", () => {
    let harness: Harness
    let fakeApi: FakeApi

    beforeEach(() => {
        harness = createHarness()
        fakeApi = createFakeApi()
        harness.taskManager.createTask({ title: "deploy-api", goal: "ship the api" })
    })

    afterEach(() => {
        harness.cleanup()
    })

    it("find: returns the result as JSON text and structured details", async () => {
        const tool = createFindTasksTool(harness.taskManager)

        const result = await tool.execute("t1", { query: "deploy" }, undefined)

        const returned = JSON.parse(result.content[0]!.text)
        expect(returned.best.task.title).toBe("deploy-api")
        expect(result.details).toEqual({ result: returned })
    })

    it("find: says so when nothing matches", async () => {
        const tool = createFindTasksTool(harness.taskManager)

        const result = await tool.execute("t1", { query: "zebra-unknown" }, undefined)

        expect(result.content[0]!.text).toBe("No task matched all keywords.")
        expect(result.details).toEqual({ result: undefined })
    })

    it("find: fails fast when the signal is already aborted", async () => {
        const tool = createFindTasksTool(harness.taskManager)

        await expect(tool.execute("t1", { query: "deploy" }, AbortSignal.abort())).rejects.toThrow(
            "Task search was cancelled",
        )
    })

    it("get: returns the full task with its active sessions", async () => {
        harness.taskManager.bindTask(
            { title: "deploy-api", sessionId: "s1" },
            { sessionFile: "/s.jsonl", cwd: "/w", bindingBaselineEntryId: "e1" },
        )
        const tool = createGetTaskTool(harness.taskManager)

        const result = await tool.execute("t1", { title: "deploy-api" }, undefined)

        const returned = JSON.parse(result.content[0]!.text)
        expect(returned.task).toMatchObject({ title: "deploy-api", goal: "ship the api" })
        expect(returned.activeSessions.map((s: { sessionId: string }) => s.sessionId)).toEqual(["s1"])
        expect(result.details).toEqual(returned)
    })

    it("get: rejects an unknown title with a readable error", async () => {
        const tool = createGetTaskTool(harness.taskManager)

        await expect(tool.execute("t1", { title: "nope" }, undefined)).rejects.toThrow(
            'No task found with title "nope"',
        )
    })

    it("get: fails fast when the signal is already aborted", async () => {
        const tool = createGetTaskTool(harness.taskManager)

        await expect(tool.execute("t1", { title: "deploy-api" }, AbortSignal.abort())).rejects.toThrow(
            "Task lookup was cancelled",
        )
    })

    it("registers both tools under their documented names", () => {
        registerFindTasksTool(fakeApi.api, harness.taskManager)
        registerGetTaskTool(fakeApi.api, harness.taskManager)

        expect([...fakeApi.tools.keys()].sort()).toEqual(["tracker_find_tasks", "tracker_get_task"])
    })
})
