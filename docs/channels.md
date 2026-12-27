# Message Channels

<p align="center">
  <img src="../assets/brand/swarmLogo.svg" alt="StarlingAI logo" width="180" />
</p>

StarlingAI is a general-purpose agent swarm reachable from multiple communication channels. Each channel is an entry point into the swarm — the same set of specialist agents, routing, tools, and guardrails serve every channel. This multi-channel resilience follows the swarm principle of robustness: the system remains functional even if individual channels fail.

StarlingAI has one built-in local channel plus a set of configurable external channel runtimes.

See also: [Channel Setup Guide](channel-setup.md) · [Security Model](security.md) · [REST API](api.md)

## Current Support Matrix

| Channel | Config Key | Runtime State |
| --- | --- | --- |
| Web dashboard chat | `channels.webchat` | built-in |
| Telegram | `channels.telegram` | supported |
| Slack | `channels.slack` | supported |
| Discord | `channels.discord` | supported |
| WhatsApp | `channels.whatsapp` | supported |
| Email | `channels.email` | supported |
| Signal | `channels.signal` | supported via `signal-cli` polling |

The dashboard channel management API covers the external runtimes, not the built-in webchat transport.

## Shared Runtime Fields

Slack, Discord, WhatsApp, Email, and Signal all share the same base channel fields:

- `enabled`
- `dmPolicy`
- `allowFrom`
- `historyLimit`
- `perSenderRateLimitCount`
- `perSenderRateLimitWindowMs`

Telegram is a special case: it exposes `allowedUserIds` instead of `allowFrom`.

## `dmPolicy`

| Value | Meaning |
| --- | --- |
| `open` | accept messages from any sender |
| `allowlist` | only accept senders in `allowFrom` |
| `pairing` | accept a sender once they have sent `/pair CODE`, and those in `allowFrom` without it. The code is new at every start of the gateway and stands in its log; the bot does not tell it to anybody |
| `disabled` | reject inbound traffic while preserving config |

Pairing state is stored in the encrypted credential store.

## Per-Sender Rate Limiting

Per-channel inbound throttling is configured with:

```jsonc
"slack": {
  "enabled": true,
  "dmPolicy": "pairing",
  "perSenderRateLimitCount": 12,
  "perSenderRateLimitWindowMs": 60000
}
```

These checks are separate from the broader session and tool rate limits enforced by the runtime.

## Runtime Status API

`GET /api/channels` returns one status object per known external channel type. Fields include:

- `type`
- `enabled`
- `running`
- `supported`
- `reason`
- `error`
- `health`
- `metrics`

`health` includes:

- `healthy`
- `latencyMs`
- `error`
- `checkedAt`

`metrics` includes:

- `delivered`
- `deliveryFailures`
- `ingressDenied`
- `lastDeliveryError`
- `lastIngressDeniedAt`

## Dead-Letter Queue

Failed outbound deliveries are appended to `.starlingai/dead-letters.ndjson` in local development or the Docker-mounted data volume in containerized runs.

Use:

```text
GET /api/channels/dead-letters
```

That endpoint returns both the total `count` and the last 50 parsed `entries`. Under multi-user auth (`auth.enabled`) it needs operator rank, and only an admin gets the `entries`: each holds a preview of the undelivered message. The same goes for the five most recent entries of one channel, which `GET /api/channels/:type` returns as `operator.recentDeadLetters`: the list is empty for anyone but an admin, while the channel's health summary still counts them.

## Delivery Retries

Outbound delivery uses exponential backoff through `packages/core/src/channels/delivery.ts`:

- 3 attempts
- 1 second base delay
- jitter on retries
- dead-letter fallback after the final failure

## Security Verification

- Slack inbound events are signature-checked against the signing secret.
- WhatsApp inbound events are verified against `X-Hub-Signature-256` using `appSecret`.
- Unauthorized or malformed inbound traffic is rejected before any agent turn starts.

## Senders and Accounts (multi-user auth)

With `auth.enabled: true`, a channel sender is a **principal**, never an account: its sessions, memory and files are keyed by its raw sender id, apart from every account's ([security.md](security.md#per-user-data-isolation)). A sender is refused when its id is an account's username (a deleted builtin account's too, and an identity-provider account's, current or former, until an admin releases it), derives to an account's id, or is a user id of an extension auth provider. Such an id would otherwise reach the storage that account used before account ids. A refused message gets no session, no turn and no reply, which tells the sender nothing about the account; it is audited as `channel_sender_refused` and counts as handled (the email channel marks it seen, and the next message of the same poll is read). A sender refused this way is refused in an open conversation too, from its next message. A sender whose conversation predates account ids starts a new one; the old one stays, read-only, for an admin.

An `allowedUsers` grant to a sender (on a mail account, a site credential or a compute node) needs the `principal:<sender id>` form: a bare name matches only an account or a bootstrap token. With auth off every sender is served as before.

## Email Configuration Shape

Email uses flat fields in the current schema, not nested `imap` and `smtp` objects:

```jsonc
"email": {
  "enabled": true,
  "imapHost": "imap.example.com",
  "imapPort": 993,
  "imapUser": "$EMAIL_IMAP_USER",
  "imapPassword": "$EMAIL_IMAP_PASSWORD",
  "smtpHost": "smtp.example.com",
  "smtpPort": 587,
  "smtpUser": "$EMAIL_SMTP_USER",
  "smtpPassword": "$EMAIL_SMTP_PASSWORD",
  "smtpFrom": "StarlingAI <bot@example.com>",
  "pollIntervalMs": 30000,
  "dmPolicy": "allowlist",
  "allowFrom": ["ops@example.com"]
}
```

## Runtime Configuration Management

Dashboard and API writes use these endpoints:

- `GET /api/channels/:type`
- `PUT /api/channels/:type`
- `DELETE /api/channels/:type`

Stored overrides are merged over `starlingai.json`, secrets are redacted on reads, and the runtime reconciler reloads the affected adapter.
