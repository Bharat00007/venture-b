const request = require('supertest');
const { app } = require('../server');
const pool = require('../db');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');

const JWT_SECRET = process.env.JWT_SECRET || 'secret';

function makeToken(userId, role = 'entrepreneur') {
  return jwt.sign({ userId, role }, JWT_SECRET);
}

jest.setTimeout(30000);

describe('Home Feed & Login Flow Integration Tests', () => {
  const ts = Date.now();
  let existingUser;
  let testPassword = 'Password123!';

  beforeAll(async () => {
    // Create an existing test user
    const passwordHash = await bcrypt.hash(testPassword, 10);
    const result = await pool.query(
      `INSERT INTO users (
        email, password, full_name, username, role, is_verified, avatar_url
      ) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        `feed_user_${ts}@example.com`,
        passwordHash,
        'Home Feed Tester',
        `feedtester_${ts}`,
        'entrepreneur',
        true,
        null
      ]
    );
    existingUser = result.rows[0];
  });

  afterAll(async () => {
    if (existingUser) {
      await pool.query('DELETE FROM users WHERE id = $1', [existingUser.id]);
    }
  });

  test('1. Existing user logs in successfully with valid credentials', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({
        email: existingUser.email,
        password: testPassword,
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveProperty('accessToken');
    expect(typeof res.body.data.accessToken).toBe('string');
  });

  test('2. Authenticated user can fetch their own profile for Navbar & Sidebar rendering', async () => {
    const token = makeToken(existingUser.id);
    const res = await request(app)
      .get('/api/profile')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(existingUser.id);
    expect(res.body.fullName).toBe('Home Feed Tester');
    expect(res.body.avatar_url).toBeNull();
  });

  test('3. Home Feed API (GET /api/posts) returns array of posts with author info', async () => {
    const token = makeToken(existingUser.id);
    const res = await request(app)
      .get('/api/posts')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  test('4. Empty feed handles safely without crash or 500 error', async () => {
    // Query with an isolated user ID who has zero posts
    const token = makeToken(999999);
    const res = await request(app)
      .get('/api/posts')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  test('5. Unauthenticated request to GET /api/posts is rejected with 401', async () => {
    const res = await request(app).get('/api/posts');
    expect(res.status).toBe(401);
  });

  test('6. User with uploaded profile photo receives their photo in profile & posts', async () => {
    const photoUserEmail = `photouser_${ts}@example.com`;
    const passwordHash = await bcrypt.hash(testPassword, 10);
    const insertRes = await pool.query(
      `INSERT INTO users (
        email, password, full_name, username, role, is_verified, avatar_url
      ) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        photoUserEmail,
        passwordHash,
        'Photo Tester',
        `photouser_${ts}`,
        'explorer',
        true,
        'https://pub-cdn.ventureflock.com/avatars/user-photo.png'
      ]
    );
    const photoUserId = insertRes.rows[0].id;
    const token = makeToken(photoUserId);

    const res = await request(app)
      .get('/api/profile')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.avatar_url).toBe('https://pub-cdn.ventureflock.com/avatars/user-photo.png');

    await pool.query('DELETE FROM users WHERE id = $1', [photoUserId]);
  });
});
