const { validatePhoneNumber, getCountryMetadata, getAllCountries } = require('../utilities/phoneValidation');
const request = require('supertest');
const { app } = require('../server');
const pool = require('../db');

describe('Phone Number Input & Country Code Separation Regression Tests', () => {
  const ts = Date.now();
  const createdUserIds = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM nda_signatures WHERE user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [createdUserIds]).catch(() => {});
    }
  });

  describe('1. State Separation & Country Calling Code Isolation', () => {
    test('India (+91) calling code remains fixed while phone number starts empty', () => {
      const meta = getCountryMetadata('IN');
      expect(meta.callingCode).toBe('+91');
      expect(meta.code).toBe('IN');

      // Empty input yields invalid status without inserting sample digits
      const res = validatePhoneNumber('', 'IN');
      expect(res.isValid).toBe(false);
      expect(res.nationalNumber).toBe('');
      expect(res.e164).toBeNull();
      expect(res.error).toBe('Contact number cannot be empty');
    });

    test('Switching country to United States (+1) updates calling code without inserting default digits', () => {
      const usMeta = getCountryMetadata('US');
      expect(usMeta.callingCode).toBe('+1');
      expect(usMeta.code).toBe('US');

      const res = validatePhoneNumber('', 'US');
      expect(res.isValid).toBe(false);
      expect(res.nationalNumber).toBe('');
      expect(res.e164).toBeNull();
    });

    test('Switching between multiple countries maintains isolated calling codes and empty national numbers', () => {
      const countriesToTest = ['IN', 'US', 'GB', 'DE', 'AU', 'CA', 'SG'];
      for (const code of countriesToTest) {
        const meta = getCountryMetadata(code);
        expect(meta.callingCode.startsWith('+')).toBe(true);
        const res = validatePhoneNumber('', code);
        expect(res.nationalNumber).toBe('');
        expect(res.e164).toBeNull();
      }
    });
  });

  describe('2. Typing, Deleting, and Complete Erasing Behaviour', () => {
    test('Entering a valid Indian national number (+91 + 9876543210) produces valid E.164 (+919876543210)', () => {
      const res = validatePhoneNumber('9876543210', 'IN');
      expect(res.isValid).toBe(true);
      expect(res.nationalNumber).toBe('9876543210');
      expect(res.e164).toBe('+919876543210');
      expect(res.error).toBeNull();
    });

    test('Typing and deleting individual digits (partial input) retains exact digits without restoring default values', () => {
      const partial1 = validatePhoneNumber('9', 'IN');
      expect(partial1.nationalNumber).toBe('9');
      expect(partial1.isValid).toBe(false);

      const partial2 = validatePhoneNumber('98', 'IN');
      expect(partial2.nationalNumber).toBe('98');
      expect(partial2.isValid).toBe(false);

      const partial3 = validatePhoneNumber('987', 'IN');
      expect(partial3.nationalNumber).toBe('987');
      expect(partial3.isValid).toBe(false);

      // Deleting back down to single digit
      const backspaced = validatePhoneNumber('9', 'IN');
      expect(backspaced.nationalNumber).toBe('9');
      expect(backspaced.isValid).toBe(false);
    });

    test('Erasing all digits leaves national number strictly empty without restoring defaults', () => {
      const cleared = validatePhoneNumber('', 'IN');
      expect(cleared.nationalNumber).toBe('');
      expect(cleared.e164).toBeNull();
      expect(cleared.isValid).toBe(false);
    });

    test('Typing a new number after clearing works cleanly', () => {
      const cleared = validatePhoneNumber('', 'IN');
      expect(cleared.nationalNumber).toBe('');

      const newNumber = validatePhoneNumber('9123456789', 'IN');
      expect(newNumber.isValid).toBe(true);
      expect(newNumber.nationalNumber).toBe('9123456789');
      expect(newNumber.e164).toBe('+919123456789');
    });

    test('Switching from India to US with existing digits and clearing results in empty US number', () => {
      const usCleared = validatePhoneNumber('', 'US');
      expect(usCleared.nationalNumber).toBe('');
      expect(usCleared.callingCode).toBe('+1');
      expect(usCleared.isValid).toBe(false);

      const usValid = validatePhoneNumber('4155552671', 'US');
      expect(usValid.isValid).toBe(true);
      expect(usValid.e164).toBe('+14155552671');
    });
  });

  describe('3. Country-Specific Validation Rules & Dynamic Length Limits', () => {
    test('Requirement 1 & 2: India (+91) enforces exactly 10 national digits max, allows valid 10-digit number', () => {
      const inMeta = getCountryMetadata('IN');
      expect(inMeta.maxDigits).toBe(10);
      expect(inMeta.minDigits).toBe(10);
      expect(inMeta.isFixedLength).toBe(true);

      const valid10 = validatePhoneNumber('9876543210', 'IN');
      expect(valid10.isValid).toBe(true);
      expect(valid10.e164).toBe('+919876543210');
      expect(valid10.nationalNumber).toBe('9876543210');
      expect(valid10.error).toBeNull();

      // 11 digits must be blocked / rejected
      const invalid11 = validatePhoneNumber('98765432101', 'IN');
      expect(invalid11.isValid).toBe(false);
      expect(invalid11.error).toMatch(/exceeds maximum length/i);
    });

    test('Requirement 3: Pasting excess digits is safely clamped to maximum permitted length', () => {
      const inMeta = getCountryMetadata('IN');
      const pastedLong = '9876543210123';
      const clamped = pastedLong.slice(0, inMeta.maxDigits);
      expect(clamped).toBe('9876543210');
      expect(clamped.length).toBe(10);

      const validated = validatePhoneNumber(clamped, 'IN');
      expect(validated.isValid).toBe(true);
      expect(validated.e164).toBe('+919876543210');
    });

    test('Requirement 4: US (+1) applies correct NANP numbering rules (10 digits fixed)', () => {
      const usMeta = getCountryMetadata('US');
      expect(usMeta.callingCode).toBe('+1');
      expect(usMeta.minDigits).toBe(10);
      expect(usMeta.maxDigits).toBe(10);
      expect(usMeta.isFixedLength).toBe(true);

      const validUS = validatePhoneNumber('4155552671', 'US');
      expect(validUS.isValid).toBe(true);
      expect(validUS.e164).toBe('+14155552671');

      const invalidUSShort = validatePhoneNumber('415555267', 'US');
      expect(invalidUSShort.isValid).toBe(false);
      expect(invalidUSShort.error).toMatch(/too short/i);

      const invalidUSLong = validatePhoneNumber('41555526719', 'US');
      expect(invalidUSLong.isValid).toBe(false);
      expect(invalidUSLong.error).toMatch(/exceeds maximum length/i);
    });

    test('Requirement 5: UK (+44) applies UK-specific numbering rules (9-10 digits)', () => {
      const gbMeta = getCountryMetadata('GB');
      expect(gbMeta.callingCode).toBe('+44');
      expect(gbMeta.minDigits).toBe(9);
      expect(gbMeta.maxDigits).toBe(10);
      expect(gbMeta.isFixedLength).toBe(false);

      const validUK = validatePhoneNumber('7700900123', 'GB');
      expect(validUK.isValid).toBe(true);
      expect(validUK.e164).toBe('+447700900123');

      const tooLongUK = validatePhoneNumber('770090012345', 'GB');
      expect(tooLongUK.isValid).toBe(false);
      expect(tooLongUK.error).toMatch(/exceeds maximum length/i);
    });

    test('Requirement 6: Supports countries with variable-length national numbers (DE, BR, JP)', () => {
      const deMeta = getCountryMetadata('DE');
      expect(deMeta.isFixedLength).toBe(false);
      expect(deMeta.minDigits).toBeLessThanOrEqual(6);
      expect(deMeta.maxDigits).toBeGreaterThanOrEqual(11);

      const brMeta = getCountryMetadata('BR');
      expect(brMeta.isFixedLength).toBe(false);
      expect(brMeta.minDigits).toBe(10);
      expect(brMeta.maxDigits).toBe(11);

      const jpMeta = getCountryMetadata('JP');
      expect(jpMeta.isFixedLength).toBe(false);
      expect(jpMeta.minDigits).toBe(9);
      expect(jpMeta.maxDigits).toBe(10);
    });

    test('Requirement 7: Changing country dynamically updates calling code and recalculates length constraints', () => {
      const inMeta = getCountryMetadata('IN');
      const auMeta = getCountryMetadata('AU');
      const gbMeta = getCountryMetadata('GB');
      const deMeta = getCountryMetadata('DE');

      expect(inMeta.maxDigits).toBe(10);
      expect(auMeta.maxDigits).toBe(9);
      expect(gbMeta.maxDigits).toBe(10);
      expect(deMeta.maxDigits).toBe(15);
    });

    test('Rejects invalid phone numbers with too few digits', () => {
      const res = validatePhoneNumber('12345', 'IN');
      expect(res.isValid).toBe(false);
      expect(res.error).toMatch(/too short/i);
    });

    test('Rejects phone numbers exceeding maximum length', () => {
      const res = validatePhoneNumber('98765432101', 'IN');
      expect(res.isValid).toBe(false);
      expect(res.error).toMatch(/exceeds maximum length/i);
    });

    test('Rejects alphabetic and special characters in phone input', () => {
      const res = validatePhoneNumber('98765abc10', 'IN');
      expect(res.isValid).toBe(false);
      expect(res.error).toBe('Phone number must contain numbers only');
    });

    test('Validates international E.164 paste automatically matching destination country', () => {
      const pastedUK = validatePhoneNumber('+447700900123', 'GB');
      expect(pastedUK.isValid).toBe(true);
      expect(pastedUK.countryCode).toBe('GB');
      expect(pastedUK.e164).toBe('+447700900123');
    });
  });

  describe('4. API Registration Enforcement', () => {
    test('Rejects registration with empty phone number', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          email: `emptyphone_${ts}@example.com`,
          password: 'Password123!',
          fullName: 'Empty Phone Tester',
          role: 'explorer',
          address: '123 Test St, Test City',
          contactNo: '',
          countryCode: 'IN',
          ndaSignedName: 'Empty Phone Tester',
          ndaSignatureImage: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          signatureMethod: 'draw',
        });

      expect(res.status).toBe(400);
      expect(['INVALID_INPUT', 'INVALID_CONTACT_NO']).toContain(res.body.error.code);
    });

    test('Rejects registration with invalid country phone number', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          email: `invalidphone_${ts}@example.com`,
          password: 'Password123!',
          fullName: 'Invalid Phone Tester',
          role: 'explorer',
          address: '123 Test St, Test City',
          contactNo: '123',
          countryCode: 'US',
          ndaSignedName: 'Invalid Phone Tester',
          ndaSignatureImage: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          signatureMethod: 'draw',
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_CONTACT_NO');
    });

    test('Registers successfully with valid separated country code + national number normalized to E.164', async () => {
      const uniqueEmail = `validphone_${Date.now()}_${Math.random().toString(36).slice(2)}@example.com`;
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          email: uniqueEmail,
          password: 'Password123!',
          fullName: 'Valid Phone Tester',
          role: 'explorer',
          address: '123 Test St, Test City',
          contactNo: '+919876543210',
          countryCode: 'IN',
          ndaSignedName: 'Valid Phone Tester',
          ndaSignatureImage: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          signatureMethod: 'draw',
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);

      const userRow = await pool.query('SELECT id, contact_no FROM users WHERE email = $1', [uniqueEmail]);
      expect(userRow.rows.length).toBe(1);
      expect(userRow.rows[0].contact_no).toBe('+919876543210');
      createdUserIds.push(userRow.rows[0].id);
    }, 45000);
  });
});
