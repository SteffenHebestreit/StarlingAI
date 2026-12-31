# REST API, WebSocket, And Streaming

<p align="center">
  <img src="../assets/brand/swarmLogo.svg" alt="StarlingAI logo" width="180" />
</p>

The StarlingAI gateway exposes four externally useful surfaces for interacting with the agent swarm. These interfaces are domain-agnostic — they work the same way regardless of what kind of task the swarm is handling.

- REST endpoints under `/api/*`
- WebSocket RPC at `/ws`
- AG-UI token streaming at `/api/chat/stream`
- A2A JSON-RPC at `/a2a/v1` (and the deprecated legacy route `/a2a/agents/:name`)

See also: [Security Model](security.md) · [Architecture & Design](architecture.md)

## Authentication

Most HTTP routes and the WebSocket upgrade require a JWT.

Recommended transport:

```http
Authorization: Bearer <token>
```

The WebSocket path also accepts a query token:

```text
ws://localhost:8765/ws?token=<jwt>
```

Generate tokens with:

```bash
pnpm token
pnpm sai token
```

Under multi-user auth (`auth.enabled`) a signed token counts only while its account still signs in. A token of a deleted account is refused, and so is one whose role, read from the account's record or from the token, neither core nor a loaded extension declares: `401` on HTTP, close code 4401 on the WebSocket. Such an account cannot sign in either: `POST /api/auth/login` answers `401` after the password check. See [Security Model](security.md#roles-nobody-declares).

Scene webhooks are the main exception: `POST /api/scenes/:name/run` can authenticate with either a Bearer token or the scene webhook secret via `?key=` or `X-Scene-Key`. `POST /api/jobs/:name/run` takes a job's `api` trigger `webhookKey` the same way, via `?key=` or `X-Job-Key`. A caller with neither a valid token nor a valid key gets `401` whether or not the scene or job exists, and the gateway decides that before it looks the name up, so the time of the answer does not depend on the name either. Only an authenticated caller is told that a name is unknown (`404`).

## Health And Status

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/healthz` | returns `{ "status": "ok" }` |
| `GET` | `/readyz` | answers without a token: readiness, deployment-mode dependencies, latest event-loop lag, and in-flight provider activity (producing / prefill / stalled), and no number of sessions (`GET /api/status` lists the caller's); clustered modes return `503` when Redis or PostgreSQL is unavailable |
| `GET` | `/api/status` | authenticated summary of uptime and active sessions; under multi-user auth only the sessions the caller may see (its own and unowned ones, every one for an admin), as the socket's session list |
| `GET` | `/api/cost/summary` | authenticated token use and estimated cost of the last `?range=` days (1 to 90, default 30): the deployment's totals, by day, by agent and by model (every ephemeral agent as one `ephemeral`, since the model named it after its work, except to an admin), and `bySession`, the 25 largest sessions (a sub-agent run is listed under its own id); under multi-user auth only those the caller may open, its own and unowned ones, archived ones included, every one for an admin; with auth off every session |
| `GET` | `/api/runtime/status` | authenticated component health snapshot |
| `GET` | `/api/health/subsystems` | authenticated deep self-checks (embeddings, vector store, graph, telemetry, event loop, provider activity, and a sandbox canary: a `docker run` through shell_exec must hand back what it printed on stdout and on stderr, else `degraded`, never 503; a verdict serves 5 minutes, carries `checkedAt` and `ageMs` (its age on the gateway's clock), and is not re-measured while a turn is running); 503 if any subsystem is unavailable |
| `GET` | `/api/observability/recovery-nets` | authenticated firing counts per orchestration recovery net (which autopilots actually fire) |

## REST Endpoints

### Unexpected Errors

An error a route did not expect (a store that is down, a file that does not parse) is answered with the route's own status, `500` or `502`, and a fixed text:

```json
{ "error": "The gateway could not complete this request. Its log says why.", "code": "internal_error" }
```

The error itself is in the gateway's log alone, with the route it ended. `/api/app/:id/*` answers a page and not a client of the API: an app that cannot be reached is `502` with the plain text `App '<id>' is not reachable.` What a route says of the request itself (a missing field, a path outside the workspace, something that is not there) keeps its own text, and so does a refusal that says what to change, such as a model endpoint a policy keeps out or a knowledge-base registry that cannot be read, with the route's status. Some routes that change something still answer the operator who called them with the error's own text.

### Avatar

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/avatar/:file` | a file of the avatar that an interface of one's own can show ([avatar.md](avatar.md)), from the workspace's state folder. No token, and readable by a page on any origin. `avatar.json` answers `204` where the installation has no avatar, any other file `404` |

### Workspace Previews

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/workspace/site/<folder>/<file>?token=<jwt>` | `<folder>`: a folder of the workspace as base64url. Redirects to the next address, with the other parameters. With `Authorization: Bearer` in place of `?token=` it gives the file at once |
| `GET` | `/api/workspace/site/~<key>/<file>` | a file of that folder; the key is the permission |
| `GET` | `/api/workspace/preview?root=<folder>&file=<file>&token=<jwt>` | redirects to the same address |

This is how a page or a site the assistant made is shown, with its stylesheet, its pictures and its next page. The dashboard shows it in a frame with `sandbox="allow-scripts"`, and its content policy says the same, so that it holds in a tab of its own as well: the page has no origin, and a browser sends no cookie for one. The permission therefore stands in the path, where everything the page asks for beside itself inherits it. The key opens this one folder for reading, no other route takes it, and it ends with the sign-in it was made from. The sign-in stands nowhere a script of the page could read it.

### Live App Proxy

| Method | Path | Notes |
| --- | --- | --- |
| `ANY` | `/api/app/:id/*` | reverse-proxy to a running `serve_app` container (auth: `?token=` once → cookie, or `Authorization: Bearer`) |
| `ANY` | `/api/app/:id` | redirects to `/api/app/:id/` (preserves `?token=`) |

The `backend_coder` agent builds a Node/Express app under `generated/<dir>` and launches it with the `serve_app` tool, which runs it as a dedicated container (`sai-app-<id>`) on the gateway's docker network (`SAI_APP_NETWORK`, default `starlingai-app`). The gateway forwards authenticated requests to the container by name and injects a `<base href="/api/app/<id>/">` into HTML so relative asset and `/api/...` URLs resolve under the subpath. The first navigation carries `?token=<jwt>`, mirrored into a path-scoped `HttpOnly` cookie so sub-resource requests authenticate. Static sites/decks do **not** use this: they come [out of the workspace](#workspace-previews). `serve_app` is Tier 3 (per-call approval); apps are in-process state and do not survive a gateway restart. Env: `SAI_APP_NODE_IMAGE` (default `node:26-alpine`), `SAI_APP_PORT` (3000), `SAI_APP_HEALTH_TIMEOUT_MS` (180000), `SAI_APP_MAX` (5).

### Sites

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/sites` | list redacted site credentials |
| `POST` | `/api/sites/:hostname` | create or update a dashboard-managed site |
| `DELETE` | `/api/sites/:hostname` | remove a dashboard-managed site |

Config-file sites are read-only from the dashboard API.

### Guardrails

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/guardrails` | current guardrail state |
| `PUT` | `/api/guardrails` | partial update |
| `POST` | `/api/guardrails/reset` | reset to config defaults |

### Model Presets

The dashboard "Local ⇄ Claude" switch. A preset is a named alternate for the
default chat model (`agents.defaults.modelPresets`); an implicit `claude`
preset (model `providers.anthropic.defaultModel`, default
`anthropic/claude-sonnet-4-6`) appears whenever Claude is usable — a config
`apiKey` (`sk-ant-api...`, pay-per-use) or `authToken` (`sk-ant-oat...`), **or**
a browser-connected subscription token (see Anthropic Subscription OAuth below).
While a preset is active the whole swarm — orchestrator and every sub-agent,
including agents with their own model override — runs on the preset model, the
previous primary becomes the failover fallback, the routing/synthesis tier
ladder is bypassed, and embeddings stay on the local provider. The choice
persists in the runtime overlay and is audit-logged as `model_preset_switched`,
with `via` saying whether it came from here or from the chat.

The chat can do the same: "switch to Claude", typed or spoken, reaches the
orchestrator's `switch_model` tool. It asks for approval on every call and, under
multi-user auth, takes the `admin` role. A turn nobody can approve in is refused.

The model setup is one setting for every user, so under multi-user auth every
`POST` on this page answers `403` to anyone below `admin`: the switch, the
Claude login and logout, the Claude model and its refresh. Without auth there is
one operator and no role to ask for. The `GET` says which applies as
`canChange`, and the dashboard shows the switch only when it is true.

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/models/preset` | active preset, default model, the switchable preset list, and `canChange` for this caller |
| `POST` | `/api/models/preset` | body `{ "preset": "claude" }` to activate, `{ "preset": null }` to return to the local default |

### Anthropic Subscription OAuth

The "Connect Claude" browser-verification flow — the same PKCE login Claude
Code uses, producing a Claude Pro/Max **subscription** access+refresh token so
the swarm runs on Claude billed to the subscription instead of API pay-per-use.
The dashboard is the PKCE client: `start` returns the authorize URL plus the
verifier/state it holds; the operator authorizes on `claude.ai`, copies the
`code#state` the callback page shows, and `complete` exchanges it. The token
set is **encrypted at rest** in the gateway credential store
(`credentials/store.ts`), auto-refreshed, and sent only to Anthropic as the
`Authorization` header — never placed in a model prompt or sent to another
provider. Subscription tokens are Claude-Code-scoped, so the provider injects
the required Claude Code system identity as the first system block on each call.

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/models/anthropic/oauth/status` | `{ connected, expiresAt }` |
| `POST` | `/api/models/anthropic/oauth/start` | returns `{ authorizeUrl, verifier, state }` (PKCE; dashboard holds verifier/state) |
| `POST` | `/api/models/anthropic/oauth/complete` | body `{ code, verifier, state }` → exchanges + stores the token set |
| `POST` | `/api/models/anthropic/oauth/disconnect` | clears the stored token; reverts an active `claude` preset to local |
| `GET` | `/api/models/anthropic/model` | current Claude model for the implicit preset + curated choices |
| `POST` | `/api/models/anthropic/model` | body `{ "model": "claude-opus-4-8" }` → sets `providers.anthropic.defaultModel` (free-text ids accepted); applies immediately |

> Using a subscription token from a third-party app is the operator's call —
> Anthropic intends these tokens for Claude Code. The API-key path
> (`providers.anthropic.apiKey`) is the officially-sanctioned alternative.
> Requires `SAI_MASTER_KEY` (the credential store's encryption key) to be set.

### Model Profiles

The dashboard's **Models** page (`/models`). A model profile says how to talk to
a model: its thinking switch, its levels, its sampling (see
[model-profiles.md](model-profiles.md)). These routes list the models the config
names with the profile each resolves to and the source of every field (a
built-in, the config files, or the runtime overlay), read what a model's server
says about it, preview and save profile edits, and run the probe.

Writes follow the Model Presets rule: under multi-user auth they answer `403` to
anyone below `admin`, and the `GET` says which applies as `canChange`. A save goes
to the runtime overlay (as the difference from a config-file profile of the same
name), applies on the next model call, and is audit-logged as
`model_profile_saved`. Taking the runtime copy off (`model_profile_reverted`)
puts the config files' version back in force. No response carries a server
address or a key.

A probe sends real requests to the model and takes minutes, so it runs in the
background and the page polls it. One runs at a time: on llama-swap it loads the
model it measures, which can unload another. Finished probes are kept in memory
for a while, never on disk.

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/models/profiles` | `{ models, builtins, configured, separateRuntimeLayer, watchFingerprints, fingerprintChanges, runningProbe, canChange }`; each model has `fields: [{ path, value, source }]` |
| `GET` | `/api/models/server-info?id=<configured id>` | the model server's facts (context per slot, slots, file, template conventions); never loads a model; only configured ids; `server.kind: "refused"` when a model-endpoint policy refuses the server, which is then not contacted |
| `POST` | `/api/models/profiles/preview` | body `{ name, profile }` (`profile: null` previews a removal) → `{ models: [{ id, appliedBefore, appliedAfter, changes }] }`; `400 { errors }` for an invalid profile, an unknown field included |
| `PUT` | `/api/models/profiles/:name` | admin; body `{ profile }` → saved to the runtime overlay; returns the `GET` payload |
| `DELETE` | `/api/models/profiles/:name` | admin; takes the runtime copy off; `404` when there is none |
| `GET` | `/api/models/profiles/export` | `{ names, text }`: the runtime overlay's profiles as config text, each as it is in force |
| `POST` | `/api/models/probe` | admin; body `{ id, parts?, repeats? }` (parts of `thinking`, `tools`, `json`, `vision`; repeats 1-5) → `202 { job }`; `409` while another probe runs; `403` when a model-endpoint policy refuses the model's server (every request of a running probe is judged too) |
| `GET` | `/api/models/probe/:jobId` | `{ job }`: state, progress lines, and when done `result: { server, report, suggestion, changes }` |
| `POST` | `/api/models/probe/:jobId/cancel` | admin; aborts the probe's requests |
| `POST` | `/api/models/fingerprints/acknowledge` | admin; body `{ key }` → takes a "different model behind this id" notice off the list |

### Agents

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/agents` | list configured sub-agents |
| `GET` | `/api/agents/resolve` | route a natural-language query |
| `PATCH` | `/api/agents/:name/model` | set allowed model fields, saved to the config overlay; `null` clears one, and so does an empty `primary` |
| `GET` | `/api/agents/outcomes` | aggregate agent outcome statistics |

`GET /api/agents/resolve` query parameters:

| Param | Values |
| --- | --- |
| `query` | required free text |
| `minConfidence` | `high`, `medium`, or `low` |

Example response shape:

```json
{
  "query": "browser automation for login forms",
  "minConfidence": "medium",
  "mode": "hybrid",
  "results": [],
  "weakCandidates": [],
  "gated": false
}
```

### Scenes

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/scenes` | list config and store scenes; any signed-in account. A scene's `webhookKey` is masked (`••••••••`) |
| `POST` | `/api/scenes/:name` | create or update a dashboard scene. A masked `webhookKey` stands for the key stored for that scene; with none stored it is dropped |
| `DELETE` | `/api/scenes/:name` | delete a dashboard scene |
| `POST` | `/api/scenes/:name/run` | trigger an async scene job |
| `GET` | `/api/scenes/jobs` | list recent scene jobs, optionally filtered by status |
| `GET` | `/api/scenes/jobs/:jobId` | poll a scene job |
| `POST` | `/api/scenes/jobs/:jobId/cancel` | cancel a queued or running scene job |

`GET /api/jobs` lists the config and store jobs the same way, each `api` trigger's `webhookKey` masked as the dots and a code (`••••••••3fa9c01b`), since a trigger has no name. By the code `POST /api/jobs/:name` gives each trigger its own key back, whichever triggers were added, deleted or moved in the same save. A code that names no stored key (the key was changed or deleted, or the gateway has restarted since the list was read) is answered with `400`, and nothing is saved. A webhook key alone runs its scene or job without a token, so no list shows it; the RPC lists (`scenes.list`, `jobs.list`) leave it out.

`POST /api/scenes/:name/run` (and `POST /api/jobs/:name/run`) take optional `{ "params": { "key": "value" } }`. Each value a scene's task reads (for a job, through a step's `params`) is screened as untrusted input before it is templated in: prompt-injection patterns, and at most `guardrails.maxInputLength` characters (32000 by default). A refused value answers `400` with `{ error, param }` and queues nothing. A key no task reads is not screened. The same screen runs on `/run` and `/job` in `chat.send`, where a refused parameter answers `accepted: false` with a `blocked` status that names it, and on an MCP `scene__<name>` call, where it covers the `context` as well and a refusal answers `isError` (see [security.md](security.md#layer-1--input-scanner)).

`POST /api/scenes/:name/run` returns immediately:

```json
{
  "ok": true,
  "sceneName": "apply_jobs",
  "jobId": "...",
  "sessionId": "...",
  "status": "queued"
}
```

Polling `GET /api/scenes/jobs/:jobId` returns the current job record:

```json
{
  "id": "...",
  "sceneName": "apply_jobs",
  "sessionId": "...",
  "createdAt": "2026-03-15T11:59:58.000Z",
  "status": "running",
  "startedAt": "2026-03-15T12:00:00.000Z",
  "completedAt": "2026-03-15T12:04:12.000Z",
  "response": "...",
  "toolCallsExecuted": 6,
  "blocked": false,
  "progress": {
    "stage": "tool",
    "message": "Completed tool web_search",
    "percent": 48,
    "toolCallsRequested": 4,
    "toolCallsCompleted": 3,
    "approvalsRequested": 0,
    "subAgentsStarted": 1,
    "swarmTasksTotal": 2,
    "swarmTasksCompleted": 1,
    "lastEventAt": "2026-03-15T12:01:40.000Z",
    "lastEventType": "tool_call_completed"
  },
  "performance": {},
  "error": "..."
}
```

`GET /api/scenes/jobs` returns recent jobs ordered by most recently updated first. Use `?limit=50` to cap the result set and `?status=running` to filter by a specific lifecycle state.

`POST /api/scenes/jobs/:jobId/cancel` returns the updated job record. Queued jobs become `cancelled` immediately. Running jobs enter `cancelling` until the worker aborts the turn and marks the job `cancelled`. A job that has ended stays as it is.

**When the gateway stops.** With a database (`DATABASE_URL`), a job that is running when the gateway is stopped, by an update for example, goes back to `queued` and is started again as soon as a gateway is up. A workflow goes on with the step that was cut off; steps that were done are not repeated. A single scene starts anew in the same session, where it sees what it has already done, and an action it had just begun can happen twice. After a crash, or when the database stops before the gateway, this takes about two minutes, until the job counts as abandoned. A job that takes its gateway down is given up after three starts, one that is cut off by an ordinary stop after about nine. Without a database the queue is in the gateway's memory: running and waiting jobs end with it.

For split deployments, run a standalone worker with `pnpm --filter @starlingai/core worker:scene` and set `SAI_DISABLE_EMBEDDED_SCENE_WORKER=1` on the gateway process. The worker listens on no message channel; that stays with the gateway.

If a scene exceeds `gateway.turnTimeoutMs`, the job fails and its scene session is archived.

These scene-job records are runtime execution instances created by `/api/scenes/:name/run`. They are distinct from the reusable workflow `jobs` stored under `workspace/jobs`, which are discovered inside chat with `search_workflows` and executed via `run_workflow`.

### Scheduled tasks

What the assistant was asked to run later, to repeat or to watch: a schedule made in a chat with the `schedule_task` tool. Each run is a turn of its own (a scene job, listed under `/api/scenes/jobs`), and what it finds is posted into the conversation the schedule was made in (see [Follow-ups](#follow-ups)).

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/schedules` | the caller's scheduled tasks, newest first; an admin's listing has everyone's |
| `DELETE` | `/api/schedules/:id` | remove one: it does not run again |

```json
{
  "schedules": [{
    "id": "sched_mhw2k1a9f3",
    "label": "Release watch",
    "task": "Check whether the full release is out. Known so far: the preview is live.",
    "cron": "0 9 * * 1-5",
    "timeZone": "Europe/Berlin",
    "until": "the full release is out",
    "maxRuns": 30,
    "runs": 2,
    "lastRunAt": "2026-11-13T08:00:41.000Z",
    "lastOutcome": "nothing_new",
    "nextRunAt": "2026-11-16T08:00:00.000Z",
    "sessionId": "3f6c2a1e-8d47-4b59-a0c3-5e9d7f1b2a64",
    "createdAt": "2026-11-12T14:20:05.000Z"
  }]
}
```

- A schedule has `cron` (repeating, on the clock of `timeZone`, UTC when there is none) or `at` (one run, an instant).
- With `until` it is a watch: a run whose result does not say that this has happened is counted (`lastOutcome: "nothing_new"`) and posts nothing; the run that does is posted and ends the schedule, and so does run number `maxRuns`. Without `until` every run is posted (`"reported"`).
- A failed run of a one-shot, or the third failed run in a row of a repeating schedule, is posted as a failure and ends the schedule.
- `nextRunAt` is absent for a schedule that is disabled (`disabled` carries the reason) or whose single run is already out.
- `userId` is present only in an admin's listing. Under multi-user auth a schedule that is not the caller's answers `DELETE` with 404, as a missing one does.

`GET /api/triggers/cron` lists the cron jobs of configured job triggers. Scheduled tasks are not in it: each carries its owner's task text, and that listing is not scoped to an owner.

### Approvals

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/approvals/pending` | the pending approvals the caller may decide (the dashboard's Operator requests) |
| `GET` | `/api/approval/:approvalId` | the approval link: an HTML page with Approve and Deny buttons; the GET changes nothing |
| `POST` | `/api/approval/:approvalId` | resolves the request: the page's buttons, and programmatic callbacks |

The `approveUrl` / `denyUrl` links a channel sends (`?approved=true|false&secret=...`) open the confirmation page and do not resolve the request on their own, because link previewers, mail scanners and chat unfurlers fetch links with nobody behind them. The page's buttons post `approved=true|false&secret=...` as `application/x-www-form-urlencoded` to the same path and get an HTML answer. A form post without exactly one `approved` of `true` or `false` decides nothing: it gets `400`, and the request stays pending.

Accepted JSON POST forms (programmatic receivers, which should POST to `callbackUrl` rather than fetch the links):

```json
{ "approved": true, "secret": "..." }
```

or `Authorization: Bearer <secret>` with `{ "approved": true }`, or a gateway token (the dashboard) with `{ "approved": true }`. A body that is JSON is read as JSON whatever its `Content-Type` says, so `curl -d '{...}'`, which sends `application/x-www-form-urlencoded`, works. A JSON body that is not an object gets `400` (`Invalid JSON body`).

A run that stops while it waits (a Stop, graceful or not, a superseding message, the turn watchdog, a cancelled job), and a chat `/run` whose chat is archived or deleted, withdraws its channel request: the link and this callback then answer as for a request already resolved.

A wrong or missing secret gets the answer an unknown or already resolved approval id gets: `404` with `Approval request not found or already resolved` (an HTML page on `GET` and on a form post). The id alone does not tell whether a request is pending; the gateway log records a secret that did not match a pending request.

A pending approval has a `kind`:

- **`channel`**: a scene or job run's approval, sent to its approval channel. It is decided with the channel's secret or by an operator's session. `GET /api/approvals/pending` lists it at operator rank.
- **`routed`**: a call of a tool whose approval policy names who may grant it (see [Tool Tiers](tool-tiers.md#who-may-approve-a-call-approval-policies)). It has no secret.
  - It is listed only to callers whose role the policy admits, and with `distinctApprover` not to the requester. Its entry carries `requester`, `requesterRole`, `approverRoles`, `distinctApprover`, `expiresAt` and the call's `args`. `requester` is the person who sent the message, with the role they held then. That is not the chat's owner when an admin drives another account's chat.
  - `POST` decides it only with such a caller's session and records who decided. Any other signed-in caller gets `403`, and the requester under `distinctApprover` gets `403 A second person must approve this request`.
  - A secret, the one-click link and a request without a session get the answer an unknown id gets (`404`).

A viewer's pending list is empty.

### Sessions And Exports

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/sessions/:sessionId/debug-markdown` | authenticated Markdown export with transcript, raw session history, and matching audit events |
| `GET` | `/api/sessions/:sessionId/audit-markdown` | authenticated Markdown export with focused audit evidence only |

The debug Markdown export is intended for operator review, incident handling, and release validation. It bundles:

- session metadata and the active system prompt
- the user-visible transcript, including tool-only assistant turns
- raw persisted session history with tool call ids and metadata
- audit events for the session and related sub-agent sessions

The audit-only Markdown export is the lighter-weight companion. It keeps the session metadata and matching audit events for the session plus related sub-agent and workflow sessions, but omits the transcript and raw-history sections.

### Computer-Use And Browser Sessions

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/computer-sessions` | computer-use sessions, scoped to the caller (see below) |
| `GET` | `/api/computer-sessions/active` | the same, only sessions that are initializing, active or paused |
| `GET` | `/api/computer-sessions/config` | `{ enabled }`; an admin gets the whole `computerUse` config block (node hosts, the remote-access URL, credential variable names) |
| `GET` | `/api/computer-sessions/:id` | one session; `404` when not accessible |
| `POST` | `/api/computer-sessions/:id/heartbeat` | keeps a session alive and resumes a paused one; `404` when not accessible (`403` for a viewer, as for every REST `POST`) |
| `POST` | `/api/computer-sessions/:id/emergency-stop` | `{ reason? }`; any operator, any session (`403` for a viewer, as for every REST `POST`) |
| `GET` | `/api/browser-sessions/config` | `{ enabled, reachable }` |
| `GET` | `/api/browser-sessions` | browser runs the caller may see (see below) |
| `GET` | `/api/browser-sessions/active` | the same, without stopped runs |
| `GET` | `/api/browser-sessions/:id` | one run; `404` when not accessible |
| `POST` | `/api/browser-sessions/:id/resolve-assist` | "I solved it, continue" for a run waiting on a person; operator rank (`403` for a viewer), `404` when not accessible |

The computers linked with the desktop app (see [security.md](security.md), "Linked computers"):

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/computers` | `{ computers, enabled }`: the caller's, an admin's list with everybody's (`mine`, `owner`). Each with `online` and `inUse`, and while it is connected with the app's switches (`abilities`), `stopped`, and which system it runs (`system`, such as `Ubuntu 24.04.3 LTS`) where the app says so |
| `POST` | `/api/computers/codes` | `{ code, expiresAt }`; `403` for a viewer, `409` when computer use is off or the caller has 20 computers |
| `POST` | `/api/computers/link` | the app's: `{ code, name, platform }` (`windows`, `linux` or `mac`) for `{ id, name, key, owner? }`; `owner` names the account it belongs to from then on, where there are accounts. No token: the code is the permission. `404` for a wrong code, `429` after too many |
| `DELETE` | `/api/computers/:id` | removes one; `404` when it is not the caller's (an admin may remove any) |
| `DELETE` | `/api/computers/self` | the app's, with the computer's key as the bearer token |
| `GET` | `/ws/computer` | the app's connection, the key in the `Authorization` header. `401` for a wrong key, `503` while the list cannot be read. Messages: `packages/core/src/agent/linked-computers/protocol.ts` |

Under multi-user auth a computer-use session belongs to the chat whose run holds its lease (`leaseOwner`, often a `sub:` run of that chat), and a browser run to the chat that delegated it (`parentSessionId`). The owner of that chat sees the session whole and drives it (a heartbeat, a fresh frame), and so does an admin, by the rule of `/api/sessions/:sessionId`; driving it also takes operator rank, as every call that changes something does, so a viewer only watches its own. An emergency stop revokes the lease and keeps the last frame, so a stopped session stays with the chat that held it (`revokedLeaseOwner`). A session no run holds (detached) and a browser run with no parent are an admin's alone. A session the caller may not use answers `404` as a missing one does.

The computer-session listings show the caller's own sessions whole. An operator also sees everyone else's, as `{ id, adapter, nodeId?, state, createdAt, emergencyStopAt?, restricted: true }`: enough to stop a runaway session, without its last frame (`lastSnapshot`: screenshot, accessibility text, active window) or lease owner. A viewer sees only its own. The browser-session listings show only the runs the caller may use.

A session on a computer linked with the desktop app is its owner's alone. An admin sees it restricted, may stop it and may not drive it; another operator is not told of it. `computer.request_screenshot` takes no picture there: it sends the owner the last one the assistant took, once.

Any operator may emergency-stop any computer session, over REST or the socket; it is a safety control. A viewer stops none, its own included: REST refuses its `POST`s, and over the socket `computer.emergency_stop` and `computer.heartbeat` need operator rank (see [WebSocket RPC](#websocket-rpc)). The audit event `computer_session_emergency_stop` records `{ sessionId, actor, role, via, reason }`: `actor` is the identity the token or socket resolved to (its `userId`, with `account` or `principal`), `via` is `rest`, `rpc` or `system` (the warden, a failed adapter start; these carry no actor), and `reason` is the client's free text, cut to 200 characters. Before, the event was `{ sessionId, operator }` with the client's reason as `operator`.

With auth off, the single operator sees and drives every session, as before.

### Channels

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/channels` | runtime status array for known channel types |
| `GET` | `/api/channels/dead-letters` | `{ count, entries }`; under multi-user auth operator rank (`403` below it), and `entries` is empty unless the caller is an admin |
| `GET` | `/api/channels/:type` | redacted effective config plus runtime status; under multi-user auth `operator.recentDeadLetters` is empty unless the caller is an admin |
| `PUT` | `/api/channels/:type` | store override and reload runtime |
| `DELETE` | `/api/channels/:type` | remove store override and reload |

`GET /api/channels` currently returns an array, not a wrapped object:

```json
[
  {
    "type": "telegram",
    "enabled": false,
    "running": false,
    "supported": true,
    "reason": null,
    "error": null,
    "health": {
      "healthy": true,
      "latencyMs": 42,
      "checkedAt": "2026-03-15T12:00:00.000Z"
    },
    "metrics": {
      "delivered": 12,
      "deliveryFailures": 1,
      "ingressDenied": 0,
      "lastDeliveryError": "...",
      "lastIngressDeniedAt": "...",
      "deliveryLatency": {
        "sampleCount": 13,
        "lastMs": 184,
        "maxMs": 912,
        "p50Ms": 96,
        "p95Ms": 420,
        "p99Ms": 912
      },
      "deliverySlo": {
        "totalDeliveries": 13,
        "delivered": 12,
        "failed": 1,
        "successRatePct": 92.31
      },
      "deliveryWindows": {
        "last5m": {
          "windowMs": 300000,
          "totalDeliveries": 4,
          "delivered": 3,
          "failed": 1,
          "successRatePct": 75,
          "p95Ms": 420
        },
        "last1h": {
          "windowMs": 3600000,
          "totalDeliveries": 13,
          "delivered": 12,
          "failed": 1,
          "successRatePct": 92.31,
          "p95Ms": 420
        }
      }
    },
    "operatorState": {
      "severity": "warning",
      "summary": "Recent delivery failures require attention"
    }
  }
]
```

`GET /api/channels/:type` remains backward-compatible for dashboard config reads and now adds a `status` block:

```json
{
  "type": "slack",
  "source": "store",
  "config": {
    "enabled": true,
    "botToken": "••••••••"
  },
  "status": {
    "type": "slack",
    "enabled": true,
    "running": true,
    "supported": true,
    "health": {
      "healthy": true,
      "latencyMs": 41,
      "checkedAt": "2026-03-15T12:00:00.000Z"
    },
    "metrics": {
      "deliveryLatency": {
        "sampleCount": 13,
        "p50Ms": 96,
        "p95Ms": 420,
        "p99Ms": 912
      },
      "deliverySlo": {
        "totalDeliveries": 13,
        "successRatePct": 92.31
      }
    },
    "operatorState": {
      "severity": "warning",
      "summary": "1 delivery failure in the last 5 minutes"
    }
  },
  "operator": {
    "recentDeadLetters": [
      {
        "channel": "slack",
        "messagePreview": "hello",
        "error": "temporary failure",
        "attempts": 3,
        "ts": "2026-03-15T12:00:00.000Z"
      }
    ],
    "recoveryProcedures": [
      "Verify botToken and signingSecret are set and that Slack auth.test succeeds.",
      "Confirm the public callback URL is reachable and still matches the Request URL in the Slack app settings.",
      "Reinstall the app after scope changes."
    ]
  }
}
```

### Knowledge Bases

Named corpora crawled from documentation sites into the engram document store, then queried by agents with citations — see [Knowledge Bases](knowledge-bases.md) for the crawler, storage, and retrieval model. All routes require a Bearer token; the mutating routes (`POST`, `PATCH`, `DELETE`) are **operator-only** via the route policy. Crawls run in the background — the create/crawl routes return immediately and clients poll `GET` for the progress persisted in the KB record.

Each KB has a **visibility scope** (`workspace` default, or `user`/`session` — see [Scope](knowledge-bases.md#scope)). The list and every `:id` route are **access-filtered** to the caller: workspace KBs are visible to all, user KBs to their owner (taken from the token: under multi-user auth the account by its id, `ownerAccount`; `ownerId` is its name), and session KBs to the conversation that presents the owning `sessionId`. Pass `?sessionId=<id>` as a query param on the list/detail/lifecycle routes to act on session-scoped KBs. A KB the caller cannot access returns `404` (the same shape as a missing one — no existence disclosure). Under multi-user auth a `?sessionId=` counts only when it names a session the caller may use, as on `/api/sessions/:sessionId`. Another account's session, or an id no session has any more, counts as no `sessionId`: the caller gets the KBs it may see, and that session's KBs read as not found. A `sessionId` in a `POST`/`PATCH` body, the session a KB is put in, must be one the caller may use, or the request gets `404` with `Session not found`. The `/api/documents` routes follow the same rule: their `?sessionId=` counts only when the caller may use it, and an upload into a session the caller may not use gets that `404`.

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/knowledge-bases` | accessible KBs → `{ knowledgeBases: [summary], enabled, ragConfigured }`; `?sessionId=` includes session KBs |
| `POST` | `/api/knowledge-bases` | create (and by default start crawling) a KB → `201`; body may set `scope`/`sessionId`/`worker` (`ownerId` comes from the token) |
| `GET` | `/api/knowledge-bases/:id` | detail (incl. `scope`/`ownerId`/`hasWorker`/`worker`) + page list (≤1000, URL-sorted) + live `crawling` flag; `404` when not accessible |
| `PATCH` | `/api/knowledge-bases/:id` | update any create field except `id` (incl. `scope`/`sessionId`/`worker`) → `{ knowledgeBase }`; `404` when not accessible |
| `POST` | `/api/knowledge-bases/:id/crawl` | start a (re-)crawl → `{ id, crawlStarted: true }`; `409` if one is already running or the concurrent-crawl limit is hit; `404` when not accessible |
| `POST` | `/api/knowledge-bases/:id/cancel` | request cooperative cancellation → `{ id, cancelRequested: true }`; `409` when no crawl is running; `404` when not accessible |
| `DELETE` | `/api/knowledge-bases/:id` | delete the KB and its engram documents → `{ id, removed: true, documentsRemoved, documentsFailed }`; `404` when not accessible |

`POST /api/knowledge-bases` accepts:

```json
{
  "name": "W3C Accessibility Docs",
  "seedUrls": ["https://www.w3.org/WAI/WCAG22/"],
  "id": "optional-slug",
  "description": "optional",
  "maxPages": 150,
  "maxDepth": 4,
  "includePatterns": ["optional regexes that widen the seed-path scope"],
  "excludePatterns": ["optional regexes that veto URLs"],
  "sameOriginOnly": true,
  "respectRobots": true,
  "ambientRetrieval": false,
  "scope": "workspace",
  "sessionId": "required only for scope=session",
  "worker": {
    "instructions": "how the worker applies this KB to a task",
    "tools": ["browser_axe_audit", "browser_navigate"],
    "model": { "primary": "optional-configured-model-id", "temperature": 0.1, "maxTokens": 6144 },
    "maxIterations": 6,
    "timeoutMs": 300000
  },
  "crawlNow": true
}
```

and returns `201` with `{ "id": "w3c-accessibility-docs", "crawlStarted": true }` (plus `crawlError` when the KB was created but the crawl could not start). `scope` is one of `session`/`user`/`workspace` (default `workspace`); `ownerId` is **always** taken from the auth token, never the body. `worker` is the [`KbWorkerSpec`](knowledge-bases.md#kbworkerspec) — all fields optional (`instructions` ≤ 8000 chars, `tools` ≤ 20, `maxIterations` clamped 1–10, `timeoutMs` clamped 60000–600000); on `PATCH`, `worker: null` clears the template. Validation errors return `400 { "error": "..." }`: `name` and 1–20 http(s) `seedUrls` are required, `id` must be a slug (lowercase letters, digits, hyphens, max 63 chars), patterns must be valid regexes, `sameOriginOnly: false` requires non-empty `includePatterns`, `scope: "session"` requires a `sessionId`, and `scope: "user"` requires an authenticated user. `maxPages`/`maxDepth` are clamped to the `retrieval.knowledgeBases` caps.

Each summary carries `id`, `name`, `description?`, `seedUrls`, `status` (`idle` | `crawling` | `ready` | `failed`), `ambientRetrieval`, `scope` (`session` | `user` | `workspace`), `ownerId?`, `hasWorker`, `pageCount`, `chunkCount`, `maxPages`, `maxDepth`, `createdAt`, `updatedAt`, and `lastCrawl?` (the crawl-stats object with `pagesVisited` / `pagesIngested` / `pagesSkippedUnchanged` / `pagesFailed`, plus `currentUrl` and `queueRemaining` while running and `stopReason` / `error` when finished). The detail route adds `includePatterns`, `excludePatterns`, `sameOriginOnly`, `respectRobots`, `createdBy`, `worker` (the full `KbWorkerSpec` or `null`), the `pages` array (`{ url, title, chunkCount, lastIngestedAt }`), and `pagesTruncated`.

### Multimodal

These authenticated routes provide the backend bridge for the multimodal stack used here: `fastapi_mcp_template` for file and image ingestion, Qwen3-ASR for speech-to-text, browser-side wake listening modeled after `wake-word-detection`, and `tts-stt-playground` for Qwen3-TTS speech synthesis and cloning.

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/multimodal/status` | upstream health plus wake-word defaults |
| `GET` | `/api/multimodal/config` | resolved multimodal config currently active in the gateway |
| `PUT` | `/api/multimodal/config` | persist multimodal config to the writable runtime config |
| `POST` | `/api/multimodal/file-to-markdown` | multipart upload, proxies to `file_to_markdown` |
| `POST` | `/api/multimodal/transcribe` | multipart upload, proxies to `/v1/audio/transcriptions` |
| `GET` | `/api/multimodal/voices` | proxy to the configured TTS voice list |
| `POST` | `/api/multimodal/tts` | JSON request, returns `audio/wav` |
| `POST` | `/api/multimodal/voice-timing` | how long the steps of a spoken exchange took, recorded as audit event `voice_turn` |
| `POST` | `/api/voice/interjection` | what words picked up while the assistant speaks or works were: a listener's sound, a halt, a message, or the answer to an approval |

`POST /api/multimodal/analyze-image` (multipart `file`, optional `prompt`) sends the picture to the vision model and returns `{ analysis, model, filename }`. It waits `multimodal.files.visionTimeoutMs` (120 s by default) for the model, the same as the `analyze_image` tool; `multimodal.files.timeoutMs` is the file converter's.

**Upload size.** The gateway accepts up to `multimodal.maxUploadBytes` (20 MB by default) on `/api/multimodal/*`, `/api/documents` and `/api/workspace/upload`, and `gateway.maxBodyBytes` (1 MB by default) everywhere else; a larger body gets `413` with `{ "error": "Request body too large" }`. The dashboard container's proxy (`docker/web/nginx.conf`) passes bodies of up to 64 MB on `/api/` and waits 300 s for an answer, so the gateway's limits are the ones that apply; raise `client_max_body_size` there together with `multimodal.maxUploadBytes` if that goes beyond 64 MB. The proxy receives a whole body before it passes it on; one over 8 KB waits in a tmpfs (memory, never the container's disk) of `SAI_WEB_TMPFS_SIZE` (128 MB by default) that counts toward `SAI_WEB_MEM_LIMIT` (256 MB), so raise both with `client_max_body_size`. That tmpfs is shared by all requests, and while it is full every body over 8 KB gets a `500`: size it for the uploads expected at once ([security.md](security.md#dashboard-proxy-no-request-data-on-disk)). The dashboard shows either refusal as "too large to upload". A refusal sent before the body was read (this `413`, or a `401`) leaves a keep-alive connection usable for the next request: the gateway reads and drops the rest of the body, up to 64 MB and for at most 500 ms. When that is not enough, for example for a larger body, the client still gets the reply and the gateway then closes the connection.

`GET /api/multimodal/config` returns the fully resolved `multimodal` section from the active runtime config.

`PUT /api/multimodal/config` expects the full `multimodal` object and writes it back to the active writable config target. In local development that is typically `starlingai.json`; in Docker Compose it defaults to `/data/starlingai.runtime.json` layered on top of the read-only base config. The saved object includes:

- `maxUploadBytes`
- `files.baseUrl`, `files.apiKey`, `files.timeoutMs`, `files.toolName`
- `stt.baseUrl`, `stt.apiKey`, `stt.timeoutMs`, `stt.model`
- `tts.baseUrl`, `tts.apiKey`, `tts.timeoutMs`, `tts.model`, `tts.defaultLanguage`, `tts.defaultSpeaker`, `tts.defaultVoiceId`, `tts.voiceSamplePath`, `tts.voiceSampleText`, `tts.defaultQuality`
- `wakeWord.enabled`, `wakeWord.language`, `wakeWord.keywords`, `wakeWord.stopPhrases`, `wakeWord.silenceTimeoutMs`

`POST /api/multimodal/file-to-markdown` expects multipart form data with a `file` part and returns the upstream converter payload, typically including `success`, `filename`, `title`, and `markdown`.

`POST /api/multimodal/transcribe` accepts:

```text
file: <audio file>
language: optional
prompt: optional
model: optional
```

and returns a normalized payload:

```json
{
  "text": "transcribed speech",
  "language": "en",
  "duration": 1.2,
  "confidence": 0.91
}
```

`confidence` (0 to 1) is how sure the service is of its words: the exponential of the mean `avg_logprob` of the transcript's segments, each weighing as much as it is long. It is 0, whatever the service scored, when the service gives a `duration` of at most 10 s and a segment ends more than 2 s after it: such words were made up for a noise. Otherwise it is absent when the service reports no `avg_logprob`.

`POST /api/multimodal/tts` accepts a Qwen3-compatible JSON body:

```json
{
  "text": "Hello from StarlingAI",
  "language": "English",
  "speaker": "Vivian",
  "voiceId": "optional-saved-voice-id",
  "audioExamplePath": "samples/assistant-voice.wav",
  "referenceText": "Hello from the reference speaker",
  "saveVoiceAs": "optional-voice-cache-name"
}
```

When `voiceId` is present, the gateway uses Qwen3-TTS's fast saved-voice route. When `audioExamplePath` is present, the gateway reads that workspace audio file and calls Qwen3's cloning endpoint, using `referenceText` when provided for higher quality.

The response body is raw WAV audio.

With `"stream": true` the reply may begin while the rest of the speech is still being made. This works on a TTS-STT gateway, for a saved voice (`saved:<id>`) whose engine can do it and for an engine voice whose engine always streams (chatterbox), and only for a text short enough to be synthesised in one piece. Everything else answers with the whole clip, as without the field. A client must therefore take both:

- A streamed WAV is mono, 16-bit, and its header gives `0xFFFFFFFF` as the length, because nobody knows it yet. It ends where the body ends.
- A failure before the first part of the reply is an HTTP error as ever. After it, the connection is closed without ending the body properly: what arrived is only a part. The same happens when no more sound comes for as long as a whole clip may take.
- The reply carries `X-Accel-Buffering: no`, so that nginx passes it on as it comes. Another proxy in front of the gateway has to be told not to buffer it.
- Every proxy on the way must speak HTTP/1.1 or newer to the server behind it (for nginx, `proxy_http_version 1.1;`, as the shipped `docker/web/nginx.conf` sets it). Over HTTP/1.0 a body ends when the connection closes, so a speech that broke off looks like a whole one.

A client that closes the connection of a `tts` or `transcribe` request before the reply is out makes the gateway end its own request to the speech service, and the pieces of a long text not asked for yet are never asked for. Whether the service stops what it has begun is up to the service. A TTS-STT gateway (`multimodal.tts.api: "tts-stt-gateway"`) passes the hang-up on to the engine for a piper or other engine voice, and for a saved voice (`saved:<id>`) from the version on that can stream one: the engine then stops within a fraction of a second where it makes the voice bit by bit, and otherwise after the part it is at: a sentence, or all the sentences it speaks at once. An older one finishes a saved voice, and every version finishes a transcription; the next request to that engine waits for them. A voice being saved and a speech model being loaded are never cut off. No other `/api/multimodal` route stops when its client hangs up.

`POST /api/voice/interjection` takes `{ text, during, saying?, before?, request?, approval?, sessionId? }`: the words the microphone picked up, whether the assistant was working (`"work"`) or speaking (`"reply"`) or has just been called by its wake word (`"call"`, with that word as `saying`; the answer is then `message`, or `backchannel` for words that were meant for somebody else), what it was saying, what the person had said a moment before, which these words may be the rest of, what they had asked for (read only with `"work"`: without it "leave the hotel" sounds like a halt), and, when an approval was waited for as they began to speak or up to a moment before, what was read out of it (an empty string when it stands on the screen only). A question of the turn that has ended since is told of in the same way, so that a no to it is taken for no halt. It answers `{ "kind": "backchannel" | "stop" | "quiet" | "message" | "approve" | "refuse" | "change" | "cancel" }`:

- `backchannel`: it asks for nothing, a listener's "mhm", noise, somebody talking to someone else. Go on speaking.
- `stop`: they have heard enough of the answer, or want the work to stop, and say nothing else.
- `quiet`: only while it works: the assistant is to stop talking and go on with the work.
- `message`: anything to act on or answer, a yes or no to the assistant's question included. It is also the answer when the judge is unsure, fails or takes longer than 2.5 s, and for a text of more than 600 characters, which is not judged at all, so nothing the person says is lost.
- `approve`, `refuse`, `change`: only with `approval`: a clear yes, a clear no, or not like this but the way they say. Anything less clear, a question about it included, is one of the four above and leaves the approval open. While the approval waits, or when it was answered only as they spoke, a `stop` is "wait a moment" and not the end of the work; for one that had ended before they began, it is the end of the work, as without `approval`.
- `cancel`: only with `approval`: a halt to everything, and not only to the call that waits. Stop the turn.

One short call on the routing tier decides, a second beside it while the assistant works and two more while an approval is waited for, and the route itself changes nothing: the client goes on speaking, falls silent, stops the turn, sends the words with `/steer` or `chat.send`, or answers the approval with `approval.respond`, where the gateway decides whether a spoken yes counts. A `sessionId` must be one the caller may use (`404` otherwise); one that is not 1 to 128 characters of `A-Za-z0-9_-` is left out. `text` passes the input guardrail (`400`), as for `/steer`.

`POST /api/multimodal/voice-timing` takes what the browser measured of one spoken exchange, writes it to the audit log as `voice_turn` and answers `{ "recorded": true }`:

- `endSilenceMs` (the silence that ended the person's turn), `transcribeMs`, `answerMs` (request sent to answer there), `synthesisMs` (speech asked for to its first sound; a streamed piece is then still being made), `firstSoundMs` (end of speech to the first sound of the answer), `longestGapMs` (the longest silence between two pieces, or within one whose sound did not arrive in time) and `pieces`: numbers from 0 to 3,600,000, rounded to whole ones.
- `held` and `wentOn` (how often the voice was held because of a sound, and how often it went on after it) and `loudestLevel` (how loud the microphone was for about 130 ms while the voice played and nobody spoke, where 100 is a quarter of full scale): numbers of the same range. Together they tell how much of the assistant's own voice comes back through the loudspeaker.
- `interrupted`, `ackSpoken`: booleans.
- The gateway adds `browser`, a name from a fixed list that it reads from the `User-Agent` (`chrome`, `edge`, `firefox`, `safari`, `ios` or `other`, with `-android` on Android): browsers differ in how much of the assistant's voice they take out of the microphone.
- `sessionId`, `requestId`: which turn it was, each 1 to 128 characters of `A-Za-z0-9_-`.

Every field is optional, a field of another name, type or range is dropped, and a report with no number or boolean left is refused with `400`. So no word of the conversation reaches the audit log.

### Chat

`POST /api/chat` is **not implemented** and always returns `501` (after authenticating) — a turn is inherently streaming, so there is no useful synchronous response shape. Use `POST /api/chat/stream` (AG-UI SSE, below) or the WebSocket RPC channel instead. The endpoint is kept so integrators hitting the obvious path get a pointer rather than a `404`.

## WebSocket RPC

Connect to:

```text
ws://localhost:8765/ws?token=<jwt>
```

After auth, the server sends `hello-ok` with `{ connId, version, sessions, methods, openPrompts, serverNow }`: `sessions` lists the sessions the connection may see, and `methods` the RPC methods it may call, as its role stands at the handshake (see the Role column below). A client offers only those controls; the gateway still checks every call when it arrives, so a role changed later shows in the answers. `openPrompts` lists the approvals, questions and notices that wait for this person in any of their chats (see [What a turn waits for](#what-a-turn-waits-for)), and `serverNow` is the gateway clock their deadlines are set by. A refused socket is closed with a code instead: 4401 (no valid token, or one whose account does not sign in, such as an account whose role neither core nor a loaded extension declares), 4429 (too many failed sign-ins from this address) or 4403 (a route policy keeps this account's role off `/ws`; see [forking.md](forking.md#3-add-your-domain-backend-as-a-core-extension)). Reconnecting does not help with any of them. An open socket closes the same way: with 4401 once its account no longer signs in (deleted, or its role changed to one nobody declares), and with 4403 once its account's role changes to one a route policy keeps off `/ws`.

Request shape:

```json
{ "id": "req-1", "method": "session.create", "params": { "channel": "webchat" } }
```

Response shape:

```json
{ "type": "rpc.response", "id": "req-1", "ok": true, "payload": { "sessionId": "..." } }
```

Supported RPC methods, with the lowest role that may call each under multi-user auth (`auth.enabled`):

| Method | Params | Role |
| --- | --- | --- |
| `gateway.status` | `{ requestId? }` | viewer |
| `session.create` | `{ channel?, userId?, workspacePath? }` | operator |
| `session.end` | `{ sessionId? }` | operator |
| `session.get` | `{ sessionId?, limit?, beforeMessageId? }` | viewer |
| `session.list` | none | viewer |
| `session.archive` | `{ sessionId? }` | operator |
| `session.delete` | `{ sessionId? }` | operator |
| `session.reset` | `{ sessionId? }` | operator |
| `session.rewind` | `{ sessionId?, historyIndex }` | operator |
| `session.updateSettings` | `{ sessionId?, effort?, turnTimeoutSec?, imageSettingsPrompt? }` | operator |
| `scenes.list` | none | viewer |
| `jobs.list` | none | viewer |
| `stage.open` | none | operator |
| `approval.respond` | `{ approvalId, approved, spoken?, differently? }` | operator |
| `input.respond` | `{ inputId, answer }` | operator |
| `userInput.respond` | `{ inputId, answer }` | operator |
| `userInput.hold` | `{ inputId }` | operator |
| `userInput.preview` | `{ inputId, candidateId }` | operator |
| `chat.send` | `{ sessionId, message, requestId?, enableThinking?, effort?, timeZone?, spoken?, heardReply?, stage? }` | operator |
| `chat.cancel` | `{ requestId }` | operator |
| `audit.subscribe` / `audit.unsubscribe` | none | viewer |
| `notifications.subscribe` / `notifications.unsubscribe` | `{ since? }` / none | viewer |
| `computer.list_sessions` | none | viewer |
| `computer.emergency_stop` | `{ computerSessionId, reason? }` | operator |
| `computer.heartbeat` | `{ computerSessionId }` | operator |
| `computer.request_screenshot` | `{ computerSessionId }` | operator |

Roles compare by rank, as on the REST routes (viewer 10, operator 50, admin 90; an extension role ranks where its manifest puts it), against the role the account store holds at the time of the call. A refused call runs nothing of the method and answers the RPC error `Forbidden: <method> requires role <role>`; it is audited as `rbac_denied` (`surface: "rpc"`), at most once per connection, method and minute. So a viewer reads its own sessions, the catalogue and its event streams, and starts no session and no turn, as the REST gate already refuses it every mutating route. A core extension can change a method's role with `rpcPolicies` ([forking.md](forking.md)). A method the protocol does not have answers `Unknown method: <method>`. With auth off every method is open, as before.

The `computer.*` methods follow the rules of the `/api/computer-sessions` routes (see [Computer-Use And Browser Sessions](#computer-use-and-browser-sessions)), after the method roles above. `computer.list_sessions` answers `{ sessions }`, scoped as the REST listing is. `computer.request_screenshot`, `computer.heartbeat` and `computer.emergency_stop` change something, so they need operator rank like every such method: a viewer is refused all three with `Forbidden: <method> requires role operator`, for its own sessions too, and neither stops nor keeps alive a session over the socket. `computer.request_screenshot` pushes a `computer.screenshot` event with a fresh frame to the caller, and only for an active session the caller may use (its own, or any for an admin); any other id answers `{ ok: false, error: "No active session: <id>" }`. `computer.heartbeat` answers `{ ok: false, error: "Session not found: <id>" }` for a session the caller may not use or that does not exist. `computer.emergency_stop` stops any session, whoever's chat started it: an emergency stop is a safety control for whoever sees a runaway agent. A role below operator that an extension's `rpcPolicies` opens one of these methods to meets the same session rules, and stops only a session of its own (otherwise `Operator role required for this action`).

`notifications.subscribe` answers `{ subscribed: true, at }`, `at` being the gateway's time. A client that is to miss nothing keeps it, or the `createdAt` of the last notification when that is later, and names it as `since` (ISO 8601) with its next connection: it is then sent first what came after that, oldest first, as `notification.event` like the rest and only what is its account's to see. The gateway remembers the last 100 notifications, and none from before its own last start.

`gateway.status` answers `{ status, sessions, uptime }`. `sessions` counts the active sessions the caller may see, as `session.list` scopes them: every one for an admin or a connection without a user, otherwise its own and those without an owner (it used to count every account's). With a `requestId` it adds `{ requestId, activeTurn }`: whether that turn is running in this process, for any session the connection may use, not only a turn this connection started.

`session.create` takes `channel` (default `webchat`) as 1 to 64 characters of `A-Za-z0-9:_.-`; any other is refused with the RPC error `Invalid channel`. The channel `scene` is refused too (`Invalid channel: scene is reserved for scene and job runs`): the scene worker runs a scene's or job's own task text there, and the input guardrail only flags prompt injection in that text instead of blocking it. The trust is the task's alone: a `chat.send` into such a session (its owner may send one while the run lasts) is screened like any other message.

`chat.send` also supports chat-triggered scenes via `/run <sceneName> key=value ...`, and inline override flags in the `message`: `--auto`, `--iter N`, `--agent NAME`, `--timeout N`, and `--effort low|medium|high|max` (a one-off effort tier for that message).

`--auto` grants the turn's approvals without asking, except two: a scene's `humanInLoopSteps` step still goes to a person (next paragraph), and a call to a tool with an approval policy to its approvers ([Tool Tiers](tool-tiers.md#who-may-approve-a-call-approval-policies)). So it needs at least the role in `gateway.overrides.autoApproveMinRole` (`viewer`, `operator` (the default), `admin`, or `disabled` for nobody). Below it the turn does not start: the reply is `accepted: false`, with a `blocked` status whose `response` is `--auto requires role <role>` (or `--auto is disabled on this gateway`), audited as `rbac_denied`. With auth off only `disabled` refuses it.

A `/run` of a scene that names an `approvalChannel` sends the scene's `humanInLoopSteps` to that channel, as a REST run of the scene does, and the socket gets a `status` event with `status: "guardrail"` and `message: "Approval requested via <channel>"` instead of an `agent.approval_needed` card. The turn's other approvals still come to the chat. `--auto` answers those other approvals, never a `humanInLoopSteps` step.

`--agent NAME` hands the turn to that agent: the turn delegates to it before it answers. Until it has run, a `delegate_to_agent` call that names no agent is made to it, not left to the swarm's bidding. A name that is neither a configured nor a promoted agent starts no turn; the reply is `accepted: false`, with a `blocked` status whose `response` names the agent. A deployment with no agents at all checks no name, as `delegate_to_agent` does.

`timeZone` is the IANA zone of the sender's clock (`Intl.DateTimeFormat().resolvedOptions().timeZone`, e.g. `Europe/Berlin`). The gateway runs in UTC and knows no other: a time of day the user names ("remind me tomorrow at nine") is taken as wall-clock time in this zone, and a repeating schedule made in the turn runs on its clock. Without it such a time is taken as UTC and the answer says so. A name the runtime does not know is ignored.

`spoken: true` says that the person spoke the message and hears the opening of the answer: the assistant is then asked to open the answer with a few sentences that can be read aloud, and to put anything longer (a list, a table, sources) below an empty line. Two kinds of answer are written without knowing of it, and of `heardReply`: the front desk's quick reply to small talk (`receptionist.enabled`), and a specialist's result that is passed on unchanged. `heardReply` is what they had heard of the previous answer when they cut it off, empty when that was not a word of it; its last 240 characters are shown to the model. It counts only together with `spoken`, passes the input guardrail and is left out when that refuses it. A `/run` ignores both, as its message is the scene's text.

`stage: true` says that the message comes from an interface that is no chat but has a stage: one caption, the answer, and beside it what is worth looking at. The assistant is then asked for an answer of one to three sentences and gets the tool `show_on_stage` for the rest. What it shows is in the metadata of that call, as `stageSurface`, both in `agent.tool_done` (`data.metadata`) and in the transcript (`toolCalls[].metadata`):

```json
{
  "id": "st1", "kind": "table", "title": "Unread mail",
  "columns": ["from", "subject"], "rows": [["Ada Example", "Invoice"]],
  "source": { "tool": "mail_search", "agent": "mail_agent" }
}
```

`kind` is `statement`, `table`, `output` or `draft`. A table has `columns` (empty when it has no headings) and `rows`, any other kind has `text`, and a draft may have `to` and `subject`. `source` names the tool whose result this is, unchanged; without it the assistant wrote the content itself, and an interface should show that difference. `source.written: true` says that the result is a specialist's own words (a delegation's) and no tool's figures. `cutFrom` is how many rows or characters there were when not all of them are here, `columnsCutFrom` the same for a table's columns. A surface with an `id` that was shown before takes that one's place. Everything in it is text from outside: draw it as text, never as HTML or Markdown. The answer itself may hold HTML as well, which should not be able to draw anything that looks like a part of the interface. An approval, a question's choices, a plan's steps and a computer's screen never come this way but through the events below, so an interface has to draw them from those. The page at `/stage` is an example ([architecture.md](architecture.md#the-stage-an-interface-that-is-no-chat)).

A page with a stage calls `stage.open` when it opens and with every new connection. Its turns begin with a prompt of their own (one tool more than the chat's), and the gateway has the model server read it ahead then, so that the first of them does not wait for it (`agents.performance.promptCacheWarmKeeper`). It answers `{ ok: true }` at once; whoever leaves it out gets the same answers, the first one later.

`approval.respond` answers an `agent.approval_needed` event, from any page that was sent it (see [What a turn waits for](#what-a-turn-waits-for)), and returns `{ ok: true }`. When that approval is no longer open, or is not the caller's to answer, the reply is `{ ok: true, expired: true }`: the click did not count, and the page should say so. With `spoken: true`, for an answer that was said and not clicked, it is `{ ok: false, errors: [{ field: "approvalId", message: "expired" }] }` instead, and `{ ok: false, errors: [{ field: "spoken", message: "needs_click" }] }` for a yes to an approval that needs a click, which then stays open. A yes may be spoken only when the event carries `spokenApproval`, what the call would do for the page to read out: `{ kind: "once", task, at, inMinutes? }` for a single later run, `{ kind: "event", calendar, account?, title, start, end, allDay, location?, description? }` for a calendar entry that invites nobody (`calendar` is the calendar's name, `account` is there when the person has several). Which calls that are is decided in the gateway ([Tool Tiers](tool-tiers.md#which-approvals-a-spoken-yes-may-give)). A no may be spoken for every approval. `differently: true` beside `approved: false` says that a message to the turn holds what is to be different (`POST /api/sessions/:sessionId/steer`, sent before the answer): the assistant is then told to do it that way, not to leave it.

`chat.send` answers once the turn has started; the turn itself reports through the events below. The reply:

```json
{
  "accepted": true,
  "requestId": "req-7f4",
  "unreadSteering": [
    { "id": "steer-blue-01", "text": "make it blue", "requestId": "req-7f3" }
  ]
}
```

- `accepted` is `false` when nothing was started: a message that is empty once the flags are stripped, `--auto` below its role floor, an unknown `/run` scene, or a `/job` that is unknown or could not be queued. A `status` event says why. `/job <name>` answers `{ accepted: true, queued: true, requestId, jobId }`. `/jobs` and `/job help` answer in a `status` event and start no turn.
- `unreadSteering` is present only when this start retired steering messages that earlier turns of the session never read (see [Mid-turn steering](#mid-turn-steering)), and only for the session owner or an admin. It has the same shape as in `session.get`. The web stops a turn with `chat.cancel` and only then sends the next message; a stopped turn that finished unwinding in between would otherwise have its leftovers dropped by this start without anyone seeing them.
- A turn already running on the session is superseded, whichever connection started it: it is aborted and reports its own leftovers on its own final `status`. The new turn runs alone on the history.
- A `requestId` that a running turn still uses is refused with the RPC error `requestId <id> is already in use by a running turn`, before anything is sent under it.
- A `requestId` must be 1 to 64 characters of `A-Za-z0-9_-`, as every history message of the turn is saved with it. Any other is refused with the RPC error `requestId must be 1 to 64 characters of A-Za-z0-9_-`, and no turn starts. Without one, the gateway picks one.

`chat.cancel` stops a turn by its request id and answers `{ cancelled, requestId, known }`. It reaches any turn in a session the caller may stop (its owner or an admin, as for `POST /api/sessions/:sessionId/stop`), not only a turn this connection started: a reloaded page still follows its turn by request id. `cancelled` says whether this call stopped the turn. `known` says whether this process runs the turn or ended it within the last ten minutes (at most 1,000 ended turns are remembered), for a caller who may stop it. `cancelled: false, known: true` means the turn was already stopped or is over; only `known: false` calls for stopping the session some other way. A Stop also settles the turn's open questions at once.

`session.rewind` truncates the raw session history before `historyIndex`: entries `0 … historyIndex-1` stay. It answers `{ rewound: true, historyIndex }`. An index at or past the end removes nothing. A negative or non-integer index is an RPC error. It drops the session's `unreadSteering` only when it actually removed something.

`session.updateSettings` persists per-session controls: `effort` (`low|medium|high|max`, or `null`/`"default"` to clear → inherit the global default), `turnTimeoutSec` (independent time-limit override; `0` = unlimited, `null`/`""` to clear) and `imageSettingsPrompt` (`"auto"`: `generate_image` stops asking for render settings in this chat; `"ask"`, `null`, `""` or `"default"`: it asks, the default; anything else is an RPC error). It returns `{ settings }` in the shape `session.get` shows, with the defaults filled in. The active effort tier bundles the orchestration/latency/reasoning knobs into a profile (see the Effort tiers section of the README); the global default lives at `effort.default` and is editable via `GET`/`PUT /api/effort/config`.

`session.list` returns session summaries for both active and archived sessions. An archived one with `"resumable": true` is only parked: its turn ran out of time, or it was idle for long. The next `chat.send` continues it. Any other archived session takes no message. `session.get` supports optional transcript paging with `limit` and `beforeMessageId`. When `limit` is omitted, the full transcript is returned. With `limit`, the response returns the newest page before the optional cursor.

`session.get` returns:

```json
{
  "session": {
    "id": "...",
    "channel": "webchat",
    "createdAt": "2026-03-15T11:00:00.000Z",
    "updatedAt": "2026-03-15T11:10:00.000Z",
    "archivedAt": null,
    "turns": 4,
    "messageCount": 8,
    "lastMessageAt": "2026-03-15T11:09:58.000Z",
    "preview": "Latest assistant or user text snippet"
  },
  "transcript": [
    {
      "id": "session:0",
      "role": "user",
      "content": "hello",
      "timestamp": "2026-03-15T11:00:01.000Z",
      "requestId": "req-7f4"
    }
  ],
  "totalMessages": 8,
  "nextBeforeMessageId": "session:0",
  "settings": { "effort": "medium", "imageSettingsPrompt": "ask" },
  "activeTurn": true,
  "activeTurnRequestId": "req-7f4",
  "activeTurnStartedAt": 1790153205322,
  "openUserInputs": [],
  "openPrompts": [],
  "unreadSteering": [
    { "id": "steer-blue-01", "text": "make it blue", "requestId": "req-7f3" }
  ],
  "serverNow": 1790153290114
}
```

`settings` carries the per-session effort tier (and any `turnTimeoutSecOverride`) and `imageSettingsPrompt`; `effort` falls back to the global `effort.default` when the session has none set, and `imageSettingsPrompt` to `"ask"`.

A transcript entry of a turn started by `chat.send` carries that turn's `requestId`: its opening message, every assistant entry, and each message sent into it while it ran (`midTurn: true`), which names the turn that read it. The id is saved with the history, so it survives a restart. Entries of other turns (AG-UI, jobs, channels) and of history saved before the field existed have none. Assistant entries of two different turns are never merged into one, so a stopped turn that writes after its replacement has started keeps its own entry.

The rest lets a page reloaded mid-turn, or a second tab, pick the turn up:

- `activeTurn` is `true` while any turn holds the session, including one started over AG-UI and one that was stopped and is still unwinding.
- `activeTurnRequestId` and `activeTurnStartedAt` (epoch ms) name the running turn when it is a WebSocket turn of this process that has not been stopped. The page can steer it or stop it with `chat.cancel`; a `chat.send` it makes anyway supersedes it.
- `openUserInputs` lists the session's open structured questions (see [Structured user input](#structured-user-input)) that the caller may answer, each in the `agent.user_input_needed` shape. It is `[]` for anyone else.
- `openPrompts` lists what the session's turn waits for from a person (see [What a turn waits for](#what-a-turn-waits-for)) and the caller may answer, oldest first, each as the event that announced it: `{ type, data }`. It is `[]` for anyone else.
- `unreadSteering` is present only when it is not empty, and only for the session owner or an admin, since these are the person's own words. It lists steering messages that finished turns never read and whose final `status` found the connection that started them gone, each naming that turn as `requestId`. They are kept for at most an hour. The next `chat.send` of the session hands them back and retires them, and a reset, a delete or a rewind that removes something drops them. A turn still running then does not add the messages queued before it (see [Mid-turn steering](#mid-turn-steering)).
- `serverNow` is the gateway clock (epoch ms) at the answer. The `expiresAt` deadlines of `openUserInputs` and `openPrompts` are server times, and the page needs the skew to count them down.

For the owner or an admin, `session.get` also subscribes the connection to the session's `agent.user_input_needed`, `agent.user_input_resolved`, `agent.unread_steering` and `session.follow_up` events, and an admin's to what the turns of another person's chat wait for ([What a turn waits for](#what-a-turn-waits-for)). A turn's other events go only to the connection that started it.

`session.end` remains accepted for backward compatibility and now archives the session instead of deleting it. Use `session.delete` to permanently remove stored session state.

### Streaming Events

During `chat.send`, the gateway emits streamed events:

| Event | Notes |
| --- | --- |
| `status` | `accepted`, `ok`, `blocked`, or `error` |
| `agent.chunk` | token or chunk text |
| `agent.tool_start` | tool name and args |
| `agent.tool_done` | tool name and truncated result |
| `agent.swarm` | live swarm state snapshot |
| `agent.approval_needed` | an approval card: `{ requestId, sessionId, approvalId, toolName, args, timeoutMs, expiresAt }`, answered with `approval.respond`; `reason` when a step is asked about that normally is not; `spokenApproval` when a spoken yes may give it |
| `agent.approval_pending` | a call waits for someone else's approval (a tool's approval policy routed it): `{ requestId, sessionId, approvalId, toolName, approverRoles, distinctApprover, timeoutMs, expiresAt }`; nothing to answer here |
| `agent.approval_resolved` | an approval card or a routed approval is settled: `{ requestId, sessionId, approvalId, outcome }`, `outcome` being `approved`, `denied`, `timeout` or `cancelled` (withdrawn) |
| `agent.input_needed` | an `ask_user` question: `{ requestId, sessionId, inputId, question, choices, timeoutMs, expiresAt }`, answered with `input.respond` |
| `agent.input_resolved` | that question is settled: `{ requestId, sessionId, inputId, outcome }`, `outcome` being `answered`, `timeout` or `cancelled` |
| `agent.steering_consumed` | the turn read queued steering messages (see [Mid-turn steering](#mid-turn-steering)) |
| `agent.user_input_needed` | a structured question from a tool (see [Structured user input](#structured-user-input)) |
| `agent.user_input_pending` | such a question waits: the same data without `payload`, also for pages that show another chat (see [What a turn waits for](#what-a-turn-waits-for)) |
| `agent.user_input_resolved` | that question was answered, expired or settled |
| `agent.unread_steering` | a finished turn's unread steering messages, pushed to the session's open pages |
| `session.follow_up` | a scheduled task posted what it found into the session, or the updates of a linked computer are through (see [Follow-ups](#follow-ups)); not tied to a turn |
| `audit.event` | only after `audit.subscribe` |

Final `status` payloads can include:

- `response`
- `toolCallsExecuted`
- `guardrailEvents`
- `usage`
- `swarmState`
- `performance`
- `error`
- `unconsumedSteering`: `[{ id, text }]`, the steering messages the turn never read
- `finishReason`: `"timeout"` on the answer delivered for a turn that ran out of time

When a turn exceeds its time limit, the gateway parks the session (the next message continues it) and delivers the best answer it can recover as `status: "ok"` with `finishReason: "timeout"`. When it cannot recover one, it sends an `error` status saying the session is parked.

`input.respond` answers `{ ok: true }`, or `{ ok: false, errors: [{ "field": "inputId", "message": "expired" }] }` when no such question is open for the caller, for example because it timed out.

### What a turn waits for

A turn can stop to wait for a person: with an approval card (`agent.approval_needed`), an `ask_user` question (`agent.input_needed`), a [structured question](#structured-user-input) (`agent.user_input_pending`), or a notice that somebody else has to approve (`agent.approval_pending`). These belong to the turn, not to the socket its message came over. They stay open across a reload or a lost connection, and any page that may answer them can.

- **Where they go.** To every connection of the person they wait for, whichever chat it shows: the one who sent the message, and the owner of the chat. The connection the turn was started on gets them in any case. An admin may answer for others, and gets their prompts on the connections that loaded that chat with `session.get` or started a turn in it, with `askedOf`: the other person's user id, or `""` when there is none. A card or a question goes only to a connection whose role may send its answer (`approval.respond`, `input.respond`, `userInput.respond`), so not to a viewer's. An approval that is credited to the person who asked (a tool with an approval policy, see [Tool Tiers](tool-tiers.md#who-may-approve-a-call-approval-policies)) goes to that person alone.
- **A page that opens later.** `openPrompts` of `hello-ok` lists what waits for this person in any chat, `openPrompts` of `session.get` what waits in that one.
- **A structured question.** `agent.user_input_pending` says that one waits, and in which chat, with everything of `agent.user_input_needed` but its `payload`. The card itself, `agent.user_input_needed`, goes to the connections of that chat alone, and is in `openUserInputs` of `session.get` for a page that opens the chat.
- **A chat that is not on screen.** Every event names its chat as `sessionId`, and no `notification.event` goes beside it: how to say that another chat waits is up to the client. The web puts a notice in the corner that opens the chat.
- **How they end.** With the first answer, at `expiresAt` (`gateway.approvalTimeoutMs` for a card, the question's own time for a question), or withdrawn: with the run that asked, when it is stopped (a specialist, a workflow or a plan step; at once, gracefully, or when it is told to wrap up); with the turn (its end, its time limit, a Stop, a message that replaces it); or with the chat, when it is archived or deleted. What the turn's other runs ask stays open. "Stop now" on a specialist in the long-running dock stops the turn's specialists together: it withdraws what they ask, and not what the assistant itself asks, which goes on to its answer. A graceful stop of the chat withdraws both, and whatever is asked after it. A file the turn then has built from what it has may ask again. Withdrawn is the outcome `cancelled`, and the assistant is told that the approval was withdrawn, not that the person declined. Every page that was sent the prompt is sent how it ended.
- **What is recorded.** `approval_requested` and `approval_resolved` for a card, `user_input_requested` and `user_input_resolved` for a question: which tool, to how many of the person's pages it was sent, how it ended, after what time and by whom. Never the arguments, the question or the answer.

### Mid-turn steering

A message sent while a turn runs is folded into that turn at its next safe point instead of starting a new one. That includes the time after the answer is written, while the turn still checks and reworks it (the QA verdict and rewrite): the message ends that work, the model call in flight included, and the answer written so far stays as the part before the cut. Only a turn with no loop step left hands such a message back (see below). It is sent with `POST /api/sessions/:sessionId/steer` and a body of `{ message, clientMessageId?, requestId? }`. The reply `{ steered, active, id? }` says whether the message was queued. `id` is the `clientMessageId` when that has the accepted shape (8 to 64 of `A-Za-z0-9_-`), and a server id otherwise. A retry with the same id is queued once.

`requestId` names the `chat.send` turn the message was typed into, and only that turn takes it. When another turn holds the session, or none does, nothing is queued and the reply (HTTP 200) is:

```json
{
  "steered": false,
  "active": true,
  "activeTurnRequestId": "req-7f4",
  "replaced": true,
  "replacedBy": "req-7f4",
  "error": "The turn this was typed into has ended."
}
```

`active` says whether any turn holds the session, and `activeTurnRequestId` names the running turn as `session.get` does. `replaced` says another turn took the session from the turn the message was typed into, and `replacedBy` names it when it was a `chat.send` turn, for example a send from another tab (a job or an AG-UI turn has no id to name, so it gives `replaced` alone). Both are absent when that turn simply ended, and both stay set after the replacing turn has ended too, so a client can tell a replaced turn from an ended one when `active` is `false`. Both are kept per session: request ids are the client's, and one session's id never names another session's turn. The server remembers the last 1,000 replacements across all sessions; past that, an older replaced turn reads as one that ended. A turn that was stopped and is still unwinding still takes a message that names it, though `session.get` no longer names that turn; what it does not read comes back on its final `status`. Without `requestId`, the message goes to whichever turn holds the session.

When the turn reads queued messages, the connection that started it gets:

```json
{
  "type": "agent.steering_consumed",
  "data": {
    "requestId": "req-7f3",
    "iteration": 2,
    "at": "2026-09-24T10:15:02.114Z",
    "discardedDraft": false,
    "messages": [{ "id": "steer-blue-01", "text": "make it blue" }],
    "segmentText": "Found three candidates, checking prices next."
  }
}
```

`segmentText` is the text the transcript keeps for the part of the answer before this cut, or `""` when that part wrote none. Like the transcript, it passes over an entry another turn wrote, such as the late write of a turn this one replaced. A live view splits the answer there, so it matches what a reload shows.

Messages the turn never read ride its final `status` as `unconsumedSteering`, and the client sends them on as the next turn. These are messages that came in once the loop had no step left, or in the moment between the last check of the answer and the turn's end. When that status cannot be delivered because the connection that started the turn is gone, the session keeps them. `session.get` lists them as `unreadSteering`, the next `chat.send` reply hands them back, and they are pushed at once to the session's open connections:

```json
{
  "type": "agent.unread_steering",
  "data": {
    "sessionId": "...",
    "messages": [{ "id": "steer-blue-01", "text": "make it blue", "requestId": "req-7f3" }]
  }
}
```

The push covers a stopped turn that is slow to notice its Stop and finishes unwinding after the next `chat.send` has started. Neither `session.get` nor that send's reply saw its leftovers then. It reaches the connections that loaded the session with `session.get` or started a turn on it, and only those of the session owner or an admin (anyone's, for a session with no owner). Each message names, as `requestId`, the turn that ended without reading it. One message can arrive by more than one of these routes, so clients drop repeats by `id`.

A reset, a delete or a rewind that removes something does not stop a running turn, and leaves what it has queued alone: the turn still folds those messages in, and its final `status` still lists the ones it did not read, for the connection that started it. When that status cannot be delivered, the session neither keeps nor pushes a message queued before the reset, delete or rewind, as the history it belongs to is gone. The rule is per message: one steered into the turn afterwards is kept and pushed like any other.

### Follow-ups

A scheduled task (see [Scheduled tasks](#scheduled-tasks)) runs in a session of its own. When a run has something to say, the gateway appends its answer to the conversation the schedule was made in, as an assistant message, and pushes it to the owner's connections that have loaded that session:

```json
{
  "type": "session.follow_up",
  "data": {
    "sessionId": "3f6c2a1e-8d47-4b59-a0c3-5e9d7f1b2a64",
    "message": {
      "id": "3f6c2a1e-8d47-4b59-a0c3-5e9d7f1b2a64:14",
      "role": "assistant",
      "content": "## It is out\nThe weights are on the hub since this morning.",
      "timestamp": "2026-11-26T08:01:12.000Z",
      "requestId": "follow-up:6f0c1d2e-7a44-4c3b-9d0e-2b1f5a8c9e10",
      "followUp": { "scheduleId": "sched_mhw2k1a9f3", "label": "Release watch", "jobId": "6f0c1d2e-7a44-4c3b-9d0e-2b1f5a8c9e10", "run": 9, "ended": "condition_met" }
    }
  }
}
```

- `message` is the transcript entry as `session.get` returns it from then on. Its `followUp` mark says which schedule and which run wrote it; `ended` is set when the schedule ended with this run (`once`, `condition_met`, `max_runs` or `failed`), and `failed: true` when the run failed and the content says why.
- The message is only ever written between turns. While a turn runs in the session the post waits for it to end, for at most half an hour.
- Every post also raises a `notification.event` with `category: "follow_up"`, the session as `sessionId` and `targetPath: "/"`. It goes to the schedule's owner only. When the conversation is gone, was archived by hand or stayed busy, nothing is written and the notification points at `/jobs`, where the run's answer is kept.
- Nothing is pushed to a client that is not connected: the message is in the session when it is opened next.
- How updates went that somebody had installed on a [linked computer](desktop-app.md#updates) comes the same way. Its mark holds `"about": "updates"`, with the computer's id and name as `scheduleId` and `label`; its notification has the `category: "computer_updates"` and points at `/computers` when the conversation is gone.

### Structured user input

A tool at any depth, including a specialist several delegations down, can ask the person behind an interactive turn (not `--auto`) a question with a typed answer. The question belongs to the turn, not to the socket. It stays open across a reload until its own deadline, and any connection of the session owner or an admin can answer it. The turn's end, a Stop, a supersede or the watchdog settle it. While it is open, the turn's clocks hold, the gateway watchdog included, and the waited time is credited back.

- `agent.user_input_needed`: `{ requestId, sessionId, inputId, kind, title, toolCallId?, sourceAgent?, payload, timeoutMs, expiresAt }`. `kind` picks the card the client renders, for example `image_settings`, and `payload` is that card's JSON. `session.get` lists the open ones as `openUserInputs`.
- `agent.user_input_resolved`: `{ requestId, sessionId, inputId, outcome, reason?, summary? }`.
  - `outcome` is `configured`, `auto` or `cancelled`.
  - `reason` is one of `user`, `timeout`, `session_preference`, `no_channel`, `turn_aborted`, `user_skipped` or `disconnected_expired`.
- `userInput.respond` `{ inputId, answer }` answers `{ ok: true }` or `{ ok: false, errors: [{ field, message }] }`.
  - A rejected answer leaves the question open to be corrected.
  - `answer` is JSON. It is size-capped (64 KiB by default; the asking tool sets its own cap) and passes the input guardrail before the tool's own validator.
  - An unknown or expired `inputId`, and one the caller may not answer, both get `[{ "field": "inputId", "message": "expired" }]`.
- `userInput.hold` `{ inputId }` answers `{ expiresAt }` when the person opens the full form. The deadline moves to the question's configure window from now, never past the first window plus one configure window. Otherwise it fails with the RPC error `User input request not found or expired`.
- `userInput.preview` `{ inputId, candidateId }` answers `{ dataUrl, width, height }`, a full-size view of something the payload offered, resolved by the asking tool itself. Otherwise it fails with the RPC error `Preview not available`.

## AG-UI Streaming

The SSE endpoint is:

```http
POST /api/chat/stream
Authorization: Bearer <token>
Content-Type: application/json
```

Body:

```json
{ "sessionId": "...", "message": "Summarise the quarterly report" }
```

`sessionId` is optional. An id no session has starts a new session under that id, owned by the caller, so a client may pre-generate one (a UUID, say). Under multi-user auth a session another account owns gets `404`, and so does one only the durable session store holds (another gateway instance's), which the request leaves as it was. So does an id no session has unless it is 1 to 128 letters, digits, `_` or `-` (a UUID is fine). An id with a colon is read as naming another session: one in a namespace the system mints ids in for runs no chat started (`sub:`, `workflow:`, `a2a-in:`, `a2a-out:`, `a2a:`, `mcp:`, `fed:`, `eval:`, `eval-judge:`, `scene-eval:`, `selfimprove:`, `job:`), whose shared facts live under its id, and one ending in `:ephemeral`, whose sub-agent runs resolve to the session named before it. A `sessionId` that is not a string (or `null`) gets `400`.

Under multi-user auth a turn takes the operator rank, as a mutating `/api` call does: a caller whose role ranks below `operator` (a `viewer`, or an extension role below rank 50) gets `403` with `{ "error": "Operator role required for this action" }`, audited as `rbac_denied` with `surface: "agui"`. With auth off no role is checked.

It emits the same logical event types used by the WebSocket flow.

In addition to the normal text and tool events, the stream can emit:

| Event | Meaning |
| --- | --- |
| `OPERATOR_INTERVENTION` | runtime guidance telling the client that the user can stop the current run, start a fresh session, or ask for approval to stop a stuck external process |

Example payload:

```json
{
  "type": "OPERATOR_INTERVENTION",
  "runId": "...",
  "notice": {
    "reasonCode": "network_failure",
    "severity": "warn",
    "summary": "web_fetch hit a network or service failure",
    "detail": "You can stop this run, start a new one, or ask the agent to stop and restart the affected process with approval.",
    "toolName": "web_fetch",
    "actions": [
      { "kind": "stop_turn", "label": "Stop this run" },
      { "kind": "new_session", "label": "Start a new session" },
      {
        "kind": "request_approval",
        "label": "Ask the agent to stop it with approval",
        "prompt": "Stop the current external process or stuck task. Ask for approval before taking any destructive action."
      }
    ]
  }
}
```

## A2A JSON-RPC

Endpoint:

```http
POST /a2a/agents/:name
Authorization: Bearer <token>
Content-Type: application/json
```

This is the legacy in-process route. It is deprecated in favour of `tasks/send` at `/a2a/v1` ([below](#public-a2a-surface)), and the gateway logs a warning the first time it serves it. It is served whatever `a2a.enabled` says. Set `a2a.legacyAgentRoute: false` to turn it off; every request then gets `404` with the JSON-RPC error `-32601` `Method not found`, before the token is looked at.

The current method name is `tasks/send`.

Request:

```json
{
  "jsonrpc": "2.0",
  "id": "call-1",
  "method": "tasks/send",
  "params": {
    "task": "Summarise the following text",
    "context": "optional extra context",
    "sessionId": "optional-session-id"
  }
}
```

`sessionId` names the session the run works in: the run reads and writes that session's shared facts, peer messages and checkpoints. Leave it out and the run gets a new session of its own. With auth off the id is used as given, so it can name a chat session. Under multi-user auth (`auth.enabled`) it names a session in the caller's own namespace instead, derived from the caller's account and the id: the same id from the same account reaches the same session on this route and on `tasks/send` at `/a2a/v1`, and it never joins an existing chat session, the caller's own included. The response does not carry the session id.

Under multi-user auth the task also runs as the account the token names, with the workspace root and memory that account's chat runs have. A signed token whose account has been removed gets `401`, as on `/api`. Running an agent takes the operator rank, as a mutating `/api` call does: a role below `operator` gets `403` with the JSON-RPC error `-32003` `Operator role required`, audited as `rbac_denied` with `surface: "a2a_legacy"`.

`params.autoApprove: true` grants the run's approval-gated tool calls without asking anyone, except two: a scene's `humanInLoopSteps` step, which the run reaches through `run_workflow`, still goes to the scene's `approvalChannel` and is refused when the scene names none (there is nobody to ask here); and a call to a tool with an approval policy still goes to its approvers ([Tool Tiers](tool-tiers.md#who-may-approve-a-call-approval-policies)). It is honoured only from a caller whose role ranks at `gateway.overrides.autoApproveMinRole` or above (`viewer`, `operator` (the default), `admin`, or `disabled` for no one). From a lower role it is ignored and audited as `a2a_auto_approve_refused`: the run then has no approval channel, so an approval-gated call fails closed. With auth off the request is honoured unless the floor is `disabled`.

Response:

```json
{
  "jsonrpc": "2.0",
  "id": "call-1",
  "result": {
    "output": "...",
    "agentName": "summarizer"
  }
}
```

Calling any other method returns `-32601` with `Method not found — use tasks/send`.

### Public A2A surface

`POST /a2a/v1` (JSON-RPC `tasks/send`, `tasks/get`) and its agent card at `GET /.well-known/agent-card.json` are served when `a2a.enabled` is set. The JSON-RPC endpoint takes the shared `a2a.inboundBearerToken` when one is configured, and otherwise a gateway token (or, with OIDC A2A on, a peer's token from the identity provider). Under multi-user auth a gateway token whose account has been removed gets `401`, as on `/api`, and a `tasks/send` task runs as the account the token names, with the workspace root and memory that account's chat runs have. A caller with the shared bearer or an OIDC peer's token is no account of this deployment, and its task runs in the shared workspace root. Under multi-user auth a `tasks/send` `sessionId` that is not a string gets the JSON-RPC error `-32602`.

Under multi-user auth `tasks/send` with a gateway token takes the operator rank: an account whose role ranks below `operator` gets the JSON-RPC error `-32003` `Operator role required`, audited as `rbac_denied` with `surface: "a2a"`. The shared bearer and an OIDC peer's token are machine callers the operator configured and have no role to check. `tasks/get` takes any caller and returns only that caller's own tasks, as before.

## MCP server

### Configured MCP servers

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/mcp/servers` | every configured server with its status and tools; any signed-in account. Each value of a server's `env` and `headers` is masked (`••••••••`), as is any field named as a credential. `command`, `args` and `url` are not: a key belongs in `env` or `headers` |
| `POST` | `/api/mcp/servers` | `{ id, config }`: adds the server, or replaces the one with that id. A masked value in `config` stands for the value stored at the same place; one with nothing stored behind it is dropped |
| `PATCH` | `/api/mcp/servers/:id` | merges the body over the stored config at the top level (an `env` or `headers` map in it replaces the stored one), each masked value restored from the stored one, key by key. A save here or by `POST` that changes a server's `url` answers `400` unless every header that goes along is typed in again |
| `DELETE` | `/api/mcp/servers/:id` | removes the server |
| `POST` | `/api/mcp/servers/:id/reconnect` | a fresh handshake |

So a client can send back the config it was shown, masks and all, without losing a key it never saw.

### Serving MCP

`/mcp` serves the MCP streamable HTTP transport when `mcp.expose.enabled` and `mcp.expose.http.enabled` are set. With `mcp.expose.http.requireAuth` (the default) it takes a gateway token, in the `Authorization` header or a `?token=` query parameter. Under multi-user auth the token's account is looked up on every request, as on `/api`: a token whose account has been removed gets `401`, and a caller has the role its account has now, not the one the token was signed with. Calls run as that account, with the workspace root and memory its chat runs have. An `mcp-session-id` is served only to the account that opened the session; any other caller gets `404` with `Unknown MCP session`, the reply an unknown id gets. With `requireAuth` off every caller is anonymous, with the operator role, and its calls run in the shared workspace root.

A caller below the operator rank, such as a `viewer`, may call Tier-0 tools only, and no agent or scene. Some Tier-0 tools read or move the shared automation browser, which may be signed in to sites; see [Security Model](security.md#roles-on-the-surfaces-outside-api) before serving `/mcp` to viewers.
