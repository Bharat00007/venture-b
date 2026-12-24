const { generateUniqueSlug, resolveCommunity } = require('../utilities/slugUtils');
const fs = require('fs');
const path = require('path');
const communityModel = require('../models/communityModel');
const pool = require('../db');
const uploadToR2 = require('../utilities/uploadFilesToR2');
const chatroomModel = require('../models/chatroomModel');
const chatroomArchiveModel = require('../models/chatroomArchiveModel');
const chatroomCleanup = require('../jobs/chatroomCleanup');
const chatEvents = require('../socket/chatEvents');
const membershipModel = require('../models/membershipModel');
const communityAccessModel = require('../models/communityAccessModel');
const socketManager = require('../socket/socketManager');
const { inTransaction } = require('../utilities/transaction');
const { searchMentionable } = require('../utilities/mentions');

function sendAccessError(res, err, fallbackMsg) {
  if (err instanceof communityAccessModel.AccessError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error(fallbackMsg, err);
  return res.status(500).json({ error: fallbackMsg });
}

async function createAndEmitNotification({ userId, actorId, type, text, link, referenceId = null, metadata = null }) {
  try {
    const { rows: [inserted] } = await pool.query(
      `INSERT INTO notifications (user_id, actor_id, type, text, link, read, timestamp, reference_id, metadata)
       VALUES ($1, $2, $3, $4, $5, FALSE, NOW(), $6, $7)
       RETURNING *`,
      [userId, actorId, type, text, link, referenceId, metadata ? JSON.stringify(metadata) : null]
    );
    const { rows: [actorRow] } = await pool.query(
      `SELECT id, COALESCE(NULLIF(full_name, ''), username) AS name, avatar_url FROM users WHERE id = $1`,
      [actorId]
    );
    socketManager.sendNotificationToUser(String(userId), {
      id: inserted.id,
      type: inserted.type,
      text: inserted.text,
      link: inserted.link,
      reference_id: inserted.reference_id,
      metadata: inserted.metadata,
      read: false,
      timestamp: inserted.timestamp,
      actor: {
        id: actorRow?.id || actorId,
        name: actorRow?.name || 'Someone',
        avatar: actorRow?.avatar_url || null,
      },
    });
  } catch (err) {
    console.error('Failed to create/emit notification:', err);
  }
}

const NOT_FOUND = { error: 'Community not found', code: 'COMMUNITY_NOT_FOUND' };

/** ?status=&limit=&offset= of a list. Unknown values fall back to the first page of everything. */
function readPage(query, statuses) {
  const whole = (value, fallback, max) => (/^\d{1,6}$/.test(String(value ?? '')) ? Math.min(Number(value), max) : fallback);
  return {
    status: statuses.includes(query.status) ? query.status : null,
    limit: Math.max(whole(query.limit, 20, 100), 1),
    offset: whole(query.offset, 0, 100000),
  };
}

/** The community of the request when the user manages it. Otherwise answers the request and resolves to null. */
async function requireManager(req, res, message) {
  const comm = await resolveCommunity(req.params.id);
  if (!comm) {
    res.status(404).json(NOT_FOUND);
    return null;
  }
  const { isManager } = await communityAccessModel.getUserCommunityRole(comm.id, req.user.userId);
  if (!isManager) {
    res.status(403).json({ error: message, code: 'FORBIDDEN' });
    return null;
  }
  return comm;
}

/** The id from the URL, or null when it cannot be one. */
const readId = (value) => (/^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647 ? Number(value) : null);

const MAX_RULES = 50;
const MAX_RULE_LENGTH = 500;

/** Parses the JSON-encoded rules list sent by the About editor. Returns null when malformed. */
function parseRules(rawRules) {
  let rules = rawRules;
  if (typeof rules === 'string') {
    try {
      rules = JSON.parse(rules);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rules) || rules.some((rule) => typeof rule !== 'string')) return null;
  return rules.map((rule) => rule.trim()).filter(Boolean);
}

function sendChatError(res, err, context) {
  if (err instanceof chatroomModel.ChatError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error(`${context}:`, err);
  return res.status(500).json({ error: 'Internal server error' });
}

/** Ends a user's live chat subscriptions once they are no longer a member. */
async function endChatAccess(userId, communityId) {
  const rooms = await chatroomModel.listRooms(communityId);
  await chatEvents.evictFromCommunity(userId, communityId, rooms.map((room) => room.id));
}

/** Follows up on a membership that has just been deleted. */
async function endMembership(userId, communityId) {
  try {
    await endChatAccess(userId, communityId);
    await chatEvents.emitToCommunity(communityId, 'memberLeft', { userId: String(userId) });
  } catch (err) {
    console.error('Error announcing the end of a membership:', err);
  }
}

async function broadcastRooms(communityId) {
  const chatrooms = await chatroomModel.listRooms(communityId);
  await chatEvents.emitToCommunity(communityId, 'chatroomsUpdated', { chatrooms });
}

async function isCommunityAdmin(communityId, userId) {
  const comm = await resolveCommunity(communityId);
  if (!comm) return false;
  const result = await pool.query(
    `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
    [comm.id, userId]
  );
  return result.rows.length > 0 && result.rows[0].role === 'admin';
}

async function isCommunityOwner(communityId, userId) {
  const comm = await resolveCommunity(communityId);
  if (!comm) return false;
  return comm.created_by === userId;
}


exports.createCommunity = async (req, res) => {
  console.log('🟢 createCommunity controller triggered');
  try {
    const { name, description, tagline, tags, privacy: rawPrivacy } = req.body;
    const created_by = req.user.userId;
    let parsedTags;

    const privacy = rawPrivacy === undefined || rawPrivacy === '' ? 'public' : String(rawPrivacy).trim().toLowerCase();
    if (!['public', 'private'].includes(privacy)) {
      return res.status(400).json({ error: 'Invalid community privacy. Must be public or private.' });
    }

    if (!name || !description || !req.body.tags) {
      console.warn('Missing required fields:', { name, description, tags: req.body.tags });
      return res.status(400).json({ error: 'Missing required fields' });
    }

    try {
      parsedTags = JSON.parse(tags);
      console.log('Parsed tags:', parsedTags);
    } catch (parseErr) {
      console.error('Error parsing tags:', req.body.tags, parseErr);
      return res.status(400).json({ error: 'Invalid format for tags. Must be a JSON stringified array.' });
    }


    // Step 1: Insert community WITH default chatrooms and privacy
    const defaultChatrooms = ['general', 'announcements'];
    const slug = await generateUniqueSlug(name);
    const insertQuery = `
      INSERT INTO communities (name, description, tagline, created_by, tags, chatrooms, slug, privacy)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *
    `;
    const insertValues = [name, description, tagline, created_by, parsedTags, defaultChatrooms, slug, privacy];
    // The creator's membership is part of creating the community, so neither can exist without the other
    const communityId = await inTransaction(async (client) => {
      const { rows: [{ id }] } = await client.query(insertQuery, insertValues);
      await chatroomModel.insertDefaultRooms(client, id, created_by);
      await membershipModel.addMember(id, created_by, client);
      return id;
    });

    // Step 2: Upload files using communityId
    const bannerFile = req.files?.banner?.[0];
    const logoFile = req.files?.logo?.[0];

    let banner_url = null;
    let logo_url = null;
    let imagesFailed = false;

    // The community exists by now. Without its images it is still usable, and they can be added later.
    try {
      if (bannerFile) {
        const bannerExt = path.extname(bannerFile.originalname);
        const bannerKey = `banners/${communityId}${bannerExt}`;
        const bannerTempPath = path.join(__dirname, '..', 'banners', `${communityId}${bannerExt}`);
        fs.mkdirSync(path.dirname(bannerTempPath), { recursive: true });
        fs.writeFileSync(bannerTempPath, bannerFile.buffer);
        await uploadToR2(bannerTempPath, bannerKey, bannerFile.mimetype);
        banner_url = uploadToR2.getR2PublicUrl(bannerKey);
        console.log('Banner uploaded:', banner_url);
      }

      if (logoFile) {
        const logoExt = path.extname(logoFile.originalname);
        const logoKey = `logos/${communityId}${logoExt}`;
        const logoTempPath = path.join(__dirname, '..', 'logos', `${communityId}${logoExt}`);
        fs.mkdirSync(path.dirname(logoTempPath), { recursive: true });
        fs.writeFileSync(logoTempPath, logoFile.buffer);
        await uploadToR2(logoTempPath, logoKey, logoFile.mimetype);
        logo_url = uploadToR2.getR2PublicUrl(logoKey);
        console.log('Logo uploaded:', logo_url);
      }
    } catch (err) {
      console.error('Community image upload failed:', err);
      imagesFailed = true;
    }

    // Step 3: Update the community record with logo_url and banner_url
    if (banner_url || logo_url) {
      const updateQuery = `
        UPDATE communities
        SET banner_url = COALESCE($1, banner_url),
            logo_url = COALESCE($2, logo_url)
        WHERE id = $3
        RETURNING *
      `;
      const updateValues = [banner_url, logo_url, communityId];
      await pool.query(updateQuery, updateValues);
    }


    const result = await communityModel.getCommunityById(communityId, created_by);
    res.status(201).json({ community: result, imagesFailed });
  } catch (err) {
    console.error('❌ Create Community Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// Chat rooms. Routes run isCommunityMember first, which sets req.communityId and req.memberRole.
exports.getChatrooms = async (req, res) => {
  try {
    const chatrooms = await chatroomModel.listRooms(req.communityId);
    res.json({ chatrooms, maxChatrooms: chatroomModel.MAX_CHATROOMS, role: req.memberRole });
  } catch (err) {
    sendChatError(res, err, 'Error fetching chatrooms');
  }
};

exports.addChatroom = async (req, res) => {
  try {
    if (!chatroomModel.isModeratorRole(req.memberRole)) {
      return res.status(403).json({ error: 'Only admins and moderators can create chat rooms.' });
    }
    const chatroom = await chatroomModel.createRoom({
      communityId: req.communityId,
      name: req.body?.chatroomName,
      messagingPermission: req.body?.messagingPermission,
      createdBy: req.user.userId,
    });
    await broadcastRooms(req.communityId);
    res.status(201).json({ chatroom });
  } catch (err) {
    sendChatError(res, err, 'Error adding chatroom');
  }
};

const ARCHIVE_WAIT_MS = 20000;

/** Closes the room at once, and answers when it has been backed up as well. */
exports.deleteChatroom = async (req, res) => {
  try {
    if (!chatroomModel.isModeratorRole(req.memberRole)) {
      return res.status(403).json({ error: 'Only admins and moderators can delete chat rooms.' });
    }
    const { room, deletionId } = await chatroomModel.deleteRoom({
      communityId: req.communityId,
      chatroomId: req.params.chatroomId,
      deletedBy: req.user.userId,
    });
    await chatEvents.closeChatroom(room.id);
    await broadcastRooms(req.communityId);

    // Goes on in the background if it takes long, and the cleanup job repeats it if it fails
    let timer;
    await Promise.race([
      chatroomArchiveModel.processDeletion(deletionId),
      new Promise((resolve) => { timer = setTimeout(resolve, ARCHIVE_WAIT_MS); }),
    ]);
    clearTimeout(timer);

    const deletedRooms = await chatroomArchiveModel.listDeletedRooms(req.communityId);
    const deletedChatroom = deletedRooms.find(({ id }) => id === room.id) ?? null;
    const archived = deletedChatroom?.archiveStatus === 'verified';
    res.json({
      message: archived
        ? 'Chat room deleted and backed up.'
        : 'The chat room is closed, but its backup is not complete yet. This is retried automatically, and nothing is deleted permanently before the backup succeeds.',
      archived,
      chatroom: room,
      deletedChatroom,
    });
  } catch (err) {
    sendChatError(res, err, 'Error deleting chatroom');
  }
};

/** Deleted rooms that can still be restored, for the people who can delete rooms. */
exports.getDeletedChatrooms = async (req, res) => {
  try {
    if (!chatroomModel.isModeratorRole(req.memberRole)) {
      return res.status(403).json({ error: 'Only admins and moderators can see deleted chat rooms.' });
    }
    res.json({
      deletedChatrooms: await chatroomArchiveModel.listDeletedRooms(req.communityId),
      retentionDays: chatroomArchiveModel.getRetentionDays(),
      canRestore: req.memberRole === 'admin',
    });
  } catch (err) {
    sendChatError(res, err, 'Error fetching deleted chatrooms');
  }
};

exports.restoreChatroom = async (req, res) => {
  try {
    if (req.memberRole !== 'admin') {
      return res.status(403).json({ error: 'Only the owner and admins can restore chat rooms.' });
    }
    const { room, deletionId } = await chatroomArchiveModel.restoreRoom({
      communityId: req.communityId,
      chatroomId: req.params.chatroomId,
      restoredBy: req.user.userId,
    });
    await chatEvents.closeChatroom(room.id); // no subscription from before the deletion may come back to life
    await broadcastRooms(req.communityId);
    res.json({ message: 'Chat room restored', chatroom: room });
    chatroomArchiveModel.processDeletion(deletionId); // removes the archive, and handles its own errors
  } catch (err) {
    sendChatError(res, err, 'Error restoring chatroom');
  }
};

// Older history for one room. ?beforeTimestamp=&beforeId= identify the oldest message already loaded.
exports.getChatroomMessages = async (req, res) => {
  try {
    const { beforeTimestamp, beforeId } = req.query;
    const before = beforeTimestamp && beforeId
      ? { timestamp: new Date(String(beforeTimestamp)), id: String(beforeId) }
      : null;
    if (before && Number.isNaN(before.timestamp.getTime())) {
      return res.status(400).json({ error: 'Invalid beforeTimestamp' });
    }
    const { room } = await chatroomModel.getRoomAccess({
      communityId: req.communityId,
      chatroomId: req.params.chatroomId,
      userId: req.user.userId,
    });
    res.json(await chatroomModel.listMessages(room.id, { before }));
  } catch (err) {
    sendChatError(res, err, 'Error fetching chatroom messages');
  }
};

exports.getAllCommunities = async (req, res) => {
    try {
      // console.log('🟢 getAllCommunities controller triggered for user' , req.user);
      const communities = await communityModel.getAllCommunities(req.user.userId);
      // console.log('Fetched communities:', communities);
      res.json(communities);
    } catch (err) {
      console.error('Error fetching communities:', err);
      res.status(500).json({ error: 'Failed to fetch communities' });
    }
};

exports.getCommunitiesForUser = async (req, res) => {
  try {
    const userId = readId(req.params.userId);
    if (!userId) return res.json([]);
    const communities = await communityModel.getJoinedCommunitiesForUser(userId, req.user.userId);
    if (!communities) return res.status(404).json({ error: 'No communities found for this user' });
    res.json(communities);
  } catch (err) {
    console.error('❌ Error fetching communities for user:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const OWNER_CANNOT_LEAVE = {
  code: 'OWNER_CANNOT_LEAVE',
  error: 'You own this community, so you cannot leave it. Ownership cannot be transferred at the moment.',
};

/** Joins the signed-in user to a public community. Safe to repeat. */
exports.joinCommunity = async (req, res) => {
  try {
    const community = await resolveCommunity(req.params.id);
    if (!community) return res.status(404).json(NOT_FOUND);

    const added = await communityAccessModel.joinPublicCommunity(community.id, req.user.userId);
    const membership = await membershipModel.getMembership(community.id, req.user.userId);
    res.json({ message: 'Joined the community', ...membership });
    if (added) chatEvents.emitToCommunity(community.id, 'memberJoined', { member: membership.member });
  } catch (err) {
    sendAccessError(res, err, 'Could not join the community. Please try again.');
  }
};

/** Ends the signed-in user's own membership. Owners have to stay. */
exports.leaveCommunity = async (req, res) => {
  try {
    const { userId } = req.user;
    const community = await resolveCommunity(req.params.id);
    if (!community) return res.status(404).json(NOT_FOUND);
    if (community.created_by === userId) return res.status(409).json(OWNER_CANNOT_LEAVE);

    if (await membershipModel.removeMember(community.id, userId)) await endMembership(userId, community.id);
    res.json({ message: 'Left the community', ...await membershipModel.getMembership(community.id, userId) });
  } catch (err) {
    console.error('Error leaving community:', err);
    res.status(500).json({ error: 'Could not leave the community. Please try again.' });
  }
};

/**
 * Kept for browser tabs that still run the previous version, where a "Joined" button
 * called this. It joins, but unlike before it never removes a member.
 */
exports.toggleCommunityJoinStatus = async (req, res, next) => {
  try {
    const community = await communityModel.getCommunityById(req.params.id, req.user.userId);
    if (community?.joined) return res.status(409).json({ error: 'You are already a member. Reload the page to see more options.' });
    return exports.joinCommunity(req, res);
  } catch (err) {
    return next(err);
  }
};

/** Members to mention in this community's chat: ?q=bhar. Runs after isCommunityMember. */
exports.searchMembersForMention = async (req, res) => {
  try {
    res.json(await searchMentionable(req.query.q, req.communityId));
  } catch (err) {
    console.error('Error searching members for mentions:', err);
    res.status(500).json({ error: 'Failed to search members' });
  }
};

exports.getCommunityById = async (req, res) => {
  try {
    const community = await communityModel.getCommunityById(req.params.id, req.user.userId);
    if (!community) return res.status(404).json(NOT_FOUND);

    const restricted = communityModel.isRestrictedFor(community, req.user.userId);
    const posts = await communityModel.getCommunityPosts(community, req.user.userId, { isMember: !restricted });
    if (restricted) return res.json({ ...communityModel.toPreview(community), posts });

    res.json({ ...community, posts, privacy: community.privacy || 'public', is_private_restricted: false });
  } catch (err) {
    console.error('Error fetching community:', err);
    res.status(500).json({ error: 'Failed to fetch community' });
  }
};

exports.updateCommunityRules = async (req, res) => {
  try {
    // Same roles the About editor is shown to.
    if (!chatroomModel.isModeratorRole(req.memberRole)) {
      return res.status(403).json({ error: 'Only admins and moderators can edit community rules.' });
    }

    const rules = parseRules(req.body?.rules);
    if (!rules) {
      return res.status(400).json({ error: 'Rules must be a list of text entries.' });
    }
    if (rules.length > MAX_RULES || rules.some((rule) => rule.length > MAX_RULE_LENGTH)) {
      return res.status(400).json({ error: `Use at most ${MAX_RULES} rules of up to ${MAX_RULE_LENGTH} characters each.` });
    }

    const { rows } = await pool.query(
      `UPDATE communities SET rules = $1 WHERE id = $2 RETURNING rules`,
      [JSON.stringify(rules), req.communityId]
    );
    if (!rows.length) return res.status(404).json(NOT_FOUND);
    res.json({ message: 'Community Rules updated', rules: rows[0].rules });
  } catch (err) {
    console.error('Error updating community rules:', err);
    res.status(500).json({ error: 'Failed to update community rules' });
  }
};

exports.deleteCommunity = async (req, res) => {
  console.log('🟢 deleteCommunity controller triggered');
  try {
    const community = await communityModel.getCommunityById(req.params.id, req.user.userId);
    if (!community) return res.status(404).json(NOT_FOUND);
    const communityId = community.id;
    if (!community) return res.status(404).json(NOT_FOUND);
    // Deleting a community also deletes its chat history, so only its creator or an admin may do it.
    if (community.created_by !== req.user.userId && community.current_user_role !== 'admin') {
      return res.status(403).json({ error: 'Only community admins can delete this community.' });
    }
    console.log('About to delete community with ID:', communityId);

    // Delete from child tables first to avoid FK constraint errors=
    await pool.query('DELETE FROM community_members WHERE community_id = $1', [communityId]);
    await pool.query('DELETE FROM community_user_settings WHERE community_id = $1', [communityId]);
    await pool.query('DELETE FROM community_reports WHERE community_id = $1', [communityId]);
    // If you have posts/comments linked to community, delete those too
    // await pool.query('DELETE FROM posts WHERE community_id = $1', [communityId]);
    // await pool.query('DELETE FROM comments WHERE post_id IN (SELECT id FROM posts WHERE community_id = $1)', [communityId]);

    await communityModel.deleteCommunity(communityId);
    console.log('Community deleted successfully');
    res.json({ message: 'Community deleted' });
    chatroomCleanup.runInBackground(); // the archives of its deleted rooms go too
  } catch (err) {
    console.error('❌ Delete Community Error:', err);
    res.status(500).json({ error: 'Failed to delete the community.' });
  }
};

exports.getCommunityMembers = async (req, res) => {
  try {
    const comm = await resolveCommunity(req.params.id);
    if (!comm) return res.status(404).json(NOT_FOUND);
    const communityId = comm.id;

    const result = await pool.query(
      `SELECT u.id, u.username AS name, u.avatar_url AS avatar, 'offline' AS status, cm.role, cm.joined_at
       FROM community_members cm
       JOIN users u ON cm.user_id = u.id
       WHERE cm.community_id = $1`,
      [communityId]
    );

    // The list itself tells whether the user is a member, which saves asking for it separately
    if ((comm.privacy || 'public') === 'private') {
      const userId = Number(req.user.userId);
      const isMember = Number(comm.created_by) === userId || result.rows.some(row => Number(row.id) === userId);
      if (!isMember) {
        return res.status(403).json({ error: 'You must be a member of this private community to view its members.', code: 'MEMBERS_ONLY' });
      }
    }
    const members = result.rows.map(row => ({
      id: row.id,
      name: row.name,
      avatar: row.avatar,
      role: row.role,
      status: row.status || 'offline',
      joinDate: row.joined_at,
    }));
    console.log(`Fetched ${members.length} members for community ${communityId}`);
    res.json(members);
  } catch (err) {
    console.error('Error fetching community members:', err);
    res.status(500).json({ error: 'Failed to fetch members' });
  }
};

// Remove a member from a community (admin only)
exports.removeCommunityMember = async (req, res) => {
  const comm = await resolveCommunity(req.params.id);
  if (!comm) return res.status(404).json(NOT_FOUND);
  const communityId = comm.id;
  const userId = req.params.userId;
  const actingUserId = req.user.userId;
  try {
    // Check if acting user is admin of the community
    const adminCheck = await pool.query(
      `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [communityId, actingUserId]
    );
    if (!adminCheck.rows.length || adminCheck.rows[0].role !== 'admin') {
      return res.status(403).json({ error: 'Only admin can remove members.' });
    }
    // Prevent removing admin
    const targetCheck = await pool.query(
      `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [communityId, userId]
    );
    if (!targetCheck.rows.length || targetCheck.rows[0].role === 'admin') {
      return res.status(400).json({ error: 'Cannot remove admin.' });
    }
    if (String(comm.created_by) === String(userId)) {
      return res.status(400).json({ error: 'Cannot remove the owner of the community.' });
    }
    if (await membershipModel.removeMember(communityId, userId)) await endMembership(userId, communityId);
    res.json({ message: 'Member removed.' });
  } catch (err) {
    console.error('Error removing member:', err);
    res.status(500).json({ error: 'Failed to remove member.' });
  }
};

// Promote a member to moderator (admin only)
exports.promoteToModerator = async (req, res) => {
  const comm = await resolveCommunity(req.params.id);
  if (!comm) return res.status(404).json(NOT_FOUND);
  const communityId = comm.id;
  const userId = req.params.userId;
  const actingUserId = req.user.userId;

  console.log('Promote to moderator:', { communityId, userId, actingUserId });

  try {
    // Check if acting user is admin of the community
    const adminCheck = await pool.query(
      `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [communityId, actingUserId]
    );
    console.log('Admin check result:', adminCheck.rows);
    if (!adminCheck.rows.length || adminCheck.rows[0].role !== 'admin') {
      return res.status(403).json({ error: 'Only admin can promote members.' });
    }
    console.log('Admin check passed');

    // Only promote members (not admin or already moderator)
    const targetCheck = await pool.query(
      `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [communityId, userId]
    );
    if (!targetCheck.rows.length || targetCheck.rows[0].role !== 'member') {
      return res.status(400).json({ error: 'Can only promote members.' });
    }
    console.log('Target check passed');

    // Promote to moderator
    await pool.query(
      `UPDATE community_members SET role = 'moderator' WHERE community_id = $1 AND user_id = $2`,
      [communityId, userId]
    );
    await chatEvents.emitToCommunity(communityId, 'memberRoleChanged', { userId: String(userId), role: 'moderator' });
    res.json({ message: 'Member promoted to moderator.' });
  } catch (err) {
    console.error('Error promoting member:', err);
    res.status(500).json({ error: 'Failed to promote member.' });
  }
};

// Demote a moderator to member (admin only)
exports.demoteToMember = async (req, res) => {
  const comm = await resolveCommunity(req.params.id);
  if (!comm) return res.status(404).json(NOT_FOUND);
  const communityId = comm.id;
  const userId = req.params.userId;
  const actingUserId = req.user.userId;
  try {
    // Check if acting user is admin of the community
    const adminCheck = await pool.query(
      `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [communityId, actingUserId]
    );
    if (!adminCheck.rows.length || adminCheck.rows[0].role !== 'admin') {
      return res.status(403).json({ error: 'Only admin can demote members.' });
    }
    // Only demote moderators (not admin or already member)
    const targetCheck = await pool.query(
      `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
      [communityId, userId]
    );
    if (!targetCheck.rows.length || targetCheck.rows[0].role !== 'moderator') {
      return res.status(400).json({ error: 'Can only demote moderators.' });
    }
    // Demote to member
    await pool.query(
      `UPDATE community_members SET role = 'member' WHERE community_id = $1 AND user_id = $2`,
      [communityId, userId]
    );
    await chatEvents.emitToCommunity(communityId, 'memberRoleChanged', { userId: String(userId), role: 'member' });
    res.json({ message: 'Moderator demoted to member.' });
  } catch (err) {
    console.error('Error demoting member:', err);
    res.status(500).json({ error: 'Failed to demote member.' });
  }
};

// Report a message or member
exports.createReport = async (req, res) => {
  const comm = await resolveCommunity(req.params.id);
  if (!comm) return res.status(404).json(NOT_FOUND);
  const communityId = comm.id;
  const { reportedType, reportedId, reason } = req.body;
  const userId = req.user.userId;
  if (!['message', 'member'].includes(reportedType)) return res.status(400).json({ error: 'Invalid type' });

  // Only allow members/moderators to report
  const roleRes = await pool.query(
    `SELECT role FROM community_members WHERE community_id=$1 AND user_id=$2`,
    [communityId, userId]
  );
  const role = roleRes.rows[0]?.role;
  if (!role || role === 'admin') return res.status(403).json({ error: 'Admins cannot report' });

  // Who is reported decides who gets the moderation emails, so it is looked up here and never taken from the request
  const target = await pool.query(
    reportedType === 'message'
      ? 'SELECT sender_id AS user_id FROM community_messages WHERE community_id = $1 AND id = $2'
      : 'SELECT user_id FROM community_members WHERE community_id = $1 AND user_id::text = $2',
    [communityId, String(reportedId)]
  );
  if (!target.rows.length) return res.status(404).json({ error: 'The reported message or member was not found' });

  // Prevent duplicate report by same user
  const exists = await pool.query(
    `SELECT * FROM community_reports WHERE community_id=$1 AND reported_type=$2 AND reported_id=$3 AND reported_by=$4 AND status='open'`,
    [communityId, reportedType, reportedId, userId]
  );
  if (exists.rows.length) return res.status(400).json({ error: 'Already reported' });

  const result = await pool.query(
    `INSERT INTO community_reports (community_id, reported_type, reported_id, reported_by, reason, reported_user_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [communityId, reportedType, reportedId, userId, reason || '', target.rows[0].user_id]
  );
  res.json(result.rows[0]);
};

// Get all open reports for a community (admin/moderator only)
exports.getReports = async (req, res) => {
  const comm = await resolveCommunity(req.params.id);
  if (!comm) return res.status(404).json(NOT_FOUND);
  const communityId = comm.id;
  const userId = req.user.userId;
  const roleRes = await pool.query(
    `SELECT role FROM community_members WHERE community_id=$1 AND user_id=$2`,
    [communityId, userId]
  );
  const role = roleRes.rows[0]?.role;
  if (!role || (role !== 'admin' && role !== 'moderator')) return res.status(403).json({ error: 'Forbidden' });

  const result = await pool.query(
    `SELECT * FROM community_reports WHERE community_id=$1 AND status='open' ORDER BY created_at DESC`,
    [communityId]
  );
  res.json(result.rows);
};

/** Closes a report that is still open. Returns nothing when it is not, so that each report sends one email at most. */
const closeReport = async (communityId, reportId, status, userId) => (await pool.query(
  `UPDATE community_reports SET status = $1, resolved_by = $2, resolved_at = NOW()
   WHERE id = $3 AND community_id = $4 AND status = 'open'
   RETURNING reported_user_id`,
  [status, userId, reportId, communityId]
)).rows[0];

/** The report is closed by now, so a mail server that fails must not turn the answer into an error. */
const emailReportedUser = async (reportedUserId, send) => {
  if (!reportedUserId) return;
  try {
    const { rows } = await pool.query('SELECT email FROM users WHERE id = $1', [reportedUserId]);
    if (rows[0]?.email) await send(rows[0].email);
  } catch (err) {
    console.error('Failed to email the reported user:', err);
  }
};

// Resolve a report (admin/moderator only)
exports.resolveReport = async (req, res) => {
  const comm = await resolveCommunity(req.params.id);
  if (!comm) return res.status(404).json(NOT_FOUND);
  const communityId = comm.id;
  const { reportId } = req.params;
  const userId = req.user.userId;
  const roleRes = await pool.query(
    `SELECT role FROM community_members WHERE community_id=$1 AND user_id=$2`,
    [communityId, userId]
  );
  const role = roleRes.rows[0]?.role;
  if (!role || (role !== 'admin' && role !== 'moderator')) return res.status(403).json({ error: 'Forbidden' });

  const report = await closeReport(communityId, reportId, 'resolved', userId);
  if (!report) return res.status(409).json({ error: 'This report is no longer open' });

  const { buildFrontendUrl } = require('../utilities/envConfig');
  const { sendReportWarningEmail } = require('../utilities/emailUtils');
  await emailReportedUser(report.reported_user_id, (email) => sendReportWarningEmail(
    email,
    buildFrontendUrl(`/profile/${report.reported_user_id}`),
    buildFrontendUrl(`/community/${communityId}`)
  ));
  res.json({ success: true });
};

// Revoke (delete) a report (reporter only)
exports.revokeReport = async (req, res) => {
  const comm = await resolveCommunity(req.params.id);
  if (!comm) return res.status(404).json(NOT_FOUND);
  const communityId = comm.id;
  const { reportId } = req.params;
  const userId = req.user.userId;

  const reportRes = await pool.query(
    `SELECT reported_by FROM community_reports WHERE id=$1 AND community_id=$2`,
    [reportId, communityId]
  );
  const reportCreatorId = reportRes.rows[0]?.reported_by;

  // Check if user is admin in this community
  const roleRes = await pool.query(
    `SELECT role FROM community_members WHERE community_id=$1 AND user_id=$2`,
    [communityId, userId]
  );
  const role = roleRes.rows[0]?.role;

  // Only allow if user is admin or the report creator
  if (role === 'admin' || userId === reportCreatorId) {
    const report = await closeReport(communityId, reportId, 'revoked', userId);
    if (!report) return res.status(409).json({ error: 'This report is no longer open' });

    const { buildFrontendUrl } = require('../utilities/envConfig');
    const { sendReportApologyEmail } = require('../utilities/emailUtils');
    await emailReportedUser(report.reported_user_id, (email) => (
      sendReportApologyEmail(email, buildFrontendUrl(`/community/${communityId}`))
    ));
    return res.json({ success: true });
  } else {
    return res.status(403).json({ error: 'Forbidden' });
  }
};

// Warn a user (admin only)
exports.warnUser = async (req, res) => {
  const { communityId } = req;
  const { userId } = req.params;
  try {
    if (req.memberRole !== 'admin') {
      return res.status(403).json({ error: 'Only admin can warn members.' });
    }
    const { rows } = await pool.query(
      `SELECT u.email FROM community_members cm JOIN users u ON u.id = cm.user_id
       WHERE cm.community_id = $1 AND cm.user_id::text = $2`,
      [communityId, userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Member not found.' });

    // Send warning email
    const { email } = rows[0];
    const { buildFrontendUrl } = require('../utilities/envConfig');
    const linkToCommunityDetails = buildFrontendUrl(`/community/${communityId}`);
    const linkToReportedUserProfile = buildFrontendUrl(`/profile/${userId}`);
    if (email) {
      const { sendReportWarningEmail } = require('../utilities/emailUtils');
      await sendReportWarningEmail(email, linkToReportedUserProfile, linkToCommunityDetails);
    }
    res.json({ message: 'User warned.' });
  } catch (err) {
    console.error('Error warning user:', err);
    res.status(500).json({ error: 'Failed to warn user.' });
  }
};

// Get per-user, per-community settings
exports.getUserSettings = async (req, res) => {
  const { communityId } = req;
  const { userId } = req.params;
  if (userId !== String(req.user.userId)) {
    return res.status(403).json({ error: 'You can only view your own settings.' });
  }
  try {
    const result = await pool.query(
      'SELECT * FROM community_user_settings WHERE community_id=$1 AND user_id=$2',
      [communityId, userId]
    );

    if (!result.rows.length) {
      console.log('No settings found for communityId:', communityId, 'userId:', userId);
      return res.json({
        community_id: communityId,
        user_id: userId,
        all_messages: true,
        mentions: true,
        reactions: true,
        announcements: true
      });
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch settings' });
  }
};

// Save per-user, per-community settings
exports.saveUserSettings = async (req, res) => {
  const { communityId } = req;
  const { userId } = req.params;
  if (userId !== String(req.user.userId)) {
    return res.status(403).json({ error: 'You can only change your own settings.' });
  }
  const settings = req.body;
  try {
    const result = await pool.query(
      `UPDATE community_user_settings SET
        all_messages = $3,
        mentions = $4,
        reactions = $5,
        announcements = $6
      WHERE community_id = $1 AND user_id = $2
      `,
      [
        communityId,
        userId,
        settings.all_messages,
        settings.mentions,
        settings.reactions,
        settings.announcements
      ]
    );
    if (result.rowCount === 0) {
      // If no row was updated, insert default row
      await pool.query(
        `INSERT INTO community_user_settings (
          community_id, user_id,
          all_messages, mentions, reactions, announcements
        ) VALUES (
          $1, $2, $3, $4, $5, $6
        )
        ON CONFLICT (community_id, user_id) DO NOTHING
        `,
        [
          communityId,
          userId,
          settings.all_messages,
          settings.mentions,
          settings.reactions,
          settings.announcements
        ]
      );
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save settings' });
  }
};

exports.updateGeneralSettings = async (req, res) => {
  console.log('🟢 updateGeneralCommunitySettings controller triggered');
  try {
    const { name, description, tagline, tags, privacy: rawPrivacy } = req.body;
    if (!name || !description || !tagline || !tags) {
      console.warn('Missing required fields:', { name, description, tagline, tags });
      return res.status(400).json({ error: 'All fields are required' });
    }
    const community = await communityModel.getCommunityById(req.params.id, req.user.userId);
    if (!community) {
      return res.status(404).json(NOT_FOUND);
    }
    // Same people the settings page lets edit: the creator and admins
    if (community.created_by !== req.user.userId && community.current_user_role !== 'admin') {
      return res.status(403).json({ error: 'Only community admins can change general settings.' });
    }
    const communityId = community.id;
    const nextPrivacy = rawPrivacy === undefined
      ? (community.privacy || 'public')
      : String(rawPrivacy).trim().toLowerCase();
    if (!['public', 'private'].includes(nextPrivacy)) {
      return res.status(400).json({ error: 'Invalid community privacy. Must be public or private.' });
    }

    let slug = community.slug;
    if (name && name !== community.name) {
      slug = await generateUniqueSlug(name, communityId);
    }

    await inTransaction(async (client) => {
      const { rows: [current] } = await client.query('SELECT privacy FROM communities WHERE id = $1 FOR UPDATE', [communityId]);
      await client.query(
        `UPDATE communities SET name = $1, description = $2, tagline = $3, tags = $4, slug = $5, privacy = $6 WHERE id = $7`,
        [name, description, tagline, tags, slug, nextPrivacy, communityId]
      );
      // Posts were public because the community was. Nobody chose to show them to visitors of a private one.
      if (nextPrivacy === 'private' && current?.privacy !== 'private') {
        await client.query(`UPDATE posts SET visibility = 'members' WHERE community_id = $1`, [communityId]);
      }
    });
    res.json({ community: await communityModel.getCommunityById(communityId, req.user.userId) });
  } catch (err) {
    console.error('❌ Update General Community Settings Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// --- Private Community Join Requests ---

exports.requestToJoin = async (req, res) => {
  try {
    const comm = await resolveCommunity(req.params.id);
    if (!comm) return res.status(404).json(NOT_FOUND);
    const { request, community, alreadyPending } = await communityAccessModel.submitJoinRequest(
      comm.id,
      req.user.userId
    );
    if (!alreadyPending) {
      const { rows: [actor] } = await pool.query(
        `SELECT COALESCE(NULLIF(full_name, ''), username) AS name FROM users WHERE id = $1`,
        [req.user.userId]
      );
      const actorName = actor?.name || 'Someone';
      const managerIds = await communityAccessModel.listManagerUserIds(community.id);
      await Promise.all(
        managerIds
          .filter((mid) => Number(mid) !== Number(req.user.userId))
          .map((managerId) =>
            createAndEmitNotification({
              userId: managerId,
              actorId: req.user.userId,
              type: 'community_join_request',
              text: `${actorName} requested to join ${community.name}.`,
              link: `/app/community/${community.slug || community.id}/settings?tab=join-requests`,
              referenceId: request.id,
              metadata: {
                communityId: community.id, communitySlug: community.slug, communityName: community.name, requestId: request.id,
              },
            })
          )
      );
    }
    res.status(alreadyPending ? 200 : 201).json({
      success: true,
      message: alreadyPending ? 'Join request is already pending.' : 'Join request submitted.',
      request,
    });
  } catch (err) {
    sendAccessError(res, err, 'Failed to submit join request');
  }
};

exports.getJoinRequests = async (req, res) => {
  try {
    const comm = await requireManager(req, res, 'Only community owners, admins, and moderators can view join requests.');
    if (!comm) return;
    const page = readPage(req.query, ['pending', 'approved', 'rejected', 'cancelled']);
    res.json(await communityAccessModel.listJoinRequests(comm.id, page));
  } catch (err) {
    sendAccessError(res, err, 'Failed to fetch join requests');
  }
};

/** A community's invitations with their statistics, for the people who can invite. */
exports.getCommunityInvitations = async (req, res) => {
  try {
    const comm = await requireManager(req, res, 'Only community owners, admins, and moderators can view invitations.');
    if (!comm) return;
    const page = readPage(req.query, ['pending', 'accepted', 'declined', 'expired', 'revoked']);
    res.json(await communityAccessModel.listCommunityInvitations(comm.id, page));
  } catch (err) {
    sendAccessError(res, err, 'Failed to fetch invitations');
  }
};

exports.approveJoinRequest = async (req, res) => {
  try {
    const comm = await resolveCommunity(req.params.id);
    if (!comm) return res.status(404).json(NOT_FOUND);
    const requestId = readId(req.params.requestId);
    if (!requestId) return res.status(400).json({ error: 'Invalid request ID' });

    const { request, added, community } = await communityAccessModel.approveJoinRequest(
      comm.id,
      requestId,
      req.user.userId
    );
    if (added) {
      const membership = await membershipModel.getMembership(comm.id, request.user_id);
      chatEvents.emitToCommunity(comm.id, 'memberJoined', { member: membership.member });
    }
    await createAndEmitNotification({
      userId: request.user_id,
      actorId: req.user.userId,
      type: 'community_join_approved',
      text: `Your request to join ${community?.name || 'the community'} was approved.`,
      link: `/app/community/${community?.slug || comm.id}`,
      referenceId: request.id,
      metadata: { communityId: comm.id, communitySlug: community?.slug, communityName: community?.name },
    });
    res.json({ success: true, message: 'Join request approved.', request });
  } catch (err) {
    sendAccessError(res, err, 'Failed to approve join request');
  }
};

exports.rejectJoinRequest = async (req, res) => {
  try {
    const comm = await resolveCommunity(req.params.id);
    if (!comm) return res.status(404).json(NOT_FOUND);
    const requestId = readId(req.params.requestId);
    if (!requestId) return res.status(400).json({ error: 'Invalid request ID' });

    const { request, community } = await communityAccessModel.rejectJoinRequest(
      comm.id,
      requestId,
      req.user.userId
    );
    await createAndEmitNotification({
      userId: request.user_id,
      actorId: req.user.userId,
      type: 'community_join_rejected',
      text: `Your request to join ${community?.name || 'the community'} was declined.`,
      link: `/app/community/${community?.slug || comm.id}`,
      referenceId: request.id,
      metadata: { communityId: comm.id, communitySlug: community?.slug, communityName: community?.name },
    });
    res.json({ success: true, message: 'Join request rejected.', request });
  } catch (err) {
    sendAccessError(res, err, 'Failed to reject join request');
  }
};

// --- Direct Community Invitations ---

exports.getInvitableCommunities = async (req, res) => {
  try {
    const targetUserId = readId(req.params.targetUserId);
    if (!targetUserId) return res.status(400).json({ error: 'Invalid target user ID' });
    const communities = await communityAccessModel.listInvitableCommunities(req.user.userId, targetUserId);
    res.json({ communities });
  } catch (err) {
    sendAccessError(res, err, 'Failed to load invitable communities');
  }
};

exports.inviteUserToCommunity = async (req, res) => {
  try {
    const comm = await resolveCommunity(req.params.id);
    if (!comm) return res.status(404).json(NOT_FOUND);
    const invitedUserId = readId(String(req.body?.invitedUserId ?? ''));
    if (!invitedUserId) return res.status(400).json({ error: 'invitedUserId is required' });

    const { invitation, community } = await communityAccessModel.createInvitation({
      communityId: comm.id,
      inviterId: req.user.userId,
      invitedUserId,
    });

    const { rows: [inviterRow] } = await pool.query(
      `SELECT COALESCE(NULLIF(full_name, ''), username) AS name FROM users WHERE id = $1`,
      [req.user.userId]
    );
    const inviterName = inviterRow?.name || 'Someone';

    await createAndEmitNotification({
      userId: invitedUserId,
      actorId: req.user.userId,
      type: 'community_invitation',
      text: `${inviterName} invited you to join ${community.name}.`,
      link: `/app/community/${community.slug || community.id}`,
      referenceId: invitation.id,
      metadata: {
        invitationId: invitation.id,
        communityId: community.id,
        communitySlug: community.slug,
        communityName: community.name,
        communityLogo: community.logo_url || null,
        privacy: community.privacy || 'public',
        invitationStatus: 'pending',
      },
    });

    res.status(201).json({ success: true, message: 'Invitation sent.', invitation });
  } catch (err) {
    sendAccessError(res, err, 'Failed to send invitation');
  }
};

exports.getMyInvitations = async (req, res) => {
  try {
    const invitations = await communityAccessModel.listMyInvitations(req.user.userId);
    res.json({ invitations });
  } catch (err) {
    sendAccessError(res, err, 'Failed to fetch invitations');
  }
};

exports.acceptInvitation = async (req, res) => {
  try {
    const invitationId = readId(req.params.invitationId);
    if (!invitationId) return res.status(400).json({ error: 'Invalid invitation ID' });

    const { invitation, community, added } = await communityAccessModel.acceptInvitation(
      invitationId,
      req.user.userId
    );
    if (added) {
      const membership = await membershipModel.getMembership(community.id, req.user.userId);
      chatEvents.emitToCommunity(community.id, 'memberJoined', { member: membership.member });
    }
    const { rows: [recipientRow] } = await pool.query(
      `SELECT COALESCE(NULLIF(full_name, ''), username) AS name FROM users WHERE id = $1`,
      [req.user.userId]
    );
    await createAndEmitNotification({
      userId: invitation.inviter_id,
      actorId: req.user.userId,
      type: 'community_invitation_response',
      text: `${recipientRow?.name || 'A user'} accepted your invitation to join ${community.name}.`,
      link: `/app/community/${community.slug || community.id}/settings?tab=invitations`,
      referenceId: invitation.id,
      metadata: {
        communityId: community.id, communitySlug: community.slug, communityName: community.name,
        invitationId: invitation.id, status: 'accepted',
      },
    });
    const { member, ...membership } = await membershipModel.getMembership(community.id, req.user.userId);
    res.json({ success: true, message: `Joined ${community.name}.`, invitation, community, membership: { ...membership, member } });
  } catch (err) {
    sendAccessError(res, err, 'Failed to accept invitation');
  }
};

exports.declineInvitation = async (req, res) => {
  try {
    const invitationId = readId(req.params.invitationId);
    if (!invitationId) return res.status(400).json({ error: 'Invalid invitation ID' });

    const { invitation, community } = await communityAccessModel.declineInvitation(
      invitationId,
      req.user.userId
    );
    const { rows: [recipientRow] } = await pool.query(
      `SELECT COALESCE(NULLIF(full_name, ''), username) AS name FROM users WHERE id = $1`,
      [req.user.userId]
    );
    await createAndEmitNotification({
      userId: invitation.inviter_id,
      actorId: req.user.userId,
      type: 'community_invitation_response',
      text: `${recipientRow?.name || 'A user'} declined your invitation to join ${community?.name || 'the community'}.`,
      link: `/app/community/${community?.slug || invitation.community_id}/settings?tab=invitations`,
      referenceId: invitation.id,
      metadata: {
        communityId: invitation.community_id, communitySlug: community?.slug, communityName: community?.name,
        invitationId: invitation.id, status: 'declined',
      },
    });
    res.json({ success: true, message: 'Invitation declined.', invitation });
  } catch (err) {
    sendAccessError(res, err, 'Failed to decline invitation');
  }
};

exports.revokeInvitation = async (req, res) => {
  try {
    const invitationId = readId(req.params.invitationId);
    if (!invitationId) return res.status(400).json({ error: 'Invalid invitation ID' });
    const { invitation } = await communityAccessModel.revokeInvitation(invitationId, req.user.userId);
    res.json({ success: true, message: 'Invitation revoked.', invitation });
  } catch (err) {
    sendAccessError(res, err, 'Failed to revoke invitation');
  }
};
