<img src="docs/assets/hero.png" width="720" alt="Burrow Switchboard" />

# Burrow Switchboard

**Telegram and Discord in. Goblins out.**

Burrow Switchboard connects approved external chats to real Burrow agent sessions. Telegram and Discord support text, inbound images and outbound image replies. Core executes agent turns for approved routes.

## Implemented scope

- Telegram Bot API long polling and Discord Gateway WebSocket/REST use outbound connections; neither requires an inbound webhook
- Named bot connections have immutable transport (`telegram` or `discord`), scoped admissions, routing, sessions, deliveries and write-only credentials
- One bot configuration combines its credential, assigned goblin, transport status and access
- Approve Telegram groups once per bot (topics inherit access but keep isolated sessions); authorize Discord servers once (channel/thread permissions still apply); DMs retain admission
- Telegram group speech without a known bot target reaches all admitted managed bots; mentions/replies select the addressed goblin(s). Discord guild turns accept human mentions/replies, deliberate bot-to-bot @mentions, and resolved `@everyone`/`@here` broadcasts
- Approved group/topic or guild/channel context is durable, bounded and shared across approved bots; ordinary bot chatter stays context-only; Discord peers wake only from deliberate individual mentions or resolved broadcasts in the current message
- Core executes ordinary agent turns with normal SOUL, tools, continuity and session serialization; answers return asynchronously
- Delivery records and duplicate suppression are bounded; ambiguous outbound sends are not blindly resent
- Native `/help`, `/status`, `/stop`, `/new` and `/model` on [Telegram](docs/setup.md#native-slash-commands) and [Discord](docs/discord.md#native-slash-commands)
- Telegram photos and PNG/JPEG/GIF/WebP image documents (up to 20 MiB) can be sent with a caption or on their own to a compatible, image-capable Core/model
- Discord PNG/JPEG/GIF/WebP attachments (up to four / 20 MiB aggregate) accept captions or image-only input; both transports upload Core output images as binary files. Voice and streaming are not supported.

## Setup

1. Install and enable Switchboard with a compatible Core. Create an operator-owned [Telegram bot](docs/setup.md) or [Discord application/bot](docs/discord.md).
2. In **Settings → Switchboard → Configuration**, add a named connection, choose its transport, enter its write-only token, assign its goblin and enable transport. Use a separate Discord application per goblin.
3. Telegram: inviting a bot to a group creates a pending request when its join event is delivered; text can also request access. Approve that bot's group or DM under **Pending admissions**. Topics inherit group access. Discord: approve the observed server once; DM admissions remain separate.
4. Use **Chat mappings** to manage approved access. Send fresh text or an image: Telegram groups broadcast when no managed bot is addressed, mentions/replies select recipients; Discord guild channels use mentions/replies or resolved `@everyone`/`@here` broadcasts. Check **Archive → Mods → Switchboard** for historical work and delivery outcomes.

Telegram group privacy rules still apply. Discord requires the Message Content intent and bot channel/thread permissions; see the [Discord setup and two-bot acceptance checklist](docs/discord.md).

## Development

Requires Node.js 24 and a sibling current `Burrow-Backend` checkout for the Core contract test.

```sh
npm run build
npm test
```

Switchboard is distributed under the [Burrow Sustainable Use License](LICENSE).

## Documentation

Start with the [Switchboard guide](docs/index.md) for operator setup, admission and routing, Settings, delivery troubleshooting, architecture, the mod-local API and development checks. These pages describe the implemented Telegram and Discord text/image transports and their distinct delivery boundaries.

## Identity deletion cleanup

This version requires Core2026.11.26.2 or later. Update Core before the mod. The mod consumes Core's durable identity-deletion lifecycle, removes exact deleted-identity operational references in its own store, and reconciles pre-existing missing identities. Disabled/hidden identities are retained. Shared credentials, connected accounts, and other identities' records are not deleted merely because one goblin is removed. Cleanup failures stay pending and retryable in Core's deletion receipts (`GET /api/agents/deletions`); this release does not install or restart live Core.
