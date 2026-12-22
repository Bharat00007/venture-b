const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const { monitorPool } = require('./utilities/poolMonitor');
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

/*
 * The only pool of this process. YugabyteDB Aeon allows 15 connections per vCPU, shared by
 * everything that uses the cluster, and warns from 60%. So the maximum here, times the number
 * of processes, has to stay well below that. See "Database connections" in the deployment guide.
 */
const pool = new Pool({
  connectionString: connectionUrl.toString(),
  ...(Object.keys(sslConfig).length ? { ssl: sslConfig } : {}),
  application_name: `ventureflock-${process.env.NODE_ENV || 'development'}`, // tells the users of the database apart
  max: readLimit('DB_POOL_MAX', 5, { min: 1, max: 50 }),
  // Long enough to reuse connections between requests: opening one takes several round trips
  idleTimeoutMillis: readLimit('DB_POOL_IDLE_TIMEOUT_MS', 30000, { min: 1000, max: 600000 }),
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

pool.monitor = monitorPool(pool);

module.exports = pool;
