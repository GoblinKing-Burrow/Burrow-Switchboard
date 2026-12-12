# Operations and troubleshooting

## Delivery states and uncertain outcomes

An inbound record tracks a Core turn. It can be `submitting`, `processing`, `succeeded`, `failed`, `interrupted` or `delivered`. `succeeded` means Core finished successfully; it is not synonymous with provider delivery. Image-only results are delivered as uploads. For a result with neither text nor attachments, Telegram preserves the legacy inbound `succeeded` outcome; Discord marks it `delivered` without posting a message.

For text or image output, Switchboard writes an outbound `sending` record **before** calling the provider. Successful sends mark inbound and outbound records `delivered`. A send error produces outbound `unknown`, because a failed response does not establish that the provider received nothing. A `sending` record encountered during later reconciliation becomes `unknown` too.

**Unknown outcomes are not automatically resent.** This intentionally favors avoiding duplicate messages. Telegram answers are split into 4,000-Unicode-code-point chunks; Discord answers into at most 2,000-UTF-16-unit chunks. Some chunks might have arrived before a later chunk failed. Inspect the provider channel before taking any manual follow-up action. The current UI/API has no retry, replay or delivery-reset operation. A new user message is a new agent turn, not a retry of the old reply, and could repeat side effects.

Telegram answers are sent without a parse mode. Discord allows explicit user/bot and `@everyone`/`@here` mentions, while suppressing role mentions and automatic reply pings; Discord Markdown can still render, so this is not a formatting-disabled mode. The first chunk replies to the originating message where possible; later chunks go to the same route without that reply reference. Discord does not blindly retry ambiguous REST message sends.

## Multiple connections

Select the intended bot in **Settings → Switchboard → Configuration** for configuration or **Archive → Mods → Switchboard** for historical work/outcomes. Requests are in **Pending admissions**, and approved access is in **Chat mappings**. Each worker has an independent Telegram cursor or Discord gateway session, credential, admissions and bounded delivery history. A failing or paused bot does not stop the other pollers. Token replacement is restricted to the same bot; add another connection for a different bot. Duplicate bots are rejected even when another connection is disabled or its credential was cleared, until that connection is removed.

## Telegram polling and Discord gateway behavior

The Telegram poller obtains bot identity, reconciles existing turns, then requests new messages. Defaults are a 15-second Telegram long-poll timeout, 2-second disabled/missing-token wait and 3-second error retry wait. These are not hard end-to-end latency guarantees. New answers may wait for the current poll to finish before reconciliation.

The Discord worker validates bot identity, connects to the outbound Gateway WebSocket, heartbeats/resumes on reconnect when possible and reconciles Core turns on a separate timer. Its outbound REST sends remain write-ahead tracked; a restart or uncertain result does not automatically resend. Check Message Content intent and channel/thread access if text never arrives. Neither transport requires an inbound webhook.

A Gateway rejection for disallowed intents (`4014` / `discord_gateway_intents_disallowed`) does not mean the saved token is invalid. Enable **Message Content Intent** for that application in the Discord Developer Portal and leave **Receive messages** enabled. Switchboard automatically retries a fresh Gateway identification with the same saved token after 30 seconds, backing off through 1, 2 and 4 minutes to a 5-minute maximum while rejection continues. Discord's session-start limits can require a longer wait. The error remains visible during reconnect and clears after the Gateway authenticates successfully, not merely after a successful REST token check. To retry immediately, turn Receive messages off and save, then on and save; do not clear/re-enter a valid token. Invalid-token and other fatal Gateway configuration errors still stop rather than looping.

Disabling polling/the gateway pauses both ingestion and reconciliation. Clearing the token additionally removes the secret. Existing Core turns are not canceled by those settings actions. Shutdown aborts network work and waits for the service loop/serialized queue to finish.

State survives through host settings/secrets, but collections are bounded. The per-connection 200-record combined delivery limit can remove old Telegram records, including accepted work still pending under enough traffic; frozen uncertain submissions are protected from eviction. If every record is protected, Telegram reports `telegram_backlog_full` and stops ingesting until space is available. Discord protects unresolved and unknown deliveries from eviction and reports `discord_backlog_full` when no completed non-unknown record can be removed; a 32,000,000-byte delivery-state ceiling also applies. Do not treat this initial implementation as an unbounded durable outbox or unlimited audit trail.

## Shutdown and interrupted transport

Shutdown rejects new and queued management operations with `service_shutdown`, signals existing workers before draining their queues, and cancels pending bot identity checks. Transport waits observe cancellation/deadlines even when an adapter ignores its signal, so a stuck send does not keep the local shutdown waiter blocked. Repeated close requests share the same shutdown operation.

This releases the local wait; it does not retract a message already accepted by Telegram or Discord. An uncertain write-ahead `sending` record remains available for reconciliation and becomes `unknown` rather than being blindly resent. Inspect the destination before repeating work.

## Group, channel and thread quick checks

For Telegram, check delivery/privacy, then the bot's assigned goblin and root-group approval under **Pending admissions** and approved access in **Chat mappings**. No known bot target means ordinary group speech broadcasts to participating bots; mentions/replies select known bots. Topics inherit group access, not history. Discord inherited access requires one server grant and a default agent, with Discord channel/thread permissions still applying. Explicit room overrides can independently block or grant access. See [routing](routing.md).

For Discord, check each bot's Message Content intent, View Channels, Send Messages, Read Message History, Send Messages in Threads and private-thread membership. Authorize the observed server once per bot; channels/threads inherit access unless explicitly overridden; ask A to speak, then ask B about A's posted reply rather than expecting a bot-trigger loop. See [Discord setup](discord.md).

## Diagnose in order

| Symptom | Check and action |
| --- | --- |
| No pending request | Correct bot identity and healthy polling/gateway; check actual text sent to exact route, Telegram privacy or Discord intent/permissions and private-thread membership; use **Refresh** in Settings; idle visible pages also refresh automatically when no edit/dialog is active |
| Approved, but no reply | Send a **new** message; check mapping enabled and selected agent; Telegram groups broadcast when no known bot is targeted; Discord guild channels/threads require a human mention/reply, an explicit bot-authored body @mention, or a resolved `@everyone`/`@here` broadcast. Check inherited assignment and parent access as well as explicit overrides |
| Core unavailable warning | Host lacks external-turn submit/read; use a compatible Core before retrying a harmless fresh message |
| `telegram_token_missing` | Configure a token or disable polling |
| `telegram_auth_failed` | Verify bot token validity privately; 401/403 are mapped to this code |
| `telegram_rate_limited` | Telegram returned 429; reduce traffic and allow recovery; current code retries at its fixed delay, not a parsed Retry-After value |
| `telegram_request_failed` / `telegram_response_invalid` | Check outbound connectivity and Telegram availability; never include token-bearing request URLs in diagnostics |
| `telegram_image_unsupported` | Send a PNG, JPEG, GIF or WebP photo/document with a recognized signature; a declared image MIME must match the image bytes. A missing MIME or `application/octet-stream` falls back to signature detection. No text-only turn was submitted |
| `telegram_image_too_large` | Telegram image exceeded the hosted Bot API 20 MiB download limit; send a smaller image. No text-only turn was submitted |
| `telegram_image_download_failed` | Check Telegram connectivity/file availability; send a fresh image after fixing it. Failure details and token-bearing URLs are deliberately redacted |
| `telegram_backlog_full` | All 200 records are protected uncertain submissions; inspect Core and resolve the backlog before ingesting more work |
| `discord_gateway_intents_disallowed` | Enable Message Content Intent in the Discord Developer Portal; Switchboard retries with the saved token and clears the error after successful Gateway authentication. Token deletion/re-entry is unnecessary |
| `discord_gateway_sharding_required` | Discord closed the Gateway with 4011. This connection does not support sharding; it remains stopped without automatic retries. Replacing a valid token does not address this requirement |
| `discord_gateway_auth_failed` | Check the selected application's token and Gateway configuration; this fatal failure does not automatically retry. After correcting it, restart Receive messages using the existing saved token, or replace the token only if it is invalid |
| `discord_token_missing` / `discord_auth_failed` / `discord_token_validation_failed` | Check the selected bot's write-only credential privately |
| `discord_rate_limited` / `discord_gateway_unavailable` / `discord_request_failed` | Check outbound network/Discord availability and allow retry/reconnect; do not expose credentials |
| `discord_backlog_full` | Review unresolved/unknown deliveries and Core progress; no automatic reset/replay operation is provided. Do not clear state or resubmit work blindly |
| Discord command says upgrade or fails | Verify the command-specific Core APIs, not just the submit/read indicator; see [Discord commands](discord.md#native-slash-commands) |
| Inbound `processing` persists | Inspect the corresponding agent/Core turn; a read failure is retried by later reconciliation without a new per-delivery diagnostic |
| Inbound `failed` / `interrupted` | Inspect the redacted delivery `error` in the mod-local bootstrap/configuration response: an image error above indicates no Core submission; otherwise investigate the Core turn or mapping change |
| Inbound `succeeded`, no message | Check for empty answer or an outbound `unknown`; success is not proof of delivery |
| Outbound `unknown` | Inspect chat for complete/partial delivery; do not blindly resubmit work |
| Denied chat returns | Expected: denial removes one request, not a permanent block |
| Disabled chat never becomes pending | Expected: its saved mapping still exists; use the selected bot's chat **Resume** action (or its collapsed exceptions) to re-enable |

## A useful support report

Include installed mod/Core versions, redacted transport health/error, relevant chat type and topic presence, approximate timestamps, delivery direction/status and Core turn ID if appropriate. Explain whether a fresh message was sent after approval. Remove token values, token-bearing URLs, personal chat content and unnecessary requester identifiers. There is no need to expose a private source repository in a public report.


## Telegram images

Use a compatible Core with external-turn attachments and choose a model that accepts image input. Telegram sends its ordinary photo variants or an image document; Switchboard selects a practical variant, checks downloaded byte signatures and applies a 20 MiB maximum. Image-only input is supported. The initial admission image is not replayed: send another after approval. Failed download, unsupported type or oversize produces a failed inbound delivery and **does not** submit the caption without its image; inspect the redacted `error` in the mod-local bootstrap/configuration response (Archive shows retained historical outcomes and sanitized error codes). No provider URL, token or bytes are included in public diagnostics.

Pending uncertain Core submissions temporarily retain their exact image bytes and caption in private mod settings for replay; after Core accepts, the frozen copy is cleared. Core retains accepted image artifacts under its own policies. Room context stores only caption/marker text, not images. Disabling a connection aborts an in-flight download; deleting/changing its mapping interrupts pending work but cannot recall an already accepted Core turn. Discord image input and outbound Core image replies on both transports are supported as described below.

### Image/Core compatibility and interrupted inputs

A first-attempt rejection known to occur before Core admission is terminal for that update: The delivery record contains a sanitized error (available in the mod-local bootstrap/configuration response), and polling continues to later text instead of wedging the bot. `core_turn_input_invalid` means Core rejected the input with its generic input-invalid code, with or without images; it does not establish missing image support. Legacy records may still contain `core_image_attachments_unavailable`; those records keep their existing terminal disposition. Other codes are `core_image_attachment_too_large`, `core_agent_not_found`, and `core_agent_disabled`.

A lost acceptance response is different: exact frozen input stays pending under the original key, including during temporary Core-capability outages. Disabling/removing or reassigning its mapping interrupts frozen work and clears its stored bytes, even if an older record mislabeled it terminal. This cannot recall a Core turn already accepted. No automatic new-key retry is used for uncertain acceptance.

## Discord images

On an approved DM, send up to four PNG/JPEG/GIF/WebP attachments with or without text; in a guild/channel/thread, include a human mention/reply, an explicit body @mention from a peer bot, or a resolved `@everyone`/`@here` broadcast. The total download limit is 20 MiB. Only exact `cdn.discordapp.com` and `media.discordapp.net` HTTPS attachment URLs are accepted; downloads have no bot authorization and reject redirects. Declared/HTTP image MIME must match recognized bytes. A signed CDN URL is not retained as replay input. Approval does not replay an initial admission image: send a fresh message afterward.

`discord_image_download_failed`, `discord_image_unsupported`, `discord_image_too_large`, and `discord_image_too_many` indicate the whole input failed before Core submission, not a caption-only fallback. Fix the input/connectivity and send a fresh message. Uncertain Core submissions keep exact private bytes until accepted or interrupted; mapping removal/reassignment, `/new`, or cancellation clears frozen bytes. Discord also bounds serialized delivery state to 32,000,000 bytes and protects unresolved/unknown work rather than evicting it to fit another image.

## Outbound image replies

Deploy Core's exact-run output attachment descriptors and `context.agents.turns.readAttachment` before expecting image replies. The submit/read health indicator does not test this capability. Use an image-generation-capable Core/model when requesting generation: Switchboard does not generate images itself. Ordinary text-only receipts remain compatible.

Both transports support image-only, text-plus-image and multiple-image results. Limits are ten images, 10 MiB per image and 20 MiB aggregate; supported formats are PNG/JPEG/GIF/WebP. Telegram posts PNG/JPEG as photos, GIF as native animations and WebP as binary documents; Discord needs **Attach Files** as well as ordinary send permissions. Telegram photo processing and provider-specific limits may still reject an upload.

| Error | Meaning and action |
| --- | --- |
| `output_attachment_unavailable` | Missing Core read capability, unavailable/expired retained bytes, disabled agent/runtime, or read deadline. Verify Core compatibility and retention; no text-only success is manufactured |
| `output_attachment_unsupported` | A result contains a non-image artifact or MIME/signature mismatch. Ask for supported images instead; the entire result fails preflight |
| `output_attachment_too_large` / `output_attachment_too_many` | Reduce output size/count to the limits above |
| `output_attachment_invalid` | Malformed/mismatched descriptor, filename or base64 response; investigate Core compatibility |

Complete preflight runs before any transport send. These failures are terminal `failed` outcomes with sanitized codes; there is no automatic retry control. Once any send starts, a later error or crash is `unknown`, even if earlier text/images arrived. Check the destination before any manual follow-up; a fresh request may regenerate images or repeat tool side effects. Receipt descriptors can outlive retained bytes, and a job completing after a terminal Core receipt does not retroactively change that receipt. No preview URL fallback is used.

### Command output and current-message boundaries

Discord keeps command replies private. Output through 2,000 UTF-16 units appears
inline; longer output is attached in full as `switchboard-command.txt` on the
same deferred reply. The attachment avoids silent clipping without sending a
public channel message. Provider upload failures and command reply recovery
remain subject to the existing transport error and dedup behavior.

Discord admits up to 8,000 UTF-16 units of current text after the existing human
guild mention cleanup (including its surrounding whitespace trim). Direct and
peer message whitespace counts toward this unchanged budget. Longer text produces a failed inbound
record (`discord_message_too_large`) and a best-effort notice; no shortened turn
or caption-only fallback is submitted, and images are not downloaded. The
original remains at the provider. This is a local admission budget, not a claim
about live Discord message capacity or model capacity. Existing uncertain
submissions retain their frozen replay input.

Telegram current text and supported image captions, Discord direct and peer text,
and both transports' nonblank answer text preserve leading and trailing whitespace.
Telegram routing entities and Discord peer mentions remain intact. Human guild
Discord messages retain the existing removal of this bot's mentions and surrounding
whitespace cleanup. Whitespace-only text without images still does not create a
turn or send a blank answer; image-only handling and frozen replay inputs retain
their existing behavior.
