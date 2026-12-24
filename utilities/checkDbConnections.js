/**
 * Shows what uses the database's connections: npm run db:connections
 *
 * Read-only, with a single connection. Prints no addresses, user names or SQL. With YugabyteDB,
 * every node has its own connections, and this sees those of the node it is connected to.
 */
process.env.DB_POOL_MAX = '1';
const pool = require('../db');

const WARNING_SHARE = 0.6; // YugabyteDB Aeon warns from here

async function main() {
  const setting = async (name) => (await pool.query('SELECT current_setting($1, TRUE) AS value', [name])).rows[0].value;
  const max = Number(await setting('max_connections'));
  console.log(`max_connections: ${max}, version: ${await setting('server_version')}`);

  const { rows } = await pool.query(
    `SELECT backend_type AS kind,
            COALESCE(NULLIF(application_name, ''), '(no name)') AS application,
            COALESCE(state, '(unknown)') AS state,
            COUNT(*)::int AS connections,
            ROUND(EXTRACT(EPOCH FROM MAX(NOW() - state_change)))::int AS longest_in_state_s,
            ROUND(EXTRACT(EPOCH FROM MAX(NOW() - backend_start)))::int AS oldest_s
     FROM pg_stat_activity
     WHERE backend_type = 'client backend' OR backend_type LIKE 'yb-conn-mgr%'
     GROUP BY 1, 2, 3 ORDER BY connections DESC`
  );
  console.table(rows);
  const total = rows.reduce((sum, row) => sum + row.connections, 0);
  console.log(`Server connections: ${total} of ${max} (${Math.round((total / max) * 100)}%, `
    + `Aeon warns from ${Math.floor(max * WARNING_SHARE) + 1}), including this check`);

  if (rows.some(({ kind }) => kind.startsWith('yb-conn-mgr'))) {
    console.log(
      'The pooler of YugabyteDB is on. "worker" connections run queries and are shared by all applications,\n'
      + 'so the application is only the last one that used it. "control" connections check logins: many of them\n'
      + 'mean that an application opened many connections at once in the last three minutes.\n'
      + 'How many clients are connected is shown in the Aeon dashboard only.'
    );
  }
}

main()
  .catch((err) => {
    console.error('Check failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
