# Agent tools

Pi calls these tools while you work. Normally, describe what you need in
natural language and let Pi select a tool.

## `tracker_create_task`

Creates a task. The title must be unique.

| Parameter | Required | Description |
| --- | --- | --- |
| `title` | Yes | Unique task title |
| `goal` | No | Definition of done |
| `description` | No | Task context and scope |
| `jiraKeys` | No | Related Jira issue keys, as a string array |
| `priority` | No | `p0`, `p1`, `p2`, or `p3`; default: `p2` |
| `dueDate` | No | Due date in `YYYY-MM-DD` format |

Example prompt: `Create a task named "deploy-api-v2" to deploy the new API.`

## `tracker_bind_task`

Binds the current Pi session to an existing task.

| Parameter | Required | Description |
| --- | --- | --- |
| `title` | Yes | Exact title of the existing task |

Example prompt: `Bind this session to "deploy-api-v2".`

## `tracker_find_tasks`

Searches task titles, Jira keys, goals, descriptions, summaries, next actions,
and blockers. It returns at most three tasks: the best match with full details
and active session bindings, plus up to two candidates with title, status, and
Jira keys. Use `tracker_get_task` to inspect another candidate.

| Parameter | Required | Description |
| --- | --- | --- |
| `query` | Yes | Space-separated keywords, up to 200 characters |

For example, ask Pi: `Find the task about the API rollout.`

Search uses literal text, not synonyms. Participating keywords must all match
somewhere in the task. When any keyword has at least three Unicode characters,
the search uses SQLite FTS5 and ignores shorter keywords. For example,
`ArgoCD migration` searches only for `ArgoCD`. When all keywords are shorter than
three characters, the search uses `LIKE` and requires all of them to match.
That fallback orders tasks by update time, not relevance.

If there is no match, try fewer keywords or words that appear in the task.

## `tracker_get_task`

Returns the full task and its active session bindings.

| Parameter | Required | Description |
| --- | --- | --- |
| `title` | Yes | Exact, case-sensitive task title |

Example prompt: `Show me the full details of "deploy-api-v2".`

## `tracker_apply_summary`

This tool is internal to the isolated summary process. Do not call it directly.
