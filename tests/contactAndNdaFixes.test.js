const express = require('express');
const request = require('supertest');

// Mock nodemailer and rateLimit before requiring routes
const mockSendMail = jest.fn();
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({
    sendMail: mockSendMail,
  })),
}));

jest.mock('../utilities/rateLimit', () => ({
  contactLimiter: (req, res, next) => next(),
  loginLimiter: (req, res, next) => next(),
  registerLimiter: (req, res, next) => next(),
  passwordResetLimiter: (req, res, next) => next(),
}));

const contactRoutes = require('../routes/contactRoutes');

describe('Landing-page /api/contact endpoint', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/contact', contactRoutes);
  });

  beforeEach(() => {
    mockSendMail.mockReset();
  });

  test('rejects missing message with 400', async () => {
    const res = await request(app)
      .post('/api/contact')
      .send({ name: 'Test User', email: 'test@example.com', type: 'contact' });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  test('rejects invalid email with 400', async () => {
    const res = await request(app)
      .post('/api/contact')
      .send({ name: 'Test User', email: 'not-an-email', message: 'Hello', type: 'contact' });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  test('rejects out-of-range rating with 400', async () => {
    const res = await request(app)
      .post('/api/contact')
      .send({ message: 'Great app', type: 'feedback', rating: 9 });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  test('sends contact form email and returns 200', async () => {
    mockSendMail.mockResolvedValueOnce({ messageId: 'msg-1' });

    const res = await request(app)
      .post('/api/contact')
      .send({
        name: 'Alice Founder',
        email: 'alice@startup.io',
        company: 'Acme Labs',
        message: 'Interested in partnering with VentureFlock.',
        type: 'contact',
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      message: 'Email sent successfully',
    });
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    const mailArgs = mockSendMail.mock.calls[0][0];
    expect(mailArgs.replyTo).toBe('alice@startup.io');
    expect(mailArgs.subject).toBe('New Website Message');
    expect(mailArgs.text).toContain('Company: Acme Labs');
    expect(mailArgs.text).toContain('Interested in partnering with VentureFlock.');
  });

  test('sends feedback form email with category and rating and returns 200', async () => {
    mockSendMail.mockResolvedValueOnce({ messageId: 'msg-2' });

    const res = await request(app)
      .post('/api/contact')
      .send({
        name: 'Bob Mentor',
        email: 'bob@mentor.org',
        message: 'Add dark mode toggle in profile.',
        type: 'feedback',
        category: 'feature',
        rating: 5,
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    const mailArgs = mockSendMail.mock.calls[0][0];
    expect(mailArgs.subject).toBe('New Website Feedback [feature] (5/5)');
    expect(mailArgs.text).toContain('Category: feature');
    expect(mailArgs.text).toContain('Rating: 5/5');
  });

  test('returns safe 500 error when SMTP delivery fails', async () => {
    mockSendMail.mockRejectedValueOnce(new Error('ECONNREFUSED smtp-relay.brevo.com:465 password=secret'));

    const res = await request(app)
      .post('/api/contact')
      .send({
        name: 'Alice',
        email: 'alice@startup.io',
        message: 'Hello there',
        type: 'contact',
      });

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe('EMAIL_SEND_FAILED');
    expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});

describe('NDA registration failure & transaction rollback paths', () => {
  function setupIsolatedRegisterApp({
    pdfError = null,
    integrityError = null,
    r2Error = null,
    dbCommitError = null,
  }) {
    let app;
    const dbClientQuery = jest.fn(async (sql) => {
      if (sql.includes('INSERT INTO users')) {
        return {
          rows: [{
            id: 999,
            nda_signed_at: new Date('2026-12-07T00:00:00.000Z'),
            nda_valid_until: new Date('2028-12-07T00:00:00.000Z'),
          }],
        };
      }
      if (sql.includes('INSERT INTO nda_signatures') && dbCommitError) {
        throw dbCommitError;
      }
      return { rows: [] };
    });
    const dbClientRelease = jest.fn();
    const deleteFromR2 = jest.fn().mockResolvedValue(undefined);
    // Files and emails take seconds. No database connection may be kept meanwhile.
    const freeConnection = () => expect(dbClientRelease).toHaveBeenCalledTimes(connect.mock.calls.length);
    const connect = jest.fn(async () => ({ query: dbClientQuery, release: dbClientRelease }));
    const sendEmail = jest.fn(async () => freeConnection());
    const uploadFilesToR2 = jest.fn(async () => {
      freeConnection();
      if (r2Error) throw r2Error;
      return 'https://cdn.example.com/nda/nda-999.pdf';
    });
    uploadFilesToR2.deleteFromR2 = deleteFromR2;

    jest.isolateModules(() => {
      jest.doMock('../db', () => ({
        query: jest.fn(async () => ({ rows: [] })),
        connect,
      }));
      jest.doMock('../utilities/ndaGenerator', () => ({
        createSignedNdaPdf: jest.fn(async () => {
          if (pdfError) throw pdfError;
          return '/tmp/fake.pdf';
        }),
        verifyNdaPdfIntegrity: jest.fn(async () => {
          if (integrityError) throw integrityError;
          return { isValid: true, message: 'Verified' };
        }),
      }));
      jest.doMock('../utilities/uploadFilesToR2', () => uploadFilesToR2);
      jest.doMock('../utilities/emailUtils', () => ({
        sendVerificationEmail: sendEmail,
        sendWelcomeEmail: sendEmail,
        sendPasswordResetEmail: jest.fn().mockResolvedValue(undefined),
      }));

      const authController = require('../controllers/authController');
      app = express();
      app.use(express.json());
      app.post('/api/auth/register', (req, res) => {
        req.headers['x-forwarded-for'] = '203.0.113.10';
        return authController.register(req, res);
      });
    });

    return { app, dbClientQuery, dbClientRelease, uploadFilesToR2, deleteFromR2, sendEmail };
  }

  const validPayload = {
    email: 'founder@example.com',
    fullName: 'Alice Founder',
    password: 'StrongPassword123!',
    role: 'entrepreneur',
    address: '123 Startup Lane, Nagpur',
    contactNo: '9876543210',
    countryCode: 'IN',
    ndaSignedName: 'Alice Founder',
    ndaSignatureImage: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    signatureMethod: 'draw',
    ndaVersion: 'v2.0',
  };

  test('keeps no database connection while it stores the NDA and sends the emails', async () => {
    const { app, dbClientQuery, sendEmail } = setupIsolatedRegisterApp({});

    const res = await request(app).post('/api/auth/register').send(validPayload);

    expect(res.status).toBe(201);
    expect(sendEmail).toHaveBeenCalledTimes(2);
    await Promise.all(sendEmail.mock.results.map(({ value }) => value));
    expect(dbClientQuery).toHaveBeenLastCalledWith('COMMIT');
  });

  test('saves nothing and returns NDA_GENERATION_FAILED when PDF generation fails', async () => {
    const { app, dbClientQuery, uploadFilesToR2 } = setupIsolatedRegisterApp({
      pdfError: new Error('PhantomJS Auto configuration failed at /secret/path'),
    });

    const res = await request(app).post('/api/auth/register').send(validPayload);

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('NDA_GENERATION_FAILED');
    expect(JSON.stringify(res.body)).not.toContain('/secret/path');
    expect(dbClientQuery).not.toHaveBeenCalled(); // the account is saved last
    expect(uploadFilesToR2).not.toHaveBeenCalled();
  });

  test('saves nothing and returns NDA_INTEGRITY_FAILED when integrity check fails', async () => {
    const { app, dbClientQuery, uploadFilesToR2 } = setupIsolatedRegisterApp({
      integrityError: new Error('Canonical NDA integrity check failed'),
    });

    const res = await request(app).post('/api/auth/register').send(validPayload);

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('NDA_INTEGRITY_FAILED');
    expect(dbClientQuery).not.toHaveBeenCalled(); // the account is saved last
    expect(uploadFilesToR2).not.toHaveBeenCalled();
  });

  test('saves nothing and returns NDA_STORAGE_FAILED when R2 upload fails', async () => {
    const { app, dbClientQuery, deleteFromR2 } = setupIsolatedRegisterApp({
      r2Error: new Error('R2 AccessDenied'),
    });

    const res = await request(app).post('/api/auth/register').send(validPayload);

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('NDA_STORAGE_FAILED');
    expect(dbClientQuery).not.toHaveBeenCalled(); // the account is saved last
    expect(deleteFromR2).not.toHaveBeenCalled();
  });

  test('rolls back DB and deletes orphaned R2 PDF when DB audit insert fails after R2 upload', async () => {
    const { app, dbClientQuery, dbClientRelease, deleteFromR2 } = setupIsolatedRegisterApp({
      dbCommitError: new Error('DB connection lost during audit insert'),
    });

    const res = await request(app).post('/api/auth/register').send(validPayload);

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('SERVER_ERROR');
    expect(dbClientQuery).toHaveBeenCalledWith('ROLLBACK');
    expect(deleteFromR2).toHaveBeenCalledTimes(1);
    expect(dbClientRelease).toHaveBeenCalledTimes(1);
    expect(deleteFromR2.mock.calls[0][0]).toMatch(/^nda\/nda-\d+-[0-9a-f-]{36}\.pdf$/);
  });
});
