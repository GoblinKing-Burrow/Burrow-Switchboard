# Set up Telegram

For Discord applications, intents, permissions and two-bot/thread acceptance, see [Set up Discord](discord.md). This page covers Telegram-specific BotFather, privacy and polling.

## Before you start

You need an operator-controlled Telegram bot token, Switchboard installed and enabled in Burrow, and at least one enabled Burrow agent. Core must expose `context.agents.turns.submit` and `context.agents.turns.read`. The mod-local bootstrap/configuration response reports submit/read availability as `coreAgentTurns`; the current Settings layout no longer includes the former live Core-capability panel. Its Node.js package declares **Node 24 or newer**.

Keep the token secret. Do not paste it into chat, screenshots, logs, shell commands, documentation, or a support report. Switchboard stores it through the host secret store and exposes only whether a token is configured. The UI cannot reveal it later.

## First direct-chat route

1. Create the bot through BotFather, install Switchboard, and open **Settings → Switchboard → Configuration**.
2. Choose **Add bot → Telegram**, enter a name and token, choose who answers new chats, and leave **Receive messages** on. Use the shared bot selector to manage an existing connection.
3. **Refresh** requests a new Settings snapshot without saving drafts. **Archive → Mods → Switchboard** holds retained historical outcomes, not live health, and refreshes automatically.
4. Send nonempty text in a private chat. Under the same bot's **Pending admissions → Waiting for approval**, choose who answers and **Allow chat**.
5. Send a fresh message; the admission message is not replayed. Verify the reply and delivery state.

## Groups and forum topics

Telegram must deliver updates, then Switchboard routes them through approved access. For ordinary group conversation **every participating bot must receive ordinary messages**, using disabled privacy or appropriate administrator status.

1. On **Configuration**, configure each Telegram bot and its assigned goblin.
2. Add each bot to the group; allow sending text. BotFather's `/setjoingroups` controls whether the bot can join groups.
3. A delivered own-bot join notice or `my_chat_member` member observation creates a pending **root-group** request for that bot. Configure Telegram delivery as below; if no membership update arrives, send text in the group or a topic to request admission. A targeted `/start@YourBotUsername` may also request access; Switchboard does not implement a special Telegram activation command.
4. Approve the group once for each participating bot under **Pending admissions**. Topics inherit group access; no topic-by-topic approval is needed. Existing explicit topic overrides remain authoritative.
5. Send fresh ordinary human text: every admitted managed bot that receives the update can answer. Mention a connected bot to address only it, or reply to its message. Mentioning multiple managed bots selects them; explicit mentions override reply targeting. Human/unknown-bot mentions do not select a recipient.
6. Check **Archive → Mods → Switchboard**. Root and topics retain separate sessions/history despite shared group authorization. Messages from bot accounts are passive context, not wakeups; Telegram `sender_chat` messages represent a speaking chat and are handled separately (see [routing](routing.md)).

Private chats remain separately admitted. Approval covers the route's participants, not only the requester. Telegram delivery settings do not bypass Switchboard access, and Switchboard cannot recover updates Telegram did not deliver.

### Privacy mode and administrator rights

Privacy mode is normally on. It delivers targeted commands and relevant replies, not unrestricted group conversation. A plain username mention is not listed as a guaranteed ordinary-bot privacy-mode trigger. Telegram admins receive broader updates; ordinary members can instead have privacy disabled. **Admin is not universally required.** [Telegram delivery rules](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get).

To change privacy, the bot owner opens **@BotFather**, sends `/setprivacy`, selects the bot and chooses **Disable**. Remove and re-add the bot to the existing group for the change to apply. This exposes more group messages to the bot; use it only with the group's agreement. Alternatively, an authorized group administrator may promote the bot, granting only appropriate rights. Do not grant deletion, banning or other moderation powers merely to troubleshoot chat delivery. [Telegram privacy mode](https://core.telegram.org/bots/features#privacy-mode).

These are Telegram-side choices for the operator, not settings Switchboard changes automatically. A healthy poller does not prove Telegram delivered a particular group message. Privacy-on targeted commands may create admission successfully while the later ordinary mention still never arrives.

### Does everyone need to start each bot privately?

Starting a private conversation with each bot is useful for a direct-message test, but is **not a general prerequisite for group membership**: Telegram allows a user to add a bot to a group or initiate a private conversation. Private Start does not approve the group, select its agent, change privacy or grant admin rights. Private chats have separate Switchboard admissions. [Telegram bot introduction](https://core.telegram.org/bots#how-are-bots-different-from-users).

### Commands, mentions and replies

Recipient selection recognizes Telegram `mention`, `text_mention` and addressed `bot_command` entities for connected bots. A reply targets a known connected bot only when no explicit bot target is present. Caption entities follow the same rules. Original text/captions and all @handles are preserved; a bare or multi-bot ping is a valid turn. Model-facing routing metadata identifies the receiving bot and its assigned agent. An image without a caption remains a turn. Supported native commands are handled before ordinary message routing; other commands still follow ordinary routing.

With privacy enabled, Telegram may deliver a group message to only one bot, and reply delivery may take precedence over an addressed command. Configure broad delivery for each participating bot before testing broadcast semantics. See [Telegram delivery rules](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get).

### Messages from other bots

Switchboard bridges its own confirmed bot replies into shared group/topic context, without waking a peer agent. Test connectivity using a human account. This release does not change Telegram's bot-to-bot delivery behavior.

Telegram group instructions were rechecked **2026-10-25** against official documentation and Switchboard `d1388ca8c65e250411034de7560de59d3ffdc875` (**2026.10.24.3**). This checks documented delivery rules and source behavior, not live credentials or end-to-end delivery.

## Native slash commands

Use these commands in an approved Telegram DM, or in a group/topic as `/new@YourBotUsername` (same pattern for the other commands). Replying to a message from the intended bot also works. Bare group commands that don't target a bot are ignored; they never reset every bot in the room. Group owners and administrators can use `/new`, `/stop`, and model changes; approved DM participants can use all five commands. Group command replies are visible in that chat/topic.

- `/help` — show the available commands.
- `/status` — show the mapped agent, current session and pending deliveries.
- `/stop` — request cancellation of pending turns in this bot's current session. It cannot undo completed work.
- `/new` — switch this bot and chat/topic to a fresh Burrow session. Prior history stays in Burrow; late replies and pre-reset room context aren't injected into the new conversation.
- `/model` — show the session's model selection. `/model list` lists available choices; `/model <connectionId>:<model>` picks one. If the chat still uses its legacy session, run `/new` before selecting a model.

Native controls require a leading text `bot_command` entity from Telegram; slash-looking prose, quoted commands and image captions are not command execution. `/new` changes the route and suppresses old replies, but does not cancel previous Core work. Use `/stop` in the current session before `/new` when cancellation is wanted; cancellation cannot undo completed effects.

Switchboard adds these commands to the bot's default Telegram menu without removing unrelated entries. A registration failure doesn't block polling or manually typed commands. Registration retries within the same polling generation with exponential backoff capped at 60 seconds, rather than waiting for a restart. `/start` still follows the existing admission flow and is not a reset. The five native commands never start an agent turn. See [Core capabilities](architecture.md#additional-command-capabilities) for compatibility.

## Send an image

On an approved route, send a photo or a PNG/JPEG/GIF/WebP image document up to 20 MiB, with or without a caption. Use the same group mention/reply rules to choose recipients; an untargeted group image can reach every admitted bot that receives it. Each album item is handled as a separate update/turn. The original admission image is not replayed after approval.

Install a Switchboard build containing inbound-image support and a Core build that accepts external-turn attachments, with an image-capable selected model. The submit/read availability indicator only checks the underlying turn APIs. See [image troubleshooting](operations.md#telegram-images) for download errors, compatibility failures and uncertain submissions. Discord also accepts image attachments, and both transports upload Core output images; see [image replies](operations.md#outbound-image-replies).

## Safe first test

Use an agent with limited capabilities and a harmless prompt such as “Reply with a short greeting.” Verify the chosen agent, chat and topic before testing anything that could change files or external state. For repository test prerequisites and network-safety qualifications, see [development](development.md).

## Pause or remove the token

Select the bot and open **Configuration**, turn off **Receive messages**, and **Save changes** to pause ingestion **and reply reconciliation** while retaining the token and records. To remove the stored token, expand **Remove bot or clear token**, use **Clear saved token**, and confirm. Clearing also disables polling, but does not delete mappings or delivery state. Neither action is a documented cancellation of Core turns already submitted.

## Add more bots

Use **Add bot** in any Switchboard workspace, then choose Telegram in **Configuration** for each BotFather bot. Each has its own credential, poll cursor, admissions, mappings, delivery records and Core sessions. Select the intended bot before approving its pending chat. The same Telegram chat/topic can route independently through different bots with distinct Core sessions and idempotency keys, while approved group/topic connections share bounded room context. Removing or pausing one connection does not stop the others.
