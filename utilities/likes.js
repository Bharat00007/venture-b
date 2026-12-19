const pool = require('../db');
const { retryOnConflict } = require('./transaction');

const TARGETS = {
  post: { table: 'posts', likes: 'post_likes', key: 'post_id' },
  comment: { table: 'comments', likes: 'comment_likes', key: 'comment_id' },
};

// Both statements change the counter only when the row really was added or removed,
// so repeated and simultaneous requests cannot make it drift.
const likeSql = ({ table, likes, key }) => `
  WITH added AS (
    INSERT INTO ${likes} (${key}, user_id) SELECT id, $2 FROM ${table} WHERE id = $1
    ON CONFLICT (${key}, user_id) DO NOTHING RETURNING 1
  )
  UPDATE ${table} SET likes = COALESCE(likes, 0) + (SELECT COUNT(*) FROM added)::int WHERE id = $1
  RETURNING *, (SELECT COUNT(*) FROM added)::int AS changed`;
const unlikeSql = ({ table, likes, key }) => `
  WITH removed AS (
    DELETE FROM ${likes} WHERE ${key} = $1 AND user_id = $2 RETURNING 1
  )
  UPDATE ${table} SET likes = GREATEST(COALESCE(likes, 0) - (SELECT COUNT(*) FROM removed)::int, 0) WHERE id = $1
  RETURNING *, (SELECT COUNT(*) FROM removed)::int AS changed`;

/** An id from the URL as a number, or null when it cannot be one. */
const parseId = (value) => (/^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647 ? Number(value) : null);

/**
 * Sets whether a user likes a post or comment. `liked` true or false is safe to
 * repeat; anything else toggles. Resolves to { liked, changed, item }, or null when
 * the item does not exist.
 */
async function setLike(kind, id, userId, liked) {
  const target = TARGETS[kind];
  const run = async (sql) => (await retryOnConflict(() => pool.query(sql, [id, userId]))).rows[0];

  let next = liked;
  let item;
  if (typeof next === 'boolean') {
    item = await run(next ? likeSql(target) : unlikeSql(target));
  } else {
    item = await run(unlikeSql(target));
    next = item?.changed === 0;
    if (next) item = await run(likeSql(target));
  }
  return item ? { liked: next, changed: item.changed > 0, item } : null;
}

module.exports = { parseId, setLike };
