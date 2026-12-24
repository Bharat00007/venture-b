const pool = require('../db');
const uploadFileToR2 = require('../utilities/uploadFilesToR2'); // Assuming you have a utility to handle R2 uploads
const path = require('path');
const { retryOnConflict } = require('../utilities/transaction');
const { parseId, setLike } = require('../utilities/likes');
const { randomUUID } = require('crypto');
const { canSeePost, filterWhoCanSee } = require('../utilities/postAccess');
const { getUserCommunityRole } = require('../models/communityAccessModel');

// What the viewer ($1) did with each post. Every post list returns both, so that
// all views show the same state.
const VIEWER_STATE = `
        EXISTS (
          SELECT 1 FROM post_likes WHERE post_likes.post_id = posts.id AND post_likes.user_id = $1
        ) AS liked,
        EXISTS (
          SELECT 1 FROM post_bookmarks WHERE post_bookmarks.post_id = posts.id AND post_bookmarks.user_id = $1
        ) AS bookmarked`;

/**
 * The community a new post is for, and who may see it. Null for a general post.
 * Resolves to { error, status } when the user may not post it like that.
 */
async function resolvePostCommunity({ community_id: rawId, visibility }, userId) {
  if (rawId === undefined || rawId === null || rawId === '') return null;
  const communityId = parseId(rawId);
  const access = communityId && await getUserCommunityRole(communityId, userId);
  if (!access?.exists) return { status: 404, error: 'Community not found' };
  if (!access.isMember) return { status: 403, error: 'Only members can post in this community.' };

  const isPrivate = access.privacy === 'private';
  const chosen = visibility || (isPrivate ? 'members' : 'public');
  if (!['members', 'public'].includes(chosen)) return { status: 400, error: 'Visibility must be members or public.' };
  if (isPrivate && chosen === 'public' && !access.isManager) {
    return { status: 403, error: 'Only admins and moderators can make a post of a private community public.' };
  }
  return { communityId, visibility: chosen };
}

exports.createPost = async (req, res) => {
  const { title, description: content, tags, type } = req.body;
  const user = req.user;

  if (!title || !content) {
    return res.status(400).json({ message: 'Title and content are required.' });
  }

  try {
    const target = await resolvePostCommunity(req.body, user.userId);
    if (target?.error) return res.status(target.status).json({ message: target.error });

    // Step 1: Create post without image first
    const initialPost = await pool.query(
      `INSERT INTO posts (title, description, author_id, tags, image, type, community_id, visibility)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        title,
        content,
        user.userId,
        tags?.split(',').map(tag => tag.trim()).filter(Boolean),
        null, // no image yet
        type,
        target?.communityId ?? null,
        target?.visibility ?? 'members',
      ]
    );

    const post = initialPost.rows[0];
    let imageUrl = null;

    // Step 2: Upload the image. Its address must not be guessable: storage serves it to anyone who knows it
    if (req.file) {
      const keyName = `posts/${post.id}-${randomUUID()}${path.extname(req.file.originalname).toLowerCase()}`;
      imageUrl = await uploadFileToR2(req.file.path, keyName, req.file.mimetype);
      // ************* FOR PRODUCTION, REMOVE THIS LINE *************
      // await pool.query(
      //   `UPDATE posts SET image = $1 WHERE id = $2`,
      //   [imageUrl, post.id]
      // );

      // ************* FOR DEVELOPMENT PURPOSE ONLY *************
      const databaseUrl = uploadFileToR2.getR2PublicUrl(keyName);
      // Step 3: Update the post record with image URL
      await pool.query(
        `UPDATE posts SET image = $1 WHERE id = $2`,
        [databaseUrl, post.id]
      );

      // ************* FOR PRODUCTION, REMOVE THIS LINE *************
      // post.image = imageUrl; // update local copy

      // ************* FOR DEVELOPMENT PURPOSE ONLY *************
      post.image = databaseUrl; // update local copy
    }

    // After creating the post, before inserting the notification:
    const userRes = await pool.query('SELECT username FROM users WHERE id = $1', [user.userId]);
    const recipientName = userRes.rows[0]?.username || 'You';

    // Step 4: Insert notification (respect recipient preferences)
    const { isAllowedByPreferences } = require('../utilities/notificationUtils');
    if (await isAllowedByPreferences(user.userId, 'post')) {
      await pool.query(
        `INSERT INTO notifications (user_id, type, text, post_id, read, timestamp)
         VALUES ($1, $2, $3, $4, $5, NOW())`,
        [
          user.userId,
          'post',
          `${recipientName}, your post "${title}" was created!`,
          post.id,
          false
        ]
      );
      // emit real-time popup
      const { sendNotificationToUser } = require('../socket/socketManager');
      sendNotificationToUser(user.userId, { type: 'post', text: `${recipientName}, your post "${title}" was created!`, post_id: post.id });
    }

    // Extract mention tokens (e.g., @username or @123) and resolve them to user IDs
    try {
      // Support react-mentions markup: @(Display Name|123) -> capture the numeric id
      const mentionPattern = /@\(([^|]+)\|(\d+)\)/g;
      const matched = Array.from(content.matchAll(mentionPattern));
      let mentionTokens = [];
      if (matched.length > 0) {
        mentionTokens = matched.map(m => m[2]);
      } else {
        mentionTokens = content.match(/@\w+/g)?.map((mention) => mention.slice(1)) || [];
      }
      const uniqueTokens = [...new Set(mentionTokens)];

      // Get actor name once
      const actorRes = await pool.query('SELECT username FROM users WHERE id = $1', [user.userId]);
      const actorName = actorRes.rows[0]?.username || 'Someone';

      const { sendNotificationToUser } = require('../socket/socketManager');
      
      for (const token of uniqueTokens) {
        let mentionedUserId = null;
        if (/^\d+$/.test(token)) {
          mentionedUserId = Number(token);
        } else {
          try {
            const u = await pool.query('SELECT id FROM users WHERE username = $1 LIMIT 1', [token]);
            if (u.rows[0]) mentionedUserId = u.rows[0].id;
          } catch (e) {}
        }

        if (!mentionedUserId) continue;
        if (mentionedUserId === user.userId) continue;
        if (!(await filterWhoCanSee(post.id, [mentionedUserId])).length) continue;

        try {
          if (await isAllowedByPreferences(mentionedUserId, 'mention')) {
            const text = `${actorName} mentioned you`;
            await pool.query(
              `INSERT INTO notifications (user_id, actor_id, type, text, post_id, read, timestamp)
               VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
              [
                mentionedUserId,
                user.userId,
                'mention',
                text,
                post.id,
                false
              ]
            );
            sendNotificationToUser(mentionedUserId, { type: 'mention', text, link: post.id });
          }
        } catch (err) {
          console.error('Error notifying mentioned user in post:', mentionedUserId, err);
        }
      }
    } catch (err) {
      console.error('Error processing mentions for post:', err);
    }

    res.status(201).json({
      message: `${type.charAt(0).toUpperCase() + type.slice(1)} posted successfully`,
      [type]: post
    });

  } catch (error) {
    console.error(`Error creating post:`, error);
    res.status(500).json({ message: 'Server error' });
  }
};

exports.hasUserLiked = async (req, res) => {
  const { postId } = req.params;
  const userId = req.user.userId;

  try {
    const likeCheck = await pool.query(
      'SELECT * FROM post_likes WHERE post_id = $1 AND user_id = $2',
      [postId, userId]
    );

    const liked = likeCheck.rows.length > 0;

    return res.json({ liked });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
};

async function notifyPostLiked(post, postId, userId) {
  try {
    const actorRes = await pool.query('SELECT username FROM users WHERE id = $1', [userId]);
    const actorName = actorRes.rows[0]?.username || 'Someone';

    const { isAllowedByPreferences } = require('../utilities/notificationUtils');
    if (!await isAllowedByPreferences(post.author_id, 'like')) return;
    const text = `${actorName} liked your post "${post.title}"`;
    await pool.query(
      `INSERT INTO notifications (user_id, actor_id, type, text, post_id, read, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [
        post.author_id, // recipient
        userId,         // actor
        'like',
        text,
        postId,
        false
      ]
    );
    const { sendNotificationToUser } = require('../socket/socketManager');
    sendNotificationToUser(post.author_id, { type: 'like', text, link: String(postId) });
  } catch (err) {
    console.error('Error notifying author about like:', err);
  }
}

/**
 * Likes or unlikes a post. With { liked: true | false } in the body the request sets
 * that state and is safe to repeat; without it, it toggles.
 */
exports.toggleLike = async (req, res) => {
  const postId = parseId(req.params.postId);
  const userId = req.user.userId;
  if (!postId) return res.status(404).json({ message: 'Post not found' });

  try {
    const result = await setLike('post', postId, userId, req.body?.liked);
    if (!result) return res.status(404).json({ message: 'Post not found' });
    const { liked, changed, item: post } = result;

    res.json({ liked, likes: post.likes });

    // Only notify about a new like, and not about liking one's own post. The response is not held up for it.
    if (liked && changed && post.author_id !== userId) notifyPostLiked(post, postId, userId);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
};

exports.getAllPosts = async (req, res) => {
  const userId = req.user.userId;
  try {
    const posts = await pool.query(`
      SELECT 
        posts.*, 
        COALESCE(NULLIF(TRIM(users.full_name), ''), users.username) AS author_name, 
        users.avatar_url AS author_avatar,${VIEWER_STATE}
      FROM posts
      LEFT JOIN users ON posts.author_id = users.id
      -- posts of a community are shown on its page
      WHERE posts.community_id IS NULL
      ORDER BY posts.timestamp DESC
    `, [userId]);

    res.json(posts.rows);
  } catch (error) {
    console.error('Error fetching posts:', error);
    res.status(500).json({ message: 'Failed to fetch posts' });
  }
};

/** Same contract as toggleLike, with { bookmarked: true | false }. */
exports.toggleBookmark = async (req, res) => {
  const postId = parseId(req.params.postId);
  const userId = req.user.userId;
  if (!postId) return res.status(404).json({ message: 'Post not found' });

  const remove = () => pool.query('DELETE FROM post_bookmarks WHERE post_id = $1 AND user_id = $2', [postId, userId]);
  const add = () => pool.query(
    `WITH added AS (
       INSERT INTO post_bookmarks (post_id, user_id) SELECT id, $2 FROM posts WHERE id = $1 AND ${canSeePost('posts', '$2')}
       ON CONFLICT (post_id, user_id) DO NOTHING
     )
     SELECT 1 FROM posts WHERE id = $1 AND ${canSeePost('posts', '$2')}`,
    [postId, userId]
  );

  try {
    let { bookmarked } = req.body || {};
    if (typeof bookmarked !== 'boolean') bookmarked = (await retryOnConflict(remove)).rowCount === 0;
    else if (!bookmarked) await retryOnConflict(remove);

    if (bookmarked && !(await retryOnConflict(add)).rowCount) {
      return res.status(404).json({ message: 'Post not found' });
    }
    res.json({ bookmarked });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to toggle bookmark' });
  }
};

exports.getMyPosts = async (req, res) => {
  const userId = req.user.userId;
  try {
    const posts = await pool.query(`
      SELECT 
        posts.*, 
        users.username AS author_name, 
        -- author_email omitted for security
        users.avatar_url AS author_avatar,${VIEWER_STATE}
      FROM posts
      LEFT JOIN users ON posts.author_id = users.id
      WHERE posts.author_id = $1
      ORDER BY posts.timestamp DESC
    `, [userId]);
    res.json(posts.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to fetch user posts' });
  }
};

exports.getCommentedPosts = async (req, res) => {
  const userId = req.user.userId;
  try {
    const posts = await pool.query(`
      SELECT DISTINCT 
        posts.*, 
        users.username AS author_name, 
        users.avatar_url AS author_avatar,${VIEWER_STATE}
      FROM comments
      JOIN posts ON comments.post_id = posts.id
      LEFT JOIN users ON posts.author_id = users.id
      WHERE comments.user_id = $1 AND ${canSeePost('posts', '$1')}
      ORDER BY posts.timestamp DESC
    `, [userId]);
    res.json(posts.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to fetch commented posts' });
  }
};

exports.getLikedPosts = async (req, res) => {
  const userId = req.user.userId;
  try {
    const posts = await pool.query(`
      SELECT 
        posts.*, 
        users.username AS author_name,
        users.avatar_url AS author_avatar,${VIEWER_STATE}
      FROM post_likes
      JOIN posts ON post_likes.post_id = posts.id
      LEFT JOIN users ON posts.author_id = users.id
      WHERE post_likes.user_id = $1 AND ${canSeePost('posts', '$1')}
      ORDER BY posts.timestamp DESC
    `, [userId]);
    res.json(posts.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to fetch liked posts' });
  }
};

exports.getBookmarks = async (req, res) => {
  const userId = req.user.userId;
  try {
    const result = await pool.query(
      `SELECT posts.*, users.username AS author_name, 
       users.avatar_url AS author_avatar,${VIEWER_STATE}
       FROM post_bookmarks
       JOIN posts ON post_bookmarks.post_id = posts.id
       LEFT JOIN users ON posts.author_id = users.id
       WHERE post_bookmarks.user_id = $1 AND ${canSeePost('posts', '$1')}
       ORDER BY posts.timestamp DESC`,
      [userId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to fetch bookmarks' });
  }
};

exports.incrementViewCount = async (req, res) => {
  const postId = parseId(req.params.postId);
  const userId = req.user.userId;
  if (!postId) return res.status(404).json({ error: 'Post not found' });

  try {
    if (!(await filterWhoCanSee(postId, [userId])).length) return res.status(404).json({ error: 'Post not found' });

    // Check if user already viewed this post
    const existingView = await pool.query(
      `SELECT * FROM post_views WHERE post_id = $1 AND user_id = $2`,
      [postId, userId]
    );

    // console.log(`User ${userId} viewing post ${postId}. Existing view count: ${existingView.rowCount}`);

    if (existingView.rowCount === 0) {
      // If not viewed, increment views and insert record
      // console.log(`Incrementing view count for post ${postId} by user ${userId}`);
      await pool.query(
        `UPDATE posts SET views = views + 1 WHERE id = $1`,
        [postId]
      );

      await pool.query(
        `INSERT INTO post_views (post_id, user_id) VALUES ($1, $2)`,
        [postId, userId]
      );
    } else {
      await pool.query(
        `UPDATE post_views
         SET timestamp = NOW()
         WHERE post_id = $1 AND user_id = $2`,
        [postId, userId]
      );
      
      console.log(`User ${userId} has already viewed post ${postId}, not incrementing view count`);
    }

    res.json({ success: true });

  } catch (error) {
    console.error("Error incrementing view count:", error);
    res.status(500).json({ error: "Failed to increment view count" });
  }
};

exports.getPostById = async (req, res) => {
  const postId = parseId(req.params.postId);
  if (!postId) return res.status(404).json({ error: 'Post not found' });
  try {
    const result = await pool.query(
      `SELECT posts.*,${VIEWER_STATE} FROM posts WHERE id = $2 AND ${canSeePost('posts', '$1')}`,
      [req.user.userId, postId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Post not found' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    console.error("Error fetching post by ID:", error);
    res.status(500).json({ error: "Failed to fetch post" });
  }
};

exports.getUserPostViews = async (req, res) => {
  const userId = req.user.userId;

  try {
    const result = await pool.query(
      `
      SELECT 
        posts.*, 
        pv.timestamp AS viewed_at,
        u.id AS author_id,
        COALESCE(NULLIF(TRIM(u.full_name), ''), u.username) AS author_name,
        u.avatar_url AS author_avatar,${VIEWER_STATE}
      FROM post_views pv
      JOIN posts ON pv.post_id = posts.id
      JOIN users u ON posts.author_id = u.id
      WHERE pv.user_id = $1 AND ${canSeePost('posts', '$1')}
        AND posts.timestamp >= NOW() - INTERVAL '7 days'
      ORDER BY pv.timestamp DESC
      `,
      [userId]
    );

    // console.log("User's recent post views (7 days):", result.rows);
    res.json(result.rows);

  } catch (error) {
    console.error("Error fetching recent user's post views:", error);
    res.status(500).json({ error: "Failed to fetch recent post views" });
  }
};

exports.getPublicProfilePosts = async (req, res) => {
  const { userId } = req.params;
  try {
    const posts = await pool.query(`
      SELECT 
        posts.*, 
        users.username AS author_name, 
        -- author_email omitted for security
        users.avatar_url AS author_avatar,${VIEWER_STATE}
      FROM posts
      LEFT JOIN users ON posts.author_id = users.id
      WHERE posts.author_id = $2 AND ${canSeePost('posts', '$1')}
      ORDER BY posts.timestamp DESC
    `, [req.user.userId, userId]);
    res.json(posts.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to fetch user posts' });
  }
};

exports.deletePost = async (req, res) => {
  const { postId } = req.params;
  const userId = req.user.userId;

  try {
    // Check if the post exists and belongs to the user
    const postCheck = await pool.query(
      'SELECT * FROM posts WHERE id = $1 AND author_id = $2',
      [postId, userId]
    );

    if (postCheck.rowCount === 0) {
      return res.status(404).json({ message: 'Post not found or you do not have permission to delete it.' });
    }

    // Delete comment likes for all comments related to the post
    await pool.query(
      `DELETE FROM comment_likes 
       WHERE comment_id IN (
         SELECT id FROM comments WHERE post_id = $1
       )`,
      [postId]
    );

    // Delete related comments, likes, bookmarks
    await pool.query('DELETE FROM comments WHERE post_id = $1', [postId]);
    await pool.query('DELETE FROM post_likes WHERE post_id = $1', [postId]);
    await pool.query('DELETE FROM post_bookmarks WHERE post_id = $1', [postId]);

    // Delete the post
    await pool.query('DELETE FROM posts WHERE id = $1', [postId]);

    res.json({ message: 'Post deleted successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
};
