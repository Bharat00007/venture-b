const { Client } = require('pg');

/**
 * Opens at most `atOnce` connections at the same time. Whoever waits gets the first connection
 * that is free or new.
 *
 * Every login needs a server process of its own on YugabyteDB, which stays for three more
 * minutes and counts as a server connection. With all connections of a pool opened together,
 * a few visitors after a quiet time took most of what a small cluster allows.
 */
class LoginLimit {
  constructor(atOnce) {
    this.atOnce = atOnce;
    this.opening = 0;
    this.peakOpening = 0;
  }

  /** The class to give the pool as its Client. */
  clientClass(Base = Client) {
    const limit = this;
    return class extends Base {
      connect(callback) {
        limit.opening++;
        limit.peakOpening = Math.max(limit.peakOpening, limit.opening);
        super.connect((err) => {
          limit.opening--;
          callback(err);
          // The next one waiting may open a connection now
          setImmediate(() => limit.pool._pulseQueue());
        });
      }
    };
  }

  /**
   * pg-pool has no option for this. It asks _isFull() before it opens a connection, and otherwise
   * queues the request with the usual timeout. tests/databasePool.test.js fails if that changes.
   */
  attach(pool) {
    this.pool = pool;
    const isFull = pool._isFull.bind(pool);
    pool._isFull = () => this.opening >= this.atOnce || isFull();
  }
}

module.exports = { LoginLimit };
