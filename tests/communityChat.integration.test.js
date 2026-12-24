/**
 * Community rules, chat rooms and messaging against a real PostgreSQL and Redis.
 *
 * WIPES the database it is given, so it only runs when both variables below are
 * set and point at this machine. It never uses DATABASE_URL from .env.
 *
 *   TEST_DATABASE_URL=postgresql://user@127.0.0.1:55432/vf_test
 *   TEST_REDIS_URL=redis://127.0.0.1:56379
 */
const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env;
const isLocal = (url) => ['127.0.0.1', 'localhost'].includes(new URL(url).hostname);
const enabled = Boolean(TEST_DATABASE_URL && TEST_REDIS_URL && isLocal(TEST_DATABASE_URL) && isLocal(TEST_REDIS_URL));

if (enabled) {
  Object.assign(process.env, {
    DATABASE_URL: TEST_DATABASE_URL,
    DATABASE_SSL: 'false',
    REDIS_URL: TEST_REDIS_URL,
    JWT_SECRET: 'integration-test-secret-at-least-32-chars!!',
    JWT_REFRESH_SECRET: 'integration-test-refresh-at-least-32-chars',
    R2_BUCKET_NAME: 'media',
    R2_ACCESS_KEY_ID: 'x',
    R2_SECRET_ACCESS_KEY: 'x',
    PORT: '0',
    NODE_ENV: 'test',
  });
}

const mockUpload = jest.fn(async (file, key) => `https://cdn.test/${key}`);
jest.mock('../utilities/uploadFilesToR2', () => Object.assign((...args) => mockUpload(...args), {
  getR2PublicUrl: (key) => `https://cdn.test/${key}`,
  deleteFromR2: async () => {},
}));

(enabled ? describe : describe.skip)('Community chat (PostgreSQL + Redis + Socket.IO)', () => {
  const fs = require('fs');
  const path = require('path');
  const request = require('supertest');
  const jwt = require('jsonwebtoken');

  let r2, cleanup; // the stand-in for object storage, and the cleanup job
  let pool, redisClient, server, baseUrl, chatroomModel, importRedisChatHistory, ioClient;
  const users = {}; // admin, moderator, member, outsider, member2 -> { id, token }
  const sockets = [];
  let legacyId;
  let community;
  let rooms; // { general, announcements }

  const api = (method, url, user) => request(server)[method](url).set('Authorization', `Bearer ${users[user].token}`);
  const roomsOf = async (id, user = 'admin') => (await api('get', `/api/communities/${id}/chatrooms`, user)).body.chatrooms;
  const createRoom = (user, chatroomName, messagingPermission = 'everyone', id = community.id) => (
    api('post', `/api/communities/${id}/chatrooms`, user).send({ chatroomName, messagingPermission })
  );
  const deleteRoom = (user, roomId, id = community.id) => api('delete', `/api/communities/${id}/chatrooms/${roomId}`, user);
  const storedMessages = async (roomId) => (await pool.query(
    'SELECT * FROM community_messages WHERE chatroom_id = $1 ORDER BY created_at, id', [roomId]
  )).rows;

  async function connect(user) {
    const socket = ioClient(baseUrl, { transports: ['websocket'], forceNew: true, reconnection: false, auth: { token: users[user].token } });
    sockets.push(socket);
    await new Promise((resolve, reject) => { socket.on('connect', resolve); socket.on('connect_error', reject); });
    socket.received = [];
    socket.onAny((event, payload) => socket.received.push({ event, payload }));
    socket.messages = () => socket.received.filter((e) => e.event === 'newMessage').map((e) => e.payload.content);
    return socket;
  }
  const emit = (socket, event, payload) => socket.timeout(5000).emitWithAck(event, payload);
  const join = (socket, room, communityId = community.id) => emit(socket, 'joinChatroom', { communityId, chatroomId: room.id });
  const send = (socket, room, content, communityId = community.id) => (
    emit(socket, 'sendMessage', { communityId, chatroomId: room.id, message: { content } })
  );
  const waitFor = async (check) => {
    const deadline = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  // Every broadcast takes the same Redis channel in order, so once a marker sent
  // afterwards has arrived, anything that was going to arrive earlier has too.
  const flush = async (socket, room) => {
    const marker = `marker-${Math.random()}`;
    const writer = await connect('admin');
    await join(socket, room);
    await send(writer, room, marker);
    await waitFor(() => socket.messages().includes(marker));
    await pool.query('DELETE FROM community_messages WHERE content = $1', [marker]);
    writer.disconnect();
  };

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    // Bundled with the server package, so the tests need no extra dependency
    ioClient = require(path.join(path.dirname(require.resolve('socket.io')), '..', 'client-dist', 'socket.io.js'));
    pool = require('../db');
    ({ redisClient } = require('../redis/redisClient'));

    // A database as it was before this change, with data in it
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await pool.query('CREATE TABLE _migrations (id SERIAL PRIMARY KEY, name VARCHAR(255) UNIQUE NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    const dir = path.join(__dirname, '..', 'migrations');
    for (const file of fs.readdirSync(dir).filter((f) => /^00[1-7].*\.sql$/.test(f)).sort()) {
      await pool.query(fs.readFileSync(path.join(dir, file), 'utf8'));
      await pool.query('INSERT INTO _migrations (name) VALUES ($1)', [file]);
    }
    for (const name of ['admin', 'moderator', 'member', 'outsider', 'member2']) {
      const { rows } = await pool.query(
        `INSERT INTO users (email, username, full_name, password, is_verified) VALUES ($1, $2, $3, 'x', TRUE) RETURNING id`,
        [`${name}@test.local`, name, `${name} user`]
      );
      users[name] = { id: rows[0].id, token: jwt.sign({ userId: rows[0].id, role: 'entrepreneur' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
    }
    legacyId = (await pool.query(
      `INSERT INTO communities (name, description, created_by, chatrooms, slug, created_at)
       VALUES ('Legacy', 'd', $1, ARRAY['general','announcements','Ideas','ideas','jobs','random'], 'legacy', NOW() - INTERVAL '30 days') RETURNING id`,
      [users.admin.id]
    )).rows[0].id;
    await pool.query(
      `INSERT INTO communities (name, description, created_by, chatrooms, slug) VALUES ('No rooms', 'd', $1, NULL, 'no-rooms')`,
      [users.admin.id]
    );
    await pool.query(`INSERT INTO community_members (community_id, user_id, role) VALUES ($1, $2, 'admin')`, [legacyId, users.admin.id]);

    r2 = await require('./helpers/fakeR2').startFakeR2();
    process.env.R2_ENDPOINT = r2.url;
    // The tests run the job themselves
    cleanup = require('../jobs/chatroomCleanup');
    jest.spyOn(cleanup, 'startChatroomCleanup').mockImplementation(() => {});

    // The real start-up path: connects Redis, subscribes, runs pending migrations, listens
    const app = require('../server');
    server = app.server;
    await app.startServer();
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    await redisClient.flushAll();
    chatroomModel = require('../models/chatroomModel');
    ({ importRedisChatHistory } = require('../migrations/importRedisChatHistory'));
  }, 60000);

  beforeEach(async () => {
    // A community created through the API for every test
    const res = await api('post', '/api/communities', 'admin')
      .send({ name: 'Test', description: 'd', tagline: 't', tags: '["x"]' });
    expect(res.status).toBe(201);
    community = res.body.community;
    await pool.query(
      `INSERT INTO community_members (community_id, user_id, role) VALUES ($1, $2, 'moderator'), ($1, $3, 'member'), ($1, $4, 'member')`,
      [community.id, users.moderator.id, users.member.id, users.member2.id]
    );
    const list = await roomsOf(community.id);
    rooms = { general: list[0], announcements: list[1] };
  });

  afterAll(() => r2.close());

  afterEach(() => sockets.splice(0).forEach((s) => s.disconnect()));

  describe('migration 008', () => {
    test('keeps every existing room, with safe permissions', async () => {
      const list = await roomsOf(legacyId);
      expect(list.map((r) => [r.name, r.type, r.messagingPermission])).toEqual([
        ['general', 'general', 'everyone'],
        ['announcements', 'announcements', 'admins_moderators'],
        ['Ideas', 'custom', 'everyone'],
        ['ideas', 'custom', 'everyone'],
        ['jobs', 'custom', 'everyone'],
        ['random', 'custom', 'everyone'],
      ]);
    });

    test('gives a community without rooms both default rooms', async () => {
      const { rows } = await pool.query(`SELECT id FROM communities WHERE slug = 'no-rooms'`);
      expect((await chatroomModel.listRooms(rows[0].id)).map((r) => r.name)).toEqual(['general', 'announcements']);
    });

    test('running migrations again changes nothing', async () => {
      const { runMigrations } = require('../migrations/runner');
      expect((await runMigrations({ silent: true })).appliedCount).toBe(0);
    });

    test('the database rejects a message whose room belongs to another community', async () => {
      await expect(pool.query(
        `INSERT INTO community_messages (id, community_id, chatroom_id, content) VALUES ('x', $1, $2, 'x')`,
        [legacyId, rooms.general.id]
      )).rejects.toMatchObject({ code: '23503' });
    });
  });

  describe('Redis history import', () => {
    const push = (key, message) => redisClient.lPush(key, JSON.stringify(message));

    test('dry run writes nothing, apply copies to the right room once, uncertain messages are skipped', async () => {
      await redisClient.flushAll();
      const now = Date.now();
      const jobs = (await roomsOf(legacyId)).find((r) => r.name === 'jobs');
      const general = (await roomsOf(legacyId)).find((r) => r.name === 'general');
      await push('community:legacy:chatroom:jobs', { id: 'a', userId: String(users.member.id), content: 'by slug', timestamp: now, reactions: [{ emoji: '👍', count: 1, users: ['1'] }], isPinned: true });
      await push(`community:${legacyId}:chatroom:general`, { id: 'a', userId: '999999', content: 'by id', timestamp: now, reactions: [] });
      await push('community:legacy:chatroom:general', { id: 'old', userId: '1', content: 'previous owner of slug', timestamp: now - 90 * 86400000 });
      await push('community:legacy:chatroom:never-existed', { id: 'b', userId: '1', content: 'x', timestamp: now });
      await push('community:gone:chatroom:general', { id: 'c', userId: '1', content: 'x', timestamp: now });
      await redisClient.sAdd('community:legacy:online', '1');

      const log = () => {};
      expect(await importRedisChatHistory({ log })).toMatchObject({ found: 5, imported: 2, skipped: 3 });
      expect((await pool.query('SELECT 1 FROM community_messages WHERE community_id = $1', [legacyId])).rowCount).toBe(0);

      expect(await importRedisChatHistory({ apply: true, log })).toMatchObject({ imported: 2, skipped: 3 });
      expect(await importRedisChatHistory({ apply: true, log })).toMatchObject({ imported: 0, alreadyPresent: 2 });
      expect((await storedMessages(jobs.id)).map((m) => [m.content, m.sender_id, m.is_pinned])).toEqual([['by slug', users.member.id, true]]);
      expect((await storedMessages(general.id)).map((m) => [m.content, m.sender_id])).toEqual([['by id', null]]);
      expect(await redisClient.lLen('community:legacy:chatroom:jobs')).toBe(1); // source untouched
    });
  });

  describe('community rules', () => {
    const save = (user, rules) => api('put', `/api/communities/${community.slug}`, user).field('rules', typeof rules === 'string' ? rules : JSON.stringify(rules));
    const load = async (user) => (await api('get', `/api/communities/${community.slug}`, user)).body.rules;

    test.each(['admin', 'moderator'])('%s saves rules and everyone reads them back from the database', async (user) => {
      const res = await save(user, [' Be kind ', '', 'No spam']);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body.rules)).toEqual(['Be kind', 'No spam']);
      const { rows } = await pool.query('SELECT rules FROM communities WHERE id = $1', [community.id]);
      expect(JSON.parse(rows[0].rules)).toEqual(['Be kind', 'No spam']);
      expect(JSON.parse(await load('member'))).toEqual(['Be kind', 'No spam']);
    });

    test.each(['member', 'outsider'])('%s cannot change rules', async (user) => {
      await save('admin', ['Original']);
      expect((await save(user, ['Hacked'])).status).toBe(403);
      expect(JSON.parse(await load('admin'))).toEqual(['Original']);
    });

    test('malformed rules are refused and the stored rules stay', async () => {
      await save('admin', ['Original']);
      for (const bad of ['not json', '{"a":1}', '[1]', JSON.stringify(['x'.repeat(501)])]) {
        expect((await save('admin', bad)).status).toBe(400);
      }
      expect(JSON.parse(await load('admin'))).toEqual(['Original']);
    });

    test('a failing database write is reported as an error', async () => {
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const realQuery = pool.query.bind(pool);
      const query = jest.spyOn(pool, 'query').mockImplementation((sql, ...rest) => (
        String(sql).includes('SET rules') ? Promise.reject(new Error('db down')) : realQuery(sql, ...rest)
      ));
      const res = await save('admin', ['Lost']);
      query.mockRestore();
      spy.mockRestore();
      expect(res.status).toBe(500);
    });
  });

  describe('message isolation', () => {
    test('messages reach and are stored in their own room only', async () => {
      const { chatroom: custom } = (await createRoom('admin', 'Project Ideas')).body;
      const targets = [rooms.general, rooms.announcements, custom];
      const writer = await connect('admin');
      const readers = [];
      for (const room of targets) {
        const reader = await connect('member');
        expect(await join(reader, room)).toMatchObject({ success: true, chatroomId: room.id, messages: [] });
        readers.push(reader);
      }
      for (const room of targets) expect(await send(writer, room, `for ${room.name}`)).toMatchObject({ success: true });

      for (const [i, room] of targets.entries()) {
        await waitFor(() => readers[i].messages().length > 0);
        await flush(readers[i], room);
        expect(readers[i].messages().filter((m) => !m.startsWith('marker'))).toEqual([`for ${room.name}`]);
        const [stored] = await storedMessages(room.id);
        expect(stored).toMatchObject({ community_id: community.id, chatroom_id: room.id, sender_id: users.admin.id, content: `for ${room.name}` });
        expect(stored.id).toBeTruthy();
        expect(stored.created_at).toBeInstanceOf(Date);
        // "refresh": a brand new connection loads the same single message
        const again = await join(await connect('member'), room);
        expect(again.messages.map((m) => m.content)).toEqual([`for ${room.name}`]);
      }
    });

    test('REGRESSION: after switching rooms, the previous room is no longer received', async () => {
      const reader = await connect('member');
      const writer = await connect('admin');
      await join(reader, rooms.general);
      await join(reader, rooms.announcements);
      await send(writer, rooms.general, 'general only');
      await flush(reader, rooms.announcements);
      expect(reader.messages()).not.toContain('general only');
    });

    test('switching rooms quickly ends in the last room only', async () => {
      const reader = await connect('member');
      const writer = await connect('admin');
      const results = await Promise.all([rooms.general, rooms.announcements, rooms.general, rooms.announcements].map((r) => join(reader, r)));
      expect(results[3]).toMatchObject({ success: true, chatroomId: rooms.announcements.id });
      await send(writer, rooms.general, 'stale room');
      await send(writer, rooms.announcements, 'current room');
      await waitFor(() => reader.messages().includes('current room'));
      expect(reader.messages()).toEqual(['current room']);
    });

    test('a room cannot be reached through another community', async () => {
      const socket = await connect('admin'); // admin of both communities
      const legacyGeneral = (await roomsOf(legacyId))[0];
      expect(await join(socket, legacyGeneral, community.id)).toMatchObject({ code: 'ROOM_NOT_FOUND' });
      expect(await send(socket, legacyGeneral, 'x', community.id)).toMatchObject({ code: 'ROOM_NOT_FOUND' });
      expect((await api('get', `/api/communities/${community.id}/chatrooms/${legacyGeneral.id}/messages`, 'admin')).status).toBe(404);
    });

    test('history pages stay within the room and skip or repeat nothing', async () => {
      await pool.query(
        `INSERT INTO community_messages (id, community_id, chatroom_id, sender_id, content, created_at)
         SELECT 'm' || n, $1, $2, $3, 'msg ' || n, NOW() - INTERVAL '1 hour' + (n / 2) * INTERVAL '1 second'
         FROM generate_series(1, 120) n`,
        [community.id, rooms.general.id, users.admin.id]
      );
      const first = await join(await connect('member'), rooms.general);
      expect([first.messages.length, first.hasMore]).toEqual([50, true]);
      const seen = [...first.messages];
      let hasMore = true;
      while (hasMore) {
        const { body } = await api('get', `/api/communities/${community.id}/chatrooms/${rooms.general.id}/messages`, 'member')
          .query({ beforeTimestamp: seen[0].timestamp, beforeId: seen[0].id });
        seen.unshift(...body.messages);
        hasMore = body.hasMore;
      }
      expect(seen).toHaveLength(120);
      expect(new Set(seen.map((m) => m.id)).size).toBe(120);
      expect(seen.every((m) => m.chatroomId === rooms.general.id)).toBe(true);
    });
  });

  describe('sending is idempotent', () => {
    const { randomUUID } = require('crypto');
    const sendAs = (socket, id, content, room = rooms.general) => emit(socket, 'sendMessage', {
      communityId: community.slug, chatroomId: room.id, message: { id, content },
    });

    test('the stored message keeps the client id, so the sender can match it', async () => {
      const id = randomUUID();
      const socket = await connect('member');
      await join(socket, rooms.general);
      const { message } = await sendAs(socket, id, 'hi');
      expect(message).toMatchObject({ id, content: 'hi', userId: String(users.member.id), userName: 'member user', chatroomId: rooms.general.id });
      await waitFor(() => socket.messages().length === 1);
      expect(socket.received.find((e) => e.event === 'newMessage').payload).toEqual(message);
    });

    test('retries, even simultaneous and from a new connection, create and broadcast one message', async () => {
      const id = randomUUID();
      const [a, b, reader] = [await connect('member'), await connect('member'), await connect('admin')];
      await join(reader, rooms.general);
      const results = await Promise.all([sendAs(a, id, 'once'), sendAs(a, id, 'once'), sendAs(b, id, 'once'), sendAs(b, id, 'once')]);
      for (const r of results) expect(r).toMatchObject({ success: true, message: { id, content: 'once' } });
      expect(await sendAs(b, id, 'changed on retry')).toMatchObject({ message: { content: 'once' } });
      await flush(reader, rooms.general);
      expect(reader.messages().filter((m) => !m.startsWith('marker'))).toEqual(['once']);
      expect(await storedMessages(rooms.general.id)).toHaveLength(1);
    });

    test('another user cannot claim or read a message through its id', async () => {
      const id = randomUUID();
      await sendAs(await connect('admin'), id, 'mine');
      const res = await sendAs(await connect('member'), id, 'stolen');
      expect(res).toEqual({ error: 'Message could not be sent. Please try again.', code: 'SEND_FAILED' });
    });

    test('an unusable id is replaced by the server', async () => {
      const { message } = await sendAs(await connect('member'), '../x', 'hi');
      expect(message.id).toMatch(/^[0-9a-f-]{36}$/);
    });

    test('messages sent quickly by one user keep their order, also when one is refused', async () => {
      const reader = await connect('admin');
      await join(reader, rooms.general);
      const socket = await connect('member');
      const results = await Promise.all(['a', 'b', ' ', 'c', 'd'].map((content) => sendAs(socket, randomUUID(), content)));
      expect(results[2]).toMatchObject({ code: 'MESSAGE_EMPTY' });
      await waitFor(() => reader.messages().length === 4);
      expect(reader.messages()).toEqual(['a', 'b', 'c', 'd']);
      const times = results.filter((r) => r.message).map((r) => r.message.timestamp);
      expect([...times].sort()).toEqual(times);
    });

    test('two users sending at once are all delivered and read back in the same order', async () => {
      const [a, b] = [await connect('admin'), await connect('member')];
      await join(a, rooms.general);
      await join(b, rooms.general);
      await Promise.all(Array.from({ length: 20 }, (_, i) => sendAs(i % 2 ? a : b, randomUUID(), `m${i}`)));
      await waitFor(() => a.messages().length === 20 && b.messages().length === 20);
      expect(a.messages()).toEqual(b.messages());
      const { messages } = await join(await connect('member2'), rooms.general);
      expect(messages.map((m) => m.content).sort()).toEqual(a.messages().sort());
    });
  });

  describe('identity and membership', () => {
    test('sockets without a valid token are refused', async () => {
      for (const auth of [{}, { token: 'bad' }]) {
        const socket = ioClient(baseUrl, { transports: ['websocket'], forceNew: true, reconnection: false, auth });
        sockets.push(socket);
        const err = await new Promise((resolve) => socket.on('connect_error', resolve));
        expect(err.message).toBe('UNAUTHORIZED');
      }
    });

    test('a forged sender id is ignored', async () => {
      const socket = await connect('member');
      await emit(socket, 'sendMessage', {
        communityId: community.id, chatroomId: rooms.general.id, userId: users.admin.id,
        message: { userId: users.admin.id, userName: 'admin', content: 'who am I' },
      });
      expect((await storedMessages(rooms.general.id))[0].sender_id).toBe(users.member.id);
    });

    test('non-members can neither read nor send', async () => {
      const socket = await connect('outsider');
      expect(await join(socket, rooms.general)).toMatchObject({ code: 'NOT_A_MEMBER' });
      expect(await send(socket, rooms.general, 'x')).toMatchObject({ code: 'NOT_A_MEMBER' });
      expect(await emit(socket, 'joinCommunity', { communityId: community.id })).toMatchObject({ code: 'NOT_A_MEMBER' });
      expect((await api('get', `/api/communities/${community.id}/chatrooms`, 'outsider')).status).toBe(403);
      expect((await api('get', `/api/communities/${community.id}/chatrooms/${rooms.general.id}/messages`, 'outsider')).status).toBe(403);
    });

    test('joinCommunity cannot be used to listen to a chat room', async () => {
      const spy = await connect('outsider');
      await emit(spy, 'joinCommunity', { communityId: `chatroom:${rooms.general.id}` });
      await emit(spy, 'joinCommunity', { communityId: 'global' });
      const reader = await connect('member');
      await join(reader, rooms.general);
      await send(await connect('admin'), rooms.general, 'private');
      await waitFor(() => reader.messages().includes('private'));
      await emit(spy, 'requestUserStatus', { userId: '1' }); // round trip
      expect(spy.messages()).toEqual([]);
    });

    test('a removed member stops receiving on an already open connection', async () => {
      const kicked = await connect('member2');
      await join(kicked, rooms.general);
      const stays = await connect('member');
      await join(stays, rooms.general);
      expect((await api('delete', `/api/communities/${community.id}/members/${users.member2.id}`, 'admin')).status).toBe(200);
      await waitFor(() => kicked.received.some((e) => e.event === 'communityMembershipEnded'));
      await send(await connect('admin'), rooms.general, 'after removal');
      await waitFor(() => stays.messages().includes('after removal'));
      expect(await send(kicked, rooms.general, 'still here?')).toMatchObject({ code: 'NOT_A_MEMBER' });
      expect(kicked.messages()).toEqual([]);
    });
  });

  describe('posting permissions', () => {
    test.each(['admin', 'moderator'])('%s can post announcements', async (user) => {
      expect(await send(await connect(user), rooms.announcements, 'news')).toMatchObject({ success: true });
    });

    test('a member reads announcements live and in history but cannot post by any socket event', async () => {
      const member = await connect('member');
      expect(await join(member, rooms.announcements)).toMatchObject({ success: true, canPost: false, role: 'member' });
      expect(await send(member, rooms.announcements, 'spam')).toEqual({
        error: 'Only admins and moderators can post announcements.', code: 'POSTING_RESTRICTED',
      });
      mockUpload.mockClear();
      expect(await emit(member, 'sendMediaFiles', {
        communityId: community.id, chatroomId: rooms.announcements.id,
        message: { content: '', attachments: [{ buffer: Buffer.from('x'), ext: 'png', contentType: 'image/png' }] },
      })).toMatchObject({ code: 'POSTING_RESTRICTED' });
      expect(mockUpload).not.toHaveBeenCalled();
      expect(await storedMessages(rooms.announcements.id)).toEqual([]);

      await send(await connect('admin'), rooms.announcements, 'news');
      await waitFor(() => member.messages().includes('news'));
      const history = await api('get', `/api/communities/${community.id}/chatrooms/${rooms.announcements.id}/messages`, 'member');
      expect(history.body.messages.map((m) => m.content)).toEqual(['news']);
    });

    test('the model rejects a member even if every earlier check were skipped', async () => {
      await expect(chatroomModel.createMessage({
        communityId: community.id, chatroomId: rooms.announcements.id, userId: users.member.id, content: 'x',
      })).rejects.toMatchObject({ code: 'POSTING_RESTRICTED' });
    });

    test('role changes apply to a connection that is already open', async () => {
      const socket = await connect('member');
      await emit(socket, 'joinCommunity', { communityId: community.id });
      await join(socket, rooms.announcements);
      expect(await send(socket, rooms.announcements, 'a')).toMatchObject({ code: 'POSTING_RESTRICTED' });
      await api('put', `/api/communities/${community.id}/members/${users.member.id}/promote`, 'admin');
      const { message: { id: messageId } } = await send(socket, rooms.announcements, 'as moderator');
      expect(messageId).toBeTruthy();
      await api('put', `/api/communities/${community.id}/members/${users.member.id}/demote`, 'admin');
      expect(await send(socket, rooms.announcements, 'b')).toMatchObject({ code: 'POSTING_RESTRICTED' });
      // rewriting an old announcement would be posting too
      expect(await emit(socket, 'editMessage', { communityId: community.id, chatroomId: rooms.announcements.id, messageId, newContent: 'b' }))
        .toMatchObject({ code: 'POSTING_RESTRICTED' });
      await waitFor(() => socket.received.filter((e) => e.event === 'memberRoleChanged').length === 2);
    });

    test('custom rooms follow the permission chosen at creation', async () => {
      const open = (await createRoom('admin', 'open', 'everyone')).body.chatroom;
      const restricted = (await createRoom('admin', 'staff', 'admins_moderators')).body.chatroom;
      const member = await connect('member');
      const moderator = await connect('moderator');
      expect(await send(member, open, 'hi')).toMatchObject({ success: true });
      expect(await join(member, restricted)).toMatchObject({ success: true, canPost: false });
      expect(await send(member, restricted, 'hi')).toMatchObject({ code: 'POSTING_RESTRICTED' });
      expect(await send(moderator, restricted, 'hi')).toMatchObject({ success: true });
    });

    test('edit, delete, pin and react are limited to the right people and room', async () => {
      const [admin, member, member2] = [await connect('admin'), await connect('member'), await connect('member2')];
      await join(member, rooms.general);
      const { message: { id: messageId } } = await send(member, rooms.general, 'mine');
      const on = (room) => ({ communityId: community.id, chatroomId: room.id, messageId });
      expect(await emit(member2, 'editMessage', { ...on(rooms.general), newContent: 'x' })).toMatchObject({ code: 'FORBIDDEN' });
      expect(await emit(member2, 'deleteMessage', on(rooms.general))).toMatchObject({ code: 'FORBIDDEN' });
      expect(await emit(member, 'pinMessage', { ...on(rooms.general), isPinned: true })).toMatchObject({ code: 'FORBIDDEN' });
      expect(await emit(admin, 'deleteMessage', on(rooms.announcements))).toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

      expect(await emit(member, 'editMessage', { ...on(rooms.general), newContent: 'edited' })).toMatchObject({ success: true });
      expect(await emit(admin, 'pinMessage', { ...on(rooms.general), isPinned: true })).toMatchObject({ success: true });
      await Promise.all([admin, member, member2].map((s) => emit(s, 'reactToMessage', { ...on(rooms.general), emoji: '👍' })));
      const [stored] = await storedMessages(rooms.general.id);
      expect(stored).toMatchObject({ content: 'edited', edited: true, is_pinned: true });
      expect(stored.reactions[0].count).toBe(3); // concurrent reactions are all counted
      expect(await emit(admin, 'deleteMessage', on(rooms.general))).toMatchObject({ success: true });
      await waitFor(() => member.received.some((e) => e.event === 'messageDeleted' && e.payload.messageId === messageId));
    });

    test('files are uploaded under a server-chosen name', async () => {
      mockUpload.mockClear();
      const res = await emit(await connect('member'), 'sendMediaFiles', {
        communityId: community.id, chatroomId: rooms.general.id,
        message: { id: '../../evil', content: 'pic', attachments: [{ buffer: Buffer.from('x'), ext: '/../../sh', contentType: 'image/png' }] },
      });
      expect(res).toMatchObject({ success: true });
      expect(mockUpload.mock.calls[0][1]).toBe(`communityMedia/${community.id}/${res.message.id}_0.sh`);
      fs.unlinkSync(mockUpload.mock.calls[0][0]); // the mocked upload does not clean up
    });
  });

  describe('community administration', () => {
    const general = (user) => api('put', `/api/communities/${community.id}/general-settings`, user)
      .send({ name: 'Renamed', description: 'new', tagline: 'new', tags: ['new'] });
    const warn = (user, target) => api('post', `/api/communities/${community.id}/members/${target}/warn`, user);
    const settingsUrl = (target) => `/api/communities/${community.id}/settings/${users[target].id}`;
    const prefs = { all_messages: false, mentions: false, reactions: true, announcements: false };

    test('only an admin can change general settings', async () => {
      for (const user of ['moderator', 'member', 'outsider']) expect((await general(user)).status).toBe(403);
      const before = await pool.query('SELECT name FROM communities WHERE id = $1', [community.id]);
      expect(before.rows[0].name).toBe('Test');
      const res = await general('admin');
      expect([res.status, res.body.community.name]).toEqual([200, 'Renamed']);
    });

    test('only an admin can warn, and only members of that community', async () => {
      const email = jest.spyOn(require('../utilities/emailUtils'), 'sendReportWarningEmail').mockResolvedValue();
      for (const user of ['moderator', 'member', 'outsider']) expect((await warn(user, users.member2.id)).status).toBe(403);
      expect((await warn('admin', users.outsider.id)).status).toBe(404);
      expect((await warn('admin', 'abc')).status).toBe(404);
      expect(email).not.toHaveBeenCalled();
      expect((await warn('admin', users.member2.id)).status).toBe(200);
      expect(email).toHaveBeenCalledTimes(1);
      expect(email.mock.calls[0][0]).toBe('member2@test.local');
      email.mockRestore();
    });

    test('notification settings belong to their owner, even from admins', async () => {
      for (const user of ['admin', 'member2', 'outsider']) {
        expect((await api('get', settingsUrl('member'), user)).status).toBe(403);
        expect((await api('post', settingsUrl('member'), user).send(prefs)).status).toBe(403);
      }
      expect((await api('post', settingsUrl('outsider'), 'outsider').send(prefs)).status).toBe(403);
      expect((await api('post', settingsUrl('member'), 'member').send(prefs)).status).toBe(200);
      expect((await api('get', settingsUrl('member'), 'member')).body).toMatchObject(prefs);
    });

    test('only an admin can remove a member', async () => {
      const remove = (user) => api('delete', `/api/communities/${community.id}/members/${users.member2.id}`, user);
      for (const user of ['moderator', 'member', 'outsider']) expect((await remove(user)).status).toBe(403);
      expect((await remove('admin')).status).toBe(200);
    });
  });

  describe('room creation', () => {
    test('admins and moderators can create, members and outsiders cannot', async () => {
      expect((await createRoom('admin', 'one')).status).toBe(201);
      expect((await createRoom('moderator', 'two')).status).toBe(201);
      expect((await createRoom('member', 'three')).status).toBe(403);
      expect((await createRoom('outsider', 'four')).status).toBe(403);
      expect((await roomsOf(community.id)).map((r) => r.name)).toEqual(['general', 'announcements', 'one', 'two']);
    });

    test('name and permission are validated, duplicates ignore case and spacing', async () => {
      expect((await createRoom('admin', '   ')).status).toBe(400);
      expect((await createRoom('admin', 'x'.repeat(51))).status).toBe(400);
      expect((await createRoom('admin', 'ok', 'nobody')).status).toBe(400);
      expect((await createRoom('admin', 'ok', null)).status).toBe(400);
      expect((await createRoom('admin', '  My Room ')).body.chatroom.name).toBe('my-room');
      for (const taken of ['MY room', 'my-room', 'General', ' ANNOUNCEMENTS ']) {
        expect((await createRoom('admin', taken)).status).toBe(409);
      }
    });

    test('a sixth room is refused, and deleting one frees a place', async () => {
      const created = [];
      for (const name of ['a', 'b', 'c']) created.push((await createRoom('admin', name)).body.chatroom);
      const sixth = await createRoom('admin', 'd');
      expect([sixth.status, sixth.body.error]).toEqual([409, 'You have reached the maximum of 5 chat rooms for this community.']);
      expect((await deleteRoom('admin', created[0].id)).status).toBe(200);
      expect((await createRoom('admin', 'd')).status).toBe(201);
      expect((await createRoom('admin', 'e')).status).toBe(409);
    });

    test('concurrent requests cannot exceed the limit or duplicate a name', async () => {
      const results = await Promise.all([
        ...Array.from({ length: 12 }, (_, i) => createRoom(i % 2 ? 'admin' : 'moderator', `room-${i}`)),
        ...Array.from({ length: 4 }, () => createRoom('admin', 'same')),
      ]);
      expect(results.filter((r) => r.status === 201)).toHaveLength(3);
      expect(results.filter((r) => r.status === 409)).toHaveLength(13);
      const names = (await roomsOf(community.id)).map((r) => r.name);
      expect(names).toHaveLength(5);
      expect(new Set(names).size).toBe(5);
      // the legacy column mirrors the table
      const { rows } = await pool.query('SELECT chatrooms FROM communities WHERE id = $1', [community.id]);
      expect(rows[0].chatrooms).toEqual(names);
    });

    test('communities do not share the limit or names', async () => {
      for (const name of ['a', 'b', 'c']) await createRoom('admin', name);
      const { body } = await api('post', '/api/communities', 'admin').send({ name: 'Other', description: 'd', tagline: 't', tags: '[]' });
      expect((await createRoom('admin', 'a', 'everyone', body.community.id)).status).toBe(201);
    });
  });

  describe('room deletion', () => {
    test('default rooms are protected, members and foreign communities are refused', async () => {
      const room = (await createRoom('admin', 'temp')).body.chatroom;
      for (const user of ['admin', 'moderator']) {
        expect((await deleteRoom(user, rooms.general.id)).status).toBe(403);
        expect((await deleteRoom(user, rooms.announcements.id)).status).toBe(403);
      }
      expect((await deleteRoom('member', room.id)).status).toBe(403);
      expect((await deleteRoom('outsider', room.id)).status).toBe(403);
      expect((await deleteRoom('admin', room.id, legacyId)).status).toBe(404);
      expect((await deleteRoom('admin', 'abc')).status).toBe(404);
      expect(await roomsOf(community.id)).toHaveLength(3);
    });

    test('a deleted room closes for open connections and keeps its messages', async () => {
      const room = (await createRoom('admin', 'temp')).body.chatroom;
      const member = await connect('member');
      await emit(member, 'joinCommunity', { communityId: community.slug });
      await join(member, room);
      await send(member, room, 'keep me');

      expect((await deleteRoom('moderator', room.id)).status).toBe(200);
      await waitFor(() => member.received.some((e) => e.event === 'chatroomsUpdated'));
      const { payload } = member.received.find((e) => e.event === 'chatroomsUpdated');
      expect(payload.chatrooms.map((r) => r.name)).toEqual(['general', 'announcements']);

      expect(await send(member, room, 'too late')).toMatchObject({ code: 'ROOM_NOT_FOUND' });
      expect(await join(member, room)).toMatchObject({ code: 'ROOM_NOT_FOUND' });
      expect((await api('get', `/api/communities/${community.id}/chatrooms/${room.id}/messages`, 'admin')).status).toBe(404);
      expect((await deleteRoom('admin', room.id)).status).toBe(200); // double submit
      expect((await pool.query('SELECT deleted_by FROM community_chatroom_deletions WHERE chatroom_id = $1', [room.id])).rows).toEqual([{ deleted_by: users.moderator.id }]);
      expect((await storedMessages(room.id)).map((m) => m.content)).toEqual(['keep me']);

      // the name is free again and the new room starts empty
      const again = (await createRoom('admin', 'temp')).body.chatroom;
      expect(again.id).not.toBe(room.id);
      expect((await join(member, again)).messages).toEqual([]);
    });

    test('only an admin can delete the community and its history', async () => {
      expect((await api('delete', `/api/communities/${community.id}`, 'outsider')).status).toBe(403);
      expect((await api('delete', `/api/communities/${community.id}`, 'moderator')).status).toBe(403);
      await send(await connect('admin'), rooms.general, 'x');
      expect((await api('delete', `/api/communities/${community.id}`, 'admin')).status).toBe(200);
    });
  });

  describe('deleted rooms: archive, restore and purge', () => {
    const format = require('../utilities/chatroomArchiveFormat');
    let room;
    let member;
    const base = () => `/api/communities/${community.id}/chatrooms`;
    const restore = (user, id = room.id) => api('post', `${base()}/${id}/restore`, user);
    const deletedRooms = async (user = 'admin') => (await api('get', `${base()}/deleted`, user)).body;
    const record = async (id = room.id) => (await pool.query(
      'SELECT * FROM community_chatroom_deletions WHERE chatroom_id = $1 ORDER BY id DESC LIMIT 1', [id]
    )).rows[0];
    const archives = () => [...r2.objects.keys()].filter((name) => name.includes('chatroomArchives/'));
    const readArchive = async () => {
      const row = await record();
      return format.unpack(r2.objects.get(row.archive_location).body, row.archive_key, `chatroom-deletion:${row.id}:${row.chatroom_id}`);
    };
    const texts = async (id = room.id) => (await storedMessages(id)).map((m) => m.content);
    /** Moves the deletion 31 days into the past. */
    const expire = () => pool.query(
      `UPDATE community_chatroom_deletions SET deleted_at = deleted_at - INTERVAL '31 days', purge_after = purge_after - INTERVAL '31 days' WHERE chatroom_id = $1`, [room.id]
    );
    const retryNow = () => pool.query('UPDATE community_chatroom_deletions SET next_attempt_at = NULL');
    const quietly = async (fn) => {
      const spies = ['error', 'warn'].map((level) => jest.spyOn(console, level).mockImplementation(() => {}));
      try { return await fn(); } finally { spies.forEach((spy) => spy.mockRestore()); }
    };

    beforeEach(async () => {
      await cleanup.runChatroomCleanup(); // whatever earlier tests left behind
      r2.objects.clear();
      r2.failing = null;
      room = (await createRoom('admin', 'secret', 'admins_moderators')).body.chatroom;
      member = await connect('moderator');
      await send(member, room, `hello @(admin|${users.admin.id})`);
      const { message } = await send(member, room, 'second');
      const on = { communityId: community.id, chatroomId: room.id, messageId: message.id };
      await emit(member, 'reactToMessage', { ...on, emoji: '👍' });
      await emit(member, 'pinMessage', { ...on, isPinned: true });
      await emit(member, 'editMessage', { ...on, newContent: 'second, edited' });
      await emit(member, 'sendMessage', { communityId: community.id, chatroomId: room.id, message: { content: 'reply', replyToMessageId: message.id } });
      await emit(member, 'sendMediaFiles', { communityId: community.id, chatroomId: room.id, message: { content: 'file', attachments: [{ buffer: Buffer.from('x'), ext: 'png', contentType: 'image/png' }] } });
      const file = (await storedMessages(room.id)).find((m) => m.attachments.length).attachments[0];
      room.file = `media${new URL(file.url).pathname}`;
      r2.objects.set(room.file, { body: Buffer.from('picture') });
      r2.objects.set('media/communityMedia/1/other.png', { body: Buffer.from('unrelated') });
    });

    test('deleting writes an encrypted, complete archive and schedules the purge in 30 days', async () => {
      const before = await storedMessages(room.id);
      await api('post', `/api/communities/${community.id}/reports`, 'member').send({ reportedType: 'message', reportedId: before[0].id, reason: 'r' });
      const { status, body } = await deleteRoom('moderator', room.id);
      expect([status, body.archived]).toEqual([200, true]);

      const row = await record();
      expect(row).toMatchObject({
        community_id: community.id, room_name: 'secret', community_name: 'Test', messaging_permission: 'admins_moderators',
        deleted_by: users.moderator.id, archive_status: 'verified', purge_status: 'scheduled', message_count: 4, last_error: null, lease_until: null,
      });
      expect(row.purge_after - row.deleted_at).toBe(30 * 86400000);
      expect(body.deletedChatroom).toMatchObject({ name: 'secret', messageCount: 4, purgeAfter: row.purge_after.toISOString() });

      const [head, ...records] = await readArchive();
      expect(head).toMatchObject({ type: 'room', row: { id: room.id, community_id: community.id, name: 'secret', messaging_permission: 'admins_moderators', created_by: users.admin.id } });
      const byId = (a, b) => (a.id < b.id ? -1 : 1);
      expect(records.filter((r) => r.type === 'message').map((r) => r.row).sort(byId)).toEqual(JSON.parse(JSON.stringify(before)).sort(byId));
      expect(records.filter((r) => r.type === 'report')).toHaveLength(1);

      // Nothing readable in the bucket, and nothing secret in what the app answers
      const stored = r2.objects.get(row.archive_location);
      for (const text of ['hello', 'second', 'secret']) expect(stored.body.includes(text)).toBe(false);
      expect(stored.headers).toMatchObject({ 'x-amz-meta-deleted-at': row.deleted_at.toISOString(), 'x-amz-meta-purge-after': row.purge_after.toISOString() });
      const answer = JSON.stringify([body, await deletedRooms()]);
      for (const secret of [row.archive_key, row.archive_location, 'chatroomArchives']) expect(answer).not.toContain(secret);
      await expect(format.unpack(stored.body, format.createKey(), `chatroom-deletion:${row.id}:${row.chatroom_id}`)).rejects.toThrow();
    });

    test('only admins and moderators see deleted rooms, only admins restore them', async () => {
      await deleteRoom('admin', room.id);
      expect(await deletedRooms('admin')).toMatchObject({ canRestore: true, retentionDays: 30, deletedChatrooms: [{ id: room.id, deletedBy: 'admin user' }] });
      expect(await deletedRooms('moderator')).toMatchObject({ canRestore: false, deletedChatrooms: [{ id: room.id }] });
      for (const user of ['member', 'outsider']) expect((await api('get', `${base()}/deleted`, user)).status).toBe(403);
      for (const user of ['moderator', 'member', 'outsider']) expect((await restore(user)).status).toBe(403);
      expect((await request(server).post(`${base()}/${room.id}/restore`)).status).toBe(401);
      expect((await api('post', `/api/communities/${legacyId}/chatrooms/${room.id}/restore`, 'admin')).status).toBe(404);
      expect((await restore('admin', 'abc')).status).toBe(404);
      expect((await restore('admin', rooms.general.id)).status).toBe(404);
    });

    test('old Redis lists of the room move into the archive, all other keys stay', async () => {
      const own = [`community:${community.id}:chatroom:secret`, `community:${community.slug}:chatroom:secret`];
      const others = [`community:${community.id}:chatroom:general`, `community:${legacyId}:chatroom:secret`, 'community:other:chatroom:secret'];
      for (const key of [...own, ...others]) await redisClient.rPush(key, [`a ${key}`, `b ${key}`]);
      await redisClient.sAdd(`community:${community.id}:online`, '1');
      await deleteRoom('admin', room.id);
      for (const key of own) expect(await redisClient.exists(key)).toBe(0);
      for (const key of others) expect(await redisClient.lLen(key)).toBe(2);
      expect(await redisClient.exists(`community:${community.id}:online`)).toBe(1);
      expect((await readArchive()).filter((r) => r.type === 'redis').map((r) => r.key).sort()).toEqual([...own].sort());
      await restore('admin');
      for (const key of own) expect(await redisClient.lRange(key, 0, -1)).toEqual([`a ${key}`, `b ${key}`]);
      await redisClient.del([...own, ...others]);
    });

    test.each([
      ['storing the archive fails', 'PUT'],
      ['the archive cannot be read back', 'GET'],
    ])('when %s, the room closes but no purge is scheduled, and it is retried', async (_name, method) => {
      r2.failing = (m) => m === method;
      const { status, body } = await quietly(() => deleteRoom('admin', room.id));
      expect([status, body.archived]).toEqual([200, false]);
      expect(body.message).toMatch(/backup is not complete/);
      expect(await send(member, room, 'x')).toMatchObject({ code: 'ROOM_NOT_FOUND' });
      expect(await record()).toMatchObject({ archive_status: 'failed', purge_status: 'not_scheduled', purge_after: null, attempts: 1 });
      expect(await texts()).toHaveLength(4);

      r2.failing = null;
      expect((await cleanup.runChatroomCleanup()).processed).toBe(0); // waits before trying again
      await retryNow();
      expect(await cleanup.runChatroomCleanup()).toEqual({ processed: 1, failed: 0 });
      expect(await record()).toMatchObject({ archive_status: 'verified', purge_status: 'scheduled', attempts: 0, last_error: null });
      expect(archives()).toHaveLength(1);
    });

    test('a room whose backup failed can still be restored', async () => {
      r2.failing = () => true;
      await quietly(() => deleteRoom('admin', room.id));
      expect((await restore('admin')).status).toBe(200);
      expect(await texts()).toHaveLength(4);
    });

    test('deleting at the same time works once', async () => {
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => deleteRoom(i % 2 ? 'admin' : 'moderator', room.id)));
      expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
      expect((await pool.query('SELECT 1 FROM community_chatroom_deletions WHERE chatroom_id = $1', [room.id])).rowCount).toBe(1);
      await cleanup.runChatroomCleanup();
      expect(await record()).toMatchObject({ archive_status: 'verified' });
      expect(archives()).toHaveLength(1);
    });

    test('restoring brings back the same room, and everything works again', async () => {
      const before = await storedMessages(room.id);
      await deleteRoom('admin', room.id);
      // Rows lost from the database come back from the archive, the others are not doubled
      await pool.query('DELETE FROM community_messages WHERE chatroom_id = $1 AND id <> $2', [room.id, before[0].id]);
      const watcher = await connect('member');
      await emit(watcher, 'joinCommunity', { communityId: community.id });
      const { status, body } = await restore('admin');
      expect(status).toBe(200);
      expect(body.chatroom).toMatchObject({ id: room.id, name: 'secret', type: 'custom', messagingPermission: 'admins_moderators' });
      expect(await storedMessages(room.id)).toEqual(before);
      expect((await roomsOf(community.id)).map((r) => r.name)).toEqual(['general', 'announcements', 'secret']);
      await waitFor(() => watcher.received.some((e) => e.event === 'chatroomsUpdated' && e.payload.chatrooms.length === 3));
      expect((await join(watcher, room)).messages.map((m) => m.content)).toEqual(before.map((m) => m.content));
      expect(await send(member, room, 'again')).toMatchObject({ success: true });
      expect(await send(watcher, room, 'x')).toMatchObject({ code: 'POSTING_RESTRICTED' });

      expect((await deletedRooms()).deletedChatrooms).toEqual([]);
      expect((await restore('admin')).status).toBe(404);
      await cleanup.runChatroomCleanup();
      expect(archives()).toEqual([]);
      expect(await record()).toMatchObject({ purge_status: 'cancelled', restored_by: users.admin.id, archive_key: null, archive_location: null });
      expect(r2.objects.has(room.file)).toBe(true);
      // and it can be deleted again
      expect((await deleteRoom('admin', room.id)).body).toMatchObject({ archived: true, deletedChatroom: { messageCount: 5 } });
    });

    test('restoring respects the room limit and names in use', async () => {
      await deleteRoom('admin', room.id);
      const same = (await createRoom('admin', 'secret')).body.chatroom;
      expect((await restore('admin')).body).toMatchObject({ code: 'ROOM_NAME_TAKEN' });
      await deleteRoom('admin', same.id);
      for (const name of ['a', 'b', 'c']) expect((await createRoom('admin', name)).status).toBe(201);
      const full = await restore('admin');
      expect([full.status, full.body.code]).toEqual([409, 'ROOM_LIMIT_REACHED']);
      expect(await roomsOf(community.id)).toHaveLength(5);
      expect(await record()).toMatchObject({ purge_status: 'scheduled', lease_until: null });
      await deleteRoom('admin', (await roomsOf(community.id))[4].id);
      // two deleted rooms, one free place
      const results = await Promise.all([restore('admin'), restore('admin', same.id)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await roomsOf(community.id)).toHaveLength(5);
    });

    test('a damaged archive never leads to a partial restore', async () => {
      await deleteRoom('admin', room.id);
      const { archive_location: location } = await record();
      const { body } = r2.objects.get(location);
      r2.objects.set(location, { body: Buffer.concat([body.subarray(0, 60), Buffer.from([body[60] ^ 1]), body.subarray(61)]) });
      await pool.query(`DELETE FROM community_messages WHERE chatroom_id = $1 AND content = 'reply'`, [room.id]);
      const failed = await quietly(() => restore('admin'));
      expect([failed.status, failed.body.code]).toEqual([500, 'ARCHIVE_INVALID']);
      expect(await roomsOf(community.id)).toHaveLength(2);
      r2.objects.set(location, { body });
      expect((await restore('admin')).status).toBe(200);
      expect(await texts()).toHaveLength(4);
    });

    test('nothing is purged before its time, and restoring is refused after it', async () => {
      await deleteRoom('admin', room.id);
      await pool.query(`UPDATE community_chatroom_deletions SET purge_after = NOW() + INTERVAL '1 minute' WHERE chatroom_id = $1`, [room.id]);
      expect((await cleanup.runChatroomCleanup()).processed).toBe(0);
      expect(await texts()).toHaveLength(4);
      await expire();
      const late = await restore('admin');
      expect([late.status, late.body.code]).toEqual([410, 'RETENTION_EXPIRED']);
      expect((await deletedRooms()).deletedChatrooms).toEqual([]);
    });

    test('the purge removes everything of the room and nothing else', async () => {
      await send(member, rooms.general, 'stays');
      const [first] = await storedMessages(room.id);
      const [other] = await storedMessages(rooms.general.id);
      for (const reportedId of [first.id, other.id]) {
        await api('post', `/api/communities/${community.id}/reports`, 'member').send({ reportedType: 'message', reportedId, reason: 'r' });
      }
      const second = (await createRoom('admin', 'second')).body.chatroom;
      await send(member, second, 'also stays');
      await deleteRoom('admin', room.id);
      await deleteRoom('admin', second.id);
      await expire();
      expect(await cleanup.runChatroomCleanup()).toEqual({ processed: 1, failed: 0 });

      expect((await pool.query('SELECT 1 FROM community_chatrooms WHERE id = $1', [room.id])).rowCount).toBe(0);
      expect(await texts()).toEqual([]);
      expect(await texts(rooms.general.id)).toEqual(['stays']);
      expect(await texts(second.id)).toEqual(['also stays']);
      expect((await pool.query('SELECT reported_id FROM community_reports WHERE community_id = $1', [community.id])).rows).toEqual([{ reported_id: other.id }]);
      expect([...r2.objects.keys()].sort()).toEqual([(await record(second.id)).archive_location, 'media/communityMedia/1/other.png'].sort());

      // The audit record stays, without any content
      const audit = await record();
      expect(audit).toMatchObject({ purge_status: 'completed', room_name: 'secret', deleted_by: users.admin.id, message_count: 4, archive_key: null, archive_location: null, purge_attachments: null });
      expect(audit.purged_at).toBeInstanceOf(Date);
      expect(JSON.stringify(audit)).not.toMatch(/hello|reply/);

      for (let i = 0; i < 2; i++) expect(await cleanup.runChatroomCleanup()).toEqual({ processed: 0, failed: 0 });
      expect(await texts(rooms.general.id)).toEqual(['stays']);
      expect((await restore('admin')).status).toBe(410);
      expect((await deleteRoom('admin', room.id)).status).toBe(404);
    });

    test('a purge that stops halfway is finished later', async () => {
      await deleteRoom('admin', room.id);
      await expire();
      r2.failing = (method, name) => method === 'DELETE' && name.includes('chatroomArchives');
      expect(await quietly(() => cleanup.runChatroomCleanup())).toEqual({ processed: 1, failed: 1 });
      expect(await record()).toMatchObject({ purge_status: 'purging', attempts: 1 });
      expect((await restore('admin')).status).toBe(410);
      r2.failing = null;
      // as after a crash: no error was recorded, only the lease is left
      await pool.query(`UPDATE community_chatroom_deletions SET next_attempt_at = NULL, lease_until = NOW() + INTERVAL '5 minutes' WHERE chatroom_id = $1`, [room.id]);
      expect((await cleanup.runChatroomCleanup()).processed).toBe(0);
      await pool.query(`UPDATE community_chatroom_deletions SET lease_until = NOW() - INTERVAL '1 second' WHERE chatroom_id = $1`, [room.id]);
      expect(await cleanup.runChatroomCleanup()).toEqual({ processed: 1, failed: 0 });
      expect(await record()).toMatchObject({ purge_status: 'completed' });
      expect([archives(), r2.objects.has(room.file)]).toEqual([[], false]);
    });

    test('without a valid and complete archive it is archived again before anything is purged', async () => {
      await deleteRoom('admin', room.id);
      await expire();
      r2.objects.delete((await record()).archive_location);
      await quietly(() => cleanup.runChatroomCleanup());
      expect(await texts()).toHaveLength(4);
      expect(await record()).toMatchObject({ archive_status: 'pending', purge_after: null });
      await cleanup.runChatroomCleanup();
      expect(await record()).toMatchObject({ archive_status: 'verified', message_count: 4 });
      // a message that was being stored in the moment of the deletion
      await pool.query(`INSERT INTO community_messages (id, community_id, chatroom_id, content) VALUES ('late', $1, $2, 'late')`, [community.id, room.id]);
      await quietly(() => cleanup.runChatroomCleanup());
      await cleanup.runChatroomCleanup();
      expect(await record()).toMatchObject({ message_count: 5, purge_status: 'scheduled' });
      await cleanup.runChatroomCleanup();
      expect(await record()).toMatchObject({ purge_status: 'completed' });
      expect(await texts()).toEqual([]);
    });

    test('several servers purging and an admin restoring at once end in one clear result', async () => {
      const { processDeletion } = require('../models/chatroomArchiveModel');
      await deleteRoom('admin', room.id);
      const { id } = await record();
      await pool.query(`UPDATE community_chatroom_deletions SET purge_after = NOW() + INTERVAL '30 milliseconds' WHERE id = $1`, [id]);
      const [restored] = await Promise.all([restore('admin'), ...Array.from({ length: 4 }, () => processDeletion(id))]);
      await new Promise((r) => setTimeout(r, 50));
      await retryNow();
      await cleanup.runChatroomCleanup();
      const count = (await texts()).length;
      if (restored.status === 200) expect([count, (await record()).purge_status]).toEqual([4, 'cancelled']);
      else expect([count, (await record()).purge_status]).toEqual([0, 'completed']);
    });

    test('deleting the community purges the archives of its deleted rooms', async () => {
      await deleteRoom('admin', room.id);
      expect(archives()).toHaveLength(1);
      await api('delete', `/api/communities/${community.id}`, 'admin');
      await cleanup.runChatroomCleanup();
      expect([archives(), r2.objects.has(room.file)]).toEqual([[], false]);
      expect(await record()).toMatchObject({ purge_status: 'completed' });
    });

    test('rooms deleted before this feature get their 30 days from now on', async () => {
      await pool.query(`UPDATE community_chatrooms SET deleted_at = NOW() - INTERVAL '90 days', deleted_by = $2 WHERE id = $1`, [room.id, users.admin.id]);
      await cleanup.runChatroomCleanup();
      const row = await record();
      expect(row).toMatchObject({ archive_status: 'verified', purge_status: 'scheduled', deleted_by: users.admin.id });
      expect(row.purge_after - Date.now()).toBeGreaterThan(29.9 * 86400000);
      expect(await texts()).toHaveLength(4);
    });

    test('rooms with more messages than one page are archived and restored completely', async () => {
      await pool.query(
        `INSERT INTO community_messages (id, community_id, chatroom_id, sender_id, content)
         SELECT 'bulk' || n, $1, $2, $3, 'bulk ' || n FROM generate_series(1, 2500) n`, [community.id, room.id, users.admin.id]
      );
      expect((await deleteRoom('admin', room.id)).body.deletedChatroom.messageCount).toBe(2504);
      await pool.query('DELETE FROM community_messages WHERE chatroom_id = $1', [room.id]);
      expect((await restore('admin')).status).toBe(200);
      expect(await texts()).toHaveLength(2504);
    });

    test('the retention period is configurable and checked', async () => {
      const { getRetentionDays } = require('../models/chatroomArchiveModel');
      try {
        process.env.CHATROOM_RETENTION_DAYS = '7';
        await deleteRoom('admin', room.id);
        const row = await record();
        expect(row.purge_after - row.deleted_at).toBe(7 * 86400000);
        for (const wrong of ['0', '-1', 'x', '1.5']) {
          process.env.CHATROOM_RETENTION_DAYS = wrong;
          expect(getRetentionDays).toThrow('CHATROOM_RETENTION_DAYS');
        }
      } finally {
        delete process.env.CHATROOM_RETENTION_DAYS;
      }
    });
  });

  describe('account security', () => {
    const bcrypt = require('bcrypt');
    const PASSWORD = 'Old-password-1';
    const tokensOf = async (user) => (await pool.query(
      'SELECT token, revoked FROM refresh_tokens WHERE user_id = $1 ORDER BY token', [users[user].id]
    )).rows.map((r) => `${r.token}:${r.revoked ? 'revoked' : 'valid'}`);
    const giveSessions = async (user, ...tokens) => {
      await pool.query('DELETE FROM refresh_tokens WHERE user_id = $1', [users[user].id]);
      for (const token of tokens) {
        await pool.query(`INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES ($1, $2, NOW() + INTERVAL '1 day')`, [users[user].id, token]);
      }
    };
    // A new password ends the access tokens from before it. The app then gets a new one by itself.
    const renewToken = (user) => { users[user].token = jwt.sign({ userId: users[user].id, role: 'entrepreneur' }, process.env.JWT_SECRET, { expiresIn: '1h' }); };
    const role = async (user) => (await pool.query('SELECT role FROM users WHERE id = $1', [users[user].id])).rows[0].role;

    beforeEach(async () => {
      await pool.query(`UPDATE users SET password = $1, role = 'explorer' WHERE id = $2`, [await bcrypt.hash(PASSWORD, 4), users.member2.id]);
    });
    afterAll(() => pool.query(`UPDATE users SET username = 'member2', full_name = 'member2 user' WHERE id = $1`, [users.member2.id]));

    test('nobody can give themselves the admin role', async () => {
      const update = (body) => api('put', '/api/profile', 'member2').send({ fullName: 'Second Member', ...body });
      for (const forbidden of ['admin', 'moderator', 'superuser', 'Admin']) {
        const res = await update({ role: forbidden });
        expect([res.status, res.body.error?.code]).toEqual([400, 'INVALID_ROLE']);
      }
      expect(await role('member2')).toBe('explorer');
      expect((await update({ role: 'expert' })).body.role).toBe('expert');
      expect((await update({ bio: 'no role sent' })).body.role).toBe('expert'); // previously this erased the role
      // a role given in the database stays while other fields change
      await pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [users.member2.id]);
      expect((await update({ role: 'admin', bio: 'still admin' })).status).toBe(200);
      expect(await role('member2')).toBe('admin');

      const registration = await request(server).post('/api/auth/register').send({
        email: 'new-admin@test.local', fullName: 'New Admin', password: 'Str0ng-password!', role: 'admin',
        address: '1 Road', contactNo: '+919876543210', ndaSignedName: 'New Admin', ndaSignatureImage: 'data:image/png;base64,AAAA',
      });
      expect([registration.status, registration.body.error.code]).toEqual([400, 'INVALID_ROLE']);
      expect((await pool.query(`SELECT 1 FROM users WHERE email = 'new-admin@test.local'`)).rowCount).toBe(0);
    });

    test('changing the password signs out every other device, but not this one', async () => {
      await giveSessions('member2', 'this-device', 'laptop', 'phone');
      const res = await api('put', '/api/profile/password', 'member2').set('Cookie', 'refreshToken=this-device')
        .send({ currentPassword: PASSWORD, newPassword: 'New-password-2' });
      expect([res.status, res.body.otherSessionsSignedOut]).toEqual([200, 2]);
      expect(await tokensOf('member2')).toEqual(['laptop:revoked', 'phone:revoked', 'this-device:valid']);
      renewToken('member2');
      const wrong = await api('put', '/api/profile/password', 'member2').send({ currentPassword: 'wrong', newPassword: 'Another-password-3' });
      expect(wrong.status).toBe(400);
      expect(await tokensOf('member2')).toEqual(['laptop:revoked', 'phone:revoked', 'this-device:valid']);
    });

    test('resetting the password signs out everywhere', async () => {
      await giveSessions('member2', 'laptop', 'phone');
      await giveSessions('member', 'someone-else');
      await pool.query(`UPDATE users SET password_reset_token = 'reset-me', password_reset_expires = NOW() + INTERVAL '1 hour' WHERE id = $1`, [users.member2.id]);
      const res = await request(server).post('/api/auth/reset-password').send({ token: 'reset-me', newPassword: 'New-password-2' });
      renewToken('member2');
      expect(res.status).toBe(200);
      expect(await tokensOf('member2')).toEqual(['laptop:revoked', 'phone:revoked']);
      expect(await tokensOf('member')).toEqual(['someone-else:valid']);
    });

    test('community images must be small images', async () => {
      const create = (file, name, type) => api('post', '/api/communities', 'member2')
        .field('name', `Upload ${Math.random()}`).field('description', 'd').field('tagline', 't').field('tags', '["x"]')
        .attach('logo', file, { filename: name, contentType: type });
      const big = await create(Buffer.alloc(5 * 1024 * 1024 + 1), 'big.png', 'image/png');
      expect([big.status, big.body.error]).toEqual([413, 'The file is too large (at most 5 MB).']);
      const page = await create(Buffer.from('<script>alert(1)</script>'), 'x.html', 'text/html');
      expect([page.status, page.body.error]).toEqual([400, 'Only JPEG, PNG and WEBP images are allowed.']);
      expect((await create(Buffer.from('png'), 'ok.png', 'image/png')).status).toBe(201);
    });

    test('chat files that browsers could run are stored as plain downloads', async () => {
      const { storedContentType } = require('../socket/chatHandler');
      expect(['image/png', 'IMAGE/JPEG', 'audio/webm;codecs=opus', 'application/pdf'].map(storedContentType))
        .toEqual(['image/png', 'image/jpeg', 'audio/webm', 'application/pdf']);
      for (const risky of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/javascript', '', undefined]) {
        expect(storedContentType(risky)).toBe('application/octet-stream');
      }
      const socket = await connect('member');
      mockUpload.mockClear();
      const res = await emit(socket, 'sendMediaFiles', {
        communityId: community.id, chatroomId: rooms.general.id,
        message: { content: 'look', attachments: [{ buffer: Buffer.from('<h1>x</h1>'), ext: 'html', contentType: 'text/html' }] },
      });
      expect(res.message.attachments[0].contentType).toBe('application/octet-stream');
      expect(mockUpload.mock.calls[0][2]).toBe('application/octet-stream');
    });
  });

  describe('likes and bookmarks', () => {
    let post;
    const like = (user, body) => api('post', `/api/posts/like/${post}`, user).send(body);
    const bookmark = (user, body) => api('post', `/api/posts/bookmark/${post}`, user).send(body);
    const state = async () => (await pool.query(
      `SELECT likes, (SELECT COUNT(*)::int FROM post_likes WHERE post_id = $1) AS rows,
              (SELECT COUNT(*)::int FROM post_bookmarks WHERE post_id = $1) AS bookmarks
       FROM posts WHERE id = $1`, [post]
    )).rows[0];
    const find = (body) => (Array.isArray(body) ? body : body.posts).find((p) => p.id === post);

    beforeEach(async () => {
      post = (await pool.query(
        `INSERT INTO posts (title, description, type, author_id) VALUES ('P', 'd', 'idea', $1) RETURNING id`, [users.admin.id]
      )).rows[0].id;
    });

    test('setting a state is repeatable, toggling still works', async () => {
      for (let i = 0; i < 3; i++) expect((await like('member', { liked: true })).body).toEqual({ liked: true, likes: 1 });
      for (let i = 0; i < 3; i++) expect((await like('member', { liked: false })).body).toEqual({ liked: false, likes: 0 });
      expect((await like('member')).body).toEqual({ liked: true, likes: 1 });
      expect((await like('member')).body).toEqual({ liked: false, likes: 0 });
      for (let i = 0; i < 3; i++) expect((await bookmark('member', { bookmarked: true })).body).toEqual({ bookmarked: true });
      expect((await state()).bookmarks).toBe(1);
      expect((await bookmark('member')).body).toEqual({ bookmarked: false });
      expect((await bookmark('member')).body).toEqual({ bookmarked: true });
      expect((await bookmark('member', { bookmarked: false })).body).toEqual({ bookmarked: false });
      expect((await state()).bookmarks).toBe(0);
    });

    test('simultaneous requests leave the counter equal to the number of likes', async () => {
      const people = ['admin', 'moderator', 'member', 'member2', 'outsider'];
      const burst = (body) => Promise.all(people.flatMap((u) => [like(u, body), like(u, body), like(u, body)]));
      for (const res of await burst({ liked: true })) expect(res.status).toBe(200);
      expect(await state()).toMatchObject({ likes: 5, rows: 5 });
      for (const res of await burst({ liked: false })) expect(res.status).toBe(200);
      expect(await state()).toMatchObject({ likes: 0, rows: 0 });
      await Promise.all(people.flatMap((u) => [bookmark(u, { bookmarked: true }), bookmark(u, { bookmarked: true })]));
      expect((await state()).bookmarks).toBe(5);
    });

    test('a counter that is already wrong never goes below zero', async () => {
      await like('member', { liked: true });
      await pool.query('UPDATE posts SET likes = 0 WHERE id = $1', [post]);
      expect((await like('member', { liked: false })).body.likes).toBe(0);
    });

    test('the author is notified once per new like, and not for their own', async () => {
      await like('admin', { liked: true });
      await like('member', { liked: true });
      await like('member', { liked: true });
      const notes = () => pool.query(`SELECT actor_id FROM notifications WHERE post_id = $1 AND type = 'like'`, [post]);
      let rows = [];
      while (!rows.length) ({ rows } = await notes());
      await api('get', '/api/posts', 'member');
      expect((await notes()).rows).toEqual([{ actor_id: users.member.id }]);
    });

    test('unknown posts are 404 and sign-in is required', async () => {
      post = 2000000000;
      expect((await like('member', { liked: true })).status).toBe(404);
      expect((await bookmark('member', { bookmarked: true })).status).toBe(404);
      post = 'abc';
      expect((await like('member', { liked: true })).status).toBe(404);
      expect((await request(server).post('/api/posts/like/1').send({ liked: true })).status).toBe(401);
    });

    test('every view reports the viewer\'s own state', async () => {
      await like('member', { liked: true });
      await bookmark('member', { bookmarked: true });
      await api('post', `/api/posts/view/${post}`, 'member');
      await pool.query(`INSERT INTO comments (post_id, user_id, content) VALUES ($1, $2, 'c')`, [post, users.member.id]);
      const views = ['/api/posts', '/api/posts/commented', '/api/posts/liked', '/api/posts/bookmarks', '/api/posts/views/user',
        `/api/posts/publicposts/${users.admin.id}`, `/api/communities/${community.id}`];
      for (const url of views) {
        expect([url, find((await api('get', url, 'member')).body)]).toEqual([url, expect.objectContaining({ liked: true, bookmarked: true, likes: 1 })]);
      }
      expect((await api('get', `/api/posts/${post}`, 'member')).body).toMatchObject({ liked: true, bookmarked: true });
      for (const url of ['/api/posts', '/api/posts/mine', `/api/posts/publicposts/${users.admin.id}`]) {
        expect([url, find((await api('get', url, 'admin')).body)]).toEqual([url, expect.objectContaining({ liked: false, bookmarked: false, likes: 1 })]);
      }
    });
  });

  describe('comments', () => {
    let post;
    const comment = (user, body, id = post) => api('post', `/api/comments/${id}`, user).send(body);
    const list = async (user) => (await api('get', `/api/comments/${post}`, user)).body;
    const likeComment = (user, id, body) => api('post', `/api/comments/${id}/like`, user).send(body);

    beforeEach(async () => {
      post = (await pool.query(
        `INSERT INTO posts (title, description, type, author_id) VALUES ('P', 'd', 'idea', $1) RETURNING id`, [users.admin.id]
      )).rows[0].id;
    });

    test('the answer is the stored comment, exactly as the list returns it', async () => {
      const res = await comment('member', { content: '  hello ' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ content: 'hello', likes: 0, liked: false, author: { name: 'member', authorId: users.member.id } });
      expect(await list('admin')).toEqual([res.body]);
    });

    test('a retry returns the attempt that arrived, and creates it only if none did', async () => {
      const first = await comment('member', { content: 'once' });
      const retry = await comment('member', { content: 'once', retryAfterMs: 1000 });
      expect([retry.status, retry.body]).toEqual([200, first.body]);
      expect((await comment('member', { content: 'never arrived', retryAfterMs: 1000 })).status).toBe(201);
      expect((await comment('moderator', { content: 'once', retryAfterMs: 1000 })).status).toBe(201); // someone else's text
      expect((await comment('member', { content: 'once' })).status).toBe(201); // written again on purpose
      await pool.query(`UPDATE comments SET timestamp = NOW() - INTERVAL '1 hour' WHERE post_id = $1`, [post]);
      expect((await comment('member', { content: 'once', retryAfterMs: 1000 })).status).toBe(201); // the old one is unrelated
      expect((await list('member')).map((c) => c.content)).toHaveLength(5);
    });

    test('empty, oversized and orphaned comments are refused', async () => {
      for (const content of ['', '   ', null, 5, 'x'.repeat(10001)]) expect((await comment('member', { content })).status).toBe(400);
      expect((await comment('member', { content: 'x' }, 2000000000)).status).toBe(404);
      expect((await comment('member', { content: 'x' }, 'abc')).status).toBe(404);
      expect(await list('member')).toEqual([]);
    });

    test('likes are repeatable, exact under simultaneous requests and per user', async () => {
      const { id } = (await comment('member', { content: 'c' })).body;
      const people = ['admin', 'moderator', 'member', 'member2', 'outsider'];
      const burst = (liked) => Promise.all(people.flatMap((u) => [1, 2, 3].map(() => likeComment(u, id, { liked }))));
      for (const res of await burst(true)) expect([res.status, res.body.liked]).toEqual([200, true]);
      expect(await list('member')).toEqual([expect.objectContaining({ likes: 5, liked: true })]);
      await likeComment('member', id, { liked: false });
      expect(await list('member')).toEqual([expect.objectContaining({ likes: 4, liked: false })]);
      expect(await list('admin')).toEqual([expect.objectContaining({ likes: 4, liked: true })]);
      for (const res of await burst(false)) expect(res.status).toBe(200);
      expect((await pool.query('SELECT likes, (SELECT COUNT(*)::int FROM comment_likes WHERE comment_id = $1) AS rows FROM comments WHERE id = $1', [id])).rows).toEqual([{ likes: 0, rows: 0 }]);
      expect((await likeComment('member', id)).body).toEqual({ liked: true, likes: 1 }); // plain toggle, as before
      expect((await likeComment('member', id)).body).toEqual({ liked: false, likes: 0 });
      expect((await likeComment('member', 2000000000, { liked: true })).status).toBe(404);
    });

    test('only the author can edit or delete, and likes are removed with the comment', async () => {
      const { id } = (await comment('member', { content: 'mine' })).body;
      await likeComment('admin', id, { liked: true });
      const url = `/api/comments/${id}`;
      expect((await api('put', url, 'admin').send({ content: 'x' })).status).toBe(404);
      expect((await api('delete', url, 'admin')).status).toBe(404);
      expect((await api('put', url, 'member').send({ content: ' ' })).status).toBe(400);
      expect((await api('put', url, 'member').send({ content: 'edited' })).status).toBe(200);
      expect((await list('admin'))[0].content).toBe('edited');
      expect((await api('delete', url, 'member')).status).toBe(200);
      expect((await pool.query('SELECT 1 FROM comment_likes WHERE comment_id = $1', [id])).rowCount).toBe(0);
    });

    test('the author and mentioned people are notified once', async () => {
      const content = `hi @(x|${users.moderator.id}) @(y|${users.member.id})`;
      await comment('member', { content });
      await comment('member', { content, retryAfterMs: 10 });
      const notes = async () => (await pool.query('SELECT user_id, type FROM notifications WHERE post_id = $1 ORDER BY type', [post])).rows;
      while ((await notes()).length < 2);
      await list('member');
      expect(await notes()).toEqual([{ user_id: users.admin.id, type: 'comment' }, { user_id: users.moderator.id, type: 'mention' }]);
    });
  });

  describe('membership', () => {
    const join = (user, id = community.id) => api('post', `/api/communities/${id}/join`, user);
    const leave = (user, id = community.id) => api('post', `/api/communities/${id}/leave`, user);
    const view = async (user, id = community.id) => {
      const { joined, current_user_role: role, members } = (await api('get', `/api/communities/${id}`, user)).body;
      return { joined, role, members };
    };
    const stored = async (user) => (await pool.query(
      'SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2', [community.id, users[user].id]
    )).rows.map((r) => r.role);
    const counter = async () => (await pool.query('SELECT members FROM communities WHERE id = $1', [community.id])).rows[0].members;

    test('the creator is an admin member from the start, also when the images fail to upload', async () => {
      expect(community).toMatchObject({ joined: true, current_user_role: 'admin', members: 1 });
      expect(await stored('admin')).toEqual(['admin']);
      expect(await counter()).toBe(1);
      const error = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockUpload.mockRejectedValueOnce(new Error('storage down'));
      const res = await api('post', '/api/communities', 'member').field('name', 'Images').field('description', 'd').field('tagline', 't')
        .field('tags', '["x"]').attach('logo', Buffer.from('png'), 'logo.png');
      error.mockRestore();
      expect([res.status, res.body.imagesFailed]).toEqual([201, true]);
      expect(await view('member', res.body.community.id)).toEqual({ joined: true, role: 'admin', members: 1 });
    });

    test('joining is repeatable, also all at once, and never changes a role', async () => {
      const results = await Promise.all(Array.from({ length: 8 }, () => join('outsider')));
      expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
      for (const { body } of results) expect(body).toMatchObject({ joined: true, role: 'member', members: 5 });
      expect(await stored('outsider')).toEqual(['member']);
      expect(await counter()).toBe(2); // the fixture's members were added without counting them
      for (const user of ['admin', 'moderator']) {
        expect((await join(user)).body).toMatchObject({ joined: true, role: user });
        expect(await stored(user)).toEqual([user]);
      }
      expect(await view('outsider')).toEqual({ joined: true, role: 'member', members: 5 });
      expect((await api('get', `/api/communities/all-communities/${users.outsider.id}`, 'outsider')).body.map((c) => c.id)).toContain(community.id);
      expect((await api('get', '/api/communities', 'outsider')).body.find((c) => c.id === community.id)).toMatchObject({ joined: true, members: 5 });
    });

    test('the old toggle joins but never removes anybody', async () => {
      const toggle = (user) => api('put', `/api/communities/${community.slug}/toggle-status`, user);
      for (const user of ['admin', 'moderator', 'member']) {
        expect((await toggle(user)).status).toBe(409);
        expect(await stored(user)).toEqual([user]);
      }
      expect((await toggle('outsider')).status).toBe(200);
      expect((await toggle('outsider')).status).toBe(409);
      expect(await stored('outsider')).toEqual(['member']);
    });

    test('leaving removes only the caller, and can be repeated', async () => {
      expect((await leave('member')).body).toMatchObject({ joined: false, role: null, members: 3, member: null });
      expect((await leave('member')).status).toBe(200);
      expect(await stored('member')).toEqual([]);
      expect(await view('member')).toEqual({ joined: false, role: null, members: 3 });
      expect(await stored('member2')).toEqual(['member']);
      expect((await pool.query('SELECT 1 FROM community_user_settings WHERE community_id = $1 AND user_id = $2', [community.id, users.member.id])).rowCount).toBe(0);
      expect((await join('member')).body).toMatchObject({ joined: true, role: 'member', members: 4 });
    });

    test('the owner cannot leave or be removed', async () => {
      const res = await leave('admin');
      expect([res.status, res.body.code]).toEqual([409, 'OWNER_CANNOT_LEAVE']);
      expect(await stored('admin')).toEqual(['admin']);
      const { removeMember } = require('../models/membershipModel');
      expect(await removeMember(community.id, users.admin.id)).toBe(false);
      expect(await view('admin')).toEqual({ joined: true, role: 'admin', members: 4 });
    });

    test('requires a session and an existing community', async () => {
      for (const action of ['join', 'leave']) {
        expect((await request(server).post(`/api/communities/${community.id}/${action}`)).status).toBe(401);
        expect((await api('post', `/api/communities/99999999/${action}`, 'member')).status).toBe(404);
      }
    });

    test('other members see people join and leave, and whoever leaves loses the chat', async () => {
      const watcher = await connect('member');
      await emit(watcher, 'joinCommunity', { communityId: community.id });
      await join('outsider');
      const leaver = await connect('outsider');
      await emit(leaver, 'joinChatroom', { communityId: community.id, chatroomId: rooms.general.id });
      await leave('outsider');
      await waitFor(() => watcher.received.some((e) => e.event === 'memberLeft'));
      expect(watcher.received.filter((e) => e.event.startsWith('member')).map((e) => e.payload)).toMatchObject([
        { communityId: community.id, member: { id: users.outsider.id, name: 'outsider', role: 'member' } },
        { communityId: community.id, userId: String(users.outsider.id) },
      ]);
      await waitFor(() => leaver.received.some((e) => e.event === 'communityMembershipEnded'));
      expect((await send(leaver, rooms.general, 'still here?')).code).toBe('NOT_A_MEMBER');
    });

    test('the repair script restores creators who were removed or demoted by the old button', async () => {
      const { repairCommunityOwners } = require('../migrations/repairCommunityOwners');
      const log = () => {};
      await repairCommunityOwners({ apply: true, log }); // other tests' communities
      await pool.query('DELETE FROM community_members WHERE community_id = $1 AND user_id = $2', [community.id, users.admin.id]);
      expect(await repairCommunityOwners({ log })).toBe(1);
      expect(await stored('admin')).toEqual([]); // dry run
      await repairCommunityOwners({ apply: true, log });
      expect(await stored('admin')).toEqual(['admin']);
      await pool.query(`UPDATE community_members SET role = 'member' WHERE community_id = $1 AND user_id = $2`, [community.id, users.admin.id]);
      await repairCommunityOwners({ apply: true, log });
      expect(await stored('admin')).toEqual(['admin']);
      expect(await stored('member')).toEqual(['member']);
      expect(await repairCommunityOwners({ log })).toBe(0);
    });

    test('a creator who was removed by the old button gets the admin role back by joining', async () => {
      await pool.query('DELETE FROM community_members WHERE community_id = $1 AND user_id = $2', [community.id, users.admin.id]);
      expect((await join('admin')).body).toMatchObject({ joined: true, role: 'admin' });
    });
  });

  describe('chat mentions', () => {
    const search = async (user, q, id = community.id) => api('get', `/api/communities/${id}/members/mentions`, user).query({ q });
    const found = async (q, id) => (await search('admin', q, id)).body.users.map((u) => u.username);
    const tag = (user, name = user) => `@(${name}|${users[user].id})`;
    const notes = async () => (await pool.query(
      `SELECT user_id, type, text, link FROM notifications WHERE link LIKE $1 ORDER BY user_id`, [`/community/${community.slug}%`]
    )).rows;

    test('only members of this community are found', async () => {
      expect((await found('user')).sort()).toEqual(['admin', 'member', 'member2', 'moderator']); // "outsider user" is not
      expect(await found('OUTSI')).toEqual([]);
      const other = (await api('post', '/api/communities', 'outsider').send({ name: 'Other', description: 'd', tagline: 't', tags: '["x"]' })).body.community;
      expect((await search('outsider', 'user', other.id)).body.users.map((u) => u.username)).toEqual(['outsider']);
      expect((await search('admin', 'user', other.id)).status).toBe(403);
      expect((await search('outsider', 'user')).status).toBe(403);
      expect((await request(server).get(`/api/communities/${community.id}/members/mentions?q=a`)).status).toBe(401);
      expect((await search('admin', '')).body).toEqual({ users: [], hasMore: false });
      expect(Object.keys((await search('admin', 'member2')).body.users[0]).sort()).toEqual(['avatar_url', 'id', 'name', 'username']);
    });

    test('mentions of members are stored and delivered, all others become plain text', async () => {
      const reader = await connect('member2');
      await join(reader, rooms.general);
      const writer = await connect('member');
      const content = `${tag('admin')} and ${tag('moderator', 'wrong')} but ${tag('outsider')} @(Ghost|99999999) ok`;
      const expected = `${tag('admin')} and ${tag('moderator')} but @outsider @Ghost ok`;
      const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const payload = { communityId: community.id, chatroomId: rooms.general.id, message: { id, content } };
      const first = await emit(writer, 'sendMessage', payload);
      expect(first.message.content).toBe(expected);
      expect((await emit(writer, 'sendMessage', payload)).message.content).toBe(expected); // a retry
      await waitFor(() => reader.messages().length);
      expect(reader.messages()).toEqual([expected]);
      expect((await storedMessages(rooms.general.id)).map((m) => m.content)).toEqual([expected]);
      expect((await join(await connect('moderator'), rooms.general)).messages.map((m) => m.content)).toEqual([expected]);
    });

    test('editing follows the same rule', async () => {
      const writer = await connect('member');
      await join(writer, rooms.general);
      const { message } = await send(writer, rooms.general, 'hello');
      await emit(writer, 'editMessage', {
        communityId: community.id, chatroomId: rooms.general.id, messageId: message.id, newContent: `${tag('outsider')} ${tag('admin')}`,
      });
      await waitFor(() => writer.received.some((e) => e.event === 'messageEdited'));
      expect(writer.received.find((e) => e.event === 'messageEdited').payload.newContent).toBe(`@outsider ${tag('admin')}`);
      expect((await storedMessages(rooms.general.id))[0].content).toBe(`@outsider ${tag('admin')}`);
    });

    test('posting permission still applies to messages with mentions', async () => {
      expect((await send(await connect('member'), rooms.announcements, tag('admin'))).code).toBe('POSTING_RESTRICTED');
      expect((await send(await connect('outsider'), rooms.general, tag('admin'))).code).toBe('NOT_A_MEMBER');
    });

    test('whoever is mentioned is notified of the mention, once, unless they turned that off', async () => {
      await api('post', `/api/communities/${community.id}/settings/${users.moderator.id}`, 'moderator')
        .send({ all_messages: true, mentions: false, reactions: true, announcements: true });
      await send(await connect('member'), rooms.general, `${tag('admin')} ${tag('admin')} ${tag('moderator')} ${tag('member')}`);
      let rows = [];
      while (rows.length < 3) rows = await notes();
      const link = `/community/${community.slug}`;
      const posted = { type: 'community', text: 'member user posted in Test', link };
      expect(rows).toEqual([
        { user_id: users.admin.id, type: 'mention', text: 'member user mentioned you in Test', link: `${link}/chat` },
        { user_id: users.moderator.id, ...posted },
        { user_id: users.member2.id, ...posted },
      ].sort((a, b) => a.user_id - b.user_id));
    });
  });

  describe('mentions', () => {
    let post;
    let people; // username -> id
    const search = async (q) => (await api('get', '/api/users/mentions', 'member').query({ q })).body;
    const names = async (q) => (await search(q)).users.map((u) => u.username);
    const addComment = (user, content) => api('post', `/api/comments/${post}`, user).send({ content });
    const mentionNotes = async () => (await pool.query(
      `SELECT user_id FROM notifications WHERE post_id = $1 AND type = 'mention' ORDER BY user_id`, [post]
    )).rows.map((r) => r.user_id);

    beforeEach(async () => {
      await pool.query(`DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE email LIKE '%@mention.local')`);
      await pool.query(`DELETE FROM users WHERE email LIKE '%@mention.local'`);
      people = {};
      const add = async (username, fullName, extra = {}) => {
        const { rows } = await pool.query(
          `INSERT INTO users (email, username, full_name, password, is_verified, allow_mentions, avatar_url, contact_no)
           VALUES ($1, $2, $3, 'secret-hash', $4, $5, $6, '+911234567890') RETURNING id`,
          [`${username}@mention.local`, username, fullName, extra.verified ?? true, extra.mentions ?? true, extra.avatar ?? null]
        );
        people[username] = rows[0].id;
      };
      await add('bharat_t', 'Bharat Taklikar', { avatar: 'https://cdn.test/b.png' });
      await add('zed', 'Abhi Bharadwaj');
      await add('subharna', 'Subharna Roy');
      await add('bhar_hidden', 'Bharat Private', { mentions: false });
      await add('bhar_new', 'Bharat Unverified', { verified: false });
      await add('100%_real', 'Per Cent');
      post = (await pool.query(
        `INSERT INTO posts (title, description, type, author_id) VALUES ('P', 'd', 'idea', $1) RETURNING id`, [users.admin.id]
      )).rows[0].id;
    });

    test('search matches names and usernames, best matches first, and respects who can be mentioned', async () => {
      expect(await names('bhar')).toEqual(['bharat_t', 'zed', 'subharna']); // starts, word starts, contains
      expect(await names('BHARAT TAK')).toEqual(['bharat_t']);
      expect(await names('_t')).toEqual(['bharat_t']);
      expect(await names('zed')).toEqual(['zed']);
      expect(await names('nobody here')).toEqual([]);
      expect(await search('')).toEqual({ users: [], hasMore: false });
      expect(await search('   ')).toEqual({ users: [], hasMore: false });
    });

    test('wildcards are ordinary characters', async () => {
      expect(await names('%')).toEqual(['100%_real']);
      expect(await names('0%_')).toEqual(['100%_real']);
      expect(await names("' OR 1=1")).toEqual([]);
      expect(await names('\\')).toEqual([]);
    });

    test('results are limited and contain nothing private', async () => {
      for (let i = 0; i < 12; i++) {
        await pool.query(`INSERT INTO users (email, username, password, is_verified) VALUES ($1, $2, 'x', TRUE)`, [`many${i}@mention.local`, `many${i}`]);
      }
      const many = await search('many');
      expect([many.users.length, many.hasMore]).toEqual([8, true]);
      const { users: [user], hasMore } = await search('bharat_t');
      expect(hasMore).toBe(false);
      expect(user).toEqual({ id: people.bharat_t, name: 'Bharat Taklikar', username: 'bharat_t', avatar_url: 'https://cdn.test/b.png' });
      expect((await request(server).get('/api/users/mentions?q=a')).status).toBe(401);
      expect((await api('get', `/api/users/${people.zed}`, 'member')).body).toMatchObject({ display: 'zed' }); // neighbour route
    });

    test('selected ids are stored and everyone mentioned is notified once', async () => {
      const content = `Hey @(bharat_t|${people.bharat_t}), and @(Abhi Bharadwaj|${people.zed}) and again @(bharat_t|${people.bharat_t}) ok`;
      const res = await addComment('member', content);
      expect(res.body.content).toBe(content);
      while ((await mentionNotes()).length < 2);
      await api('get', '/api/posts', 'member');
      expect(await mentionNotes()).toEqual([people.bharat_t, people.zed].sort((a, b) => a - b));
    });

    test('fabricated ids become plain text and a wrong name is corrected, also when editing', async () => {
      const forged = `@(Ghost|99999999) @(Huge|99999999999999) @(Zero|0) @(The Admin|${people.zed}) mail@(x`;
      const expected = `@Ghost @Huge @Zero @(zed|${people.zed}) mail@(x`;
      const { body } = await addComment('member', forged);
      expect(body.content).toBe(expected);
      const edited = await api('put', `/api/comments/${body.id}`, 'member').send({ content: `edit ${forged}` });
      expect(edited.body.content).toBe(`edit ${expected}`);
      expect((await api('get', `/api/comments/${post}`, 'admin')).body[0].content).toBe(`edit ${expected}`);
      while (!(await mentionNotes()).length);
      expect(await mentionNotes()).toEqual([people.zed]);
    });

    test('a typed @username still notifies, a typed number does not mean a user id', async () => {
      await addComment('member', `hello @${people.zed}`);
      await addComment('member', 'hello @bharat_t');
      while (!(await mentionNotes()).length);
      expect(await mentionNotes()).toEqual([people.bharat_t]);
    });
  });

  test('deleting an account keeps its messages readable and closes its connections', async () => {
    const { rows } = await pool.query(`INSERT INTO users (email, username, password, is_verified) VALUES ('leaver@test.local', 'leaver', 'x', TRUE) RETURNING id`);
    users.leaver = { id: rows[0].id, token: jwt.sign({ userId: rows[0].id }, process.env.JWT_SECRET) };
    await pool.query('INSERT INTO community_members (community_id, user_id) VALUES ($1, $2)', [community.id, rows[0].id]);
    const socket = await connect('leaver');
    await send(socket, rooms.general, 'goodbye');
    // Let the message's notifications to the other 4 members finish: they reference the sender
    let notified = 0;
    while (notified < 4) {
      notified = (await pool.query('SELECT 1 FROM notifications WHERE actor_id = $1', [rows[0].id])).rowCount;
    }
    const closed = new Promise((resolve) => socket.on('disconnect', resolve));
    const { deleteAccount } = require('../controllers/profileController');
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), clearCookie: jest.fn() };
    await pool.query(`UPDATE users SET password = $1 WHERE id = $2`, [await require('bcrypt').hash('pw', 4), rows[0].id]);
    await deleteAccount({ user: { userId: rows[0].id }, body: { password: 'pw', confirmation: 'DELETE' }, params: {}, headers: {} }, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    await closed;
    const { messages } = await join(await connect('member'), rooms.general);
    expect(messages.map((m) => [m.content, m.userName])).toEqual([['goodbye', 'Deleted user']]);
  });
});
