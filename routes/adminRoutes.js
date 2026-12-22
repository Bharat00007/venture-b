const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middleware/verifyToken');
const { adminDashboard, databasePool } = require('../controllers/adminController');

// Protect this route so only admins can access
router.get('/admin-only', verifyToken(['admin']), adminDashboard);

// How this process uses its database connections. Numbers only.
router.get('/database-pool', verifyToken(['admin']), databasePool);

// Protect this route so both users and admins can access
router.get('/user-or-admin', verifyToken(['user', 'admin']), adminDashboard);

module.exports = router;
