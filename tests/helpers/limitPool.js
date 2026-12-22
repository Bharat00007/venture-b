// Every test file gets a pool of its own, and most leave it open. Kept small, a run needs few
// connections of a database that others use as well.
process.env.DB_POOL_MAX ||= '2';
process.env.DB_POOL_IDLE_TIMEOUT_MS ||= '1000';
