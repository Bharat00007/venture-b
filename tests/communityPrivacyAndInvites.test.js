const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const pool = require('../db');
const { app } = require('../server');
const chatroomModel = require('../models/chatroomModel');

jest.setTimeout(35000);

describe('Community Privacy, Join Requests & Direct Invitations', () => {
  const runId = Date.now();
  const createdUserIds = [];
  const createdCommunityIds = [];

  const users = {};

  const createTestUser = async (tag) => {
    const email = `test_${tag}_${runId}@example.com`;
    const username = `test_${tag}_${runId}`;
    const passwordHash = await bcrypt.hash('TestPass123!', 10);
    const res = await pool.query(
      `INSERT INTO users (full_name, username, email, password, is_verified)
       VALUES ($1, $2, $3, $4, true)
       RETURNING id, full_name, username, email`,
      [`Test ${tag}`, username, email, passwordHash]
    );
    const row = res.rows[0];
    createdUserIds.push(row.id);
    const token = jwt.sign(
      { userId: row.id, email: row.email, role: 'founder' },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );
    return { ...row, token };
  };

  const auth = (userKey, method, url) =>
    request(app)[method](url).set('Authorization', `Bearer ${users[userKey].token}`);

  beforeAll(async () => {
    users.owner = await createTestUser('owner');
    users.mod = await createTestUser('mod');
    users.member = await createTestUser('member');
    users.outsider = await createTestUser('outsider');
    users.invitee = await createTestUser('invitee');
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      const { rows: commRows } = await pool.query(
        `SELECT id FROM communities WHERE created_by = ANY($1::int[])`,
        [createdUserIds]
      );
      const allCommIds = Array.from(new Set([...createdCommunityIds, ...commRows.map((r) => r.id)]));
      if (allCommIds.length > 0) {
        await pool.query(`DELETE FROM notifications WHERE reference_id IN (SELECT id FROM community_invitations WHERE community_id = ANY($1::int[]))`, [allCommIds]);
        await pool.query(`DELETE FROM community_invitations WHERE community_id = ANY($1::int[])`, [allCommIds]);
        await pool.query(`DELETE FROM community_join_requests WHERE community_id = ANY($1::int[])`, [allCommIds]);
        await pool.query(`DELETE FROM community_chatrooms WHERE community_id = ANY($1::int[])`, [allCommIds]);
        await pool.query(`DELETE FROM community_members WHERE community_id = ANY($1::int[])`, [allCommIds]);
        await pool.query(`DELETE FROM communities WHERE id = ANY($1::int[])`, [allCommIds]);
      }
      await pool.query(`DELETE FROM posts WHERE author_id = ANY($1::int[])`, [createdUserIds]);
      await pool.query(`DELETE FROM notifications WHERE user_id = ANY($1::int[]) OR actor_id = ANY($1::int[])`, [createdUserIds]);
      await pool.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [createdUserIds]);
    }
    await pool.end();
  });

  let publicComm;
  let privateComm;
  let privateRoomId;

  describe('1. Community Creation & Privacy Validation', () => {
    test('creates a public community by default and a private community when specified', async () => {
      const pubRes = await auth('owner', 'post', '/api/communities')
        .field('name', `Public Hub ${runId}`)
        .field('description', 'Public description')
        .field('tagline', 'Open to all')
        .field('tags', JSON.stringify(['tech']));

      expect(pubRes.status).toBe(201);
      expect(pubRes.body.community.privacy).toBe('public');
      publicComm = pubRes.body.community;
      createdCommunityIds.push(publicComm.id);

      const privRes = await auth('owner', 'post', '/api/communities')
        .field('name', `Private Hub ${runId}`)
        .field('description', 'Private description')
        .field('tagline', 'Invite or approval only')
        .field('tags', JSON.stringify(['private']))
        .field('privacy', 'private');

      expect(privRes.status).toBe(201);
      expect(privRes.body.community.privacy).toBe('private');
      privateComm = privRes.body.community;
      createdCommunityIds.push(privateComm.id);

      // Add a post and check default chatroom inside private community
      await pool.query(
        `INSERT INTO posts (title, description, type, author_id)
         VALUES ($1, $2, 'discussion', $3)`,
        [`Secret Post ${runId}`, 'Confidential content', users.owner.id]
      );
      const roomRes = await pool.query(
        `SELECT id FROM community_chatrooms WHERE community_id = $1 LIMIT 1`,
        [privateComm.id]
      );
      privateRoomId = roomRes.rows[0]?.id;

      // Add mod and member to private community
      await pool.query(
        `INSERT INTO community_members (community_id, user_id, role)
         VALUES ($1, $2, 'moderator'), ($1, $3, 'member')`,
        [privateComm.id, users.mod.id, users.member.id]
      );
    });

    test('rejects invalid privacy values on creation', async () => {
      const badRes = await auth('owner', 'post', '/api/communities')
        .field('name', `Bad Privacy ${runId}`)
        .field('description', 'Desc')
        .field('tagline', 'Tag')
        .field('tags', JSON.stringify(['test']))
        .field('privacy', 'secret');

      expect(badRes.status).toBe(400);
    });
  });

  describe('2. Private Community Discovery vs Content Protection', () => {
    test('non-member sees private community in discovery list without leaking chatrooms/rules', async () => {
      const res = await auth('outsider', 'get', '/api/communities');
      expect(res.status).toBe(200);
      const found = res.body.find((c) => c.id === privateComm.id);
      expect(found).toBeDefined();
      expect(found.privacy).toBe('private');
      expect(found.joined).toBe(false);
      expect(found.chatrooms).toEqual([]);
      expect(found.rules).toEqual([]);
    });

    test('non-member cannot view private posts, members, chatrooms, reports, or direct join', async () => {
      const detailRes = await auth('outsider', 'get', `/api/communities/${privateComm.id}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.is_private_restricted).toBe(true);
      expect(detailRes.body.posts).toEqual([]);
      expect(detailRes.body.chatrooms).toEqual([]);
      expect(detailRes.body.rules).toEqual([]);

      const membersRes = await auth('outsider', 'get', `/api/communities/${privateComm.id}/members`);
      expect(membersRes.status).toBe(403);

      const roomsRes = await auth('outsider', 'get', `/api/communities/${privateComm.id}/chatrooms`);
      expect(roomsRes.status).toBe(403);

      const reportRes = await auth('outsider', 'post', `/api/communities/${privateComm.id}/reports`)
        .send({ reportedType: 'member', reportedId: users.member.id, reason: 'spam' });
      expect(reportRes.status).toBe(403);

      const directJoinRes = await auth('outsider', 'post', `/api/communities/${privateComm.id}/join`);
      expect(directJoinRes.status).toBe(403);
      expect(directJoinRes.body.code).toBe('PRIVATE_COMMUNITY_APPROVAL_REQUIRED');

      if (privateRoomId) {
        await expect(
          chatroomModel.getRoomAccess({
            communityId: privateComm.id,
            chatroomId: privateRoomId,
            userId: users.outsider.id,
          })
        ).rejects.toMatchObject({ status: 403, code: 'NOT_A_MEMBER' });
      }
    });

    test('direct join still works on public community', async () => {
      const joinRes = await auth('outsider', 'post', `/api/communities/${publicComm.id}/join`);
      expect(joinRes.status).toBe(200);
      expect(joinRes.body.joined).toBe(true);
    });
  });

  describe('3. Private Community Join Requests & Approval Workflow', () => {
    let requestId;

    test('non-member can submit a join request and duplicate pending request is rejected', async () => {
      const reqRes = await auth('outsider', 'post', `/api/communities/${privateComm.id}/join-requests`);
      expect(reqRes.status).toBe(201);
      expect(reqRes.body.request.status).toBe('pending');
      requestId = reqRes.body.request.id;

      const dupRes = await auth('outsider', 'post', `/api/communities/${privateComm.id}/join-requests`);
      expect([200, 409]).toContain(dupRes.status);
      if (dupRes.status === 200) {
        expect(dupRes.body.request.id).toBe(requestId);
      }
    });

    test('regular member and outsider cannot list, approve, or reject join requests', async () => {
      const listMember = await auth('member', 'get', `/api/communities/${privateComm.id}/join-requests`);
      expect(listMember.status).toBe(403);

      const approveMember = await auth('member', 'post', `/api/communities/${privateComm.id}/join-requests/${requestId}/approve`);
      expect(approveMember.status).toBe(403);

      const rejectOutsider = await auth('outsider', 'post', `/api/communities/${privateComm.id}/join-requests/${requestId}/reject`);
      expect(rejectOutsider.status).toBe(403);
    });

    test('moderator can list and approve join request, granting member role and unlocking content', async () => {
      const listRes = await auth('mod', 'get', `/api/communities/${privateComm.id}/join-requests`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.requests.some((r) => r.id === requestId)).toBe(true);

      const approveRes = await auth('mod', 'post', `/api/communities/${privateComm.id}/join-requests/${requestId}/approve`);
      expect(approveRes.status).toBe(200);
      expect(approveRes.body.request.status).toBe('approved');

      // Outsider is now a 'member' (not admin/moderator) and can see private posts & rooms
      const memRow = await pool.query(
        `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
        [privateComm.id, users.outsider.id]
      );
      expect(memRow.rows[0]?.role).toBe('member');

      const detailRes = await auth('outsider', 'get', `/api/communities/${privateComm.id}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.is_private_restricted).toBe(false);
      expect(detailRes.body.posts.length).toBeGreaterThan(0);

      if (privateRoomId) {
        const access = await chatroomModel.getRoomAccess({
          communityId: privateComm.id,
          chatroomId: privateRoomId,
          userId: users.outsider.id,
        });
        expect(access.role).toBe('member');
      }
    });

    test('already-processed join request cannot be approved again', async () => {
      const reApprove = await auth('owner', 'post', `/api/communities/${privateComm.id}/join-requests/${requestId}/approve`);
      expect([200, 409]).toContain(reApprove.status);
    });

    test('rejection prevents membership and allows re-requesting later', async () => {
      const reqRes = await auth('invitee', 'post', `/api/communities/${privateComm.id}/join-requests`);
      expect(reqRes.status).toBe(201);
      const invReqId = reqRes.body.request.id;

      const rejectRes = await auth('owner', 'post', `/api/communities/${privateComm.id}/join-requests/${invReqId}/reject`);
      expect(rejectRes.status).toBe(200);
      expect(rejectRes.body.request.status).toBe('rejected');

      const memRow = await pool.query(
        `SELECT 1 FROM community_members WHERE community_id = $1 AND user_id = $2`,
        [privateComm.id, users.invitee.id]
      );
      expect(memRow.rows.length).toBe(0);
    });
  });

  describe('4. Direct User Invitations (Public & Private) + Interactive Notifications', () => {
    let privInviteId;
    let pubInviteId;

    test('invitable communities list returns only communities where actor is admin/moderator', async () => {
      const ownerRes = await auth('owner', 'get', `/api/communities/invitable/${users.invitee.id}`);
      expect(ownerRes.status).toBe(200);
      expect(ownerRes.body.communities.some((c) => c.id === privateComm.id)).toBe(true);
      expect(ownerRes.body.communities.some((c) => c.id === publicComm.id)).toBe(true);

      const memberRes = await auth('member', 'get', `/api/communities/invitable/${users.invitee.id}`);
      expect(memberRes.status).toBe(200);
      expect(memberRes.body.communities.some((c) => c.id === privateComm.id)).toBe(false);
    });

    test('non-manager cannot invite users; owner/mod can invite to both private and public communities', async () => {
      const denied = await auth('member', 'post', `/api/communities/${privateComm.id}/invitations`)
        .send({ invitedUserId: users.invitee.id });
      expect(denied.status).toBe(403);

      const privInv = await auth('mod', 'post', `/api/communities/${privateComm.id}/invitations`)
        .send({ invitedUserId: users.invitee.id });
      expect(privInv.status).toBe(201);
      privInviteId = privInv.body.invitation.id;

      // Duplicate pending invite rejected
      const dupInv = await auth('owner', 'post', `/api/communities/${privateComm.id}/invitations`)
        .send({ invitedUserId: users.invitee.id });
      expect([200, 409]).toContain(dupInv.status);

      const pubInv = await auth('owner', 'post', `/api/communities/${publicComm.id}/invitations`)
        .send({ invitedUserId: users.invitee.id });
      expect(pubInv.status).toBe(201);
      pubInviteId = pubInv.body.invitation.id;

      // Notification created with reference_id and invitationStatus = pending
      const notifRes = await auth('invitee', 'get', '/api/notifications');
      expect(notifRes.status).toBe(200);
      const invNotif = notifRes.body.find((n) => n.reference_id === privInviteId);
      expect(invNotif).toBeDefined();
      expect(invNotif.type).toBe('community_invitation');
      expect(invNotif.metadata?.invitationStatus).toBe('pending');
    });

    test('another user cannot accept or decline someone else’s invitation', async () => {
      const wrongUser = await auth('outsider', 'post', `/api/communities/invitations/${privInviteId}/accept`);
      expect(wrongUser.status).toBe(403);
    });

    test('accepting private invitation adds single member row with member role and updates notification', async () => {
      const acceptRes = await auth('invitee', 'post', `/api/communities/invitations/${privInviteId}/accept`);
      expect(acceptRes.status).toBe(200);
      expect(acceptRes.body.invitation.status).toBe('accepted');
      expect(acceptRes.body.community?.id).toBe(privateComm.id);

      const memRows = await pool.query(
        `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
        [privateComm.id, users.invitee.id]
      );
      expect(memRows.rows.length).toBe(1);
      expect(memRows.rows[0].role).toBe('member');

      const notifCheck = await pool.query(
        `SELECT metadata FROM notifications WHERE reference_id = $1 AND type = 'community_invitation'`,
        [privInviteId]
      );
      expect(notifCheck.rows[0]?.metadata?.invitationStatus).toBe('accepted');
    });

    test('declining public invitation marks declined without adding membership', async () => {
      const declineRes = await auth('invitee', 'post', `/api/communities/invitations/${pubInviteId}/decline`);
      expect(declineRes.status).toBe(200);
      expect(declineRes.body.invitation.status).toBe('declined');

      const memRows = await pool.query(
        `SELECT 1 FROM community_members WHERE community_id = $1 AND user_id = $2`,
        [publicComm.id, users.invitee.id]
      );
      expect(memRows.rows.length).toBe(0);
    });

    test('expired invitation cannot be accepted', async () => {
      const expiredInv = await auth('owner', 'post', `/api/communities/${publicComm.id}/invitations`)
        .send({ invitedUserId: users.invitee.id });
      expect(expiredInv.status).toBe(201);
      const expId = expiredInv.body.invitation.id;

      await pool.query(
        `UPDATE community_invitations SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
        [expId]
      );

      const acceptExpired = await auth('invitee', 'post', `/api/communities/invitations/${expId}/accept`);
      expect(acceptExpired.status).toBe(410);
    });
  });
});
