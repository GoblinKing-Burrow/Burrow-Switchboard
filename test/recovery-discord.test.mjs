import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiscordConnection, createDiscordApi, discordProtected } from '../server/discord.mjs';

const bot = { id: '1' };
const route = { id: 'dm', channelId: '2', chatId: '2', chatType: 'direct', agentId: 'agent', enabled: true };
const message = { channel_id: '2', author: { id: '3' }, id: '4', content: 'hello' };
const legacy = id => ({ id: `in:${id}`, direction: 'inbound', messageId: id, status: 'processing', turnId: id, channelId: '2', agentId: 'agent' });
const protectedRows = count => Array.from({ length: count }, (_, i) => ({ id: `old:${i}`, status: 'unknown' }));
const size = value => Buffer.byteLength(JSON.stringify(value));
function fixture(t) {
  const data = new Map([['configuration', { enabled: true }], ['mappings', [route]]]);
  const settings = {
    get: async (key, fallback) => structuredClone(data.has(key) ? data.get(key) : fallback),
    set: async (key, value) => {
      if (key === 'deliveries') { assert.ok(value.length <= 200); assert.ok(size(value) <= 32_000_000); }
      data.set(key, structuredClone(value));
    },
  };
  const calls = [], submissions = [], edits = [];
  const turns = {
    submit: async input => { submissions.push(input); return { turn: { id: 'turn' } }; },
    read: async id => ({ id, status: 'succeeded', result: { answerText: f.answer } }),
    cancel: async () => ({ cancellationRequested: true }),
  };
  const context = { settings, agents: { list: async () => [], turns }, secrets: { get: async () => null, has: async () => false } };
  const api = createDiscordApi({ token: 'offline', fetchImpl: async (_url, init) => {
    calls.push(JSON.parse(init.body));
    if (calls.length === f.rejectAt) return Response.json({ retry_after: 2.5 }, { status: 429 });
    return Response.json({ id: String(100 + calls.length) });
  } });
  function open() {
    const connection = createDiscordConnection({ context, clock: () => f.now });
    t.after(() => connection.close());
    return connection;
  }
  const f = { now: 100, answer: 'x'.repeat(2000) + 'tail', rejectAt: 2, data, settings, api, calls, turns, submissions, edits,
    rows: () => data.get('deliveries'), inbound: () => f.rows().find(row => row.direction === 'inbound'),
    admit: () => f.connection.processMessage(message, bot), drain: () => f.connection.reconcile(api),
    restart: async () => { await f.connection.close(); f.connection = open(); },
    command: (id, name) => f.connection.processInteraction({ id, type: 2, user: message.author, token: 'private', application_id: bot.id,
      channel_id: '2', data: { name } }, bot, { interactionCallback: async () => {}, interactionEdit: async (_, value) => edits.push(value) }),
  };
  f.connection = open();
  return f;
}

test('Discord last admission owns its receipt; restart respects 429 and resumes only the suffix', async t => {
  const f = fixture(t), rows = protectedRows(199);
  f.data.set('deliveries', rows);
  await f.admit();
  const reserved = size(f.rows());
  await Promise.all([f.drain(), f.drain()]);
  const { receipt } = f.inbound();
  assert.match(receipt.hash, /^[a-f0-9]{64}$/);
  assert.equal(receipt.prefix, 1); assert.equal(receipt.retryAt, 2600);
  assert.ok(size(f.rows()) <= reserved);
  await f.restart(); f.now = 2599; await f.drain(); assert.equal(f.calls.length, 2);
  f.now++; await f.drain(); await f.drain();
  assert.deepEqual(f.calls.map(call => call.content), ['x'.repeat(2000), 'tail', 'tail']);
  assert.equal(f.calls[1].nonce, f.calls[2].nonce);
  assert.equal(f.inbound().status, 'delivered'); assert.deepEqual(f.rows().slice(1), rows);
  assert.equal(f.data.has('discord-recovery'), false);
});

test('Discord reserves bytes before Core submit, including worst bounded id and ambiguous outcome', async t => {
  const f = fixture(t); await f.admit();
  const row = f.inbound();
  const filler = { id: 'other', status: 'unknown', pad: '' };
  filler.pad = 'a'.repeat(32_000_000 - size([row, filler]));
  f.data.set('deliveries', [filler]);
  f.turns.submit = async () => ({ turn: { id: '1'.repeat(510) } });
  await f.admit(); assert.equal(size(f.rows()), 32_000_000);
  await f.connection.reconcile({ sendMessage: async () => { throw new Error('discord_rate_limited'); } });
  assert.equal(f.inbound().status, 'unknown');
  await f.drain(); assert.equal(f.calls.length, 0);
  f.data.set('deliveries', [{ ...filler, pad: filler.pad + 'x' }]);
  let submitted = false; f.turns.submit = async () => { submitted = true; };
  await f.admit(); assert.equal(submitted, false); assert.equal(f.rows().length, 1);
});

test('Discord one legacy journal drains full ledger sequentially, including crash before terminal fold', async t => {
  const f = fixture(t); f.answer = 'single'; f.rejectAt = 1;
  const rows = protectedRows(198);
  f.data.set('deliveries', [legacy('5'), ...rows, legacy('4')]);
  await f.drain(); await f.restart(); await f.drain();
  assert.equal(f.data.get('discord-recovery').turnId, '4'); assert.equal(f.calls.length, 1);
  const set = f.settings.set;
  f.settings.set = async (key, value) => {
    if (key === 'deliveries') throw new Error('simulated crash');
    return set(key, value);
  };
  f.now = 2600;
  await assert.rejects(f.drain(), /simulated crash/);
  assert.equal(f.data.get('discord-recovery').status, 'delivered');
  f.settings.set = set; await f.restart(); await f.drain(); await f.drain();
  assert.equal(f.data.get('discord-recovery'), null);
  assert.deepEqual(f.calls.map(x => x.message_reference.message_id), ['4', '4', '5']);
  assert.deepEqual(f.rows().slice(1, -1), rows);
});

test('Discord checkpoint failure leaves in-flight unknown and never replays', async t => {
  const f = fixture(t); await f.admit();
  const set = f.settings.set;
  f.settings.set = async (key, value) => {
    if (key === 'deliveries' && value.some(row => row.receipt?.prefix === 1)) throw new Error('crash');
    return set(key, value);
  };
  await assert.rejects(f.drain(), /crash/); assert.equal(f.inbound().receipt.inFlight, true);
  await f.restart(); await f.drain(); await f.drain();
  assert.equal(f.calls.length, 1); assert.ok(f.rows().every(row => row.status === 'unknown'));
  assert.ok(discordProtected('deliveries', f.rows()));
});

for (const change of ['plan', 'cancel']) test(`Discord ${change} suppresses a scheduled suffix`, async t => {
  const f = fixture(t); await f.admit(); await f.drain(); await f.restart();
  if (change === 'plan') f.answer += 'changed'; else await f.command('20', 'stop');
  f.now = 2600; await f.drain(); await f.drain();
  assert.equal(f.calls.length, 2);
  assert.ok(f.rows().every(row => row.status === (change === 'plan' ? 'unknown' : 'interrupted')));
});

test('Discord only drains owned frozen input, never just to cancel; interrupted commands cannot be displaced or repeated', async t => {
  const f = fixture(t); const submit = f.turns.submit;
  f.turns.submit = async () => { throw new Error('lost'); }; await f.admit(); await f.restart();
  const frozen = f.inbound().submission;
  f.turns.submit = submit; await f.command('10', 'stop'); assert.equal(f.submissions.length, 0);
  f.data.set('deliveries', [...f.rows(), { ...f.inbound(), id: 'in:9', messageId: '9' }]);
  await f.drain(); assert.deepEqual(f.submissions, [frozen]);
  const key = 'command-interactions';
  f.data.set(key, Array.from({ length: 200 }, (_, i) => ({ id: String(i), status: 'running' })));
  assert.ok(discordProtected(key, f.data.get(key)));
  await f.restart(); await f.command('11', 'stop'); assert.match(f.edits.at(-1), /unresolved/);
  await f.command('201', 'stop'); assert.match(f.edits.at(-1), /capacity/);
  assert.ok(f.data.get(key).every(row => row.status === 'unresolved'));
  assert.equal(f.inbound().status, 'processing');
  assert.equal(discordProtected(key, [{ id: '1', status: 'done' }]), false);
  assert.ok(discordProtected('discord-recovery', { status: 'delivered' }));
  assert.ok(discordProtected('deliveries', [{ status: 'failed', submission: frozen }]));
});

test('Discord full legacy ambiguous second part keeps confirmed prefix across concurrent drains and restart', async t => {
  const f = fixture(t); f.answer = 'a'.repeat(2100); f.data.set('deliveries', [legacy('4'), ...protectedRows(199)]);
  let calls = 0;
  const drain = () => f.connection.reconcile({ sendMessage: async () => { if (++calls === 2) throw new Error('lost'); return { id: '55' }; } });
  await Promise.all([drain(), drain()]); await f.restart(); await drain();
  assert.equal(calls, 2); assert.equal(f.inbound().status, 'unknown'); assert.equal(f.inbound().receipt.prefix, 1);
});
