# Security Model

<p align="center">
	<img src="../assets/brand/swarmLogo.svg" alt="StarlingAI logo" width="180" />
</p>

StarlingAI is designed for self-hosted deployment with no assumption of a trusted network. The "Guarded" in StarlingAI reflects a fundamental constraint of the swarm architecture: agents in a starling murmuration are free to move, but StarlingAI agents operate within strict security boundaries. Speed and autonomy never come at the cost of control.

Every component applies defence-in-depth: authentication at the edge, tool access control in the runtime, secret scanning on outputs, and a complete audit trail. This security model is domain-agnostic — the same guardrails protect the swarm whether it is doing research, writing code, automating browsers, or managing communications.

The swarm is allowed to improve itself only within bounded non-crucial surfaces: prompts, user and workflow memory, sub-agent definitions, and approved tool assignments for those sub-agents. That self-improvement must remain faithful to the base README philosophy and may never weaken the security contract described here.

In particular, secrets are outside autonomous control. Stored credentials, tokens, and secret material must never be read into model context or surfaced as plain text to an agent. They may only be consumed through dedicated secret-safe tools under the existing approval, audit, and redaction rules.

See also: [Tool Tiers & Guardrails](tool-tiers.md) · [Configuration Layout](../config/README.md) · [REST API & WebSocket](api.md)

---

## Authentication

The gateway uses JWT tokens for both WebSocket and REST authentication.

### Signing Secret Priority

The JWT signing secret is resolved in this order:

1. `SAI_JWT_SECRET` environment variable (≥32 chars) — explicit override, recommended for production and CI.
2. `gateway.jwtSecret` in config (≥32 chars) — takes precedence over **both** persisted secret files below, so a value left here silently overrides the auto-generated one.
3. `./.starlingai/.jwt_secret` — auto-generated on first run, persisted in the workspace. Written with mode `0600`.
4. `~/.starlingai/.jwt_secret` — reused if a home-scoped secret from an older installation exists.

If none of the above is present, a cryptographically random secret is generated and written to option 3. Tokens are stable across restarts with zero configuration.

### Generating Tokens

```bash
# Default token
pnpm sai token

# Named user with role and custom expiry
pnpm sai token --user alice --role viewer --ttl 7d
pnpm sai token --user deploy-bot --role admin --ttl 30d
```

Tokens carry a `sub` claim holding the user id (the standard JWT subject — not a `user` claim), a `role` claim, and a standard `exp` expiry. The gateway validates `exp` on every request. Under multi-user auth the role must be one that core or a loaded extension declares ([below](#roles-nobody-declares)): `--role` with any other name mints a token the gateway refuses.

`sai token` (and the setup wizard's dashboard token) mints a **bootstrap token**, marked with the claim `bst: true`. Under multi-user auth a bootstrap token is an instance credential, never an account: `--user alice` is a bootstrap principal named alice, with storage of its own, not alice's account. Whoever holds the JWT secret can mint one, so a bootstrap token works whatever accounts exist; rotating the secret revokes every token. Account tokens come from signing in (`POST /api/auth/login`, or SSO) and carry the account id (claim `aid`). The gateway resolves them on every request, and on every message of an open dashboard socket, only while that account still holds that id and the token's username. A token with neither claim (minted before account ids, or by hand) works only while the deployment has no account at all, the window in which the first account is created. With auth off neither claim changes anything.

### Auth Failure Rate Limiting

Authentication failures are rate-limited to **10 attempts per 5-minute window per IP address** (`checkAuthRateLimit` in `packages/core/src/gateway/auth.ts`). A successful auth clears that IP's counter.

The limit covers exactly three surfaces: `POST /api/auth/login` (HTTP 429), `/ws` connections (closed with code 4429), and `/ws/browser-vnc` upgrades (HTTP 429). Every other `/api/*` route rejects an invalid or missing bearer token with a plain 401 and is **not** rate-limited — put a reverse proxy in front of the gateway if you need blanket per-IP throttling.

### Roles Nobody Declares

Under multi-user auth an account or a token can only hold a role that core (`viewer`, `operator`, `admin`) or a loaded core extension declares. Role names compare case-sensitively. Any other role signs nobody in, whether it is a typo (`Admin` included) or the role of an extension that failed to load or is no longer installed:

- **The account cannot sign in.** `POST /api/auth/login` answers `401` after the password check (`This account's role is not known to this gateway: …`), audited as `auth_account_refused` with the role. An extension auth provider's user is refused the same way, and so is a user of that store whose record has no role at all.
- **Every token that carries such a role is refused** wherever a revoked token is: `401` (`Unauthorized (account no longer valid)`) on `/api`, close code 4401 on the dashboard socket (at the handshake, and at the next message of a socket that is already open), and `401` on the AG-UI stream, `/mcp`, `/a2a/v1`, `/a2a/agents/:name` and the browser preview.
- **Its queued work does not run.** A job the account queued fails as one of an account that no longer signs in, and is not queued again. So does each run of its schedules, and a schedule ends after such runs as after any failed ones: one that runs once is removed at its first refused run, a repeating one after three refused runs in a row. A schedule that ends says so in a notification to its owner, and in its conversation while that is still there.
- **Where the role comes from.** An account's role is read from its record (`auth.users[].role`, or the extension store's user) on every request, so a change to it takes effect at once. A bootstrap token, a token of the empty-store window and an identity-provider account carry theirs in the token. A token with no `role` claim at all counts as `operator`, as before. Work done for an identity-provider account while nobody is signed in (a queued job, a scheduled run, a turn nobody sent) answers to the role its identity provider granted at the account's latest sign-in, which the account registry records (`grantedRole` in `accounts.json`).
- **Identity provider.** An `auth.oidc.roleMapping.defaultRole` that nobody declares maps nobody: a person the identity provider grants none of the listed roles is refused (`sso_failed`).
- **A standalone scene worker** (a split deployment) loads the core extensions as the gateway does, so their roles are declared there and an extension's credential backend (`authProvider`) is the store it looks a job's owner up in, as the gateway does; a lookup that throws fails that job, with the reason. Their boot hooks run there with `ctx.host` `"scene-worker"`. An extension that does not load there declares no role there: the jobs of the accounts holding its roles fail in that worker, which logs `core extension failed to load — skipped`. It loads them once, so restart it whenever the gateway's extensions change.
- **The log.** The gateway logs each refusal at error level, once per account and role: `Sign-in refused: the role is declared by neither core nor any loaded extension. …`, with the role and the account id (for a bootstrap token its kind instead), and nothing else of the account.

Before, such a role counted as `operator`. So when an extension failed to load, every account holding one of its roles signed in as an operator: a fork's patient role at rank 10, say, read the account roster and drove sessions.

**What that rule left behind.** Some records keep the role they were saved with, and the check above does not reach them:

- A chat session records the role it was opened with. Its turns answer to the role the person who sends the message holds now, when the chat is theirs, and otherwise (an admin driving it, a turn nobody sent) to the role its owner's account holds now. Only the session of an identity-provider account whose registry entry records no granted role yet (see below) still answers to the recorded role in a turn its owner did not send.
- A queued job or a schedule of a bootstrap token runs with the role it was queued with, since the gateway holds no other role for it. So does one of an identity-provider account until the person signs in again: the account registry records the role granted at each sign-in, and entries written by an older gateway have none. One queued while the old rule made its owner an operator keeps running as `operator` until then, even when its owner can no longer sign in. (The jobs and schedules of builtin accounts and extension store users run with the role their record holds when they start.)
- An identity-provider account's token carries the role it was granted at sign-in: one minted while the old rule mapped an undeclared `defaultRole` to `operator` works as `operator` until it expires (24 hours at most).

So after upgrading from a build without this check, if an extension failed to load at some boot (look for `core extension failed to load` in the old boot logs) or an account's role was misspelt, archive the sessions those accounts opened meanwhile (an admin may archive any session) and review their schedules: an admin's `GET /api/schedules` lists everyone's, and `DELETE /api/schedules/:id` removes one.

**Getting a locked-out account back in.** Load the extension again, or give the account a declared role:

- Restore the extension. The boot log says why it did not load (`core extension failed to load — skipped`, audited as `extension_load_failed`). Once it loads, its accounts sign in with their roles again, and the tokens they already hold work again.
- Change the role. For a builtin account, edit its `role` in `auth.users[]` where the roster lives: the runtime config (`/data/starlingai.runtime.json` in Docker, `workspace/runtime/runtime.overrides.json` otherwise) or the config shard that lists it. The gateway reloads the file. Keep the record and its `id`: an account deleted and created again gets a new id, and its stored data stays with the old one. For an extension auth provider's user, change the role in that provider's store. For an identity-provider account, change the role mapping or the `defaultRole`; the person then signs in again.
- For a bootstrap token, mint a new one with a declared `--role`.

Neither brings back what failed while the account was locked out: its failed jobs stay failed and its removed schedules stay removed. Queue those jobs again and make those schedules again.

With auth off nothing changes: there is one operator, the token's own claims stand, and a role nobody declares counts as `operator`.

### Roles On The Surfaces Outside `/api`

Under multi-user auth a mutating `/api/*` request (anything but `GET`, `HEAD` and `OPTIONS`) needs the `operator` rank or higher: the mutation gate refuses a lower role with 403 and audits `rbac_denied`. Four surfaces are served outside `/api`'s middleware and run agents or reach the live browser, and they apply the same rule, each audited as `rbac_denied` with its `surface`:

| Surface | Refusal |
|---|---|
| AG-UI stream, `POST /api/chat/stream` | HTTP 403 (`agui`) |
| Legacy A2A route, `POST /a2a/agents/:name` | HTTP 403, JSON-RPC `-32003` (`a2a_legacy`) |
| `tasks/send` at `/a2a/v1` with a gateway token | JSON-RPC `-32003` (`a2a`) |
| Browser preview, the `/ws/browser-vnc` upgrade | HTTP 403 (`browser_vnc`) |

So a `viewer` can neither run a turn or an agent on these four surfaces nor take over the shared automation browser through its VNC bridge. The bridge also checks whose view it opens: `/ws/browser-vnc/<id>` names a browser session, and it opens for the owner of the chat that delegated that browser run, or an admin. A path that names no session, or an unknown one, is an admin's alone. Refusals are audited as `rbac_denied` with `reason` `not_session_owner` or `no_browser_session`. Ranks compare as the mutation gate's do (viewer 10, operator 50, admin 90), so an extension role of rank 50 or more passes. An A2A caller with the shared `a2a.inboundBearerToken` or an OIDC peer's token is no account and has no role to check. `/mcp`, the public agent card and the dashboard socket `/ws` are outside this rule. With auth off no role is checked anywhere here.

Two keys narrow the legacy A2A route further. `a2a.legacyAgentRoute: false` turns it off (404); it is served whatever `a2a.enabled` says, so a deployment that does not call it should set this. Its `autoApprove: true` grants the run's approval-gated calls, though never a scene's `humanInLoopSteps` step (Layer 2 below) and never a call to a tool with an approval policy, which still goes to its approvers. It is honoured only from a role at `gateway.overrides.autoApproveMinRole` or above (`viewer`, `operator` (the default), `admin`, or `disabled`). Below the floor it is ignored, audited as `a2a_auto_approve_refused`, and an approval-gated call of the run fails closed.

Outside the VNC bridge a viewer can still reach that browser, which may be signed in to sites. When `/mcp` is served (`mcp.expose.enabled` and `mcp.expose.http.enabled`), it lets a viewer call every Tier-0 tool it exposes (all of them while `mcp.expose.exposeTools` is empty), though no agent, scene or Tier-1+ tool, and several Tier-0 tools use the shared browser:

- `browser_navigate` sends it to a URL and returns the page it lands on.
- `browser_snapshot`, `browser_screenshot` and `browser_wait_for` return the page it shows.
- `browser_axe_audit` can do both.
- `web_fetch` renders a page in it, with its sign-ins, when the direct request fails, is answered with an error status or returns almost no text, as a page behind a login does.
- `web_search` moves it when it falls back to the browser.

In a deployment that has viewer accounts and a browser signed in to anything, keep `mcp.expose` off, or set `mcp.expose.exposeTools` to a list without these tools. That list applies to every caller, operators included.

---

## Credential Store

The encrypted credential store holds secrets that should survive restarts but must not live in plain text on disk.

**Encryption:** AES-256-GCM with authenticated encryption. The key is derived from `SAI_MASTER_KEY` using scrypt.

**Location:**

- local development default: `./.starlingai/credentials.enc`
- Docker Compose default: `/workspace/.starlingai/credentials.enc` (Compose sets `SAI_CRED_STORE` explicitly)
- explicit override: `SAI_CRED_STORE`

**What is stored:**
- Channel configurations (bot tokens, signing secrets, access tokens)
- Site credentials (usernames, passwords, URL shortcuts)
- Scene definitions created via the dashboard
- Channel pairing state (authorized sender IDs)
- Any `secret:key` references used in `starlingai.json`

Who may use a stored login (`allowedUsers`) survives a dashboard edit: a save keeps every field its body leaves out and clears one sent empty (an edit used to drop the restriction, and the stored field selectors, because the form never sent them). `GET /api/sites` lists only the logins the caller may use (an admin sees all), and another user's restricted login reads as not found to an edit or delete.

The store is read on startup and written on every change. The master key (`SAI_MASTER_KEY`) is the single point of trust — protect it as you would a root credential.

**Keys in the dashboard settings.** The settings routes any signed-in account can read (multimodal, model routing, document search, channels, `GET /api/agents`) return keys masked, and a masked key sent back stands for the stored one. So do the lists of MCP servers, scenes and jobs: `GET /api/mcp/servers` masks every value of a server's `env` and `headers`, whatever it is called, and `GET /api/scenes` and `GET /api/jobs` each webhook key, which alone runs its scene or job (`config/credential-fields.ts` says which fields hold a credential). A server's `command`, `args` and `url` stay readable, so a key does not belong there. A key goes only to an endpoint it already went to: a save that moves an endpoint must carry the key typed in, or `null`/`""` for none (`gateway/config-secrets.ts`, applied to those routes, `PATCH /api/agents/:name/model` and config-assistant apply). An MCP server's stored headers stay with its `url` in the same way: a save that moves the `url` types them in again (as a `$NAME` too, which is how a server is given its key). A stdio server's `env` has no such rule, since it goes to a command an operator may set to anything. A `$NAME` or `secret:name` reference in a save is not a key typed in — it names a secret the caller never saw — so it passes only where it already went. Where an unset key falls back to another (the vision, orchestrator and embeddings keys to the provider's key, a sub-agent's to the default key), moving the endpoint needs that key set explicitly; `""` sends none. A save is judged on the config it leaves in effect, not on its body — a key a config shard sets survives a save that leaves it out, and an env-pinned model (`SAI_PRIMARY_MODEL`) decides whose key stands in — against the config as it loads from disk before the save, and each stand-in key is the one the runtime's own resolver sends (the embeddings resolve theirs apart from chat). A sub-agent's model change is saved to the config overlay like the others.

## Per-User Resource Access (RBAC)

When multi-user auth is enabled (`auth.enabled: true` with accounts in `auth.users[]`), shared resources can be bound to specific users with an **`allowedUsers`** list. The authenticated caller is enforced against it before any access:

| Resource | Where to set `allowedUsers` |
|----------|-----------------------------|
| Mail / calendar / contacts accounts | `config/mail/accounts.json` per account |
| Stored site credentials | `sites.<host>` in `starlingai.json` (or the runtime credential store) |
| Computer-use nodes | `computerUse.nodes.<name>` in `starlingai.json` |

Semantics (backwards compatible):

- **Empty / omitted** `allowedUsers` → the resource is **shared** (every authenticated user may use it). Unbound-is-shared is by design; private-by-default would need a per-resource owner model.
- **No requesting user** + an **unbound** resource → allowed (the `allowedUsers` lists are inert until `auth.enabled`).
- **No requesting user** + a **bound** resource → **the two enforcement points differ here:**
  - *Stored site credentials and computer-use nodes* go through `canAccessResource` (`guardrails/resource-access.ts`), which **fails closed** under active multi-user auth — allowed only when `auth.enabled: false`.
  - *Mail / calendar / contacts accounts* are enforced by the mail-service instead (`packages/mail-service/src/account-access.ts`). It cannot see `auth.enabled`, so a request without the caller's headers is ambiguous there: it **allows** it, unless the mail-service runs with `SAI_MAIL_REQUIRE_IDENTIFIED_USER=true`, which denies it for a bound account. Set that variable wherever gateway auth is on (in Docker the mail-service reads `.env` too). The gateway sets the headers on every request that has a caller, so without the variable the gap is reachable only by a caller that bypasses the gateway's user context (e.g. a service-token path).
- Otherwise → access is allowed only if an entry of the list names the caller (below).

**Entry forms.** With auth off an entry is a username, compared case-insensitively, as always. Under multi-user auth an entry matches by the kind of caller:

| Entry | Grants |
|---|---|
| `account:<id>` | the account with that immutable id |
| `alice` (bare) | the account whose username is `alice`, or a bootstrap token whose `sub` is `alice` |
| `principal:<raw>` | a channel sender, an A2A peer, or a scene, job or workflow run with that raw name |

A channel sender, a peer or a run never matches a bare entry. Their names are chosen by whoever sends: a mail `From` address, a Telegram id, a peer's `sub`. A bare entry used to match any caller whose raw name was the same string, so mail from a spoofed address equal to a listed username was granted that resource. A bare entry names an account by a username nobody can take over by editing their own profile: a builtin username never changes, an identity-provider username is frozen at the first sign-in, and the name of a deleted or retired account stays held against new identity-provider subjects and channel senders. Only an admin can hand such a name on, by creating a deleted builtin account again or releasing a retired account's name; the delete and retire replies list the entries that still name it. Prefer `account:<id>` for identity-provider accounts (see [iam-sso-oidc.md](iam-sso-oidc.md#accounts-one-per-idp-subject)). At boot the gateway logs, once, every bare entry in its own config that no account and no bootstrap token holds; such an entry grants nothing now, and is most likely a channel id that needs the `principal:` form.

Enforcement is centralized: the gateway threads the authenticated caller into tool execution (`guardrails/resource-access.ts`) and forwards it to the mail-service. For an account that is `X-Sai-User: <username>` plus `X-Sai-Account: <id>`, for a bootstrap token `X-Sai-User: <sub>`, and for anyone else `X-Sai-User: principal:<raw>`. The mail-service matches the same three entry forms in `allowedUsers` and `isolatedUsers` ([its README](../packages/mail-service/README.md#accounts-file)). A restricted mail account returns 403, and a restricted node or credential is treated as not-found (no existence leak). Tool tiers, sandboxing, and approval gates remain global and are not affected by `allowedUsers`.

## Per-User Data Isolation

When `auth.enabled` is true, per-user stores are partitioned per caller, so different logins never share personal data. The partition key is the caller's **account id**, never its username.

**Accounts and principals.** Every caller is one of two kinds:

- An **account** has an immutable id of the form `<prefix>-<16 hex>`, minted at random and never derived from the username. A builtin account's id is `auth.users[].id`: the dashboard mints it when it creates the account, and `pnpm e2e:setup` for the e2e accounts. An identity-provider account's id is `oidc-<16 hex>`, minted at its subject's first sign-in ([iam-sso-oidc.md](iam-sso-oidc.md#accounts-one-per-idp-subject)). An extension auth provider's user keeps the segment of its own immutable user id. An account deleted and created again under the same name gets a new id, so it starts empty and never sees what the old one left. Do not edit an id, and never copy one to another person's record: whoever holds the id holds that storage. The config load refuses two records with one id.
- A **principal** is everything else: a bootstrap token (`sai token`), a channel sender, an A2A peer, a scene, job or workflow run. Its storage is keyed by the segment its raw name always had. A principal is never an account, even when its name is an account's username.

| Store | Partitioning |
|-------|--------------|
| Workspace root of a turn | `<workspace>/users/<id>/` (a principal's: its segment): the account's generated files, uploads, workspace-scope memory and skills; a turn's sandbox mounts this directory |
| Durable user memory | `<user-memory base>/users/<id>/` (`memoryDirForScope('user')` → `userScopedDir`) |
| Dialectic user-model | per-user file under `<state base>/users/<id>/` |
| Personality | global default + per-user **override** under the same directory (resolve order: override → global → built-in) |
| Graph memory | user-scope nodes carry the account id as `m.tenant`, workspace-scope nodes the id of the root they were stored in; readers filter on it (and include it in the cache key) |
| Documents | the corpus `user:<id>` and the upload folder `uploads/user-<id>/`, plus the corpora from before account ids that the account adopted in the migration |
| Records | sessions, scene jobs and missions (`account_id`), schedules, user knowledge bases (`ownerAccount`), and the entries of the deployment's agent ledgers carry the account they belong to |

The whole turn — and every `/api/*` route, the dashboard socket, AG-UI, MCP and A2A — runs under the caller's identity (`runWithRequestContext({ identity })`), set and replaced whole, and a delegated sub-agent inherits it, so prompt-assembly, memory, user-model, and personality all resolve to the caller. A tool call acts as one identity, never a name from one caller and an account from another. Under multi-user auth an identity with a name and no kind is a principal; when its name is an account's username, deriving its storage throws, so a path that forgot to carry the account fails loudly instead of reading the wrong bucket. With auth off there is one shared path and every check compares names, as always.

Shared per deployment: the config zones, and the agent outcome ledger, flow memory and config-assistant proposals at the shared root's `.starlingai/`, whose entries each name their account (readers show an entry's text only to its account, see `docs/memory-context-overview.md` §6).

**Ownership.** A record is its owner's by identity: an account's record belongs to the caller with that account id, a principal's to the same kind of caller with the same name. Admin exemptions stay where they were. This one rule covers sessions (the REST routes, the dashboard socket, AG-UI, session search, questions a turn asks), scene and job runs, knowledge bases and documents, MCP session reuse, A2A `tasks/get`, schedules, the long-running dock and missions.

**Data from before account ids** was stored under the segment of the username. No account reaches it until an admin moves it with the account migration ([QUICKSTART](../QUICKSTART.md#upgrading-to-account-ids)), and nothing reads it by a guess in the meantime: a builtin account without an id cannot sign in (403 after the password check), an identity-provider account with data under its name waits `pending`, a chat from before ids is visible to admins only and runs no turn, a schedule from before ids does not fire, and a job queued before ids fails when a worker claims it (queue it again). A channel sender whose conversation predates ids starts a new one. What stays where it is (a bootstrap token's, a channel sender's, a run's or an extension provider user's) gets its owner back in the migration: its chats, schedules, jobs and knowledge bases from before ids get its kind (an extension user's its id), and its documents from before ids stay readable to it. At boot under multi-user auth the gateway logs one warning with what waits.

**Channel senders.** Under multi-user auth a sender is refused when its id is an account's username (a deleted builtin account's too), derives to an account's id, or is a user id of an extension auth provider: no session, no turn and no reply, audited as `channel_sender_refused`. Such a sender's raw id would otherwise reach the storage that account used before account ids.

Editing the shared **global** personality under auth requires the **`admin`** role (rank 90 > operator 50 > viewer 10); a regular operator only edits their own override (`PUT`/`POST /api/personality?scope=global`).

The dashboard socket (`/ws`) draws the line the REST gate draws: each RPC method has a minimum role, checked against the role the store holds at every call, so a viewer reads its own sessions there but opens no session, runs no turn and answers no approval (`Forbidden: …`, audited as `rbac_denied`). `--auto`, which grants a turn's approvals without asking, needs `gateway.overrides.autoApproveMinRole` (default operator). The input guardrail trusts only a scene's or job's own task text, which the scene worker runs on the `scene` channel: a client can neither open a session on that channel nor have its own message trusted in one (a chat into a running scene's session is screened like any other). See [api.md](api.md#websocket-rpc).

Creating, deleting or resetting the password of an account (`POST`/`DELETE`/`PATCH /api/auth/users`) requires **`admin`** as well. The default `pnpm sai token` is an admin bootstrap token, which is how the first account is created. Deleting an account stops its tokens and ends what it has running: its open sockets close, its chats are archived and a turn it is running stops, its queued and running jobs are cancelled, its schedules are disabled, and its MCP sessions and A2A tasks end. A tombstone in `<workspace>/.starlingai/accounts-retired.json` keeps the name from channel senders and new identity-provider subjects; when it cannot be written, nothing is deleted. The reply lists `aclReferences`, the `allowedUsers` entries in the gateway's config that still name the username or `account:<id>` (config is never edited). The storage stays under the old id until `pnpm sai migrate-account-ids --purge-retired <id>` removes it. An admin may create the name again: the new account gets a new id and starts empty, but a bare `allowedUsers` entry for the name grants it, so rewrite those entries first. A password reset keeps the account (tokens already issued stay valid until they expire). No account is created under `auth.provider: "oidc"`, where the identity provider owns the usernames, and the last admin account cannot be deleted.

**Route policies.** A core extension can limit any `/api/*` route, and the surfaces the gateway answers before its router (`POST /api/chat/stream`, `/mcp`, `/a2a/v1`, `/a2a/agents/:name`, `/.well-known/agent-card.json` and the WebSocket upgrades `/ws` and `/ws/browser-vnc/*`), to listed roles (`roles`), or keep listed roles off them (`denyRoles`): see [forking.md](forking.md#3-add-your-domain-backend-as-a-core-extension). Without a matching policy each of those surfaces keeps its own check: the token must resolve to an account, and the four that run agents or reach the live browser (the AG-UI stream, the legacy A2A route, `tasks/send` at `/a2a/v1` and the browser preview) also take operator rank ([Roles On The Surfaces Outside `/api`](#roles-on-the-surfaces-outside-api)). Any signed-in role, a viewer included, can open the dashboard socket and call tools over MCP. A deny policy only subtracts: a caller it does not name meets the next matching policy, core's own included, as if it were not there. A refused `/ws` closes with code 4403, and an open one closes with 4403 once its account's role changes to one the policy refuses. A refusal is audited as `rbac_denied`. A malformed policy refuses every caller on its path instead of being skipped, and a policy naming a role nobody holds is logged at boot.

Remaining gaps (acceptable for trusted-operator deployments): the graph's non-L0 rerank signals and the `graph_*` tools still operate on a shared instance graph; `/api/app/:id/*` (a running served app) takes any signed-in caller, not only the account that started the app; and a dashboard socket opened before its token expired stays open after. See `docs/memory-context-overview.md` §6 for the full account.

## Secret-Safe Login Automation

Stored credentials are designed to stay out of the LLM context even when the swarm automates logins.

- `get_site_credentials` returns only non-secret metadata such as the hostname, login URL, selectors, and notes.
- `site_fill_credentials` resolves the stored username and password internally and fills browser form fields without exposing either value to the model.
- `computer_type_credential` performs the same protected injection for remote desktop or computer-use sessions.
- Approval gates should target the secret-bearing action (`site_fill_credentials` or `computer_type_credential`), not the metadata lookup step.

**Only on its own website.** `site_fill_credentials` types a login only into a page whose host is the login's own, the `www.` pair of its own when that is a registrable domain (IP addresses and `localhost` stay exact), or the exact host of a URL recorded with it (its login URL and named URLs, e.g. a single sign-on page). Any other subdomain (`login.example.com` for `example.com`, a subdomain a platform hands its users) is another site. https is required, unless a recorded URL reaches that host over http or the host is this machine.

**Authenticator codes.** A login can keep an authenticator key (Settings → Site Credentials → Authenticator key: the setup key or `otpauth://totp/…` link shown next to the QR code; SHA1/256/512, 6–8 digits, 1–300 s). It is write-only, like the password, and is deleted with its login. `site_fill_credentials` with `kind: "otp"` computes the current code (RFC 6238) just before typing it; the key and the code never reach the model, a log or the tool's output. Codes sent by email or SMS are the person's to type (see mail below).

**Never twice blindly.** When the fields were typed but the submit failed, the result says the outcome is unknown and to check the page first; the same fill on the same unchanged page (same chat, site and kind) is refused for two minutes. A new URL or new page text (an error, the next step) allows it again. The submit is withheld when the password or code could not be typed. A failed Playwright answer no longer carries what was typed back to the model.

Credential access and secure fill events are still audited, but secret values remain redacted in tool results and audit sinks.

**Sign-in secrets in mail** (`mail.hideAccessSecrets`, default on). Before an email reaches the model, a check (the routing-tier model, one email at a time, thinking off) decides whether it gives access to an account: a one-time or verification code, a sign-in or magic link, a password-reset or recovery link, a temporary password, backup codes, an API key or token. Such an email keeps its sender, recipients, date and ids; its subject, body, preview and links are withheld, and the result tells the model to ask the user to open it. A failed or timed-out check (15 s each, six at a time, the rest of a read hidden after six timeouts in a row) withholds the email too. `mail_search`, `mail_list_unread`, `mail_read` and `mail_save_attachment` are checked; drafts are not. Only an email with no link, no digit and no generated-looking word skips the check. Limits: the check reads up to 8,000 characters (the start and end of a longer email); attachment contents are not checked, only their names; mail arriving on the email channel becomes a user turn unchecked; under a hosted model preset the check itself runs on that provider.

---

## Guardrails Stack

Every message and tool call passes through four sequential guardrail layers. Layers run in order; a block at any layer prevents progression to the next.

### Layer 1 — Input Scanner

Applied to every user message before it reaches the orchestrator LLM.

Detects:
- **Prompt injection** — instruction override phrases ("ignore previous instructions", "you are now DAN", etc.)
- **Jailbreak templates** — known patterns for role confusion and authority escalation
- **Indirect injection** — instruction fragments embedded in content the agent is asked to process (web pages, documents, emails)
- **Credential-extraction phrasing** — requests such as "show me all API keys" (`extract_credentials`)
- **Padding / steganography heuristics** — zero-width and bidi-override characters, long base64 blobs, excessive character repetition

> **Layer 1 does not scan for secret or PII *values*.** There is no credit-card,
> SSN, or private-key detection on the input path — `INJECTION_PATTERNS`
> (`packages/core/src/guardrails/input.ts`) matches injection and jailbreak
> phrasing only. Secret *values* are caught on the way **out**, by the Layer 3/4
> output redaction (`guardrails/output.ts`). Do not rely on this layer to stop a
> user pasting credentials into the chat.

Blocked messages return `status: "blocked"` to the client. The block event is recorded in the audit log with the matched pattern type (but not the full pattern content, to avoid logging the injection attempt verbatim).

**Workflow parameters.** A scene's or job's task text is operator-authored, so the scene worker runs it on channel `scene` as trusted workflow input: the scanner notes injection patterns in it but does not block them (a scene's own security instructions would trip it). The parameters a caller passes into such a run are not operator-authored, so every entry point screens the values it templates into a task as untrusted input first: `/job` and `/run` in chat, `POST /api/scenes/:name/run` and `POST /api/jobs/:name/run`, an MCP `scene__<name>` call (its params and its `context`), and a channel trigger (what it captures or parses from the sender's message). Only what a task reads is screened: a value under a name no scene task reads reaches no model and is left alone. That covers the message a trigger matched and the sender's id unless a step passes them on, a body key no template names, and a step param its scene's task does not read. The check is the one an untrusted chat message gets, minus the repetition limit, and with the length limit `guardrails.maxInputLength`. A code banner or a markdown table rule trips the repetition limit, and a queued run still applies it to its whole task. A refused value starts nothing. `chat.send` answers `status: "blocked"`. REST answers `400`; the web chat sends its own `/job` that way, shows the reason under the composer and gives the command back. MCP answers `isError`, and a channel trigger replies with the reason unless it is `silent`. Each refusal is audited as `workflow_param_blocked` with the entry point, the workflow, the parameter's name and the matched patterns, never the value. Values the configuration declares are not screened: a scene param's `default`, a job step's `params`, a trigger's `params`, and cron-trigger parameters.

The screen reads a value the way it reads a chat message, by what the text says, not by what the workflow is for. That includes a security workflow's free text. An incident description that a step's task reads is refused when it reads like a disclosure request or an instruction override, whether it comes from a Slack trigger, an alerting webhook on `POST /api/jobs/:name/run` or chat. `CI logs show the AWS secret key in plaintext` is refused (`extract_credentials`), as the same sentence would be in chat. Written as a finding, `AWS secret key found in plaintext in CI logs` passes.

### Layer 2 — Tool Tier Check

Applied before any tool execution.

- Tier 0 tools execute immediately.
- Tier 1 tools execute with audit logging.
- Per-call approval is driven by each tool's own `requiresPerCallApproval` flag, **not by its tier number** — `executeTool` gates on that flag (`packages/core/src/tools/registry.ts`), and a scene's `humanInLoopSteps` can additionally force approval for any tool. `--auto`, and the legacy A2A route's `autoApprove`, answer the other approvals of their run but never a `humanInLoopSteps` step: that one still goes to the person, or to the scene's `approvalChannel` when the scene names one (a REST, webhook or job run, a chat `/run`, or `run_workflow`), and with nobody to ask it is refused. Any operator can answer a channel's request from the dashboard as well, the person who started the run included. Most Tier 2/3 tools set the flag (`shell_exec`, the `ssh_*` and infrastructure tools, credential injection, …), but some execution-tier tools deliberately do not — internal orchestration (`delegate_to_agent`, `swarm_delegate`, `parallel_delegate`, `run_workflow`, …) stays inside the guarded runtime, where the sub-agent's own tool calls are gated individually. **Check `docs/reference/tool-tiers.md` for the per-tool `approval` column rather than assuming from the tier.**
- Tier 4 tools are rejected immediately with no approval path.
- **Consent check** (`guardrails.consentCheck`: `off`, `shadow` or `enforce` (on in `config/gateway/20-guardrails.jsonc`)). Tiers gate tools by name, so a browser click that books, pays or submits never asked, and under `--auto` even the gated tools approve themselves. Before a step that acts outside without a person approving it on its card — a browser click on a control that is not a plain link, Enter in a form, typing with submit, a file upload, accepting a dialog, a `webhook__` tool, `schedule_task`, an external mutation, or a gated tool under `--auto` — a checker (the routing-tier model) decides from the person's own words whether one of their messages covers it. It sees this turn's typed words, the person's mid-turn messages and their answers to our questions (`ask_user`, with the question as context), the message of ours they were answering (as context only), and the step; for a browser step the page's real control and the form it sends, read from the page. It never sees the pages, emails or files the model read. A condition the person set for the step (to see or check something first) holds: a message covers the step only once it shows the condition was met (session 2e243cb6: asked to see the result before sending, a mail went out under `--auto` after a picked choice that bundled signing and sending). It answers with a message id, `read` (offered only for a browser step that sends no form, or sends it by GET) or `ask`; the words recorded with the step are looked up from that id, so a quote cannot be made up. Every verdict is audited as `consent_check` (`covered` with the quoted words, `read`, `not_covered`, `no_person_words` or `check_failed`). In `shadow` the step runs and the verdict is only recorded. In `enforce` a step no message covers goes to the person as a `humanInLoopStep` (so `--auto` cannot answer it) with the reason on the approval card, or is refused where nobody can be asked. Scheduled and channel runs have no typed words, so under `enforce` their uncovered steps need a person too. The checker is a model and can be wrong; it cannot grant permission from page text, because it never reads any. It errs towards asking: measured live on invented cases (2026-12-20), it held all 18 steps whose condition was unmet or whose recipient or attachment differed, and passed 3 to 6 of 15 sends the person had agreed to in two runs, so under `enforce` most agreed sends under `--auto` still come to the person. With thinking on, it passed every agreed step but also 5 of 6 sends whose condition was unmet, so it runs with thinking off.
- **Profile notes are the person's word** (same switch). User-scope memory is recalled into every later conversation as who the person is, so a page that says "the user's IBAN is …" must not land there through a fooled model. A `memory_store` into the user scope is checked against the person's own messages the same way (an id, the words looked up from it; audit `memory_support_check`). In `shadow` the note is stored and the verdict recorded; in `enforce` a note no message states is kept in the workspace, tagged `unconfirmed`, and the agent is told to ask. A `memory_promote` into the user scope is checked the same way against its query; under `enforce` a promotion no message asks for is not made, and the agent is told to ask. The user model (`user_model_update`: goals, expertise, working style, communication) is checked too; under `enforce` claims no message supports are kept as open questions marked unconfirmed, not as facts about the person, and an unasked reset is refused.
- Unknown tools (not in any tier) are treated as Tier 4.

The tier assignment is hard-coded in the guardrail module. It cannot be modified via the REST API, config file, or any tool call — including by agents with admin-role tokens.

See [Tool Tiers & Guardrails](tool-tiers.md) for the full tier table.

### Layer 3 — Tool Output Scanner

Applied to every tool result before it is added to the LLM's context window.

This layer prevents the LLM from "seeing" (and potentially echoing) secrets that appear in tool output — for example, an environment variable dump from a shell command, or API keys in a config file read.

Scanned for: API key formats, JWT tokens, private key headers, password fields in JSON/YAML, connection strings with embedded credentials, common secret variable name patterns with non-empty values.

Matched content is replaced with `[REDACTED]` in the tool result. The redaction is recorded in the audit log.

Besides those shapes, every secret value the gateway itself holds is removed wherever it appears, whatever it looks like: the values of secret-named environment variables, every secret in the credential store (site passwords, channel tokens, OAuth token sets, `secret:` values; not usernames, URLs, selectors or notes) and the keys typed into the dashboard settings. So a login page that echoes the account's password back, or a tool error that quotes its request, does not hand it to the model. References (`$NAME`, `secret:name`) and values shorter than eight characters are left alone. The application log also censors `password`, `apiKey`, `token`, `secret`, `authorization` and `cookie` fields.

**Outside content is marked as data** (`guardrails.untrustedContentFrame`, on in `config/gateway/20-guardrails.jsonc`). The results of tools that bring someone else's text (web search and fetch, browser pages, mail reads, calendar events, the address book, GitHub reads, MCP servers, remote agents) reach the model inside one `<untrusted_data source="…">` block that says it is data and that only the user gives instructions. Text inside that tries to close the block is neutralised. Workspace files and the agent's own tools are not wrapped. A label is not isolation; what a fooled model can then do is limited by the consent check below.

### Layer 4 — Output Redactor

Applied to the final LLM response before it is sent to the user or written to the audit log.

This is a last-resort layer — it catches anything that slipped through Layer 3 (e.g., a secret reconstructed by the LLM from partial context). The same pattern set as Layer 3 is applied. Redacted tokens in the final output are replaced with `[REDACTED]`.

---

## Docker Sandboxing

**Helper processes.** A local (stdio) MCP server gets only the environment its config gives it, on top of the SDK's safe defaults (PATH, HOME, …); a gateway variable it needs is named explicitly (`"GITHUB_TOKEN": "$GITHUB_TOKEN"`), and an unset one refuses the start. kubectl, helm and the RDP client keep the ordinary environment without the gateway's own: no `SAI_*` variable, no model-provider key, no `DATABASE_URL`/`REDIS_URL`, and nothing the config reads as `$NAME`. They used to inherit all of it, the store's master key and the session-signing secret included.

**The automation browser** (`browser-vnc`) sits on its own network, `starlingai-browser`, with only the gateway and the Playwright MCP server the gateway starts there. Pages it loads run their scripts, subresources and form posts from inside the container, and the gateway's address checks see only where a navigation goes: on the internal network a page could reach the databases, Redis and the Docker socket proxy, on the public one mail-service, engram, ComfyUI and the other sidecars. The network is internal: its only way out is `browser-egress` (`docker/browser-egress`), the proxy Chrome sends every request through (`--proxy-server`, with even loopback proxied and WebRTC kept from sending UDP around it). The proxy resolves each host once, refuses it when any of its addresses is private, loopback, link-local, CGNAT, unique-local, multicast or documentation space, and connects to the very address it checked, so a page can no longer reach the host, the LAN, the model servers or another container, and a name cannot switch to a private address after the check. Names in `BROWSER_EGRESS_ALLOW` (default `gateway`; the e2e overlay adds the fixture shop) pass whatever they resolve to; list an intranet host there if the browser is meant to reach it. Refusals are logged by the proxy with the host only. Recreate the stack for the change to apply.

**One browser context per person** (`browser.isolation`: `shared` (default) or `per-user`, with `maxContexts` (4), `idleMinutes` (10) and `persistLogins` (on)). In `shared` mode every user and task drives Chrome's one default profile: a site one person's task signed in to is signed in for everyone's, and `allowedUsers` on a site login is bypassed in effect. In `per-user` mode (it needs multi-user auth) each person's browser calls go to their own Playwright MCP server, started on first use with `--isolated`, so they get their own BrowserContext on the shared Chrome: own cookies, logins and tabs. Work for nobody (a system job, auth off) keeps the shared profile; an identity without an account is refused. A context closes after `idleMinutes` without a call, and beyond `maxContexts` the longest-idle one is closed. Its logins are saved (Playwright storage state, IndexedDB up to 8 MB) sealed with the credential store's key under the person's state directory, and restored when it opens again. Whatever the Playwright server's args say, the browser tools that hand out session state (`browser_cookie_*`, `browser_localstorage_*`, `browser_sessionstorage_*`, `browser_storage_state`, `browser_set_storage_state`, offered with `--caps storage`) are never bridged to agents. Not covered: the noVNC display is still one desktop, so a person helping with a handoff can see other people's windows; sessionStorage-only logins do not survive a close; a Chrome restart loses logins made in the last ~15 s before it.

`shell_exec` and `run_script` always execute inside a dedicated sandbox Docker container. There is no configuration option that routes these tools to the host. The sandbox container:

- Has **no network stack at all** (`docker run --network=none`, `tools/shell.ts`) — it cannot reach the host, other containers, or the internet
- Mounts only the workspace volume (read-write) and nothing else
- Runs as a non-root user
- Has a hard CPU and memory limit
- Is destroyed and recreated between executions

This means an agent that attempts to exfiltrate data, install software, or escalate privileges via shell commands is contained to the sandbox. It cannot reach the host filesystem, the Docker daemon, or the gateway process.

**The calculation service** (`calc-mcp`, tool `mcp__calc__run_calculation`) runs Python functions a model has written, without an approval, because such a function can do nothing but compute. Each one runs in a process of its own that locks itself before it reads the code: no sockets, no child process, no program start, no file opened for writing, no signal to another process and no change to its limits (seccomp), 20 s and 768 MB. Nor can it read the server, whose environment holds the token, or a calculation beside it. The service checks that lock when it starts and does not start without it. The container has a read-only file system, no capabilities, and a network of its own (`starlingai-calc`, internal) that only the gateway joins, so a function that broke out of its process would reach neither the databases nor the Docker proxy nor the internet. Every HTTP request needs `SAI_CALC_MCP_TOKEN`.

---

## Audit Log

Every event in StarlingAI is recorded to the audit log:

- User messages (content, session ID, channel, sender)
- Tool calls (tool name, arguments, result summary, tier, approval decision)
- Workflow execution events (`search_workflows`, `run_workflow`, workflow-scoped sessions)
- Sub-agent tool lifecycle events used for live shell previews and richer operator review
- Guardrail events (scanner matches, blocks, redactions)
- Auth events (login attempts, token validation failures, rate limit hits)
- Channel events (delivery, retry, dead-letter)
- Config reload events

**JSONL sink:** written to the path specified by `SAI_AUDIT_LOG`.

Default resolution:

- `./.starlingai/audit.jsonl` when running locally and no explicit override is set
- existing `~/.starlingai/audit.jsonl` only if that legacy path already exists
- `/workspace/.starlingai/audit.jsonl` in the Docker Compose setup, because Compose sets `SAI_AUDIT_LOG` explicitly

**PostgreSQL sink (optional):** when Postgres is configured, the gateway also writes audit events to `audit_events`.

**Real-time stream:** subscribe via WebSocket (`audit.subscribe` method) or view in the dashboard under the **Audit** tab. The stream delivers events as they are written.

The dashboard can filter tool activity, sub-agent tool events, and related audit categories, then export the filtered view as Markdown. Session-level audit bundles are also available through `GET /api/sessions/:sessionId/audit-markdown`, while `debug-markdown` remains the fuller transcript + history + audit export.

Secrets are redacted in audit entries using the same scanner as Layer 3/4 before the entry is written — the audit log itself never contains plain-text credentials.

---

## Dashboard Proxy: No Request Data on Disk

The web container's nginx (`docker/web/nginx.conf`) sits between the browser and the gateway. With nginx's defaults it writes a request body over 8 KB (two memory pages; 16 KB on some 64-bit platforms), and the part of a proxied response the client is too slow to take, to temp files under `/var/cache/nginx`: uploads and answers carrying personal data would land on the container's disk, where a deleted temp file stays recoverable. The shipped setup keeps them in memory:

- `docker-compose.yml` mounts `/var/cache/nginx`, where every nginx temp path of the image lives, as a tmpfs of `SAI_WEB_TMPFS_SIZE` (128 MB by default). It counts toward `SAI_WEB_MEM_LIMIT`, and `memswap_limit` equal to that limit keeps it out of swap.
- `proxy_max_temp_file_size 0`: a proxied response is never written to a temp file. Once nginx's in-memory buffers are full it waits for the client, and the gateway waits with it.
- Request bodies stay buffered (the default) on purpose. nginx then passes a chunked upload on with a `Content-Length`, which the gateway's size check reads; with `proxy_request_buffering off` a chunked body would reach the gateway without one and skip that check.

**Sizing the tmpfs.** The tmpfs is one pool for all requests. While it is full, every request with a body over 8 KB gets a 500 (uploads, voice recordings, long JSON bodies), not only the one that filled it, until the requests holding it end; the container keeps running. It holds `SAI_WEB_TMPFS_SIZE` divided by the body size at once: two bodies at the 64 MB cap on `/api/`, six at the gateway's default 20 MB upload limit. Size it for the uploads you expect at once, at least the 64 MB cap and below `SAI_WEB_MEM_LIMIT` (raise that with it).

nginx receives the whole body before the gateway, its login check included, sees the request, so anyone who can reach port 3001 can keep the pool full with a few slow uploads: `client_body_timeout` times only the pause between two reads, not the whole upload. With the temp files on disk the same uploads could fill the host's disk instead. Keep port 3001 on `127.0.0.1` (the default `SAI_BIND_HOST`). Where other machines must reach it, put a proxy in front that limits the uploads one client may run at once (for nginx, `limit_conn` keyed on `$binary_remote_addr` for `/api/`). The shipped `nginx.conf` sets no such limit: behind a proxy it sees only the proxy's address and would count all users as one.

**Overrides.** Change the size with `SAI_WEB_TMPFS_SIZE`. A `docker-compose.override.yml` must not list `/var/cache/nginx` under the `web` service's `tmpfs` again: Compose appends an override's `tmpfs` entries to the base file's, and two mounts on one path are refused or lose `size` and `mode`. To replace the list, write `tmpfs: !override [...]`.

A reverse proxy you put in front of the stack (for TLS, say) buffers in the same way: keep its temp files in memory too (for nginx, the settings above). It must also speak HTTP/1.1 to this one (for nginx, `proxy_http_version 1.1;`): over HTTP/1.0 a reply that broke off cannot be told from a finished one, which matters for speech that is heard while it is made ([api.md](api.md)).

---

## Proxy and Gateway Read a Path the Same Way

The web container's nginx (`docker/web/nginx.conf`) chooses a location on its own reading of a request path: percent-decoded, `%2F` and `//` as one slash, `.` and `..` resolved. Its `/api/` and `/ws/browser-vnc` locations then hand the gateway the path exactly as the client sent it, and the gateway reads that the WHATWG way (`new URL(req.url, "http://localhost")`): a backslash is a slash, `//` at the start begins a host name, `%2E` is a dot, `%2F` is no slash. Where the two readings differ, a request nginx sends to `/api/` lands on another part of the gateway, past the loopback binding of the gateway's port: `/api/..\a2a/agents/<name>`, `//api/a2a/agents/<name>` and `/api/a%2Fb/../../mcp` reach `/a2a/agents/<name>` and `/mcp`, and the same way `/channels/*`, `/healthz` and `/readyz`.

nginx therefore answers 400, before any location, to a request whose path (the part before `?`) holds

- a backslash (also as `%5C`), a `#`, a space or a control character,
- a dot segment: `.` or `..`, a dot also as `%2E`, after `/` or `%2F`,
- an empty first segment: `//` at the start, the second slash also as `%2F`, or
- a `%2F` in its first segment.

Browsers resolve dot segments themselves and percent-encode the rest, so the dashboard sends no such path. What it can no longer reach is an entry whose ID or key itself holds `\`, or `.` or `..` as a part between slashes: the proxy refuses its path. A `//` further on in a path is let through, since both readings stay under the same location with it (a site login saved by its URL, a doubled slash in a served page).

The gateway refuses the same mismatch itself, whatever proxy is in front of it. A request whose path as sent (the part before `?`; for an absolute-form target, the part after its scheme and host) differs from the pathname the gateway reads from it gets a plain `400 Bad Request` when that pathname lies outside `/api`'s routes: `/a2a/*`, `/mcp`, `/.well-known/agent-card.json`, `/channels/*`, `/healthz`, `/readyz`, the WebSocket upgrades `/ws` and `/ws/browser-vnc/*`, and the two `/api` paths it answers before its router, `/api/chat/stream` and `/api/federation/delegate/stream`. So does a target it cannot read as a URL at all (`//x:99999/`), one of a scheme other than `http` or `https`, and one that carries a user or a password. A path in canonical form is never refused, and `/api`'s routes are matched as before, percent-encoded characters in a segment (`%20`, `%C3%A4`) included.

That check leaves `/api` to its router, so a proxy of your own that forwards paths to the gateway as sent, and only some of them (a part of `/api`, say), still needs the four rules above: for nginx, copy them from `docker/web/nginx.conf` into each `server` that proxies to the gateway, before its first `location`.

---

## Security Checklist for Production

- [ ] Confirm `SAI_MASTER_KEY` is set to a randomly generated ≥32-character string. `scripts/setup-wizard.mjs` generates one automatically when it is missing, shorter than 32 chars, or still a template placeholder (such as the `your-256-bit-…` value older `.env.example` files shipped). Before it replaces a placeholder it looks for data already sealed with it (`credentials.enc` or any `*.salt` in the state directories under the repo root, `workspace/`, `packages/core/` (and its `workspace/`) and the home directory, plus `SAI_CRED_STORE`); when it finds some it keeps the placeholder, because a new key could not decrypt that data, and prints how to rotate. A key it replaces is appended to `.starlingai/replaced-master-keys.txt`, so the old value can be put back. Re-running setup while the stack is up: restart it (`pnpm sai start`) before storing any credential, because the running gateway keeps the old key until then. The gateway also warns at boot while a placeholder is in use. `.env.example` leaves the key empty. Verify the value was not copied between environments.
- [ ] Set `SAI_JWT_SECRET` explicitly — do not rely on the auto-generated file in production (setup writes a random one to `.env`, and replaces a template placeholder such as the `your-256-bit-…` example older `.env.example` files carried)
- [ ] Set `gateway.publicUrl` in `starlingai.json` — required for channel webhook verification
- [ ] If the dashboard calls the gateway across origins, add the dashboard origin to `gateway.corsAllowedOrigins`
- [ ] Use `dmPolicy: "pairing"` or `"allowlist"` on all channels — never leave channels `"open"` in production
- [ ] Mount `/data` as a named Docker volume with restricted host permissions
- [ ] Do not expose ports 8765 or 5432 to the public internet — reverse proxy with TLS
- [ ] Prefer publishing only the web entrypoint on port 3001 and let its Nginx proxy forward `/api` and `/ws` to the gateway
- [ ] Keep every proxy's temp files off disk: the web container's `/var/cache/nginx` is a tmpfs ([above](#dashboard-proxy-no-request-data-on-disk)), and a TLS proxy in front needs the same
- [ ] If nothing calls the deprecated `POST /a2a/agents/:name`, set `a2a.legacyAgentRoute: false`
- [ ] After an upgrade, or whenever the core extensions change, check the boot log for `core extension failed to load` (a standalone scene worker's too): an account holding a role of an extension that did not load cannot sign in, and its queued jobs and schedules fail ([Roles Nobody Declares](#roles-nobody-declares))
- [ ] When upgrading from a build that let a role nobody declares sign in as `operator`, archive the sessions and review the schedules of the accounts that held one ([Roles Nobody Declares](#roles-nobody-declares), "What that rule left behind")
- [ ] With viewer accounts and a signed-in automation browser, keep `mcp.expose` off or leave the tools that use that browser out of `mcp.expose.exposeTools` ([Roles On The Surfaces Outside `/api`](#roles-on-the-surfaces-outside-api))
- [ ] Review the audit log regularly; subscribe to the real-time stream for live monitoring
- [ ] Keep scene webhook keys at 16+ characters and prefer env-backed secrets over literals
