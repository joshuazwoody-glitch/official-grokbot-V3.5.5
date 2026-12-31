# Stage 2 — SQLite agent store design

Status: design baseline, written before replacing any live storage code. Scope is agent configuration, conversation history, MCP configuration, and task persistence only. General DAG scheduling, worker messaging, and memory are explicitly out of scope.

## Existing store contract

`createFileAgentStore({ dataDir, maxHistoryMessages, maxRecordBytes })` is synchronous to construct and exposes the following asynchronous methods:

| Method | Existing behavior / key |
|---|---|
| `saveAgentConfig(agentId, config)` | Secret-redacts and validates config; replaces the config record for one agent. |
| `getAgentConfig(agentId)` | Returns config or `null`. |
| `listAgents()` | Returns `[{ agentId, config }]`. |
| `saveMcpServerConfig(config)` | Secret-redacts and replaces one MCP manifest keyed by `config.id`. |
| `getMcpServerConfig(serverId)` | Returns config or `null`. |
| `listMcpServerConfigs()` | Returns all stored MCP configs. |
| `deleteMcpServerConfig(serverId)` | Deletes one manifest; returns boolean. |
| `loadHistory(agentId)` | Returns ordered history items, defaulting to `[]`. |
| `appendHistory(agentId, items)` | Appends, prunes old screenshots (keeps the newest three image-bearing items), and caps history at `maxHistoryMessages` (default 500). |
| `createTask(task)` | Creates a task once; duplicate composite identity is rejected. Initializes bounded graph metadata and event history. |
| `updateTask(agentId, taskId, patch)` | Applies permitted task fields and appends a redacted event (last 200 retained). |
| `getTask(agentId, taskId)` | Returns task or `null`. |
| `listTasks(agentId)` | Returns one agent's tasks ordered by descending `startedAt`. |
| `listAllTasks({ limit })` | Returns all agents' tasks, default limit 200, maximum 1000, ordered by descending `startedAt`. |

Identifiers and validation must remain compatible: agent IDs use `[A-Za-z0-9][A-Za-z0-9._:-]{0,63}`; task IDs use `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`; MCP IDs use `[a-z][a-z0-9-]{1,62}`. Agent and MCP configuration reject credential values and retain secret references.

## Existing JSON formats and relationships

The root passed as `dataDir` is currently laid out as follows (the system passes `<system dataDir>/agents`):

| Relative path | JSON record |
|---|---|
| `agents/<agentId>.config.json` | `{ agentId, config, updatedAt }` |
| `agents/<agentId>.history.json` | `{ items: [...], updatedAt }`; a missing file means empty history. |
| `mcp-servers/<serverId>.json` | `{ serverId, config, updatedAt }` |
| `tasks/<agentId>/<taskId>.json` | Full task object: `agentId`, `taskId`, `input`, `status`, `toolCalls`, `startedAt`, `heartbeatAt`, `assignedRole`, `parentTask`, `dependencies`, `attempt`, `maxAttempts`, `events`, and optional `updatedAt`, `output`, `error`, `finishedAt`. |

Agent config and history are keyed by agent ID. MCP manifests are globally keyed by server ID. Tasks are keyed by the composite `(agentId, taskId)`. Task parent references and dependency references point to other composite task IDs; dependency records can refer to tasks that have not yet been created, so the first schema will not impose foreign keys on these JSON references. Event records are embedded in their task record.

## Consumers of the contract

- `packages/agent-runtime/src/runtime.mjs`: validates and uses `loadHistory`, `appendHistory`, `createTask`, and `updateTask`. It creates a task, appends the user's first message, repeatedly reads/appends model and tool history, and updates task status, output, heartbeats, and events.
- `packages/agent-runtime/src/orchestrator.mjs`: uses `getTask`, `createTask`, `updateTask`, and `listAllTasks` for parent/child delegation records, dependency checks, event updates, cancellation outcomes, and stale-task reconciliation. It also receives agent config through the system callback.
- `packages/agent-runtime/src/system.mjs`: creates the store and uses `saveAgentConfig`, `getAgentConfig`, `listAgents`, the four MCP config methods, `listTasks`, `listAllTasks`, and `getTask`. It exposes task/config operations to the runtime host. MCP configs are loaded at startup and used to reconnect servers.
- Runtime-host and dashboard code call the system facade; they do not own or directly mutate the agent store.

The store factory must remain synchronously constructible because `createGrokBotSystem()` is currently synchronous. The SQLite implementation will therefore expose a shared lazy `initialize()` promise and have every asynchronous method await readiness; system initialization will explicitly await it first. This avoids changing the public system factory signature.

## Existing write paths and atomicity gaps

- Agent config: per-path in-process promise queue; write to a unique temporary file, fsync, rename, chmod. Cross-process coordination is not provided.
- MCP config: same atomic replace pattern and per-path in-process queue. Delete currently unlinks directly without joining that queue.
- Conversation history: per-agent in-process queue; read/append/prune/write is one queued operation but not cross-process safe.
- Task create: exclusive file create (`wx`) prevents overwriting an existing task.
- Task update: per-task in-process queue around read/patch/write. Event append and task-field changes are written as one JSON replacement.
- Reads enumerate JSON directories and parse records; malformed JSON fails rather than being silently ignored.

SQLite must make each mutation atomic across independent connections/processes. The task row and its embedded event history will update in one transaction. History append will perform read/prune/append/write in one `BEGIN IMMEDIATE` transaction. A new optional `createTaskWithHistory(task, agentId, items)` operation will let runtime startup persist the initial task and first user-history item together; both file and SQLite implementations will provide it, while the runtime keeps a compatibility fallback to the existing two calls for injected third-party stores.

## Proposed SQLite schema and behavior

Use the Stage 1 built-in `node:sqlite` adapter only; no native npm binding or paid service.

- `agent_configs(agent_id PRIMARY KEY, config_json, updated_at)`
- `agent_histories(agent_id PRIMARY KEY, items_json, updated_at)`
- `mcp_server_configs(server_id PRIMARY KEY, config_json, updated_at)`
- `tasks(agent_id, task_id, started_at, status, record_json, PRIMARY KEY(agent_id, task_id))`
- `legacy_imports(source_path PRIMARY KEY, sha256, entity_type, entity_key, imported_at)`
- `legacy_import_conflicts(id PRIMARY KEY, source_path, sha256, entity_type, entity_key, reason, raw_json, detected_at)`

Use STRICT tables, JSON validity checks where supported, indexes for task ordering/status, foreign-key enforcement, WAL, FULL synchronous durability, and bounded busy timeout. Preserve the complete original task JSON payload so unknown/forward-compatible fields survive. Keep query columns only for keys and common ordering/filter fields.

## Legacy migration and recovery rules

1. Keep `createFileAgentStore()` unchanged and available as the explicit fallback. Add a separate SQLite-backed factory behind the same asynchronous method contract.
2. Default the SQLite database to a sibling file under the store root (not inside the legacy JSON subdirectories). Scan only the known legacy directories and deterministic filename patterns.
3. Parse and validate each source record against its path and expected wrapper shape. Never delete, rename, truncate, or rewrite a legacy JSON file.
4. Import one source file per SQLite transaction. Insert its data row and its source path + SHA-256 manifest row in the same transaction. This makes each file atomic and permits resume after a crash: already imported files with the same checksum are skipped; remaining files are retried.
5. If a source path's bytes change after import, or its target primary key already exists without a matching import manifest, write the raw legacy JSON and conflict details to `legacy_import_conflicts`, then fail initialization with a typed conflict error. Do not overwrite the database row or mark the source as imported. The original file remains untouched for manual reconciliation.
6. Invalid JSON, invalid IDs, mismatched wrapper IDs, and oversized records fail closed with the source path in the error; source files remain intact. A later retry can proceed after the source is corrected.
7. Duplicate initialization and repeated imports are idempotent for unchanged source files. A crash during one file transaction leaves neither a partial data row nor a false manifest entry.
8. Do not silently fall back to file writes after a SQLite error; that could create divergent stores. File fallback is explicit through `agentStoreBackend: 'file'`. It is a rollback path for deployments still using the legacy JSON dataset, not a transparent mirror of writes already accepted by SQLite: after cutover, switching to file mode will not include newer SQLite-only changes. Keep the SQLite database and legacy JSON sources intact when changing backends.

## Compatibility and verification plan

- Preserve all 14 existing method names, argument shapes, return values, null/boolean semantics, sorting, limits, secret redaction, screenshot pruning, and task/event bounds.
- Keep `createFileAgentStore` as the behavioral reference. Run the same contract tests against file and SQLite stores.
- Test empty database initialization, every legacy record type, exact IDs and relationships, malformed/conflicting source records, interruption after partial import and retry, duplicate initialization, database reopen, transaction rollback, same-task duplicate creation, and concurrent writes through multiple independent store instances.
- Current CI verifies concurrent writes through independent SQLite connections in one process. Add a child-process write test before calling multi-process concurrency acceptance complete; SQLite's own transaction locking and busy timeout are configured for multi-process access.
- Verify Node.js 22.22.3 on Linux and Windows as well as the normal current Node 22 jobs.
- Do not begin DAG scheduling, worker messaging, durable memory, or artifact exchange in this stage.
