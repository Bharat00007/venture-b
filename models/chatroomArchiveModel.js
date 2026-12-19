const { randomUUID } = require('crypto');
const pool = require('../db');
const { redisClient } = require('../redis/redisClient');
const storage = require('../utilities/archiveStorage');
const format = require('../utilities/chatroomArchiveFormat');
const { inTransaction, retryOnConflict } = require('../utilities/transaction');
const { ChatError, MAX_CHATROOMS, withCommunityLock, listRooms, syncLegacyRoomNames, toRoom } = require('./chatroomModel');

/**
 * What happens to a chat room after its deletion:
 *
 *   deleted -> archived and verified -> (30 days) -> purging -> completed
 *                                    \-> restored
 *
 * Every step is recorded in community_chatroom_deletions and can be repeated, so whatever
 * interrupts it, a restart included, the cleanup job picks it up where it stopped.
 */
const LEASE = `INTERVAL '15 minutes'`;
const PAGE_SIZE = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WAITING = `('not_scheduled', 'scheduled')`; // purge_status of rooms that can be restored

function getRetentionDays() {
  const days = Number(process.env.CHATROOM_RETENTION_DAYS || 30);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw new Error('CHATROOM_RETENTION_DAYS must be a whole number of days from 1 to 3650');
  }
  return days;
}

/** Changes one deletion record. Resolves to the new row, or undefined if `where` did not match. */
const update = async (id, set, params = [], where = 'TRUE', db = pool) => (await db.query(
  `UPDATE community_chatroom_deletions SET ${set} WHERE id = $1 AND ${where} RETURNING *`, [id, ...params]
)).rows[0];

// --- Archive ---

const contextOf = (deletion) => `chatroom-deletion:${deletion.id}:${deletion.chatroom_id}`;

const splitLocation = (location) => {
  const slash = location.indexOf('/');
  return [location.slice(0, slash), location.slice(slash + 1)];
};

const rowsOf = (records, type) => records.filter((record) => record.type === type).map((record) => record.row);

/** The records of a stored archive, or null when it is missing or not what was written. */
async function readArchive(deletion) {
  if (!deletion.archive_location || !deletion.archive_key) return null;
  const file = await storage.get(...splitLocation(deletion.archive_location));
  if (!file || format.sha256(file) !== deletion.archive_sha256) return null;
  try {
    return await format.unpack(file, deletion.archive_key, contextOf(deletion));
  } catch {
    return null;
  }
}

async function removeArchiveFile(deletion) {
  if (deletion.archive_location) await storage.remove(...splitLocation(deletion.archive_location));
}

function requireRedis() {
  // While disconnected, commands would wait for the connection instead of failing
  if (!redisClient.isReady) throw new Error('Redis is not connected');
}

// Lists that held the newest messages of a room before they moved to PostgreSQL. Nothing
// writes them any more. They are the only Redis keys that belong to a single room.
async function readRedisHistory(deletion, slug) {
  requireRedis();
  const lists = {};
  for (const owner of new Set([String(deletion.community_id), slug].filter(Boolean))) {
    const key = `community:${owner}:chatroom:${deletion.room_name}`;
    if (await redisClient.type(key) === 'list') lists[key] = await redisClient.lRange(key, 0, -1);
  }
  return lists;
}

/** Removes the lists that are in the archive. No other key is touched. */
async function cleanRedis(deletion, records) {
  const keys = records.filter((record) => record.type === 'redis').map((record) => record.key);
  if (keys.length) {
    requireRedis();
    await redisClient.del(keys);
  }
  return update(deletion.id, 'redis_cleaned_at = NOW()');
}

async function* readMessages(chatroomId) {
  let after = '';
  for (;;) {
    const { rows } = await pool.query(
      `SELECT * FROM community_messages WHERE chatroom_id = $1 AND id > $2 ORDER BY id LIMIT ${PAGE_SIZE}`,
      [chatroomId, after]
    );
    yield* rows;
    if (rows.length < PAGE_SIZE) return;
    after = rows[rows.length - 1].id;
  }
}

async function* archiveRecords(deletion, room, redisHistory, purgeAfter) {
  yield {
    type: 'room', version: 1, deletionId: deletion.id, communityName: deletion.community_name,
    deletedAt: deletion.deleted_at, deletedBy: deletion.deleted_by, purgeAfter, row: room,
  };
  for await (const row of readMessages(room.id)) yield { type: 'message', row };
  const { rows: reports } = await pool.query(
    `SELECT * FROM community_reports WHERE community_id = $1 AND reported_type = 'message'
       AND reported_id IN (SELECT id FROM community_messages WHERE chatroom_id = $2)`,
    [room.community_id, room.id]
  );
  for (const row of reports) yield { type: 'report', row };
  for (const [key, entries] of Object.entries(redisHistory)) yield { type: 'redis', key, entries };
}

async function findRoom(deletion) {
  const { rows } = await pool.query(
    `SELECT to_jsonb(r) AS row, r.deleted_at, c.slug,
            (SELECT COUNT(*) FROM community_messages m WHERE m.chatroom_id = r.id)::int AS message_count
     FROM community_chatrooms r JOIN communities c ON c.id = r.community_id WHERE r.id = $1`,
    [deletion.chatroom_id]
  );
  return rows[0];
}

/** Writes the archive, reads it back to verify it, and only then schedules the purge. */
async function archive(claimed, room) {
  let deletion = claimed;
  if (!room.deleted_at) throw new Error('The chat room is active');

  // Recorded before the upload, so that an interrupted attempt leaves no file behind unnoticed
  if (!deletion.archive_location) {
    deletion = await update(deletion.id, 'archive_location = $2, archive_key = $3', [
      `${storage.archiveBucket()}/chatroomArchives/${deletion.community_id}/${randomUUID()}.bin`, format.createKey(),
    ]);
  }
  const purgeAfter = new Date(deletion.deleted_at.getTime() + getRetentionDays() * DAY_MS);
  const redisHistory = await readRedisHistory(deletion, room.slug);
  const file = await format.pack(
    archiveRecords(deletion, room.row, redisHistory, purgeAfter), deletion.archive_key, contextOf(deletion)
  );
  await storage.put(...splitLocation(deletion.archive_location), file, {
    'deletion-id': String(deletion.id),
    'deleted-at': deletion.deleted_at.toISOString(),
    'purge-after': purgeAfter.toISOString(),
  });

  const sha256 = format.sha256(file);
  const records = await readArchive({ ...deletion, archive_sha256: sha256 });
  if (!records) throw new Error('The archive could not be verified after the upload');
  deletion = await update(
    deletion.id,
    `archive_status = 'verified', archived_at = NOW(), archive_sha256 = $2, message_count = $3,
     purge_after = $4, purge_status = 'scheduled'`,
    [sha256, rowsOf(records, 'message').length, purgeAfter],
    `purge_status IN ${WAITING}`
  );
  if (!deletion) throw new Error('The deletion changed while it was being archived');
  return cleanRedis(deletion, records);
}

// --- Purge ---

/** Storage keys of the files that were sent in these messages. */
function attachmentKeys(messages) {
  const keys = messages.flatMap((message) => message.attachments || []).map(({ url }) => {
    try {
      return decodeURIComponent(new URL(url).pathname.slice(1));
    } catch {
      return '';
    }
  });
  return [...new Set(keys)].filter((key) => key.startsWith('communityMedia/'));
}

/** Deletes the room from the database, and notes in the same transaction what is left to remove. */
async function startPurge(deletion, records) {
  const attachments = attachmentKeys(rowsOf(records || [], 'message'));
  return inTransaction(async (client) => {
    const purging = await update(
      deletion.id, `purge_status = 'purging', purge_attachments = $2::jsonb`, [JSON.stringify(attachments)],
      `purge_status IN ${WAITING}`, client
    );
    if (!purging) throw new Error('The deletion changed before it could be purged');
    await client.query(
      `DELETE FROM community_reports WHERE community_id = $1 AND reported_type = 'message'
         AND reported_id IN (SELECT id FROM community_messages WHERE chatroom_id = $2 AND community_id = $1)`,
      [deletion.community_id, deletion.chatroom_id]
    );
    // Its messages go with it (ON DELETE CASCADE)
    await client.query(
      `DELETE FROM community_chatrooms
       WHERE id = $1 AND community_id = $2 AND room_type = 'custom' AND deleted_at IS NOT NULL`,
      [deletion.chatroom_id, deletion.community_id]
    );
    const { rowCount } = await client.query('SELECT 1 FROM community_chatrooms WHERE id = $1', [deletion.chatroom_id]);
    if (rowCount) throw new Error('The chat room is not a deleted custom room');
    return purging;
  });
}

/** Removes the files. Repeatable: files that are already gone are fine. */
async function finishPurge(deletion) {
  for (const key of deletion.purge_attachments || []) await storage.remove(storage.mediaBucket(), key);
  await removeArchiveFile(deletion);
  return update(
    deletion.id,
    `purge_status = 'completed', purged_at = NOW(), purge_attachments = NULL, archive_location = NULL, archive_key = NULL`
  );
}

async function purge(deletion, room) {
  const records = await readArchive(deletion);
  // Never delete what is not safely archived. The messages are still here, so archive them again.
  if (room && (!records || room.message_count > rowsOf(records, 'message').length)) {
    console.warn(`Chat room deletion ${deletion.id}: archive missing or out of date, creating it again before purging`);
    return update(deletion.id, `archive_status = 'pending', purge_status = 'not_scheduled', purge_after = NULL`);
  }
  if (records) await cleanRedis(deletion, records);
  return finishPurge(await startPurge(deletion, records));
}

// --- Processing ---

/** Reserves a deletion for this process. Resolves to undefined when another one has it. */
const claim = (id) => retryOnConflict(() => update(
  id, `lease_until = NOW() + ${LEASE}`, [], '(lease_until IS NULL OR lease_until < NOW())'
));

async function nextStep(deletion) {
  if (deletion.purge_status === 'completed') return;
  if (deletion.purge_status === 'cancelled') {
    // Restored: its archive is no longer needed
    await removeArchiveFile(deletion);
    await update(deletion.id, 'archive_location = NULL, archive_key = NULL');
    return;
  }
  if (deletion.purge_status === 'purging') {
    await finishPurge(deletion);
    return;
  }
  const room = await findRoom(deletion);
  if (!room) await purge(deletion, null); // the whole community was deleted meanwhile, its messages included
  else if (deletion.archive_status !== 'verified') await archive(deletion, room);
  else if (deletion.purge_after <= new Date()) await purge(deletion, room);
  else if (!deletion.redis_cleaned_at) await cleanRedis(deletion, await readArchive(deletion) || []);
}

/**
 * Takes a deletion one step further. Never throws: a failure is recorded and tried again
 * later. Resolves to the record, or null when another process is working on it.
 */
async function processDeletion(id) {
  let deletion;
  try {
    deletion = await claim(id);
    if (!deletion) return null;
    await nextStep(deletion);
    return await update(id, 'lease_until = NULL, attempts = 0, last_error = NULL, next_attempt_at = NULL');
  } catch (err) {
    // Only code and message: the details of a database error can contain message content
    const reason = `${err.code ? `${err.code}: ` : ''}${err.message}`.slice(0, 300);
    console.error(`Chat room deletion ${id}: ${reason}`);
    if (!deletion) return null;
    return update(
      id,
      `lease_until = NULL, attempts = attempts + 1, last_error = $2,
       next_attempt_at = NOW() + LEAST(360, 5 * POWER(2, LEAST(attempts, 10))) * INTERVAL '1 minute',
       archive_status = CASE WHEN archive_status = 'pending' THEN 'failed' ELSE archive_status END`,
      [reason]
    ).catch(() => null);
  }
}

/** Ids of the deletions that need something done now. */
async function listDueDeletions() {
  // Rooms that were deleted before these records existed. Their retention period starts now.
  await pool.query(
    `INSERT INTO community_chatroom_deletions
       (chatroom_id, community_id, room_name, community_name, messaging_permission, deleted_by)
     SELECT r.id, r.community_id, r.name, c.name, r.messaging_permission, r.deleted_by
     FROM community_chatrooms r JOIN communities c ON c.id = r.community_id
     WHERE r.deleted_at IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM community_chatroom_deletions d
       WHERE d.chatroom_id = r.id AND d.purge_status IN ('not_scheduled', 'scheduled', 'purging'))
     ON CONFLICT DO NOTHING`
  );
  const { rows } = await pool.query(
    `SELECT d.id FROM community_chatroom_deletions d
     WHERE (d.next_attempt_at IS NULL OR d.next_attempt_at <= NOW())
       AND (d.lease_until IS NULL OR d.lease_until < NOW())
       AND (d.purge_status = 'purging'
         OR (d.purge_status = 'cancelled' AND d.archive_location IS NOT NULL)
         OR (d.purge_status IN ${WAITING} AND (
           d.archive_status <> 'verified' OR d.redis_cleaned_at IS NULL OR d.purge_after <= NOW()
           OR NOT EXISTS (SELECT 1 FROM communities c WHERE c.id = d.community_id))))
     ORDER BY d.id`
  );
  return rows.map((row) => row.id);
}

// --- Community settings ---

/** Deleted rooms of a community that can still be restored, newest first. */
async function listDeletedRooms(communityId) {
  const { rows } = await pool.query(
    `SELECT d.*, COALESCE(NULLIF(u.full_name, ''), u.username) AS deleted_by_name
     FROM community_chatroom_deletions d LEFT JOIN users u ON u.id = d.deleted_by
     WHERE d.community_id = $1 AND d.purge_status IN ${WAITING} AND (d.purge_after IS NULL OR d.purge_after > NOW())
     ORDER BY d.deleted_at DESC`,
    [communityId]
  );
  return rows.map((row) => ({
    id: row.chatroom_id,
    name: row.room_name,
    messagingPermission: row.messaging_permission,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by_name,
    archiveStatus: row.archive_status,
    messageCount: row.message_count,
    purgeAfter: row.purge_after,
  }));
}

/** Puts back messages that are in the archive but no longer in the database. Others stay as they are. */
async function insertMissingMessages(client, deletion, messages) {
  for (let i = 0; i < messages.length; i += PAGE_SIZE) {
    await client.query(
      `INSERT INTO community_messages
         (id, community_id, chatroom_id, sender_id, content, message_type, attachments, reactions, is_pinned, edited, reply_to_message_id, created_at)
       SELECT m.id, $1, $2, (SELECT u.id FROM users u WHERE u.id = m.sender_id), m.content, m.message_type,
              m.attachments, m.reactions, m.is_pinned, m.edited, m.reply_to_message_id, m.created_at
       FROM jsonb_to_recordset($3::jsonb) AS m(id text, sender_id int, content text, message_type text, attachments jsonb,
         reactions jsonb, is_pinned boolean, edited boolean, reply_to_message_id text, created_at timestamptz)
       ON CONFLICT (chatroom_id, id) DO NOTHING`,
      [deletion.community_id, deletion.chatroom_id, JSON.stringify(messages.slice(i, i + PAGE_SIZE))]
    );
  }
}

/** The archived records for a restore. Empty when they are not needed, because the database has everything. */
async function readForRestore(deletion) {
  if (deletion.archive_status !== 'verified') return [];
  const records = await readArchive(deletion);
  if (records) return records;
  const room = await findRoom(deletion);
  if (!room || room.message_count < deletion.message_count) {
    throw new ChatError(500, 'ARCHIVE_INVALID', 'The backup of this chat room is damaged, so it cannot be restored completely. Nothing was changed.');
  }
  console.error(`Chat room deletion ${deletion.id}: archive missing or damaged, restoring from the database`);
  return [];
}

// As before the deletion, so that a history import that is still to be run finds them
async function putBackRedisHistory(deletion, records) {
  for (const { key, entries } of records.filter((record) => record.type === 'redis' && record.entries.length)) {
    try {
      requireRedis();
      if (!await redisClient.exists(key)) await redisClient.rPush(key, entries);
    } catch (err) {
      console.error(`Chat room deletion ${deletion.id}: old Redis history not put back: ${err.message}`);
    }
  }
}

/** Makes a deleted room active again, with its settings and messages. */
async function restoreRoom({ communityId, chatroomId, restoredBy }) {
  const expired = () => new ChatError(410, 'RETENTION_EXPIRED', 'This chat room can no longer be restored.');
  const { rows: [found] } = await pool.query(
    `SELECT * FROM community_chatroom_deletions
     WHERE chatroom_id::text = $1 AND community_id = $2 ORDER BY id DESC LIMIT 1`,
    [String(chatroomId), communityId]
  );
  if (!found || found.purge_status === 'cancelled') throw new ChatError(404, 'ROOM_NOT_FOUND', 'Deleted chat room not found.');
  if (['purging', 'completed'].includes(found.purge_status)) throw expired();

  const deletion = await claim(found.id);
  if (!deletion) throw new ChatError(409, 'ROOM_BUSY', 'This chat room is being backed up. Please try again in a moment.');
  try {
    const records = await readForRestore(deletion);
    const room = await withCommunityLock(communityId, async (client) => {
      const active = await listRooms(communityId, client);
      if (active.length >= MAX_CHATROOMS) {
        throw new ChatError(409, 'ROOM_LIMIT_REACHED', `This community already has ${MAX_CHATROOMS} active chat rooms. Delete one of them before restoring #${deletion.room_name}.`);
      }
      if (active.some((other) => other.name.toLowerCase() === deletion.room_name.toLowerCase())) {
        throw new ChatError(409, 'ROOM_NAME_TAKEN', `There is already an active chat room called #${deletion.room_name}. Delete it before restoring this one.`);
      }
      const waiting = await update(
        deletion.id, `restored_at = NOW(), restored_by = $2, purge_status = 'cancelled', purge_after = NULL`, [restoredBy],
        `purge_status IN ${WAITING} AND (purge_after IS NULL OR purge_after > NOW())`, client
      );
      if (!waiting) throw expired();
      const { rows } = await client.query(
        `UPDATE community_chatrooms SET deleted_at = NULL, deleted_by = NULL
         WHERE id = $1 AND community_id = $2 AND deleted_at IS NOT NULL RETURNING *`,
        [deletion.chatroom_id, communityId]
      );
      if (!rows.length) throw new ChatError(404, 'ROOM_NOT_FOUND', 'Deleted chat room not found.');
      await insertMissingMessages(client, deletion, rowsOf(records, 'message'));
      await syncLegacyRoomNames(client, communityId);
      return toRoom(rows[0]);
    });
    await putBackRedisHistory(deletion, records);
    return { room, deletionId: deletion.id };
  } finally {
    await update(deletion.id, 'lease_until = NULL');
  }
}

module.exports = { getRetentionDays, processDeletion, listDueDeletions, listDeletedRooms, restoreRoom };
