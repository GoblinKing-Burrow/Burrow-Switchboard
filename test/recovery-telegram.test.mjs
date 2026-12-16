import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTelegramApi, createTelegramConnection, telegramProtected } from '../server/telegram.mjs';

const bot = { id: '77' };
const route = { id: createHash('sha256').update('telegram:42:root').digest('hex').slice(0, 24), chatId: '42', chatType: 'direct', agentId: 'agent', enabled: true };
const message = (id, text = 'private') => ({ update_id: id, message: { message_id: id, text, chat: { type: 'private', id: 42 }, from: { id: 9 },
  ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.length }] } : {}) } });
const unresolved = n => Array.from({ length: n }, (_, i) => ({ id: `in:legacy-${i}`, direction: 'inbound', status: 'unknown' }));
const ok = () => Response.json({ ok: true, result: { message_id: 44 } });
const limited = () => Response.json({ ok: false, parameters: { retry_after: 7 } }, { status: 429 });
const size = value => Buffer.byteLength(JSON.stringify(value));
function fixture(t, initial = []) {
  const data = new Map([['mappings', [route]], ['deliveries', initial]]);
  const f = { data, now: 10_000, answer: 'reply', fetch: ok, attempts: [],
    rows: () => data.get('deliveries'), inbound: () => f.rows().find(row => row.id === 'in:1'),
    context: {
      settings: { get: async (key, fallback) => structuredClone(data.get(key) ?? fallback), set: async (key, value) => {
        f.beforeWrite?.(key, value);
        data.set(key, structuredClone(value));
      } },
      secrets: { get: async () => 'fake', has: async () => true },
      agents: { list: async () => [{ id: 'agent', enabled: true }], turns: {
        submit: async input => { f.attempts.push(input); return { turn: { id: 'turn', status: 'queued' } }; },
        read: async id => ({ id, status: 'succeeded', result: { answerText: f.answer } }),
      } },
    },
    start() {
      const fetchImpl = (...args) => f.fetch(...args);
      f.worker = createTelegramConnection({ context: f.context, fetchImpl, clock: () => f.now });
      f.api = createTelegramApi({ token: 'fake', fetchImpl });
    },
    async restart() { await f.worker.close(); f.start(); },
    drain: () => f.worker.reconcile(f.api),
  };
  f.start(); t.after(() => f.worker.close());
  return f;
}

test('Telegram admission reserves the last row and worst checkpoint bytes before Core', async t => {
  const protectedRows = unresolved(199);
  const f = fixture(t, protectedRows);
  let limit;
  f.beforeWrite = (key, value) => {
    if (key !== 'deliveries') return;
    limit ??= size(value);
    assert.ok(size(value) <= limit);
  };
  await f.worker.processMessage(message(1), bot);
  await assert.rejects(f.worker.processMessage(message(2), bot), /telegram_backlog_full/);
  assert.equal(f.attempts.length, 1);
  f.fetch = () => { assert.equal(f.inbound().receipt.inFlight, true); return limited(); };
  await f.drain();
  assert.equal(f.inbound().receipt.retryAt, 17_000);
  f.now += 7000; f.fetch = ok;
  await f.restart(); await f.drain();
  assert.equal(f.inbound().status, 'delivered');
  assert.deepEqual(f.rows().slice(1), protectedRows);
  assert.equal(f.data.has('telegram-recovery'), false);
  assert.doesNotMatch(JSON.stringify(await f.worker.publicState()), /private|receipt|reserve|submission/);
});

test('Telegram rejects admission at the UTF-8 byte ceiling without replacing unresolved work', async t => {
  const protectedRow = { id: 'legacy', status: 'submitting', submission: { message: '😀'.repeat(7_999_600) } };
  const f = fixture(t, [protectedRow]);
  assert.ok(size(f.rows()) < 32_000_000);
  await assert.rejects(f.worker.processMessage(message(1), bot), /telegram_backlog_full/);
  assert.equal(f.attempts.length, 0); assert.equal(f.rows()[0], protectedRow);
});

test('full legacy ledger uses one durable slot; failed terminal fold cannot resend after restart', async t => {
  const legacy = id => ({ id: `in:${id}`, turnId: `turn-${id}`, chatId: '42', agentId: 'agent', direction: 'inbound', status: 'processing' });
  const peers = unresolved(198);
  const f = fixture(t, [...peers, legacy(2), legacy(1)]);
  const sent = [];
  f.fetch = () => {
    const slot = f.data.get('telegram-recovery');
    assert.equal(slot.receipt.inFlight, true); sent.push(slot.id); return ok();
  };
  f.beforeWrite = key => { if (key === 'deliveries') throw new Error('disk_full'); };
  await assert.rejects(f.drain(), /disk_full/);
  assert.equal(f.data.get('telegram-recovery').status, 'delivered');
  f.beforeWrite = null;
  await f.restart(); await Promise.all([f.drain(), f.drain()]);
  assert.deepEqual(sent, ['in:1', 'in:2']);
  assert.equal(f.data.get('telegram-recovery'), null);
  assert.deepEqual(f.rows().slice(0, 198), peers);
  assert.ok(f.rows().slice(198).every(row => row.status === 'delivered'));
});

for (const changed of [false, true]) test(`multipart Telegram 429 persists prefix and deadline; plan changed=${changed}`, async t => {
  const f = fixture(t); f.answer = 'a'.repeat(4000) + 'tail';
  await f.worker.processMessage(message(1), bot);
  const sent = [];
  f.fetch = (url, init) => { sent.push(JSON.parse(init.body).text); return sent.length === 2 ? limited() : ok(); };
  await f.drain();
  assert.equal(f.inbound().receipt.prefix, 1);
  assert.match(f.inbound().receipt.hash, /^[a-f0-9]{64}$/);
  await f.restart(); f.now += 6999; await f.drain(); assert.equal(sent.length, 2);
  if (changed) f.answer = 'b'.repeat(4000) + 'tail';
  f.now++; await f.drain(); await f.restart(); await f.drain();
  assert.deepEqual(sent, ['a'.repeat(4000), 'tail', ...(changed ? [] : ['tail'])]);
  assert.equal(f.inbound().status, changed ? 'unknown' : 'delivered');
});

test('lost checkpoint after Telegram confirmation leaves durable in-flight marker, never a retry', async t => {
  const f = fixture(t); let sends = 0;
  await f.worker.processMessage(message(1), bot);
  f.fetch = () => { sends++; return ok(); };
  f.beforeWrite = (key, value) => { if (key === 'deliveries' && sends) throw new Error('lost_checkpoint'); };
  await assert.rejects(f.drain(), /lost_checkpoint/);
  assert.equal(f.inbound().receipt.inFlight, true);
  f.beforeWrite = null; await f.restart(); await f.drain(); await f.drain();
  assert.equal(sends, 1); assert.equal(f.inbound().status, 'unknown');
  assert.equal(telegramProtected('deliveries', f.rows()), true);
});

test('independent Telegram drain reuses exact frozen input under the owned Core key, without redelivery', async t => {
  const f = fixture(t); const accepted = new Map(); let executions = 0;
  f.context.agents.turns.submit = async input => {
    const prior = accepted.get(input.idempotencyKey);
    if (prior) { assert.deepEqual(input, prior); return { turn: { id: 't1', status: 'queued' }, replayed: true }; }
    accepted.set(input.idempotencyKey, structuredClone(input)); executions++; throw new Error('lost');
  };
  await assert.rejects(f.worker.processMessage(message(1), bot), /lost/);
  await f.restart(); await f.drain();
  assert.equal(f.inbound().status, 'delivered'); assert.equal(f.inbound().submission, null);
  await f.worker.processMessage(message(1), bot); assert.equal(executions, 1);
});

test('Telegram command journal precedes effects and cannot evict an unresolved effect', async t => {
  const f = fixture(t); let effects = 0;
  const key = 'telegram-command-updates';
  f.context.agents.sessions = { create: async () => {
    assert.equal(f.data.get(key)[0].status, 'executing'); effects++;
    return { agentId: 'agent', sessionId: 's1' };
  } };
  f.beforeWrite = (name, value) => { if (name === key && effects) throw new Error('command_checkpoint_lost'); };
  await assert.rejects(f.worker.processMessage(message(1, '/new'), bot), /command_checkpoint_lost/);
  f.beforeWrite = null; await f.restart();
  const executing = f.data.get(key)[0];
  f.data.set(key, [...Array.from({ length: 199 }, (_, i) => i + 2), executing]);
  await f.worker.processMessage(message(201, '/help'), bot);
  await f.worker.processMessage(message(1, '/new'), bot);
  assert.equal(effects, 1); assert.deepEqual(f.data.get(key).at(-1), executing);
  assert.equal(telegramProtected(key, f.data.get(key)), true);
  assert.equal(telegramProtected(key, [1, 2]), false);
  assert.equal(telegramProtected('telegram-recovery', { id: 'legacy' }), true);
  assert.equal(telegramProtected('deliveries', [{ status: 'failed', submission: {} }]), true);
  assert.equal(telegramProtected('deliveries', [{ status: 'delivered' }]), false);
});

test('Telegram command rate-limit recovery replays only the reply, never the effect', async t => {
  const f = fixture(t); let effects = 0, sends = 0;
  f.context.agents.sessions = { create: async () => { effects++; return { agentId: 'agent', sessionId: 's2' }; } };
  f.fetch = () => ++sends === 1 ? limited() : ok();
  await f.worker.processMessage(message(1, '/new'), bot);
  await f.restart(); await f.worker.processMessage(message(1, '/new'), bot); await f.drain();
  assert.equal(sends, 1);
  f.now += 7000; await f.drain(); await f.drain();
  assert.equal(effects, 1); assert.equal(sends, 2);
  assert.deepEqual(f.data.get('telegram-command-updates'), [1]);
});

test('mapping revocation cancels a Telegram retry and suppresses it across re-enable', async t => {
  const f = fixture(t); let sends = 0;
  f.fetch = () => { sends++; return limited(); };
  await f.worker.processMessage(message(1), bot); await f.drain();
  await f.worker.updateMapping(route.id, { enabled: false });
  await f.worker.updateMapping(route.id, { enabled: true });
  f.now += 7000; await f.restart(); await f.drain();
  assert.equal(sends, 1); assert.equal(f.inbound().status, 'interrupted');
  assert.equal(telegramProtected('deliveries', f.rows()), false);
});

test('unprovable Telegram frozen ownership defers instead of guessing a Core key', async t => {
  const f = fixture(t, [{ id: 'in:1', updateId: 1, direction: 'inbound', chatId: '42', topicId: null,
    agentId: 'agent', status: 'submitting', sessionId: 'telegram:42:root',
    submission: { message: 'private', agentId: 'agent', sessionId: 'telegram:42:root', idempotencyKey: 'telegram-other-update-1' } }]);
  await f.drain(); await assert.rejects(f.worker.processMessage(message(1), bot), /telegram_recovery_deferred/);
  assert.equal(f.attempts.length, 0); assert.equal(f.inbound().submission.message, 'private');
});

test('mixed Telegram plan binds image bytes, not just names and sizes', async t => {
  const f = fixture(t); const methods = [];
  let payload = 'GIF89a1';
  const image = { id: 'image', name: 'a.gif', mimeType: 'image/gif', sizeBytes: 7 };
  f.context.agents.turns.read = async id => ({ id, status: 'succeeded', result: { answerText: 'text', attachments: [image] } });
  f.context.agents.turns.readAttachment = async () => ({ ...image, encoding: 'base64', content: Buffer.from(payload).toString('base64') });
  f.fetch = url => { methods.push(url.split('/').at(-1)); return methods.length === 1 ? ok() : limited(); };
  await f.worker.processMessage(message(1), bot); await f.drain();
  assert.equal(f.inbound().receipt.prefix, 1);
  payload = 'GIF89a2'; f.now += 7000; await f.restart(); await f.drain();
  assert.equal(f.inbound().error, 'telegram_delivery_plan_changed');
  assert.deepEqual(methods, ['sendMessage', 'sendAnimation']);
});

test('shutdown while a legacy slot owns the send leaves ambiguity protected on restart', { timeout: 2000 }, async t => {
  const f = fixture(t, [...unresolved(199), { id: 'in:1', direction: 'inbound', agentId: 'agent', chatId: '42', status: 'processing', turnId: 'old' }]);
  const entered = Promise.withResolvers(); let sends = 0;
  f.fetch = () => { sends++; entered.resolve(); return new Promise(() => {}); };
  const stopped = assert.rejects(f.drain(), /service_shutdown/);
  await entered.promise; await f.restart(); await stopped;
  assert.equal(f.data.get('telegram-recovery').receipt.inFlight, true);
  await f.drain(); await f.restart(); await f.drain();
  assert.equal(sends, 1); assert.equal(f.inbound().status, 'unknown');
  assert.equal(telegramProtected('deliveries', [f.inbound()]), true);
});

test('Telegram full legacy ambiguous second part keeps confirmed prefix and does not retry under concurrent drains', async t => {
  const row = { id: 'in:1', direction: 'inbound', status: 'processing', turnId: '1', chatId: '42', agentId: 'agent' };
  const f = fixture(t, [row, ...unresolved(199)]); f.answer = 'a'.repeat(4100);
  let calls = 0; f.fetch = () => { if (++calls === 2) throw new Error('lost'); return ok(); };
  await Promise.all([f.drain(), f.drain()]); await f.restart(); await f.drain();
  assert.equal(calls, 2); assert.equal(f.inbound().status, 'unknown'); assert.equal(f.inbound().receipt.prefix, 1);
});
