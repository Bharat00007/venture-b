const express = require('express');
const request = require('supertest');

// Mock nodemailer and contactLimiter before requiring contactRoutes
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
