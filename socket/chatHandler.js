const jwt = require('jsonwebtoken');
const { randomUUID } = require('crypto');
const path = require('path');
const fs = require('fs');
const pool = require('../db');
const { redisClient } = require('../redis/redisClient');
const uploadFilesToR2 = require('../utilities/uploadFilesToR2');
const { resolveCommunity } = require('../utilities/slugUtils');
const { isUserTokenRevoked } = require('../utilities/tokenRevocation');
const { preferencesAllow } = require('../utilities/notificationUtils');
const { getMentionedIds } = require('../utilities/mentions');
const { checkCommunityMembership } = require('../middleware/communityMemberCheck');
const chatrooms = require('../models/chatroomModel');
const { communityKey, chatroomKey, userKey, emitToChatroom } = require('./chatEvents');

const { ChatError } = chatrooms;

// Track online users and their joined communities
const { registerOnlineUser, unregisterOnlineUser, sendNotificationToUser } = require('./socketManager');
const userCommunities = {}; // { userId: Set of communityIds }
const offlineTimeouts = {};

// Presence-only pseudo community every signed-in client joins.
const GLOBAL_PRESENCE = 'global';

/** Identifies the socket from its access token. Client-sent user ids are never trusted. */
async function authenticateSocket(socket, next) {
  try {
    const decoded = jwt.verify(socket.handshake.auth?.token || '', process.env.JWT_SECRET);
    if (!decoded.userId || await isUserTokenRevoked(decoded)) throw new Error('revoked');
    socket.userId = String(decoded.userId);
    next();
  } catch {
    next(new Error('UNAUTHORIZED'));
  }
}

/** Resolves the target room and checks, against the database, that this user may access it. */
async function authorizeRoom(socket, { communityId, chatroomId }) {
  const community = await resolveCommunity(communityId);
  if (!community) throw new ChatError(404, 'COMMUNITY_NOT_FOUND', 'Community not found');
  const access = await chatrooms.getRoomAccess({ communityId: community.id, chatroomId, userId: socket.userId });
  return { community, ...access };
}

// 1) Persist a notification for every community member (respecting prefs)
// 2) Emit realtime 'notification' events to online members via socketManager
// Whoever is mentioned hears about that instead, unless they turned mentions off.
// Two queries however many members there are: with some for each member, a single message in a
// large community kept a connection busy for seconds.
async function notifyMembers(community, message) {
  try {
    const { rows } = await pool.query(
      `SELECT cm.user_id, COALESCE(s.mentions, TRUE) AS wants_mentions, u.notification_preferences
       FROM community_members cm
       JOIN users u ON u.id = cm.user_id
       LEFT JOIN community_user_settings s ON s.community_id = cm.community_id AND s.user_id = cm.user_id
       WHERE cm.community_id = $1`,
      [community.id]
    );
    const mentioned = new Set(getMentionedIds(message.content));
    const link = `/community/${community.slug || community.id}`;
    const messageNote = { type: 'community', text: `${message.userName} posted in ${community.name}`, link };
    const mentionNote = { type: 'mention', text: `${message.userName} mentioned you in ${community.name}`, link: `${link}/chat` };

    const mentionIds = [];
    const messageIds = [];
    for (const { user_id: id, wants_mentions: wantsMentions, notification_preferences: prefs } of rows) {
      if (String(id) === message.userId) continue;
      if (mentioned.has(id) && wantsMentions && preferencesAllow(prefs, 'mention')) mentionIds.push(id);
      else if (preferencesAllow(prefs, 'community')) messageIds.push(id);
    }
    if (!mentionIds.length && !messageIds.length) return;

    // Whoever deleted their account in the meantime is left out by the join
    const { rows: saved } = await pool.query(
      `INSERT INTO notifications (user_id, actor_id, type, text, link, read, timestamp)
       SELECT u.id, $1, n.type, n.text, n.link, FALSE, $2
       FROM (
         SELECT UNNEST($3::int[]) AS user_id, $4::text AS type, $5::text AS text, $6::text AS link
         UNION ALL
         SELECT UNNEST($7::int[]), $8::text, $9::text, $10::text
       ) n
       JOIN users u ON u.id = n.user_id
       RETURNING user_id, type`,
      [
        message.userId, new Date(),
        mentionIds, mentionNote.type, mentionNote.text, mentionNote.link,
        messageIds, messageNote.type, messageNote.text, messageNote.link,
      ]
    );
    for (const { user_id: id, type } of saved) {
      if (userCommunities[String(id)]?.has(String(community.id))) {
        sendNotificationToUser(String(id), type === 'mention' ? mentionNote : messageNote);
      }
    }
  } catch (err) {
    console.error('Error sending/persisting community notifications:', err);
  }
}

// Types that browsers may show. Anything else is stored as a plain download, so that a
// file such as an HTML page or an SVG image is never displayed from the storage domain.
const DISPLAYABLE_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/x-wav',
  'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime',
  'application/pdf',
]);

// Every file is an upload of its own. Socket.IO allows 10 real files too, but does not count ones sent as text.
const MAX_ATTACHMENTS = 10;

const storedContentType = (requested) => {
  const type = String(requested || '').split(';')[0].trim().toLowerCase();
  return DISPLAYABLE_TYPES.has(type) ? type : 'application/octet-stream';
};

async function uploadAttachments(communityId, messageId, attachments) {
  const uploadDir = path.join(__dirname, '..', 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const uploaded = [];
  for (let i = 0; i < attachments.length; i++) {
    const attachment = attachments[i];
    // ext is client input and ends up in a file path
    const ext = String(attachment.ext || 'pdf').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10) || 'bin';
    const contentType = storedContentType(attachment.contentType);
    const name = `${messageId}_${i}.${ext}`;
    const tempFilePath = path.join(uploadDir, name);
    fs.writeFileSync(tempFilePath, Buffer.from(attachment.buffer));

    const fileKey = `communityMedia/${communityId}/${name}`;
    const fileUrl = await uploadFilesToR2(tempFilePath, fileKey, contentType);
    uploaded.push({ url: fileUrl || uploadFilesToR2.getR2PublicUrl(fileKey), contentType, name });
  }
  return uploaded;
}

async function broadcastPresence(io, userId, communityId, status) {
  io.to(communityKey(communityId)).emit('userStatus', { userId, status });
  try {
    const setKey = `community:${communityId}:online`;
    if (status === 'online') await redisClient.sAdd(setKey, userId);
    else await redisClient.sRem(setKey, userId);
    // publish so other server instances can relay the status to their connected sockets
    await redisClient.publish(`presence:community:${communityId}`, JSON.stringify({ userId, status, communityId }));
  } catch (err) {
    console.error('Error updating Redis presence', err);
  }
}

async function getOnlineUserIds(communityId) {
  try {
    return await redisClient.sMembers(`community:${communityId}:online`);
  } catch {
    // fall back to this instance's view
    return Object.keys(userCommunities).filter((uid) => userCommunities[uid].has(communityId));
  }
}

const setupChatHandlers = (io) => {
  io.use(authenticateSocket);

  io.on('connection', (socket) => {
    const { userId } = socket;
    socket.join(userKey(userId));

    // Registers a handler that always answers: through the ack when there is one, else an 'error' event.
    const on = (event, handler) => socket.on(event, async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : null;
      try {
        const result = await handler(payload || {});
        reply?.({ success: true, ...result });
      } catch (err) {
        const expected = err instanceof ChatError;
        if (!expected) console.error(`Socket event ${event} failed:`, err);
        const message = expected ? err.message : 'Something went wrong. Please try again.';
        if (reply) reply({ error: message, code: expected ? err.code : 'INTERNAL' });
        else socket.emit('error', { message });
      }
    });

    const leaveChatrooms = () => {
      for (const key of [...socket.rooms]) {
        if (key.startsWith(chatroomKey(''))) socket.leave(key);
      }
    };

    // A socket follows exactly one chat room: joining one leaves the previous one.
    let joinSequence = 0;
    on('joinChatroom', async (payload) => {
      const sequence = ++joinSequence;
      leaveChatrooms();
      const { room, role, canPost } = await authorizeRoom(socket, payload);
      // The user already switched again while this was being checked.
      if (sequence !== joinSequence) throw new ChatError(409, 'SUPERSEDED', 'Switched to another chat room.');
      // Subscribe before reading history so that no message falls in between.
      socket.join(chatroomKey(room.id));
      const history = await chatrooms.listMessages(room.id);
      return { chatroomId: room.id, role, canPost, ...history };
    });

    on('leaveChatroom', () => {
      joinSequence++;
      leaveChatrooms();
    });

    // Runs after the sender has been answered: neither the broadcast nor the
    // notifications should make sending slower. Both handle their own errors.
    const announce = ({ created, message, community }, { notify = false } = {}) => {
      if (!created) return; // a retry of a message everyone already has
      emitToChatroom({ id: message.chatroomId, communityId: message.communityId }, 'newMessage', message);
      if (notify) notifyMembers(community, message);
    };

    // One at a time per socket, so that quick messages keep the order they were sent in.
    let lastSend = Promise.resolve();
    on('sendMessage', async ({ message, communityId, chatroomId }) => {
      const send = lastSend.then(() => chatrooms.createMessage({
        id: message?.id,
        communityId,
        chatroomId,
        userId,
        content: message?.content,
        replyToMessageId: message?.replyToMessageId,
      }));
      lastSend = send.catch(() => {});
      const result = await send;
      announce(result, { notify: true });
      return { message: result.message };
    });

    on('sendMediaFiles', async ({ message, ...target }) => {
      const access = await authorizeRoom(socket, target);
      chatrooms.assertCanPost(access); // before anything is uploaded
      const { community, room } = access;
      if (!Array.isArray(message?.attachments) || !message.attachments.length) {
        throw new ChatError(400, 'NO_ATTACHMENTS', 'No files were attached.');
      }
      if (message.attachments.length > MAX_ATTACHMENTS) {
        throw new ChatError(400, 'TOO_MANY_ATTACHMENTS', `You can send up to ${MAX_ATTACHMENTS} files at once.`);
      }
      const id = randomUUID();
      const result = await chatrooms.createMessage({
        id,
        communityId: community.id,
        chatroomId: room.id,
        userId,
        content: message.content,
        type: 'file',
        attachments: await uploadAttachments(community.id, id, message.attachments),
        replyToMessageId: message.replyToMessageId,
      });
      announce(result);
      return { message: result.message };
    });

    on('pinMessage', async ({ messageId, isPinned, ...target }) => {
      const { room, role } = await authorizeRoom(socket, target);
      if (!chatrooms.isModeratorRole(role)) {
        throw new ChatError(403, 'FORBIDDEN', 'Only admins and moderators can pin messages.');
      }
      await chatrooms.setMessagePinned(room.id, messageId, isPinned);
      await emitToChatroom(room, 'messagePinned', { messageId, isPinned: Boolean(isPinned) });
    });

    on('editMessage', async ({ messageId, newContent, ...target }) => {
      const access = await authorizeRoom(socket, target);
      // Editing publishes new text, so it needs the same permission as posting.
      chatrooms.assertCanPost(access);
      const message = await chatrooms.getMessage(access.room.id, messageId);
      if (message.userId !== userId) throw new ChatError(403, 'FORBIDDEN', 'You can only edit your own messages.');
      const savedContent = await chatrooms.editMessage(access.room.id, messageId, newContent);
      await emitToChatroom(access.room, 'messageEdited', { messageId, newContent: savedContent });
    });

    on('deleteMessage', async ({ messageId, ...target }) => {
      const { room, role } = await authorizeRoom(socket, target);
      const message = await chatrooms.getMessage(room.id, messageId);
      if (message.userId !== userId && !chatrooms.isModeratorRole(role)) {
        throw new ChatError(403, 'FORBIDDEN', 'You can only delete your own messages.');
      }
      await chatrooms.deleteMessage(room.id, messageId);
      await emitToChatroom(room, 'messageDeleted', { messageId });
    });

    on('reactToMessage', async ({ messageId, emoji, ...target }) => {
      const { room } = await authorizeRoom(socket, target);
      const reactions = await chatrooms.toggleReaction(room.id, messageId, emoji, userId);
      await emitToChatroom(room, 'messageReaction', { messageId, reactions });
    });

    on('joinCommunity', async ({ communityId: requestedId }) => {
      let communityId = GLOBAL_PRESENCE;
      if (requestedId !== GLOBAL_PRESENCE) {
        const { isMember, resolvedCommunityId } = await checkCommunityMembership(userId, requestedId);
        if (!isMember) throw new ChatError(403, 'NOT_A_MEMBER', 'You are not a member of this community');
        communityId = String(resolvedCommunityId);
      }
      if (!socket.connected) return {}; // left while membership was being checked

      socket.join(communityKey(communityId));
      registerOnlineUser(userId, socket.id);
      if (!userCommunities[userId]) userCommunities[userId] = new Set();
      userCommunities[userId].add(communityId);
      if (offlineTimeouts[userId]) {
        clearTimeout(offlineTimeouts[userId]);
        delete offlineTimeouts[userId];
      }

      await broadcastPresence(io, userId, communityId, 'online');
      const result = { communityId, userIds: await getOnlineUserIds(communityId) };
      socket.emit('communityOnlineUsers', result);
      return result;
    });

    on('requestCommunityOnlineUsers', async ({ communityId: requestedId }) => {
      const community = await resolveCommunity(requestedId);
      // Only for communities this socket was allowed to join
      if (!community || !socket.rooms.has(communityKey(community.id))) return;
      const communityId = String(community.id);
      socket.emit('communityOnlineUsers', { communityId, userIds: await getOnlineUserIds(communityId) });
    });

    // Allow a socket to request the current online status for a specific userId
    on('requestUserStatus', ({ userId: targetId }) => {
      if (!targetId) return;
      const isOnline = userCommunities[targetId]?.size > 0;
      socket.emit('userStatus', { userId: targetId, status: isOnline ? 'online' : 'offline' });
    });

    socket.on('disconnect', () => {
      if (!userCommunities[userId]) return;
      unregisterOnlineUser(userId);
      clearTimeout(offlineTimeouts[userId]);
      // Delay offline emit so a reconnect or page change does not flicker
      offlineTimeouts[userId] = setTimeout(async () => {
        const communities = userCommunities[userId] || [];
        delete userCommunities[userId];
        delete offlineTimeouts[userId];
        for (const communityId of communities) {
          await broadcastPresence(io, userId, communityId, 'offline');
        }
      }, 3000);
    });
  });
};

module.exports = { setupChatHandlers, storedContentType };
