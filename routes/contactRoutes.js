const express = require('express');
const router = express.Router();
const nodemailer = require('nodemailer');
const { body, validationResult } = require('express-validator');
const { contactLimiter } = require('../utilities/rateLimit');

const smtpPort = Number(process.env.SMTP_PORT) || 465;

// Configure Nodemailer transporter consistently with emailUtils.js
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: smtpPort,
  secure: smtpPort === 465,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

// POST /api/contact
router.post(
  '/',
  contactLimiter,
  [
    body('message')
      .trim()
      .notEmpty()
      .withMessage('Message is required')
      .isLength({ max: 5000 })
      .withMessage('Message must be 5000 characters or fewer'),
    body('name').optional({ values: 'falsy' }).trim().isLength({ max: 120 }).withMessage('Name is too long'),
    body('email').optional({ values: 'falsy' }).trim().isEmail().withMessage('Please provide a valid email address'),
    body('company').optional({ values: 'falsy' }).trim().isLength({ max: 160 }).withMessage('Company name is too long'),
    body('type').optional({ values: 'falsy' }).isIn(['contact', 'feedback']).withMessage('Invalid submission type'),
    body('category')
      .optional({ values: 'falsy' })
      .isIn(['feature', 'bug', 'improvement', 'general'])
      .withMessage('Invalid feedback category'),
    body('rating')
      .optional({ values: 'null' })
      .isInt({ min: 0, max: 5 })
      .withMessage('Rating must be between 0 and 5'),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      const firstMsg = errors.array()[0]?.msg || 'Invalid form submission';
      return res.status(400).json({
        success: false,
        message: firstMsg,
        errors: errors.array(),
      });
    }

    const {
      name = 'Anonymous',
      email = 'noreply@ventureflock.com',
      message,
      type = 'contact',
      category,
      rating,
      company,
    } = req.body;

    let subject = 'New Website Message';
    if (type === 'feedback') {
      subject = category ? `New Website Feedback [${category}]` : 'New Website Feedback';
      if (rating != null && Number(rating) > 0) {
        subject += ` (${rating}/5)`;
      }
    }

    let bodyText = `Name: ${name}\nEmail: ${email}\n`;
    if (company) {
      bodyText += `Company: ${company}\n`;
    }
    if (type) {
      bodyText += `Type: ${type}\n`;
    }
    if (category) {
      bodyText += `Category: ${category}\n`;
    }
    if (rating != null) {
      bodyText += `Rating: ${rating}/5\n`;
    }
    bodyText += `Message: ${message}`;

    const senderAddress = process.env.SMTP_FROM || process.env.SMTP_USER || 'no-reply@ventureflock.com';
    const recipientAddress = process.env.CONTACT_EMAIL || 'contact@ventureflock.com';

    try {
      await transporter.sendMail({
        from: senderAddress,
        to: recipientAddress,
        ...(email && email !== 'noreply@ventureflock.com' ? { replyTo: email } : {}),
        subject,
        text: bodyText,
      });

      return res.status(200).json({
        success: true,
        message: 'Email sent successfully',
      });
    } catch (error) {
      console.error('Error sending contact/feedback email:', error.message);
      return res.status(500).json({
        success: false,
        message: 'Failed to send email. Please try again later.',
        error: 'EMAIL_SEND_FAILED',
      });
    }
  }
);

module.exports = router;
