const pool = require('../db');
const { retryOnConflict } = require('../utilities/transaction');

// Each change is one statement, so the membership, its settings and the member counter
// change together or not at all. The counter follows what really was added or removed.

// Joining again changes nothing. The creator always gets the admin role.
const JOIN = `
  WITH added AS (
    INSERT INTO community_members (community_id, user_id, role)
    SELECT id, $2, CASE WHEN created_by = $2 THEN 'admin' ELSE 'member' END FROM communities WHERE id = $1
    ON CONFLICT DO NOTHING
    RETURNING community_id, user_id
  ), settings AS (
    INSERT INTO community_user_settings (community_id, user_id, all_messages, mentions, reactions, announcements)
    SELECT community_id, user_id, TRUE, TRUE, FALSE, TRUE FROM added
    ON CONFLICT DO NOTHING
  )
  UPDATE communities SET members = COALESCE(members, 0) + 1
  WHERE id = (SELECT community_id FROM added)
  RETURNING id`;

// Never removes the creator: a community without its owner could not be managed by anyone.
const LEAVE = `
  WITH removed AS (
    DELETE FROM community_members cm USING communities c
    WHERE c.id = $1 AND c.created_by <> $2 AND cm.community_id = c.id AND cm.user_id = $2
    RETURNING cm.community_id, cm.user_id
  ), settings AS (
    DELETE FROM community_user_settings s USING removed r
    WHERE s.community_id = r.community_id AND s.user_id = r.user_id
  )
  UPDATE communities SET members = GREATEST(COALESCE(members, 0) - 1, 0)
  WHERE id = (SELECT community_id FROM removed)
  RETURNING id`;

const run = async (sql, communityId, userId, db) => (await db.query(sql, [communityId, userId])).rowCount > 0;

/** Makes the user a member. Resolves to whether that changed anything. Pass a client to take part in its transaction. */
const addMember = (communityId, userId, client) => (
  client ? run(JOIN, communityId, userId, client) : retryOnConflict(() => run(JOIN, communityId, userId, pool))
);

/** Ends a membership, except the creator's. Resolves to whether that changed anything. */
const removeMember = (communityId, userId) => retryOnConflict(() => run(LEAVE, communityId, userId, pool));

/** The user's membership as stored, in the form the member lists use, and the community's member count. */
async function getMembership(communityId, userId) {
  const { rows: [row] } = await pool.query(
    `SELECT (SELECT COUNT(*) FROM community_members WHERE community_id = $1)::int AS members,
            u.id, u.username, u.avatar_url, cm.role, cm.joined_at
     FROM (SELECT 1) AS one
     LEFT JOIN community_members cm ON cm.community_id = $1 AND cm.user_id = $2
     LEFT JOIN users u ON u.id = cm.user_id`,
    [communityId, userId]
  );
  const member = row.id === null ? null : {
    id: row.id, name: row.username, avatar: row.avatar_url, role: row.role, status: 'offline', joinDate: row.joined_at,
  };
  return { joined: Boolean(member), role: member?.role ?? null, members: row.members, member };
}

module.exports = { addMember, removeMember, getMembership };
