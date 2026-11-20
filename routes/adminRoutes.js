const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middleware/verifyToken');
const { adminDashboard } = require('../controllers/adminController');

// Protect this route so only admins can access
router.get('/admin-only', verifyToken(['admin']), adminDashboard);

// Protect this route so both users and admins can access
router.get('/user-or-admin', verifyToken(['user', 'admin']), adminDashboard);

module.exports = router;
