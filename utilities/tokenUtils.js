const jwt = require('jsonwebtoken');
const dotenv = require('dotenv');
const { v4: uuidv4 } = require('uuid');
dotenv.config();

const ACCESS_TOKEN_SECRET = process.env.JWT_SECRET;
const REFRESH_TOKEN_SECRET = process.env.JWT_REFRESH_SECRET;
const DEFAULT_ACCESS_EXPIRES_IN = '15m';
const DEFAULT_REFRESH_EXPIRES_IN = '30d';
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function parseDurationMs(value, fallbackMs = THIRTY_DAYS_MS) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value * 1000;
  }
  if (typeof value !== 'string') return fallbackMs;
  const trimmed = value.trim();
  if (!trimmed) return fallbackMs;
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const match = trimmed.match(/^(\d+)\s*(ms|s|m|h|d|w)$/i);
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    w: 7 * 24 * 60 * 60 * 1000,
  };
  return amount * (multipliers[unit] || 1000);
}

function getAccessTokenExpiresIn() {
  return (process.env.ACCESS_TOKEN_EXPIRES_IN || DEFAULT_ACCESS_EXPIRES_IN).trim();
}

function getRefreshTokenExpiresIn() {
  return (process.env.REFRESH_TOKEN_EXPIRES_IN || DEFAULT_REFRESH_EXPIRES_IN).trim();
}

function getRefreshTokenMaxAgeMs() {
  return parseDurationMs(getRefreshTokenExpiresIn(), THIRTY_DAYS_MS);
}

exports.parseDurationMs = parseDurationMs;
exports.getAccessTokenExpiresIn = getAccessTokenExpiresIn;
exports.getRefreshTokenExpiresIn = getRefreshTokenExpiresIn;
exports.getRefreshTokenMaxAgeMs = getRefreshTokenMaxAgeMs;

exports.generateAccessToken = function (payload, expiresIn) {
  return jwt.sign(payload, ACCESS_TOKEN_SECRET, {
    expiresIn: expiresIn || getAccessTokenExpiresIn(),
  });
};

exports.generateRefreshToken = function (payload, expiresIn) {
  return jwt.sign(
    { ...payload, jti: uuidv4() },
    REFRESH_TOKEN_SECRET,
    { expiresIn: expiresIn || getRefreshTokenExpiresIn() }
  );
};

exports.verifyAccessToken = function (token) {
  return jwt.verify(token, ACCESS_TOKEN_SECRET);
};

exports.verifyRefreshToken = function (token) {
  return jwt.verify(token, REFRESH_TOKEN_SECRET);
};

exports.generateEmailToken = function () {
  return uuidv4();
};

exports.generatePasswordResetToken = function () {
  return uuidv4();
};
