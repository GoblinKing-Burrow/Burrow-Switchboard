# Operations and troubleshooting

## Delivery states and uncertain outcomes

An inbound record tracks a Core turn. It can be `submitting`, `processing`, `succeeded`, `failed`, `interrupted` or `delivered`. `succeeded` means Core finished successfully; it is not synonymous with provider delivery. Image-only results are delivered as uploads. For a result with neither text nor attachments, Telegram preserves the legacy inbound `succeeded` outcome; Discord marks it `delivered` without posting a message.

Before each provider call, Switchboard persists the output plan digest, confirmed part count and current attempt. A separate outbound diagnostic row is optional; the inbound checkpoint or its legacy recovery slot is authoritative. A confirmed prefix is never sent again. A verified HTTP 429 can be retried after the recorded deadline. An interrupted attempt, ambiguous error or changed plan stops delivery as `unknown`; cancellation does not undo a confirmed part.

**Unknown outcomes are not automatically resent.** This intentionally favors avoiding duplicate messages. Telegram answers are split into 4,000-Unicode-code-point chunks; Discord answers into at most 2,000-UTF-16-unit chunks. Some chunks might have arrived before a later chunk failed. Inspect the provider channel before taking any manual follow-up action. The current UI/API has no retry, replay or delivery-reset operation. A new user message is a new agent turn, not a retry of the old reply, and could repeat side effects.

Telegram answers are sent without a parse mode. Discord allows explicit user/bot and `@everyone`/`@here` mentions, while suppressing role mentions and automatic reply pings; Discord Markdown can still render, so this is not a formatting-disabled mode. The first chunk replies to the originating message where possible; later chunks go to the same route without that reply reference. Discord does not blindly retry ambiguous REST message sends.

## Multiple connections

Select the intended bot in **Settings → Switchboard → Configuration** for configuration or **Archive → Mods → Switchboard** for historical work/outcomes. Requests are in **Pending admissions**, and approved access is in **Chat mappings**. Each worker has an independent Telegram cursor or Discord gateway session, credential, admissions and bounded delivery history. A failing or paused bot does not stop the other pollers. Token replacement is restricted to the same bot; add another connection for a different bot. Duplicate bots are rejected even when another connection is disabled or its credential was cleared, until that connection is removed.

## Telegram polling and Discord gateway behavior

The Telegram poller obtains bot identity, reconciles existing turns, then requests new messages. Defaults are a 15-second Telegram long-poll timeout, 2-second disabled/missing-token wait and 3-second error retry wait. These are not hard end-to-end latency guarantees. New answers may wait for the current poll to finish before reconciliation.

The Discord worker validates bot identity, connects to the outbound Gateway WebSocket, heartbeats/resumes on reconnect when possible and reconciles Core turns on a separate timer. Its outbound REST sends remain write-ahead tracked; a restart or uncertain result does not automatically resend. Check Message Content intent and channel/thread access if text never arrives. Neither transport requires an inbound webhook.

A Gateway rejection for disallowed intents (`4014` / `discord_gateway_intents_disallowed`) does not mean the saved token is invalid. Enable **Message Content Intent** for that application in the Discord Developer Portal and leave **Receive messages** enabled. Switchboard automatically retries a fresh Gateway identification with the same saved token after 30 seconds, backing off through 1, 2 and 4 minutes to a 5-minute maximum while rejection continues. Discord's session-start limits can require a longer wait. The error remains visible during reconnect and clears after the Gateway authenticates successfully, not merely after a successful REST token check. To retry immediately, turn Receive messages off and save, then on and save; do not clear/re-enter a valid token. Invalid-token and other fatal Gateway configuration errors still stop rather than looping.

Disabling polling/the gateway pauses both ingestion and reconciliation. Clearing the token additionally removes the secret. Existing Core turns are not canceled by those settings actions. Shutdown aborts network work and waits for the service loop/serialized queue to finish.

Each connection allows 200 delivery rows and 32,000,000 serialized UTF-8 bytes. New admissions pay for later receipt transitions up front. Only resolved rows can make space; otherwise admission reports `telegram_backlog_full` or `discord_backlog_full`. One separate legacy checkpoint per connection permits serialized drain even at capacity. An uncertain checkpoint that cannot be folded safely can block other legacy work. Check configuration `recovery.legacySlot` and `recovery.unresolvedCommands`. Do not clear state to force progress.

An accepted turn is read by ID. An uncertain Core submission can be reclaimed independently of provider redelivery using the exact frozen input, original owned key and unchanged authorization. Missing proof leaves the row pending. This is not permission to retry uncertain provider sends. Each command journal holds 200 IDs including unresolved work. An interrupted side effect is not repeated. Older completed IDs can age out; this is not unlimited deduplication.

Removing a bot stops its worker and fences the identity. A pending removal retains unresolved work, not a working connection. Retry removal or restart to resume interrupted cleanup; neither forces deletion of protected work. No automatic expiry or force-delete control is provided. A stop observation in Archive is not confirmation of Core cancellation or successful deletion.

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

Complete preflight runs before any transport send. These failures are terminal `failed` outcomes with sanitized codes; there is no automatic retry control. An ambiguous in-flight send is `unknown` even if earlier text/images arrived. Check the destination before any manual follow-up; a fresh request may regenerate images or repeat tool side effects. Receipt descriptors can outlive retained bytes, and a job completing after a terminal Core receipt does not retroactively change that receipt. No preview URL fallback is used.

### Command output and current-message boundaries

Discord keeps command replies private. Output through 2,000 UTF-16 units appears
inline; longer output is attached in full as `switchboard-command.txt` on the
same deferred reply. The attachment avoids silent clipping without sending a
public channel message. Check Configuration for unconfirmed private replies. See the resource policy below.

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

## Resource policy and recovery (2cc07edd)

These are local operating budgets, not claims about optimal sizes or current
provider maxima. No retained window or access rule changed. Evidence baseline:
Dec 9 Switchboard collective audit on d614641, then e07d34c, 5966afb (delivery
recovery) and 99bd7e2 (full Archive query). Tests here use controlled inputs.

* **SB04.** Pending chats (100 per bot) and observed Discord servers (250) are
  replaceable discovery caches, not approvals. A new request may displace one;
  new activity can surface it again. Telegram refreshes in place. This bounds
  storage from unapproved sources. Keep separate 250 mapping and Discord 250
  server grant budgets: these lists are read and rewritten as whole values,
  including paused assignments. Overflow must refuse a new grant, not evict
  an existing one. See mapping and inherited route capacity tests; Settings
  discloses discovery turnover. No automatic growth or policy migration.
* **SB05.** Keep the 1.2s inventory and 1.4s overall suggestion races to leave
  time for the callback; these do not cancel underlying work. A failed or late
  lookup offers an unavailable notice, not a model. Selecting it changes
  nothing. A successful empty match has no suggestions. Narrow searches before
  Discord's 25-choice display limit. Revalidate identity and permissions on use.
* **SB06 / SB10.** Discord command completion is not reply delivery. New done
  markers start with unconfirmed reply status. Only a successful original edit
  and status write confirm one. Configuration counts recent unconfirmed edits
  (including expired tokens, upload errors, in-flight edits and lost responses);
  legacy records provide no proof. Check current session state with `/status`
  or `/model` before acting. No private result or interaction token is retained:
  expiry cannot be repaired by replaying a command or publishing to a channel.
  On both transports retain 200 durable command markers per bot; only terminal
  markers rotate. This bounds serialized rewrites without sacrificing unresolved
  effects. The 500 Discord promises only coalesce recent events. Beyond the
  windows there is no exactly-once guarantee. Telegram reserves reply space
  before effects and can retry a definitively rate-limited reply, not an unknown
  effect. See recovery-discord, Telegram command and lost private edit tests.
* **SB07.** Keep Discord input 4 images, 20 MiB each and combined, 15 seconds
  per batch. 20 MiB already needs ~28 million base64 bytes before metadata in
  a 32 million byte replay ledger. Output preflight on either bridge retains
  10 files, 10 MiB each, 20 MiB combined and 30 seconds for reads: total bytes
  alone cannot bound many tiny reads or one stalled read. These bound payload,
  not peak heap or decoder safety. Reject the whole result on preflight failure;
  do not send the caption alone. Check Core originals. Keep ownership, signature,
  route and no-redirect checks. After dispatch retain confirmed prefix and stop
  on ambiguity; no automatic unknown-part retry. See image boundary, aggregate
  and multipart restart fixtures. No live upload guarantee.
* **SB09 / SB13 / CORE-26.** Keep the first 10,000 terminal metadata records in
  Archive order subject to the 8,000,000-byte record budget. Count bounds tiny
  rows; bytes bound wide rows. This is not replay storage. Metadata projections
  (256 UTF-16 units, bot name 80) avoid split surrogate pairs; not grapheme-aware.
  Full internal compound keys still distinguish similar abbreviated labels.
  No continuation to evictions. Search uses the complete query over the retained
  snapshot; the 50-row display step does not request another scan.

  **Total work disposition:** keep one complete scan per snapshot. Each bot's
  delivery write precedes separate Archive capture. A crash in between need not
  leave a gap flag; skipping any bot based on previous success could silently
  lose its only terminal evidence. An authoritative index would need atomic
  coordination with the replay ledger. Instead project each eight-bot batch
  before advancing; do not accumulate every private buffer. The 17-bot gated
  test observes all 17 reads, peak eight, no partial publication on failure.
  The 128 × 100 fixture checks incremental projection and newest-last input
  surviving global retention. For B bots, N observations and U distinct merged
  identities, still B ledger reads, O(N + U log U) processing plus serialization,
  O(U) compact metadata plus a batch, not constant total work. No cross-bot
  snapshot isolation or latency guarantee. Settings refresh is separate and
  still reads the complete configuration; no hidden connection cutoff.
* **SB11.** Support context is not an export. Keep 100 rooms per transport,
  50 messages per room, 4,000 text units, 512,000 serialized bytes and about
  16,000 prompt bytes. Separate fan-out, storage and prompt budgets prevent a
  busy room or huge quote consuming all resources. Earlier context can be
  omitted. See history bounds and room isolation tests; no private-chat pooling.
* **SB12.** Keep explicit local validation (80-unit name, 4,096-unit token,
  1,024-unit Telegram file path, 4,096-unit Discord CDN URL, 15s identity check).
  These bound repeated labels, credential/path construction and blocking service
  time. Dec 9 UI/API probes at 80/81 and 4096/4097 found matching rejection;
  no valid rejected provider sample justifies broadening. Retain immutable bot
  identity, credential omission and strict host/path validation.
* **SB14.** Single Gateway session only. Required sharding (4011) stops the
  connection. Do not infer membership from local grants. Multiple sockets would
  need independent sequence/resume ownership and coordinated Identify budgets;
  a shard tuple alone could drop events. No multi-shard support claimed.
  For an exhausted session budget, honor valid positive reset milliseconds in
  timer-safe steps, then recheck before Identify. First scheduled heartbeat uses
  jitter, subsequent ticks the supplied interval. See fake socket ACK, 4011 and
  long reset tests. No live policy or large-guild experiment.
