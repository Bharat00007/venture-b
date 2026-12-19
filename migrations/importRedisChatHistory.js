/**
 * Copies chat history from the old Redis lists into community_messages.
 *
 * Before migration 008 messages lived only in Redis, in lists named
 * community:<slug or id>:chatroom:<room name> holding the newest 50 messages.
 *
 *   node migrations/importRedisChatHistory.js            dry run, writes nothing
 *   node migrations/importRedisChatHistory.js --apply    copies the messages
 *
 * Safe to repeat: messages already imported are left alone. Redis is only read,
 * never changed, so the originals stay available. Anything whose destination is
 * not certain is reported and skipped instead of guessed.
 */
const pool = require('../db');
const { redisClient, connectRedis } = require('../redis/redisClient');
const { resolveCommunity } = require('../utilities/slugUtils');

const KEY_PATTERN = /^community:(.+?):chatroom:(.+)$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const asArray = (value) => (Array.isArray(value) ? value : []);

function parseMessage(raw) {
  try {
    const message = JSON.parse(raw);
    const isEpochString = typeof message.timestamp === 'string' && /^\d+$/.test(message.timestamp);
    const timestamp = new Date(isEpochString ? Number(message.timestamp) : message.timestamp);
    if (!message.id || !message.timestamp || Number.isNaN(timestamp.getTime())) return null;
    return { ...message, timestamp };
  } catch {
    return null;
  }
}

async function findRoom(communityId, name) {
  // Rooms created after the migration never had Redis history, so a room that
  // merely reuses an old name is not a valid destination.
  const { rows } = await pool.query(
    `SELECT r.id FROM community_chatrooms r
     WHERE r.community_id = $1 AND r.name = $2 AND r.deleted_at IS NULL
       AND (r.room_type <> 'custom' OR r.created_at <= (
         SELECT applied_at FROM _migrations WHERE name = '008_add_community_chatrooms_and_messages.sql'))
     ORDER BY r.id LIMIT 1`,
    [communityId, name]
  );
  return rows[0]?.id ?? null;
}

function toRow(message, communityId, roomId) {
  return [
    String(message.id),
    communityId,
    roomId,
    /^\d{1,9}$/.test(String(message.userId)) ? Number(message.userId) : null,
    String(message.content ?? ''),
    String(message.type || 'text').slice(0, 20),
    JSON.stringify(asArray(message.attachments).map(({ url, contentType, name }) => ({ url, contentType, name }))),
    JSON.stringify(asArray(message.reactions).map(({ emoji, users }) => ({
      emoji, count: asArray(users).length, users: asArray(users).map(String),
    }))),
    Boolean(message.isPinned),
    Boolean(message.edited),
    message.replyToMessageId ? String(message.replyToMessageId) : null,
    message.timestamp,
  ];
}

async function importRedisChatHistory({ apply = false, log = console.log } = {}) {
  const totals = { lists: 0, found: 0, imported: 0, alreadyPresent: 0, skipped: 0 };

  const keys = new Set();
  for await (const batch of redisClient.scanIterator({ MATCH: 'community:*:chatroom:*', COUNT: 200 })) {
    for (const key of [].concat(batch)) keys.add(key);
  }

  for (const key of [...keys].sort()) {
    const match = key.match(KEY_PATTERN);
    if (!match || await redisClient.type(key) !== 'list') continue;
    totals.lists++;
    const rawMessages = await redisClient.lRange(key, 0, -1);
    totals.found += rawMessages.length;

    const community = await resolveCommunity(match[1]);
    const roomId = community && await findRoom(community.id, match[2]);
    if (!roomId) {
      totals.skipped += rawMessages.length;
      log(`SKIP ${key}: ${community ? 'no such chat room' : 'no such community'} (${rawMessages.length} messages)`);
      continue;
    }

    const { rows } = await pool.query('SELECT created_at FROM communities WHERE id = $1', [community.id]);
    // A slug can be reused after a community is renamed or deleted. Messages older
    // than the community (minus a day for time zones) belong to someone else.
    const earliest = rows[0]?.created_at ? rows[0].created_at.getTime() - DAY_MS : 0;

    let imported = 0;
    let skipped = 0;
    for (const raw of rawMessages) {
      const message = parseMessage(raw);
      if (!message || message.timestamp.getTime() < earliest) {
        skipped++;
        continue;
      }
      const row = toRow(message, community.id, roomId);
      if (apply) {
        const { rowCount } = await pool.query(
          `INSERT INTO community_messages
             (id, community_id, chatroom_id, sender_id, content, message_type, attachments,
              reactions, is_pinned, edited, reply_to_message_id, created_at)
           VALUES ($1, $2, $3, (SELECT id FROM users WHERE id = $4), $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12)
           ON CONFLICT DO NOTHING`,
          row
        );
        imported += rowCount;
      } else {
        const { rowCount } = await pool.query(
          'SELECT 1 FROM community_messages WHERE chatroom_id = $1 AND id = $2', [roomId, row[0]]
        );
        imported += rowCount ? 0 : 1;
      }
    }
    const present = rawMessages.length - skipped - imported;
    totals.imported += imported;
    totals.skipped += skipped;
    totals.alreadyPresent += present;
    log(`${apply ? 'IMPORTED' : 'WOULD IMPORT'} ${key} -> community ${community.id}, room ${roomId}: ${imported} new, ${present} already there, ${skipped} skipped`);
  }
  return totals;
}

if (require.main === module) {
  const apply = process.argv.includes('--apply');
  (async () => {
    await connectRedis();
    console.log(await importRedisChatHistory({ apply }));
    if (!apply) console.log('Dry run: nothing was written. Re-run with --apply to copy the messages.');
  })()
    .catch((err) => {
      console.error('Chat history import failed:', err);
      process.exitCode = 1;
    })
    .finally(async () => {
      if (redisClient.isOpen) await redisClient.close();
      await pool.end();
    });
}

module.exports = { importRedisChatHistory };
