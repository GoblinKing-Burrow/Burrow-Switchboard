// Shared visibility is context, not a wake-up or an A2A request. Only approved,
// enabled group/topic routes call this store; private chats never enter it.
const KEY = 'telegram-room-history';
const MAX_ROOMS = 100;
const MAX_MESSAGES = 50;
const MAX_TEXT = 4000;
const MAX_BYTES = 512_000;
const MAX_CONTEXT = 16_000;
// Context stores descriptive text only, never image bytes or Telegram file URLs.
function visibleText(message) {
  const text = typeof message?.text === 'string' ? message.text : typeof message?.caption === 'string' ? message.caption : '';
  return text.trim() ? text : (message?.photo?.length ? '[Image attached]' : message?.document ? '[Document attached]' : '');
}
function boundedText(text, limit = MAX_TEXT) {
  const value = text.slice(0, limit);
  const last = value.charCodeAt(value.length - 1);
  return (last >= 0xD800 && last <= 0xDBFF ? value.slice(0, -1) : value).toWellFormed();
}
const roomKey = (chatId, topicId) => JSON.stringify([String(chatId), topicId == null ? null : String(topicId)]);
export const isRoom = mapping => ['group', 'supergroup'].includes(mapping.chatType);
export function telegramSpeaker(sender = {}) {
  return {
    id: sender.id == null ? null : String(sender.id),
    name: String([sender.first_name, sender.last_name].filter(Boolean).join(' ') || sender.title || sender.username || sender.id || 'Telegram user').slice(0, 180),
    username: sender.username ? String(sender.username).slice(0, 180) : null,
    kind: sender.is_bot ? 'bot' : 'human',
  };
}
export function quotedReply(message) {
  const reply = message.reply_to_message;
  if (!reply) return null;
  const text = reply.text || reply.caption || message.quote?.text || visibleText(reply);
  if (typeof text !== 'string' || !text.trim()) return null;
  return { messageId: reply.message_id ?? null, speaker: telegramSpeaker(reply.sender_chat || reply.from), text: boundedText(text), ...(message.quote?.text ? { quotedExcerpt: boundedText(message.quote.text) } : {}) };
}
// Timestamps order basic-group events across connections. Equal-second IDs
// remain ordered only inside their own namespace; connection order is merely
// deterministic, not an assertion about cross-bot chronology.
function basicOrder(a, b) {
  return Date.parse(a.at) - Date.parse(b.at)
    || String(a.connectionId || '').localeCompare(String(b.connectionId || ''))
    || a.messageId - b.messageId;
}
export function createRoomHistory({ settings, clock = Date.now }) {
  let queue = Promise.resolve();
  const serialize = operation => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => {});
    return result;
  };
  async function rooms() { return await settings.get(KEY, []); }
  return Object.freeze({
    // Basic-group IDs are local to a bot connection. Pass connectionId for
    // observer-aware storage; confirmedSend marks an API send known to succeed.
    record: (mapping, message, speaker, observation = {}) => serialize(async () => {
      const text = visibleText(message);
      if (!isRoom(mapping) || !Number.isSafeInteger(message.message_id) || !text.trim()) return;
      const key = roomKey(mapping.chatId, mapping.topicId);
      const list = await rooms();
      let room = list.find(item => item.key === key);
      if (!room) { room = { key, messages: [] }; list.push(room); }
      const basicScoped = mapping.chatType === 'group' && observation.connectionId != null;
      const connectionId = basicScoped ? String(observation.connectionId) : null;
      // Old confirmed-send rows already carry the authoritative connection in
      // their bot speaker. Recover that provenance, never guess human ownership.
      if (basicScoped) room.messages = room.messages.map(item => !item.connectionId && item.speaker?.kind === 'bot' && item.speaker.connectionId
        ? { ...item, connectionId: item.speaker.connectionId, confirmedSend: true } : item);
      const existing = basicScoped && room.messages.find(item => item.connectionId === connectionId && item.messageId === message.message_id);
      if (existing) {
        // A bot may observe its own send after recording the successful send.
        if (observation.confirmedSend === true) existing.confirmedSend = true;
        await settings.set(KEY, list);
        return;
      }
      // Preserve the old globally shared-ID contract for supergroups and
      // callers using the legacy, unscoped API.
      if (!basicScoped && room.messages.some(item => item.messageId === message.message_id && !item.connectionId)) return;
      room.messages.push({ messageId: message.message_id, ...(connectionId ? { connectionId } : {}), ...(basicScoped && observation.confirmedSend === true ? { confirmedSend: true } : {}), at: message.date ? new Date(message.date * 1000).toISOString() : new Date(clock()).toISOString(), speaker, text: boundedText(text), ...(message.reply_to_message?.message_id != null ? { replyToMessageId: message.reply_to_message.message_id } : {}) });
      if (mapping.chatType !== 'group') room.messages.sort((a, b) => a.messageId - b.messageId);
      else room.messages.sort(basicOrder);
      room.messages = room.messages.slice(-MAX_MESSAGES);
      // Recency is ingestion order across rooms, Telegram order within a room.
      const ordered = [...list.filter(item => item !== room), room].slice(-MAX_ROOMS);
      while (Buffer.byteLength(JSON.stringify(ordered)) > MAX_BYTES) {
        if (ordered[0].messages.length > 1) ordered[0].messages.shift();
        else ordered.shift();
      }
      await settings.set(KEY, ordered);
    }),
    // For basic groups pass the current message object plus connectionId.
    // Local ID fences apply only within that connection; other connections
    // are visible only for explicitly confirmed bot sends.
    context: (mapping, currentMessageOrLegacyId, observation = {}) => serialize(async () => {
      if (!isRoom(mapping)) return [];
      const room = (await rooms()).find(item => item.key === roomKey(mapping.chatId, mapping.topicId));
      const scoped = mapping.chatType === 'group' && observation.connectionId != null && typeof currentMessageOrLegacyId === 'object';
      const connectionId = scoped ? String(observation.connectionId) : null;
      const currentId = typeof currentMessageOrLegacyId === 'object' ? currentMessageOrLegacyId?.message_id : currentMessageOrLegacyId;
      const current = scoped ? room?.messages.find(item => item.connectionId === connectionId && item.messageId === currentId) : null;
      const suppliedAt = scoped && currentMessageOrLegacyId?.date ? new Date(currentMessageOrLegacyId.date * 1000).toISOString() : null;
      const fenceAt = current ? Date.parse(current.at) : suppliedAt ? Date.parse(suppliedAt) : null;
      // A reset ID fences only this observer. Foreign sends use the persisted
      // reset timestamp; absent legacy reset time, omit ambiguous peer history.
      const selected = [];
      let size = 2; // JSON array brackets.
      const available = scoped ? (room?.messages || []).filter(message => {
        if (!message.connectionId) return false; // ownership of legacy rows is unknowable.
        const own = message.connectionId === connectionId;
        if (!own && message.confirmedSend !== true) return false;
        if (own && Number.isSafeInteger(currentId) && message.messageId >= currentId) return false;
        if (own && Number.isSafeInteger(observation.historyAfter) && message.messageId <= observation.historyAfter) return false;
        if (!own && Number.isSafeInteger(observation.historyAfter) && (!Number.isFinite(Date.parse(observation.historyAfterAt)) || Date.parse(message.at) <= Date.parse(observation.historyAfterAt))) return false;
        // Foreign namespaces have no shared ordering within one provider second.
        // Conservatively omit ties instead of leaking an ahead-of-current send.
        if (!own && (!Number.isFinite(fenceAt) || Date.parse(message.at) >= fenceAt)) return false;
        if (fenceAt != null && Date.parse(message.at) > fenceAt) return false;
        return true;
      }).sort(basicOrder) : [...(room?.messages || [])].filter(message => {
        // Never include the current message, or a later update from a faster bot.
        return !(Number.isSafeInteger(currentId) && message.messageId >= currentId);
      });
      for (const message of [...available].reverse()) {
        const { sequence, connectionId: storedConnectionId, confirmedSend, ...visible } = message;
        const bytes = Buffer.byteLength(JSON.stringify(visible));
        if (size + bytes + (selected.length ? 1 : 0) > MAX_CONTEXT) break;
        size += bytes + (selected.length ? 1 : 0); selected.unshift(visible);
      }
      return selected;
    }),
  });
}
