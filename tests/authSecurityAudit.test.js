const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const request = require('supertest');

describe('Security Audit: Login validation, malformed JSON, token rejection, and headers', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  function setupAuditApp() {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'audit_access_secret_32_bytes_minimum_length_1234';
    process.env.JWT_REFRESH_SECRET = 'audit_refresh_secret_32_bytes_minimum_length_5678';

    const passwordHash = bcrypt.hashSync('ValidPass123!', 4);
    let app;

    jest.isolateModules(() => {
      const mockQuery = jest.fn(async (sql, params = []) => {
        if (sql.includes('FROM users WHERE LOWER(email)')) {
          if (params[0] === 'verified@example.com') {
            return {
              rowCount: 1,
              rows: [{
                id: 1,
                email: 'verified@example.com',
                role: 'entrepreneur',
                password: passwordHash,
                is_verified: true,
              }],
            };
          }
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('INSERT INTO refresh_tokens')) {
          return { rowCount: 1, rows: [{ id: 1 }] };
        }
        return { rowCount: 0, rows: [] };
      });

      jest.doMock('../db', () => ({ query: mockQuery }));
      jest.doMock('../utilities/tokenRevocation', () => ({
        isUserTokenRevoked: jest.fn().mockResolvedValue(false),
      }));

      const authController = require('../controllers/authController');
      const { sanitizeLogin } = require('../utilities/sanitizeInputs');
      const authMiddleware = require('../middleware/authMiddleware');

      app = express();
      app.disable('x-powered-by');
      app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        next();
      });
      app.use(express.json());
      app.use(cookieParser());
      app.post('/api/auth/login', sanitizeLogin, authController.login);
      app.get('/api/protected', authMiddleware, (req, res) => {
        res.json({ success: true, userId: req.user.userId });
      });
      app.use((err, req, res, next) => {
        if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
          return res.status(400).json({
            success: false,
            message: 'Malformed JSON request body',
            error: { code: 'INVALID_JSON' },
          });
        }
        return res.status(500).json({ error: 'Internal Server Error' });
      });
    });

    return { app };
  }

  const invalidLoginPayloads = [
    ['empty email and password', { email: '', password: '' }],
    ['missing email', { password: 'ValidPass123!' }],
    ['missing password', { email: 'verified@example.com' }],
    ['null email', { email: null, password: 'ValidPass123!' }],
    ['null password', { email: 'verified@example.com', password: null }],
    ['whitespace-only email and password', { email: '   ', password: '   ' }],
    ['whitespace-only password', { email: 'verified@example.com', password: '   ' }],
    ['invalid email format', { email: 'not-an-email', password: 'ValidPass123!' }],
    ['non-string object injection', { email: { $ne: '' }, password: ['x'] }],
    ['array body', ['verified@example.com', 'ValidPass123!']],
  ];

  test.each(invalidLoginPayloads)('rejects %s without issuing any tokens', async (_label, payload) => {
    const { app } = setupAuditApp();
    const res = await request(app).post('/api/auth/login').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.data?.accessToken).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  test('rejects malformed JSON body with 400 INVALID_JSON', async () => {
    const { app } = setupAuditApp();
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": "broken');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  test('rejects wrong password (401) and non-existent account (404) without issuing tokens', async () => {
    const { app } = setupAuditApp();

    const wrongPass = await request(app)
      .post('/api/auth/login')
      .send({ email: 'verified@example.com', password: 'WrongPassword!' });
    expect(wrongPass.status).toBe(401);
    expect(wrongPass.body.error.code).toBe('INVALID_PASSWORD');
    expect(wrongPass.headers['set-cookie']).toBeUndefined();

    const missingUser = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'ValidPass123!' });
    expect(missingUser.status).toBe(404);
    expect(missingUser.body.error.code).toBe('ACCOUNT_NOT_FOUND');
    expect(missingUser.headers['set-cookie']).toBeUndefined();
  });

  test('accepts valid credentials and sets security headers', async () => {
    const { app } = setupAuditApp();
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'verified@example.com', password: 'ValidPass123!' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  test('protected middleware rejects missing, expired, and tampered access tokens', async () => {
    const { app } = setupAuditApp();

    const missing = await request(app).get('/api/protected');
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('MISSING_TOKEN');

    const expiredToken = jwt.sign(
      { userId: 1, role: 'entrepreneur' },
      process.env.JWT_SECRET,
      { expiresIn: -10 }
    );
    const expired = await request(app)
      .get('/api/protected')
      .set('Authorization', `Bearer ${expiredToken}`);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('INVALID_TOKEN');

    const tampered = await request(app)
      .get('/api/protected')
      .set('Authorization', 'Bearer invalid.jwt.token');
    expect(tampered.status).toBe(401);
    expect(tampered.body.error.code).toBe('INVALID_TOKEN');
  });
});
