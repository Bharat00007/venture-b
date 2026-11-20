const { body } = require('express-validator');

const sanitizeLogin = [
  body('email').trim().isEmail().normalizeEmail(),
  body('password').isString().notEmpty(),
];

module.exports = {
  sanitizeLogin,
};
