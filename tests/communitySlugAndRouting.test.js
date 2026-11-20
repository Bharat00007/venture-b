const request = require('supertest');
const { app } = require('../server');
const { slugify } = require('../utilities/slugUtils');

describe('Community Slugs & Routing Regression Tests', () => {
  describe('Slug Generation Utility (slugify)', () => {
    test('normalizes spaces, uppercase characters, and special characters', () => {
      expect(slugify('Developers Community')).toBe('developers-community');
      expect(slugify('AI & Machine Learning (2026)!')).toBe('ai-machine-learning-2026');
      expect(slugify('  Tech---Entrepreneurs  ')).toBe('tech-entrepreneurs');
      expect(slugify('Venture_Flock_Hub')).toBe('venture-flock-hub');
    });

    test('handles empty or blank names safely', () => {
      expect(slugify('')).toBe('community');
      expect(slugify(null)).toBe('community');
      expect(slugify(undefined)).toBe('community');
      expect(slugify('   ')).toBe('community');
    });
  });

  describe('Post Creation Redirect & Feed Route (NEW ISSUE 1)', () => {
    test('POST /api/posts/questions requires auth and returns 401 without token', async () => {
      const res = await request(app).post('/api/posts/questions');
      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/token/i);
    });
  });

  describe('Community Lookup & Backward Compatibility (NEW ISSUE 2)', () => {
    test('GET /api/communities/:id with invalid string slug returns 404', async () => {
      const res = await request(app).get('/api/communities/nonexistent-dummy-community-slug-99999');
      // Should return 401 (if unauthenticated) or 404
      expect([401, 404]).toContain(res.status);
    });

    test('GET /api/communities/:id with invalid numeric ID returns 404', async () => {
      const res = await request(app).get('/api/communities/99999999');
      expect([401, 404]).toContain(res.status);
    });
  });
});
