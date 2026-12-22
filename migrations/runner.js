const fs = require('fs');
const path = require('path');
const pool = require('../db');

// Unique PostgreSQL 64-bit advisory lock key for VentureFlock migrations
const MIGRATION_ADVISORY_LOCK_ID = 8392174;

// Building an index, or waiting for another server's migration, may take longer than any other query
const QUERY_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Runs pending SQL migrations in sequential order inside transactions,
 * protected by a PostgreSQL session-level advisory lock to prevent race conditions.
 */
async function runMigrations({ closePoolOnComplete = false, silent = false } = {}) {
  const client = await pool.connect();
  let lockAcquired = false;
  let broken;

  try {
    if (!silent) console.log('🔒 Acquiring PostgreSQL advisory lock for migrations...');
    await client.query({
      text: 'SELECT pg_advisory_lock($1)', values: [MIGRATION_ADVISORY_LOCK_ID], query_timeout: QUERY_TIMEOUT_MS,
    });
    lockAcquired = true;

    // Ensure _migrations tracking table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) UNIQUE NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Fetch already applied migrations
    const appliedResult = await client.query('SELECT name FROM _migrations ORDER BY id ASC');
    const appliedSet = new Set(appliedResult.rows.map(r => r.name));

    // Read and sort all .sql files in migrations directory
    const migrationFiles = fs.readdirSync(__dirname)
      .filter(f => f.endsWith('.sql'))
      .sort();

    let appliedCount = 0;

    for (const file of migrationFiles) {
      if (appliedSet.has(file)) {
        continue;
      }

      const filePath = path.join(__dirname, file);
      const sql = fs.readFileSync(filePath, 'utf8');

      if (!silent) console.log(`Applying migration: ${file}...`);
      await client.query('BEGIN');
      try {
        await client.query({ text: sql, query_timeout: QUERY_TIMEOUT_MS });
        await client.query('INSERT INTO _migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        appliedCount++;
        if (!silent) console.log(`✓ Successfully applied: ${file}`);
      } catch (migrationErr) {
        await client.query('ROLLBACK').catch((err) => { broken = err; });
        console.error(`❌ Migration failed in ${file}:`, migrationErr);
        throw migrationErr;
      }
    }

    if (!silent) {
      if (appliedCount > 0) {
        console.log(`✓ Applied ${appliedCount} new migration(s). Database is up to date.`);
      } else {
        console.log('✓ Database schema is up to date. No pending migrations.');
      }
    }

    return { success: true, appliedCount };
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_ID]);
        if (!silent) console.log('🔓 Released migration advisory lock.');
      } catch (unlockErr) {
        broken = unlockErr; // closing the connection releases the lock
        console.warn('Warning: Failed to release advisory lock cleanly:', unlockErr.message);
      }
    }
    client.release(broken);
    if (closePoolOnComplete) {
      await pool.end();
    }
  }
}

if (require.main === module) {
  runMigrations({ closePoolOnComplete: true })
    .then(() => {
      console.log('Migration process finished successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration execution halted with error:', err);
      process.exit(1);
    });
}

module.exports = { runMigrations, MIGRATION_ADVISORY_LOCK_ID };
