const request = require('supertest');
const jwt = require('jsonwebtoken');
const { app } = require('../server');
const { slugify } = require('../utilities/slugUtils');
const { checkCommunityMembership } = require('../middleware/communityMemberCheck');
const pool = require('../db');

jest.setTimeout(30000);

describe('Staging Verification & End-to-End Regression Suite', () => {
  const testSecret = process.env.JWT_SECRET || 'testsecret';
  const ownerToken = jwt.sign({ userId: 1, email: 'owner@example.com', role: 'admin' }, testSecret);
  const attackerToken = jwt.sign({ userId: 999, email: 'attacker@example.com', role: 'user' }, testSecret);

  describe('1. Post Creation & Route Authorization', () => {
    test('POST /api/posts/questions rejects unauthenticated requests with 401', async () => {
      const res = await request(app).post('/api/posts/questions');
      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/token/i);
    });

    test('POST /api/posts/ideas rejects unauthenticated requests with 401', async () => {
      const res = await request(app).post('/api/posts/ideas');
      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/token/i);
    });

    test('POST /api/posts/discussions rejects unauthenticated requests with 401', async () => {
      const res = await request(app).post('/api/posts/discussions');
      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/token/i);
    });
  });

  describe('2. Community Slugs & Collision Avoidance', () => {
    test('slugify normalizes complex names, symbols, and whitespace', () => {
      expect(slugify('NextGen AI & Robotics!')).toBe('nextgen-ai-robotics');
      expect(slugify('  Venture---Capitalists   ')).toBe('venture-capitalists');
      expect(slugify('Startup #1: Tech Innovations')).toBe('startup-1-tech-innovations');
    });

    test('communityMemberCheck resolves slugs and rejects non-existent communities', async () => {
      const result = await checkCommunityMembership(1, 'non-existent-community-slug-xyz');
      expect(result.isMember).toBe(false);
      expect(result.role).toBe(null);
    });
  });

  describe('3. Community Authorization & BOLA Defenses', () => {
    test('DELETE /api/communities/:id rejects unauthorized non-owners with 404/403', async () => {
      const res = await request(app)
        .delete('/api/communities/test-community')
        .set('Authorization', `Bearer ${attackerToken}`);
      expect([403, 404]).toContain(res.status);
    });

    test('POST /api/communities/:id/chatrooms rejects unauthorized non-admins with 403/404', async () => {
      const res = await request(app)
        .post('/api/communities/test-community/chatrooms')
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ chatroomName: 'hacked-channel' });
      expect([403, 404]).toContain(res.status);
    });

    test('PUT /api/communities/:id/general-settings rejects unauthorized users with 403/404', async () => {
      const res = await request(app)
        .put('/api/communities/test-community/general-settings')
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ name: 'Hacked Name', description: 'Desc', tagline: 'Tag', tags: ['hack'] });
      expect([403, 404]).toContain(res.status);
    });

    test('POST /api/community-assets/upload-community-assets/:communityId rejects unauthorized users with 403/404', async () => {
      const res = await request(app)
        .post('/api/community-assets/upload-community-assets/test-community')
        .set('Authorization', `Bearer ${attackerToken}`);
      expect([403, 404]).toContain(res.status);
    });
  });

  describe('4. File Upload Security & Validation', () => {
    test('Avatar upload rejects non-image MIME types', async () => {
      const res = await request(app)
        .post('/api/avatars/upload-avatar')
        .set('Authorization', `Bearer ${ownerToken}`)
        .attach('avatar', Buffer.from('console.log("malicious code")'), 'malicious.js');
      expect([400, 500]).toContain(res.status);
    });
  });

  describe('5. Account Deletion Transaction & FK Integrity', () => {
    test('DELETE /api/profile requires authentication', async () => {
      const res = await request(app).delete('/api/profile');
      expect(res.status).toBe(401);
    });
  });
});
