const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const authMiddleware = require('../middleware/authMiddleware');
const uploadFilesToR2 = require('../utilities/uploadFilesToR2');
const pool = require('../db');

const router = express.Router();

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = './uploads/';
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const safeExt = path.extname(file.originalname).toLowerCase();
    const userId = req.user?.userId || 'unknown';
    cb(null, `avatar_${userId}_${Date.now()}${safeExt}`);
  }
});

const fileFilter = (req, file, cb) => {
  const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];
  if (allowedMimes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Invalid avatar file type. Only JPEG, PNG, and WEBP images are allowed.'), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
});

router.post('/upload-avatar', authMiddleware, upload.single('avatar'), async (req, res) => {
  const file = req.file;
  if (!file) {
    return res.status(400).json({ error: 'No avatar file uploaded' });
  }

  const userId = req.user.userId;
  const safeExt = path.extname(file.originalname).toLowerCase();
  const keyName = `avatars/${userId}${safeExt}`;

  try {
    console.log(`Uploading avatar for user ${userId} with key ${keyName}`);
    // Upload to R2 (uploadFilesToR2 will unlink local file)
    // The version below gives every new picture its own URL, so browsers can keep this one
    const avatarUrl = await uploadFilesToR2(file.path, keyName, file.mimetype, 'public, max-age=31536000, immutable');
    // Append version query param so browser & R2 CDN caches serve the new image immediately
    const separator = avatarUrl.includes('?') ? '&' : '?';
    const databaseUrl = `${avatarUrl}${separator}v=${Date.now()}`;
    await pool.query(`UPDATE users SET avatar_url = $1 WHERE id = $2`, [databaseUrl, userId]);

    res.json({ message: 'Avatar uploaded successfully', url: databaseUrl });
  } catch (err) {
    console.error('Avatar upload error:', err);
    res.status(500).json({ error: 'Failed to upload avatar' });
  } finally {
    // Extra safety: ensure local file is cleaned up
    try {
      if (file && fs.existsSync(file.path)) {
        fs.unlinkSync(file.path);
      }
    } catch (e) {}
  }
});

module.exports = router;
