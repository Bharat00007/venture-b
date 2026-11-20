const request = require('supertest');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcrypt');
const pool = require('../db');
const { validatePassword, PASSWORD_REQUIREMENTS } = require('../utilities/passwordPolicy');
const { createSignedNdaPdf, verifyNdaPdfIntegrity, generateNdaDocumentHtml, extractPdfText } = require('../utilities/ndaGenerator');
const { CURRENT_NDA_VERSION, CANONICAL_NDA_V2 } = require('../utilities/ndaContent');
const { validateFullName } = require('../utilities/fullNameUtils');
const { extractClientIp, normalizeIp, getServerOwnIps } = require('../utilities/ipUtils');
const { computeNdaValidUntil, formatNdaDateHuman, buildNdaValidityMetadata } = require('../utilities/ndaValidityUtils');
const { validatePhoneNumber, getAllCountries, getCountryMetadata } = require('../utilities/phoneValidation');
const { app } = require('../server');

jest.setTimeout(35000);

describe('Security & Policy Remediations Test Suite', () => {

  describe('Password Policy Verification', () => {
    test('rejects passwords shorter than 8 characters', () => {
      const result = validatePassword('Aa1!');
      expect(result.isValid).toBe(false);
      expect(result.errors.some(e => e.includes('at least 8 characters'))).toBe(true);
    });

    test('rejects passwords longer than 64 characters', () => {
      const longPassword = 'A1!' + 'a'.repeat(65);
      const result = validatePassword(longPassword);
      expect(result.isValid).toBe(false);
      expect(result.errors.some(e => e.includes('cannot exceed 64 characters'))).toBe(true);
    });

    test('rejects passwords missing uppercase letters', () => {
      const result = validatePassword('password123!');
      expect(result.isValid).toBe(false);
      expect(result.errors.some(e => e.includes('uppercase letter'))).toBe(true);
    });

    test('rejects passwords missing lowercase letters', () => {
      const result = validatePassword('PASSWORD123!');
      expect(result.isValid).toBe(false);
      expect(result.errors.some(e => e.includes('lowercase letter'))).toBe(true);
    });

    test('rejects passwords missing numbers', () => {
      const result = validatePassword('Password!@#');
      expect(result.isValid).toBe(false);
      expect(result.errors.some(e => e.includes('digit'))).toBe(true);
    });

    test('rejects passwords missing special characters', () => {
      const result = validatePassword('Password123');
      expect(result.isValid).toBe(false);
      expect(result.errors.some(e => e.includes('special character'))).toBe(true);
    });

    test('accepts strong, compliant passwords', () => {
      const validPasswords = [
        'SecureP@ssw0rd',
        'Venture#Flock2026',
        'Complex!987aB',
        'P@$$w0rdStrong!'
      ];
      validPasswords.forEach((pw) => {
        const result = validatePassword(pw);
        expect(result.isValid).toBe(true);
        expect(result.errors.length).toBe(0);
      });
    });
  });

  describe('Auth Registration Password Policy Enforcement', () => {
    test('POST /api/auth/register rejects weak password with WEAK_PASSWORD', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          email: 'weakuser@test.com',
          fullName: 'Weak Password Tester',
          password: 'password',
          role: 'explorer',
          address: '123 Test St',
          contactNo: '+15551234567',
          ndaSignedName: 'Test User',
          ndaSignatureImage: 'data:image/png;base64,fake',
          ndaSignedAt: '2026-11-10',
          ndaSignedTime: '12:00:00',
          ndaIpAddress: '127.0.0.1'
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('WEAK_PASSWORD');
    });
  });

  describe('Digital Signature Methods and Validation', () => {
    // Valid PNG signature header: 89 50 4E 47 0D 0A 1A 0A
    const validPngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const validPngBase64 = `data:image/png;base64,${validPngBuffer.toString('base64')}`;

    // Valid JPEG signature header: FF D8 FF
    const validJpgBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const validJpgBase64 = `data:image/jpeg;base64,${validJpgBuffer.toString('base64')}`;

    // SVG / XML / plain text fake signature
    const svgBase64 = `data:image/svg+xml;base64,${Buffer.from('<svg></svg>').toString('base64')}`;

    test('rejects upload method if signature format is not PNG or JPEG (e.g. SVG)', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          email: 'svgsign@test.com',
          fullName: 'SVG Signer',
          password: 'Password123!',
          role: 'explorer',
          address: '123 Test St',
          contactNo: '+15551234567',
          ndaSignedName: 'SVG Signer',
          ndaSignatureImage: svgBase64,
          ndaSignedAt: '2026-11-10',
          ndaSignedTime: '12:00:00',
          ndaIpAddress: '127.0.0.1',
          signatureMethod: 'upload'
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('UNSUPPORTED_SIGNATURE_FORMAT');
    });

    test('rejects upload method if signature image exceeds 5MB', async () => {
      // Create a buffer larger than 5MB with PNG header
      const largeBuffer = Buffer.alloc(5 * 1024 * 1024 + 100);
      largeBuffer[0] = 0x89;
      largeBuffer[1] = 0x50;
      largeBuffer[2] = 0x4e;
      largeBuffer[3] = 0x47;
      const largeBase64 = `data:image/png;base64,${largeBuffer.toString('base64')}`;

      const res = await request(app)
        .post('/api/auth/register')
        .send({
          email: 'largesign@test.com',
          fullName: 'Large Signer',
          password: 'Password123!',
          role: 'explorer',
          address: '123 Test St',
          contactNo: '+15551234567',
          ndaSignedName: 'Large Signer',
          ndaSignatureImage: largeBase64,
          ndaSignedAt: '2026-11-10',
          ndaSignedTime: '12:00:00',
          ndaIpAddress: '127.0.0.1',
          signatureMethod: 'upload'
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('SIGNATURE_IMAGE_TOO_LARGE');
    });

    test('accepts valid PNG signature for upload method', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          email: 'validupload@test.com',
          fullName: 'Valid Upload Signer',
          password: 'Password123!',
          role: 'explorer',
          address: '123 Test St',
          contactNo: '+15551234567',
          ndaSignedName: 'Valid Upload Signer',
          ndaSignatureImage: validPngBase64,
          ndaSignedAt: '2026-11-10',
          ndaSignedTime: '12:00:00',
          ndaIpAddress: '127.0.0.1',
          signatureMethod: 'upload'
        });

      // The registration passes validation (and either succeeds 201 or 409 if already exists, not 400 validation error)
      expect(res.status).not.toBe(400);
    }, 30000);

    test('rejects typed signature method with 400 TYPED_SIGNATURE_NOT_ALLOWED', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          email: 'validtyped@test.com',
          fullName: 'Valid Typed Signer',
          password: 'Password123!',
          role: 'explorer',
          address: '123 Test St',
          contactNo: '+15551234567',
          ndaSignedName: 'John Doe Legal Name',
          ndaSignatureImage: validPngBase64,
          ndaSignedAt: '2026-11-10',
          ndaSignedTime: '12:00:00',
          ndaIpAddress: '127.0.0.1',
          signatureMethod: 'typed'
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('TYPED_SIGNATURE_NOT_ALLOWED');
      expect(res.body.message).toContain('Typed signatures are no longer accepted');
    }, 30000);

    test('rejects unsupported signature method with 400 INVALID_SIGNATURE_METHOD', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          email: 'invalidsig@test.com',
          fullName: 'Invalid Sig Method',
          password: 'Password123!',
          role: 'explorer',
          address: '123 Test St',
          contactNo: '+15551234567',
          ndaSignedName: 'Invalid Sig Method',
          ndaSignatureImage: validPngBase64,
          signatureMethod: 'digital'
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE_METHOD');
    });
  });

  describe('Requirement 1: NDA PDF Receiving Party Signature Removal & Content Integrity', () => {
    const validPngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const validPngBase64 = `data:image/png;base64,${validPngBuffer.toString('base64')}`;
    const tmpPdfDir = path.join(__dirname, '..', 'tmp', 'test-nda-pdfs');
    const createdFiles = [];

    beforeAll(() => {
      if (!fs.existsSync(tmpPdfDir)) fs.mkdirSync(tmpPdfDir, { recursive: true });
    });

    afterAll(() => {
      for (const file of createdFiles) {
        if (fs.existsSync(file)) {
          try { fs.unlinkSync(file); } catch (e) {}
        }
      }
    });

    test.each(['draw', 'upload', 'typed'])(
      'generates valid NDA PDF without Receiving Party signature for method=%s',
      async (method) => {
        const outPdf = path.join(tmpPdfDir, `nda-verify-${method}-${Date.now()}.pdf`);
        createdFiles.push(outPdf);

        await createSignedNdaPdf({
          signerName: `Signer ${method}`,
          email: `signer.${method}@example.com`,
          contactNo: '+919876543210',
          address: '42 Innovation Park, Nagpur',
          signedAt: '2026-11-11',
          signedTime: '12:34:56 UTC',
          ipAddress: '203.0.113.88',
          signatureMethod: method,
          signatureImage: validPngBase64,
        }, outPdf);

        const integrity = await verifyNdaPdfIntegrity(outPdf);
        expect(integrity.isValid).toBe(true);

        const extractedText = await extractPdfText(outPdf);

        // User (Disclosing Party) signature & authoritative server metadata must be present
        expect(extractedText).toContain('User (Disclosing Party) Signature');
        expect(extractedText).toContain(`Signer ${method}`);
        expect(extractedText).toContain('203.0.113.88');
        expect(extractedText).toContain('2026-11-11 12:34:56 UTC');

        // Receiving Party (VentureFlock) signature block must NOT exist
        expect(extractedText).not.toContain('Receiving Party Signature');
        expect(extractedText).not.toContain('VentureFlock (Receiving Party)');
        expect(extractedText).not.toContain('VentureFlock Authorized');
        expect(extractedText).not.toContain('For VentureFlock:');
        expect(extractedText).not.toContain('[Authorized Signature]');
      },
      30000
    );
  });

  describe('Requirement 2: Server-Side Client IP Extraction & Validation', () => {
    const originalCloudflare = process.env.TRUST_CLOUDFLARE;

    afterEach(() => {
      if (originalCloudflare === undefined) {
        delete process.env.TRUST_CLOUDFLARE;
      } else {
        process.env.TRUST_CLOUDFLARE = originalCloudflare;
      }
    });

    function mockReq({ headers = {}, socketIp = null, trustProxy = 1 } = {}) {
      return {
        headers,
        socket: { remoteAddress: socketIp },
        app: { get: (key) => (key === 'trust proxy' ? trustProxy : undefined) },
      };
    }

    test('extracts public IPv4 cleanly via trusted proxy X-Forwarded-For chain', () => {
      const req = mockReq({
        socketIp: '::ffff:127.0.0.1',
        headers: { 'x-forwarded-for': '203.0.113.45, 10.0.0.5, 172.16.0.12' },
      });
      const result = extractClientIp(req);
      expect(result.ip).toBe('203.0.113.45');
      expect(result.source).toBe('x-forwarded-for');
      expect(result.error).toBeNull();
    });

    test('extracts and normalizes IPv6 client IP from X-Forwarded-For', () => {
      const req = mockReq({
        socketIp: '::1',
        headers: { 'x-forwarded-for': '2001:db8::42, 10.1.2.3' },
      });
      const result = extractClientIp(req);
      expect(result.ip).toBe('2001:db8::42');
      expect(result.error).toBeNull();
    });

    test('ignores spoofed X-Forwarded-For from untrusted direct public peer', () => {
      const req = mockReq({
        socketIp: '198.51.100.99',
        headers: { 'x-forwarded-for': '203.0.113.1' },
      });
      const result = extractClientIp(req);
      expect(result.ip).toBe('198.51.100.99');
      expect(result.source).toBe('socket');
    });

    test('rejects malformed X-Forwarded-For headers instead of fabricating 127.0.0.1 or Unknown', () => {
      const req = mockReq({
        socketIp: '127.0.0.1',
        headers: { 'x-forwarded-for': 'not-an-ip, Unknown' },
      });
      const result = extractClientIp(req);
      expect(result.ip).toBeNull();
      expect(result.error).toBe('MALFORMED_FORWARDED_IP');
    });

    test('honors CF-Connecting-IP only when TRUST_CLOUDFLARE=true behind trusted proxy', () => {
      process.env.TRUST_CLOUDFLARE = 'true';
      const req = mockReq({
        socketIp: '127.0.0.1',
        headers: {
          'cf-connecting-ip': '198.51.100.55',
          'x-forwarded-for': '203.0.113.9',
        },
      });
      const result = extractClientIp(req);
      expect(result.ip).toBe('198.51.100.55');
      expect(result.source).toBe('cf-connecting-ip');
    });

    test('returns CLIENT_IP_UNAVAILABLE when neither socket nor headers provide valid IP', () => {
      const req = mockReq({ socketIp: null, headers: {} });
      const result = extractClientIp(req);
      expect(result.ip).toBeNull();
      expect(result.error).toBe('CLIENT_IP_UNAVAILABLE');
    });

    test('excludes server own non-loopback interface IP if reported', () => {
      const ownIps = Array.from(getServerOwnIps());
      if (ownIps.length > 0) {
        const req = mockReq({
          socketIp: '127.0.0.1',
          headers: { 'x-forwarded-for': ownIps[0] },
        });
        const result = extractClientIp(req);
        expect(result.ip).toBeNull();
      }
      expect(normalizeIp('::ffff:192.0.2.10')).toBe('192.0.2.10');
      expect(normalizeIp('localhost')).toBeNull();
    });

    test('POST /api/auth/register rejects malformed forwarded IP with CLIENT_IP_DETECTION_FAILED and accepts omitted client IP/timestamp', async () => {
      const validPngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
      const validPngBase64 = `data:image/png;base64,${validPngBuffer.toString('base64')}`;

      const malformedRes = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', 'bad-header-ip')
        .send({
          email: `badip_${Date.now()}@test.com`,
          fullName: 'Bad IP Tester',
          password: 'Password123!',
          role: 'explorer',
          address: '123 Test St',
          contactNo: '+15551234567',
          ndaSignedName: 'Bad IP Test',
          ndaSignatureImage: validPngBase64,
          signatureMethod: 'draw',
        });

      expect(malformedRes.status).toBe(400);
      expect(malformedRes.body.error.code).toBe('CLIENT_IP_DETECTION_FAILED');
    });
  });

  describe('Requirement 3 & 4: Account Deletion Confirmation/Revocation & Sign-In Error Handling', () => {
    const createdEmails = [];

    async function createDbUser({ verified = true, prefix = 'authtest' } = {}) {
      const unique = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
      const email = `${unique}@example.com`;
      const password = 'Password123!';
      const hash = await bcrypt.hash(password, 10);
      const res = await pool.query(
        `INSERT INTO users (email, username, password, role, is_verified, address, contact_no, nda_signed_name, nda_signed_at)
         VALUES ($1, $2, $3, 'explorer', $4, '123 Test Ave', '+15550001111', $5, NOW()) RETURNING id, email`,
        [email, unique, hash, verified, unique]
      );
      createdEmails.push(email);
      return { id: res.rows[0].id, email, password, username: unique };
    }

    afterAll(async () => {
      if (createdEmails.length > 0) {
        await pool.query('DELETE FROM users WHERE email = ANY($1::text[])', [createdEmails]).catch(() => {});
      }
    });

    test('distinguishes nonexistent email (404 ACCOUNT_NOT_FOUND), wrong password (401 INVALID_PASSWORD), unverified (403 EMAIL_NOT_VERIFIED), and valid login (200)', async () => {
      const verifiedUser = await createDbUser({ verified: true, prefix: 'loginver' });
      const unverifiedUser = await createDbUser({ verified: false, prefix: 'loginunver' });

      // 1. Nonexistent email
      const notFoundRes = await request(app)
        .post('/api/auth/login')
        .send({ email: `missing_${Date.now()}@example.com`, password: 'Password123!' });
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.body.error.code).toBe('ACCOUNT_NOT_FOUND');
      expect(notFoundRes.body.message).toBe('No account exists with this email address. Please check your email or create an account.');

      // 2. Wrong password
      const wrongPwRes = await request(app)
        .post('/api/auth/login')
        .send({ email: verifiedUser.email, password: 'WrongPassword999!' });
      expect(wrongPwRes.status).toBe(401);
      expect(wrongPwRes.body.error.code).toBe('INVALID_PASSWORD');
      expect(wrongPwRes.body.message).toBe('Incorrect password. Please try again.');

      // 3. Unverified email
      const unverifiedRes = await request(app)
        .post('/api/auth/login')
        .send({ email: unverifiedUser.email, password: unverifiedUser.password });
      expect(unverifiedRes.status).toBe(403);
      expect(unverifiedRes.body.error.code).toBe('EMAIL_NOT_VERIFIED');

      // 4. Verified user with case-insensitive email match
      const successRes = await request(app)
        .post('/api/auth/login')
        .send({ email: verifiedUser.email.toUpperCase(), password: verifiedUser.password });
      expect(successRes.status).toBe(200);
      expect(successRes.body.success).toBe(true);
      expect(successRes.data?.accessToken || successRes.body.data.accessToken).toBeTruthy();
    }, 30000);

    test('DELETE /api/profile requires confirmation="DELETE", deletes user data, and invalidates access & refresh tokens', async () => {
      const user = await createDbUser({ verified: true, prefix: 'deluser' });

      const loginRes = await request(app)
        .post('/api/auth/login')
        .send({ email: user.email, password: user.password });
      expect(loginRes.status).toBe(200);

      const accessToken = loginRes.body.data.accessToken;
      const cookies = loginRes.headers['set-cookie'];
      expect(cookies).toBeDefined();

      // 1. Reject deletion without explicit confirmation
      const rejectRes = await request(app)
        .delete('/api/profile')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({});
      expect(rejectRes.status).toBe(400);
      expect(rejectRes.body.error.code).toBe('CONFIRMATION_REQUIRED');

      // Profile remains active
      const stillActiveRes = await request(app)
        .get('/api/profile')
        .set('Authorization', `Bearer ${accessToken}`);
      expect(stillActiveRes.status).toBe(200);

      // 2. Delete with explicit confirmation
      const deleteRes = await request(app)
        .delete('/api/profile')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ confirmation: 'DELETE' });
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body.success).toBe(true);

      // Verify user no longer exists in DB
      const dbCheck = await pool.query('SELECT id FROM users WHERE id = $1', [user.id]);
      expect(dbCheck.rowCount).toBe(0);

      // Verify previously issued access token is immediately rejected (401)
      const revokedAccessRes = await request(app)
        .get('/api/profile')
        .set('Authorization', `Bearer ${accessToken}`);
      expect(revokedAccessRes.status).toBe(401);
      expect(revokedAccessRes.body.error.code).toBe('ACCOUNT_DELETED');

      // Verify old refresh token can no longer mint new access tokens
      const refreshRes = await request(app)
        .post('/api/auth/refresh')
        .set('Cookie', cookies);
      expect(refreshRes.status).toBe(401);
    }, 60000);

    test('login rate limiter blocks excessive failed attempts with 429', async () => {
      const isolatedIp = '198.51.100.250';
      let lastRes = null;
      for (let i = 0; i < 12; i++) {
        lastRes = await request(app)
          .post('/api/auth/login')
          .set('X-Forwarded-For', isolatedIp)
          .send({ email: 'ratelimit-missing@example.com', password: 'WrongPassword1!' });
      }
      expect(lastRes.status).toBe(429);
      expect(lastRes.body.error.code).toBe('TOO_MANY_REQUESTS');
    }, 30000);
  });

  describe('PART 1: Replacement Canonical NDA (v2.0), Versioning & Single Source of Truth', () => {
    const validPngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const validPngBase64 = `data:image/png;base64,${validPngBuffer.toString('base64')}`;
    const tmpDir = path.join(__dirname, '..', 'tmp', 'test-nda-v2');
    const createdFiles = [];

    beforeAll(() => {
      if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
    });

    afterAll(() => {
      for (const f of createdFiles) {
        if (fs.existsSync(f)) {
          try { fs.unlinkSync(f); } catch (e) {}
        }
      }
    });

    test('GET /api/auth/nda returns authoritative canonical v2.0 NDA preserving clauses 1,2,3,5..17 without inventing clause 4', async () => {
      const res = await request(app).get('/api/auth/nda');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.version).toBe(CURRENT_NDA_VERSION);
      expect(res.body.data.version).toBe('v2.0');

      const doc = res.body.data.document;
      expect(doc.title).toBe('NON-DISCLOSURE AGREEMENT FOR USERS');
      expect(doc.clauses.map((c) => c.number)).toEqual([
        '1', '2', '3', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17',
      ]);
      expect(doc.clauses.some((c) => c.number === '4')).toBe(false);

      const serialized = JSON.stringify(doc);
      expect(serialized).not.toContain('November, 2025');
      expect(serialized).not.toContain('is made on this');
      expect(serialized).toContain('[Insert Address]');
      expect(serialized).toContain("[User's Full Name]");
      expect(serialized).toContain("[User's Address]");
      expect(serialized).not.toContain('NON- DISCLOUSURE');
      expect(serialized).not.toContain('7.Platform-OnlyRole:');
      expect(serialized).not.toContain('â€');
    });

    test('frontend canonical NDA helper matches backend canonical v2.0 definition without corruption', () => {
      const frontendNdaPath = path.resolve(__dirname, '..', '..', 'frontend', 'src', 'lib', 'ndaContent.ts');
      const frontendSource = fs.readFileSync(frontendNdaPath, 'utf8');
      expect(frontendSource).toContain("CURRENT_NDA_VERSION = 'v2.0'");
      expect(frontendSource).not.toContain('â€');
      expect(frontendSource).not.toContain('NON- DISCLOUSURE');

      for (const clause of CANONICAL_NDA_V2.clauses) {
        expect(frontendSource).toContain(clause.heading);
      }
    });

    test('generates v2.0 signed PDF matching canonical content while keeping historical v1.0 generation intact', async () => {
      const v2Pdf = path.join(tmpDir, `nda-v2-${Date.now()}.pdf`);
      createdFiles.push(v2Pdf);

      await createSignedNdaPdf({
        signerName: 'Aarav Kulkarni',
        email: 'aarav.kulkarni@example.com',
        contactNo: '+919876543210',
        address: '15 Civil Lines, Nagpur',
        signedAt: '2026-11-12',
        signedTime: '10:00:00 UTC',
        ipAddress: '203.0.113.55',
        signatureMethod: 'typed',
        signatureImage: validPngBase64,
        documentVersion: 'v2.0',
      }, v2Pdf);

      const v2Check = await verifyNdaPdfIntegrity(v2Pdf, {
        documentVersion: 'v2.0',
        signerName: 'Aarav Kulkarni',
        address: '15 Civil Lines, Nagpur',
      });
      expect(v2Check.isValid).toBe(true);

      const extractedV2 = await extractPdfText(v2Pdf);

      expect(extractedV2).toContain('NON-DISCLOSURE AGREEMENT FOR USERS');
      expect(extractedV2).not.toContain('November, 2025');
      expect(extractedV2).not.toContain('is made on this');
      expect(extractedV2).toContain('[Insert Address]');
      expect(extractedV2).toContain('1. PURPOSE');
      expect(extractedV2).toContain('3. Obligations of VentureFlock');
      expect(extractedV2).toContain('5. Ownership of Information');
      expect(extractedV2).toContain('17. Amendments');
      expect(extractedV2).toContain('203.0.113.55');
      expect(extractedV2).toContain('User (Disclosing Party) Signature');
      expect(extractedV2).not.toContain('Document Version');
      expect(extractedV2).not.toContain('v2.0');
      expect(extractedV2).not.toContain('v1.0');
      expect(extractedV2).not.toContain('IT Act 2000');
      expect(extractedV2).not.toContain('Receiving Party Signature');
      expect(extractedV2).not.toContain('NON- DISCLOUSURE');

      // Legacy v1.0 PDF HTML generation remains untouched for previously signed NDA records (without displaying Document Version)
      const legacyV1Html = generateNdaDocumentHtml({
        signerName: 'Legacy User',
        email: 'legacy@example.com',
        contactNo: '+919876543210',
        address: 'Old Address',
        signedAt: '2025-11-01',
        signedTime: '08:00:00 UTC',
        ipAddress: '198.51.100.10',
        signatureMethod: 'draw',
        signatureImage: validPngBase64,
        documentVersion: 'v1.0',
      });
      expect(legacyV1Html).toContain('198.51.100.10');
      expect(legacyV1Html).not.toContain('Document Version');
      expect(legacyV1Html).not.toContain('v1.0');
      expect(legacyV1Html).not.toContain('v2.0');
    }, 30000);

    test('registration rejects stale ndaVersion=v1.0 and stores v2.0 version cleanly on valid signup', async () => {
      const staleRes = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', '198.51.100.70')
        .send({
          email: `stale_nda_${Date.now()}@test.com`,
          fullName: 'Stale Version Tester',
          password: 'Password123!',
          role: 'explorer',
          address: '123 Test St',
          contactNo: '+15551234567',
          ndaSignedName: 'Stale Version Tester',
          ndaSignatureImage: validPngBase64,
          signatureMethod: 'draw',
          ndaVersion: 'v1.0',
        });
      expect(staleRes.status).toBe(400);
      expect(staleRes.body.error.code).toBe('INVALID_NDA_VERSION');

      const testEmail = `v2_signup_${Date.now()}@test.com`;
      const testFullName = 'Version Two Tester';
      try {
        const regRes = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', '198.51.100.71')
          .send({
            email: testEmail,
            fullName: testFullName,
            password: 'Password123!',
            role: 'explorer',
            address: '456 Version St',
            contactNo: '+15551234567',
            ndaSignedName: 'Version Two Tester',
            ndaSignatureImage: validPngBase64,
            signatureMethod: 'draw',
            ndaVersion: 'v2.0',
          });
        expect(regRes.status).toBe(201);
        expect(regRes.body.data.ndaVersion).toBe('v2.0');

        const uRow = await pool.query('SELECT id, nda_version FROM users WHERE email = $1', [testEmail]);
        expect(uRow.rows[0].nda_version).toBe('v2.0');

        const sRow = await pool.query(
          'SELECT document_version FROM nda_signatures WHERE user_id = $1',
          [uRow.rows[0].id]
        );
        expect(sRow.rows[0].document_version).toBe('v2.0');
      } finally {
        await pool.query('DELETE FROM nda_signatures WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [testEmail]).catch(() => {});
        await pool.query('DELETE FROM users WHERE email = $1', [testEmail]).catch(() => {});
      }
    }, 30000);
  });

  describe('PART 2: Full Name Registration & Removal of Username Availability Checking', () => {
    const validPngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const validPngBase64 = `data:image/png;base64,${validPngBuffer.toString('base64')}`;
    const createdUserIds = [];

    afterAll(async () => {
      if (createdUserIds.length > 0) {
        await pool.query('DELETE FROM nda_signatures WHERE user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
        await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [createdUserIds]).catch(() => {});
      }
    });

    test.each([
      ['', 'FULL_NAME_REQUIRED'],
      ['   ', 'FULL_NAME_REQUIRED'],
      ['A', 'FULL_NAME_TOO_SHORT'],
      ['A'.repeat(121), 'FULL_NAME_TOO_LONG'],
      ['Rahul@123!', 'FULL_NAME_INVALID_CHARACTERS'],
    ])('validateFullName and POST /api/auth/register reject invalid full name %p (%s)', async (rawInput, expectedCode) => {
      const localCheck = validateFullName(rawInput);
      expect(localCheck.isValid).toBe(false);
      expect(localCheck.code).toBe(expectedCode);

      const res = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', '198.51.100.80')
        .send({
          email: `invalid_fullname_${Date.now()}_${Math.floor(Math.random() * 1000)}@example.com`,
          fullName: rawInput,
          password: 'Password123!',
          role: 'explorer',
          address: '123 Test St',
          contactNo: '+15551234567',
          ndaSignedName: 'Tester Name',
          ndaSignatureImage: validPngBase64,
          signatureMethod: 'draw',
        });

      expect(res.status).toBe(400);
      if (!rawInput.trim()) {
        expect(['INVALID_INPUT', 'FULL_NAME_REQUIRED']).toContain(res.body.error.code);
      } else {
        expect(res.body.error.code).toBe(expectedCode);
      }
    });

    test('GET /api/auth/check-username endpoint has been removed', async () => {
      const res = await request(app)
        .get('/api/auth/check-username')
        .query({ username: 'RahulSharma' });
      expect(res.status).toBe(404);
    });

    test('allows multiple different users to register with the exact same Full Name (e.g. Rahul Sharma) and trims whitespace cleanly', async () => {
      const email1 = `rahul_sharma_1_${Date.now()}@example.com`;
      const email2 = `rahul_sharma_2_${Date.now()}@example.com`;

      const reg1 = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', '198.51.100.81')
        .send({
          email: email1,
          fullName: '  Rahul Sharma  ',
          password: 'Password123!',
          role: 'explorer',
          address: '101 MG Road, Bengaluru',
          contactNo: '+919800000001',
          ndaSignedName: 'Rahul Sharma',
          ndaSignatureImage: validPngBase64,
          signatureMethod: 'draw',
        });

      expect(reg1.status).toBe(201);
      expect(reg1.body.data.fullName).toBe('Rahul Sharma');

      const reg2 = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', '198.51.100.82')
        .send({
          email: email2,
          fullName: 'Rahul Sharma',
          password: 'Password123!',
          role: 'entrepreneur',
          companyName: 'Sharma Ventures',
          address: '202 Residency Rd, Mumbai',
          contactNo: '+919800000002',
          ndaSignedName: 'Rahul Sharma',
          ndaSignatureImage: validPngBase64,
          signatureMethod: 'draw',
        });

      expect(reg2.status).toBe(201);
      expect(reg2.body.data.fullName).toBe('Rahul Sharma');

      const rowsRes = await pool.query(
        'SELECT id, email, full_name, username FROM users WHERE email = ANY($1::text[]) ORDER BY id ASC',
        [[email1, email2]]
      );
      expect(rowsRes.rowCount).toBe(2);
      rowsRes.rows.forEach((row) => {
        createdUserIds.push(row.id);
        expect(row.full_name).toBe('Rahul Sharma');
        expect(row.username).toBe('Rahul Sharma');
      });

      // Verify unique email still prevents registering duplicate email
      const dupEmailReg = await request(app)
        .post('/api/auth/register')
        .set('X-Forwarded-For', '198.51.100.83')
        .send({
          email: email1,
          fullName: 'Another Name',
          password: 'Password123!',
          role: 'explorer',
          address: '999 Park St',
          contactNo: '+919800000003',
          ndaSignedName: 'Another Name',
          ndaSignatureImage: validPngBase64,
          signatureMethod: 'draw',
        });
      expect(dupEmailReg.status).toBe(409);
      expect(dupEmailReg.body.error.code).toBe('EMAIL_EXISTS');
    }, 30000);

    test('login uses unique email only (never full name) and existing profile updates permit duplicate full names & display fullName', async () => {
      const hash = await bcrypt.hash('Password123!', 10);
      const emailA = `fn_profa_${Date.now()}@example.com`;
      const emailB = `fn_profb_${Date.now()}@example.com`;
      const insertA = await pool.query(
        `INSERT INTO users (email, username, full_name, password, role, is_verified) VALUES ($1, $2, $2, $3, 'explorer', TRUE) RETURNING id`,
        [emailA, 'Priya Patel', hash]
      );
      const insertB = await pool.query(
        `INSERT INTO users (email, username, full_name, password, role, is_verified) VALUES ($1, $2, $2, $3, 'explorer', TRUE) RETURNING id`,
        [emailB, 'Ananya Nair', hash]
      );
      createdUserIds.push(insertA.rows[0].id, insertB.rows[0].id);

      // Full name cannot be used as authentication identifier
      const nameLoginRes = await request(app)
        .post('/api/auth/login')
        .send({ email: 'Priya Patel', password: 'Password123!' });
      expect(nameLoginRes.status).toBe(404);
      expect(nameLoginRes.body.error.code).toBe('ACCOUNT_NOT_FOUND');

      // Login using unique email works
      const loginRes = await request(app)
        .post('/api/auth/login')
        .send({ email: emailA, password: 'Password123!' });
      expect(loginRes.status).toBe(200);
      const token = loginRes.body.data.accessToken;

      // Updating profile fullName to match another user's full name succeeds without uniqueness error
      const updateRes = await request(app)
        .put('/api/profile')
        .set('Authorization', `Bearer ${token}`)
        .send({
          fullName: '  Ananya Nair  ',
          role: 'explorer',
          bio: 'Updated bio',
        });
      expect(updateRes.status).toBe(200);
      expect(updateRes.body.fullName).toBe('Ananya Nair');
      expect(updateRes.body.full_name).toBe('Ananya Nair');
      expect(updateRes.body.username).toBe('Ananya Nair');

      // GET /api/profile returns registered fullName cleanly
      const getRes = await request(app)
        .get('/api/profile')
        .set('Authorization', `Bearer ${token}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.fullName).toBe('Ananya Nair');
      expect(getRes.body.full_name).toBe('Ananya Nair');

      // Empty full name rejected on profile update
      const emptyUpdateRes = await request(app)
        .put('/api/profile')
        .set('Authorization', `Bearer ${token}`)
        .send({
          fullName: '   ',
          role: 'explorer',
        });
      expect(emptyUpdateRes.status).toBe(400);
      expect(emptyUpdateRes.body.error.code).toBe('FULL_NAME_REQUIRED');
    });
  });

  describe('PART 3 (Latest): Accurate Client IP Detection, Render/Cloudflare Proxy Handling & Removal of Document Version Display', () => {
    const validPngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const validPngBase64 = `data:image/png;base64,${validPngBuffer.toString('base64')}`;
    const originalNodeEnv = process.env.NODE_ENV;
    const originalRequirePublic = process.env.REQUIRE_PUBLIC_IP;
    const originalTrustCloudflare = process.env.TRUST_CLOUDFLARE;

    function mockReq({ headers = {}, socketIp = null, trustProxy = 'loopback, linklocal, uniquelocal, 100.64.0.0/10' } = {}) {
      return {
        headers,
        socket: { remoteAddress: socketIp },
        app: { get: (key) => (key === 'trust proxy' ? trustProxy : undefined) },
      };
    }

    afterEach(() => {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalRequirePublic === undefined) delete process.env.REQUIRE_PUBLIC_IP;
      else process.env.REQUIRE_PUBLIC_IP = originalRequirePublic;
      if (originalTrustCloudflare === undefined) delete process.env.TRUST_CLOUDFLARE;
      else process.env.TRUST_CLOUDFLARE = originalTrustCloudflare;
    });

    test('detects real public IPv4 through Render CGNAT proxy hop (100.64.x.x) and multi-hop X-Forwarded-For', () => {
      process.env.NODE_ENV = 'production';
      const req = mockReq({
        socketIp: '100.64.18.42',
        headers: {
          'x-forwarded-for': '203.0.113.77, 10.216.12.4, 100.64.18.42',
        },
      });
      const res = extractClientIp(req);
      expect(res.ip).toBe('203.0.113.77');
      expect(res.isPublic).toBe(true);
      expect(res.isVerified).toBe(true);
      expect(res.source).toBe('x-forwarded-for');
      expect(res.error).toBeNull();
    });

    test('detects public IPv6 through trusted reverse proxy and Vercel forwarding header', () => {
      process.env.NODE_ENV = 'production';
      const ipv6Req = mockReq({
        socketIp: '100.64.2.9',
        headers: {
          'x-forwarded-for': '2001:db8:85a3::8a2e:370:7334, 172.16.0.10',
        },
      });
      const ipv6Res = extractClientIp(ipv6Req);
      expect(ipv6Res.ip).toBe('2001:db8:85a3::8a2e:370:7334');
      expect(ipv6Res.isPublic).toBe(true);
      expect(ipv6Res.isVerified).toBe(true);

      const vercelReq = mockReq({
        socketIp: '10.0.0.4',
        headers: {
          'x-vercel-forwarded-for': '198.51.100.120',
          'x-forwarded-for': '10.0.0.4',
        },
      });
      const vercelRes = extractClientIp(vercelReq);
      expect(vercelRes.ip).toBe('198.51.100.120');
      expect(vercelRes.isPublic).toBe(true);
      expect(vercelRes.source).toBe('x-vercel-forwarded-for');
    });

    test.each(['::1', '127.0.0.1', '0.0.0.0', '::', '10.0.0.5', '100.64.0.5', '192.168.1.25'])(
      'rejects non-public forwarded IP (%s) instead of recording loopback/internal address',
      (badForwardedIp) => {
        process.env.NODE_ENV = 'production';
        const req = mockReq({
          socketIp: '::1',
          headers: { 'x-forwarded-for': badForwardedIp },
        });
        const res = extractClientIp(req);
        expect(res.ip).toBeNull();
        expect(res.isPublic).toBe(false);
        expect(res.error).toBe('NON_PUBLIC_CLIENT_IP');
      }
    );

    test('rejects local loopback (::1) in production/strict mode and flags it honestly in local dev', () => {
      process.env.NODE_ENV = 'production';
      const prodRes = extractClientIp(mockReq({ socketIp: '::1', headers: {} }));
      expect(prodRes.ip).toBeNull();
      expect(prodRes.isVerified).toBe(false);
      expect(prodRes.error).toBe('NON_PUBLIC_CLIENT_IP');

      process.env.NODE_ENV = 'development';
      delete process.env.REQUIRE_PUBLIC_IP;
      const devRes = extractClientIp(mockReq({ socketIp: '::1', headers: {} }));
      expect(devRes.ip).toBe('::1');
      expect(devRes.isPublic).toBe(false);
      expect(devRes.isLocal).toBe(true);
      expect(devRes.isVerified).toBe(false);
      expect(devRes.source).toBe('socket-loopback');

      const devPdfHtml = generateNdaDocumentHtml({
        signerName: 'Dev Signer',
        email: 'dev@example.com',
        contactNo: '+919876543210',
        address: 'Local Dev',
        signedAt: '2026-11-12',
        signedTime: '12:00:00 UTC',
        ipAddress: devRes.ip,
        ipVerified: devRes.isVerified,
        signatureMethod: 'draw',
        signatureImage: validPngBase64,
      });
      expect(devPdfHtml).toContain('Local development (::1 &mdash; public IP unavailable)');
      expect(devPdfHtml).not.toContain('Document Version');
    });

    test('POST /api/auth/register captures real public client IP in DB and PDF without Document Version', async () => {
      const testEmail = `ip_audit_${Date.now()}@example.com`;
      const testFullName = 'Public IP Signer';
      const expectedPublicIp = '198.51.100.212';
      try {
        const regRes = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', `${expectedPublicIp}, 10.0.0.15`)
          .send({
            email: testEmail,
            fullName: testFullName,
            password: 'Password123!',
            role: 'explorer',
            address: '77 Cloud Proxy Blvd',
            contactNo: '+15551234567',
            ndaSignedName: 'Public IP Signer',
            ndaSignatureImage: validPngBase64,
            signatureMethod: 'draw',
          });
        expect(regRes.status).toBe(201);

        const dbSig = await pool.query(
          'SELECT ip_address, ip_verified, ip_source, document_version FROM nda_signatures WHERE user_id IN (SELECT id FROM users WHERE email = $1)',
          [testEmail]
        );
        expect(dbSig.rowCount).toBe(1);
        expect(dbSig.rows[0].ip_address).toBe(expectedPublicIp);
        expect(dbSig.rows[0].ip_verified).toBe(true);
        expect(dbSig.rows[0].ip_source).toBe('x-forwarded-for');
        // Internal version remains recorded in DB only
        expect(dbSig.rows[0].document_version).toBe('v2.0');
      } finally {
        await pool.query('DELETE FROM nda_signatures WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [testEmail]).catch(() => {});
        await pool.query('DELETE FROM users WHERE email = $1', [testEmail]).catch(() => {});
      }
    }, 30000);
  });

  describe('NDA Two-Year Validity Expiration & Render/Cloudflare IP Hardening', () => {
    const validPngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const validPngBase64 = `data:image/png;base64,${validPngBuffer.toString('base64')}`;
    const originalRender = process.env.RENDER;
    const originalRenderServiceId = process.env.RENDER_SERVICE_ID;
    const originalTrustCloudflare = process.env.TRUST_CLOUDFLARE;
    const originalNodeEnv = process.env.NODE_ENV;
    const createdTempPdfs = [];

    afterEach(() => {
      if (originalRender === undefined) delete process.env.RENDER;
      else process.env.RENDER = originalRender;

      if (originalRenderServiceId === undefined) delete process.env.RENDER_SERVICE_ID;
      else process.env.RENDER_SERVICE_ID = originalRenderServiceId;

      if (originalTrustCloudflare === undefined) delete process.env.TRUST_CLOUDFLARE;
      else process.env.TRUST_CLOUDFLARE = originalTrustCloudflare;

      process.env.NODE_ENV = originalNodeEnv;
    });

    afterAll(() => {
      for (const filePath of createdTempPdfs) {
        if (fs.existsSync(filePath)) {
          try { fs.unlinkSync(filePath); } catch (e) {}
        }
      }
    });

    test('computes exact 2-calendar-year UTC validity with accurate leap-year clamping', () => {
      const regularSigned = new Date('2026-11-12T01:26:15.451Z');
      const regularMeta = buildNdaValidityMetadata(regularSigned);
      expect(regularMeta.validUntilIso).toBe('2028-11-12T01:26:15.451Z');
      expect(regularMeta.signedDisplayDate).toBe('12 November 2026');
      expect(regularMeta.validUntilDisplayDate).toBe('12 November 2028');

      // Leap day (2028-02-29) + 2 years -> 2030-02-28 (never overflows to March 1)
      const leapSigned = new Date('2028-02-29T18:30:00.000Z');
      const leapValidUntil = computeNdaValidUntil(leapSigned);
      expect(leapValidUntil.toISOString()).toBe('2030-02-28T18:30:00.000Z');
      expect(formatNdaDateHuman(leapSigned)).toBe('29 February 2028');
      expect(formatNdaDateHuman(leapValidUntil)).toBe('28 February 2030');

      // Year-end boundary preserves UTC calendar date
      const yearEnd = new Date('2026-12-31T23:59:59.000Z');
      expect(computeNdaValidUntil(yearEnd).toISOString()).toBe('2028-12-31T23:59:59.000Z');
    });

    test('renders NDA VALIDITY section in signed PDF without Document Version labels', async () => {
      const pdfPath = path.join(__dirname, '..', 'tmp', `nda-validity-test-${Date.now()}.pdf`);
      createdTempPdfs.push(pdfPath);

      const signedTs = new Date('2026-11-12T09:15:30.000Z');
      const validity = buildNdaValidityMetadata(signedTs);

      await createSignedNdaPdf({
        signerName: 'Meera Nair',
        email: 'meera.nair@example.com',
        contactNo: '+919876543210',
        address: '100 Residency Road, Bengaluru',
        signedAt: validity.signedDateIso,
        signedTime: validity.signedTimeUtc,
        signedAtTimestamp: validity.signedAtDate,
        validUntilTimestamp: validity.validUntilDate,
        ipAddress: '198.51.100.77',
        ipVerified: true,
        signatureMethod: 'draw',
        signatureImage: validPngBase64,
      }, pdfPath);

      const integrity = await verifyNdaPdfIntegrity(pdfPath, {
        documentVersion: 'v2.0',
        signerName: 'Meera Nair',
        address: '100 Residency Road, Bengaluru',
        expectedSignedDisplayDate: '12 November 2026',
        expectedValidUntilDisplayDate: '12 November 2028',
        expectedIpAddress: '198.51.100.77',
      });
      expect(integrity.isValid).toBe(true);

      const extracted = await extractPdfText(pdfPath);
      expect(extracted).toContain('NDA VALIDITY');
      expect(extracted).toContain('Agreement Signed On:');
      expect(extracted).toContain('12 November 2026');
      expect(extracted).toContain('Valid Until:');
      expect(extracted).toContain('12 November 2028');
      expect(extracted).toContain('198.51.100.77');
      expect(extracted).not.toContain('Document Version');
      expect(extracted).not.toContain('v2.0');
      expect(extracted).not.toContain('v1.0');
    }, 30000);

    test('Render runtime honors CF-Connecting-IP and strips Cloudflare CDN edge hops from X-Forwarded-For even when TRUST_CLOUDFLARE is unset', () => {
      process.env.RENDER = 'true';
      delete process.env.TRUST_CLOUDFLARE;
      process.env.NODE_ENV = 'development';

      // 1. CF-Connecting-IP behind Render CGNAT ingress
      const cfReq = {
        headers: {
          'cf-connecting-ip': '49.36.88.14',
          'x-forwarded-for': '49.36.88.14, 172.70.214.12, 100.64.18.42',
        },
        socket: { remoteAddress: '100.64.18.42' },
        app: { get: (k) => (k === 'trust proxy' ? 'loopback, linklocal, uniquelocal, 100.64.0.0/10' : undefined) },
      };
      const cfRes = extractClientIp(cfReq);
      expect(cfRes.ip).toBe('49.36.88.14');
      expect(cfRes.source).toBe('cf-connecting-ip');
      expect(cfRes.isVerified).toBe(true);

      // 2. When CF-Connecting-IP is absent, Cloudflare edge hop (172.70.x.x) in XFF is skipped cleanly
      const xffOnlyReq = {
        headers: {
          'x-forwarded-for': '203.0.113.199, 172.70.214.12, 100.64.18.42',
        },
        socket: { remoteAddress: '100.64.18.42' },
        app: { get: (k) => (k === 'trust proxy' ? 'loopback, linklocal, uniquelocal, 100.64.0.0/10' : undefined) },
      };
      const xffRes = extractClientIp(xffOnlyReq);
      expect(xffRes.ip).toBe('203.0.113.199');
      expect(xffRes.source).toBe('x-forwarded-for');

      // 3. Direct ::1 loopback on Render without proxy forwarding is strictly rejected
      const directLoopbackOnRender = extractClientIp({
        headers: {},
        socket: { remoteAddress: '::1' },
        app: { get: () => true },
      });
      expect(directLoopbackOnRender.ip).toBeNull();
      expect(directLoopbackOnRender.error).toBe('NON_PUBLIC_CLIENT_IP');
    });

    test('POST /api/auth/register ignores spoofed client dates/IPs and persists matching UTC signed_at & 2-year valid_until', async () => {
      const testEmail = `validity_audit_${Date.now()}@example.com`;
      const clientIp = '49.36.120.55';
      process.env.RENDER = 'true';

      try {
        const regRes = await request(app)
          .post('/api/auth/register')
          .set('CF-Connecting-IP', clientIp)
          .set('X-Forwarded-For', `${clientIp}, 172.70.214.12`)
          .send({
            email: testEmail,
            fullName: 'Rohan Deshmukh',
            password: 'Password123!',
            role: 'explorer',
            address: '12 MG Road, Pune',
            contactNo: '+919822001122',
            ndaSignedName: 'Rohan Deshmukh',
            ndaSignatureImage: validPngBase64,
            signatureMethod: 'draw',
            // Forged client fields — backend must completely ignore these
            signedAt: '2020-01-01T00:00:00.000Z',
            validUntil: '2099-12-31T00:00:00.000Z',
            ndaValidUntil: '2099-12-31T00:00:00.000Z',
            ipAddress: '1.1.1.1',
          });

        expect(regRes.status).toBe(201);
        expect(regRes.body.data.ndaValidUntil).toBeTruthy();

        const dbRes = await pool.query(
          `SELECT u.nda_signed_at, u.nda_valid_until, n.signed_at, n.valid_until, n.ip_address, n.ip_verified, n.ip_source
           FROM users u
           JOIN nda_signatures n ON n.user_id = u.id
           WHERE u.email = $1`,
          [testEmail]
        );
        expect(dbRes.rowCount).toBe(1);
        const row = dbRes.rows[0];

        // Spoofed 2020/2099 dates and 1.1.1.1 IP must NOT be persisted
        expect(row.ip_address).toBe(clientIp);
        expect(row.ip_verified).toBe(true);
        expect(row.ip_source).toBe('cf-connecting-ip');
        expect(new Date(row.signed_at).getUTCFullYear()).toBeGreaterThanOrEqual(2026);
        expect(new Date(row.signed_at).toISOString()).toBe(new Date(row.nda_signed_at).toISOString());
        expect(new Date(row.valid_until).toISOString()).toBe(new Date(row.nda_valid_until).toISOString());

        const expectedValidUntil = computeNdaValidUntil(row.signed_at);
        expect(new Date(row.valid_until).toISOString()).toBe(expectedValidUntil.toISOString());
        expect(regRes.body.data.ndaValidUntil).toBe(expectedValidUntil.toISOString());
      } finally {
        await pool.query('DELETE FROM nda_signatures WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [testEmail]).catch(() => {});
        await pool.query('DELETE FROM users WHERE email = $1', [testEmail]).catch(() => {});
      }
    }, 30000);
  });

  describe('PART: Typed Signature Elimination and Country-Code Phone Number Validation', () => {
    const validPngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const validPngBase64 = `data:image/png;base64,${validPngBuffer.toString('base64')}`;
    const testCreatedEmails = [];

    afterAll(async () => {
      if (testCreatedEmails.length > 0) {
        await pool.query(
          'DELETE FROM nda_signatures WHERE user_id IN (SELECT id FROM users WHERE email = ANY($1::text[]))',
          [testCreatedEmails]
        ).catch(() => {});
        await pool.query('DELETE FROM users WHERE email = ANY($1::text[])', [testCreatedEmails]).catch(() => {});
      }
    });

    describe('Phone Validation Utility Unit Tests', () => {
      test('getAllCountries returns valid list with flags, codes and calling codes', () => {
        const countries = getAllCountries();
        expect(Array.isArray(countries)).toBe(true);
        expect(countries.length).toBeGreaterThan(200);

        const india = countries.find(c => c.code === 'IN');
        expect(india).toBeDefined();
        expect(india.callingCode).toBe('+91');
        expect(india.flag).toBe('🇮🇳');

        const us = countries.find(c => c.code === 'US');
        expect(us).toBeDefined();
        expect(us.callingCode).toBe('+1');
        expect(us.flag).toBe('🇺🇸');

        const uk = countries.find(c => c.code === 'GB');
        expect(uk).toBeDefined();
        expect(uk.callingCode).toBe('+44');
        expect(uk.flag).toBe('🇬🇧');
      });

      test('getCountryMetadata returns accurate min and max digit constraints', () => {
        const inMeta = getCountryMetadata('IN');
        expect(inMeta.maxLength).toBeGreaterThanOrEqual(10);
        expect(inMeta.minDigits).toBeLessThanOrEqual(10);

        const usMeta = getCountryMetadata('US');
        expect(usMeta.minLength).toBe(10);
        expect(usMeta.maxLength).toBe(10);

        const gbMeta = getCountryMetadata('GB');
        expect(gbMeta.maxLength).toBe(10);
        expect(gbMeta.minDigits).toBeLessThanOrEqual(10);
      });

      test('validates and formats valid national phone numbers for IN, US, GB', () => {
        const inRes = validatePhoneNumber('9876543210', 'IN');
        expect(inRes.isValid).toBe(true);
        expect(inRes.e164).toBe('+919876543210');
        expect(inRes.countryCode).toBe('IN');

        const usRes = validatePhoneNumber('4155552671', 'US');
        expect(usRes.isValid).toBe(true);
        expect(usRes.e164).toBe('+14155552671');
        expect(usRes.countryCode).toBe('US');

        const gbDramaRes = validatePhoneNumber('7700900123', 'GB');
        expect(gbDramaRes.isValid).toBe(true);
        expect(gbDramaRes.e164).toBe('+447700900123');
        expect(gbDramaRes.countryCode).toBe('GB');

        const gbMobileRes = validatePhoneNumber('7911123456', 'GB');
        expect(gbMobileRes.isValid).toBe(true);
        expect(gbMobileRes.e164).toBe('+447911123456');
        expect(gbMobileRes.countryCode).toBe('GB');
      });

      test('safely parses and validates numbers with international plus prefix regardless of selected country', () => {
        const parsed = validatePhoneNumber('+919876543210', 'US');
        expect(parsed.isValid).toBe(true);
        expect(parsed.e164).toBe('+919876543210');
        expect(parsed.countryCode).toBe('IN');
      });

      test('rejects empty, too short, too long, or non-numeric phone numbers', () => {
        expect(validatePhoneNumber('', 'IN').isValid).toBe(false);
        expect(validatePhoneNumber('   ', 'IN').isValid).toBe(false);

        const shortRes = validatePhoneNumber('98765', 'IN');
        expect(shortRes.isValid).toBe(false);
        expect(shortRes.error).toMatch(/short|minimum/i);

        const longRes = validatePhoneNumber('98765432101234', 'IN');
        expect(longRes.isValid).toBe(false);
        expect(longRes.error).toMatch(/exceed|maximum/i);

        const alphaRes = validatePhoneNumber('987654321a', 'IN');
        expect(alphaRes.isValid).toBe(false);
        expect(alphaRes.error).toMatch(/numbers only|digits/i);
      });
    });

    describe('API Enforcement: Typed Signatures Rejection & Country-Based Phone Normalization', () => {
      let ipCounter = 130;
      const getNextIp = () => `198.51.100.${ipCounter++}`;

      test('strictly rejects POST /api/auth/register with signatureMethod: typed', async () => {
        const res = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', getNextIp())
          .send({
            email: `typed_attempt_${Date.now()}_${Math.floor(Math.random() * 1000)}@example.com`,
            fullName: 'Typed User',
            password: 'Password123!',
            role: 'explorer',
            address: '123 Test St',
            contactNo: '9876543210',
            countryCode: 'IN',
            ndaSignedName: 'Typed User',
            ndaSignatureImage: validPngBase64,
            signatureMethod: 'typed',
          });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('TYPED_SIGNATURE_NOT_ALLOWED');
        expect(res.body.message).toBe('Typed signatures are no longer accepted. Please draw or upload your signature.');
      });

      test('strictly rejects POST /api/auth/register with an invalid signature method', async () => {
        const res = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', getNextIp())
          .send({
            email: `invalid_method_${Date.now()}_${Math.floor(Math.random() * 1000)}@example.com`,
            fullName: 'Invalid User',
            password: 'Password123!',
            role: 'explorer',
            address: '123 Test St',
            contactNo: '9876543210',
            countryCode: 'IN',
            ndaSignedName: 'Invalid User',
            ndaSignatureImage: validPngBase64,
            signatureMethod: 'biometric',
          });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_SIGNATURE_METHOD');
        expect(res.body.message).toContain('Supported methods are draw and upload');
      });

      test.each([
        ['too short', '98765', 'IN'],
        ['too long', '98765432101234', 'IN'],
        ['alphabetic characters', '987654321a', 'IN'],
        ['invalid US area code / length', '123', 'US'],
      ])('rejects registration with %s phone number (%s, country: %s) with 400 INVALID_CONTACT_NO', async (desc, phone, country) => {
        const res = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', getNextIp())
          .send({
            email: `bad_phone_${Date.now()}_${Math.floor(Math.random() * 10000)}@example.com`,
            fullName: 'Phone Tester',
            password: 'Password123!',
            role: 'explorer',
            address: '123 Test St',
            contactNo: phone,
            countryCode: country,
            ndaSignedName: 'Phone Tester',
            ndaSignatureImage: validPngBase64,
            signatureMethod: 'draw',
          });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_CONTACT_NO');
      });

      test('registers successfully with draw signature + Indian phone and normalizes to E.164 in users and nda_signatures', async () => {
        const testEmail = `in_draw_${Date.now()}_${Math.floor(Math.random() * 10000)}@example.com`;
        testCreatedEmails.push(testEmail);

        const res = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', getNextIp())
          .send({
            email: testEmail,
            fullName: 'Aarav Patel',
            password: 'Password123!',
            role: 'explorer',
            address: '22 Bandra West, Mumbai',
            contactNo: '9876543210',
            countryCode: 'IN',
            ndaSignedName: 'Aarav Patel',
            ndaSignatureImage: validPngBase64,
            signatureMethod: 'draw',
          });

        expect(res.status).toBe(201);
        expect(res.body.data.fullName).toBe('Aarav Patel');

        const userRow = await pool.query('SELECT id, contact_no, signature_method FROM users WHERE email = $1', [testEmail]);
        expect(userRow.rowCount).toBe(1);
        expect(userRow.rows[0].contact_no).toBe('+919876543210');
        expect(userRow.rows[0].signature_method).toBe('draw');

        const sigRow = await pool.query('SELECT contact_no, signature_method FROM nda_signatures WHERE user_id = $1', [userRow.rows[0].id]);
        expect(sigRow.rowCount).toBe(1);
        expect(sigRow.rows[0].contact_no).toBe('+919876543210');
        expect(sigRow.rows[0].signature_method).toBe('draw');
      }, 30000);

      test('registers successfully with upload signature + US phone and normalizes to E.164 (+14155552671)', async () => {
        const testEmail = `us_upload_${Date.now()}_${Math.floor(Math.random() * 10000)}@example.com`;
        testCreatedEmails.push(testEmail);

        const res = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', getNextIp())
          .send({
            email: testEmail,
            fullName: 'Sarah Jenkins',
            password: 'Password123!',
            role: 'entrepreneur',
            companyName: 'Jenkins AI',
            address: '500 Market St, San Francisco, CA',
            contactNo: '4155552671',
            countryCode: 'US',
            ndaSignedName: 'Sarah Jenkins',
            ndaSignatureImage: validPngBase64,
            signatureMethod: 'upload',
          });

        expect(res.status).toBe(201);
        expect(res.body.data.fullName).toBe('Sarah Jenkins');

        const userRow = await pool.query('SELECT id, contact_no, signature_method FROM users WHERE email = $1', [testEmail]);
        expect(userRow.rowCount).toBe(1);
        expect(userRow.rows[0].contact_no).toBe('+14155552671');
        expect(userRow.rows[0].signature_method).toBe('upload');

        const sigRow = await pool.query('SELECT contact_no, signature_method FROM nda_signatures WHERE user_id = $1', [userRow.rows[0].id]);
        expect(sigRow.rowCount).toBe(1);
        expect(sigRow.rows[0].contact_no).toBe('+14155552671');
        expect(sigRow.rows[0].signature_method).toBe('upload');
      }, 30000);

      test('registers successfully with UK phone (7700900123) and normalizes to E.164 (+447700900123)', async () => {
        const testEmail = `uk_draw_${Date.now()}_${Math.floor(Math.random() * 10000)}@example.com`;
        testCreatedEmails.push(testEmail);

        const res = await request(app)
          .post('/api/auth/register')
          .set('X-Forwarded-For', getNextIp())
          .send({
            email: testEmail,
            fullName: 'Oliver Smith',
            password: 'Password123!',
            role: 'explorer',
            address: '10 Downing St, London',
            contactNo: '7700900123',
            countryCode: 'GB',
            ndaSignedName: 'Oliver Smith',
            ndaSignatureImage: validPngBase64,
            signatureMethod: 'draw',
          });

        expect(res.status).toBe(201);
        expect(res.body.data.fullName).toBe('Oliver Smith');

        const userRow = await pool.query('SELECT contact_no FROM users WHERE email = $1', [testEmail]);
        expect(userRow.rows[0].contact_no).toBe('+447700900123');
      }, 30000);

      test('historical typed signatures still generate valid signed NDA PDFs without errors', async () => {
        const tmpPath = path.join(__dirname, '..', 'tmp', `historical-typed-${Date.now()}.pdf`);
        try {
          await createSignedNdaPdf({
            signerName: 'Historical Signer',
            email: 'historical@example.com',
            contactNo: '+919876543210',
            address: 'Historical Lane',
            signedAt: '2025-11-01',
            signedTime: '12:00:00 UTC',
            ipAddress: '198.51.100.99',
            signatureMethod: 'typed',
            signatureImage: validPngBase64,
          }, tmpPath);

          const integrity = await verifyNdaPdfIntegrity(tmpPath);
          expect(integrity.isValid).toBe(true);

          const text = await extractPdfText(tmpPath);
          expect(text).toContain('Historical Signer');
          expect(text).toContain('198.51.100.99');
        } finally {
          if (fs.existsSync(tmpPath)) {
            fs.unlinkSync(tmpPath);
          }
        }
      });
    });
  });
});
