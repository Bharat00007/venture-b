const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { loginLimiter, registerLimiter, passwordResetLimiter } = require('../utilities/rateLimit');
const { sanitizeLogin } = require('../utilities/sanitizeInputs');

router.get('/nda', authController.getCurrentNda);
router.post('/register', registerLimiter, authController.register);
router.get('/verify-email', authController.verifyEmail);
router.post('/login', loginLimiter, sanitizeLogin, authController.login);
router.post('/refresh', authController.refresh);
router.post('/logout', authController.logout);
router.post('/send-password-reset', passwordResetLimiter, authController.sendPasswordReset);
router.post('/reset-password', passwordResetLimiter, authController.resetPassword);

module.exports = router;
