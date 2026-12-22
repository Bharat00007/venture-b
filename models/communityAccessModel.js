const pool = require('../db');
const { inTransaction } = require('../utilities/transaction');
const membershipModel = require('./membershipModel');

class AccessError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MANAGER_ROLES = new Set(['admin', 'moderator']);
const MAX_PAGE_SIZE = 100;

/** Records on an invitation's notification what became of the invitation, so that it stops offering the buttons. */
const markInvitationNotification = (client, { invitationId, userId, status, read = false }) => client.query(
  `UPDATE notifications
   SET read = read OR $4,
       metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('invitationStatus', $3::text)
   WHERE user_id = $1 AND type = 'community_invitation' AND reference_id = $2`,
  [userId, invitationId, status, read]
);

/** Closes an invitation whose time is up. The caller has to commit this before reporting it. */
async function expireInvitation(client, invitation) {
  await client.query(
    `UPDATE community_invitations SET status = 'expired', updated_at = NOW() WHERE id = $1`,
    [invitation.id]
  );
  await markInvitationNotification(client, {
    invitationId: invitation.id, userId: invitation.invited_user_id, status: 'expired',
  });
  return { expired: true };
}

const isExpired = (invitation) => new Date(invitation.expires_at) <= new Date();
const expiredError = () => new AccessError(410, 'INVITATION_EXPIRED', 'This invitation has expired.');

/** Accepts the open invitations of somebody who has just become a member in another way. */
async function acceptOpenInvitations(client, communityId, userId) {
  const { rows } = await client.query(
    `UPDATE community_invitations
     SET status = 'accepted', accepted_at = NOW(), updated_at = NOW()
     WHERE community_id = $1 AND invited_user_id = $2 AND status = 'pending' AND expires_at > NOW()
     RETURNING id`,
    [communityId, userId]
  );
  for (const { id } of rows) {
    await markInvitationNotification(client, { invitationId: id, userId, status: 'accepted' });
  }
}

/** Joins a public community, and closes what was still open from before. Resolves to whether they were not a member yet. */
const joinPublicCommunity = (communityId, userId) => inTransaction(async (client) => {
  // Locked, so that the community cannot become private in between
  const { rows: [community] } = await client.query(
    'SELECT privacy FROM communities WHERE id = $1 FOR UPDATE',
    [communityId]
  );
  if (!community) throw new AccessError(404, 'COMMUNITY_NOT_FOUND', 'Community not found');
  if (community.privacy === 'private') {
    throw new AccessError(
      403,
      'PRIVATE_COMMUNITY_APPROVAL_REQUIRED',
      'This is a private community. Please submit a join request or accept an invitation.'
    );
  }
  const added = await membershipModel.addMember(communityId, userId, client);
  await client.query(
    `UPDATE community_join_requests SET status = 'cancelled', updated_at = NOW()
     WHERE community_id = $1 AND user_id = $2 AND status = 'pending'`,
    [communityId, userId]
  );
  await acceptOpenInvitations(client, communityId, userId);
  return added;
});

async function getUserCommunityRole(communityId, userId, db = pool) {
  const { rows } = await db.query(
    `SELECT c.created_by, c.privacy, cm.role
     FROM communities c
     LEFT JOIN community_members cm ON cm.community_id = c.id AND cm.user_id = $2
     WHERE c.id = $1`,
    [communityId, userId]
  );
  if (!rows.length) return { exists: false, isOwner: false, role: null, isMember: false, isManager: false };
  const row = rows[0];
  const isOwner = Number(row.created_by) === Number(userId);
  const role = isOwner ? 'admin' : (row.role || null);
  return {
    exists: true,
    privacy: row.privacy || 'public',
    isOwner,
    role,
    isMember: Boolean(row.role) || isOwner,
    isManager: isOwner || MANAGER_ROLES.has(row.role),
  };
}

async function listManagerUserIds(communityId, db = pool) {
  const { rows } = await db.query(
    `SELECT DISTINCT user_id FROM (
       SELECT created_by AS user_id FROM communities WHERE id = $1
       UNION
       SELECT user_id FROM community_members
       WHERE community_id = $1 AND role IN ('admin', 'moderator')
     ) mgr`,
    [communityId]
  );
  return rows.map((r) => r.user_id).filter(Boolean);
}

async function submitJoinRequest(communityId, userId) {
  return inTransaction(async (client) => {
    const commRes = await client.query(
      `SELECT id, name, slug, privacy, created_by FROM communities WHERE id = $1 FOR UPDATE`,
      [communityId]
    );
    const community = commRes.rows[0];
    if (!community) throw new AccessError(404, 'COMMUNITY_NOT_FOUND', 'Community not found');
    if (community.privacy !== 'private') {
      throw new AccessError(400, 'NOT_PRIVATE_COMMUNITY', 'Public communities do not require a join request.');
    }

    const memberRes = await client.query(
      `SELECT 1 FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [communityId, userId]
    );
    if (memberRes.rowCount > 0 || Number(community.created_by) === Number(userId)) {
      throw new AccessError(409, 'ALREADY_MEMBER', 'You are already a member of this community.');
    }

    const existingPending = await client.query(
      `SELECT * FROM community_join_requests WHERE community_id = $1 AND user_id = $2 AND status = 'pending' LIMIT 1`,
      [communityId, userId]
    );
    if (existingPending.rowCount > 0) {
      return { request: existingPending.rows[0], community, alreadyPending: true };
    }

    const { rows } = await client.query(
      `INSERT INTO community_join_requests (community_id, user_id, status)
       VALUES ($1, $2, 'pending')
       RETURNING *`,
      [communityId, userId]
    );
    return { request: rows[0], community, alreadyPending: false };
  });
}

/** One page of a community's join requests, pending ones first, and how many there are of each status. */
async function listJoinRequests(communityId, { status = null, limit = 20, offset = 0 } = {}) {
  const [{ rows }, { rows: countRows }] = await Promise.all([
    pool.query(
      `SELECT jr.id, jr.community_id, jr.user_id, jr.status, jr.reviewed_by, jr.reviewed_at,
              jr.created_at, jr.updated_at,
              COALESCE(NULLIF(u.full_name, ''), u.username) AS user_name,
              u.username,
              u.avatar_url AS user_avatar,
              COALESCE(NULLIF(rev.full_name, ''), rev.username) AS reviewed_by_name
       FROM community_join_requests jr
       JOIN users u ON u.id = jr.user_id
       LEFT JOIN users rev ON rev.id = jr.reviewed_by
       WHERE jr.community_id = $1 AND ($2::text IS NULL OR jr.status = $2)
       ORDER BY (jr.status = 'pending') DESC, COALESCE(jr.reviewed_at, jr.created_at) DESC, jr.id DESC
       LIMIT $3 OFFSET $4`,
      [communityId, status, Math.min(limit, MAX_PAGE_SIZE) + 1, offset]
    ),
    pool.query(
      `SELECT status, COUNT(*)::int AS count FROM community_join_requests WHERE community_id = $1 GROUP BY status`,
      [communityId]
    ),
  ]);
  const counts = { pending: 0, approved: 0, rejected: 0, cancelled: 0 };
  for (const row of countRows) counts[row.status] = row.count;
  const size = Math.min(limit, MAX_PAGE_SIZE);
  return { requests: rows.slice(0, size), hasMore: rows.length > size, counts };
}

// An invitation that ran out keeps the status 'pending' until somebody touches it
const INVITATION_STATUS = "CASE WHEN ci.status = 'pending' AND ci.expires_at <= NOW() THEN 'expired' ELSE ci.status END";

/** One page of a community's invitations, pending ones first, and how many there are of each status. */
async function listCommunityInvitations(communityId, { status = null, limit = 20, offset = 0 } = {}) {
  const size = Math.min(limit, MAX_PAGE_SIZE);
  const [{ rows }, { rows: countRows }] = await Promise.all([
    pool.query(
      `SELECT * FROM (
         SELECT ci.id, ci.community_id, ci.inviter_id, ci.invited_user_id, ${INVITATION_STATUS} AS status,
                ci.expires_at, ci.accepted_at, ci.declined_at, ci.revoked_at, ci.created_at, ci.updated_at,
                COALESCE(NULLIF(iu.full_name, ''), iu.username) AS invited_name,
                iu.username AS invited_username,
                iu.avatar_url AS invited_avatar,
                COALESCE(NULLIF(inv.full_name, ''), inv.username) AS inviter_name
         FROM community_invitations ci
         JOIN users iu ON iu.id = ci.invited_user_id
         LEFT JOIN users inv ON inv.id = ci.inviter_id
         WHERE ci.community_id = $1
       ) i
       WHERE $2::text IS NULL OR i.status = $2
       ORDER BY (i.status = 'pending') DESC, i.created_at DESC, i.id DESC
       LIMIT $3 OFFSET $4`,
      [communityId, status, size + 1, offset]
    ),
    pool.query(
      `SELECT ${INVITATION_STATUS} AS status, COUNT(*)::int AS count
       FROM community_invitations ci WHERE ci.community_id = $1 GROUP BY 1`,
      [communityId]
    ),
  ]);
  const stats = { total: 0, pending: 0, accepted: 0, declined: 0, expired: 0, revoked: 0 };
  for (const row of countRows) {
    stats[row.status] = row.count;
    stats.total += row.count;
  }
  return { invitations: rows.slice(0, size), hasMore: rows.length > size, stats };
}

async function approveJoinRequest(communityId, requestId, actorId) {
  return inTransaction(async (client) => {
    const perm = await getUserCommunityRole(communityId, actorId, client);
    if (!perm.exists) throw new AccessError(404, 'COMMUNITY_NOT_FOUND', 'Community not found');
    if (!perm.isManager) {
      throw new AccessError(403, 'FORBIDDEN', 'Only community owners, admins, and moderators can approve requests.');
    }

    const reqRes = await client.query(
      `SELECT * FROM community_join_requests WHERE id = $1 AND community_id = $2 FOR UPDATE`,
      [requestId, communityId]
    );
    const reqRow = reqRes.rows[0];
    if (!reqRow) throw new AccessError(404, 'REQUEST_NOT_FOUND', 'Join request not found.');
    if (reqRow.status !== 'pending') {
      throw new AccessError(409, 'REQUEST_ALREADY_PROCESSED', `This join request has already been ${reqRow.status}.`);
    }

    const added = await membershipModel.addMember(communityId, reqRow.user_id, client);

    const { rows: [updated] } = await client.query(
      `UPDATE community_join_requests
       SET status = 'approved', reviewed_by = $2, reviewed_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [requestId, actorId]
    );

    await acceptOpenInvitations(client, communityId, reqRow.user_id);

    const commRes = await client.query(`SELECT id, name, slug FROM communities WHERE id = $1`, [communityId]);
    return { request: updated, added, community: commRes.rows[0] };
  });
}

async function rejectJoinRequest(communityId, requestId, actorId) {
  return inTransaction(async (client) => {
    const perm = await getUserCommunityRole(communityId, actorId, client);
    if (!perm.exists) throw new AccessError(404, 'COMMUNITY_NOT_FOUND', 'Community not found');
    if (!perm.isManager) {
      throw new AccessError(403, 'FORBIDDEN', 'Only community owners, admins, and moderators can reject requests.');
    }

    const reqRes = await client.query(
      `SELECT * FROM community_join_requests WHERE id = $1 AND community_id = $2 FOR UPDATE`,
      [requestId, communityId]
    );
    const reqRow = reqRes.rows[0];
    if (!reqRow) throw new AccessError(404, 'REQUEST_NOT_FOUND', 'Join request not found.');
    if (reqRow.status !== 'pending') {
      throw new AccessError(409, 'REQUEST_ALREADY_PROCESSED', `This join request has already been ${reqRow.status}.`);
    }

    const { rows: [updated] } = await client.query(
      `UPDATE community_join_requests
       SET status = 'rejected', reviewed_by = $2, reviewed_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [requestId, actorId]
    );

    const commRes = await client.query(`SELECT id, name, slug FROM communities WHERE id = $1`, [communityId]);
    return { request: updated, community: commRes.rows[0] };
  });
}

async function listInvitableCommunities(inviterId, targetUserId) {
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.slug, c.logo_url, c.privacy,
            (SELECT COUNT(*) FROM community_members m WHERE m.community_id = c.id)::int AS members,
            EXISTS (
              SELECT 1 FROM community_members tm
              WHERE tm.community_id = c.id AND tm.user_id = $2
            ) OR c.created_by = $2 AS target_is_member,
            (
              SELECT ci.id FROM community_invitations ci
              WHERE ci.community_id = c.id AND ci.invited_user_id = $2
                AND ci.status = 'pending' AND ci.expires_at > NOW()
              LIMIT 1
            ) AS pending_invitation_id
     FROM communities c
     LEFT JOIN community_members cm ON cm.community_id = c.id AND cm.user_id = $1
     WHERE c.created_by = $1 OR cm.role IN ('admin', 'moderator')
     ORDER BY c.name ASC`,
    [inviterId, targetUserId]
  );

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    logo_url: r.logo_url,
    privacy: r.privacy || 'public',
    members: r.members,
    targetIsMember: Boolean(r.target_is_member),
    targetHasPendingInvite: Boolean(r.pending_invitation_id),
    pendingInvitationId: r.pending_invitation_id || null,
  }));
}

async function createInvitation({ communityId, inviterId, invitedUserId }) {
  if (Number(inviterId) === Number(invitedUserId)) {
    throw new AccessError(400, 'CANNOT_INVITE_SELF', 'You cannot invite yourself.');
  }

  const alreadyPending = () => new AccessError(
    409, 'INVITATION_ALREADY_PENDING', 'An active invitation is already pending for this user.'
  );
  return inTransaction(async (client) => {
    const perm = await getUserCommunityRole(communityId, inviterId, client);
    if (!perm.exists) throw new AccessError(404, 'COMMUNITY_NOT_FOUND', 'Community not found');
    if (!perm.isManager) {
      throw new AccessError(403, 'FORBIDDEN', 'You do not have permission to invite members to this community.');
    }

    const targetUserRes = await client.query(`SELECT id, username, full_name FROM users WHERE id = $1`, [invitedUserId]);
    if (targetUserRes.rowCount === 0) {
      throw new AccessError(404, 'USER_NOT_FOUND', 'Target user not found.');
    }

    const targetMemberRes = await client.query(
      `SELECT 1 FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [communityId, invitedUserId]
    );
    const commRes = await client.query(
      `SELECT id, name, slug, logo_url, privacy, created_by FROM communities WHERE id = $1`,
      [communityId]
    );
    const community = commRes.rows[0];
    if (targetMemberRes.rowCount > 0 || Number(community.created_by) === Number(invitedUserId)) {
      throw new AccessError(409, 'ALREADY_MEMBER', 'This user is already a member of the community.');
    }

    // Expire any stale pending invitations first so unique index stays accurate
    await client.query(
      `UPDATE community_invitations
       SET status = 'expired', updated_at = NOW()
       WHERE community_id = $1 AND invited_user_id = $2 AND status = 'pending' AND expires_at <= NOW()`,
      [communityId, invitedUserId]
    );

    const existingInvite = await client.query(
      `SELECT id FROM community_invitations
       WHERE community_id = $1 AND invited_user_id = $2 AND status = 'pending' AND expires_at > NOW()
       LIMIT 1`,
      [communityId, invitedUserId]
    );
    if (existingInvite.rowCount > 0) {
      throw alreadyPending();
    }

    const { rows: [invitation] } = await client.query(
      `INSERT INTO community_invitations (community_id, inviter_id, invited_user_id, status)
       VALUES ($1, $2, $3, 'pending')
       RETURNING *`,
      [communityId, inviterId, invitedUserId]
    );

    return { invitation, community, invitedUser: targetUserRes.rows[0] };
  }).catch((err) => {
    // Two managers invited the same person at the same moment
    throw err.code === '23505' ? alreadyPending() : err;
  });
}

async function acceptInvitation(invitationId, recipientUserId) {
  const result = await inTransaction(async (client) => {
    const invRes = await client.query(
      `SELECT * FROM community_invitations WHERE id = $1 FOR UPDATE`,
      [invitationId]
    );
    const inv = invRes.rows[0];
    if (!inv) throw new AccessError(404, 'INVITATION_NOT_FOUND', 'Invitation not found.');
    if (Number(inv.invited_user_id) !== Number(recipientUserId)) {
      throw new AccessError(403, 'FORBIDDEN', 'You cannot accept an invitation addressed to another user.');
    }
    if (inv.status !== 'pending') {
      throw new AccessError(409, 'INVITATION_NOT_PENDING', `This invitation has already been ${inv.status}.`);
    }
    if (isExpired(inv)) return expireInvitation(client, inv);

    const commRes = await client.query(
      `SELECT id, name, slug, privacy, logo_url FROM communities WHERE id = $1`,
      [inv.community_id]
    );
    const community = commRes.rows[0];
    if (!community) throw new AccessError(404, 'COMMUNITY_NOT_FOUND', 'Community no longer exists.');

    const added = await membershipModel.addMember(inv.community_id, recipientUserId, client);

    const { rows: [updated] } = await client.query(
      `UPDATE community_invitations
       SET status = 'accepted', accepted_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [invitationId]
    );

    // Clear any pending join request for the same community
    await client.query(
      `UPDATE community_join_requests
       SET status = 'approved', reviewed_by = $3, reviewed_at = NOW(), updated_at = NOW()
       WHERE community_id = $1 AND user_id = $2 AND status = 'pending'`,
      [inv.community_id, recipientUserId, inv.inviter_id]
    );

    await markInvitationNotification(client, { invitationId, userId: recipientUserId, status: 'accepted', read: true });

    return { invitation: updated, community, added };
  });
  if (result.expired) throw expiredError();
  return result;
}

async function declineInvitation(invitationId, recipientUserId) {
  const result = await inTransaction(async (client) => {
    const invRes = await client.query(
      `SELECT * FROM community_invitations WHERE id = $1 FOR UPDATE`,
      [invitationId]
    );
    const inv = invRes.rows[0];
    if (!inv) throw new AccessError(404, 'INVITATION_NOT_FOUND', 'Invitation not found.');
    if (Number(inv.invited_user_id) !== Number(recipientUserId)) {
      throw new AccessError(403, 'FORBIDDEN', 'You cannot decline an invitation addressed to another user.');
    }
    if (inv.status !== 'pending') {
      throw new AccessError(409, 'INVITATION_NOT_PENDING', `This invitation has already been ${inv.status}.`);
    }
    if (isExpired(inv)) return expireInvitation(client, inv);

    const { rows: [updated] } = await client.query(
      `UPDATE community_invitations
       SET status = 'declined', declined_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [invitationId]
    );

    await markInvitationNotification(client, { invitationId, userId: recipientUserId, status: 'declined', read: true });

    const commRes = await client.query(`SELECT id, name, slug FROM communities WHERE id = $1`, [inv.community_id]);
    return { invitation: updated, community: commRes.rows[0] };
  });
  if (result.expired) throw expiredError();
  return result;
}

async function revokeInvitation(invitationId, actorId) {
  const result = await inTransaction(async (client) => {
    const invRes = await client.query(
      `SELECT * FROM community_invitations WHERE id = $1 FOR UPDATE`,
      [invitationId]
    );
    const inv = invRes.rows[0];
    if (!inv) throw new AccessError(404, 'INVITATION_NOT_FOUND', 'Invitation not found.');

    const perm = await getUserCommunityRole(inv.community_id, actorId, client);
    if (!perm.isManager) {
      throw new AccessError(403, 'FORBIDDEN', 'You do not have permission to revoke this invitation.');
    }
    if (inv.status !== 'pending') {
      throw new AccessError(409, 'INVITATION_NOT_PENDING', `This invitation has already been ${inv.status}.`);
    }
    if (isExpired(inv)) return expireInvitation(client, inv);

    const { rows: [updated] } = await client.query(
      `UPDATE community_invitations
       SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [invitationId]
    );

    await markInvitationNotification(client, { invitationId, userId: inv.invited_user_id, status: 'revoked' });

    return { invitation: updated };
  });
  if (result.expired) throw expiredError();
  return result;
}

async function listMyInvitations(userId) {
  const { rows } = await pool.query(
    `SELECT ci.*, c.name AS community_name, c.slug AS community_slug, c.logo_url AS community_logo, c.privacy,
            COALESCE(NULLIF(u.full_name, ''), u.username) AS inviter_name,
            u.avatar_url AS inviter_avatar
     FROM community_invitations ci
     JOIN communities c ON c.id = ci.community_id
     JOIN users u ON u.id = ci.inviter_id
     WHERE ci.invited_user_id = $1 AND ci.status = 'pending' AND ci.expires_at > NOW()
     ORDER BY ci.created_at DESC`,
    [userId]
  );
  return rows;
}

module.exports = {
  AccessError,
  getUserCommunityRole,
  listManagerUserIds,
  submitJoinRequest,
  listJoinRequests,
  listCommunityInvitations,
  joinPublicCommunity,
  approveJoinRequest,
  rejectJoinRequest,
  listInvitableCommunities,
  createInvitation,
  acceptInvitation,
  declineInvitation,
  revokeInvitation,
  listMyInvitations,
};
