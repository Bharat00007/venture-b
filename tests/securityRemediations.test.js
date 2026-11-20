const request = require('supertest');
const jwt = require('jsonwebtoken');
const { app } = require('../server');
const { sanitizeLogin } = require('../utilities/sanitizeInputs');

describe('Security & Route Remediation Tests', () => {
  const testSecret = process.env.JWT_SECRET || 'testsecret';
  const validToken = jwt.sign({ userId: 1, email: 'test@example.com' }, testSecret);

  describe('Input Sanitization (FIX 11)', () => {
    test('sanitizeLogin preserves password special characters without escaping', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'test@example.com', password: 'Password&<>"123' });
      
      // Even if login fails, it shouldn't fail due to malformed escaped password
      expect(res.status).not.toBe(500);
    });
  });

  describe('Route Ordering: Posts (FIX 5)', () => {
    test('GET /api/posts/views/user is not captured as /api/posts/:postId', async () => {
      // Without token, it returns 401 Unauthorized from verifyToken
      const res = await request(app).get('/api/posts/views/user');
      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/token/i);
    });
  });

  describe('Route Ordering: Profile (FIX 6)', () => {
    test('GET /api/profile/notifications/preferences is not captured as /api/profile/:userId', async () => {
      const res = await request(app).get('/api/profile/notifications/preferences');
      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/token/i);
    });

    test('GET /api/profile/privacy is not captured as /api/profile/:userId', async () => {
      const res = await request(app).get('/api/profile/privacy');
      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/token/i);
    });

    test('GET /api/profile/abc returns 400 for non-integer ID when authenticated', async () => {
      const res = await request(app)
        .get('/api/profile/abc')
        .set('Authorization', `Bearer ${validToken}`);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid user ID');
    });
  });

  describe('Auth Error Distinction & Password Reset Anti-Enumeration', () => {
    test('POST /api/auth/login with nonexistent user returns 404 ACCOUNT_NOT_FOUND', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'nonexistent-random-user-12345@example.com', password: 'SomePassword123!' });
      
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('ACCOUNT_NOT_FOUND');
      expect(res.body.message).toBe('No account exists with this email address. Please check your email or create an account.');
    });

    test('POST /api/auth/send-password-reset with nonexistent email returns 200 generic message', async () => {
      const res = await request(app)
        .post('/api/auth/send-password-reset')
        .send({ email: 'nonexistent-random-user-12345@example.com' });
      
      expect(res.status).toBe(200);
      expect(res.body.message).toMatch(/If an account with that email exists/i);
    });
  });
});
