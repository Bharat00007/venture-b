const { redisClient } = require('../redis/redisClient');
const { getIO } = require('./socketManager');

// All chat broadcasts go through this one Redis channel so that every backend
// instance delivers them to its own sockets.
const CHAT_EVENTS_CHANNEL = 'community-chat:events';

// Socket.IO room names. Built from database ids only, never from client input.
const communityKey = (communityId) => `community:${communityId}`;
const chatroomKey = (chatroomId) => `chatroom:${chatroomId}`;
const userKey = (userId) => `user:${userId}`;

/** Applies an event to the sockets connected to this instance. */
function dispatchChatEvent({ target, event, payload, leave, disconnect }) {
  const io = getIO();
  if (!io) return;
  if (event) io.to(target).emit(event, payload);
  if (leave?.length) io.in(target).socketsLeave(leave);
  if (disconnect) io.in(target).disconnectSockets(true);
}

async function publishChatEvent(chatEvent) {
  if (redisClient.isReady) {
    try {
      await redisClient.publish(CHAT_EVENTS_CHANNEL, JSON.stringify(chatEvent));
      return;
    } catch (err) {
      console.error('Chat event publish failed, delivering locally:', err.message);
    }
  }
  dispatchChatEvent(chatEvent);
}

const emitToChatroom = (room, event, payload) => publishChatEvent({
  target: chatroomKey(room.id),
  event,
  payload: { ...payload, communityId: room.communityId, chatroomId: room.id },
});

const emitToCommunity = (communityId, event, payload) => publishChatEvent({
  target: communityKey(communityId),
  event,
  payload: { ...payload, communityId },
});

/** Unsubscribes every socket from a deleted room. */
const closeChatroom = (chatroomId) => publishChatEvent({
  target: chatroomKey(chatroomId),
  leave: [chatroomKey(chatroomId)],
});

/** Unsubscribes a user who left or was removed from a community. */
const evictFromCommunity = (userId, communityId, chatroomIds) => publishChatEvent({
  target: userKey(userId),
  event: 'communityMembershipEnded',
  payload: { communityId },
  leave: [communityKey(communityId), ...chatroomIds.map(chatroomKey)],
});

const disconnectUser = (userId) => publishChatEvent({ target: userKey(userId), disconnect: true });

module.exports = {
  CHAT_EVENTS_CHANNEL,
  communityKey,
  chatroomKey,
  userKey,
  dispatchChatEvent,
  emitToChatroom,
  emitToCommunity,
  closeChatroom,
  evictFromCommunity,
  disconnectUser,
};
