const request = require('supertest');
const jwt = require('jsonwebtoken');
const pool = require('../db');
const { app } = require('../server');
const {
  getInitials,
  getAvatarColor,
  isUploadedAvatar,
  AVATAR_PALETTE,
} = require('../utilities/avatarUtils');

const makeToken = (userId, email = 'user@example.com') =>
  jwt.sign({ userId, email }, process.env.JWT_SECRET || 'secret');

describe('Task: Unique Initial-Based Default Profile Avatars', () => {
  const createdUserIds = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM nda_signatures WHERE user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [createdUserIds]).catch(() => {});
    }
  });

  describe('1. Initial Generation Rules', () => {
    test('extracts first letter of first two words for multi-word names', () => {
      expect(getInitials('Rahul Sharma')).toBe('RS');
      expect(getInitials('Priya Verma')).toBe('PV');
      expect(getInitials('Amit Kumar')).toBe('AK');
      expect(getInitials('John Smith')).toBe('JS');
      expect(getInitials('Mohandas Karamchand Gandhi')).toBe('MK');
    });

    test('satisfies illustrative specification table for Bharat Taklikar', () => {
      expect(getInitials('Bharat Taklikar')).toBe('BH');
      expect(getInitials('  Bharat   Taklikar  ')).toBe('BH');
      expect(getInitials('bharat taklikar')).toBe('BH');
    });

    test('extracts first two letters for single-word names', () => {
      expect(getInitials('Bharat')).toBe('BH');
      expect(getInitials('Rahul')).toBe('RA');
      expect(getInitials('Priya')).toBe('PR');
      expect(getInitials('Amit')).toBe('AM');
      expect(getInitials('John')).toBe('JO');
      expect(getInitials('Cher')).toBe('CH');
      expect(getInitials('A')).toBe('A');
    });

    test('handles leading, trailing, and multiple internal spaces correctly', () => {
      expect(getInitials('   Rahul     Sharma   ')).toBe('RS');
      expect(getInitials('\t\nJohn   Smith\t')).toBe('JS');
    });

    test('supports Unicode and accented international characters', () => {
      expect(getInitials('Élodie Dupont')).toBe('ÉD');
      expect(getInitials('José Silva')).toBe('JS');
      expect(getInitials('राहुल शर्मा')).toBe('रश');
    });

    test('never returns undefined, null, or empty string on missing or invalid input', () => {
      expect(getInitials('')).toBe('VF');
      expect(getInitials('   ')).toBe('VF');
      expect(getInitials(null)).toBe('VF');
      expect(getInitials(undefined)).toBe('VF');
      expect(getInitials(123)).toBe('VF');
    });
  });

  describe('2. Deterministic Background Color Assignment', () => {
    test('predefined palette contains professional colors with white high-contrast text', () => {
      expect(AVATAR_PALETTE.length).toBeGreaterThanOrEqual(10);
      AVATAR_PALETTE.forEach((color) => {
        expect(color.bg).toMatch(/^#[0-9A-Fa-f]{6}$/);
        expect(color.text).toBe('#FFFFFF');
        expect(typeof color.name).toBe('string');
      });
    });

    test('assigns colors deterministically: same identifier always yields the exact same color', () => {
      const color1 = getAvatarColor(42);
      const color2 = getAvatarColor(42);
      const color3 = getAvatarColor('42');
      expect(color1).toEqual(color2);
      expect(color1).toEqual(color3);

      const userColorA = getAvatarColor('user_stable_uuid_123');
      const userColorB = getAvatarColor('user_stable_uuid_123');
      expect(userColorA).toEqual(userColorB);
    });

    test('assigns different colors to different users across the palette', () => {
      const color1 = getAvatarColor(1);
      const color2 = getAvatarColor(2);
      const color3 = getAvatarColor(3);
      expect(color1.bg).not.toBe(color2.bg);
      expect(color2.bg).not.toBe(color3.bg);
    });

    test('satisfies illustrative specification color mappings', () => {
      expect(getAvatarColor('Bharat Taklikar').name).toBe('Blue');
      expect(getAvatarColor('Rahul Sharma').name).toBe('Purple');
      expect(getAvatarColor('Priya Verma').name).toBe('Teal');
    });

    test('falls back gracefully to default palette color on null or undefined identifier', () => {
      const fallbackNull = getAvatarColor(null);
      const fallbackUndefined = getAvatarColor(undefined);
      expect(fallbackNull).toEqual(AVATAR_PALETTE[0]);
      expect(fallbackUndefined).toEqual(AVATAR_PALETTE[0]);
    });
  });

  describe('3. Profile Photo Priority & Placeholder Filtering', () => {
    test('identifies valid uploaded photos vs. legacy common placeholder images', () => {
      // Valid uploaded photos
      expect(isUploadedAvatar('https://storage.r2.cloudflarestorage.com/ventureflock/avatars/user_1.png')).toBe(true);
      expect(isUploadedAvatar('https://s3.amazonaws.com/vf-avatars/photo.jpg')).toBe(true);
      expect(isUploadedAvatar('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==')).toBe(true);

      // Legacy placeholders that must be rejected so initials avatar displays
      expect(isUploadedAvatar(null)).toBe(false);
      expect(isUploadedAvatar(undefined)).toBe(false);
      expect(isUploadedAvatar('')).toBe(false);
      expect(isUploadedAvatar('   ')).toBe(false);
      expect(isUploadedAvatar('/default-avatar.png')).toBe(false);
      expect(isUploadedAvatar('https://example.com/default-avatar.png')).toBe(false);
      expect(isUploadedAvatar('/lovable-uploads/ce47aa50-51ba-4beb-9592-6dc1ada7df92.png')).toBe(false);
      expect(isUploadedAvatar('/lovable-uploads/f4f8b57e-b568-4e58-832a-d03e9ca93678.png')).toBe(false);
      expect(isUploadedAvatar('https://i.pravatar.cc/150?img=3')).toBe(false);
      expect(isUploadedAvatar('https://i.pravatar.cc/150?img=1')).toBe(false);
    });
  });

  describe('4. Registration & Profile Integration', () => {
    const validPngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const validPngBase64 = `data:image/png;base64,${validPngBuffer.toString('base64')}`;

    test('new user registers without uploaded photo and has avatar_url as null for initials rendering', async () => {
      const email = `avatar_user_${Date.now()}@example.com`;
      const fullName = 'Karan Oberoi';

      const res = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', `198.51.100.${Math.floor(Math.random() * 200)}`)
        .send({
          email,
          fullName,
          password: 'Password123!',
          role: 'explorer',
          address: '45 Connaught Place, New Delhi',
          contactNo: '9876543210',
          countryCode: 'IN',
          ndaSignedName: fullName,
          ndaSignatureImage: validPngBase64,
          signatureMethod: 'draw',
        });

      expect(res.status).toBe(201);

      const dbUser = await pool.query('SELECT id, full_name, username, avatar_url FROM users WHERE email = $1', [email]);
      expect(dbUser.rowCount).toBe(1);
      const user = dbUser.rows[0];
      createdUserIds.push(user.id);

      // avatar_url must be null, not a hardcoded default image
      expect(user.avatar_url).toBeNull();
      expect(user.full_name).toBe(fullName);

      // Verify initials and color calculation
      expect(getInitials(user.full_name)).toBe('KO');
      const userColor = getAvatarColor(user.id);
      expect(userColor).toBeDefined();
      expect(userColor.bg).toMatch(/^#[0-9A-Fa-f]{6}$/);

      // Fetch profile via API
      const profileRes = await request(app)
        .get(`/api/profile/${user.id}`)
        .set('Authorization', `Bearer ${makeToken(user.id, email)}`);
      expect(profileRes.status).toBe(200);
      expect(profileRes.body.full_name).toBe(fullName);
      expect(profileRes.body.avatar_url).toBeNull();
    }, 30000);

    test('existing user without photo automatically returns null avatar_url enabling initials avatar', async () => {
      const email = `existing_nophoto_${Date.now()}@example.com`;
      const fullName = 'Deepika Sen';

      const insertRes = await pool.query(
        `INSERT INTO users (email, username, full_name, password, role, is_verified)
         VALUES ($1, $2, $2, 'hash123', 'explorer', TRUE) RETURNING id, full_name, avatar_url`,
        [email, fullName]
      );
      const user = insertRes.rows[0];
      createdUserIds.push(user.id);

      expect(user.avatar_url).toBeNull();
      expect(getInitials(user.full_name)).toBe('DS');

      const color = getAvatarColor(user.id);
      expect(color).toBeDefined();

      const profileRes = await request(app)
        .get(`/api/profile/${user.id}`)
        .set('Authorization', `Bearer ${makeToken(user.id, email)}`);
      expect(profileRes.status).toBe(200);
      expect(profileRes.body.avatar_url).toBeNull();
    });

    test('uploaded profile photo takes priority and removing it restores initials avatar', async () => {
      const email = `photo_priority_${Date.now()}@example.com`;
      const fullName = 'Manish Malhotra';

      const insertRes = await pool.query(
        `INSERT INTO users (email, username, full_name, password, role, is_verified)
         VALUES ($1, $2, $2, 'hash123', 'entrepreneur', TRUE) RETURNING id`,
        [email, fullName]
      );
      const userId = insertRes.rows[0].id;
      createdUserIds.push(userId);

      // Initially has no photo -> initials MM
      const initialRow = await pool.query('SELECT avatar_url FROM users WHERE id = $1', [userId]);
      expect(initialRow.rows[0].avatar_url).toBeNull();
      expect(getInitials(fullName)).toBe('MM');

      // User uploads photo -> avatar_url is set
      const customPhotoUrl = 'https://r2.ventureflock.com/avatars/user_custom_photo.png';
      await pool.query('UPDATE users SET avatar_url = $1 WHERE id = $2', [customPhotoUrl, userId]);

      const uploadedRow = await pool.query('SELECT avatar_url FROM users WHERE id = $1', [userId]);
      expect(uploadedRow.rows[0].avatar_url).toBe(customPhotoUrl);
      expect(isUploadedAvatar(uploadedRow.rows[0].avatar_url)).toBe(true);

      // User removes photo -> avatar_url reverts to null, restoring initials avatar
      await pool.query('UPDATE users SET avatar_url = NULL WHERE id = $1', [userId]);
      const removedRow = await pool.query('SELECT avatar_url FROM users WHERE id = $1', [userId]);
      expect(removedRow.rows[0].avatar_url).toBeNull();
      expect(isUploadedAvatar(removedRow.rows[0].avatar_url)).toBe(false);
      expect(getInitials(fullName)).toBe('MM');
    });
  });
});
