/**
 * Private communities: who sees what, join requests, invitations and post visibility,
 * against a real PostgreSQL and Redis.
 *
 * Only runs when both variables below are set and point at this machine. It never uses
 * DATABASE_URL from .env. It adds its own accounts and leaves other data alone.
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
    PORT: '0',
    NODE_ENV: 'test',
  });
}

const mockUpload = jest.fn(async (file, key) => `https://cdn.test/${key}`);
jest.mock('../utilities/uploadFilesToR2', () => Object.assign((...args) => mockUpload(...args), {
  getR2PublicUrl: (key) => `https://cdn.test/${key}`,
  deleteFromR2: async () => {},
}));

jest.setTimeout(60000);

(enabled ? describe : describe.skip)('Private community access (PostgreSQL + Redis)', () => {
  const path = require('path');
  const request = require('supertest');
  const jwt = require('jsonwebtoken');
  const run = Date.now();
  let pool, redisClient, server, ioClient, baseUrl;
  const users = {};
  const sockets = [];
  let secret; // the private community
  let open; // a public one

  const api = (user, method, url, body) => {
    const req = request(server)[method](`/api${url}`).set('Authorization', `Bearer ${users[user].token}`);
    return body ? req.send(body) : req;
  };
  const addUser = async (name) => {
    const { rows: [row] } = await pool.query(
      `INSERT INTO users (full_name, username, email, password, is_verified) VALUES ($1, $2, $3, 'x', TRUE) RETURNING id`,
      [`Test ${name}`, `${name}_${run}`, `${name}_${run}@example.com`]
    );
    users[name] = { id: row.id, token: jwt.sign({ userId: row.id }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  };
  const createCommunity = async (name, privacy) => (await api('owner', 'post', '/communities', {
    name: `${name} ${run}`, description: 'About us', tagline: 'Tagline', tags: '["one"]', privacy,
  })).body.community;
  const post = (user, title, fields = {}) => api(user, 'post', '/posts/discussions', { title, description: 'Text', type: 'discussion', ...fields });
  const postId = async (title) => (await pool.query('SELECT id FROM posts WHERE title = $1', [title])).rows[0]?.id;
  const roleOf = async (user, community = secret) => (await pool.query(
    'SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2', [community.id, users[user].id]
  )).rows.map((row) => row.role);
  const notificationsOf = async (user, type) => (await api(user, 'get', '/notifications')).body.filter((n) => n.type === type);
  const invite = async (user, community = secret) => (
    await api('owner', 'post', `/communities/${community.id}/invitations`, { invitedUserId: users[user].id })
  );
  const expire = (id) => pool.query(`UPDATE community_invitations SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [id]);

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(require('../jobs/chatroomCleanup'), 'startChatroomCleanup').mockImplementation(() => {});
    pool = require('../db');
    const app = require('../server');
    ({ redisClient } = require('../redis/redisClient'));
    // Bundled with the server package, so the tests need no extra dependency
    ioClient = require(path.join(path.dirname(require.resolve('socket.io')), '..', 'client-dist', 'socket.io.js'));
    await app.startServer();
    server = app.server;
    if (!server.listening) await new Promise((resolve) => { server.once('listening', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    for (const name of ['owner', 'mod', 'member', 'visitor', 'asker', 'invited', 'other', 'late']) await addUser(name);
    secret = await createCommunity('Secret', 'private');
    open = await createCommunity('Open', 'public');
    await pool.query(
      `INSERT INTO community_members (community_id, user_id, role) VALUES ($1, $2, 'moderator'), ($1, $3, 'member')`,
      [secret.id, users.mod.id, users.member.id]
    );
  });

  afterAll(async () => {
    sockets.forEach((socket) => socket.close());
    const { subscriber } = require('../redis/pubsub');
    await Promise.allSettled([redisClient.quit(), subscriber?.quit?.()]);
    await new Promise((resolve) => { server.close(resolve); });
    await pool.end();
  });

  describe('the preview of a private community', () => {
    test('is an answer, not a 404, for the id and the slug, and holds nothing private', async () => {
      for (const id of [secret.id, secret.slug]) {
        const { status, body } = await api('visitor', 'get', `/communities/${id}`);
        expect(status).toBe(200);
        expect(body).toMatchObject({ name: secret.name, description: 'About us', privacy: 'private', joined: false, is_private_restricted: true });
        expect(body.created_at).toBeTruthy();
        expect(body).not.toHaveProperty('created_by');
        expect(body).toMatchObject({ posts: [], chatrooms: [], rules: [] });
      }
      const listed = (await api('visitor', 'get', '/communities')).body.find((c) => c.id === secret.id);
      expect(listed).not.toHaveProperty('created_by');
      expect(listed).toMatchObject({ chatrooms: [], rules: [] });
    });

    test('differs from a community that does not exist', async () => {
      for (const id of ['no-such-community', '2147483000']) {
        const { status, body } = await api('visitor', 'get', `/communities/${id}`);
        expect(status).toBe(404);
        expect(body.code).toBe('COMMUNITY_NOT_FOUND');
      }
    });

    test('every other endpoint refuses visitors', async () => {
      const base = `/communities/${secret.id}`;
      const refused = [
        ['get', `${base}/members`], ['get', `${base}/chatrooms`], ['get', `${base}/chatrooms/deleted`],
        ['get', `${base}/members/mentions?q=t`], ['get', `${base}/join-requests`], ['get', `${base}/invitations`],
        ['get', `${base}/reports`], ['get', `${base}/settings/${users.visitor.id}`], ['post', `${base}/join`],
        ['put', `${base}/toggle-status`], ['delete', base],
      ];
      for (const [method, url] of refused) {
        expect([url, (await api('visitor', method, url)).status]).toEqual([url, 403]);
      }
      const { body: rooms } = await api('owner', 'get', `${base}/chatrooms`);
      const messages = await api('visitor', 'get', `${base}/chatrooms/${rooms.chatrooms[0].id}/messages`);
      expect(messages.status).toBe(403);
      const update = await api('visitor', 'put', `${base}/general-settings`, { name: 'x', description: 'x', tagline: 'x', tags: ['x'], privacy: 'public' });
      expect(update.status).toBe(403);
      expect(await roleOf('visitor')).toEqual([]);
    });

    test('others do not learn from a profile that somebody is in a private community', async () => {
      const seenBy = async (user) => (await api(user, 'get', `/communities/all-communities/${users.member.id}`)).body.map((c) => c.id);
      expect(await seenBy('visitor')).not.toContain(secret.id);
      expect(await seenBy('mod')).toContain(secret.id);
      expect(await seenBy('member')).toContain(secret.id);
    });

    test('the chat rooms are closed to visitors on Socket.IO too', async () => {
      const { body: { chatrooms: [room] } } = await api('owner', 'get', `/communities/${secret.id}/chatrooms`);
      const answers = {};
      for (const user of ['visitor', 'member']) {
        const socket = ioClient(baseUrl, { transports: ['websocket'], forceNew: true, reconnection: false, auth: { token: users[user].token } });
        sockets.push(socket);
        await new Promise((resolve, reject) => { socket.on('connect', resolve); socket.on('connect_error', reject); });
        const payload = { communityId: secret.id, chatroomId: room.id };
        const joined = await socket.timeout(5000).emitWithAck('joinChatroom', payload);
        const sent = await socket.timeout(5000).emitWithAck('sendMessage', { ...payload, message: { content: `hi from ${user}` } });
        answers[user] = [Boolean(joined?.error), Boolean(sent?.error)];
      }
      expect(answers).toEqual({ visitor: [true, true], member: [false, false] });
      const { rows } = await pool.query('SELECT content FROM community_messages WHERE chatroom_id = $1', [room.id]);
      expect(rows.map((row) => row.content)).toEqual(['hi from member']);
    });
  });

  describe('posts of a private community', () => {
    test('are for members unless a manager makes them public', async () => {
      expect((await post('member', `inside ${run}`, { community_id: secret.id })).status).toBe(201);
      expect((await post('member', `leak ${run}`, { community_id: secret.id, visibility: 'public' })).status).toBe(403);
      expect((await post('visitor', `spam ${run}`, { community_id: secret.id })).status).toBe(403);
      expect((await post('owner', `odd ${run}`, { community_id: secret.id, visibility: 'everyone' })).status).toBe(400);
      expect((await post('mod', `shown ${run}`, { community_id: secret.id, visibility: 'public' })).status).toBe(201);
      expect(await postId(`leak ${run}`)).toBeUndefined();

      const titles = async (user) => (await api(user, 'get', `/communities/${secret.id}`)).body.posts.map((p) => p.title).sort();
      expect(await titles('visitor')).toEqual([`shown ${run}`]);
      expect(await titles('member')).toEqual([`inside ${run}`, `shown ${run}`]);
    });

    test('cannot be reached by their id, or through a list', async () => {
      const id = await postId(`inside ${run}`);
      const attempts = [
        ['get', `/posts/${id}`], ['post', `/posts/like/${id}`, { liked: true }], ['post', `/posts/bookmark/${id}`, { bookmarked: true }],
        ['post', `/posts/view/${id}`],
      ];
      for (const [method, url, body] of attempts) {
        expect([url, (await api('visitor', method, url, body)).status]).toEqual([url, 404]);
        expect([url, (await api('member', method, url, body)).status]).toEqual([url, 200]);
      }
      for (const url of ['/posts', `/posts/publicposts/${users.member.id}`]) {
        const { body } = await api('visitor', 'get', url);
        expect(body.map((p) => p.id)).not.toContain(id);
      }
    });

    test('keep their discussion among members, also when the post is public', async () => {
      const inside = await postId(`inside ${run}`);
      const shown = await postId(`shown ${run}`);
      const comments = (user, id) => api(user, 'get', `/comments/${id}`);
      const add = (user, id, content) => api(user, 'post', `/comments/${id}`, { content });
      expect((await add('member', shown, 'members talk')).status).toBe(201);
      expect((await comments('member', shown)).body).toHaveLength(1);
      expect((await comments('visitor', shown)).status).toBe(403);
      expect((await comments('visitor', inside)).status).toBe(404);
      expect((await add('visitor', shown, 'hello')).status).toBe(404);
      expect((await add('visitor', inside, 'hello')).status).toBe(404);

      const { rows: [comment] } = await pool.query('SELECT id FROM comments WHERE post_id = $1', [shown]);
      const like = (user) => api(user, 'post', `/comments/${comment.id}/like`, { liked: true });
      expect((await like('visitor')).status).toBe(404);
      expect((await like('owner')).status).toBe(200);
      expect((await api('visitor', 'post', `/posts/like/${shown}`, { liked: true })).status).toBe(200);
    });

    test('tell only people with access that they were mentioned', async () => {
      const id = await postId(`inside ${run}`);
      await api('member', 'post', `/comments/${id}`, { content: `@visitor_${run} and @mod_${run}` });
      await new Promise((resolve) => { setTimeout(resolve, 500); });
      expect(await notificationsOf('mod', 'mention')).toHaveLength(1);
      expect(await notificationsOf('visitor', 'mention')).toHaveLength(0);
    });

    test('general posts stay what they were', async () => {
      expect((await post('visitor', `general ${run}`)).status).toBe(201);
      const feed = (await api('member', 'get', '/posts')).body.map((p) => p.title);
      expect(feed).toContain(`general ${run}`);
      expect(feed).not.toContain(`inside ${run}`);
      const id = await postId(`general ${run}`);
      expect((await api('member', 'post', `/comments/${id}`, { content: 'nice' })).status).toBe(201);
      expect((await api('member', 'post', `/posts/like/${id}`, {})).body).toMatchObject({ liked: true, likes: 1 });
      expect((await api('member', 'post', `/posts/like/${id}`, {})).body).toMatchObject({ liked: false, likes: 0 });
    });

    test('become members-only when a public community turns private', async () => {
      await post('owner', `was public ${run}`, { community_id: open.id });
      const read = async () => (await api('visitor', 'get', `/posts/${await postId(`was public ${run}`)}`)).status;
      expect(await read()).toBe(200);
      const settings = { name: open.name, description: 'About us', tagline: 'Tagline', tags: ['one'] };
      const saved = await api('owner', 'put', `/communities/${open.id}/general-settings`, { ...settings, privacy: 'private' });
      expect(saved.body.community).toMatchObject({ privacy: 'private', members: 1 });
      expect(await read()).toBe(404);
      await api('owner', 'put', `/communities/${open.id}/general-settings`, { ...settings, privacy: 'public' });
      expect(await read()).toBe(404); // it stays closed until somebody opens it
    });
  });

  describe('join requests', () => {
    const list = (user = 'owner', query = '') => api(user, 'get', `/communities/${secret.id}/join-requests${query}`);
    const review = (user, id, action) => api(user, 'post', `/communities/${secret.id}/join-requests/${id}/${action}`);

    test('reach every manager with a link to the requests, once', async () => {
      const first = await api('asker', 'post', `/communities/${secret.slug}/join-requests`);
      expect(first.status).toBe(201);
      const again = await api('asker', 'post', `/communities/${secret.id}/join-requests`);
      expect(again.body.request.id).toBe(first.body.request.id);
      for (const user of ['owner', 'mod']) {
        const [notification, ...more] = await notificationsOf(user, 'community_join_request');
        expect(more).toHaveLength(0);
        expect(notification.link).toBe(`/app/community/${secret.slug}/settings?tab=join-requests`);
        expect(notification.metadata.communitySlug).toBe(secret.slug);
      }
      expect(await notificationsOf('member', 'community_join_request')).toHaveLength(0);
      const { body } = await api('asker', 'get', `/communities/${secret.id}`);
      expect(body).toMatchObject({ is_private_restricted: true, join_request_status: 'pending', posts: [{ title: `shown ${run}` }] });
      expect((await api('asker', 'get', `/communities/${secret.id}/members`)).status).toBe(403);
    });

    test('are counted and paged by the server', async () => {
      await api('late', 'post', `/communities/${secret.id}/join-requests`);
      const { body: one } = await list('mod', '?limit=1');
      expect(one).toMatchObject({ counts: { pending: 2, approved: 0, rejected: 0 }, hasMore: true });
      const { body: two } = await list('mod', '?limit=1&offset=1');
      expect(two.hasMore).toBe(false);
      expect(new Set([one.requests[0].id, two.requests[0].id]).size).toBe(2);
      expect((await list('member')).status).toBe(403);
      expect((await list('asker')).status).toBe(403);
    });

    test('make one membership with the member role, however often they are approved', async () => {
      const { body: { requests } } = await list();
      const { id } = requests.find((r) => r.user_id === users.asker.id);
      expect((await review('member', id, 'approve')).status).toBe(403);
      expect((await review('asker', id, 'approve')).status).toBe(403);
      // through a community that the reviewer does manage
      expect((await api('owner', 'post', `/communities/${open.id}/join-requests/${id}/approve`)).status).toBe(404);

      const before = (await api('owner', 'get', `/communities/${secret.id}`)).body.members;
      const answers = await Promise.all(['owner', 'mod', 'owner', 'mod'].map((user) => review(user, id, 'approve')));
      expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409, 409]);
      expect(await roleOf('asker')).toEqual(['member']);
      expect((await api('asker', 'get', `/communities/${secret.id}`)).body).toMatchObject({ is_private_restricted: false, members: before + 1 });

      const { body } = await list();
      const done = body.requests.find((r) => r.id === id);
      expect(done).toMatchObject({ status: 'approved' });
      expect(done.reviewed_by_name && done.reviewed_at).toBeTruthy();
      expect(body.counts).toMatchObject({ pending: 1, approved: 1 });
      const told = await notificationsOf('asker', 'community_join_approved');
      expect(told).toHaveLength(1);
      expect(told[0].link).toBe(`/app/community/${secret.slug}`);
    });

    test('can be rejected, and sent again', async () => {
      const { body: { requests } } = await list('owner', '?status=pending');
      expect(requests).toHaveLength(1);
      expect((await review('mod', requests[0].id, 'reject')).status).toBe(200);
      expect((await review('mod', requests[0].id, 'approve')).status).toBe(409);
      expect(await roleOf('late')).toEqual([]);
      const [told] = await notificationsOf('late', 'community_join_rejected');
      expect(told.link).toBe(`/app/community/${secret.slug}`);
      expect((await api('late', 'get', `/communities/${secret.id}`)).body.join_request_status).toBe('rejected');
      expect((await api('late', 'post', `/communities/${secret.id}/join-requests`)).status).toBe(201);
    });
  });

  describe('invitations', () => {
    const list = async (query = '') => (await api('mod', 'get', `/communities/${secret.id}/invitations${query}`)).body;
    const answer = (user, id, action) => api(user, 'post', `/communities/invitations/${id}/${action}`);
    const statusShownTo = async (user, id) => (await notificationsOf(user, 'community_invitation'))
      .find((n) => n.reference_id === id).metadata.invitationStatus;

    test('can be sent, listed and revoked by managers only', async () => {
      const as = (user) => api(user, 'post', `/communities/${secret.id}/invitations`, { invitedUserId: users.other.id });
      expect((await as('member')).status).toBe(403);
      expect((await as('visitor')).status).toBe(403);
      for (const user of ['member', 'visitor']) {
        expect((await api(user, 'get', `/communities/${secret.id}/invitations`)).status).toBe(403);
      }
      expect((await list()).stats.total).toBe(0);
    });

    test('are accepted once, by the invited person', async () => {
      const { body: { invitation } } = await invite('invited');
      expect((await invite('invited')).status).toBe(409);
      expect((await answer('visitor', invitation.id, 'accept')).status).toBe(403);
      expect((await answer('visitor', invitation.id, 'decline')).status).toBe(403);
      expect((await answer('invited', invitation.id, 'revoke')).status).toBe(403);

      const answers = await Promise.all([1, 2, 3].map(() => answer('invited', invitation.id, 'accept')));
      expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409]);
      const { membership } = answers.find((a) => a.status === 200).body;
      expect(membership).toMatchObject({ joined: true, role: 'member' });
      expect(await roleOf('invited')).toEqual(['member']);
      expect(await statusShownTo('invited', invitation.id)).toBe('accepted');
      const [told] = await notificationsOf('owner', 'community_invitation_response');
      expect(told.link).toBe(`/app/community/${secret.slug}/settings?tab=invitations`);
    });

    test('are worthless once revoked', async () => {
      const { body: { invitation } } = await invite('other');
      expect((await answer('member', invitation.id, 'revoke')).status).toBe(403);
      expect((await answer('mod', invitation.id, 'revoke')).status).toBe(200);
      expect((await answer('other', invitation.id, 'accept')).status).toBe(409);
      expect(await roleOf('other')).toEqual([]);
      expect(await statusShownTo('other', invitation.id)).toBe('revoked');
    });

    test('run out, and are recorded as expired', async () => {
      const { body: { invitation } } = await invite('other');
      await expire(invitation.id);
      expect(await statusShownTo('other', invitation.id)).toBe('expired');
      expect((await list()).stats).toMatchObject({ pending: 0, expired: 1 });
      expect((await answer('other', invitation.id, 'accept')).status).toBe(410);
      const { rows: [stored] } = await pool.query('SELECT status FROM community_invitations WHERE id = $1', [invitation.id]);
      expect(stored.status).toBe('expired');
      expect(await roleOf('other')).toEqual([]);
      expect((await api('other', 'get', `/communities/${secret.id}`)).body.pending_invitation_id).toBeNull();
    });

    test('are counted by the server, with their whole history', async () => {
      const { body: { invitation } } = await invite('other');
      expect((await answer('other', invitation.id, 'decline')).status).toBe(200);
      await invite('other');
      const page = await list('?limit=2');
      expect(page.stats).toEqual({ total: 5, pending: 1, accepted: 1, declined: 1, expired: 1, revoked: 1 });
      expect(page.invitations).toHaveLength(2);
      expect(page.invitations[0]).toMatchObject({ status: 'pending', invited_username: `other_${run}`, inviter_name: 'Test owner' });
      expect(page.hasMore).toBe(true);
    });

    test('end together with a public join and an approval', async () => {
      await invite('late', open);
      await api('late', 'post', `/communities/${open.id}/join`);
      const { body: { stats } } = await api('owner', 'get', `/communities/${open.id}/invitations`);
      expect(stats).toMatchObject({ pending: 0, accepted: 1 });
      expect(await roleOf('late', open)).toEqual(['member']);
    });
  });

  test('removing a member ends the access to posts and settings', async () => {
    expect((await api('owner', 'delete', `/communities/${secret.id}/members/${users.asker.id}`)).status).toBe(200);
    expect((await api('asker', 'get', `/communities/${secret.id}`)).body.is_private_restricted).toBe(true);
    expect((await api('asker', 'get', `/posts/${await postId(`inside ${run}`)}`)).status).toBe(404);
  });

  test('deleting a community takes its posts with it, and leaves its notifications harmless', async () => {
    const id = await postId(`shown ${run}`);
    expect((await api('owner', 'delete', `/communities/${secret.id}`)).status).toBe(200);
    expect((await pool.query('SELECT 1 FROM posts WHERE id = $1', [id])).rowCount).toBe(0);
    const [left] = await notificationsOf('other', 'community_invitation');
    expect(left.metadata.invitationStatus).toBe('no longer available');
    expect((await api('visitor', 'get', `/communities/${secret.slug}`)).status).toBe(404);
  });
});
