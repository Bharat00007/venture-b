const pool = require('../db');

const MAX_ATTEMPTS = 10;
// serialization_failure, deadlock_detected
const RETRYABLE_CODES = new Set(['40001', '40P01']);

/** Runs fn, starting over when the database reports a conflict with a concurrent transaction. */
async function retryOnConflict(fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!RETRYABLE_CODES.has(err.code) || attempt >= MAX_ATTEMPTS) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, attempt * 25 * (1 + Math.random())));
  }
}

/** Runs fn(client) in a transaction, retried on conflicts. */
const inTransaction = (fn) => retryOnConflict(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
});

module.exports = { retryOnConflict, inTransaction };
