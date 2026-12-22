const pool = require('../db');
const { resolveCommunity } = require('../utilities/slugUtils');

/**
 * Middleware to verify if a user is a member of a specific community
 * Requires: req.user.userId, req.params.id (communityId or slug)
 */
const isCommunityMember = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    const communityParam = req.params.id;

    if (!userId || !communityParam) {
      return res.status(400).json({ error: 'Missing user or community ID' });
    }

    const comm = await resolveCommunity(communityParam);
    if (!comm) {
      return res.status(404).json({ error: 'Community not found', code: 'COMMUNITY_NOT_FOUND' });
    }

    const result = await pool.query(
      `SELECT * FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [comm.id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(403).json({ error: 'You are not a member of this community', code: 'NOT_A_MEMBER' });
    }

    req.isMember = true;
    req.memberRole = result.rows[0].role; // admin, moderator, member
    req.communityId = comm.id;
    req.communitySlug = comm.slug;
    next();
  } catch (err) {
    console.error('Error checking community membership:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * Helper function to check community membership (supports both numeric ID and slug)
 */
const checkCommunityMembership = async (userId, communityIdOrSlug) => {
  try {
    const comm = await resolveCommunity(communityIdOrSlug);
    if (!comm) {
      return { isMember: false, role: null };
    }

    const result = await pool.query(
      `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [comm.id, userId]
    );
    return result.rows.length > 0 ? { isMember: true, role: result.rows[0].role, resolvedCommunityId: comm.id } : { isMember: false, role: null, resolvedCommunityId: comm.id };
  } catch (err) {
    console.error('Error checking community membership:', err);
    return { isMember: false, role: null };
  }
};

module.exports = { isCommunityMember, checkCommunityMembership };
