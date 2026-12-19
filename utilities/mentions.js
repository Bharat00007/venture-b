const pool = require('../db');
const { parseId } = require('./likes');

// A selected mention is stored in the text as @(Display Name|123), with the user's id
const MENTION_PATTERN = /@\(([^|]+)\|(\d+)\)/g;
const MAX_RESULTS = 8;

// Accounts that can sign in, and that allow mentions in their privacy settings
const MENTIONABLE = 'u.is_verified AND COALESCE(u.allow_mentions, TRUE)';

/** The ids of everyone mentioned, each once. */
const getMentionedIds = (content) => [...new Set(
  Array.from(content.matchAll(MENTION_PATTERN), ([, , id]) => parseId(id)).filter(Boolean)
)];

/**
 * Finds people to mention by display name or username, within one community if given.
 * Returns only what the suggestion list shows. `hasMore` tells the client whether it can
 * narrow these results itself while the user keeps typing.
 */
async function searchMentionable(search, communityId = null) {
  const query = typeof search === 'string' ? search.trim().slice(0, 50) : '';
  if (!query) return { users: [], hasMore: false };

  const { rows } = await pool.query(
    `SELECT id, name, username, avatar_url
     FROM (
       SELECT u.id, COALESCE(NULLIF(TRIM(u.full_name), ''), u.username) AS name, u.username, u.avatar_url
       FROM users u
       ${communityId ? 'JOIN community_members cm ON cm.user_id = u.id AND cm.community_id = $3' : ''}
       WHERE ${MENTIONABLE}
     ) AS people
     WHERE name ILIKE '%' || $1 || '%' OR username ILIKE '%' || $1 || '%'
     -- people whose name starts with the text come first, then those with a word that does
     ORDER BY
       CASE
         WHEN name ILIKE $1 || '%' OR username ILIKE $1 || '%' THEN 0
         WHEN name ILIKE '% ' || $1 || '%' THEN 1
         ELSE 2
       END,
       LOWER(name), id
     LIMIT $2`,
    [query.replace(/[\\%_]/g, '\\$&'), MAX_RESULTS + 1, ...(communityId ? [communityId] : [])]
  );
  return { users: rows.slice(0, MAX_RESULTS), hasMore: rows.length > MAX_RESULTS };
}

/**
 * Makes every mention in the text refer to a real user. The id decides who is meant: a
 * name that does not belong to it is corrected, and a mention of nobody becomes plain text.
 * With a chatroomId, only people of that room's community can be mentioned.
 */
async function resolveMentions(content, { chatroomId = null } = {}) {
  if (typeof content !== 'string' || !content.includes('@(')) return content;
  const ids = getMentionedIds(content);
  const { rows } = ids.length
    ? await pool.query(
      `SELECT u.id, u.username, COALESCE(NULLIF(TRIM(u.full_name), ''), u.username) AS name
       FROM users u
       ${chatroomId ? `JOIN community_members cm ON cm.user_id = u.id
       JOIN community_chatrooms r ON r.community_id = cm.community_id AND r.id = $2` : ''}
       WHERE u.id = ANY($1::int[]) ${chatroomId ? `AND ${MENTIONABLE}` : ''}`,
      chatroomId ? [ids, chatroomId] : [ids]
    )
    : { rows: [] };
  const users = new Map(rows.map((user) => [user.id, user]));

  return content.replace(MENTION_PATTERN, (mention, display, id) => {
    const user = users.get(parseId(id));
    if (!user) return `@${display}`;
    if (display === user.username || display === user.name) return mention;
    return `@(${user.username.replace(/\|/g, ' ')}|${user.id})`;
  });
}

module.exports = { getMentionedIds, searchMentionable, resolveMentions };
