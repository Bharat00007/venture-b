const { verifyToken } = require('./verifyToken');

/**
 * Role-based authorization middleware
 * Usage: router.get('/admin', verifyToken(['admin']), handler)
 * Or: router.use(requireRole(['admin', 'moderator']))
 */
function requireRole(allowedRoles = []) {
  return (req, res, next) => {
    if (!req.user || !req.user.role) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: No role assigned',
        error: { code: 'FORBIDDEN' }
      });
    }
    if (allowedRoles.length > 0 && !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: Insufficient permissions',
        error: { code: 'FORBIDDEN' }
      });
    }
    next();
  };
}

module.exports = { requireRole, verifyToken };
