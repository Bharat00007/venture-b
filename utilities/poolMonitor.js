/**
 * Measures how the connection pool is used. Keeps only numbers: no SQL, no parameters and
 * nothing about the connection itself.
 */
const LOG_INTERVAL_MS = 60 * 1000;
const SLOW_TRANSACTION_MS = 5 * 1000;
/** Nothing in this application should need a connection for this long. */
const LEAK_SUSPECT_MS = 60 * 1000;

const isAcquireTimeout = (err) => /timeout exceeded when trying to connect|terminated due to connection timeout/i.test(err?.message);

const createTimer = () => ({ count: 0, totalMs: 0, maxMs: 0 });
const addTime = (timer, ms) => {
  timer.count++;
  timer.totalMs += ms;
  timer.maxMs = Math.max(timer.maxMs, ms);
};
const summarize = ({ count, totalMs, maxMs }) => ({
  count, averageMs: count ? Math.round(totalMs / count) : 0, maxMs: Math.round(maxMs),
});

/** Starts measuring a pool. Opens no connection itself. */
function monitorPool(pool) {
  const held = new Map(); // client -> { since, kind } while it is checked out
  const totals = {
    acquire: createTimer(), query: createTimer(), transaction: createTimer(),
    acquireTimeouts: 0, connectionErrors: 0, opened: 0, closed: 0, peakCheckedOut: 0, peakWaiting: 0,
  };
  let logged = { acquireTimeouts: 0, connectionErrors: 0 };
  let recent = { peakCheckedOut: 0, peakWaiting: 0 };

  const notePeaks = () => {
    for (const peaks of [totals, recent]) {
      peaks.peakCheckedOut = Math.max(peaks.peakCheckedOut, held.size);
      peaks.peakWaiting = Math.max(peaks.peakWaiting, pool.waitingCount);
    }
  };
  const acquired = (startedAt, kind, err, client) => {
    addTime(totals.acquire, performance.now() - startedAt);
    if (err) {
      if (isAcquireTimeout(err)) totals.acquireTimeouts++;
      else totals.connectionErrors++;
      return;
    }
    held.set(client, { since: performance.now(), kind });
    notePeaks();
  };

  // pool.query() asks for its connection with a callback, everyone else with a promise
  const connect = pool.connect.bind(pool);
  pool.connect = (callback) => {
    const startedAt = performance.now();
    const request = callback
      ? connect((err, client, done) => {
        acquired(startedAt, 'query', err, client);
        callback(err, client, done);
      })
      : connect().then(
        (client) => {
          acquired(startedAt, 'transaction', null, client);
          return client;
        },
        (err) => {
          acquired(startedAt, 'transaction', err);
          throw err;
        }
      );
    notePeaks();
    return request;
  };
  pool.on('release', (err, client) => {
    const use = held.get(client);
    if (!use) return;
    held.delete(client);
    const ms = performance.now() - use.since;
    addTime(totals[use.kind], ms);
    if (use.kind === 'transaction' && ms > SLOW_TRANSACTION_MS) {
      console.warn(`Database: a transaction kept its connection for ${Math.round(ms)} ms`);
    }
  });
  pool.on('connect', () => { totals.opened++; });
  pool.on('remove', () => { totals.closed++; });

  const oldestHeldMs = () => Math.round(Math.max(0, ...[...held.values()].map(({ since }) => performance.now() - since)));

  const getStats = () => ({
    pid: process.pid,
    max: pool.options.max,
    total: pool.totalCount,
    idle: pool.idleCount,
    checkedOut: held.size,
    waiting: pool.waitingCount,
    oldestCheckedOutMs: oldestHeldMs(),
    peakCheckedOut: totals.peakCheckedOut,
    peakWaiting: totals.peakWaiting,
    acquireTimeouts: totals.acquireTimeouts,
    connectionErrors: totals.connectionErrors,
    opened: totals.opened,
    closed: totals.closed,
    acquire: summarize(totals.acquire),
    query: summarize(totals.query),
    transaction: summarize(totals.transaction),
  });

  /** Writes one line, and only when requests had to wait or something went wrong since the last time. */
  const logTrouble = () => {
    const timeouts = totals.acquireTimeouts - logged.acquireTimeouts;
    const errors = totals.connectionErrors - logged.connectionErrors;
    const oldest = oldestHeldMs();
    if (recent.peakWaiting || timeouts || errors || oldest > LEAK_SUSPECT_MS) {
      console.warn(
        `Database pool: ${recent.peakCheckedOut}/${pool.options.max} in use at most, ${recent.peakWaiting} waiting at most, `
        + `${timeouts} timeouts, ${errors} connection errors in the last minute`
        + (oldest > LEAK_SUSPECT_MS ? `. A connection has been checked out for ${Math.round(oldest / 1000)} s, possibly a leak` : '')
      );
    }
    logged = { acquireTimeouts: totals.acquireTimeouts, connectionErrors: totals.connectionErrors };
    recent = { peakCheckedOut: held.size, peakWaiting: pool.waitingCount };
  };
  const startLogging = () => setInterval(logTrouble, LOG_INTERVAL_MS).unref();

  return { getStats, logTrouble, startLogging };
}

module.exports = { monitorPool };
