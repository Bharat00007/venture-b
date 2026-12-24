// Tests add and delete accounts. backend/.env may point at the database of the live website, so
// they never use a remote database or Redis from there, only one named for tests, or a local one.
require('dotenv').config();
const { isLocalHostname } = require('../../utilities/envConfig');

const isLocal = (url) => {
  try {
    return isLocalHostname(new URL(url).hostname);
  } catch {
    return false;
  }
};
const useTestService = (name, testUrl, localUrl) => {
  if (testUrl) process.env[name] = testUrl;
  else if (!isLocal(process.env[name])) process.env[name] = localUrl;
};
useTestService('DATABASE_URL', process.env.TEST_DATABASE_URL, 'postgresql://postgres@127.0.0.1:5432/ventureflock_test');
useTestService('REDIS_URL', process.env.TEST_REDIS_URL, 'redis://127.0.0.1:6379/15');

// Every test file gets a pool of its own, and most leave it open
process.env.DB_POOL_MAX ||= '2';
process.env.DB_POOL_IDLE_TIMEOUT_MS ||= '1000';
