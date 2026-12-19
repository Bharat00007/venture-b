const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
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

const pool = new Pool({
  connectionString: connectionUrl.toString(),
  ...(Object.keys(sslConfig).length ? { ssl: sslConfig } : {}),
  keepAlive: true, // remote databases and firewalls drop silent connections
});

// A pooled connection that breaks while idle is replaced by the pool. Without a
// listener, Node.js treats this event as fatal and stops the whole server.
pool.on('error', (err) => console.error('Idle PostgreSQL connection lost:', err.message));

module.exports = pool;