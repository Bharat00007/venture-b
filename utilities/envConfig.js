/**
 * VentureFlock - Centralized Runtime Environment Configuration & Startup Validator
 * 
 * Validates essential environment variables during startup, enforces production requirements,
 * and outputs sanitized diagnostic logs without exposing secret values.
 */

require('dotenv').config();

const REQUIRED_CORE_VARS = [
  'DATABASE_URL',
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
];

const REQUIRED_PROD_VARS = [
  'DATABASE_URL',
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'FRONTEND_URL',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
  'R2_ACCOUNT_ID',
];

const OPTIONAL_VARS = [
  'PORT',
  'NODE_ENV',
  'TRUST_PROXY',
  'FRONTEND_APP_URL',
  'APP_URL',
  'REDIS_URL',
  'DB_POOL_MAX',
  'DB_POOL_IDLE_TIMEOUT_MS',
  'DB_POOL_ACQUIRE_TIMEOUT_MS',
  'DB_QUERY_TIMEOUT_MS',
  'R2_PUBLIC_URL',
  'R2_REGION',
  'R2_ARCHIVE_BUCKET_NAME',
  'CHATROOM_RETENTION_DAYS',
  'CHATROOM_CLEANUP_ENABLED',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
];

function isLocalHostname(hostname) {
  const normalized = String(hostname || '').toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized === '0.0.0.0'
  );
}

function parseConfiguredFrontendOrigins(rawValue) {
  return String(rawValue || '')
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

/**
 * Resolves the single primary frontend origin used in user-facing email links.
 * Supports comma-separated FRONTEND_URL CORS lists without ever concatenating multiple URLs.
 */
function getPrimaryFrontendUrl(options = {}) {
  const isProd = options.isProduction ?? (process.env.NODE_ENV === 'production');
  const explicitAppUrl = (
    options.frontendAppUrl ??
    process.env.FRONTEND_APP_URL ??
    process.env.APP_URL ??
    ''
  ).trim();
  const rawFrontendUrl = options.frontendUrl ?? process.env.FRONTEND_URL ?? '';

  const candidates = [
    ...parseConfiguredFrontendOrigins(explicitAppUrl),
    ...parseConfiguredFrontendOrigins(rawFrontendUrl),
  ];

  const validOrigins = [];
  for (const candidate of candidates) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        validOrigins.push({
          origin: parsed.origin.replace(/\/+$/, ''),
          protocol: parsed.protocol,
          isLocal: isLocalHostname(parsed.hostname),
        });
      }
    } catch {
      // Ignore malformed origin entries
    }
  }

  if (isProd) {
    const prodHttps = validOrigins.find((item) => !item.isLocal && item.protocol === 'https:');
    if (prodHttps) return prodHttps.origin;
    const prodAny = validOrigins.find((item) => !item.isLocal);
    if (prodAny) return prodAny.origin;
    throw new Error('FRONTEND_URL must include a valid non-localhost production URL.');
  }

  if (validOrigins.length > 0) {
    return validOrigins[0].origin;
  }

  return 'http://localhost:8080';
}

/**
 * Builds an absolute frontend URL safely from a path and optional query parameters.
 */
function buildFrontendUrl(pathname = '/', queryParams = {}, options = {}) {
  const base = getPrimaryFrontendUrl(options);
  const normalizedPath = String(pathname || '/').startsWith('/')
    ? String(pathname || '/')
    : `/${pathname}`;
  const url = new URL(normalizedPath, `${base}/`);
  if (queryParams && typeof queryParams === 'object') {
    for (const [key, value] of Object.entries(queryParams)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

/**
 * Validates environment configuration.
 * In production, missing critical variables will throw an error and halt startup.
 * In development and test environments, missing variables will emit warnings.
 */
function validateEnv(options = {}) {
  const isProd = options.isProduction ?? (process.env.NODE_ENV === 'production');
  const isTest = options.isTest ?? (process.env.NODE_ENV === 'test');

  if (isTest) {
    // Tests may supply lightweight test configs; skip strict production halting
    return { valid: true, missing: [], warnings: [] };
  }

  const checkList = isProd ? REQUIRED_PROD_VARS : REQUIRED_CORE_VARS;
  const missing = [];
  const warnings = [];

  for (const varName of checkList) {
    const val = process.env[varName];
    if (!val || String(val).trim() === '') {
      missing.push(varName);
    }
  }

  // Warn on insecure secrets in production
  if (isProd) {
    const secret = process.env.JWT_SECRET || '';
    if (secret.length < 32 || secret === 'your_jwt_secret_key' || secret === 'testsecret') {
      warnings.push('JWT_SECRET is short or uses an insecure placeholder value.');
    }
    const refreshSecret = process.env.JWT_REFRESH_SECRET || '';
    if (refreshSecret.length < 32 || refreshSecret === 'your_jwt_refresh_secret_key') {
      warnings.push('JWT_REFRESH_SECRET is short or uses an insecure placeholder value.');
    }
    if (!process.env.REDIS_URL) {
      warnings.push('REDIS_URL is not configured; in-memory fallback will not scale across multiple instances.');
    }
    if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
      warnings.push('SMTP configuration is incomplete; transactional emails (NDA, verification) may fail.');
    }
    // Validate that FRONTEND_URL resolves to a valid non-localhost production origin
    getPrimaryFrontendUrl({ isProduction: true });
  }

  if (warnings.length > 0) {
    console.warn('\n⚠️  Environment Configuration Warnings:');
    for (const w of warnings) {
      console.warn(`   - ${w}`);
    }
    console.warn('');
  }

  if (missing.length > 0) {
    const errorMessage = `❌ Missing required environment variables:\n   - ${missing.join('\n   - ')}\n`;
    if (isProd) {
      console.error(errorMessage);
      throw new Error(`Production startup aborted due to missing configuration: ${missing.join(', ')}`);
    } else {
      console.warn(`⚠️  Development warning: The following variables are missing:\n   - ${missing.join('\n   - ')}\n`);
    }
    return { valid: false, missing, warnings };
  }

  console.log(`✓ Environment configuration validated (${isProd ? 'production' : 'development'} mode).`);
  return { valid: true, missing: [], warnings };
}

/**
 * Returns safe environment summary for diagnostics (no secrets revealed)
 */
function getSanitizedEnvSummary() {
  return {
    nodeEnv: process.env.NODE_ENV || 'development',
    port: process.env.PORT || 5000,
    databaseConfigured: Boolean(process.env.DATABASE_URL),
    redisConfigured: Boolean(process.env.REDIS_URL),
    r2Configured: Boolean(
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      process.env.R2_BUCKET_NAME &&
      process.env.R2_ACCOUNT_ID
    ),
    smtpConfigured: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER),
    frontendUrl: (() => {
      try {
        return getPrimaryFrontendUrl();
      } catch {
        return 'invalid';
      }
    })(),
    trustProxy: process.env.TRUST_PROXY || 'default',
  };
}

module.exports = {
  validateEnv,
  getSanitizedEnvSummary,
  getPrimaryFrontendUrl,
  buildFrontendUrl,
  isLocalHostname,
  REQUIRED_CORE_VARS,
  REQUIRED_PROD_VARS,
  OPTIONAL_VARS,
};
