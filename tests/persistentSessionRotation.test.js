const express = require('express');
const cookieParser = require('cookie-parser');
const request = require('supertest');
const bcrypt = require('bcrypt');

describe('Persistent 30-day session, refresh token rotation, and logout', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  function setupAuthApp({ nodeEnv = 'production' } = {}) {
    process.env.NODE_ENV = nodeEnv;
    process.env.JWT_SECRET = 'test_access_secret_32_bytes_minimum_length_1234';
    process.env.JWT_REFRESH_SECRET = 'test_refresh_secret_32_bytes_minimum_length_5678';
    process.env.ACCESS_TOKEN_EXPIRES_IN = '15m';
    process.env.REFRESH_TOKEN_EXPIRES_IN = '30d';

    const tokenStore = new Map();
    let nextTokenId = 1;
    let passwordHash;

    let app;
    jest.isolateModules(() => {
      passwordHash = bcrypt.hashSync('Password123!', 4);

      const mockQuery = jest.fn(async (sql, params = []) => {
        if (sql.includes('FROM users WHERE LOWER(email)')) {
          if (params[0] === 'user@example.com') {
            return {
              rowCount: 1,
              rows: [{ id: 10, email: 'user@example.com', role: 'entrepreneur', password: passwordHash, is_verified: true }],
            };
          }
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('SELECT id, role FROM users WHERE id = $1')) {
          if (Number(params[0]) === 10) {
            return { rowCount: 1, rows: [{ id: 10, role: 'entrepreneur' }] };
          }
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('INSERT INTO refresh_tokens')) {
          const [userId, token, expiresAt] = params;
          const row = {
            id: nextTokenId++,
            user_id: userId,
            token,
            expires_at: expiresAt,
            revoked: false,
          };
          tokenStore.set(token, row);
          return { rowCount: 1, rows: [row] };
        }
        if (sql.includes('SELECT id, user_id, revoked, expires_at FROM refresh_tokens WHERE token = $1')) {
          const row = tokenStore.get(params[0]);
          return row ? { rowCount: 1, rows: [row] } : { rowCount: 0, rows: [] };
        }
        if (sql.includes('UPDATE refresh_tokens SET revoked = TRUE WHERE id = $1 AND revoked = FALSE')) {
          for (const row of tokenStore.values()) {
            if (row.id === params[0] && !row.revoked) {
              row.revoked = true;
              return { rowCount: 1, rows: [{ id: row.id }] };
            }
          }
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('UPDATE refresh_tokens SET revoked = TRUE WHERE token = $1')) {
          const row = tokenStore.get(params[0]);
          if (row) row.revoked = true;
          return { rowCount: row ? 1 : 0, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      });

      const mockClient = {
        query: jest.fn(async (sql, params) => {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            return { rows: [] };
          }
          return mockQuery(sql, params);
        }),
        release: jest.fn(),
      };

      jest.doMock('../db', () => ({
        query: mockQuery,
        connect: jest.fn(async () => mockClient),
      }));

      const authController = require('../controllers/authController');
      app = express();
      app.use(express.json());
      app.use(cookieParser());
      app.post('/api/auth/login', authController.login);
      app.post('/api/auth/refresh', authController.refresh);
      app.post('/api/auth/logout', authController.logout);
    });

    return { app, tokenStore };
  }

  function extractCookieValue(setCookieHeaders, name) {
    const match = (setCookieHeaders || []).find((c) => c.startsWith(`${name}=`));
    if (!match) return null;
    return decodeURIComponent(match.split(';')[0].slice(name.length + 1));
  }

  test('login sets 30-day HttpOnly Secure SameSite=None cookie in production and rotates refresh tokens', async () => {
    const { app, tokenStore } = setupAuthApp({ nodeEnv: 'production' });

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'user@example.com', password: 'Password123!' });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.accessToken).toBeTruthy();

    const loginCookies = loginRes.headers['set-cookie'] || [];
    const refreshCookieHeader = loginCookies.find((c) => c.startsWith('refreshToken='));
    expect(refreshCookieHeader).toContain('HttpOnly');
    expect(refreshCookieHeader).toContain('Secure');
    expect(refreshCookieHeader).toContain('SameSite=None');
    expect(refreshCookieHeader).toContain('Max-Age=2592000');

    const initialRefreshToken = extractCookieValue(loginCookies, 'refreshToken');
    expect(initialRefreshToken).toBeTruthy();

    // Rotate token via /refresh
    const refreshRes = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', [`refreshToken=${encodeURIComponent(initialRefreshToken)}`]);

    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body.data.accessToken).toBeTruthy();

    const rotatedRefreshToken = extractCookieValue(refreshRes.headers['set-cookie'], 'refreshToken');
    expect(rotatedRefreshToken).toBeTruthy();
    expect(rotatedRefreshToken).not.toBe(initialRefreshToken);
    expect(tokenStore.get(initialRefreshToken).revoked).toBe(true);
    expect(tokenStore.get(rotatedRefreshToken).revoked).toBe(false);

    // Reusing the old rotated refresh token must fail with 401
    const reuseRes = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', [`refreshToken=${encodeURIComponent(initialRefreshToken)}`]);

    expect(reuseRes.status).toBe(401);
    expect(reuseRes.body.error.code).toBe('INVALID_REFRESH_TOKEN');

    // Valid rotated token still works
    const refreshRes2 = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', [`refreshToken=${encodeURIComponent(rotatedRefreshToken)}`]);
    expect(refreshRes2.status).toBe(200);
  });

  test('logout revokes only the current session token and clears the cookie', async () => {
    const { app, tokenStore } = setupAuthApp({ nodeEnv: 'production' });

    // Device 1 login
    const dev1 = await request(app)
      .post('/api/auth/login')
      .send({ email: 'user@example.com', password: 'Password123!' });
    const token1 = extractCookieValue(dev1.headers['set-cookie'], 'refreshToken');

    // Device 2 login
    const dev2 = await request(app)
      .post('/api/auth/login')
      .send({ email: 'user@example.com', password: 'Password123!' });
    const token2 = extractCookieValue(dev2.headers['set-cookie'], 'refreshToken');

    // Logout Device 1
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', [`refreshToken=${encodeURIComponent(token1)}`]);

    expect(logoutRes.status).toBe(200);
    expect(tokenStore.get(token1).revoked).toBe(true);
    expect(tokenStore.get(token2).revoked).toBe(false);

    const clearedCookie = (logoutRes.headers['set-cookie'] || []).find((c) => c.startsWith('refreshToken='));
    expect(clearedCookie).toContain('refreshToken=;');
    expect(clearedCookie).toContain('SameSite=None');
    expect(clearedCookie).toContain('Secure');

    // Device 2 session still refreshes cleanly
    const dev2Refresh = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', [`refreshToken=${encodeURIComponent(token2)}`]);
    expect(dev2Refresh.status).toBe(200);

    // Logout without cookie still clears cleanly with 200
    const noCookieLogout = await request(app).post('/api/auth/logout');
    expect(noCookieLogout.status).toBe(200);
  });
});
