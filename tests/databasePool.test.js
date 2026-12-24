const { EventEmitter } = require('events');
const { Pool } = require('pg');
const { monitorPool } = require('../utilities/poolMonitor');

/** Stands in for a connection. `answers` maps SQL to an error or a delay. */
let answers;
let opened;
class FakeClient extends EventEmitter {
  constructor() {
    super();
    this._queryable = true;
    opened.push(this);
    this.sql = [];
  }

  connect(callback) { setImmediate(callback, answers.connect); }

  query(sql, values, callback) {
    this.sql.push(sql);
    const answer = answers[sql];
    const done = (cb) => setTimeout(() => cb(answer instanceof Error ? answer : null, { rows: [], rowCount: 0 }), answer?.delay ?? 1);
    if (typeof callback === 'function') return done(callback);
    return new Promise((resolve, reject) => { done((err, result) => (err ? reject(err) : resolve(result))); });
  }

  end(callback) { this.ended = true; callback?.(); return Promise.resolve(); }

  ref() {}

  unref() {}
}

let pool;
let transaction;
const createPool = (options = {}) => {
  pool = new Pool({ Client: FakeClient, max: 2, connectionTimeoutMillis: 60, ...options });
  pool.on('error', () => {});
  pool.monitor = monitorPool(pool);
  jest.resetModules();
  jest.doMock('../db', () => pool);
  transaction = require('../utilities/transaction');
};

beforeEach(() => {
  answers = {};
  opened = [];
  createPool();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  jest.restoreAllMocks();
  jest.dontMock('../db');
  if (!pool.ending) await pool.end();
});

describe('Transactions give their connection back', () => {
  test('after success, without closing it', async () => {
    await expect(transaction.inTransaction(async () => 'done')).resolves.toBe('done');
    expect(opened[0].sql).toEqual(['BEGIN', 'COMMIT']);
    expect(pool.monitor.getStats()).toMatchObject({ checkedOut: 0, idle: 1, total: 1 });
  });

  test('after an error, rolled back', async () => {
    await expect(transaction.inTransaction(async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(opened[0].sql).toEqual(['BEGIN', 'ROLLBACK']);
    expect(pool.monitor.getStats()).toMatchObject({ checkedOut: 0, idle: 1 });
  });

  test('a failed COMMIT is an error, and the connection is free again', async () => {
    answers.COMMIT = new Error('lost');
    await expect(transaction.inTransaction(async () => {})).rejects.toThrow('lost');
    expect(pool.monitor.getStats().checkedOut).toBe(0);
  });

  test('a connection that cannot be rolled back is closed instead of reused', async () => {
    answers.ROLLBACK = new Error('Query read timeout');
    await expect(transaction.inTransaction(async () => { throw new Error('first'); })).rejects.toThrow('first');
    expect(opened[0].ended).toBe(true);
    expect(pool.monitor.getStats()).toMatchObject({ checkedOut: 0, total: 0 });
  });

  test('only conflicts are tried again', async () => {
    const conflict = Object.assign(new Error('conflict'), { code: '40001' });
    const work = jest.fn().mockRejectedValueOnce(conflict).mockResolvedValue('second');
    await expect(transaction.inTransaction(work)).resolves.toBe('second');
    const broken = jest.fn().mockRejectedValue(Object.assign(new Error('gone'), { code: 'ECONNRESET' }));
    await expect(transaction.inTransaction(broken)).rejects.toThrow('gone');
    expect(broken).toHaveBeenCalledTimes(1);
  });
});

describe('Pool limits', () => {
  test('never opens more than the maximum, and serves everyone waiting', async () => {
    createPool({ connectionTimeoutMillis: 5000 });
    await Promise.all(Array.from({ length: 50 }, () => pool.query('SELECT 1')));
    const stats = pool.monitor.getStats();
    expect(stats).toMatchObject({ total: 2, checkedOut: 0, waiting: 0, peakCheckedOut: 2, acquireTimeouts: 0 });
    expect(stats.peakWaiting).toBeGreaterThan(0);
    expect(stats.query.count).toBe(50);
  });

  test('waiting for a connection ends after the timeout, and is counted', async () => {
    const held = [await pool.connect(), await pool.connect()];
    await expect(pool.query('SELECT 1')).rejects.toThrow(/timeout/);
    expect(pool.monitor.getStats()).toMatchObject({ checkedOut: 2, waiting: 0, acquireTimeouts: 1 });
    pool.monitor.logTrouble();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('1 timeouts'));
    held.forEach((client) => client.release());
    await expect(pool.query('SELECT 1')).resolves.toBeDefined();
  });

  test('recovers after the database refused connections', async () => {
    answers.connect = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    await expect(pool.query('SELECT 1')).rejects.toThrow('refused');
    expect(pool.monitor.getStats()).toMatchObject({ total: 0, checkedOut: 0, connectionErrors: 1 });
    delete answers.connect;
    await expect(pool.query('SELECT 1')).resolves.toBeDefined();
  });

  test('says nothing while everything is fine, also when many requests arrive at once', async () => {
    createPool({ connectionTimeoutMillis: 5000 });
    await Promise.all(Array.from({ length: 20 }, () => pool.query('SELECT 1')));
    pool.monitor.logTrouble();
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe('Warnings', () => {
  const warnings = () => console.warn.mock.calls.flat().join('\n');

  test('about connections that are all in use for long', async () => {
    const held = [await pool.connect(), await pool.connect()];
    for (let i = 0; i < 3; i++) pool.monitor.sample();
    pool.monitor.logTrouble();
    expect(warnings()).toMatch(/all connections were in use most of the time.*2\/2 in use/);
    held.forEach((client) => client.release());
    console.warn.mockClear();
    for (let i = 0; i < 3; i++) pool.monitor.sample();
    pool.monitor.logTrouble();
    expect(console.warn).not.toHaveBeenCalled();
  });

  test('about connections that are opened again and again', async () => {
    for (let i = 0; i < 10; i++) (await pool.connect()).release(new Error('close it'));
    pool.monitor.logTrouble();
    expect(warnings()).toContain('10 connections opened');
  });

  test('about a database that is not available', async () => {
    answers.connect = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    await expect(pool.query('SELECT 1')).rejects.toThrow('refused');
    pool.monitor.logTrouble();
    expect(warnings()).toContain('1 connection errors');
  });
});

// Every login needs a server connection of its own on YugabyteDB
describe('Logins at the same time', () => {
  const { LoginLimit } = require('../utilities/limitLogins');
  let limit;
  const createLimited = (options) => {
    limit = new LoginLimit(2);
    createPool({ max: 5, connectionTimeoutMillis: 5000, ...options, Client: limit.clientClass(FakeClient) });
    limit.attach(pool);
  };

  test('are at most two, and the pool still grows to its maximum when needed', async () => {
    createLimited();
    const clients = await Promise.all(Array.from({ length: 5 }, () => pool.connect()));
    expect(limit.peakOpening).toBe(2);
    expect(pool.monitor.getStats()).toMatchObject({ total: 5, checkedOut: 5, waiting: 0 });
    clients.forEach((client) => client.release());
  });

  test('do not hold up requests that a free connection can serve', async () => {
    createLimited();
    await Promise.all(Array.from({ length: 50 }, () => pool.query('SELECT 1')));
    expect(limit.peakOpening).toBeLessThanOrEqual(2);
    expect(pool.monitor.getStats()).toMatchObject({ checkedOut: 0, waiting: 0, acquireTimeouts: 0 });
  });

  test('that fail make room for the next ones', async () => {
    createLimited();
    answers.connect = new Error('refused');
    const results = await Promise.allSettled(Array.from({ length: 7 }, () => pool.connect()));
    expect(results.every(({ status }) => status === 'rejected')).toBe(true);
    expect(limit.opening).toBe(0);
    delete answers.connect;
    await expect(pool.query('SELECT 1')).resolves.toBeDefined();
  });

  test('waiting for one ends after the timeout', async () => {
    createLimited({ connectionTimeoutMillis: 60 });
    const held = await Promise.all(Array.from({ length: 5 }, () => pool.connect()));
    await expect(pool.connect()).rejects.toThrow(/timeout/);
    held.forEach((client) => client.release());
  });

  test('closing the pool while connections open leaves none behind', async () => {
    createLimited();
    const queries = Array.from({ length: 5 }, () => pool.query('SELECT 1').catch(() => {}));
    await queries[0];
    await pool.end();
    expect(opened.every((client) => client.ended)).toBe(true);
  });
});

describe('Waiting for the database at startup', () => {
  test('tries again with a limit, but not after a wrong password', async () => {
    const { waitForDatabase } = require('../utilities/waitForDatabase');
    const query = jest.spyOn(pool, 'query');
    query.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ rows: [] });
    await waitForDatabase({ firstDelayMs: 1 });
    expect(query).toHaveBeenCalledTimes(2);

    query.mockReset().mockRejectedValue(new Error('down'));
    await expect(waitForDatabase({ attempts: 3, firstDelayMs: 1 })).rejects.toThrow('down');
    expect(query).toHaveBeenCalledTimes(3);

    query.mockReset().mockRejectedValue(Object.assign(new Error('password'), { code: '28P01' }));
    await expect(waitForDatabase({ firstDelayMs: 1 })).rejects.toThrow('password');
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('Pool settings', () => {
  const load = (env) => {
    const before = { ...process.env };
    Object.assign(process.env, { DATABASE_URL: 'postgresql://user@127.0.0.1:1/none' }, env);
    let options;
    try {
      jest.isolateModules(() => { options = jest.requireActual('../db').options; });
    } finally {
      process.env = before;
    }
    return options;
  };

  test('are conservative by default and can be changed', () => {
    expect(load({ DB_POOL_MAX: '' })).toMatchObject({ max: 5, min: 0, connectionTimeoutMillis: 10000 });
    expect(load({ DB_POOL_MAX: '3' }).max).toBe(3);
  });

  test('a developer\'s computer takes less of a remote database', () => {
    const remote = { DATABASE_URL: 'postgresql://user@db.example.com:5433/none', DB_POOL_MAX: '' };
    expect(load({ ...remote, NODE_ENV: 'development' }).max).toBe(2);
    expect(load({ ...remote, NODE_ENV: 'production' }).max).toBe(5);
  });

  test('tests never use a remote database from .env', () => {
    const before = { ...process.env };
    try {
      delete process.env.TEST_DATABASE_URL;
      delete process.env.TEST_REDIS_URL;
      process.env.DATABASE_URL = 'postgresql://user@db.example.com:5433/live';
      process.env.REDIS_URL = 'rediss://cache.example.com:6379';
      jest.isolateModules(() => { require('./helpers/limitPool'); });
      expect(new URL(process.env.DATABASE_URL).hostname).toBe('127.0.0.1');
      expect(new URL(process.env.REDIS_URL).hostname).toBe('127.0.0.1');
    } finally {
      process.env = before;
    }
  });

  test.each(['0', '-1', 'abc', '1000', '2.5'])('DB_POOL_MAX=%s is refused', (value) => {
    expect(() => load({ DB_POOL_MAX: value })).toThrow('DB_POOL_MAX');
  });
});
