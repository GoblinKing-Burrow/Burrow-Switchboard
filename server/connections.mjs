import { sessionLabels } from './session-labels.mjs';
import { randomUUID } from 'node:crypto';
import { createArchive } from './archive.mjs';
import { createRoomHistory } from './room-history.mjs';
import { createTelegramApi, createTelegramConnection, telegramProtected } from './telegram.mjs';
import { createDiscordApi, createDiscordConnection, discordProtected } from './discord.mjs';

const STATE_KEYS = ['configuration', 'transport-state', 'mappings', 'pending-admissions', 'deliveries', 'servers', 'observed-guilds', 'command-interactions', 'telegram-command-updates', 'telegram-recovery', 'discord-recovery'];
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
function inputObject(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))) fail('connection_invalid');
  return input;
}
function text(value, max, error) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(error);
  return value.trim();
}

// The original connection keeps its exact settings, secret, session and idempotency
// keys. New connections get isolated stores and workers, not a shared poll cursor.
export function createSwitchboardService(options = {}) {
  const { context, fetchImpl = fetch } = options;
  if (!context?.settings || !context?.secrets || !context?.agents) throw new Error('switchboard_context_required');
  const roomHistory = createRoomHistory({ settings: context.settings, clock: options.clock });
  const archive = createArchive({ settings: context.settings, clock: options.clock });
  const identities = new Map();
  let archiveError = false;
  let archiveRetry = false;
  const workers = new Map();
  const kinds = new Map();
  let queue = Promise.resolve();
  let started = false;
  let closing;
  const controller = new AbortController();
  const serialize = operation => {
    if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
    const result = queue.then(() => { controller.signal.throwIfAborted(); return operation(); });
    queue = result.catch(() => {});
    return result;
  };
  const key = (id, name) => id === 'default' ? name : `connection-${id}-${name}`;
  const kindFor = id => kinds.get(id) || 'telegram';
  const tokenKey = id => key(id, `${kindFor(id)}-bot-token`);
  async function registry() {
    let list = await context.settings.get('connections', null);
    if (list === null) {
      const state = await context.settings.get('transport-state', {});
      list = [{ id: 'default', name: 'Telegram', botId: state?.bot?.id ? String(state.bot.id) : null }];
      await context.settings.set('connections', list);
    }
    for (const item of list) {
      const kind = item.transport || 'telegram';
      if (!['telegram', 'discord'].includes(kind)) fail('connection_transport_invalid');
      kinds.set(item.id, kind);
      identities.set(item.id, { ...item, transport: kind });
    }
    return list;
  }
  async function telegramBots() {
    const list = await registry();
    return Promise.all(list.filter(item => !item.removal && kindFor(item.id) === 'telegram').map(async item => {
      const state = await context.settings.get(key(item.id, 'transport-state'), {});
      return { id: item.botId || state?.bot?.id, username: state?.bot?.username };
    }));
  }
  // Prompt discovery only, never an extra sender/recipient permission gate.
  // Read scoped settings directly: calling worker.publicState() here would wait
  // on that same worker's ingress queue (and deadlock simultaneous mentions).
  async function discordBots(room) {
    const list = await registry();
    const enabledAgents = new Set((await context.agents.list()).filter(agent => agent.enabled).map(agent => agent.id));
    const bots = await Promise.all(list.filter(item => !item.removal && kindFor(item.id) === 'discord').map(async item => {
      try {
        const read = (name, fallback) => context.settings.get(key(item.id, name), fallback);
        const [configuration, state, routes, grants] = await Promise.all([
          read('configuration', {}), read('transport-state', {}), read('mappings', []), read('servers', []),
        ]);
        const id = item.botId || state?.bot?.id;
        if (!configuration.enabled || typeof id !== 'string' || !/^\d{1,32}$/.test(id)) return null;
        const route = routes.find(route => (route.channelId || route.chatId) === room.channelId && route.guildId === room.guildId);
        const server = grants.some(server => server.guildId === room.guildId && server.enabled === true);
        const agentId = route?.agentId || configuration.agentId;
        if (!enabledAgents.has(agentId)) return null;
        if (route ? route.enabled === false || !route.agentId || (route.inherited && (!server || ((route.inheritedAgent ?? true) && route.agentId !== configuration.agentId))) : !server || routes.length >= 250) return null;
        return { botId: id, name: String(state?.bot?.displayName || state?.bot?.global_name || item.name || id).slice(0, 180), username: String(state?.bot?.username || '').slice(0, 180) || null, agentId, mention: `<@${id}>` };
      } catch { return null; } // Discovery is optional; a peer's broken state cannot block this turn.
    }));
    return bots.filter(Boolean);
  }
  async function validateAgent(agentId) {
    if (agentId === undefined || agentId === null) return;
    text(agentId, 96, 'agent_invalid');
    const agent = (await context.agents.list()).find(item => item.id === agentId);
    if (!agent) fail('agent_not_found', 404);
    if (!agent.enabled) fail('agent_disabled', 409);
  }
  function worker(id) {
    if (!workers.has(id)) {
      controller.signal.throwIfAborted();
      const scoped = {
        ...context,
        settings: {
          get: (name, fallback) => context.settings.get(key(id, name), fallback),
          set: async (name, value) => {
            if (name !== 'deliveries') return context.settings.set(key(id, name), value);
            const previous = await context.settings.get(key(id, name), []);
            // Commit replay state first. Archive failures must never turn a
            // confirmed send into an ambiguous retry or change poll offsets.
            const result = await context.settings.set(key(id, name), value);
            try {
              const connection = identities.get(id) || { id, name: id, transport: kindFor(id) };
              // Nonterminal replay writes and timestamp-only repeats are not
              // new historical outcomes. Keep the delivery path independent of
              // ledger size until there is something new to preserve.
              const historyFields = ['id', 'direction', 'status', 'at', 'createdAt', 'chatId', 'chatTitle', 'chatType', 'channelId', 'guildId', 'topicId', 'agentId', 'sessionId', 'turnId', 'error'];
              const comparable = item => JSON.stringify(historyFields.map(field => { const value = item[field]; return typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 256) : null; }));
              const before = new Map(previous.map(item => [item.id, comparable(item)]));
              const changed = value.filter(item => ['succeeded', 'delivered', 'failed', 'interrupted', 'unknown'].includes(item.status) && before.get(item.id) !== comparable(item));
              if (!changed.length && !archiveRetry) return result;
              await archive.capture([
                { connection, deliveries: previous, observedWrite: false },
                { connection, deliveries: value, observedWrite: false },
                { connection, deliveries: changed },
              ]);
              archiveRetry = false;
            } catch { await markArchiveFailure(); }
            return result;
          },
        },
        secrets: {
          get: name => context.secrets.get(key(id, name)),
          set: (name, value) => context.secrets.set(key(id, name), value),
          clear: name => context.secrets.clear(key(id, name)),
          has: name => context.secrets.has(key(id, name)),
        },
      };
      const service = kindFor(id) === 'discord'
        ? createDiscordConnection({ ...options, context: scoped, connectionId: id, discordHistorySettings: context.settings, discordBots })
        : createTelegramConnection({ ...options, context: scoped, connectionId: id, roomHistory, telegramBots });
      workers.set(id, service);
      if (started && !controller.signal.aborted) service.start();
    }
    return workers.get(id);
  }
  async function entry(id, removing = false) {
    const list = await registry();
    const found = list.find(item => item.id === id);
    if (!found) fail('connection_not_found', 404);
    if (found.removal && !removing) fail('connection_removal_pending', 409);
    return { list, found };
  }
  async function recoveryState(id) {
    const kind = kindFor(id);
    const slot = await context.settings.get(key(id, `${kind}-recovery`), null);
    const commands = await context.settings.get(key(id, kind === 'discord' ? 'command-interactions' : 'telegram-command-updates'), []);
    const unresolvedCommands = commands.filter(row => kind === 'discord' ? row.status !== 'done' : !Number.isSafeInteger(row)).length;
    if (!slot && !unresolvedCommands) return {};
    return { recovery: { unresolvedCommands, legacySlot: slot ? (slot.receipt?.inFlight || slot.status === 'unknown' ? 'uncertain' : 'occupied') : null } };
  }
  async function publicState() {
    const list = await registry();
    const connections = await Promise.all(list.map(async item => ({ id: item.id, name: item.name, transportType: kindFor(item.id), ...(item.removal ? {
      removalPending: true, removalPhase: item.removal, enabled: false, tokenConfigured: await context.secrets.has(tokenKey(item.id)),
      bot: { configured: false }, transport: { enabled: false, health: 'stopped', polling: 'stopped', error: 'connection_removal_pending' },
      mappings: [], pending: [], deliveries: [],
    } : { ...await worker(item.id).publicState(), ...await recoveryState(item.id) }) })));
    const legacy = connections.find(item => item.id === 'default');
    const coreAgentTurns = connections[0]?.coreAgentTurns || (context.agents?.turns?.submit && context.agents?.turns?.read ? { available: true } : { available: false, reason: 'core_external_agent_turns_unavailable' });
    return { ...(legacy || { enabled: false, tokenConfigured: false, bot: { configured: false }, transport: { enabled: false, health: 'stopped', polling: 'stopped' }, mappings: [], pending: [], deliveries: [] }), coreAgentTurns, connections };
  }
  async function deleteAgentReferences(agentId) {
    const list = await registry();
    for (const item of list) if (!item.removal) await worker(item.id).deleteAgentReferences(agentId);
    return publicState();
  }
  async function pruneMissingAgents() {
    const agents = await context.agents.list({includeHidden:true});
    if (!Array.isArray(agents) || agents.some(agent => !agent || typeof agent.id !== 'string')) fail('agent_directory_unavailable', 503);
    const present = new Set(agents.map(agent => agent.id));
    const list = await registry();
    for (const item of list) {
      if (item.removal) continue;
      const service = worker(item.id), state = await service.publicState();
      const referenced = new Set([state.agentId, ...(state.mappings || []).map(route => route.agentId)].filter(id => typeof id === 'string'));
      for (const id of referenced) if (!present.has(id)) await service.deleteAgentReferences(id);
    }
  }
  async function markArchiveFailure() {
    archiveError = true;
    archiveRetry = true;
    context.logger?.error('Switchboard history persistence failed');
    try { await context.settings.set('archive-history-gap', true); } catch {}
  }
  async function archiveState() {
    const list = await registry();
    const snapshot = await archive.snapshot(async function* () {
      const batchSize = 8;
      for (let i = 0; i < list.length; i += batchSize) {
        const batch = list.slice(i, i + batchSize);
        yield* await Promise.all(batch.map(async connection => ({
          connection: { ...connection, transport: kindFor(connection.id) },
          deliveries: await context.settings.get(key(connection.id, 'deliveries'), []),
        })));
      }
    });
    archiveRetry = false;
    if (archiveError) await context.settings.set('archive-history-gap', true);
    const captureGap = archiveError || await context.settings.get('archive-history-gap', false);
    // A prior persistence failure means records may have been lost before a
    // retry. Keep this warning even if current retained records are recovered.
    return { ...snapshot, ...(captureGap ? { warning: 'archive_capture_failed' } : {}) };
  }
  async function identity(token, kind = 'telegram') {
    let bot;
    try { bot = await (kind === 'discord' ? createDiscordApi : createTelegramApi)({ token, fetchImpl }).getMe({ signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) }); }
    catch (error) { controller.signal.throwIfAborted(); fail([`${kind}_auth_failed`, `${kind}_rate_limited`].includes(error.message) ? error.message : `${kind}_token_validation_failed`); }
    if (kind === 'discord') {
      if (typeof bot?.id !== 'string' || !/^\d{1,32}$/.test(bot.id) || bot.bot !== true) fail('discord_response_invalid');
      return { id: bot.id, username: bot.username || null, displayName: bot.global_name || bot.username || null, bot: true };
    }
    if (!bot?.id || bot.is_bot === false) fail('telegram_response_invalid');
    return { id: String(bot.id), username: bot.username || null, displayName: [bot.first_name, bot.last_name].filter(Boolean).join(' ') || null };
  }
  async function validateToken(id, token, list, boundId = null) {
    const kind = kindFor(id);
    const bot = await identity(token, kind);
    if (boundId && String(boundId) !== bot.id) fail(`${kind}_bot_changed_add_connection`, 409);
    for (const item of list) {
      if (item.id === id || kindFor(item.id) !== kind) continue;
      const state = await context.settings.get(key(item.id, 'transport-state'), {});
      let otherId = item.botId || state?.bot?.id;
      if (item.removal && !otherId && item.bindingUnknown) fail('connection_removal_pending', 409);
      const saved = await context.secrets.get(tokenKey(item.id));
      if (saved === token) fail(`${kind}_bot_already_connected`, 409);
      // Old installations may not yet have polled once. Resolve their identity
      // before admitting another poller rather than accidentally sharing a bot.
      if (!otherId && saved) otherId = (await identity(saved, kind)).id;
      if (String(otherId || '') === bot.id) fail(`${kind}_bot_already_connected`, 409);
    }
    return bot;
  }
  async function create(input) {
    const value = inputObject(input, ['name', 'token', 'enabled', 'transport', 'agentId']);
    const name = text(value.name, 80, 'connection_name_invalid');
    const kind = value.transport ?? 'telegram';
    if (!['telegram', 'discord'].includes(kind)) fail('connection_transport_invalid');
    const token = text(value.token, 4096, `${kind}_token_invalid`);
    if (typeof value.enabled !== 'boolean') fail('connection_invalid');
    await validateAgent(value.agentId);
    const list = await registry();
    const id = randomUUID();
    kinds.set(id, kind);
    const bot = await validateToken(id, token, list);
    // Publish the registry last so a half-written creation cannot be polled.
    await context.secrets.set(tokenKey(id), token);
    try {
      await context.settings.set(key(id, 'configuration'), { enabled: value.enabled, agentId: value.agentId ?? null });
      await context.settings.set(key(id, 'transport-state'), { bot, offset: 0, health: value.enabled ? 'unknown' : 'stopped', polling: value.enabled ? 'starting' : 'stopped', error: null });
      await context.settings.set('connections', [...list, { id, name, transport: kind, botId: bot.id }]);
    } catch (error) {
      await context.secrets.clear(tokenKey(id));
      for (const name of STATE_KEYS) await context.settings.delete(key(id, name));
      throw error;
    }
    identities.set(id, { id, name, transport: kind });
    worker(id);
    return publicState();
  }
  async function configure(id, input) {
    const value = inputObject(input, ['name', 'enabled', 'token', 'agentId']);
    if (typeof value.enabled !== 'boolean') fail('configuration_invalid');
    await validateAgent(value.agentId);
    const { list, found } = await entry(id);
    const kind = kindFor(id);
    const name = value.name === undefined ? found.name : text(value.name, 80, 'connection_name_invalid');
    let token, bot;
    if (value.token !== undefined) {
      token = text(value.token, 4096, `${kind}_token_invalid`);
      const oldState = await context.settings.get(key(id, 'transport-state'), {});
      let boundId = found.botId || oldState?.bot?.id;
      const saved = await context.secrets.get(tokenKey(id));
      if (!boundId && saved && saved !== token) boundId = (await identity(saved, kind)).id;
      if (!boundId && found.bindingUnknown) fail(`${kind}_bot_changed_add_connection`, 409);
      bot = await validateToken(id, token, list, boundId);
    }
    await worker(id).configure({ enabled: value.enabled, ...(value.agentId === undefined ? {} : { agentId: value.agentId }), ...(token === undefined ? {} : { token, bot }) });
    await context.settings.set('connections', list.map(item => item.id === id ? { ...item, name, ...(bot ? { botId: bot.id } : {}) } : item));
    return publicState();
  }
  async function clearToken(id) {
    const { list, found } = await entry(id);
    const state = await context.settings.get(key(id, 'transport-state'), {});
    // Retain the bot binding even after a credential clear, so old routes and
    // pending replies can never be silently moved to a different bot.
    if (!found.botId) {
      const saved = await context.secrets.get(tokenKey(id));
      const botId = state?.bot?.id ? String(state.bot.id) : null;
      await context.settings.set('connections', list.map(item => item.id === id ? { ...item, botId, ...(!botId && saved ? { bindingUnknown: true } : {}) } : item));
    }
    await worker(id).clearToken();
    return publicState();
  }
  // Registry writes are the lifecycle fence. A stopped entry owns its identity
  // until every scoped delete has succeeded, including across process loss.
  async function remove(id) {
    const { list, found } = await entry(id, true);
    const kind = kindFor(id);
    const mark = async fields => {
      const marker = { ...found, ...fields };
      await context.settings.set('connections', list.map(item => item.id === id ? marker : item));
      Object.assign(found, fields);
    };
    if (!found.removal) {
      const state = await context.settings.get(key(id, 'transport-state'), {});
      const botId = found.botId || (state?.bot?.id ? String(state.bot.id) : null);
      const bindingUnknown = !botId && (found.bindingUnknown || await context.secrets.has(tokenKey(id)));
      try {
        await mark({ removal: 'stopping', stoppedAt: new Date((options.clock || Date.now)()).toISOString(), botId, bindingUnknown });
      } finally {
        // A lost write acknowledgement is ambiguous. Quiesce even then; do
        // not clear credentials or destroy any records on a failed write.
        await workers.get(id)?.close();
        workers.delete(id);
      }
    }
    if (found.removal !== 'cleanup') {
      await workers.get(id)?.close();
      workers.delete(id);
      await context.secrets.clear(tokenKey(id));
      const retained = await context.settings.get(key(id, 'deliveries'), []);
      const slot = await context.settings.get(key(id, `${kind}-recovery`), null);
      const stopped = retained.map(item => {
        const receipt = slot && slot.id === item.id ? slot.receipt : item.receipt;
        const uncertain = item.status === 'sending' || receipt?.inFlight || receipt?.unknown;
        if (!uncertain && !['submitting', 'processing'].includes(item.status) && !(kind === 'telegram' && item.direction === 'inbound' && item.submission && !item.turnId)) return item;
        return { ...item, status: uncertain ? 'unknown' : 'interrupted', error: 'connection_stopped_for_removal', updatedAt: found.stoppedAt };
      });
      await archive.capture([{ connection: { ...found, transport: kind }, deliveries: stopped }]);
      await archiveState();
      const protects = kind === 'discord' ? discordProtected : telegramProtected;
      const commands = kind === 'discord' ? 'command-interactions' : 'telegram-command-updates';
      if (protects('deliveries', retained) || slot != null || protects(commands, await context.settings.get(key(id, commands), []))) {
        if (found.removal !== 'protected') await mark({ removal: 'protected' });
        return publicState();
      }
      await mark({ removal: 'cleanup' });
    }
    for (const name of STATE_KEYS) await context.settings.delete(key(id, name));
    await context.settings.set('connections', list.filter(item => item.id !== id));
    kinds.delete(id);
    identities.delete(id);
    return publicState();
  }
  const action = (id, method, args) => serialize(async () => {
    await entry(id);
    if (typeof worker(id)[method] !== 'function') fail('connection_transport_invalid');
    await worker(id)[method](...args);
    return publicState();
  });
  function start() {
    return serialize(async () => {
      for (const item of await registry()) {
        if (!item.removal) continue;
        try { await remove(item.id); }
        catch { context.logger?.error?.('connection_removal_pending', { id: item.id }); }
      }
      try { await archiveState(); } catch { await markArchiveFailure(); }
      try { await pruneMissingAgents(); } catch (error) { context.logger?.error?.('switchboard_agent_reconciliation_failed', { code: error?.message || 'agent_directory_unavailable' }); }
      started = true;
      for (const item of await registry()) {
        if (controller.signal.aborted) return;
        if (!item.removal) worker(item.id).start();
      }
    });
  }
  function close() {
    if (closing) return closing;
    controller.abort(Object.assign(new Error('service_shutdown'), { statusCode: 409 }));
    // An admitted operation can be queued behind worker I/O. Signal workers
    // before awaiting that operation; persist their final state after it drains.
    for (const service of workers.values()) service.stop();
    closing = queue.then(() => Promise.all([...workers.values()].map(service => service.close())));
    return closing;
  }
  return Object.freeze({
    start, close,
    publicState: () => serialize(publicState),
    sessionLabels: () => serialize(async () => {
      const active = (await registry()).filter(item => !item.removal);
      const connections = await Promise.all(active.map(async ({id,name}) => ({
        id, name, transportType: kindFor(id), mappings: await context.settings.get(key(id, 'mappings'), []),
      })));
      return sessionLabels({connections});
    }),
    archiveState: () => serialize(archiveState),
    createConnection: input => serialize(() => create(input)),
    configureConnection: (id, input) => serialize(() => configure(id, input)),
    clearConnectionToken: id => serialize(() => clearToken(id)),
    removeConnection: id => serialize(() => remove(id)),
    configureConnectionServer: (id, guildId, input) => action(id, 'configureServer', [guildId, input]),
    deleteConnectionServer: (id, guildId) => action(id, 'deleteServer', [guildId]),
    approveConnection: (id, routeId, input) => action(id, 'approve', [routeId, input]),
    denyConnection: (id, routeId) => action(id, 'deny', [routeId]),
    updateConnectionMapping: (id, routeId, input) => action(id, 'updateMapping', [routeId, input]),
    deleteConnectionMapping: (id, routeId) => action(id, 'deleteMapping', [routeId]),
    deleteAgentReferences: agentId => serialize(() => deleteAgentReferences(agentId)),
    configure: input => serialize(() => configure('default', input)),
    clearToken: () => serialize(() => clearToken('default')),
    approve: (id, input) => action('default', 'approve', [id, input]),
    deny: id => action('default', 'deny', [id]),
    updateMapping: (id, input) => action('default', 'updateMapping', [id, input]),
    deleteMapping: id => action('default', 'deleteMapping', [id]),
    processMessage: (update, bot, id = 'default') => action(id, 'processMessage', [update, bot]),
    reconcile: (api, id = 'default') => action(id, 'reconcile', [api]),
  });
}

