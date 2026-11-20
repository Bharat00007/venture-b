const { redisClient } = require('../redis/redisClient');

// In-memory store mapping userId -> deletion timestamp (ms)
// Covers single-instance and test environments immediately; Redis is used when connected for multi-instance sync.
const deletedUserMap = new Map();
const REVOCATION_TTL_SECONDS = 24 * 60 * 60; // 24 hours (exceeds access token lifetime)

/**
 * Marks a deleted user's active access tokens as revoked.
 * @param {number|string} userId
 */
async function revokeUserAccessTokens(userId) {
  if (!userId) return;
  const key = String(userId);
  const deletedAtMs = Date.now();
  deletedUserMap.set(key, deletedAtMs);

  try {
    if (redisClient && redisClient.isOpen) {
      await redisClient.set(`revoked:user:${key}`, String(deletedAtMs), {
        EX: REVOCATION_TTL_SECONDS,
      });
    }
  } catch (err) {
    // Non-fatal: in-memory fallback still protects this instance
    console.warn('Warning: failed to persist token revocation to Redis:', err.message);
  }
}

/**
 * Checks whether a decoded JWT belongs to an account whose tokens were revoked upon deletion.
 * @param {object} decodedJwt - Decoded JWT payload containing userId and iat
 * @returns {Promise<boolean>}
 */
async function isUserTokenRevoked(decodedJwt) {
  if (!decodedJwt || !decodedJwt.userId) return false;
  const key = String(decodedJwt.userId);
  const tokenIssuedAtMs = typeof decodedJwt.iat === 'number' ? decodedJwt.iat * 1000 : 0;

  let deletedAtMs = deletedUserMap.get(key) || null;

  if (!deletedAtMs) {
    try {
      if (redisClient && redisClient.isOpen) {
        const val = await redisClient.get(`revoked:user:${key}`);
        if (val) {
          deletedAtMs = Number(val);
          deletedUserMap.set(key, deletedAtMs);
        }
      }
    } catch {
      // Ignore Redis lookup errors during auth fallback
    }
  }

  if (!deletedAtMs) return false;

  // Reject tokens issued at or before deletion time (add 1000ms buffer for same-second iat rounding)
  return tokenIssuedAtMs <= deletedAtMs + 1000;
}

module.exports = {
  revokeUserAccessTokens,
  isUserTokenRevoked,
};

