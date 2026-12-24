const { validatePassword } = require('../utilities/passwordPolicy');
const { revokeUserAccessTokens } = require('../utilities/tokenRevocation');
const { disconnectUser } = require('../socket/chatEvents');
const { endUserSessions } = require('../utilities/endUserSessions');
const { validateFullName } = require('../utilities/fullNameUtils');
const bcrypt = require('bcrypt');
const { SELF_SELECTABLE_ROLES, isSelfSelectableRole } = require('../utilities/userRoles');
const pool = require('../db');
const { endTransaction } = require('../utilities/transaction');

const ensurePrivacyColumns = async () => {
  try {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS show_activity boolean DEFAULT true`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS allow_mentions boolean DEFAULT true`);
    // Ensure notification preferences column exists (JSONB to store structured prefs)
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_preferences jsonb DEFAULT '{}'::jsonb`);
  } catch (err) {
    console.error('Error ensuring privacy columns exist:', err);
  }
};

exports.ensurePrivacyColumns = ensurePrivacyColumns;

exports.getProfile = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, email, COALESCE(NULLIF(TRIM(full_name), ''), username) AS full_name, username, role, company_name, industry, years_experience, bio, location, avatar_url, address, contact_no, is_verified, show_activity, allow_mentions, nda_signed_name, nda_signed_at, nda_valid_until, nda_document_url, signature_method, notification_preferences FROM users WHERE id=$1`,
      [req.user.userId]
    );
    const user = result.rows[0];
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    res.json({
      ...user,
      fullName: user.full_name,
    });
  } catch (err) {
    console.error('Error fetching profile:', err);
    res.status(500).json({ message: 'Failed to fetch profile' });
  }
};

// Get notification preferences for the authenticated user
exports.getNotificationPreferences = async (req, res) => {
  try {
    const result = await pool.query(`SELECT notification_preferences FROM users WHERE id = $1`, [req.user.userId]);
    const prefs = result.rows[0] ? result.rows[0].notification_preferences || {} : {};
    res.json({ preferences: prefs });
  } catch (err) {
    console.error('Error fetching notification preferences:', err);
    res.status(500).json({ message: 'Failed to fetch notification preferences' });
  }
};

// Update notification preferences for the authenticated user
exports.updateNotificationPreferences = async (req, res) => {
  try {
    const prefs = req.body || {};

    // Basic server-side validation and sanitization
    const sanitized = {};
    sanitized.emailNotifications = !!prefs.emailNotifications;
    sanitized.pushNotifications = !!prefs.pushNotifications; // although frontend will remove push option later

    const incomingCategories = prefs.categories || {};
    sanitized.categories = {
      directMessages: incomingCategories.directMessages === true,
      postReplies: incomingCategories.postReplies === true,
      mentions: incomingCategories.mentions === true,
      communityUpdates: incomingCategories.communityUpdates === true,
      productUpdates: incomingCategories.productUpdates === true,
    };

    const result = await pool.query(`UPDATE users SET notification_preferences = $1 WHERE id = $2 RETURNING notification_preferences`, [sanitized, req.user.userId]);
    res.json({ preferences: result.rows[0].notification_preferences });
  } catch (err) {
    console.error('Error updating notification preferences:', err);
    res.status(500).json({ message: 'Failed to update notification preferences' });
  }
};

exports.getPublicProfile = async (req, res) => {
  const userId = parseInt(req.params.userId, 10);
  if (isNaN(userId)) {
    return res.status(400).json({ error: 'Invalid user ID' });
  }
  try {
    const result = await pool.query(
      `SELECT id, COALESCE(NULLIF(TRIM(full_name), ''), username) AS full_name, username, role, company_name, industry, years_experience, bio, location, avatar_url, show_activity, allow_mentions FROM users WHERE id=$1`,
      [userId]
    );
    const user = result.rows[0];
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json({
      ...user,
      fullName: user.full_name,
    });
  } catch (err) {
    console.error('Error fetching public profile:', err);
    res.status(500).json({ error: 'Failed to fetch public profile' });
  }
};

exports.updateProfile = async (req, res) => {
  try {
    const { fullName, full_name, username, role, companyName, industry, yearsExperience, bio, location } = req.body;
    const submittedFullName = fullName !== undefined ? fullName : (full_name !== undefined ? full_name : username);

    const currentUserResult = await pool.query(
      'SELECT id, COALESCE(NULLIF(TRIM(full_name), \'\'), username) AS full_name, username, role FROM users WHERE id = $1',
      [req.user.userId]
    );
    const currentUser = currentUserResult.rows[0];
    if (!currentUser) {
      return res.status(404).json({ message: 'User not found' });
    }

    // A role nobody can choose (such as admin) is kept as long as it is not changed
    const nextRole = role === undefined || role === null || role === '' ? currentUser.role : role;
    if (nextRole !== currentUser.role && !isSelfSelectableRole(nextRole)) {
      return res.status(400).json({
        message: `Role must be one of: ${SELF_SELECTABLE_ROLES.join(', ')}.`,
        error: { code: 'INVALID_ROLE' },
      });
    }

    let nextFullName = currentUser.full_name || currentUser.username;
    if (submittedFullName !== undefined) {
      const validation = validateFullName(submittedFullName);
      if (!validation.isValid) {
        return res.status(400).json({
          message: validation.message,
          error: { code: validation.code },
        });
      }
      nextFullName = validation.normalizedFullName;
    }

    const result = await pool.query(
      `UPDATE users SET username=$1, full_name=$1, role=$2, company_name=$3, industry=$4, years_experience=$5, bio=$6, location=$7 WHERE id=$8 
       RETURNING id, email, full_name, username, role, company_name, industry, years_experience, bio, location, avatar_url, address, contact_no, is_verified, show_activity, allow_mentions`,
      [nextFullName, nextRole, companyName, industry, yearsExperience, bio, location, req.user.userId]
    );
    if (!result.rows[0]) {
      return res.status(404).json({ message: 'User not found' });
    }
    res.json({
      ...result.rows[0],
      fullName: result.rows[0].full_name,
    });
  } catch (err) {
    console.error('Error updating profile:', err);
    res.status(500).json({ message: 'Failed to update profile' });
  }
};

// Update privacy settings for authenticated user
exports.updatePrivacy = async (req, res) => {
  try {
    const { showActivity, allowMentions } = req.body || {};
    const sanitizedShowActivity = typeof showActivity === 'boolean' ? showActivity : null;
    const sanitizedAllowMentions = typeof allowMentions === 'boolean' ? allowMentions : null;

    // Build dynamic update
    const fields = [];
    const values = [];
    let idx = 1;
    if (sanitizedShowActivity !== null) {
      fields.push(`show_activity = $${idx++}`);
      values.push(sanitizedShowActivity);
    }
    if (sanitizedAllowMentions !== null) {
      fields.push(`allow_mentions = $${idx++}`);
      values.push(sanitizedAllowMentions);
    }

    if (fields.length === 0) {
      return res.status(400).json({ message: 'No privacy fields provided' });
    }

    values.push(req.user.userId);
    const q = `UPDATE users SET ${fields.join(', ')} WHERE id = $${idx} RETURNING show_activity, allow_mentions`;
    const result = await pool.query(q, values);
    res.json({ privacy: result.rows[0] });
  } catch (err) {
    console.error('Error updating privacy settings:', err);
    res.status(500).json({ message: 'Failed to update privacy settings' });
  }
};

exports.updatePassword = async (req, res) => {
  const userId = req.user.userId;
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    return res.status(400).json({ message: 'Current password and new password are required' });
  }

  try {
    const result = await pool.query('SELECT password FROM users WHERE id = $1', [userId]);
    const user = result.rows[0];
    if (!user) return res.status(404).json({ message: 'User not found' });

    let storedHash = user.password;
    if (Buffer.isBuffer(storedHash)) storedHash = storedHash.toString('utf8');
    if (typeof storedHash === 'string') storedHash = storedHash.trim();

    const match = await bcrypt.compare(currentPassword, storedHash);
    if (!match) return res.status(400).json({ message: 'Current password is incorrect' });

    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.isValid) {
      return res.status(400).json({ message: passwordValidation.message, details: passwordValidation.errors });
    }
    const hashed = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE users SET password = $1 WHERE id = $2', [hashed, userId]);
    // Signs out every other device. This one keeps its session.
    const { rowCount: signedOut } = await pool.query(
      `UPDATE refresh_tokens SET revoked = TRUE
       WHERE user_id = $1 AND revoked = FALSE AND token IS DISTINCT FROM $2`,
      [userId, req.cookies?.refreshToken ?? null]
    );
    await endUserSessions(userId);

    res.json({ message: 'Password updated successfully', otherSessionsSignedOut: signedOut });
  } catch (err) {
    console.error('Error updating password:', err);
    res.status(500).json({ message: 'Failed to update password' });
  }
};

exports.deleteAccount = async (req, res) => {
  const confirmation = req.body?.confirmation;
  if (confirmation !== 'DELETE') {
    return res.status(400).json({
      success: false,
      message: 'Explicit confirmation ("DELETE") is required to permanently delete your account.',
      error: { code: 'CONFIRMATION_REQUIRED' },
    });
  }

  const userId = req.user.userId;
  const client = await pool.connect();
  let failed = false;

  try {
    await client.query('BEGIN');

    const { rowCount: userExists } = await client.query(
      'SELECT id FROM users WHERE id = $1',
      [userId]
    );
    if (userExists === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        success: false,
        message: 'Account not found.',
        error: { code: 'ACCOUNT_NOT_FOUND' },
      });
    }

    // 1. Decrement member count in communities
    const { rows: joinedCommunities } = await client.query(
      'SELECT community_id FROM community_members WHERE user_id = $1',
      [userId]
    );

    for (const { community_id } of joinedCommunities) {
      await client.query(
        'UPDATE communities SET members = GREATEST(members - 1, 0) WHERE id = $1',
        [community_id]
      );
    }

    // 2. Delete from community_members
    await client.query('DELETE FROM community_members WHERE user_id = $1', [userId]);

    // 3. Remove post likes and decrement post like count
    const { rows: likedPosts } = await client.query(
      'SELECT post_id FROM post_likes WHERE user_id = $1',
      [userId]
    );

    for (const { post_id } of likedPosts) {
      await client.query(
        'UPDATE posts SET likes = GREATEST(likes - 1, 0) WHERE id = $1',
        [post_id]
      );
    }

    await client.query('DELETE FROM post_likes WHERE user_id = $1', [userId]);

    // 4. Delete comment likes, post bookmarks, and views
    await client.query('DELETE FROM comment_likes WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM post_bookmarks WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM post_views WHERE user_id = $1', [userId]);

    // 5. Delete refresh tokens and notifications
    await client.query('DELETE FROM refresh_tokens WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM notifications WHERE user_id = $1 OR actor_id = $1', [userId]);

    // 6. Delete user’s comments
    await client.query('DELETE FROM comments WHERE user_id = $1', [userId]);

    // 7. Delete user's posts
    await client.query('DELETE FROM posts WHERE author_id = $1', [userId]);

    // 8. Delete communities created by this user and all related child records
    const { rows: ownedCommunities } = await client.query(
      'SELECT id FROM communities WHERE created_by = $1',
      [userId]
    );

    for (const { id: communityId } of ownedCommunities) {
      await client.query('DELETE FROM community_members WHERE community_id = $1', [communityId]);
      await client.query('DELETE FROM community_user_settings WHERE community_id = $1', [communityId]);
      await client.query('DELETE FROM community_reports WHERE community_id = $1', [communityId]);
      await client.query('DELETE FROM communities WHERE id = $1', [communityId]);
    }

    // 8b. Delete NDA audit records & community user settings / reports referencing the user
    await client.query('DELETE FROM nda_signatures WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM community_user_settings WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM community_reports WHERE reported_by = $1 OR reported_user_id = $1', [userId]);

    // 9. Finally delete the user
    await client.query('DELETE FROM users WHERE id = $1', [userId]);

    await client.query('COMMIT');
  } catch (err) {
    failed = true;
    console.error('Error deleting account:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete account' });
  } finally {
    await endTransaction(client, failed);
  }

  try {
    await revokeUserAccessTokens(userId);
    await disconnectUser(userId);

    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
      path: '/',
    });
    res.json({ success: true, message: 'Account deleted successfully' });
  } catch (err) {
    console.error('Error deleting account:', err);
    res.status(500).json({ success: false, message: 'Failed to delete account' });
  }
};
