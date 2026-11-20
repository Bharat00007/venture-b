const jwt = require('jsonwebtoken');
const { isUserTokenRevoked } = require('../utilities/tokenRevocation');
require('dotenv').config();

module.exports = async (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({
    success: false,
    message: 'No token provided',
    error: { code: 'MISSING_TOKEN' },
    data: {},
  });
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (await isUserTokenRevoked(decoded)) {
      return res.status(401).json({
        success: false,
        message: 'Session invalidated because account was deleted',
        error: { code: 'ACCOUNT_DELETED' },
        data: {},
      });
    }
    req.user = decoded;
    next();
  } catch (err) {
    res.status(401).json({
      success: false,
      message: 'Invalid token',
      error: { code: 'INVALID_TOKEN' },
      data: {},
    });
  }
};
