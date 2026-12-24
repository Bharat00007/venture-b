const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const { monitorPool } = require('./utilities/poolMonitor');
const { LoginLimit } = require('./utilities/limitLogins');
const { isLocalHostname } = require('./utilities/envConfig');
require('dotenv').config();

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required');
}

const connectionUrl = new URL(connectionString);
const embeddedSslOptions = connectionUrl.pathname.match(/((?:ssl=true|sslmode=[^&/]+|sslrootcert=[^&/]+)(?:&(?:ssl=true|sslmode=[^&/]+|sslrootcert=[^&/]+))*)/i);

if (embeddedSslOptions) {
  const optionsStart = connectionUrl.pathname.indexOf(embeddedSslOptions[1]);
  const sslOptions = new URLSearchParams(embeddedSslOptions[1]);
  connectionUrl.pathname = connectionUrl.pathname.slice(0, optionsStart);
  for (const [key, value] of sslOptions) {
    if (!connectionUrl.searchParams.has(key)) {
      connectionUrl.searchParams.set(key, value);
    }
  }
}

const sslMode = connectionUrl.searchParams.get('sslmode')?.toLowerCase();
const sslRootCert = connectionUrl.searchParams.get('sslrootcert');
const shouldUseSsl = process.env.DATABASE_SSL?.toLowerCase() === 'true'
  || connectionUrl.searchParams.get('ssl')?.toLowerCase() === 'true'
  || (sslMode && !['disable', 'allow'].includes(sslMode))
  || connectionUrl.hostname.endsWith('yugabyte.cloud');

const sslConfig = {};
if (shouldUseSsl) {
  const certPath = process.env.DATABASE_SSL_CA_PATH
    || sslRootCert
    || 'root.crt';
  const resolvedCertPath = path.resolve(__dirname, certPath);

  if (fs.existsSync(resolvedCertPath)) {
    sslConfig.ca = fs.readFileSync(resolvedCertPath, 'utf8');
  } else if (process.env.DATABASE_SSL_CA) {
    sslConfig.ca = process.env.DATABASE_SSL_CA;
  } else if (connectionUrl.searchParams.has('sslrootcert') || process.env.DATABASE_SSL_CA_PATH) {
    throw new Error(`PostgreSQL CA certificate not found: ${resolvedCertPath}`);
  }

  sslConfig.rejectUnauthorized = true;
}

connectionUrl.searchParams.delete('ssl');
connectionUrl.searchParams.delete('sslmode');
connectionUrl.searchParams.delete('sslrootcert');

/** A whole number from the environment. A typing mistake must not end in an unlimited or an empty pool. */
function readLimit(name, fallback, { min, max }) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

const isRemote = !isLocalHostname(connectionUrl.hostname);
const isProduction = process.env.NODE_ENV === 'production';

/*
 * The only pool of this process. A small YugabyteDB Aeon cluster allows 13 to 15 server
 * connections, shared by everything that uses it, and warns from 60%. At most, this process
 * needs one for each query or transaction that is running and one for each login. So 5 and 2
 * stay below 60% for one server. A developer's computer that uses a remote database gets less.
 * See "Database connections" in the deployment guide.
 */
const LOGINS_AT_ONCE = 2;
const loginLimit = new LoginLimit(LOGINS_AT_ONCE);
const pool = new Pool({
  Client: loginLimit.clientClass(),
  connectionString: connectionUrl.toString(),
  ...(Object.keys(sslConfig).length ? { ssl: sslConfig } : {}),
  application_name: `ventureflock-${process.env.NODE_ENV || 'development'}`, // tells the users of the database apart
  max: readLimit('DB_POOL_MAX', isRemote && !isProduction ? 2 : 5, { min: 1, max: 50 }),
  // Long enough to reuse connections between visits: opening one takes more than a second in
  // production, and costs a server connection for minutes. Behind the pooler of YugabyteDB an
  // idle connection costs none. Without that pooler (PostgreSQL) it does, but never above the maximum.
  idleTimeoutMillis: readLimit('DB_POOL_IDLE_TIMEOUT_MS', 300000, { min: 1000, max: 600000 }),
  // For a free connection as well as for opening one. Without it requests wait forever.
  connectionTimeoutMillis: readLimit('DB_POOL_ACQUIRE_TIMEOUT_MS', 10000, { min: 1000, max: 60000 }),
  // A statement without an answer, as after a network failure, must not keep its connection
  query_timeout: readLimit('DB_QUERY_TIMEOUT_MS', 60000, { min: 1000, max: 600000 }),
  // Renews connections, which also spreads them again after nodes were restarted
  maxLifetimeSeconds: 30 * 60,
  keepAlive: true, // remote databases and firewalls drop silent connections
});

// A pooled connection that breaks while idle is replaced by the pool. Without a
// listener, Node.js treats this event as fatal and stops the whole server.
pool.on('error', (err) => console.error('Idle PostgreSQL connection lost:', err.message));

loginLimit.attach(pool);
pool.monitor = monitorPool(pool);
pool.isRemote = isRemote;

module.exports = pool;
