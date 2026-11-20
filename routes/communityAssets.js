const { resolveCommunity } = require('../utilities/slugUtils');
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
    const field = file.fieldname === 'logo' ? 'logo' : 'banner';
    cb(null, `${field}_${Date.now()}_${Math.round(Math.random() * 1e9)}${safeExt}`);
  }
});

const fileFilter = (req, file, cb) => {
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file type. Only JPEG, PNG, and WEBP images are allowed.'), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit
});

async function deleteOldAssetFromR2(oldUrl, r2Prefix) {
  if (!oldUrl) return;
  try {
    const urlParts = oldUrl.split('/');
    const keyIndex = urlParts.findIndex(part => part === r2Prefix);
    if (keyIndex === -1) return;
    const key = urlParts.slice(keyIndex).join('/');
    if (typeof uploadFilesToR2.deleteFromR2 === 'function') {
      await uploadFilesToR2.deleteFromR2(key);
    }
  } catch (err) {
    console.error('Failed to delete old asset from R2:', err);
  }
}

router.post(
  '/upload-community-assets/:communityId',
  authMiddleware,
  upload.fields([{ name: 'logo', maxCount: 1 }, { name: 'banner', maxCount: 1 }]),
  async (req, res) => {
    const { communityId: rawParam } = req.params;
    const files = req.files;

    try {
      const comm = await resolveCommunity(rawParam);
      if (!comm) {
        return res.status(404).json({ error: 'Community not found' });
      }
      const communityId = comm.id;
      // Authorization Check: Must be community creator or admin member
      const adminCheck = await pool.query(
        `SELECT role FROM community_members WHERE community_id = $1 AND user_id = $2`,
        [communityId, req.user.userId]
      );
      const ownerCheck = await pool.query(
        `SELECT created_by FROM communities WHERE id = $1`,
        [communityId]
      );

      if (ownerCheck.rows.length === 0) {
        return res.status(404).json({ error: 'Community not found' });
      }

      const isOwner = ownerCheck.rows[0].created_by === req.user.userId;
      const isAdmin = adminCheck.rows.length > 0 && adminCheck.rows[0].role === 'admin';

      if (!isOwner && !isAdmin) {
        return res.status(403).json({ error: 'Only community administrators can update community assets.' });
      }

      // Fetch current logo and banner URLs
      const current = ownerCheck.rows[0] || {};

      let logo_url = null;
      let banner_url = null;

      if (files?.logo && files.logo[0]) {
        const logoFile = files.logo[0];
        const logoExt = path.extname(logoFile.originalname).toLowerCase();
        const logoKey = `logos/${communityId}${logoExt}`;
        await uploadFilesToR2(logoFile.path, logoKey, logoFile.mimetype);
        logo_url = uploadFilesToR2.getR2PublicUrl(logoKey);
      }

      if (files?.banner && files.banner[0]) {
        const bannerFile = files.banner[0];
        const bannerExt = path.extname(bannerFile.originalname).toLowerCase();
        const bannerKey = `banners/${communityId}${bannerExt}`;
        await uploadFilesToR2(bannerFile.path, bannerKey, bannerFile.mimetype);
        banner_url = uploadFilesToR2.getR2PublicUrl(bannerKey);
      }

      // Update DB
      await pool.query(
        `UPDATE communities SET 
          logo_url = COALESCE($1, logo_url), 
          banner_url = COALESCE($2, banner_url) 
         WHERE id = $3`,
        [logo_url, banner_url, communityId]
      );

      res.json({
        message: 'Community assets uploaded successfully',
        logo_url: logo_url,
        banner_url: banner_url
      });
    } catch (err) {
      console.error('Upload assets error:', err);
      res.status(500).json({ error: 'Failed to upload assets' });
    } finally {
      // Ensure local files are cleaned up
      try {
        if (files?.logo?.[0]?.path && fs.existsSync(files.logo[0].path)) {
          fs.unlinkSync(files.logo[0].path);
        }
        if (files?.banner?.[0]?.path && fs.existsSync(files.banner[0].path)) {
          fs.unlinkSync(files.banner[0].path);
        }
      } catch (e) {}
    }
  }
);

module.exports = router;
