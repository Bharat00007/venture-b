const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const postController = require('../controllers/postControllers');
const authMiddleware = require('../middleware/authMiddleware');

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, 'uploads/');
  },
  filename: function (req, file, cb) {
    const safeExt = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${safeExt}`);
  }
});

const fileFilter = (req, file, cb) => {
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file type. Only JPEG, PNG, WEBP, and GIF images are allowed.'), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
});

router.get('/', authMiddleware, postController.getAllPosts);

router.post('/questions', authMiddleware, upload.single('image'), postController.createPost);
router.post('/ideas', authMiddleware, upload.single('image'), postController.createPost);
router.post('/discussions', authMiddleware, upload.single('image'), postController.createPost);

router.get('/like/:postId/status', authMiddleware, postController.hasUserLiked);
router.post('/like/:postId', authMiddleware, postController.toggleLike);

router.get('/bookmarks', authMiddleware, postController.getBookmarks);
router.post('/bookmark/:postId', authMiddleware, postController.toggleBookmark);

router.get('/mine', authMiddleware, postController.getMyPosts);
router.get('/commented', authMiddleware, postController.getCommentedPosts);
router.get('/liked', authMiddleware, postController.getLikedPosts);

// Views and user history - MUST be before /:postId to avoid route shadowing
router.post('/view/:postId', authMiddleware, postController.incrementViewCount);
router.get('/views/user', authMiddleware, postController.getUserPostViews);

router.get('/publicposts/:userId', authMiddleware, postController.getPublicProfilePosts);

// Single post operations - registered AFTER specific subpaths
router.get('/:postId', authMiddleware, postController.getPostById);
router.delete('/:postId', authMiddleware, postController.deletePost);

module.exports = router;
