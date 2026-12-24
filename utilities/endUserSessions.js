const { revokeUserAccessTokens } = require('./tokenRevocation');
const { disconnectUser } = require('../socket/chatEvents');

/**
 * Ends what a user is signed in with right now, once their password has changed: access tokens
 * would otherwise work until they expire, and open sockets for as long as they stay connected.
 * Refresh tokens are up to the caller. A device that still has a valid one renews its session.
 */
async function endUserSessions(userId) {
  // Tokens carry whole seconds, and revoking adds a second. Without this, a token that is issued
  // right after the change would count as an old one.
  await revokeUserAccessTokens(userId, Math.floor(Date.now() / 1000) * 1000 - 1001);
  await disconnectUser(userId);
}

module.exports = { endUserSessions };
