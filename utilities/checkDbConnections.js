/**
 * Shows who uses the database's connections: npm run db:connections
 *
 * Read-only, with a single connection. Prints no addresses, user names or SQL. With YugabyteDB,
 * every node has its own connections, and this sees those of the node it is connected to.
 */
process.env.DB_POOL_MAX = '1';
const pool = require('../db');

async function main() {
  const setting = async (name) => (await pool.query('SELECT current_setting($1, TRUE) AS value', [name])).rows[0].value;
  console.log(`max_connections: ${await setting('max_connections')}, version: ${await setting('server_version')}`);

  const { rows } = await pool.query(
    `SELECT COALESCE(NULLIF(application_name, ''), '(no name)') AS application,
            COALESCE(state, '(unknown)') AS state,
            COUNT(*)::int AS connections,
            COUNT(DISTINCT client_addr)::int AS computers,
            ROUND(EXTRACT(EPOCH FROM MAX(NOW() - state_change)))::int AS longest_in_state_s,
            ROUND(EXTRACT(EPOCH FROM MAX(NOW() - backend_start)))::int AS oldest_s
     FROM pg_stat_activity
     WHERE pid <> pg_backend_pid() AND datname IS NOT NULL
     GROUP BY 1, 2 ORDER BY connections DESC`
  );
  console.table(rows);
  console.log(`Total: ${rows.reduce((sum, row) => sum + row.connections, 0)} (without this check)`);
}

main()
  .catch((err) => {
    console.error('Check failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
