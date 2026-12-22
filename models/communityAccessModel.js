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

async function getUserCommunityRole(communityId, userId, db = pool) {
  const { rows } = await db.query(
    `SELECT c.created_by, cm.role
     FROM communities c
     LEFT JOIN community_members cm ON cm.community_id = c.id AND cm.user_id = $2
     WHERE c.id = $1`,
    [communityId, userId]
  );
  if (!rows.length) return { exists: false, isOwner: false, role: null, isManager: false };
  const row = rows[0];
  const isOwner = Number(row.created_by) === Number(userId);
  const role = isOwner ? 'admin' : (row.role || null);
  return {
    exists: true,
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

async function listJoinRequests(communityId) {
  const { rows } = await pool.query(
    `SELECT jr.id, jr.community_id, jr.user_id, jr.status, jr.reviewed_by, jr.reviewed_at,
            jr.created_at, jr.updated_at,
            COALESCE(NULLIF(u.full_name, ''), u.username) AS user_name,
            u.username,
            u.avatar_url AS user_avatar,
            COALESCE(NULLIF(rev.full_name, ''), rev.username) AS reviewed_by_name
     FROM community_join_requests jr
     JOIN users u ON u.id = jr.user_id
     LEFT JOIN users rev ON rev.id = jr.reviewed_by
     WHERE jr.community_id = $1
     ORDER BY (jr.status = 'pending') DESC, jr.created_at DESC
     LIMIT 100`,
    [communityId]
  );
  return rows;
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

    // If the user also had a pending invitation to this community, mark it accepted
    await client.query(
      `UPDATE community_invitations
       SET status = 'accepted', accepted_at = NOW(), updated_at = NOW()
       WHERE community_id = $1 AND invited_user_id = $2 AND status = 'pending'`,
      [communityId, reqRow.user_id]
    );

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
      throw new AccessError(409, 'INVITATION_ALREADY_PENDING', 'An active invitation is already pending for this user.');
    }

    const { rows: [invitation] } = await client.query(
      `INSERT INTO community_invitations (community_id, inviter_id, invited_user_id, status)
       VALUES ($1, $2, $3, 'pending')
       RETURNING *`,
      [communityId, inviterId, invitedUserId]
    );

    return { invitation, community, invitedUser: targetUserRes.rows[0] };
  });
}

async function acceptInvitation(invitationId, recipientUserId) {
  return inTransaction(async (client) => {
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
    if (new Date(inv.expires_at) <= new Date()) {
      await client.query(
        `UPDATE community_invitations SET status = 'expired', updated_at = NOW() WHERE id = $1`,
        [invitationId]
      );
      throw new AccessError(410, 'INVITATION_EXPIRED', 'This invitation has expired.');
    }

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

    // Update recipient's notification metadata if present
    await client.query(
      `UPDATE notifications
       SET read = TRUE,
           metadata = COALESCE(metadata, '{}'::jsonb) || '{"invitationStatus":"accepted"}'::jsonb
       WHERE user_id = $1 AND type = 'community_invitation' AND reference_id = $2`,
      [recipientUserId, invitationId]
    );

    return { invitation: updated, community, added };
  });
}

async function declineInvitation(invitationId, recipientUserId) {
  return inTransaction(async (client) => {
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

    const { rows: [updated] } = await client.query(
      `UPDATE community_invitations
       SET status = 'declined', declined_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [invitationId]
    );

    await client.query(
      `UPDATE notifications
       SET read = TRUE,
           metadata = COALESCE(metadata, '{}'::jsonb) || '{"invitationStatus":"declined"}'::jsonb
       WHERE user_id = $1 AND type = 'community_invitation' AND reference_id = $2`,
      [recipientUserId, invitationId]
    );

    const commRes = await client.query(`SELECT id, name, slug FROM communities WHERE id = $1`, [inv.community_id]);
    return { invitation: updated, community: commRes.rows[0] };
  });
}

async function revokeInvitation(invitationId, actorId) {
  return inTransaction(async (client) => {
    const invRes = await client.query(
      `SELECT * FROM community_invitations WHERE id = $1 FOR UPDATE`,
      [invitationId]
    );
    const inv = invRes.rows[0];
    if (!inv) throw new AccessError(404, 'INVITATION_NOT_FOUND', 'Invitation not found.');

    const perm = await getUserCommunityRole(inv.community_id, actorId, client);
    if (Number(inv.inviter_id) !== Number(actorId) && !perm.isManager) {
      throw new AccessError(403, 'FORBIDDEN', 'You do not have permission to revoke this invitation.');
    }
    if (inv.status !== 'pending') {
      throw new AccessError(409, 'INVITATION_NOT_PENDING', `This invitation has already been ${inv.status}.`);
    }

    const { rows: [updated] } = await client.query(
      `UPDATE community_invitations
       SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [invitationId]
    );

    await client.query(
      `UPDATE notifications
       SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"invitationStatus":"revoked"}'::jsonb
       WHERE user_id = $1 AND type = 'community_invitation' AND reference_id = $2`,
      [inv.invited_user_id, invitationId]
    );

    return { invitation: updated };
  });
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
  approveJoinRequest,
  rejectJoinRequest,
  listInvitableCommunities,
  createInvitation,
  acceptInvitation,
  declineInvitation,
  revokeInvitation,
  listMyInvitations,
};
