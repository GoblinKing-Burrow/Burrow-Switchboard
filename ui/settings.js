export const settingsSections = Object.freeze([
  { id: 'configuration', label: 'Configuration', layout: 'form-inventory' },
  { id: 'pending-admissions', label: 'Pending admissions', layout: 'form-inventory' },
  { id: 'chat-mappings', label: 'Chat mappings', layout: 'form-inventory' },
]);

let selectedConnectionId = 'default';
let createOnConfiguration = false;
const DEFAULT_AGENT = '__bot_default__';

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (name === 'className') node.className = value;
    else if (name === 'text') node.textContent = value;
    else if (name === 'htmlFor') node.htmlFor = value;
    else node.setAttribute(name, value);
  }
  node.append(...children); return node;
}
function message(error, fallback) {
  const code = error instanceof Error ? error.message : '';
  const explanations = {
    agent_required: 'Choose who answers this bot before allowing a server.',
    agent_not_found: 'That goblin is unavailable. Choose an enabled goblin.',
    agent_disabled: 'That goblin is disabled. Choose an enabled goblin.',
    telegram_auth_failed: 'Telegram rejected this token. Check the token from BotFather.',
    discord_auth_failed: 'Discord rejected this token. Check the token in the Developer Portal.',
    discord_gateway_intents_disallowed: 'Enable Message Content Intent in the Discord Developer Portal. Switchboard will retry with the saved token; no need to re-enter it.',
    telegram_bot_changed_add_connection: 'That token belongs to a different bot. Use Add bot instead.',
    discord_bot_changed_add_connection: 'That token belongs to a different bot. Use Add bot instead.',
    telegram_bot_already_connected: 'This Telegram bot is already connected.',
    discord_bot_already_connected: 'This Discord bot is already connected.',
  };
  return explanations[code] || (code ? code.replaceAll('_', ' ') : fallback);
}
function label(item) { return String(item?.chatTitle || item?.title || item?.chatId || 'Unnamed chat'); }
function topic(item) { return item?.topicId != null ? ` · topic ${item.topicId}` : ''; }
function date(value) { if (!value) return '—'; const parsed = new Date(value); return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString(); }
function transportType(value) { return value === 'discord' ? 'discord' : 'telegram'; }
function transportName(value) { return transportType(value) === 'discord' ? 'Discord' : 'Telegram'; }
function inherited(item) { return (item.inheritedAgent ?? item.inherited) === true; }
function mappingAccess(item, state) {
  if (item.enabled === false) return 'Paused';
  const server = state.servers.find(saved => saved.guildId === item.guildId);
  return state.transportType === 'discord' && item.inherited === true && server?.enabled !== true
    ? 'Server access paused' : 'Allowed';
}
function normalizeConnection(value = {}, core = {}) {
  const transport = value.transport || {};
  return { ...value, agentId: value.agentId ?? null, servers: value.servers || [], pendingServers: value.pendingServers || [], id: String(value.id || 'default'), name: String(value.name || 'Default bot'), transportType: transportType(value.transportType), enabled: typeof value.enabled === 'boolean' ? value.enabled : transport.enabled === true, tokenConfigured: typeof value.tokenConfigured === 'boolean' ? value.tokenConfigured : value.bot?.configured === true, bot: value.bot || value.botIdentity || {}, transport, core: value.coreAgentTurns || value.core || { available: core.available === true, reason: core.reason }, mappings: value.mappings || value.chatMappings || [], pending: value.pending || value.pendingAdmissions || [], deliveries: value.deliveries || value.recentDeliveries || [] };
}
function normalize(value = {}) {
  const core = value.coreAgentTurns || value.core || {};
  // An explicitly empty registry is not a legacy default connection.
  const source = Array.isArray(value.connections) ? value.connections : [{ ...value, id: 'default', name: value.name || 'Default bot' }];
  return { core, connections: source.map(item => normalizeConnection(item, core)) };
}
function request(api, controller, path, init = {}) { return api(path, { ...init, signal: controller.signal, headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers || {}) } }); }

export function mountSettings({ sharedActions, section, primary, overflow = null, agents = [], api, confirm, navigate, setDraft, navigateSection }) {
  if (section === 'bots') section = 'configuration';
  if (!settingsSections.some(item => item.id === section)) return;
  const startNew = section === 'configuration' && createOnConfiguration;
  if (section === 'configuration') createOnConfiguration = false;
  const panel = el('section', { className: 'setting-section', 'aria-label': 'Switchboard bots' });
  const inventory = el('section', { className: 'settings-overflow-content memory-saved', 'aria-label': 'Bot connections' });
  if (![confirm, navigate, setDraft, navigateSection].every(value => typeof value === 'function')) {
    primary.replace(panel);
    panel.append(el('h2', { text: 'Switchboard settings unavailable' }), el('p', { className: 'settings-request-error', role: 'alert', text: 'This Switchboard editor needs the updated Burrow Settings host. Update Burrow UI and Switchboard together. Existing bots continue running.' }));
    return () => panel.remove();
  }
  primary.replace(overflow ? panel : [inventory, panel]);
  if (overflow) overflow.replace(inventory);
  const controller = new AbortController();
  let mounted = true, loading = false, busy = false, confirming = false, aggregate = null, editor = null;
  let feedback = '', failed = '', stateRevision = 0, editRevision = 0, saveControl = null, discardControl = null, dirtyControl = null, currentForm = null;
  const pendingAgents = new Map();
  const connection = () => aggregate?.connections.find(item => item.id === selectedConnectionId) || aggregate?.connections[0] || null;
  const pathFor = state => `/connections/${encodeURIComponent(state.id)}`;
  const enabledAgent = id => agents.some(item => item.id === id && item.enabled !== false);
  const agentName = id => agents.find(item => item.id === id)?.name || id || 'No goblin';
  const responderName = id => `${agentName(id)}${enabledAgent(id) ? '' : ' (unavailable)'}`;
  const draftValues = draft => draft.kind === 'chat' ? [draft.agentId] : [draft.name, draft.transport, draft.agentId, draft.enabled, draft.token];
  const dirty = () => Boolean(editor && JSON.stringify(draftValues(editor)) !== editor.baseline);
  function botDraft(state = null) {
    const draft = { kind: state ? 'bot' : 'new', connectionId: state?.id, name: state?.name || '', transport: state?.transportType || 'telegram', agentId: state?.agentId || '', originalAgentId: state?.agentId || '', enabled: state?.enabled ?? true, token: '' };
    draft.baseline = JSON.stringify(draftValues(draft)); return draft;
  }
  function chatDraft(state, item) {
    const draft = { kind: 'chat', connectionId: state.id, id: item.id, agentId: inherited(item) && state.agentId ? DEFAULT_AGENT : item.agentId || '' };
    draft.baseline = JSON.stringify(draftValues(draft)); return draft;
  }
  function publish() {
    if (!mounted) return;
    if (discardControl) discardControl.disabled = busy || confirming || !dirty();
    if (saveControl) saveControl.disabled = busy || confirming || !dirty() || Boolean(editor?.orphaned);
    if (dirtyControl) {
      const chatSaving = editor?.kind === 'chat' && editor.saving && busy;
      dirtyControl.textContent = chatSaving ? 'Saving…' : dirty() ? 'Unsaved changes' : '';
      dirtyControl.hidden = !dirty() && !chatSaving;
    }
    setDraft({ dirty: dirty(), busy: busy || confirming, save: saveEditor, discard: discardDraft });
  }
  function update(draft, key, value) { if (busy || !mounted || editor !== draft) return; draft[key] = value; editRevision++; publish(); }
  function discardDraft() {
    if (!mounted || busy || confirming) return;
    if (editor?.kind === 'new') editor = botDraft();
    else if (editor) {
      const state = aggregate?.connections.find(item => item.id === editor.connectionId);
      const item = state?.mappings.find(item => item.id === editor.id);
      editor = state ? editor.kind === 'chat' && item ? chatDraft(state, item) : botDraft(state) : botDraft();
    }
    failed = ''; feedback = ''; render();
  }
  function transition(proceed) {
    if (!mounted || busy || confirming) return;
    navigate(() => { if (mounted && !busy) { editor = null; editRevision++; failed = ''; feedback = ''; proceed(); render(); focus('editor-heading'); } });
  }
  function selectBot(id) {
    if (!aggregate?.connections.some(item => item.id === id)) return;
    if (selectedConnectionId === id && (section !== 'configuration' || editor?.kind === 'bot')) return;
    transition(() => { selectedConnectionId = id; if (section === 'configuration') editor = botDraft(connection()); });
  }
  function cancelEdit() { transition(() => { editor = botDraft(connection()); }); }
  function focus(key, options) { [...panel.querySelectorAll('[data-focus]'), ...inventory.querySelectorAll('[data-focus]')].find(node => node.getAttribute('data-focus') === key)?.focus(options); }
  function button(text, handler, attrs = {}) {
    const node = el('button', { type: 'button', className: 'secondary', text, ...attrs }); node.disabled = busy || confirming || Object.hasOwn(attrs, 'disabled');
    node.addEventListener('click', () => { if (mounted && !busy && !confirming) handler(); }); return node;
  }
  function field(title, control, help = '') { return el('label', { className: 'field' }, document.createTextNode(title), control, ...(help ? [el('small', { className: 'settings-help', text: help })] : [])); }
  function input(attrs, value, onInput) {
    const node = el('input', attrs); node.value = value; node.disabled = busy || confirming;
    node.addEventListener('input', () => onInput(node.value)); return node;
  }
  function agentSelect(selected, first, onChange, attrs = {}) {
    const options = [...first, ...agents.filter(item => item.enabled !== false).map(item => ({ id: item.id, name: item.name || item.id }))];
    if (selected && !options.some(item => item.id === selected)) options.push({ id: selected, name: `${agentName(selected)} (unavailable)`, disabled: true });
    const node = el('select', attrs, ...options.map(item => { const option = el('option', { value: item.id, text: item.name }); option.disabled = item.disabled === true; return option; }));
    node.value = selected; node.disabled = busy || confirming;
    node.addEventListener('change', () => { node.setCustomValidity(''); onChange(node.value); }); return node;
  }
  function feedbackNode() {
    return failed ? el('p', { className: 'settings-request-error', role: 'alert', text: failed }) : feedback ? el('p', { className: 'settings-help', role: 'status', text: feedback }) : null;
  }
  function applyState(result, preferred = selectedConnectionId) {
    aggregate = result;
    selectedConnectionId = result.connections.some(item => item.id === preferred) ? preferred : result.connections[0]?.id || 'default';
    if (editor && editor.kind !== 'new') {
      const state = result.connections.find(item => item.id === editor.connectionId);
      const item = state?.mappings.find(item => item.id === editor.id);
      editor.orphaned = !state || (editor.kind === 'chat' && !item);
      if (!editor.orphaned) {
        // Rebase only untouched fields on the latest accepted state. Keep the
        // draft object: unchanged polls must not disconnect existing handlers.
        const accepted = editor.kind === 'chat' ? chatDraft(state, item) : botDraft(state);
        const before = JSON.parse(editor.baseline);
        const keys = editor.kind === 'chat' ? ['agentId'] : ['name', 'transport', 'agentId', 'enabled', 'token'];
        keys.forEach((key, i) => { if (editor[key] === before[i]) editor[key] = accepted[key]; });
        editor.baseline = accepted.baseline;
        if (editor.kind === 'bot') editor.originalAgentId = accepted.originalAgentId;
      }
    }
    const pending = new Set(result.connections.flatMap(state => state.pending.map(item => `${state.id}:${item.id}`)));
    for (const key of pendingAgents.keys()) if (!pending.has(key)) pendingAgents.delete(key);
  }
  function selectingText() {
    const selection = document.getSelection?.();
    if (!selection || selection.isCollapsed) return false;
    for (let node = selection.anchorNode; node; node = node.parentNode) if (node === panel || node === inventory) return true;
    return false;
  }
  const interacting = () => dirty() || confirming || selectingText() || ['INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY'].includes(document.activeElement?.tagName);
  async function load({ quiet = false, initial = false } = {}) {
    if (loading || busy || confirming || !mounted) return;
    loading = true; const revision = stateRevision, editAtStart = editRevision, focusAtStart = document.activeElement;
    let deferredForInteraction = false;
    if (!quiet) { failed = ''; feedback = ''; if (!aggregate) render(); else updateRefresh(); }
    const newInteraction = () => (editRevision !== editAtStart || document.activeElement !== focusAtStart) && ['INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY'].includes(document.activeElement?.tagName);
    let changed = false;
    try {
      const result = normalize(await request(api, controller, '/configuration'));
      if (!mounted || revision !== stateRevision || (quiet && interacting()) || (deferredForInteraction = newInteraction())) return;
      changed = JSON.stringify(result) !== JSON.stringify(aggregate) || Boolean(failed);
      failed = ''; applyState(result);
      if (section === 'configuration' && !editor) { editor = startNew ? botDraft() : botDraft(connection()); }
      if (!quiet && !initial) feedback = 'Up to date.';
    } catch (error) {
      if (!mounted || controller.signal.aborted || revision !== stateRevision || (quiet && interacting())) return;
      failed = `Could not refresh bots. ${message(error, 'Try again.')}`;
      deferredForInteraction = newInteraction();
      // Surface the failure without detaching the control currently being used.
      if (deferredForInteraction) panel.append(feedbackNode()); else changed = true;
    } finally { loading = false; if (mounted && !deferredForInteraction && (changed || (!quiet && editRevision === editAtStart))) render(); else if (mounted) updateRefresh(); }
  }
  function updateRefresh() {
    const refresh = [...panel.querySelectorAll('[data-focus]')].find(node => node.getAttribute('data-focus') === 'refresh');
    if (!refresh) return;
    refresh.textContent = loading ? 'Refreshing…' : 'Refresh';
    refresh.setAttribute('aria-disabled', String(loading || busy || confirming));
    refresh.disabled = busy || confirming;
  }
  async function mutate(path, init, success, { after, onFailure, focusKey = 'editor-heading' } = {}) {
    if (busy || !mounted || editor?.orphaned) return false;
    stateRevision++; busy = true; failed = ''; feedback = ''; render();
    try {
      const result = normalize(await request(api, controller, path, init));
      if (!mounted) return false;
      applyState(result); after?.(result); feedback = typeof success === 'function' ? success(result) : success; return true;
    } catch (error) {
      if (mounted && !controller.signal.aborted) {
        failed = message(error, 'The change could not be saved. Your edits are still here.');
        onFailure?.(failed);
      }
      return false;
    } finally { busy = false; if (mounted) { render(); focus(focusKey); } }
  }
  const json = (method, body) => ({ method, body: JSON.stringify(body) });
  async function saveEditor() {
    if (!mounted || busy || confirming || editor?.orphaned || !editor) return false;
    if (!dirty()) return true;
    if (editor.kind !== 'chat' && !currentForm?.reportValidity()) { failed = 'Complete the required fields before saving.'; currentForm.append(feedbackNode()); return false; }
    const draft = editor;
    const state = aggregate.connections.find(item => item.id === draft.connectionId);
    if (draft.kind === 'chat') {
      const item = state?.mappings.find(item => item.id === draft.id);
      if (!item || (draft.agentId === DEFAULT_AGENT ? !enabledAgent(state.agentId) : !enabledAgent(draft.agentId))) { draft.saveError = failed = 'Choose an enabled goblin.'; render(); return false; }
      draft.saveError = ''; draft.saving = true;
      try {
        return await mutate(`${pathFor(state)}/mappings/${encodeURIComponent(item.id)}`, json('PUT', { agentId: draft.agentId === DEFAULT_AGENT ? null : draft.agentId, enabled: item.enabled !== false }), `${label(item)} saved.`, {
          after: () => { const current = aggregate.connections.find(c => c.id === draft.connectionId); const saved = current?.mappings.find(m => m.id === draft.id); editor = saved ? chatDraft(current, saved) : botDraft(current); },
          onFailure: error => { draft.saveError = failed = `Could not save chat. ${error}`; },
          focusKey: 'chat-responder',
        });
      } finally { draft.saving = false; }
    }
    const isNew = draft.kind === 'new';
    if (!draft.name.trim()) { failed = 'Enter a bot name.'; render(); return false; }
    const previousIds = aggregate.connections.map(item => item.id);
    const body = { name: draft.name.trim(), enabled: draft.enabled, ...(isNew || draft.agentId !== draft.originalAgentId ? { agentId: draft.agentId || null } : {}), ...(draft.token.trim() ? { token: draft.token.trim() } : {}), ...(isNew ? { transport: draft.transport } : {}) };
    return mutate(isNew ? '/connections' : pathFor(state), json(isNew ? 'POST' : 'PUT', body), isNew ? 'Bot connected. Open Pending admissions to allow its chats.' : 'Bot saved.', { after: result => {
      if (isNew) selectedConnectionId = result.connections.find(item => !previousIds.includes(item.id))?.id || selectedConnectionId;
      editor = botDraft(connection());
    } });
  }
  async function confirmed(options, action) {
    if (!mounted || busy || confirming) return;
    const revision = stateRevision;
    confirming = true; publish();
    let accepted = false;
    try { accepted = await confirm(options); }
    finally { confirming = false; if (mounted) publish(); }
    if (accepted && mounted && !busy && revision === stateRevision) action();
  }
  function destructive(options, action, connectionId, mappingId) {
    // Resolve labels and identities AFTER a guard Save/Discard, not from the
    // pre-save closure. A removed item cannot be rebound to another bot.
    navigate(() => {
      if (!mounted) return;
      const state = aggregate.connections.find(c => c.id === connectionId);
      const item = mappingId ? state?.mappings.find(m => m.id === mappingId) : null;
      if (!state || (mappingId && !item)) { failed = 'This item was removed. Refresh to continue.'; render(); return; }
      void confirmed(options(state, item), () => action(state, item));
    });
  }
  function status(state) {
    if (!state.tokenConfigured) return { text: 'Needs token', tone: 'warn' };
    if (!state.enabled) return { text: 'Paused', tone: '' };
    if (!state.core.available) return { text: 'Burrow unavailable', tone: 'warn' };
    if (state.transport.error || ['degraded', 'error', 'failed'].includes(state.transport.health)) return { text: 'Connection problem', tone: 'warn' };
    return state.transport.health === 'healthy' ? { text: 'Connected', tone: 'ok' } : { text: 'Connecting', tone: 'warn' };
  }
  function responder(state) {
    if (state.agentId) return enabledAgent(state.agentId) ? `${agentName(state.agentId)} answers` : `${agentName(state.agentId)} is unavailable`;
    const ids = [...new Set(state.mappings.filter(item => item.enabled !== false && item.agentId).map(item => item.agentId))];
    return ids.length ? `${ids.map(responderName).join(', ')} · set per chat` : 'Choose who answers';
  }
  function stateNode(state) { const value = status(state); return el('span', { className: `settings-status ${value.tone}`, text: value.text }); }
  function editorActions(draft, cancel) {
    discardControl = button('Discard', () => { if (editor === draft) discardDraft(); });
    saveControl = el('button', { type: 'submit', className: 'primary', text: busy ? 'Saving…' : 'Save changes' });
    return el('div', { className: 'setting-actions memory-connection-actions' }, button('Cancel', cancel), ...(sharedActions === true ? [] : [discardControl, saveControl]));
  }
  function renderBotForm(state) {
    const draft = editor, isNew = draft.kind === 'new';
    const provider = el('select', { 'aria-label': 'Messaging app' }, el('option', { value: 'telegram', text: 'Telegram' }), el('option', { value: 'discord', text: 'Discord' }));
    provider.value = draft.transport; provider.disabled = busy;
    provider.addEventListener('change', () => { update(draft, 'transport', provider.value); render(); focus('editor-heading'); });
    const name = input({ id: 'switchboard-name', required: 'required', maxlength: '80', placeholder: 'e.g. Hatchet on Telegram' }, draft.name, value => update(draft, 'name', value));
    const assigned = agentSelect(draft.agentId, [{ id: '', name: 'Choose when approving a chat' }], value => update(draft, 'agentId', value), { 'aria-label': 'Who answers new chats' });
    const token = input({ id: 'switchboard-token', type: 'password', autocomplete: 'new-password', maxlength: '4096', ...(isNew || (!state.tokenConfigured && draft.enabled) ? { required: 'required' } : {}), placeholder: isNew ? `Paste ${transportName(draft.transport)} bot token` : 'Leave blank to keep the saved token' }, draft.token, value => update(draft, 'token', value));
    const enabled = el('input', { type: 'checkbox', 'aria-label': 'Receive messages' }); enabled.checked = draft.enabled; enabled.disabled = busy;
    enabled.addEventListener('change', () => { update(draft, 'enabled', enabled.checked); token.required = isNew || (!state.tokenConfigured && enabled.checked); });
    const tokenHelp = el('p', { className: 'settings-help' });
    if (isNew || !state.tokenConfigured) {
      if (draft.transport === 'telegram') tokenHelp.append(document.createTextNode('Create a Telegram bot with '), el('a', { href: 'https://t.me/BotFather', target: '_blank', rel: 'noopener noreferrer', text: 'BotFather' }), document.createTextNode(', then paste its token here.'));
      else tokenHelp.append(document.createTextNode('Get the token in the '), el('a', { href: 'https://discord.com/developers/applications', target: '_blank', rel: 'noopener noreferrer', text: 'Discord Developer Portal' }), document.createTextNode('. Enable Message Content Intent and invite the bot with permission to view channels, send messages, read message history and send messages in threads.'));
    } else tokenHelp.textContent = 'Leave blank to keep the saved token. Use Add bot for a different bot.';
    const credentials = isNew || !state.tokenConfigured ? el('div', {}, field('Bot token', token), tokenHelp) : el('details', { className: 'settings-disclosure' }, el('summary', { text: 'Replace bot token' }), field('Replace token (optional)', token), tokenHelp);
    if (draft.token) credentials.open = true;
    dirtyControl = el('p', { className: 'settings-status', role: 'status' });
    currentForm = el('form', { className: 'settings-form', 'aria-label': isNew ? 'Add bot' : 'Edit bot' },
      ...(isNew ? [field('Messaging app', provider)] : [el('p', { className: 'settings-description', text: `${transportName(state.transportType)}${state.bot.username ? ` · @${String(state.bot.username).replace(/^@/, '')}` : ''} · ${status(state).text} · ${state.transport.health || 'unknown'}` })]),
      el('div', { className: 'field-pair settings-field-pair' }, field('Bot name', name), field('Who answers new chats', assigned)),
      el('label', { className: 'settings-checkbox-row' }, enabled, document.createTextNode('Receive messages')),
      credentials, dirtyControl, ...(feedbackNode() ? [feedbackNode()] : []),
      editorActions(draft, cancelEdit));
    currentForm.addEventListener('submit', event => { event.preventDefault(); if (sharedActions !== true && editor === draft) void saveEditor(); });
    return currentForm;
  }
  function roomType(item, state) {
    if (item.topicId != null) return `${state.transportType === 'discord' ? 'Thread' : 'Topic'} · ${item.topicId}`;
    if (item.chatType === 'direct') return 'Direct message';
    if (state.transportType === 'discord') return item.chatType === 'thread' ? 'Thread' : 'Channel';
    return ['group', 'supergroup'].includes(item.chatType) ? 'Group · all topics included' : item.chatType === 'channel' ? 'Channel' : 'Chat';
  }
  function recordDetails(item) {
    return [['Chat ID', item.chatId || item.channelId], ['Record ID', item.id], ['Goblin ID', item.agentId], ['Session', item.sessionId], ['Topic', item.topicId]]
      .filter(([, value]) => value != null && value !== '')
      .map(([name, value]) => el('p', { className: 'settings-help', text: `${name}: ${value}` }));
  }
  function chatRow(item, state) {
    const key = `chat-${state.id}-${item.id}`;
    const server = state.servers.find(saved => saved.guildId === item.guildId);
    const row = el('article', { className: 'settings-group', 'aria-label': label(item) },
      el('div', { className: 'settings-row' }, el('strong', { text: label(item) }), el('span', { className: 'settings-status', text: mappingAccess(item, state) })),
      el('p', { className: 'settings-help', text: `${roomType(item, state)} · ${item.agentId ? `${enabledAgent(item.agentId) ? `${agentName(item.agentId)} answers` : `${agentName(item.agentId)} is unavailable`}${inherited(item) ? ' · uses bot default' : ''}` : 'No goblin assigned'}` }));
    row.append(...recordDetails(item));
    if (state.transportType === 'discord' && item.inherited === true) row.append(el('p', { className: 'settings-help', text: `Access follows ${server?.name || 'the server'}; changing who answers does not bypass server access.` }));
    row.append(el('div', { className: 'memory-connection-actions' },
      button(item.enabled === false ? 'Resume' : 'Pause', () => void mutate(`${pathFor(state)}/mappings/${encodeURIComponent(item.id)}`, json('PUT', { enabled: item.enabled === false }), `${label(item)} ${item.enabled === false ? 'resumed' : 'paused'}.`, { focusKey: key }), { 'aria-label': `${item.enabled === false ? 'Resume' : 'Pause'} ${label(item)}`, 'data-focus': key }),
      button('Change', () => transition(() => { const current = aggregate.connections.find(c => c.id === state.id); const saved = current?.mappings.find(m => m.id === item.id); if (saved) editor = chatDraft(current, saved); else { editor = botDraft(current); failed = 'This chat was removed. Refresh to continue.'; } }), { 'aria-label': `Change ${label(item)}` })));
    return row;
  }
  function renderChatForm(state, item) {
    const draft = editor;
    const select = agentSelect(draft.agentId, state.agentId ? [{ id: DEFAULT_AGENT, name: `${agentName(state.agentId)} · bot default`, disabled: !enabledAgent(state.agentId) }] : [], value => {
      if (!mounted || busy || confirming || editor !== draft || draft.agentId === value) return;
      const clearNotice = draft.saveError || failed || feedback;
      draft.saveError = ''; failed = ''; feedback = '';
      update(draft, 'agentId', value);
      if (clearNotice) { render(); focus('chat-responder', { preventScroll: true }); }
    }, { 'aria-label': `Who answers in ${label(item)}`, 'data-focus': 'chat-responder', required: 'required' });
    dirtyControl = el('p', { className: 'settings-status', role: 'status' });
    const notice = draft.saveError ? el('p', { className: 'settings-request-error', role: 'alert', text: draft.saveError }) : feedbackNode();
    const refreshError = draft.saveError && failed && failed !== draft.saveError ? feedbackNode() : null;
    currentForm = el('form', { className: 'settings-form', 'aria-label': `Edit ${label(item)}` }, field('Who answers', select), dirtyControl, ...(notice ? [notice] : []), ...(refreshError ? [refreshError] : []), editorActions(draft, () => transition(() => { editor = null; })));
    currentForm.addEventListener('submit', event => { event.preventDefault(); if (sharedActions !== true && editor === draft) void saveEditor(); });
    return [el('h2', { tabindex: '-1', 'data-focus': 'editor-heading', text: label(item) }), el('p', { className: 'settings-description', text: `${state.name} · ${roomType(item, state)}` }), currentForm,
      el('details', { className: 'settings-disclosure' }, el('summary', { text: 'Chat details and removal' }), el('p', { className: 'settings-help', text: `Chat ID: ${item.chatId || item.channelId || 'unknown'}${topic(item)}` }), ...recordDetails({ ...item, chatId: null, channelId: null, topicId: null }), el('div', { className: 'settings-danger-actions' }, button('Remove chat access', () => destructive((state, item) => ({ title: 'Remove chat access?', message: `Remove “${label(item)}” from “${state.name}”? This does not delete the chat or affect other bots. If a parent group or server is allowed, its access still applies. Pause this chat instead to block messages here.`, confirmLabel: 'Remove chat access', tone: 'danger' }), (state, item) => void mutate(`${pathFor(state)}/mappings/${encodeURIComponent(item.id)}`, { method: 'DELETE' }, 'Chat access removed.', { after: () => { editor = null; } }), state.id, item.id), { className: 'danger' })))];
  }
  function pendingRow(item, state) {
    const key = `${state.id}:${item.id}`;
    const selected = pendingAgents.get(key) ?? (enabledAgent(state.agentId) ? DEFAULT_AGENT : '');
    const first = [{ id: '', name: 'Choose a goblin' }, ...(state.agentId ? [{ id: DEFAULT_AGENT, name: `${agentName(state.agentId)} · bot default`, disabled: !enabledAgent(state.agentId) }] : [])];
    const select = agentSelect(selected, first, value => pendingAgents.set(key, value), { 'aria-label': `Who answers in ${label(item)}` });
    return el('article', { className: 'settings-stack', 'aria-label': `Request from ${label(item)}` }, el('strong', { text: label(item) }), el('p', { className: 'settings-help', text: `${roomType(item, state)} · Requested: ${date(item.requestedAt)}` }), ...recordDetails(item), field('Who answers', select),
      el('div', { className: 'memory-connection-actions' }, button('Dismiss', () => void confirmed({ title: 'Dismiss request?', message: `Dismiss the request from “${label(item)}”? A later message can request access again.`, confirmLabel: 'Dismiss' }, () => void mutate(`${pathFor(state)}/pending/${encodeURIComponent(item.id)}/deny`, { method: 'POST' }, `${label(item)} dismissed.`))),
        button('Allow chat', () => {
          if (!select.value || (select.value === DEFAULT_AGENT ? !enabledAgent(state.agentId) : !enabledAgent(select.value))) { select.setCustomValidity('Choose an enabled goblin.'); select.reportValidity(); return; }
          pendingAgents.set(key, select.value);
          void mutate(`${pathFor(state)}/pending/${encodeURIComponent(item.id)}/approve`, json('POST', select.value === DEFAULT_AGENT ? {} : { agentId: select.value }), `${label(item)} allowed.`);
        })));
  }
  function serverRow(server, approved, state) {
    const name = server.name || server.guildId;
    const toggle = button(!approved ? 'Allow server' : server.enabled === false ? 'Resume' : 'Pause', () => void mutate(`${pathFor(state)}/servers/${encodeURIComponent(server.guildId)}`, json('PUT', { enabled: !approved || server.enabled === false }), `${name} ${!approved ? 'allowed' : server.enabled === false ? 'resumed' : 'paused'}.`), { 'aria-label': `${!approved ? 'Allow' : server.enabled === false ? 'Resume' : 'Pause'} ${name}` });
    toggle.disabled = busy || ((!approved || server.enabled === false) && !enabledAgent(state.agentId));
    const row = el('article', { className: 'settings-group', 'aria-label': name }, el('div', { className: 'settings-row' }, el('strong', { text: name }), el('span', { className: 'settings-status', text: !approved ? 'Waiting for approval' : server.enabled === false ? 'Paused' : 'Allowed' })), el('p', { className: 'settings-help', text: state.agentId ? `${agentName(state.agentId)} answers · bot default` : 'Choose who answers new chats and Save changes before allowing this server.' }));
    const actions = el('div', { className: 'memory-connection-actions' }, toggle);
    if (approved) actions.append(button('Revoke', () => void confirmed({ title: 'Revoke server access?', message: `Revoke “${name}”? This removes inherited access to its channels and threads. Explicit chat exceptions still apply.`, confirmLabel: 'Revoke', tone: 'danger' }, () => void mutate(`${pathFor(state)}/servers/${encodeURIComponent(server.guildId)}`, { method: 'DELETE' }, `${name} access revoked.`)), { 'aria-label': `Revoke ${name}`, className: 'danger' }));
    row.append(actions); return row;
  }
  function accessSections(state) {
    const parts = [];
    if (section === 'pending-admissions') parts.push(el('p', { className: 'settings-help', text: 'Up to 100 pending chat requests are kept. New requests can displace earlier ones.' + (state.transportType === 'discord' ? ' Discovery keeps up to 250 observed servers.' : '') + ' Older requests can reappear with new activity. Approved access is separate.' }));
    if (!state.agentId && state.mappings.some(item => item.agentId)) parts.push(el('p', { className: 'settings-help', text: 'Existing chats keep their own assignments. Choose who answers when allowing a new chat.' }));
    if (section === 'pending-admissions' && state.pending.length) parts.push(el('section', { className: 'settings-group', 'aria-label': 'Waiting for approval' }, el('h3', { text: 'Waiting for approval' }), el('div', { className: 'settings-stack' }, ...state.pending.map(item => pendingRow(item, state)))));
    if (state.transportType === 'discord') {
      const servers = section === 'pending-admissions' ? state.pendingServers.filter(item => !state.servers.some(saved => saved.guildId === item.guildId)) : state.servers;
      parts.push(el('section', { className: 'settings-group', 'aria-label': section === 'pending-admissions' ? 'Pending servers' : 'Allowed servers' }, el('h3', { text: 'Servers' }), ...servers.map(item => serverRow(item, state.servers.some(saved => saved.guildId === item.guildId), state)), ...(!servers.length ? [el('p', { className: 'settings-empty', text: section === 'pending-admissions' ? 'Invite the bot to a Discord server, then allow it here.' : 'No servers allowed. Open Pending admissions to allow an observed server.' })] : [])));
    }
    if (section === 'pending-admissions') {
      if (!state.pending.length) parts.push(el('p', { className: 'settings-empty', text: 'No chats are waiting for approval for this bot.' }));
      return parts;
    }
    const main = state.transportType === 'telegram' ? state.mappings.filter(item => item.topicId == null) : state.mappings.filter(item => item.chatType === 'direct');
    parts.push(el('section', { className: 'settings-group', 'aria-label': 'Allowed chats' }, el('h3', { text: state.transportType === 'discord' ? 'Direct messages' : 'Chats' }), ...main.map(item => chatRow(item, state)), ...(!main.length ? [el('p', { className: 'settings-empty', text: 'No approved chats. Send this bot a message, then open Pending admissions to allow the request.' })] : [])));
    const exceptions = state.mappings.filter(item => !main.includes(item));
    if (exceptions.length) parts.push(el('details', { className: 'settings-disclosure' }, el('summary', { text: `${state.transportType === 'discord' ? 'Channel and thread' : 'Topic'} exceptions (${exceptions.length})` }), el('p', { className: 'settings-help', text: 'Chat-specific settings take priority over group or server access.' }), ...exceptions.map(item => chatRow(item, state))));
    return parts;
  }
  function renderEditor() {
    if (!editor) editor = botDraft();
    if (editor.orphaned) { panel.replaceChildren(el('h2', { text: 'This item was removed', tabindex: '-1', 'data-focus': 'editor-heading' }), el('p', { className: 'settings-request-error', role: 'alert', text: 'Your unsaved edits cannot be applied because the original bot or chat no longer exists.' }), button('Discard edits', discardDraft)); return; }
    const state = aggregate.connections.find(item => item.id === editor.connectionId);
    if (state?.removalPending) {
      panel.replaceChildren(el('h2', { tabindex: '-1', 'data-focus': 'editor-heading', text: state.name }),
        el('p', { role: 'status', text: state.removalPhase === 'protected' ? 'Removal pending. This bot is stopped. Unresolved deliveries or commands are protected; retrying will not discard them.' : 'Removal pending. This bot is stopped. Retry to finish cleanup.' }),
        button('Retry removal', () => void removeBot(state)));
      return;
    }
    if (editor.kind === 'chat') { panel.replaceChildren(...renderChatForm(state, state.mappings.find(item => item.id === editor.id))); return; }
    panel.replaceChildren(el('h2', { tabindex: '-1', 'data-focus': 'editor-heading', text: editor.kind === 'new' ? 'Add bot' : state.name }), renderBotForm(state));
    if (state) {
      if (state.agentId && !enabledAgent(state.agentId)) panel.append(el('p', { className: 'settings-request-error', role: 'alert', text: `${agentName(state.agentId)} is unavailable. Custom chat assignments are unchanged.` }));
      if (state.unconfirmedCommandReplies) panel.append(el('p', { className: 'settings-help', text: `Private command replies not confirmed in recent history: ${state.unconfirmedCommandReplies}. Check the session before repeating a command. Replies are not resent.` }));
      if (state.transport.error) panel.append(el('p', { className: 'settings-request-error', role: 'alert', text: message(new Error(state.transport.error), 'Connection problem.') }));
      panel.append(el('details', { className: 'settings-disclosure' }, el('summary', { text: 'Remove bot or clear token' }), el('div', { className: 'settings-danger-actions' },
        button('Clear saved token', () => destructive(state => ({ title: 'Clear saved token?', message: `Clear the token for “${state.name}”? This stops new messages, but keeps its chats and assignments.`, confirmLabel: 'Clear token', tone: 'danger' }), state => void mutate(`${pathFor(state)}/token/clear`, { method: 'POST' }, 'Token cleared. Chats and assignments kept.', { after: () => { editor = botDraft(connection()); } }), state.id), { className: 'danger', ...(!state.tokenConfigured ? { disabled: 'disabled' } : {}) }),
        button('Remove bot', () => destructive(state => ({ title: 'Remove bot?', message: `Remove “${state.name}” and its Switchboard token, access and routing settings? This does not delete Telegram/Discord chats or Burrow conversations. Other bots are not affected.`, confirmLabel: 'Remove bot', tone: 'danger' }), state => void removeBot(state), state.id), { className: 'danger' }))));
    }
  }
  function removeBot(state) {
    const pending = result => result.connections.find(item => item.id === state.id && item.removalPending);
    return mutate(pathFor(state), { method: 'DELETE' }, result => pending(result) ? `${state.name}: removal pending.` : `${state.name} removed.`,
      { after: result => { editor = botDraft(pending(result)); } });
  }
  function renderInventory() {
    const add = button('Add bot', () => {
      if (section === 'configuration') transition(() => { editor = botDraft(); });
      else navigateSection('configuration', () => { if (mounted) createOnConfiguration = true; });
    }, { 'data-focus': 'add-bot' });
    const list = el('div', { className: 'memory-connection-list' });
    for (const state of aggregate.connections) {
      const selected = editor?.kind !== 'new' && selectedConnectionId === state.id;
      const select = button('', () => selectBot(state.id), {
        className: 'memory-connection-select',
        'aria-label': `Manage ${state.name}`,
        'aria-pressed': String(selected),
        'data-focus': `bot:${state.id}`,
      });
      select.append(el('strong', { text: state.name }), el('small', { text: transportName(state.transportType) }));
      list.append(el('div', { className: `memory-connection settings-inventory-card grouped${selected ? ' active' : ''}` }, select));
    }
    if (!aggregate.connections.length) list.append(el('p', { className: 'settings-empty', text: 'No bots connected.' }));
    inventory.replaceChildren(el('div', { className: 'setting-actions' }, add), list);
  }
  function renderWorkspace() {
    if (editor?.orphaned) { renderEditor(); return; }
    if (section === 'configuration') { renderEditor(); return; }
    const state = connection();
    if (!state) { panel.replaceChildren(el('h2', { text: settingsSections.find(item => item.id === section).label }), el('p', { className: 'settings-empty', text: 'No bot connections. Use Add bot to configure one.' })); return; }
    if (section === 'chat-mappings' && editor?.kind === 'chat') {
      const item = state.mappings.find(item => item.id === editor.id);
      if (item) { panel.replaceChildren(...renderChatForm(state, item)); return; }
      editor = null;
    }
    panel.replaceChildren(el('h2', { text: settingsSections.find(item => item.id === section).label, tabindex: '-1', 'data-focus': 'editor-heading' }),
      el('p', { className: 'settings-description', text: state.name }), ...accessSections(state));
  }
  function render() {
    if (!mounted) return;
    saveControl = discardControl = dirtyControl = currentForm = null;
    if (!aggregate) { panel.replaceChildren(el('h2', { text: settingsSections.find(item => item.id === section).label }), ...(failed ? [feedbackNode(), button('Retry', () => void load())] : [el('p', { className: 'settings-empty', role: 'status', text: 'Loading bots…' })])); publish(); return; }
    const focused = document.activeElement?.getAttribute?.('data-focus');
    const scrollPositions = [
      inventory.closest('.settings-prototype-overflow'),
      panel.closest('.settings-prototype-configuration'),
    ].filter(Boolean).map(pane => [pane, pane.scrollTop]);
    renderWorkspace();
    renderInventory();
    const refresh = button(loading ? 'Refreshing…' : 'Refresh', () => void load(), { 'data-focus': 'refresh' });
    refresh.setAttribute('aria-disabled', String(loading || busy || confirming));
    const [heading, ...contents] = [...panel.children];
    panel.replaceChildren(heading, el('div', { className: 'setting-actions memory-connection-actions' }, refresh), ...contents);
    if (section !== 'configuration' && feedbackNode()) panel.append(feedbackNode());
    publish();
    if (focused) focus(focused, { preventScroll: true });
    for (const [pane, scrollTop] of scrollPositions) pane.scrollTop = scrollTop;
  }
  const timer = setInterval(() => { if (mounted && !busy && !loading && !document.hidden && !interacting()) void load({ quiet: true }); }, 10_000);
  timer.unref?.();
  void load({ initial: true });
  return () => { mounted = false; controller.abort(); clearInterval(timer); setDraft(null); editor = null; pendingAgents.clear(); panel.remove(); inventory.remove(); };
}



