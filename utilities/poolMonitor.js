/**
 * Measures how the connection pool is used. Keeps only numbers: no SQL, no parameters and
 * nothing about the connection itself.
 */
const LOG_INTERVAL_MS = 60 * 1000;
const SAMPLE_INTERVAL_MS = 5 * 1000;
const SLOW_TRANSACTION_MS = 5 * 1000;
const SLOW_QUERY_MS = 2 * 1000;
/** Waiting shortly for a connection is normal when many requests arrive at once. */
const LONG_WAIT_MS = 5 * 1000;
/** So many new connections in a minute mean that they are closed again instead of being reused. */
const MANY_OPENED = 10;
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
    acquireTimeouts: 0, connectionErrors: 0, slowQueries: 0, opened: 0, closed: 0, peakCheckedOut: 0, peakWaiting: 0,
  };
  const newMinute = () => ({ peakCheckedOut: held.size, peakWaiting: pool.waitingCount, longestWaitMs: 0, samples: 0, fullSamples: 0 });
  let logged = { ...totals };
  let recent = newMinute();

  const notePeaks = () => {
    for (const peaks of [totals, recent]) {
      peaks.peakCheckedOut = Math.max(peaks.peakCheckedOut, held.size);
      peaks.peakWaiting = Math.max(peaks.peakWaiting, pool.waitingCount);
    }
  };
  const acquired = (startedAt, kind, err, client) => {
    const waitedMs = performance.now() - startedAt;
    addTime(totals.acquire, waitedMs);
    recent.longestWaitMs = Math.max(recent.longestWaitMs, waitedMs);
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
    if (use.kind === 'query' && ms > SLOW_QUERY_MS) totals.slowQueries++;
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
    slowQueries: totals.slowQueries,
    opened: totals.opened,
    closed: totals.closed,
    acquire: summarize(totals.acquire),
    query: summarize(totals.query),
    transaction: summarize(totals.transaction),
  });

  const sample = () => {
    recent.samples++;
    if (held.size >= pool.options.max) recent.fullSamples++;
  };

  /** Writes one line that says what is wrong, and nothing while all is well. Covers the time since the last call. */
  const logTrouble = () => {
    const since = (name) => totals[name] - logged[name];
    const oldest = oldestHeldMs();
    const problems = [
      since('acquireTimeouts') && `${since('acquireTimeouts')} timeouts while waiting for a connection`,
      since('connectionErrors') && `${since('connectionErrors')} connection errors, is the database available?`,
      since('slowQueries') && `${since('slowQueries')} queries took more than ${SLOW_QUERY_MS / 1000} s`,
      recent.longestWaitMs > LONG_WAIT_MS && `a request waited ${Math.round(recent.longestWaitMs)} ms for a connection`,
      recent.fullSamples > 1 && recent.fullSamples * 2 > recent.samples && 'all connections were in use most of the time',
      since('opened') >= MANY_OPENED && `${since('opened')} connections opened, they are not being reused`,
      oldest > LEAK_SUSPECT_MS && `a connection has been checked out for ${Math.round(oldest / 1000)} s, possibly a leak`,
    ].filter(Boolean);
    if (problems.length) {
      console.warn(
        `Database pool: ${problems.join('; ')} (last minute: ${recent.peakCheckedOut}/${pool.options.max} in use `
        + `and ${recent.peakWaiting} waiting at most)`
      );
    }
    logged = { ...totals };
    recent = newMinute();
  };

  const startLogging = () => {
    const { max, idleTimeoutMillis, connectionTimeoutMillis, query_timeout: queryTimeoutMs } = pool.options;
    // PM2 sets the number. Each further process has a pool of its own.
    const instance = process.env.NODE_APP_INSTANCE;
    console.log(
      `Database pool: at most ${max} connections in this process (pid ${process.pid}${instance ? `, instance ${instance}` : ''}, `
      + `${process.env.NODE_ENV || 'development'}), closed after ${idleTimeoutMillis / 1000} s without use, `
      + `waiting at most ${connectionTimeoutMillis / 1000} s, queries at most ${queryTimeoutMs / 1000} s`
    );
    if (Number(instance) > 0) {
      console.warn('Database pool: this is not the only server process. Every one uses that many connections.');
    }
    setInterval(sample, SAMPLE_INTERVAL_MS).unref();
    setInterval(logTrouble, LOG_INTERVAL_MS).unref();
  };

  return { getStats, sample, logTrouble, startLogging };
}

module.exports = { monitorPool };
