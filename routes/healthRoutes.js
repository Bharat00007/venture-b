const express = require('express');
const router = express.Router();
const pool = require('../db');
const { redisClient } = require('../redis/redisClient');

/**
 * GET /api/health/live
 * Liveness probe: verifies that the Express process is running and responding to HTTP requests.
 * Used by Render / orchestrator health checks.
 */
router.get('/live', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /api/health/ready
 * Readiness probe: checks critical dependent backing services (PostgreSQL pool and Redis).
 * Returns 200 when ready to accept user traffic, or 503 when dependencies are unreachable.
 */
router.get('/ready', async (req, res) => {
  const checks = {
    database: 'unknown',
    redis: 'not_configured',
  };
  let isReady = true;

  // 1. Check PostgreSQL Database connection
  try {
    const dbStart = Date.now();
    await pool.query('SELECT 1');
    checks.database = `ok (${Date.now() - dbStart}ms)`;
  } catch (dbErr) {
    checks.database = 'error';
    isReady = false;
  }

  // 2. Check Redis connection if client exists and is connected
  try {
    if (redisClient && redisClient.isOpen) {
      const redisStart = Date.now();
      await redisClient.ping();
      checks.redis = `ok (${Date.now() - redisStart}ms)`;
    } else if (process.env.REDIS_URL) {
      checks.redis = 'disconnected';
    }
  } catch (redisErr) {
    checks.redis = 'error';
    // If Redis is non-fatal in local dev, we don't necessarily fail readiness unless in strict prod
    if (process.env.NODE_ENV === 'production') {
      isReady = false;
    }
  }

  const statusCode = isReady ? 200 : 503;
  res.status(statusCode).json({
    status: isReady ? 'ready' : 'unavailable',
    timestamp: new Date().toISOString(),
    checks,
  });
});

/**
 * GET /api/health
 * General status route for backward compatibility with existing monitors.
 */
router.get('/', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'ventureflock-backend',
    timestamp: new Date().toISOString(),
  });
});

module.exports = router;
