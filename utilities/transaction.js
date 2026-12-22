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

/**
 * Gives a transaction's connection back. After an error the transaction is undone first, and
 * where even that fails the connection is closed: its next user would be inside the old transaction.
 */
async function endTransaction(client, failed) {
  let broken;
  if (failed) await client.query('ROLLBACK').catch((err) => { broken = err; });
  client.release(broken);
}

/** Runs fn(client) in a transaction, retried on conflicts. */
const inTransaction = (fn) => retryOnConflict(async () => {
  const client = await pool.connect();
  let failed = true;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    failed = false;
    return result;
  } finally {
    await endTransaction(client, failed);
  }
});

module.exports = { retryOnConflict, inTransaction, endTransaction };
