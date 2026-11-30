import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoomHistory, quotedReply } from '../server/room-history.mjs';
function fixture() {
  const data = new Map();
  const settings = { get: async (key, fallback) => structuredClone(data.get(key) ?? fallback), set: async (key, value) => data.set(key, structuredClone(value)) };
  return { data, history: createRoomHistory({ settings, clock: () => 0 }) };
}
const room = (chatId = '-1', topicId = null) => ({ chatId, topicId, chatType: 'supergroup' });
const speaker = { id: '1', name: 'King', kind: 'human' };
const basic = (chatId = '-1', topicId = null) => ({ chatId, topicId, chatType: 'group' });

test('parallel room writers deduplicate and retain Telegram order, excluding current and future messages', async () => {
  const { history, data } = fixture();
  await Promise.all([4, 2, 3, 2].map(id => history.record(room(), { message_id: id, text: `message-${id}` }, speaker)));
  assert.deepEqual(data.get('telegram-room-history')[0].messages.map(m => m.messageId), [2, 3, 4]);
  assert.deepEqual((await history.context(room(), 4)).map(m => m.messageId), [2, 3]);
  assert.deepEqual(await history.context(room('-2'), 10), []);
  assert.deepEqual(await history.context(room('-1', 9), 10), []);
});

test('history enforces per-room message count, text, room count, total byte and context byte bounds', async () => {
  const { history, data } = fixture();
  for (let id = 1; id <= 60; id++) await history.record(room(), { message_id: id, text: 'x'.repeat(5000) }, speaker);
  let stored = data.get('telegram-room-history');
  assert.equal(stored[0].messages.length, 50);
  assert.equal(stored[0].messages[0].messageId, 11);
  assert.equal(stored[0].messages[0].text.length, 4000);
  const context = await history.context(room(), 61);
  assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 16000);
  for (let id = 2; id <= 110; id++) await history.record(room(`-${id}`), { message_id: id, text: 'small' }, speaker);
  stored = data.get('telegram-room-history'); assert.equal(stored.length, 100);
  for (let id = 111; id <= 160; id++) for (let message = 1; message <= 5; message++) await history.record(room(`-${id}`), { message_id: message, text: '🧌'.repeat(4000) }, speaker);
  assert.ok(Buffer.byteLength(JSON.stringify(data.get('telegram-room-history'))) <= 512000);
  assert.ok(Buffer.byteLength(JSON.stringify(await history.context(room('-160'), 9))) <= 16000);
});


test('text and quoted excerpts never split Unicode surrogate pairs at bounds', async () => {
  const { history, data } = fixture();
  const text = 'a' + '🧌'.repeat(2000);
  await history.record(room(), { message_id: 1, text }, speaker);
  const stored = data.get('telegram-room-history')[0].messages[0].text;
  assert.equal(stored, 'a' + '🧌'.repeat(1999));
  assert.equal(stored.isWellFormed(), true);
  const reply = quotedReply({ reply_to_message: { text, from: { first_name: 'Hatchet' } }, quote: { text } });
  assert.equal(reply.text, stored); assert.equal(reply.quotedExcerpt, stored);
});

test('basic-group history scopes local IDs, exposes confirmed peer sends in chronological order, and fences current/future events', async () => {
  const { history } = fixture();
  const group = basic();
  const obs = connectionId => ({ connectionId });
  const at = (id, date, text) => ({ message_id: id, date, text });
  // Human post is observed under three unrelated per-bot ID namespaces.
  await history.record(group, at(202, 100, 'same human post'), speaker, obs('hatchet'));
  await history.record(group, at(335, 100, 'same human post'), speaker, obs('smatchet'));
  await history.record(group, at(14, 100, 'same human post'), speaker, obs('archivist'));
  await history.record(group, at(1, 101, 'Hatchet reply'), { id: 'h', name: 'Hatchet', kind: 'bot' }, { ...obs('hatchet'), confirmedSend: true });
  await history.record(group, at(200, 102, 'Smatchet reply'), { id: 's', name: 'Smatchet', kind: 'bot' }, { ...obs('smatchet'), confirmedSend: true });
  await history.record(group, at(27, 103, 'Archivist joined'), { id: 'a', name: 'Archivist', kind: 'bot' }, obs('archivist'));
  // A future event already observed by a faster peer must not leak past this event fence.
  await history.record(group, at(336, 105, 'ahead'), speaker, obs('smatchet'));
  const result = await history.context(group, at(203, 104, 'current'), obs('hatchet'));
  assert.deepEqual(result.map(m => m.text), ['same human post', 'Hatchet reply', 'Smatchet reply']);
  assert.equal((await history.context(group, at(15, 100, 'current'), { ...obs('archivist'), historyAfter: 14 })).length, 0);
});

test('basic-group replay deduplicates within a connection, not across connections or identical human posts', async () => {
  const { history, data } = fixture(); const group = basic();
  const item = { message_id: 1, date: 100, text: 'repeat' };
  await history.record(group, item, speaker, { connectionId: 'a' });
  await history.record(group, item, speaker, { connectionId: 'a' });
  await history.record(group, item, speaker, { connectionId: 'b' });
  await history.record(group, { ...item, message_id: 2 }, speaker, { connectionId: 'a' });
  assert.equal(data.get('telegram-room-history')[0].messages.length, 3);
  const result = await history.context(group, { ...item, message_id: 3 }, { connectionId: 'a' });
  assert.equal(result.length, 2);
});

test('basic-group reset and topic boundaries stay observer-local; supergroups retain shared ID semantics', async () => {
  const { history } = fixture(); const group = basic();
  await history.record(group, { message_id: 200, date: 100, text: 'old own' }, speaker, { connectionId: 'a' });
  await history.record(group, { message_id: 2, date: 101, text: 'peer send' }, speaker, { connectionId: 'b', confirmedSend: true });
  await history.record(group, { message_id: 3, date: 102, text: 'new peer send' }, speaker, { connectionId: 'b', confirmedSend: true });
  const fresh = await history.context(group, { message_id: 201, date: 103, text: 'new session' }, { connectionId: 'a', historyAfter: 200, historyAfterAt: new Date(101000).toISOString() });
  assert.deepEqual(fresh.map(m => m.text), ['new peer send']);
  assert.deepEqual(await history.context(basic('-1', 7), { message_id: 5, date: 103 }, { connectionId: 'a' }), []);
  await history.record(room(), { message_id: 1, text: 'shared' }, speaker);
  await history.record(room(), { message_id: 1, text: 'duplicate' }, speaker);
  assert.deepEqual((await history.context(room(), 2)).map(m => m.text), ['shared']);
});


test('basic-group migration recovers only attributed legacy confirmed bot sends without inventing human ownership', async () => {
  const { history, data } = fixture(); const group = basic();
  await history.record(group, { message_id: 200, date: 100, text: 'legacy human' }, speaker);
  await history.record(group, { message_id: 201, date: 101, text: 'legacy bot' }, { id: 'h', kind: 'bot', connectionId: 'hatchet' });
  await history.record(group, { message_id: 1, date: 102, text: 'current' }, speaker, { connectionId: 'archivist' });
  assert.deepEqual((await history.context(group, { message_id: 1, date: 102 }, { connectionId: 'archivist' })).map(item => item.text), ['legacy bot']);
  assert.equal(data.get('telegram-room-history')[0].messages.some(item => item.text === 'legacy human'), true);
});

test('same-second foreign sends are conservatively excluded and reset time admits later peer replies on future turns', async () => {
  const { history } = fixture(); const group = basic();
  await history.record(group, { message_id: 400, date: 100, text: 'old peer' }, { kind: 'bot' }, { connectionId: 'peer', confirmedSend: true });
  await history.record(group, { message_id: 401, date: 102, text: 'post-reset peer' }, { kind: 'bot' }, { connectionId: 'peer', confirmedSend: true });
  await history.record(group, { message_id: 2, date: 102, text: 'current' }, speaker, { connectionId: 'new' });
  const reset = { connectionId: 'new', historyAfter: 1, historyAfterAt: new Date(101000).toISOString() };
  assert.deepEqual(await history.context(group, { message_id: 2, date: 102 }, reset), []);
  await history.record(group, { message_id: 3, date: 103, text: 'later' }, speaker, { connectionId: 'new' });
  assert.deepEqual((await history.context(group, { message_id: 3, date: 103 }, reset)).map(item => item.text), ['current', 'post-reset peer']);
  assert.deepEqual(await history.context({ ...group, chatType: 'direct' }, { message_id: 4, date: 104 }, reset), []);
});


test('same-connection basic-group IDs order equal-second history even when ingested out of order', async () => {
  const { history } = fixture(); const group = basic(); const observation = { connectionId: 'one' };
  for (const id of [3, 2, 4]) await history.record(group, { message_id: id, date: 100, text: `message-${id}` }, speaker, observation);
  assert.deepEqual((await history.context(group, { message_id: 4, date: 100 }, observation)).map(item => item.messageId), [2, 3]);
});
