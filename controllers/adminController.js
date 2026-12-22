const pool = require('../db');

exports.adminDashboard = async (req, res) => {
  res.json({
    success: true,
    message: 'Welcome to the Admin Portal',
    user: { id: req.user.userId, role: req.user.role }
  });
};

exports.databasePool = (req, res) => {
  res.set('Cache-Control', 'no-store').json({ success: true, pool: pool.monitor.getStats() });
};
