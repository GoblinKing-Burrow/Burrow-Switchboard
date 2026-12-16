# Mod-local API

These are **mod-local paths**, registered on `context.api`, not claims about a universal host URL prefix. The Settings and Archive UIs use the host-provided mod API client. Preserve the host's authentication and routing when integrating another client.

## Connection routes

All mutations return the full aggregate public state. Use connection IDs from `connections`, not names. Token creation/update validates the bot identity via Telegram `getMe` or Discord `GET /users/@me` before changing persisted configuration. New connection creation accepts `transport: "telegram" | "discord"` (omission defaults to `telegram` for legacy clients). The selected transport cannot be changed on update.

| Method and path | Body | Effect |
| --- | --- | --- |
| `POST /connections` | `{ "name": "Alerts", "transport": "discord", "token": "<token>", "enabled": true, "agentId": "hatchet" }` | Create a named connection with independent state |
| `PUT /connections/:connectionId` | `{ "name": "Alerts", "enabled": false, "agentId": "hatchet", "token": "<optional-same-bot-token>" }` | Rename/configure this connection; name/token optional, enabled required; no transport switch |
| `PUT /connections/:connectionId/servers/:guildId` | `{ "enabled": true }` | Authorize/resume an observed Discord server; false pauses inherited access |
| `DELETE /connections/:connectionId/servers/:guildId` | None | Revoke server inheritance; explicit room overrides remain |
| `POST /connections/:connectionId/token/clear` | None | Clear this credential, disable polling/gateway, preserve binding/state |
| `DELETE /connections/:connectionId` | None | Stop this connection. If still listed with `removalPending: true`, cleanup is incomplete (`removalPhase`: `stopping`, `protected`, or `cleanup`). Repeat DELETE to retry; edits return 409. Core conversations are not removed. |
| `POST /connections/:connectionId/pending/:id/approve` | `{ "agentId": "<agent>" }` | Approve this bot's pending route; `{}` uses its assigned goblin (default-responder inheritance on both transports) |
| `POST /connections/:connectionId/pending/:id/deny` | None | Deny this bot's current request |
| `PUT /connections/:connectionId/mappings/:id` | `{ "agentId": "<agent>", "enabled": true }` | Update this bot's mapping; `enabled` required, `agentId` optional/nullable |
| `DELETE /connections/:connectionId/mappings/:id` | None | Delete this bot's mapping; later text may request admission again |

`agentId` is an optional nullable connection default: omitted on creation means unassigned, omitted on update preserves it, and null clears it. Explicit assignments must name enabled agents. Existing explicit room mappings remain unchanged. Approvals with `{}` inherit later assignment changes; explicit `agentId` overrides them. Discord server grants need an assigned enabled agent and a guild observed by the gateway; the caller cannot grant an arbitrary unseen guild. Server IDs remain strings.

Names must be nonblank strings up to 80 characters. Unknown properties are rejected. Errors include 400 `connection_invalid`, `connection_transport_invalid`, `connection_name_invalid`, provider-specific `telegram_`/`discord_` token validation, auth, rate limit and response errors; 404 `connection_not_found`; 409 `<provider>_bot_already_connected`, `<provider>_bot_changed_add_connection`. The latter means add the different bot as another connection rather than carrying old routes onto it.

## Legacy routes (default connection)


| Method and path | Body | Effect |
| --- | --- | --- |
| `GET /bootstrap` | None | Full public state |
| `GET /configuration` | None | Same full public state, not just configuration |
| `PUT /configuration` | `{ "enabled": true, "agentId": "<optional-agent>", "token": "<replacement-token>" }` | Save enabled flag and optionally replace token |
| `POST /configuration/token/clear` | None required | Remove token, disable polling, retain bot binding |
| `POST /pending/:id/approve` | `{ "agentId": "<enabled-agent-id>" }` | Approve pending DM/root group; `{}` inherits the assigned goblin |
| `POST /pending/:id/deny` | None required | Remove current pending entry |
| `PUT /mappings/:id` | `{ "agentId": "<enabled-agent-id>", "enabled": false }` | Update existing mapping |

Use IDs returned in public state; do not derive them from a displayed chat title. The legacy routes target only the default Telegram connection. `DELETE /mappings/:id` also deletes only its mapping. There is no retry-delivery, reset-state or transport-switch endpoint.

Configuration requires a boolean `enabled`; omit `token` to preserve the secret. A supplied token must be a nonempty string, at most 4,096 characters, and is trimmed. Explicit approval/mapping agent IDs must be nonempty strings at most 96 characters. Configuration, approval and mapping bodies reject unknown keys, arrays and non-object values. Mapping updates require boolean `enabled`. Omit `agentId` to preserve assignment and responder inheritance (including when pausing an unavailable responder); `agentId: null` restores the validated current connection default; an explicit ID selects a validated enabled agent. Restoring the default rejects if it is absent or unavailable. These operations do not change the mapping's independent versus parent-server access scope.

## Success and state

Every successful route returns HTTP 200 with `{ "ok": true, ...state }` and `Cache-Control: no-store`. State includes `connections: [{id, name, transportType, ...connectionState}]` (`transportType` is `telegram` or `discord`) and shared `coreAgentTurns`. For backward compatibility top-level fields below describe only `default` (empty/stopped if removed). Per-connection state includes:

- `enabled` and `tokenConfigured` booleans; nullable assigned `agentId`.
- Discord `servers: [{ guildId, name, enabled }]` and `pendingServers: [{ guildId, name }]` from gateway observations.
- Telegram group requests use the root group identity; inherited topics keep distinct runtime sessions and shared-history rooms.
- `bot`: configured indicator and, when known, `id`, `username`, `displayName`.
- `transport`: enabled, health, polling, lastPollAt, error; Discord additionally identifies gateway state. The legacy `polling`/`lastPollAt` field names are also used for gateway activity.
- `coreAgentTurns`: available and, when unavailable, reason. This checks submit/read only, not image-input support or selected-model vision capability.
- `mappings`: saved route fields plus resolved `agentName`. `inheritedAgent` identifies default-responder inheritance. On legacy Discord generated routes, omitted `inheritedAgent` falls back to `inherited`. Discord `inherited` separately means server-grant-dependent access; changing responders preserves this scope. A default-following DM never requires a guild grant, and clearing its default pauses delivery without creating invalid submissions.
- `pending`: chat/topic/requester (Telegram) or DM/channel/thread/requester (Discord) admission records.
- `deliveries`: recent records plus resolved `agentName` and sanitized per-record `error` when applicable. Frozen `submission` bodies, image bytes, captions and token-bearing download URLs are omitted. This configuration response remains available for current operator diagnostics. Archive uses the separate historical endpoint below.

The token and internal Telegram offset or Discord gateway session state are not returned. Treat requester details and delivery metadata as operator data, not public telemetry.

## Errors

Errors return `{ "ok": false, "error": "<code>" }` with no-store headers. Known 4xx errors preserve their status/code; other failures become HTTP 500 `switchboard_request_failed`.

| Status | Codes / conditions |
| --- | --- |
| 400 | `configuration_invalid`, `telegram_token_invalid`, `approval_invalid`, `mapping_invalid`, `agent_invalid`, `server_invalid`, `connection_transport_invalid` |
| 401 | `operator_authentication_required` when host authentication is enabled but request is unauthenticated |
| 404 | `agent_not_found`, `pending_admission_not_found`, `mapping_not_found`, `server_not_found` |
| 409 | `agent_disabled`, `agent_required`, `server_limit_reached`, `mapping_limit_reached` |
| 500 | Sanitized `switchboard_request_failed` |

Validation order can affect which error is returned; for example approval validates the selected agent before looking up the pending ID. Do not depend on an error as a route-existence probe.


## Historical work: `GET /archive`

Read-only, operator-authenticated and `cache-control: no-store`. Returns `{ ok, records, coverage, warning? }`. Records are allowlisted terminal delivery metadata, keyed by connection and original delivery ID, not current configuration or replay inputs. Coverage includes `kind: retained`, `count`, `limit`, `byteLimit`, `startedAt`, `legacyImported` and `truncated`. The optional `archive_capture_failed` warning means known persistence problems may have left gaps. Dates are present only when actually recorded. See [history semantics and migration](archive-native-acceptance.md).

### Image delivery diagnostics

`coreAgentTurns.available` still checks only submit/read, not output attachment retrieval. Image output additionally requires `context.agents.turns.readAttachment(turnId, attachmentId)` against Core's exact-run `result.attachments` descriptors. Public responses omit frozen inbound bytes and never include output bytes or CDN/preview credentials. `output_attachment_*` codes are terminal preflight failures; `unknown` after send admission can represent partial text/image delivery and is not automatically replayed. See [operations](operations.md#outbound-image-replies) for limits and sanitized codes; no image-specific UI or replay endpoint is added.
