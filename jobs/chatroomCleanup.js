/**
 * Archives deleted chat rooms and purges them once their retention period is over.
 *
 * Runs inside the server, shortly after it starts and then every ten minutes. What there is
 * to do comes from the database, so a restart loses nothing, and leases keep several
 * servers from doing the same work twice. Outside production it runs only when
 * CHATROOM_CLEANUP_ENABLED=true, so that a developer's computer does not purge a shared
 * database unasked. Can also be run by hand:
 *
 *   npm run chat:cleanup                 do now what is due
 *   npm run chat:cleanup -- --check      only test that archives can be stored, read and removed
 */
const { randomUUID } = require('crypto');
const pool = require('../db');
const storage = require('../utilities/archiveStorage');
const format = require('../utilities/chatroomArchiveFormat');
const { getRetentionDays, listDueDeletions, processDeletion } = require('../models/chatroomArchiveModel');

const INTERVAL_MS = 10 * 60 * 1000;
const FIRST_RUN_MS = 15 * 1000;

let running = null;

async function run() {
  const ids = await listDueDeletions();
  let failed = 0;
  for (const id of ids) {
    if ((await processDeletion(id))?.last_error) failed++;
  }
  if (ids.length) console.log(`Chat room cleanup: ${ids.length} processed, ${failed} failed`);
  return { processed: ids.length, failed };
}

/** One run at a time. A call during a run gets the result of that run. */
function runChatroomCleanup() {
  running ??= run().finally(() => { running = null; });
  return running;
}

const isEnabled = () => {
  const setting = process.env.CHATROOM_CLEANUP_ENABLED;
  return setting ? setting === 'true' : process.env.NODE_ENV === 'production';
};

/** Does now what is due, where the job is enabled. Handles its own errors. */
function runInBackground() {
  if (isEnabled()) runChatroomCleanup().catch((err) => console.error('Chat room cleanup failed:', err.message));
}

function startChatroomCleanup() {
  getRetentionDays(); // a wrong setting should be noticed at the start, not when a room is deleted
  if (!isEnabled()) {
    console.log('Chat room cleanup is off (it runs in production or with CHATROOM_CLEANUP_ENABLED=true)');
    return;
  }
  setTimeout(runInBackground, FIRST_RUN_MS).unref();
  setInterval(runInBackground, INTERVAL_MS).unref();
}

async function checkStorage() {
  const bucket = storage.archiveBucket();
  const name = `chatroomArchives/check/${randomUUID()}.bin`;
  const key = format.createKey();
  await storage.put(bucket, name, await format.pack([{ type: 'check' }], key, 'check'));
  try {
    const [record] = await format.unpack(await storage.get(bucket, name), key, 'check');
    if (record.type !== 'check') throw new Error('The test archive came back changed');
  } finally {
    await storage.remove(bucket, name);
  }
  if (await storage.get(bucket, name)) throw new Error('The test archive could not be removed');
  console.log(`Archive storage works. Bucket: ${bucket}, retention: ${getRetentionDays()} days.`);
}

if (require.main === module) {
  const { connectRedis, redisClient } = require('../redis/redisClient');
  (async () => {
    if (process.argv.includes('--check')) return checkStorage();
    await connectRedis();
    const { processed, failed } = await runChatroomCleanup();
    console.log(`${processed} processed, ${failed} failed.`);
    if (failed) process.exitCode = 1;
  })()
    .catch((err) => {
      console.error('Chat room cleanup failed:', err.message);
      process.exitCode = 1;
    })
    .finally(async () => {
      if (redisClient.isOpen) await redisClient.close();
      await pool.end();
    });
}

module.exports = { runChatroomCleanup, runInBackground, startChatroomCleanup };
