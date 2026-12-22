const pool = require('../db');

const MAX_ATTEMPTS = 6;
const FIRST_DELAY_MS = 1000;

/**
 * Waits until the database answers, about half a minute at most. Without this, a server that
 * starts while the database restarts would stop at once, and its process manager would start
 * it again and again, each time with new connections.
 */
async function waitForDatabase({ attempts = MAX_ATTEMPTS, firstDelayMs = FIRST_DELAY_MS } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      // A wrong password or database name does not get better by trying again
      if (attempt >= attempts || /^(28|3D)/.test(err.code)) throw err;
      const delay = firstDelayMs * 2 ** (attempt - 1) * (0.75 + Math.random() / 2);
      console.warn(`Database not available (${err.code || err.message}), trying again in ${Math.round(delay)} ms`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

module.exports = { waitForDatabase };
