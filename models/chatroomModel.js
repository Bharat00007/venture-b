const { randomUUID } = require('crypto');
const pool = require('../db');
const { inTransaction, retryOnConflict } = require('../utilities/transaction');
const { resolveCommunity } = require('../utilities/slugUtils');
const { resolveMentions } = require('../utilities/mentions');

const MAX_CHATROOMS = 5; // general + announcements + 3 custom
const MAX_ROOM_NAME_LENGTH = 50;
const MAX_MESSAGE_LENGTH = 5000;
const MESSAGE_PAGE_SIZE = 50;
const MESSAGING_PERMISSIONS = ['everyone', 'admins_moderators'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An expected failure whose message is safe to show to the user. */
class ChatError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const isModeratorRole = (role) => role === 'admin' || role === 'moderator';
const canPostInRoom = (room, role) => room.messagingPermission === 'everyone' || isModeratorRole(role);

// Same normalisation the UI has always applied: "My Room" -> "my-room".
const normalizeRoomName = (name) => String(name).trim().toLowerCase().replace(/\s+/g, '-');

const toRoom = (row) => ({
  id: row.id,
  communityId: row.community_id,
  name: row.name,
  type: row.room_type,
  messagingPermission: row.messaging_permission,
  createdAt: row.created_at,
});

const toMessage = (row) => ({
  id: row.id,
  communityId: row.community_id,
  chatroomId: row.chatroom_id,
  userId: row.sender_id === null ? '' : String(row.sender_id),
  userName: row.sender_name || 'Deleted user',
  userAvatar: row.sender_avatar || '',
  content: row.content,
  timestamp: row.created_at.toISOString(),
  edited: row.edited,
  reactions: row.reactions,
  isPinned: row.is_pinned,
  type: row.message_type,
  attachments: row.attachments,
  ...(row.reply_to_message_id ? { replyToMessageId: row.reply_to_message_id } : {}),
});

const MESSAGE_COLUMNS = `
  m.*, COALESCE(NULLIF(u.full_name, ''), u.username) AS sender_name, u.avatar_url AS sender_avatar`;

/**
 * Like inTransaction, with callers for the same community taking turns.
 *
 * The row is UPDATEd rather than locked with SELECT ... FOR UPDATE on purpose:
 * under READ COMMITTED both make concurrent callers queue, but under snapshot
 * isolation (YugabyteDB's default) only a real write makes the loser fail with
 * 40001 and retry instead of carrying on with a stale room count.
 */
const withCommunityLock = (communityId, fn) => inTransaction(async (client) => {
  const { rowCount } = await client.query(
    'UPDATE communities SET chatrooms = chatrooms WHERE id = $1 RETURNING id',
    [communityId]
  );
  if (!rowCount) throw new ChatError(404, 'COMMUNITY_NOT_FOUND', 'Community not found');
  return fn(client);
});

async function insertDefaultRooms(client, communityId, createdBy) {
  await client.query(
    `INSERT INTO community_chatrooms (community_id, name, room_type, messaging_permission, created_by)
     VALUES ($1, 'general', 'general', 'everyone', $2),
            ($1, 'announcements', 'announcements', 'admins_moderators', $2)
     ON CONFLICT DO NOTHING`,
    [communityId, createdBy]
  );
}

async function listRooms(communityId, db = pool) {
  const { rows } = await db.query(
    `SELECT * FROM community_chatrooms
     WHERE community_id = $1 AND deleted_at IS NULL
     ORDER BY id`,
    [communityId]
  );
  return rows.map(toRoom);
}

// Keeps the legacy communities.chatrooms array in step with the rooms table.
const syncLegacyRoomNames = (client, communityId) => client.query(
  `UPDATE communities SET chatrooms = ARRAY(
     SELECT name FROM community_chatrooms
     WHERE community_id = $1 AND deleted_at IS NULL ORDER BY id
   ) WHERE id = $1`,
  [communityId]
);

async function createRoom({ communityId, name, messagingPermission, createdBy }) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new ChatError(400, 'ROOM_NAME_REQUIRED', 'Chat room name is required.');
  }
  const roomName = normalizeRoomName(name);
  if (roomName.length > MAX_ROOM_NAME_LENGTH) {
    throw new ChatError(400, 'ROOM_NAME_TOO_LONG', `Chat room name must be ${MAX_ROOM_NAME_LENGTH} characters or fewer.`);
  }
  if (!MESSAGING_PERMISSIONS.includes(messagingPermission)) {
    throw new ChatError(400, 'INVALID_PERMISSION', 'Choose who can send messages in this chat room.');
  }

  return withCommunityLock(communityId, async (client) => {
    const rooms = await listRooms(communityId, client);
    if (rooms.length >= MAX_CHATROOMS) {
      throw new ChatError(409, 'ROOM_LIMIT_REACHED', `You have reached the maximum of ${MAX_CHATROOMS} chat rooms for this community.`);
    }
    if (rooms.some((room) => normalizeRoomName(room.name) === roomName)) {
      throw new ChatError(409, 'ROOM_NAME_TAKEN', 'A chat room with this name already exists in this community.');
    }
    const { rows } = await client.query(
      `INSERT INTO community_chatrooms (community_id, name, messaging_permission, created_by)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [communityId, roomName, messagingPermission, createdBy]
    );
    await syncLegacyRoomNames(client, communityId);
    return toRoom(rows[0]);
  });
}

/**
 * Closes a custom room at once. Its messages stay in the database, and the deletion is
 * recorded for archiving and purging, see chatroomArchiveModel. Safe to repeat.
 */
async function deleteRoom({ communityId, chatroomId, deletedBy }) {
  const roomId = parseRoomId(chatroomId);
  return withCommunityLock(communityId, async (client) => {
    const { rows } = await client.query(
      'SELECT * FROM community_chatrooms WHERE id = $1 AND community_id = $2',
      [roomId, communityId]
    );
    if (!rows.length) throw new ChatError(404, 'ROOM_NOT_FOUND', 'Chat room not found.');
    if (rows[0].room_type !== 'custom') {
      throw new ChatError(403, 'DEFAULT_ROOM', 'General and Announcements are default chat rooms and cannot be deleted.');
    }
    await client.query(
      'UPDATE community_chatrooms SET deleted_at = NOW(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL',
      [roomId, deletedBy]
    );
    await client.query(
      `INSERT INTO community_chatroom_deletions
         (chatroom_id, community_id, room_name, community_name, messaging_permission, deleted_at, deleted_by)
       SELECT r.id, r.community_id, r.name, c.name, r.messaging_permission, r.deleted_at, r.deleted_by
       FROM community_chatrooms r JOIN communities c ON c.id = r.community_id WHERE r.id = $1
       ON CONFLICT DO NOTHING`,
      [roomId]
    );
    const { rows: [deletion] } = await client.query(
      `SELECT id FROM community_chatroom_deletions
       WHERE chatroom_id = $1 AND purge_status IN ('not_scheduled', 'scheduled', 'purging')`,
      [roomId]
    );
    await syncLegacyRoomNames(client, communityId);
    return { room: toRoom(rows[0]), deletionId: deletion.id };
  });
}

function parseRoomId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    throw new ChatError(404, 'ROOM_NOT_FOUND', 'Chat room not found.');
  }
  return id;
}

/**
 * Loads an active room together with the caller's current role, straight from
 * the database on every call so role changes and removals apply immediately.
 */
async function getRoomAccess({ communityId, chatroomId, userId }) {
  const { rows } = await pool.query(
    `SELECT r.*, cm.role AS member_role, cm.user_id AS member_id
     FROM community_chatrooms r
     LEFT JOIN community_members cm ON cm.community_id = r.community_id AND cm.user_id = $3
     WHERE r.id = $1 AND r.community_id = $2 AND r.deleted_at IS NULL`,
    [parseRoomId(chatroomId), communityId, userId]
  );
  if (!rows.length) throw new ChatError(404, 'ROOM_NOT_FOUND', 'This chat room is no longer available.');
  if (rows[0].member_id === null) {
    throw new ChatError(403, 'NOT_A_MEMBER', 'You are not a member of this community');
  }
  const room = toRoom(rows[0]);
  const role = rows[0].member_role;
  return { room, role, canPost: canPostInRoom(room, role) };
}

function assertCanPost({ room, canPost }) {
  if (canPost) return;
  throw new ChatError(403, 'POSTING_RESTRICTED', room.type === 'announcements'
    ? 'Only admins and moderators can post announcements.'
    : 'Only admins and moderators can send messages in this chat room.');
}

function validateContent(content, { allowEmpty = false } = {}) {
  const text = typeof content === 'string' ? content : '';
  if (!text.trim() && !allowEmpty) throw new ChatError(400, 'MESSAGE_EMPTY', 'Message cannot be empty.');
  if (text.length > MAX_MESSAGE_LENGTH) {
    throw new ChatError(400, 'MESSAGE_TOO_LONG', `Messages can be at most ${MAX_MESSAGE_LENGTH} characters.`);
  }
  return text;
}

async function getMessage(chatroomId, messageId) {
  const { rows } = await pool.query(
    `SELECT ${MESSAGE_COLUMNS} FROM community_messages m
     LEFT JOIN users u ON u.id = m.sender_id
     WHERE m.chatroom_id = $1 AND m.id = $2`,
    [chatroomId, String(messageId)]
  );
  if (!rows.length) throw new ChatError(404, 'MESSAGE_NOT_FOUND', 'Message not found.');
  return toMessage(rows[0]);
}

/**
 * Inserts a message in a single statement. Membership, posting permission and the
 * room being active are part of the INSERT itself, so nothing can change between
 * check and write, and sending costs one database round trip.
 *
 * `id` is chosen by the sending client, which makes sending idempotent: a retry of
 * a message that did arrive returns the stored one with created = false.
 *
 * Only a message with mentions needs one more query, to check who is mentioned.
 */
async function createMessage({ communityId, chatroomId, userId, id, content, type = 'text', attachments = [], replyToMessageId = null }) {
  const roomId = parseRoomId(chatroomId);
  const text = await resolveMentions(
    validateContent(content, { allowEmpty: attachments.length > 0 }), { chatroomId: roomId }
  );
  const messageId = UUID_PATTERN.test(id) ? id : randomUUID();
  const { rows } = await retryOnConflict(() => pool.query(
    `WITH target AS (
       SELECT r.id AS room_id, c.id AS target_community_id, c.name AS community_name, c.slug AS community_slug,
              u.id AS user_id, COALESCE(NULLIF(u.full_name, ''), u.username) AS sender_name, u.avatar_url AS sender_avatar
       FROM community_chatrooms r
       JOIN communities c ON c.id = r.community_id
       JOIN community_members cm ON cm.community_id = r.community_id AND cm.user_id = $4
       JOIN users u ON u.id = cm.user_id
       WHERE r.id = $2 AND (c.slug = $3 OR c.id::text = $3) AND r.deleted_at IS NULL
         AND (r.messaging_permission = 'everyone' OR cm.role IN ('admin', 'moderator'))
     ), saved AS (
       INSERT INTO community_messages
         (id, community_id, chatroom_id, sender_id, content, message_type, attachments, reply_to_message_id)
       SELECT $1, t.target_community_id, t.room_id, t.user_id, $5, $6, $7::jsonb,
              (SELECT p.id FROM community_messages p WHERE p.chatroom_id = t.room_id AND p.id = $8)
       FROM target t
       ON CONFLICT (chatroom_id, id) DO NOTHING
       RETURNING *
     )
     SELECT saved.*, target.* FROM saved CROSS JOIN target`,
    [messageId, roomId, String(communityId), userId, text, type, JSON.stringify(attachments), replyToMessageId && String(replyToMessageId)]
  ));
  if (rows.length) {
    const [row] = rows;
    return {
      created: true,
      message: toMessage(row),
      community: { id: row.community_id, name: row.community_name, slug: row.community_slug },
    };
  }

  // Nothing was inserted: work out which rule rejected it, or whether it is a repeat.
  const community = await resolveCommunity(communityId);
  if (!community) throw new ChatError(404, 'COMMUNITY_NOT_FOUND', 'Community not found');
  const access = await getRoomAccess({ communityId: community.id, chatroomId, userId });
  const existing = await getMessage(roomId, messageId).catch(() => null);
  if (existing?.userId === String(userId)) return { created: false, message: existing, community };
  assertCanPost(access);
  throw new ChatError(409, 'SEND_FAILED', 'Message could not be sent. Please try again.');
}

/** One page of a room's history, oldest first. `before` is the oldest message already held. */
async function listMessages(chatroomId, { before = null, limit = MESSAGE_PAGE_SIZE } = {}) {
  const params = [chatroomId, limit + 1];
  if (before) params.push(before.timestamp, before.id);
  const { rows } = await pool.query(
    `SELECT ${MESSAGE_COLUMNS} FROM community_messages m
     LEFT JOIN users u ON u.id = m.sender_id
     WHERE m.chatroom_id = $1 ${before ? 'AND (m.created_at, m.id) < ($3::timestamptz, $4::text)' : ''}
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT $2`,
    params
  );
  return { messages: rows.slice(0, limit).reverse().map(toMessage), hasMore: rows.length > limit };
}

/** Resolves to the content as stored. */
async function editMessage(chatroomId, messageId, content) {
  const text = await resolveMentions(validateContent(content), { chatroomId });
  await pool.query(
    'UPDATE community_messages SET content = $3, edited = TRUE WHERE chatroom_id = $1 AND id = $2',
    [chatroomId, String(messageId), text]
  );
  return text;
}

async function setMessagePinned(chatroomId, messageId, isPinned) {
  const { rowCount } = await pool.query(
    'UPDATE community_messages SET is_pinned = $3 WHERE chatroom_id = $1 AND id = $2',
    [chatroomId, String(messageId), Boolean(isPinned)]
  );
  if (!rowCount) throw new ChatError(404, 'MESSAGE_NOT_FOUND', 'Message not found.');
}

async function deleteMessage(chatroomId, messageId) {
  await pool.query('DELETE FROM community_messages WHERE chatroom_id = $1 AND id = $2', [chatroomId, String(messageId)]);
}

async function toggleReaction(chatroomId, messageId, emoji, userId) {
  if (typeof emoji !== 'string' || !emoji || emoji.length > 32) {
    throw new ChatError(400, 'INVALID_REACTION', 'Invalid reaction.');
  }
  const uid = String(userId);
  return inTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT reactions FROM community_messages WHERE chatroom_id = $1 AND id = $2 FOR UPDATE',
      [chatroomId, String(messageId)]
    );
    if (!rows.length) throw new ChatError(404, 'MESSAGE_NOT_FOUND', 'Message not found.');

    const reactions = rows[0].reactions;
    const existing = reactions.find((r) => r.emoji === emoji);
    if (!existing) reactions.push({ emoji, users: [uid] });
    else if (existing.users.includes(uid)) existing.users = existing.users.filter((u) => u !== uid);
    else existing.users.push(uid);
    const updated = reactions
      .filter((r) => r.users.length)
      .map((r) => ({ ...r, count: r.users.length }));

    await client.query(
      'UPDATE community_messages SET reactions = $3::jsonb WHERE chatroom_id = $1 AND id = $2',
      [chatroomId, String(messageId), JSON.stringify(updated)]
    );
    return updated;
  });
}

module.exports = {
  ChatError,
  MAX_CHATROOMS,
  MESSAGE_PAGE_SIZE,
  toRoom,
  withCommunityLock,
  syncLegacyRoomNames,
  isModeratorRole,
  insertDefaultRooms,
  listRooms,
  createRoom,
  deleteRoom,
  getRoomAccess,
  assertCanPost,
  getMessage,
  createMessage,
  listMessages,
  editMessage,
  setMessagePinned,
  deleteMessage,
  toggleReaction,
};
