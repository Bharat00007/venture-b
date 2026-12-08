const express = require('express');
const request = require('supertest');
const { getPrimaryFrontendUrl, buildFrontendUrl } = require('../utilities/envConfig');

describe('Frontend URL resolution for emails (envConfig)', () => {
  test('extracts non-localhost production URL from comma-separated FRONTEND_URL', () => {
    expect(
      getPrimaryFrontendUrl({
        isProduction: true,
        frontendUrl: 'https://venture-f.vercel.app,http://localhost:8080',
      })
    ).toBe('https://venture-f.vercel.app');

    expect(
      getPrimaryFrontendUrl({
        isProduction: true,
        frontendUrl: 'http://localhost:8080, https://venture-f.vercel.app/',
      })
    ).toBe('https://venture-f.vercel.app');
  });

  test('throws in production when only localhost origins are configured', () => {
    expect(() =>
      getPrimaryFrontendUrl({
        isProduction: true,
        frontendUrl: 'http://localhost:8080,http://127.0.0.1:5173',
      })
    ).toThrow(/non-localhost production URL/i);
  });

  test('falls back to localhost in development when FRONTEND_URL is unset', () => {
    expect(
      getPrimaryFrontendUrl({
        isProduction: false,
        frontendAppUrl: '',
        frontendUrl: '',
      })
    ).toBe('http://localhost:8080');
  });

  test('buildFrontendUrl encodes token and avoids commas or double slashes', () => {
    const url = buildFrontendUrl(
      '/verify-email',
      { token: 'tok+123/abc=' },
      { isProduction: true, frontendUrl: 'https://venture-f.vercel.app/,http://localhost:8080' }
    );
    expect(url).toBe('https://venture-f.vercel.app/verify-email?token=tok%2B123%2Fabc%3D');
    expect(url).not.toContain('localhost');
    expect(url).not.toContain(',');
  });
});

describe('emailUtils verification & reset links with comma-separated FRONTEND_URL', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  test('sendVerificationEmail, sendWelcomeEmail, and sendPasswordResetEmail emit clean production URLs in HTML and text', async () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'http://localhost:8080,https://venture-f.vercel.app/';
    process.env.SMTP_FROM = 'VentureFlock <no-reply@ventureflock.com>';

    const mockSendMail = jest.fn().mockResolvedValue({ messageId: 'ok' });
    jest.doMock('nodemailer', () => ({
      createTransport: jest.fn(() => ({ sendMail: mockSendMail })),
    }));

    const {
      sendVerificationEmail,
      sendWelcomeEmail,
      sendPasswordResetEmail,
    } = require('../utilities/emailUtils');

    const token = 'test-uuid-token-1234';
    await sendVerificationEmail('user@example.com', 'Alice', token);
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    const verifyMail = mockSendMail.mock.calls[0][0];
    expect(verifyMail.html).toContain('https://venture-f.vercel.app/verify-email?token=test-uuid-token-1234');
    expect(verifyMail.text).toContain('https://venture-f.vercel.app/verify-email?token=test-uuid-token-1234');
    expect(verifyMail.html).not.toContain('localhost');
    expect(verifyMail.text).not.toContain('localhost');

    await sendWelcomeEmail('user@example.com', 'Alice');
    const welcomeMail = mockSendMail.mock.calls[1][0];
    expect(welcomeMail.html).toContain('https://venture-f.vercel.app/explore-communities');
    expect(welcomeMail.html).not.toContain('localhost');

    await sendPasswordResetEmail('user@example.com', 'reset-token-5678');
    const resetMail = mockSendMail.mock.calls[2][0];
    expect(resetMail.html).toContain('https://venture-f.vercel.app/reset-password?token=reset-token-5678');
    expect(resetMail.text).toContain('https://venture-f.vercel.app/reset-password?token=reset-token-5678');
    expect(resetMail.html).not.toContain('localhost');
  });
});

describe('authController.verifyEmail endpoint', () => {
  function createVerifyApp(mockQuery) {
    let app;
    jest.isolateModules(() => {
      jest.doMock('../db', () => ({ query: mockQuery }));
      const authController = require('../controllers/authController');
      app = express();
      app.get('/api/auth/verify-email', authController.verifyEmail);
    });
    return app;
  }

  test('rejects missing token with 400 MISSING_TOKEN', async () => {
    const mockQuery = jest.fn();
    const app = createVerifyApp(mockQuery);

    const res = await request(app).get('/api/auth/verify-email');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MISSING_TOKEN');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('rejects invalid or already-used token with 400 INVALID_TOKEN', async () => {
    const mockQuery = jest.fn().mockResolvedValueOnce({ rowCount: 0, rows: [] });
    const app = createVerifyApp(mockQuery);

    const res = await request(app).get('/api/auth/verify-email?token=used-or-bad-token');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  test('verifies valid token, clears token in DB, and returns 200', async () => {
    const mockQuery = jest.fn().mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 42, is_verified: true }] });
    const app = createVerifyApp(mockQuery);

    const res = await request(app).get('/api/auth/verify-email?token=valid-token-123');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('SET is_verified = TRUE, email_verification_token = NULL'),
      ['valid-token-123']
    );
  });

  test('returns 500 SERVER_ERROR on database failure', async () => {
    const mockQuery = jest.fn().mockRejectedValueOnce(new Error('DB timeout'));
    const app = createVerifyApp(mockQuery);

    const res = await request(app).get('/api/auth/verify-email?token=valid-token-123');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('SERVER_ERROR');
  });
});
