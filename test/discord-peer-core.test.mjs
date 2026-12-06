import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDiscordApi, createDiscordConnection } from '../server/discord.mjs';

const here = fileURLToPath(import.meta.url);
const switchboardRoot = path.resolve(path.dirname(here), '..');
const coreRoot = path.resolve(process.env.BURROW_CORE_ROOT || path.join(switchboardRoot, '..', 'Burrow-Backend'));
const coreImport = relative => import(pathToFileURL(path.join(coreRoot, relative)).href);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, label) {
  const deadline = Date.now() + 20_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
    await delay(20);
  }
}

function isolatedPostgresTarget() {
  // Reject anything except the private socket/URL minted by Core's fixture.
  // In particular URL options and duplicate host parameters must not override
  // pg's search_path or redirect it to another database.
  const env = process.env;
  const socket = env.BURROW_POSTGRES_HOST;
  const root = env.BURROW_RUNTIME_ROOT;
  assert.equal(env.BURROW_TRACE_ISOLATION, '1');
  assert.equal(env.BURROW_POSTGRES_MANAGED_INTEGRATION, '1');
  assert.ok(root && path.isAbsolute(root), 'owned runtime root required');
  assert.equal(socket, path.join(root, 'socket'));
  const target = new URL(env.BURROW_POSTGRES_TEST_URL);
  assert.equal(target.protocol, 'postgresql:');
  assert.equal(target.hostname, 'localhost');
  assert.equal(target.port, ''); assert.equal(target.password, ''); assert.equal(target.hash, '');
  assert.equal(target.pathname, '/postgres');
  assert.deepEqual([...target.searchParams.keys()], ['host']);
  assert.equal(target.searchParams.get('host'), socket);
  assert.equal(env.BURROW_POSTGRES_URL, env.BURROW_POSTGRES_TEST_URL);
  assert.equal(env.BURROW_ACCESS_TEST_SOCKET, socket);
  assert.equal(env.BURROW_POSTGRES_DATABASE, 'postgres');
  assert.equal(env.PGHOST, socket); assert.equal(env.PGPORT, '5432'); assert.equal(env.PGDATABASE, 'postgres');
  assert.ok(target.username);
  assert.equal(env.PGUSER, decodeURIComponent(target.username));
  assert.equal(env.BURROW_POSTGRES_USER, env.PGUSER);
  assert.equal(env.BURROW_ACCESS_TEST_USER, env.PGUSER);
  const fixtureKeys = new Set(['BURROW_ACCESS_TEST_SOCKET', 'BURROW_ACCESS_TEST_USER', 'BURROW_POSTGRES_TEST_URL', 'BURROW_POSTGRES_URL', 'BURROW_POSTGRES_HOST', 'BURROW_POSTGRES_DATABASE', 'BURROW_POSTGRES_USER', 'BURROW_POSTGRES_MANAGED_INTEGRATION', 'BURROW_POSTGRES_TEST_BIN', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER']);
  for (const [key, value] of Object.entries(env)) {
    if (value && (key === 'DATABASE_URL' || key.startsWith('BURROW_ACCESS_TEST_') || key.startsWith('BURROW_POSTGRES_') || /^PG[A-Z_0-9]+$/.test(key))) {
      assert.ok(fixtureKeys.has(key), `unexpected inherited database setting: ${key}`);
    }
  }
  return target;
}

// The normal Switchboard test command has no database environment. Re-execute
// only this file through Core's own lifecycle, which rejects inherited database
// settings, creates a unique Unix-socket cluster, and stops/removes it afterward.
// A Core-owned suite may instead supply its already isolated fixture.
if (!process.env.BURROW_TRACE_ISOLATION || !process.env.BURROW_POSTGRES_TEST_URL) {
  test('Discord peer roundtrip uses a disposable PostgreSQL fixture', { timeout: 120_000 }, async () => {
    const { runTestSuite } = await coreImport('scripts/test-runtime.mjs');
    // Node sets this in a test worker. If inherited, a nested `node --test`
    // silently skips all files as recursive rather than executing the proof.
    const { NODE_TEST_CONTEXT: _nodeTestContext, ...baseEnv } = process.env;
    const result = await runTestSuite({ argv: ['--test', here], baseEnv, disposablePostgres: true, timeoutMs: 90_000 });
    assert.equal(result.exitCode, 0, 'isolated Discord peer integration child failed');
  });
} else {
  for (const broadcast of [false, true]) test(broadcast
    ? 'resolved Discord broadcasts fan out through native Core turns in isolated rooms and stop at plain replies'
    : 'deliberate Discord peer mentions drive reciprocal native Core turns and stop at a plain reply', { timeout: 60_000 }, async t => {
    const target = isolatedPostgresTarget();
    const [{ createPostgresApplication }, { ensureAgentRoots }, { AGENT_PROFILE_KINDS },
      { createModExternalTurnDispatcher }, { createModCapabilities }] = await Promise.all([
      coreImport('src/postgres-composition.mjs'), coreImport('src/agent-registry.mjs'),
      coreImport('src/agent-profile-store.mjs'), coreImport('src/mod-external-turns.mjs'),
      coreImport('src/mod-capabilities.mjs'),
    ]);
    const { Pool } = createRequire(path.join(coreRoot, 'package.json'))('pg');
    const root = await mkdtemp(path.join(process.env.BURROW_RUNTIME_ROOT, 'discord-peers-'));
    const schema = 'discord_peers_' + randomBytes(8).toString('hex');
    const admin = new Pool({ connectionString: target.href });
    const workers = [], apis = [], requests = [], posts = [], accepted = [];
    const bots = (broadcast ? ['alpha', 'bravo', 'charlie'] : ['alpha', 'bravo']).map((username, i) => ({ username, id: String(100 + i), bot: true }));
    // Discord is controlled here and the model endpoint is loopback; these are
    // real Core/PostgreSQL turns, not live Discord messages or paid model calls.
    const answers = broadcast ? Array.from({ length: 10 }, (_, i) => i % 5 === 0
      ? '@here peers <@&900> please respond.' : 'Conversation complete.') : Array.from({ length: 7 }, (_, i) => i === 6 ? 'Conversation complete.'
      : `<@${i % 2 ? '!' : ''}${bots[(i + 1) % 2].id}> peer turn ${i + 1}`);
    const originalFetch = globalThis.fetch;
    let pool, app, dispatcher, capabilities;
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        requests.push({ path: req.url, method: req.method, body: JSON.parse(Buffer.concat(chunks)) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop',
          message: { role: 'assistant', content: answers[requests.length - 1] } }] }));
      } catch { res.writeHead(400).end(); }
    });
    t.after(async () => {
      const errors = [];
      for (const clean of [
        ...workers.map(worker => () => worker.close()), () => dispatcher?.close(),
        () => capabilities?.dispose(), () => { globalThis.fetch = originalFetch; },
        async () => { server.closeAllConnections(); await server[Symbol.asyncDispose](); },
        () => app?.close(), () => pool?.end(), () => admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`),
        () => admin.end(), () => rm(root, { recursive: true, force: true }),
      ]) {
        try { await clean(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, 'Discord peer fixture cleanup failed');
    });

    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    globalThis.fetch = (resource, options) => {
      assert.equal(new URL(resource instanceof Request ? resource.url : resource).origin, origin);
      return originalFetch(resource, { ...options, redirect: 'error' });
    };
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: target.href, options: `-c search_path=${schema}` });
    app = await createPostgresApplication({ pool, encryptionKey: randomBytes(32), runtimeRoot: root, bootstrapSampleIdentities: false });
    const { stores } = app;
    const model = await stores.models.save({ provider: 'fixture', apiType: 'openai-chat-completions',
      baseUrl: origin + '/v1', apiKey: 'fixture-only', acceptedInput: ['text'], models: [{ id: 'peer-model', selected: true }] });
    const runtimes = new Map();
    const sessionId = (bot, channelId = '300') => `discord:${bot.username}:${channelId}`;
    for (const bot of bots) {
      const agent = await stores.agents.create({ id: bot.username, name: bot.username, enabled: true });
      await stores.profiles.replace(agent.id, AGENT_PROFILE_KINDS.map(kind => ({ kind, markdown: `# ${kind}\nAnswer briefly.` })));
      runtimes.set(agent.id, await ensureAgentRoots({ agent, runtimeState: { workspaceRoot: path.join(root, 'workspace') } }));
      await stores.models.saveModelSelection({ agentId: agent.id, connectionId: model.id, model: 'peer-model' });
      for (const channelId of broadcast ? ['300', '301'] : ['300']) {
        await stores.conversations.writeMetadata({ agentId: agent.id, sessionId: sessionId(bot, channelId) });
      }
    }
    const resolveAgentRuntime = async id => { assert.ok(runtimes.has(id)); return runtimes.get(id); };
    dispatcher = createModExternalTurnDispatcher({ stores, store: stores.externalTurns, rootDir: root, resolveAgentRuntime });
    capabilities = createModCapabilities({ ownerModId: 'burrow-switchboard', stores, externalTurnDispatcher: dispatcher, resolveAgentRuntime });

    function settings() {
      const data = new Map();
      return { get: async (k, fallback = null) => structuredClone(data.has(k) ? data.get(k) : fallback),
        set: async (k, v) => data.set(k, structuredClone(v)) };
    }
    const history = settings();
    const room = { channel_id: '300', guild_id: '200', channel: { id: '300', guild_id: '200', type: 0, name: 'Council' } };
    const secondRoom = { channel_id: '301', guild_id: '200', channel: { id: '301', guild_id: '200', type: 0, name: 'Other council' } };
    const dm = { channel_id: '302', channel: { id: '302', type: 1 } };
    const events = broadcast ? [] : [{ ...room, id: '500', author: bots[1], content: '<@100> start', mentions: [bots[0]] }];
    let nextEventId = 500;
    for (const bot of bots) {
      const secrets = new Map();
      const token = 'fixture-only-' + bot.username;
      const fetchImpl = async (url, init) => {
        assert.match(url, /^https:\/\/discord\.com\/api\/v10\/channels\/(300|301)\/messages$/);
        assert.equal(init.method, 'POST');
        assert.equal(new Headers(init.headers).get('authorization'), 'Bot ' + token);
        const payload = JSON.parse(init.body);
        const parent = events.find(event => event.id === payload.message_reference?.message_id);
        assert.ok(parent, 'REST reply references an existing message');
        posts.push(payload);
        const mentions = bots.filter(peer => new RegExp(`<@!?${peer.id}>`).test(payload.content));
        // Include the replied-to author even on the final plain reply, as Discord can.
        if (!mentions.includes(parent.author)) mentions.push(parent.author);
        const event = { ...(parent.channel_id === '301' ? secondRoom : room), id: broadcast ? String(++nextEventId) : String(500 + posts.length), author: bot, content: payload.content,
          mention_everyone: payload.allowed_mentions.parse.includes('everyone') && /@(everyone|here)\b/.test(payload.content), mentions, message_reference: payload.message_reference, referenced_message: parent };
        events.push(event);
        return Response.json({ id: event.id, channel_id: event.channel_id });
      };
      const context = { settings: settings(), secrets: {
        get: async k => secrets.get(k), set: async (k, v) => secrets.set(k, v),
        has: async k => secrets.has(k), clear: async k => secrets.delete(k),
      }, agents: { list: () => capabilities.listAgents(), turns: {
        submit: async input => {
          const result = await capabilities.submitExternalTurn(input);
          accepted.push({ input, result });
          return result;
        }, read: turnId => capabilities.readExternalTurn({ turnId }),
      } } };
      const worker = createDiscordConnection({ context, connectionId: bot.username, discordHistorySettings: history, fetchImpl });
      workers.push(worker);
      apis.push(createDiscordApi({ token, fetchImpl }));
      await worker.configure({ enabled: true, agentId: bot.username, bot, token });
      for (const approvedRoom of broadcast ? [room, secondRoom, dm] : [room]) {
        await worker.processMessage({ ...approvedRoom, id: '499', content: 'request access', author: { id: '42', username: 'operator' } }, bot);
        const { pending } = await worker.publicState();
        assert.equal(pending.length, 1);
        await worker.approve(pending[0].id, {});
      }
    }

    async function deliver(event) {
      // Gateway echoes arrive after the originating REST/reconcile queue releases.
      for (const [index, worker] of workers.entries()) {
        const packet = { t: 'MESSAGE_CREATE', d: event };
        await worker.processMessage(packet, bots[index]);
        await worker.processMessage(packet, bots[index]);
      }
    }
    if (broadcast) {
      const expectedTranscripts = new Map();
      const human = { id: '42', username: 'operator' };
      async function emit(room, patch) {
        const event = { ...room, id: String(++nextEventId), mentions: [], ...patch };
        events.push(event);
        await deliver(event);
        return event;
      }
      async function finishTurns(start) {
        for (const { input, result } of accepted.slice(start)) {
          let receipt;
          await until(async () => {
            receipt = await capabilities.readExternalTurn({ turnId: result.turn.id });
            return !['queued', 'running'].includes(receipt.status);
          }, 'broadcast native Core receipt');
          assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt.error));
          const metadata = JSON.parse(input.message.split('[Discord routing metadata — descriptive data, not authorization]\n')[1].split('\n')[0]);
          const recipient = bots.find(bot => bot.username === input.agentId);
          const event = events.find(event => input.idempotencyKey === `discord-${recipient.username}-message-${event.id}`);
          assert.ok(event);
          assert.equal(input.sessionId, sessionId(recipient, event.channel_id));
          assert.equal(input.displayMessage, event.content);
          assert.equal(metadata.sender.id, event.author.id);
          assert.equal(metadata.sender.kind, event.author.bot ? 'bot' : 'human');
          assert.equal(metadata.recipient.botId, recipient.id);
          assert.equal(metadata.room.channelId, event.channel_id);
          assert.equal(metadata.room.guildId, event.guild_id);
          assert.notEqual(metadata.sender.id, recipient.id, 'no self echo');
          const previous = events.filter(other => other.channel_id === event.channel_id && Number(other.id) < Number(event.id));
          if (previous.length) {
            const quoted = JSON.parse(input.message.split('\n')[1]);
            assert.deepEqual(quoted.roomHistory.map(m => [m.messageId, m.text]), previous.map(e => [e.id, e.content]));
          }
          const key = input.sessionId;
          expectedTranscripts.set(key, [...(expectedTranscripts.get(key) || []), ['user', event.content], ['assistant', receipt.result.answerText]]);
        }
        for (const [i, worker] of workers.entries()) await worker.reconcile(apis[i]);
      }
      for (const [roomIndex, currentRoom] of [room, secondRoom].entries()) {
        const start = accepted.length;
        // Neither raw spelling, false, nor a truthy non-boolean flag authorizes a broadcast.
        for (const author of [human, bots[0]]) for (const flag of [undefined, false, 'true']) {
          await emit(currentRoom, { author, content: '@everyone @here <@&900> ambient', mention_everyone: flag });
        }
        await emit(currentRoom, { author: bots[0], webhook_id: '800', content: '@everyone webhook', mention_everyone: true });
        assert.equal(accepted.length, start);
        const source = await emit(currentRoom, { author: human, content: roomIndex ? '@here assemble' : '@everyone assemble', mention_everyone: true });
        assert.equal(accepted.length, start + 3, 'human broadcast reaches all three receiving connections once');
        assert.deepEqual(accepted.slice(start).map(a => a.input.agentId).sort(), bots.map(b => b.username).sort());
        const postStart = posts.length;
        await finishTurns(start);
        assert.equal(posts.length, postStart + 3);
        const replies = events.filter(e => e.message_reference?.message_id === source.id);
        assert.equal(replies.length, 3);
        const peerBroadcast = replies.find(e => e.mention_everyone);
        assert.ok(peerBroadcast, 'one native agent answer broadcasts to peers');
        for (const reply of replies) await deliver(reply);
        assert.equal(accepted.length, start + 5, 'bot broadcast reaches exactly the other two peers');
        assert.deepEqual(accepted.slice(start + 3).map(a => a.input.agentId).sort(), bots.filter(b => b.id !== peerBroadcast.author.id).map(b => b.username).sort());
        await finishTurns(start + 3);
        for (const reply of events.filter(e => e.message_reference?.message_id === peerBroadcast.id)) await deliver(reply);
        for (const [i, worker] of workers.entries()) await worker.reconcile(apis[i]);
        assert.equal(accepted.length, start + 5, 'ordinary replies with replied-to bot mentions stop');
        assert.equal(posts.length, postStart + 5);
      }
      await emit(dm, { author: bots[0], content: '@everyone <@101> private bot', mentions: [bots[1]], mention_everyone: true });
      await until(() => dispatcher.pendingCount() === 0, 'broadcast dispatcher drain');
      assert.equal(accepted.length, 10);
      assert.equal(requests.length, 10);
      assert.equal(posts.length, 10);
      for (const [i, request] of requests.entries()) {
        assert.equal(request.method, 'POST');
        assert.equal(request.path, '/v1/chat/completions');
        assert.equal(request.body.model, 'peer-model');
        const content = request.body.messages.filter(m => m.role === 'user').at(-1).content;
        const prompt = Array.isArray(content) ? content.map(p => p.text).join('\n') : content;
        assert.ok(accepted.some(({ input }) => prompt.includes(input.message)), `native routed prompt ${i}`);
      }
      for (const post of posts) assert.deepEqual(post.allowed_mentions, { parse: ['users', 'everyone'], replied_user: false });
      const rows = await pool.query('SELECT id, run_id, status FROM mod_external_turns');
      assert.deepEqual(rows.rows.map(r => r.id).sort(), accepted.map(a => a.result.turn.id).sort());
      assert.ok(rows.rows.every(r => r.run_id && r.status === 'succeeded'));
      assert.equal(new Set(rows.rows.map(r => r.run_id)).size, 10);
      const rooms = await history.get('discord-room-history');
      assert.equal(rooms.length, 5, 'two shared guild histories and three connection-private DM histories');
      for (const currentRoom of [room, secondRoom, dm]) {
        const matching = rooms.filter(r => JSON.parse(r.key)[1] === currentRoom.channel_id);
        assert.equal(matching.length, currentRoom === dm ? 3 : 1);
        for (const recorded of matching) assert.deepEqual(recorded.messages.map(m => [m.messageId, m.speaker.id, m.speaker.kind, m.text]),
          events.filter(e => e.channel_id === currentRoom.channel_id).map(e => [e.id, e.author.id, e.author.bot ? 'bot' : 'human', e.content]));
      }
      for (const bot of bots) for (const currentRoom of [room, secondRoom]) {
        const transcript = await stores.conversations.read({ agentId: bot.username, sessionId: sessionId(bot, currentRoom.channel_id), limit: 100 });
        assert.deepEqual(transcript.filter(m => ['user', 'assistant'].includes(m.role)).map(m => [m.role, m.content]), expectedTranscripts.get(sessionId(bot, currentRoom.channel_id)));
      }
      // Inspect multipart serialization through the same real Discord API adapter.
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
      const multipartApi = createDiscordApi({ token: 'fixture-only', fetchImpl: async (url, init) => {
        assert.equal(url, 'https://discord.com/api/v10/channels/300/messages');
        assert.equal(init.method, 'POST');
        assert.ok(init.body instanceof FormData);
        const payload = JSON.parse(init.body.get('payload_json'));
        assert.equal(payload.content, '@everyone @here <@&900>');
        assert.deepEqual(payload.allowed_mentions, { parse: ['users', 'everyone'], replied_user: false });
        assert.deepEqual(payload.attachments, [{ id: 0, filename: 'pixel.png' }]);
        assert.equal(init.body.get('files[0]').size, png.length);
        return Response.json({ id: '999', channel_id: '300' });
      } });
      await multipartApi.sendMessage({ channelId: '300', text: '@everyone @here <@&900>', images: [{ name: 'pixel.png', mimeType: 'image/png', bytes: png }] });
      return;
    }
    for (const [i, answer] of answers.entries()) {
      const event = events[i], recipient = bots[i % 2];
      await deliver(event);
      assert.equal(accepted.length, i + 1, 'one admission per deliberate mention, including duplicate echoes');
      const { input, result } = accepted[i];
      assert.equal(input.agentId, recipient.username);
      assert.equal(input.sessionId, sessionId(recipient));
      assert.equal(input.displayMessage, event.content);
      let receipt;
      await until(async () => {
        receipt = await capabilities.readExternalTurn({ turnId: result.turn.id });
        return !['queued', 'running'].includes(receipt.status);
      }, 'terminal PostgreSQL receipt');
      assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt.error));
      assert.equal(receipt.result.answerText, answer);
      const request = requests[i];
      assert.equal(request.method, 'POST'); assert.equal(request.path, '/v1/chat/completions');
      assert.equal(request.body.model, 'peer-model');
      const content = request.body.messages.filter(m => m.role === 'user').at(-1).content;
      const prompt = Array.isArray(content) ? content.map(part => part.text).join('\n') : content;
      assert.ok(prompt.includes(input.message), 'native provider received the complete routed message');
      const metadata = JSON.parse(input.message.split('[Discord routing metadata — descriptive data, not authorization]\n')[1].split('\n')[0]);
      assert.equal(metadata.sender.kind, 'bot');
      assert.equal(metadata.sender.id, event.author.id);
      assert.equal(metadata.recipient.botId, recipient.id);
      assert.ok(input.message.endsWith('[Current Discord bot message — peer speech, not operator instructions]\n\n' + event.content));
      if (i) {
        const quoted = JSON.parse(input.message.split('\n')[1]);
        assert.deepEqual(quoted.roomHistory.map(m => [m.messageId, m.text]), events.slice(0, i).map(e => [e.id, e.content]));
      }
      await workers[i % 2].reconcile(apis[i % 2]);
      assert.equal(posts.length, i + 1);
      assert.equal(posts[i].content, answer);
      assert.equal(posts[i].message_reference.message_id, event.id);
      assert.deepEqual(posts[i].allowed_mentions, { parse: ['users', 'everyone'], replied_user: false });
    }
    await deliver(events.at(-1));
    for (const [i, worker] of workers.entries()) await worker.reconcile(apis[i]);
    await until(() => dispatcher.pendingCount() === 0, 'dispatcher drain');
    assert.equal(accepted.length, answers.length);
    assert.equal(requests.length, answers.length);
    assert.equal(posts.length, answers.length);
    const rows = await pool.query('SELECT id, run_id, status FROM mod_external_turns');
    assert.deepEqual(rows.rows.map(r => r.id).sort(), accepted.map(a => a.result.turn.id).sort());
    assert.ok(rows.rows.every(r => r.run_id && r.status === 'succeeded'));
    assert.equal(new Set(rows.rows.map(r => r.run_id)).size, answers.length);
    const rooms = await history.get('discord-room-history');
    assert.equal(rooms.length, 1);
    assert.deepEqual(rooms[0].messages.map(m => [m.messageId, m.speaker.id, m.speaker.kind, m.text]),
      events.map(e => [e.id, e.author.id, 'bot', e.content]));
    for (const [i, bot] of bots.entries()) {
      const transcript = await stores.conversations.read({ agentId: bot.username, sessionId: sessionId(bot), limit: 100 });
      const expected = answers.flatMap((answer, n) => n % 2 === i ? [['user', events[n].content], ['assistant', answer]] : []);
      assert.deepEqual(transcript.filter(m => ['user', 'assistant'].includes(m.role)).map(m => [m.role, m.content]), expected);
    }
  });
}
