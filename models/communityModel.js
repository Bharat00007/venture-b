const pool = require('../db');
const { canSeePost } = require('../utilities/postAccess');

// Counted from the memberships. Replaces the stored counter of c.*, which can drift.
const MEMBER_COUNT = '(SELECT COUNT(*) FROM community_members m WHERE m.community_id = c.id)::int AS members';

/**
 * All that somebody who is not a member may know about a private community. Everything
 * is listed by name, so that a new column stays private until it is added here.
 */
const toPreview = (row) => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  tagline: row.tagline,
  description: row.description,
  banner_url: row.banner_url,
  logo_url: row.logo_url,
  tags: row.tags,
  members: row.members,
  created_at: row.created_at,
  privacy: 'private',
  joined: false,
  current_user_role: null,
  join_request_status: row.join_request_status || null,
  pending_invitation_id: row.pending_invitation_id || null,
  is_private_restricted: true,
  chatrooms: [],
  rules: [],
});
exports.toPreview = toPreview;

/** The creator belongs to the community even if their membership row is missing. */
const isRestrictedFor = (row, userId) => (
  row.privacy === 'private' && !row.joined && String(row.created_by) !== String(userId)
);
exports.isRestrictedFor = isRestrictedFor;

// Updated to match DB schema: supports slug column, default chatrooms
exports.createCommunity = async ({ name, description, tagline, tags, created_by, banner_url = null, logo_url = null, chatrooms, slug = null }) => {
  const query = `
    INSERT INTO communities 
      (name, description, tagline, tags, created_by, banner_url, logo_url, chatrooms, slug) 
    VALUES 
      ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    RETURNING *;
  `;
  const values = [name, description, tagline, tags, created_by, banner_url, logo_url, chatrooms || ['general', 'announcements'], slug];
  const { rows } = await pool.query(query, values);
  return rows[0];
};

exports.getAllCommunities = async (userId) => {
  const result = await pool.query(
    `
    SELECT 
      c.*, ${MEMBER_COUNT}, 
      CASE 
        WHEN cm.user_id IS NOT NULL THEN true 
        ELSE false 
      END AS joined,
      (
        SELECT jr.status FROM community_join_requests jr
        WHERE jr.community_id = c.id AND jr.user_id = $1
        ORDER BY jr.created_at DESC LIMIT 1
      ) AS join_request_status,
      (
        SELECT ci.id FROM community_invitations ci
        WHERE ci.community_id = c.id AND ci.invited_user_id = $1
          AND ci.status = 'pending' AND ci.expires_at > NOW()
        LIMIT 1
      ) AS pending_invitation_id
    FROM 
      communities c
    LEFT JOIN 
      community_members cm 
    ON 
      c.id = cm.community_id AND cm.user_id = $1
    ORDER BY 
      c.created_at DESC
    `,
    [userId]
  );

  return result.rows.map((row) => (
    isRestrictedFor(row, userId) ? toPreview(row) : { ...row, privacy: row.privacy || 'public' }
  ));
};

/** The communities a user is in, as far as the viewer may know. */
exports.getJoinedCommunitiesForUser = async (userId, viewerId) => {
  const result = await pool.query(
    `
    SELECT 
      c.*, ${MEMBER_COUNT}
    FROM 
      communities c
    INNER JOIN 
      community_members cm 
    ON 
      c.id = cm.community_id
    WHERE 
      cm.user_id = $1
      -- which private communities somebody is in is known to their other members only
      AND (c.privacy = 'public' OR c.created_by = $2 OR EXISTS (
        SELECT 1 FROM community_members v WHERE v.community_id = c.id AND v.user_id = $2))
    ORDER BY
      c.created_at DESC
    `,
    [userId, viewerId]
  );

  return result.rows;
};

// Resolves community by either string slug or numeric ID (with fallback)
exports.getCommunityById = async (idOrSlug, userId) => {
  if (!idOrSlug) return null;
  const str = String(idOrSlug).trim();
  const isNumeric = /^\d+$/.test(str);

  const query = `
    SELECT 
      c.*, ${MEMBER_COUNT}, 
      CASE 
        WHEN cm.user_id IS NOT NULL THEN true 
        ELSE false 
      END AS joined,
      cm.role AS current_user_role,
      (
        SELECT jr.status FROM community_join_requests jr
        WHERE jr.community_id = c.id AND jr.user_id = $2
        ORDER BY jr.created_at DESC LIMIT 1
      ) AS join_request_status,
      (
        SELECT ci.id FROM community_invitations ci
        WHERE ci.community_id = c.id AND ci.invited_user_id = $2
          AND ci.status = 'pending' AND ci.expires_at > NOW()
        LIMIT 1
      ) AS pending_invitation_id
    FROM 
      communities c
    LEFT JOIN 
      community_members cm 
    ON 
      c.id = cm.community_id AND cm.user_id = $2
    WHERE 
      c.slug = $1 ${isNumeric ? 'OR c.id = $3 ORDER BY c.id = $3 DESC' : ''}
    LIMIT 1
  `;
  const params = isNumeric ? [str, userId, parseInt(str, 10)] : [str, userId];
  const result = await pool.query(query, params);

  return result.rows[0];
};

const MAX_COMMUNITY_POSTS = 100;

/**
 * The posts on a community's page, newest first. Visitors of a private community get only
 * the posts that were made public. Everybody else also gets the general posts of the
 * community's creator, which the page has always shown.
 */
exports.getCommunityPosts = async (community, viewerId, { isMember }) => {
  const publicOnly = !isMember && community.privacy === 'private';
  const result = await pool.query(
    `
    SELECT
      p.*,
      u.username AS author_name,
      u.avatar_url AS author_avatar,
      EXISTS (SELECT 1 FROM post_likes pl WHERE pl.post_id = p.id AND pl.user_id = $2) AS liked,
      EXISTS (SELECT 1 FROM post_bookmarks pb WHERE pb.post_id = p.id AND pb.user_id = $2) AS bookmarked
    FROM
      posts p
    JOIN
      users u ON p.author_id = u.id
    WHERE
      (p.community_id = $1 AND ${canSeePost('p', '$2')})
      OR ($3 AND p.community_id IS NULL AND p.author_id = $4)
    ORDER BY
      p.timestamp DESC
    LIMIT ${MAX_COMMUNITY_POSTS}
    `,
    [community.id, viewerId, !publicOnly, community.created_by]
  );

  return result.rows;
};

exports.updateCommunity = async (id, fields) => {
  const { name, description, tagline, banner, logo, slug } = fields;
  let query;
  let values;
  if (slug) {
    query = `UPDATE communities SET name=$1, description=$2, tagline=$3, banner=$4, logo=$5, slug=$6 WHERE id=$7 RETURNING *`;
    values = [name, description, tagline, banner, logo, slug, id];
  } else {
    query = `UPDATE communities SET name=$1, description=$2, tagline=$3, banner=$4, logo=$5 WHERE id=$6 RETURNING *`;
    values = [name, description, tagline, banner, logo, id];
  }
  const result = await pool.query(query, values);
  return result.rows[0];
};

exports.deleteCommunity = async (id) => {
  await pool.query(`DELETE FROM communities WHERE id = $1`, [id]);
};
