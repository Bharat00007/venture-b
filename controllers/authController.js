const { validatePassword } = require('../utilities/passwordPolicy');
const { validationResult } = require('express-validator');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const pool = require('../db'); // Assuming you have a db.js file for database connection
const uploadFilesToR2 = require('../utilities/uploadFilesToR2');
const {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  generateEmailToken,
  generatePasswordResetToken,
  getRefreshTokenMaxAgeMs,
} = require('../utilities/tokenUtils');

function getRefreshCookieOptions(maxAgeMs) {
  const isProd = process.env.NODE_ENV === 'production';
  const base = {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/',
  };
  if (typeof maxAgeMs === 'number') {
    base.maxAge = maxAgeMs;
  }
  return base;
}
const { sendVerificationEmail, sendWelcomeEmail, sendPasswordResetEmail } = require('../utilities/emailUtils');
const { createSignedNdaPdf, verifyNdaPdfIntegrity } = require('../utilities/ndaGenerator');
const { extractClientIp } = require('../utilities/ipUtils');
const { buildNdaValidityMetadata } = require('../utilities/ndaValidityUtils');
const { validateFullName } = require('../utilities/fullNameUtils');
const { validatePhoneNumber } = require('../utilities/phoneValidation');
const { CURRENT_NDA_VERSION, getCanonicalNdaDocument } = require('../utilities/ndaContent');
const { SELF_SELECTABLE_ROLES, isSelfSelectableRole } = require('../utilities/userRoles');

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Refresh tokens are revoked on logout; access token validity is limited by expiry.
// Immediate invalidation of a currently held access token requires a blacklist or token-version strategy.

// const REFRESH_TOKEN_EXPIRY = 7 * 24 * 60 * 60 * 1000; // 7 days

exports.getCurrentNda = async (req, res) => {
  const requestedVersion = typeof req.query.version === 'string' && req.query.version.trim()
    ? req.query.version.trim()
    : CURRENT_NDA_VERSION;

  const doc = getCanonicalNdaDocument(requestedVersion);
  if (!doc) {
    return res.status(404).json({
      success: false,
      message: `NDA version "${requestedVersion}" not found.`,
      error: { code: 'NDA_VERSION_NOT_FOUND' },
      data: {},
    });
  }

  return res.status(200).json({
    success: true,
    data: {
      version: doc.version,
      document: doc,
    },
  });
};

exports.register = async (req, res) => {
  const {
    email,
    fullName,
    full_name,
    password,
    role,
    companyName,
    industry,
    yearsExperience,
    address,
    contactNo,
    countryCode,
    ndaSignedName,
    ndaSignatureImage,
    signatureMethod = 'draw',
    ndaVersion,
  } = req.body;

  const submittedFullName = fullName !== undefined ? fullName : full_name;

  const missingFields = [];
  if (!email) missingFields.push('email');
  if (typeof submittedFullName !== 'string' || !submittedFullName.trim()) missingFields.push('fullName');
  if (!password) missingFields.push('password');
  if (!role) missingFields.push('role');
  if (!address) missingFields.push('address');
  if (!contactNo) missingFields.push('contactNo');
  if (!ndaSignatureImage) missingFields.push('ndaSignatureImage');

  if (missingFields.length > 0) {
    return res.status(400).json({
      success: false,
      message: `Missing required registration data: ${missingFields.join(', ')}`,
      error: { code: 'INVALID_INPUT' },
      data: {},
    });
  }

  if (!isSelfSelectableRole(role)) {
    return res.status(400).json({
      success: false,
      message: `Role must be one of: ${SELF_SELECTABLE_ROLES.join(', ')}.`,
      error: { code: 'INVALID_ROLE' },
      data: {},
    });
  }

  // Trim leading/trailing whitespace and validate full name (no uniqueness constraints)
  const fullNameValidation = validateFullName(submittedFullName);
  if (!fullNameValidation.isValid) {
    return res.status(400).json({
      success: false,
      message: fullNameValidation.message,
      error: { code: fullNameValidation.code },
      data: {},
    });
  }
  const normalizedFullName = fullNameValidation.normalizedFullName;

  // Validate NDA version (default to latest canonical version when omitted)
  const requestedNdaVersion = typeof ndaVersion === 'string' && ndaVersion.trim()
    ? ndaVersion.trim()
    : CURRENT_NDA_VERSION;
  if (requestedNdaVersion !== CURRENT_NDA_VERSION) {
    return res.status(400).json({
      success: false,
      message: 'NDA version is outdated or unsupported. Please review and accept the current NDA.',
      error: { code: 'INVALID_NDA_VERSION', expectedVersion: CURRENT_NDA_VERSION },
      data: {},
    });
  }

  // Reject new typed signatures and accept only 'draw' and 'upload'
  if (signatureMethod === 'typed') {
    return res.status(400).json({
      success: false,
      message: 'Typed signatures are no longer accepted. Please draw or upload your signature.',
      error: { code: 'TYPED_SIGNATURE_NOT_ALLOWED' },
      data: {},
    });
  }

  const validMethods = ['draw', 'upload'];
  if (!validMethods.includes(signatureMethod)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid signature method. Supported methods are draw and upload.',
      error: { code: 'INVALID_SIGNATURE_METHOD' },
      data: {},
    });
  }
  const normalizedSignatureMethod = signatureMethod;
  const trimmedNdaSignedName = typeof ndaSignedName === 'string' ? ndaSignedName.trim() : '';

  if (!trimmedNdaSignedName) {
    return res.status(400).json({
      success: false,
      message: 'NDA signer name is required.',
      error: { code: 'INVALID_NDA_SIGNED_NAME' },
      data: {},
    });
  }

  // Decode signature image early for validation and storage
  const isBase64DataUrl = typeof ndaSignatureImage === 'string' && ndaSignatureImage.startsWith('data:');
  const rawBase64 = isBase64DataUrl
    ? (ndaSignatureImage.includes(',') ? ndaSignatureImage.split(',')[1] : ndaSignatureImage)
    : (typeof ndaSignatureImage === 'string' ? ndaSignatureImage : '');
  const signatureBuffer = rawBase64 ? Buffer.from(rawBase64, 'base64') : null;

  if (normalizedSignatureMethod === 'upload') {
    if (!signatureBuffer || signatureBuffer.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or empty signature image file',
        error: { code: 'INVALID_SIGNATURE_IMAGE' },
        data: {},
      });
    }

    // 5MB limit
    if (signatureBuffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({
        success: false,
        message: 'Uploaded signature image exceeds the 5MB size limit',
        error: { code: 'SIGNATURE_IMAGE_TOO_LARGE' },
        data: {},
      });
    }

    // Validate magic bytes for PNG or JPEG only (reject executables, HTML, SVG, etc.)
    const isPng = signatureBuffer.length >= 8 &&
      signatureBuffer[0] === 0x89 && signatureBuffer[1] === 0x50 &&
      signatureBuffer[2] === 0x4e && signatureBuffer[3] === 0x47;
    const isJpg = signatureBuffer.length >= 3 &&
      signatureBuffer[0] === 0xff && signatureBuffer[1] === 0xd8 && signatureBuffer[2] === 0xff;

    if (!isPng && !isJpg) {
      return res.status(400).json({
        success: false,
        message: 'Unsupported signature image format. Only PNG and JPEG formats are supported.',
        error: { code: 'UNSUPPORTED_SIGNATURE_FORMAT' },
        data: {},
      });
    }
  }

  // 1. Enforce Password Policy
  const passwordValidation = validatePassword(password);
  if (!passwordValidation.isValid) {
    return res.status(400).json({
      success: false,
      message: passwordValidation.message,
      error: { code: 'WEAK_PASSWORD', details: passwordValidation.errors },
      data: {},
    });
  }

  const phoneValidation = validatePhoneNumber(contactNo, countryCode || 'IN');
  if (!phoneValidation.isValid) {
    return res.status(400).json({
      success: false,
      message: phoneValidation.error || 'Invalid contact number',
      error: {
        code: 'INVALID_CONTACT_NO',
        details: phoneValidation.error,
        countryCode: phoneValidation.countryCode,
      },
      data: {},
    });
  }

  const normalizedContactNo = phoneValidation.e164;

  const clientIpResult = extractClientIp(req);
  if (!clientIpResult.ip) {
    const forwardedHeadersPresent = [
      'cf-connecting-ip',
      'true-client-ip',
      'x-vercel-forwarded-for',
      'x-forwarded-for',
      'x-real-ip',
      'forwarded',
    ].filter((headerName) => req.headers?.[headerName] !== undefined);
    console.warn('⚠️ Client IP detection failed during registration:', {
      error: clientIpResult.error,
      source: clientIpResult.source,
      isRender: process.env.RENDER === 'true' || Boolean(process.env.RENDER_SERVICE_ID),
      trustProxyEnabled: Boolean(req.app?.get('trust proxy')),
      hasSocketIp: Boolean(req.socket?.remoteAddress || req.connection?.remoteAddress),
      forwardedHeadersPresent,
    });
    return res.status(400).json({
      success: false,
      message: 'Unable to determine a valid client IP address for NDA execution.',
      error: { code: 'CLIENT_IP_DETECTION_FAILED', details: clientIpResult.error },
      data: {},
    });
  }

  const detectedIp = clientIpResult.ip;
  const isIpVerified = Boolean(clientIpResult.isVerified);
  const ipSource = clientIpResult.source || 'unknown';
  const serverSignedAt = new Date();
  const initialValidity = buildNdaValidityMetadata(serverSignedAt);

  try {
    const existingUser = await pool.query(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [email]
    );

    if (existingUser.rows.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists',
        error: { code: 'EMAIL_EXISTS' },
        data: {},
      });
    }

    const hashed = await bcrypt.hash(password, 10);
    const emailToken = generateEmailToken();

    let ndaDocumentUrl = null;
    let ndaBuffer = null;

    const dbClient = await pool.connect();
    let transactionCommitted = false;

    try {
      await dbClient.query('BEGIN');

      const insertUser = await dbClient.query(
        `INSERT INTO users (email, username, full_name, password, role, company_name, industry, years_experience, is_verified, email_verification_token, nda_signed_name, nda_signature_image, nda_signed_at, nda_valid_until, address, contact_no, signature_method, nda_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::timestamptz, $15, $16, $17, $18) RETURNING *`,
        [
          email,
          normalizedFullName,
          normalizedFullName,
          hashed,
          role,
          companyName || null,
          industry || null,
          yearsExperience === '' ? null : yearsExperience,
          false,
          emailToken,
          trimmedNdaSignedName,
          signatureBuffer,
          initialValidity.signedAtIso,
          initialValidity.validUntilIso,
          address || null,
          normalizedContactNo || null,
          normalizedSignatureMethod,
          requestedNdaVersion,
        ]
      );

      const user = insertUser.rows[0];
      if (!user) {
        await dbClient.query('ROLLBACK');
        return res.status(500).json({
          success: false,
          message: 'User registration failed',
          error: { code: 'SERVER_ERROR' },
          data: {},
        });
      }

      const persistedValidity = buildNdaValidityMetadata(
        user.nda_signed_at || initialValidity.signedAtDate,
        user.nda_valid_until || initialValidity.validUntilDate
      );

      const userAgent = req.get('User-Agent') || 'Unknown';
      const safeSignatureSrc = typeof ndaSignatureImage === 'string' && ndaSignatureImage.startsWith('data:image/')
        ? ndaSignatureImage
        : (ndaSignatureImage ? `data:image/png;base64,${ndaSignatureImage.replace(/[^A-Za-z0-9+/=]/g, '')}` : '');

      const tmpDir = path.join(__dirname, '..', 'tmp');
      if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
      const fileName = `nda-${user.id}-${Date.now()}.pdf`;
      const localFile = path.join(tmpDir, fileName);
      const r2ObjectKey = `nda/${fileName}`;
      let uploadedR2Key = null;

      const cleanupLocalFile = () => {
        if (fs.existsSync(localFile)) {
          try {
            fs.unlinkSync(localFile);
          } catch (cleanupErr) {
            // Ignore temp cleanup errors
          }
        }
      };

      const rollbackRegistration = async () => {
        try {
          await dbClient.query('ROLLBACK');
        } catch (rbErr) {
          console.error('Failed to rollback registration transaction:', rbErr.message);
        }
        cleanupLocalFile();
        if (uploadedR2Key && typeof uploadFilesToR2.deleteFromR2 === 'function') {
          try {
            await uploadFilesToR2.deleteFromR2(uploadedR2Key);
          } catch (r2CleanupErr) {
            console.error('Failed to clean up orphaned NDA object from R2:', r2CleanupErr.message);
          }
        }
      };

      // 1. Generate full signed NDA PDF with authoritative DB-persisted timestamps, 2-year validity, and IP
      try {
        await createSignedNdaPdf({
          signerName: trimmedNdaSignedName,
          email,
          contactNo: normalizedContactNo || contactNo,
          address,
          signedAt: persistedValidity.signedDateIso,
          signedTime: persistedValidity.signedTimeUtc,
          signedAtTimestamp: persistedValidity.signedAtDate,
          validUntilTimestamp: persistedValidity.validUntilDate,
          ipAddress: detectedIp,
          ipVerified: isIpVerified,
          signatureMethod: normalizedSignatureMethod,
          signatureImage: safeSignatureSrc,
          documentVersion: requestedNdaVersion,
        }, localFile);
      } catch (genError) {
        console.error('❌ NDA PDF Generation Failed:', genError);
        await rollbackRegistration();
        return res.status(500).json({
          success: false,
          message: 'Failed to generate signed NDA document. Please try again.',
          error: { code: 'NDA_GENERATION_FAILED' },
          data: {},
        });
      }

      // 2. Perform Content Integrity Verification against the canonical NDA version & certificate metadata
      try {
        const verification = await verifyNdaPdfIntegrity(localFile, {
          documentVersion: requestedNdaVersion,
          signerName: trimmedNdaSignedName,
          address,
          expectedSignedDisplayDate: persistedValidity.signedDisplayDate,
          expectedValidUntilDisplayDate: persistedValidity.validUntilDisplayDate,
          expectedIpAddress: detectedIp,
        });
        console.log('✓ NDA Content Integrity Verified:', verification.message);
      } catch (integrityError) {
        console.error('❌ NDA Content Integrity Check Failed:', integrityError);
        await rollbackRegistration();
        return res.status(500).json({
          success: false,
          message: 'Failed to verify signed NDA document content integrity. Please try again.',
          error: { code: 'NDA_INTEGRITY_FAILED' },
          data: {},
        });
      }

      // 3. Read into memory for email attachment and upload to Cloudflare R2
      try {
        if (fs.existsSync(localFile)) {
          ndaBuffer = fs.readFileSync(localFile);
        }
        ndaDocumentUrl = await uploadFilesToR2(localFile, r2ObjectKey, 'application/pdf');
        uploadedR2Key = r2ObjectKey;
      } catch (storageError) {
        console.error('❌ NDA Document Storage Failed:', storageError);
        await rollbackRegistration();
        return res.status(500).json({
          success: false,
          message: 'Failed to store signed NDA document. Please try again.',
          error: { code: 'NDA_STORAGE_FAILED' },
          data: {},
        });
      }

      // 4. Persist NDA URL and audit trail atomically inside the DB transaction
      try {
        await dbClient.query(
          `UPDATE users SET nda_document_url = $1 WHERE id = $2`,
          [ndaDocumentUrl, user.id]
        );

        await dbClient.query(
          `INSERT INTO nda_signatures (user_id, signed_name, signature_image, signature_method, signed_at, valid_until, ip_address, ip_verified, ip_source, user_agent, nda_document_url, address, contact_no, document_version)
           VALUES ($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            user.id,
            trimmedNdaSignedName,
            signatureBuffer,
            normalizedSignatureMethod,
            persistedValidity.signedAtIso,
            persistedValidity.validUntilIso,
            detectedIp,
            isIpVerified,
            ipSource,
            userAgent,
            ndaDocumentUrl,
            address,
            normalizedContactNo,
            requestedNdaVersion,
          ]
        );

        await dbClient.query('COMMIT');
        transactionCommitted = true;
      } catch (dbCommitError) {
        await rollbackRegistration();
        throw dbCommitError;
      }

      cleanupLocalFile();

      try {
        await sendVerificationEmail(email, normalizedFullName, emailToken);
        await sendWelcomeEmail(email, normalizedFullName, ndaBuffer);
      } catch (emailErr) {
        console.error('Failed to send verification email:', emailErr);
        if (process.env.NODE_ENV === 'test') {
          console.warn('Test mode: ignoring email send failure to external SMTP server');
        } else {
          return res.status(500).json({
            success: false,
            message: 'Failed to send verification email',
            error: { code: 'EMAIL_SEND_ERROR' },
            data: {},
          });
        }
      }

      return res.status(201).json({
        success: true,
        message: 'Registration successful. Please verify your email.',
        data: {
          fullName: normalizedFullName,
          ndaDocumentUrl,
          ndaVersion: requestedNdaVersion,
          ndaValidUntil: persistedValidity.validUntilIso,
        },
      });
    } catch (txError) {
      if (!transactionCommitted) {
        try { await dbClient.query('ROLLBACK'); } catch (rbErr) {}
      }
      throw txError;
    } finally {
      dbClient.release();
    }
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists',
        error: { code: 'EMAIL_EXISTS' },
        data: {},
      });
    }
    console.error('Registration error:', err);
    return res.status(500).json({
      success: false,
      message: 'Server error during registration',
      error: { code: 'SERVER_ERROR' },
      data: {},
    });
  }
};

exports.verifyEmail = async (req, res) => {
  const { token } = req.query;

  if (!token) {
    return res.status(400).json({
      success: false,
      message: 'Verification token is required',
      error: { code: 'MISSING_TOKEN' },
      data: {},
    });
  }

  try {
    const result = await pool.query(
      `UPDATE users
       SET is_verified = TRUE, email_verification_token = NULL
       WHERE email_verification_token = $1
       RETURNING *`,
      [token]
    );

    if (result.rowCount === 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or expired verification token',
        error: { code: 'INVALID_TOKEN' },
        data: {},
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Email verified successfully',
      data: {},
    });
  } catch (err) {
    console.error('Email verification error:', err);
    return res.status(500).json({
      success: false,
      message: 'Server error during email verification',
      error: { code: 'SERVER_ERROR' },
      data: {},
    });
  }
};

exports.login = async (req, res) => {
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid login payload',
        error: { code: 'INVALID_INPUT' },
        data: {},
      });
    }

    const validationErrors = validationResult(req);
    if (!validationErrors.isEmpty()) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid email address and password',
        error: { code: 'INVALID_INPUT' },
        data: {},
      });
    }

    const { email, password } = req.body;

    if (
      typeof email !== 'string' ||
      typeof password !== 'string' ||
      !email.trim() ||
      !password.trim()
    ) {
      return res.status(400).json({
        success: false,
        message: 'Email and password are required',
        error: { code: 'MISSING_CREDENTIALS' },
        data: {},
      });
    }

    const normalizedEmail = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid email address',
        error: { code: 'INVALID_EMAIL' },
        data: {},
      });
    }

    const result = await pool.query(
      `SELECT * FROM users WHERE LOWER(email) = LOWER($1)`,
      [normalizedEmail]
    );

    const user = result.rows[0];
    if (!user) {
      console.warn(`[Auth] Failed sign-in attempt: account not found for email=${String(email).trim().toLowerCase()}`);
      return res.status(404).json({
        success: false,
        message: 'No account exists with this email address. Please check your email or create an account.',
        error: { code: 'ACCOUNT_NOT_FOUND', field: 'email' },
        data: {},
      });
    }

    let storedHash = user.password;
    if (Buffer.isBuffer(storedHash)) {
      storedHash = storedHash.toString('utf8');
    }
    if (typeof storedHash === 'string') {
      storedHash = storedHash.trim();
    }

    const isValid = await bcrypt.compare(password, storedHash);
    if (!isValid) {
      return res.status(401).json({
        success: false,
        message: 'Incorrect password. Please try again.',
        error: { code: 'INVALID_PASSWORD', field: 'password' },
        data: {},
      });
    }

    if (!user.is_verified) {
      return res.status(403).json({
        success: false,
        message: 'Please verify your email before logging in.',
        error: { code: 'EMAIL_NOT_VERIFIED' },
        data: {},
      });
    }

    const accessToken = generateAccessToken({ userId: user.id, role: user.role });
    const refreshToken = generateRefreshToken({ userId: user.id, role: user.role });
    const refreshTtlMs = getRefreshTokenMaxAgeMs();
    const refreshExpiresAt = new Date(Date.now() + refreshTtlMs);

    await pool.query(
      `INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)`,
      [user.id, refreshToken, refreshExpiresAt]
    );

    return res
      .cookie('refreshToken', refreshToken, getRefreshCookieOptions(refreshTtlMs))
      .status(200)
      .json({
        success: true,
        message: 'Login successful',
        data: { accessToken },
      });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({
      success: false,
      message: 'Server error',
      error: { code: 'SERVER_ERROR' },
      data: {},
    });
  }
};

exports.refresh = async (req, res) => {
  const { refreshToken } = req.cookies || {};
  if (!refreshToken) {
    return res.status(401).json({
      success: false,
      message: 'No refresh token provided',
      error: { code: 'NO_REFRESH_TOKEN' },
      data: {},
    });
  }

  let payload;
  try {
    payload = verifyRefreshToken(refreshToken);
  } catch (err) {
    res.clearCookie('refreshToken', getRefreshCookieOptions());
    return res.status(401).json({
      success: false,
      message: 'Invalid refresh token',
      error: { code: 'INVALID_REFRESH_TOKEN' },
      data: {},
    });
  }

  const dbClient = await pool.connect();
  try {
    await dbClient.query('BEGIN');

    const tokenRes = await dbClient.query(
      `SELECT id, user_id, revoked, expires_at FROM refresh_tokens WHERE token = $1 FOR UPDATE`,
      [refreshToken]
    );

    const tokenRow = tokenRes.rows[0];
    if (!tokenRow || tokenRow.revoked || new Date(tokenRow.expires_at) <= new Date()) {
      await dbClient.query('ROLLBACK');
      res.clearCookie('refreshToken', getRefreshCookieOptions());
      return res.status(401).json({
        success: false,
        message: 'Invalid refresh token',
        error: { code: 'INVALID_REFRESH_TOKEN' },
        data: {},
      });
    }

    const userCheck = await dbClient.query(`SELECT id, role FROM users WHERE id = $1`, [payload.userId]);
    if (userCheck.rowCount === 0) {
      await dbClient.query('ROLLBACK');
      res.clearCookie('refreshToken', getRefreshCookieOptions());
      return res.status(401).json({
        success: false,
        message: 'Account no longer exists',
        error: { code: 'ACCOUNT_DELETED' },
        data: {},
      });
    }

    // Rotate refresh token: revoke the used token and issue a fresh persistent session token
    const revokeRes = await dbClient.query(
      `UPDATE refresh_tokens SET revoked = TRUE WHERE id = $1 AND revoked = FALSE RETURNING id`,
      [tokenRow.id]
    );
    if (revokeRes.rowCount === 0) {
      await dbClient.query('ROLLBACK');
      res.clearCookie('refreshToken', getRefreshCookieOptions());
      return res.status(401).json({
        success: false,
        message: 'Invalid refresh token',
        error: { code: 'INVALID_REFRESH_TOKEN' },
        data: {},
      });
    }

    const userRow = userCheck.rows[0];
    const accessToken = generateAccessToken({ userId: userRow.id, role: userRow.role });
    const newRefreshToken = generateRefreshToken({ userId: userRow.id, role: userRow.role });
    const refreshTtlMs = getRefreshTokenMaxAgeMs();
    const refreshExpiresAt = new Date(Date.now() + refreshTtlMs);

    await dbClient.query(
      `INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)`,
      [userRow.id, newRefreshToken, refreshExpiresAt]
    );

    await dbClient.query('COMMIT');

    return res
      .cookie('refreshToken', newRefreshToken, getRefreshCookieOptions(refreshTtlMs))
      .status(200)
      .json({
        success: true,
        message: 'Token refreshed',
        data: { accessToken },
      });
  } catch (err) {
    try {
      await dbClient.query('ROLLBACK');
    } catch (rbErr) {
      // Ignore rollback errors
    }
    console.error('Token refresh error:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to refresh session',
      error: { code: 'SERVER_ERROR' },
      data: {},
    });
  } finally {
    dbClient.release();
  }
};

exports.logout = async (req, res) => {
  const { refreshToken } = req.cookies || {};

  if (refreshToken) {
    try {
      await pool.query(
        `UPDATE refresh_tokens SET revoked = TRUE WHERE token = $1`,
        [refreshToken]
      );
    } catch (err) {
      console.error('Logout error:', err);
      return res.status(500).json({
        success: false,
        message: 'Failed to revoke refresh token',
        error: { code: 'SERVER_ERROR' },
        data: {},
      });
    }
  }

  res.clearCookie('refreshToken', getRefreshCookieOptions());
  return res.status(200).json({
    success: true,
    message: 'Logged out successfully',
    data: {},
  });
};

exports.sendPasswordReset = async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({
    success: false,
    message: 'Email is required',
    error: { code: 'INVALID_INPUT' },
    data: {},
  });

  const result = await pool.query(`SELECT * FROM users WHERE email = $1`, [email]);
  const user = result.rows[0];
  if (!user) return res.status(200).json({
    success: true,
    message: 'If an account with that email exists, a password reset link has been sent.',
    data: {},
  });

  const resetToken = generatePasswordResetToken();
  await pool.query(
    `UPDATE users SET password_reset_token = $1, password_reset_expires = NOW() + INTERVAL '1 hour' WHERE id = $2`,
    [resetToken, user.id]
  );
  await sendPasswordResetEmail(email, resetToken);
  return res.status(200).json({
    success: true,
    message: 'Password reset email sent',
    data: {},
  });
};

exports.resetPassword = async (req, res) => {
  const { token, newPassword } = req.body;
  const result = await pool.query(
    `SELECT * FROM users WHERE password_reset_token = $1 AND password_reset_expires > NOW()`,
    [token]
  );
  
  const user = result.rows[0];
  if (!user) return res.status(401).json({
    success: false,
    message: 'Invalid or expired token',
    error: { code: 'INVALID_TOKEN' },
    data: {},
  });

  const passwordValidation = validatePassword(newPassword);
  if (!passwordValidation.isValid) {
    return res.status(400).json({
      success: false,
      message: passwordValidation.message,
      error: { code: 'WEAK_PASSWORD', details: passwordValidation.errors },
      data: {},
    });
  }

  const hashed = await bcrypt.hash(newPassword, 10);
  await pool.query(
    `UPDATE users SET password = $1, password_reset_token = NULL, password_reset_expires = NULL WHERE id = $2`,
    [hashed, user.id]
  );
  // Whoever knew the old password must not stay signed in
  await pool.query('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = $1 AND revoked = FALSE', [user.id]);
  return res.status(200).json({
    success: true,
    message: 'Password reset successful',
    data: {},
  });
};
