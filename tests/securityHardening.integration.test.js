/**
 * Regression tests for the security audit of December 2026: moderation emails, sessions after a
 * password change, sign-up addresses, attachments and error messages.
 *
 * Only runs when both variables below are set and point at this machine. It never uses
 * DATABASE_URL from .env, and never sends an email. It adds its own accounts.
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
jest.mock('../utilities/emailUtils', () => ({
  sendVerificationEmail: jest.fn(async () => {}),
  sendWelcomeEmail: jest.fn(async () => {}),
  sendPasswordResetEmail: jest.fn(async () => {}),
  sendReportWarningEmail: jest.fn(async () => {}),
  sendReportApologyEmail: jest.fn(async () => {}),
}));

jest.setTimeout(60000);

(enabled ? describe : describe.skip)('Security hardening (PostgreSQL + Redis)', () => {
  const path = require('path');
  const bcrypt = require('bcrypt');
  const request = require('supertest');
  const jwt = require('jsonwebtoken');
  const emails = require('../utilities/emailUtils');
  const run = Date.now();
  const PASSWORD = 'OldPassword1!';
  const NEW_PASSWORD = 'NewPassword2!';
  const SIGNATURE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const users = {};
  const sockets = [];
  let pool, redisClient, server, ioClient, baseUrl, community;

  const api = (user, method, url, body) => {
    const req = request(server)[method](`/api${url}`).set('Authorization', `Bearer ${users[user].token}`);
    return body ? req.send(body) : req;
  };
  // Issued a few seconds ago, like the token of somebody who is already signed in
  const tokenFor = (id) => jwt.sign({ userId: id, iat: Math.floor(Date.now() / 1000) - 5 }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const addUser = async (name) => {
    const email = `${name}_${run}@example.com`;
    const { rows: [{ id }] } = await pool.query(
      `INSERT INTO users (full_name, username, email, password, is_verified) VALUES ($1, $2, $3, $4, TRUE) RETURNING id`,
      [`Test ${name}`, `${name}_${run}`, email, await bcrypt.hash(PASSWORD, 4)]
    );
    users[name] = { id, email, token: tokenFor(id) };
  };
  const connect = async (token) => {
    const socket = ioClient(baseUrl, { transports: ['websocket'], forceNew: true, reconnection: false, auth: { token } });
    sockets.push(socket);
    await new Promise((resolve, reject) => { socket.on('connect', resolve); socket.on('connect_error', reject); });
    return socket;
  };
  const closed = (socket) => new Promise((resolve) => {
    if (!socket.connected) return resolve(true);
    socket.on('disconnect', () => resolve(true));
    setTimeout(() => resolve(false), 1500);
  });
  const report = (user, body) => api(user, 'post', `/communities/${community.id}/reports`, { reason: 'spam', ...body });
  const reportedUser = async (id) => (await pool.query('SELECT reported_user_id FROM community_reports WHERE id = $1', [id])).rows[0]?.reported_user_id;

  beforeAll(async () => {
    for (const method of ['log', 'warn']) jest.spyOn(console, method).mockImplementation(() => {});
    jest.spyOn(require('../jobs/chatroomCleanup'), 'startChatroomCleanup').mockImplementation(() => {});
    pool = require('../db');
    const app = require('../server');
    ({ redisClient } = require('../redis/redisClient'));
    ioClient = require(path.join(path.dirname(require.resolve('socket.io')), '..', 'client-dist', 'socket.io.js'));
    await app.startServer();
    server = app.server;
    if (!server.listening) await new Promise((resolve) => { server.once('listening', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    for (const name of ['owner', 'mod', 'member', 'author', 'outsider', 'resetter', 'changer']) await addUser(name);
    community = (await api('owner', 'post', '/communities', {
      name: `Hardening ${run}`, description: 'About us', tagline: 'Tagline', tags: '["one"]', privacy: 'public',
    })).body.community;
    await pool.query(
      `INSERT INTO community_members (community_id, user_id, role) VALUES ($1, $2, 'moderator'), ($1, $3, 'member'), ($1, $4, 'member')`,
      [community.id, users.mod.id, users.member.id, users.author.id]
    );
  });

  beforeEach(() => { Object.values(emails).forEach((send) => send.mockClear()); });

  afterAll(async () => {
    sockets.forEach((socket) => socket.close());
    const { subscriber } = require('../redis/pubsub');
    await Promise.allSettled([redisClient.quit(), subscriber?.quit?.()]);
    await new Promise((resolve) => { server.close(resolve); });
    await pool.end();
  });

  describe('moderation reports', () => {
    test('nobody outside the community can be reported in it', async () => {
      const { status } = await report('member', { reportedType: 'member', reportedId: String(users.outsider.id), gotReported: users.outsider.id });
      expect(status).toBe(404);
      expect((await pool.query('SELECT 1 FROM community_reports WHERE reported_user_id = $1', [users.outsider.id])).rowCount).toBe(0);
    });

    test('the reported person comes from the database, not from the request', async () => {
      const { body: { chatrooms } } = await api('author', 'get', `/communities/${community.id}/chatrooms`);
      const socket = await connect(users.author.token);
      const { message } = await socket.timeout(5000).emitWithAck('sendMessage', {
        communityId: community.id, chatroomId: chatrooms.find((room) => room.name === 'general').id, message: { content: 'hello' },
      });

      const ofMessage = await report('member', { reportedType: 'message', reportedId: message.id, gotReported: users.outsider.id });
      expect(ofMessage.status).toBe(200);
      expect(await reportedUser(ofMessage.body.id)).toBe(users.author.id);

      const ofMember = await report('member', { reportedType: 'member', reportedId: String(users.author.id), gotReported: users.outsider.id });
      expect(ofMember.status).toBe(200);
      expect(await reportedUser(ofMember.body.id)).toBe(users.author.id);

      expect((await report('member', { reportedType: 'message', reportedId: 'no-such-message', gotReported: users.author.id })).status).toBe(404);
    });

    test.each([
      ['revoked', 'member', 'revoke', 'sendReportApologyEmail'],
      ['resolved', 'mod', 'resolve', 'sendReportWarningEmail'],
    ])('a report that was %s sends one email, however often it is repeated', async (_, user, action, email) => {
      await pool.query(`DELETE FROM community_reports WHERE community_id = $1`, [community.id]);
      const { body: { id } } = await report('member', { reportedType: 'member', reportedId: String(users.author.id), gotReported: users.author.id });
      const act = (as, what) => api(as, 'post', `/communities/${community.id}/reports/${id}/${what}`);
      const statuses = (await Promise.all([act(user, action), act(user, action), act(user, action)])).map((res) => res.status).sort();
      expect(statuses).toEqual([200, 409, 409]);
      expect((await act('member', 'revoke')).status).toBe(409);
      expect((await act('mod', 'resolve')).status).toBe(409);
      expect(emails.sendReportApologyEmail.mock.calls.length + emails.sendReportWarningEmail.mock.calls.length).toBe(1);
      expect(emails[email]).toHaveBeenCalledWith(users.author.email, ...Array(emails[email].mock.calls[0].length - 1).fill(expect.any(String)));
    });
  });

  describe('sessions after a new password', () => {
    test('a reset ends open connections and the access tokens that are still valid', async () => {
      const { id, token } = users.resetter;
      const socket = await connect(token);
      expect((await api('resetter', 'get', '/profile')).status).toBe(200);

      await pool.query(`UPDATE users SET password_reset_token = $1, password_reset_expires = NOW() + INTERVAL '1 hour' WHERE id = $2`, [`reset-${run}`, id]);
      const reset = await request(server).post('/api/auth/reset-password').send({ token: `reset-${run}`, newPassword: NEW_PASSWORD });
      expect(reset.status).toBe(200);

      expect(await closed(socket)).toBe(true);
      expect((await api('resetter', 'get', '/profile')).status).toBe(401);
      await expect(connect(token)).rejects.toThrow('UNAUTHORIZED');
    });

    test('changing it signs out others, while this device can renew its session at once', async () => {
      const login = await request(server).post('/api/auth/login').send({ email: users.changer.email, password: PASSWORD });
      const cookie = login.headers['set-cookie'];
      const stolen = await connect(users.changer.token);

      const changed = await api('changer', 'put', '/profile/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).set('Cookie', cookie);
      expect(changed.status).toBe(200);
      expect(await closed(stolen)).toBe(true);
      expect((await api('changer', 'get', '/profile')).status).toBe(401);
      await expect(connect(users.changer.token)).rejects.toThrow('UNAUTHORIZED');

      const renewed = await request(server).post('/api/auth/refresh').set('Cookie', cookie);
      expect(renewed.status).toBe(200);
      const profile = await request(server).get('/api/profile').set('Authorization', `Bearer ${renewed.body.data.accessToken}`);
      expect(profile.status).toBe(200);
      expect((await connect(renewed.body.data.accessToken)).connected).toBe(true);
    });
  });

  test('asking for a password reset does not tell whether the account exists', async () => {
    const ask = (email) => request(server).post('/api/auth/send-password-reset').send({ email });
    const known = await ask(users.member.email);
    const unknown = await ask(`nobody_${run}@example.com`);
    expect(emails.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    expect([known.status, known.body]).toEqual([unknown.status, unknown.body]);
  });

  test.each([
    ['two addresses', `first_${run}@example.com,second_${run}@example.com`],
    ['an object', { address: 'x@example.com' }],
  ])('nobody can sign up with %s as the email', async (_, email) => {
    const { status, body } = await request(server).post('/api/auth/register').send({
      email, fullName: 'Test Person', password: PASSWORD, role: 'explorer', address: '1 Test Street, Test City', contactNo: '+919876543210',
      ndaSignedName: 'Test Person', ndaSignatureImage: SIGNATURE, signatureMethod: 'draw',
    });
    expect([status, body.error.code]).toEqual([400, 'INVALID_EMAIL']);
    expect(emails.sendVerificationEmail).not.toHaveBeenCalled();
  });

  test('one message cannot start an unlimited number of uploads', async () => {
    const { body: { chatrooms } } = await api('member', 'get', `/communities/${community.id}/chatrooms`);
    const socket = await connect(users.member.token);
    mockUpload.mockClear();
    const send = (count, buffer) => socket.timeout(10000).emitWithAck('sendMediaFiles', {
      communityId: community.id,
      chatroomId: chatrooms.find((room) => room.name === 'general').id,
      message: { content: 'files', attachments: Array.from({ length: count }, () => ({ buffer, ext: 'png', contentType: 'image/png' })) },
    });
    expect((await send(500, 'x')).code).toBe('TOO_MANY_ATTACHMENTS');
    expect(mockUpload).not.toHaveBeenCalled();
    expect((await send(10, Buffer.from('x'))).success).toBe(true);
  });

  test('an unexpected failure while deleting a community reveals nothing about the database', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const failing = jest.spyOn(require('../models/communityModel'), 'deleteCommunity').mockRejectedValue(new Error('relation "secret_table" does not exist'));
    const { status, text } = await api('owner', 'delete', `/communities/${community.id}`);
    failing.mockRestore();
    error.mockRestore();
    expect(status).toBe(500);
    expect(text).not.toContain('secret_table');
  });
});
