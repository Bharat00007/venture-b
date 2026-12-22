const pool = require('../db');

/**
 * Who may see a post, and who may take part in it, as SQL conditions. Every query that
 * reads posts, comments or likes for a user has to contain one of them.
 *
 * `post` is the alias of the posts table, `viewer` the parameter with the user's id.
 * A post without a community is a general post, open to every signed-in user.
 */
const isMember = (post, viewer) => `(EXISTS (
  SELECT 1 FROM community_members access_member
  WHERE access_member.community_id = ${post}.community_id AND access_member.user_id = ${viewer}
) OR EXISTS (
  SELECT 1 FROM communities access_owned
  WHERE access_owned.id = ${post}.community_id AND access_owned.created_by = ${viewer}))`;

const canSeePost = (post, viewer) => `(
  ${post}.community_id IS NULL OR ${post}.visibility = 'public' OR ${isMember(post, viewer)})`;

/**
 * Reading, writing and liking comments. Visitors can read, like and bookmark a public post
 * of a private community, but its discussion belongs to the members.
 */
const canTakePart = (post, viewer) => `(
  ${post}.community_id IS NULL OR ${isMember(post, viewer)}
  OR (${post}.visibility = 'public' AND EXISTS (
    SELECT 1 FROM communities access_community
    WHERE access_community.id = ${post}.community_id AND access_community.privacy = 'public')))`;

/** What a user may do with a post: 'full', 'read' (no discussion), or null when it does not exist for them. */
async function getPostAccess(postId, userId) {
  const { rows: [row] } = await pool.query(
    `SELECT ${canSeePost('p', '$2')} AS can_see, ${canTakePart('p', '$2')} AS can_take_part
     FROM posts p WHERE p.id = $1`,
    [postId, userId]
  );
  if (!row?.can_see) return null;
  return row.can_take_part ? 'full' : 'read';
}

/** Those of the given users who may see the post. Others must not hear about it. */
async function filterWhoCanSee(postId, userIds) {
  if (!userIds.length) return [];
  const { rows } = await pool.query(
    `SELECT viewer.id FROM posts p CROSS JOIN unnest($2::int[]) AS viewer(id)
     WHERE p.id = $1 AND ${canSeePost('p', 'viewer.id')}`,
    [postId, userIds]
  );
  return rows.map((row) => row.id);
}

module.exports = { canSeePost, canTakePart, getPostAccess, filterWhoCanSee };
