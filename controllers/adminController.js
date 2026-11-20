exports.adminDashboard = async (req, res) => {
  res.json({
    success: true,
    message: 'Welcome to the Admin Portal',
    user: { id: req.user.userId, role: req.user.role }
  });
};

