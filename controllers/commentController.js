const pool = require('../db');
const { parseId, setLike } = require('../utilities/likes');
const { getMentionedIds, resolveMentions } = require('../utilities/mentions');
const { isAllowedByPreferences } = require('../utilities/notificationUtils');
const { canTakePart, filterWhoCanSee, getPostAccess } = require('../utilities/postAccess');
const { sendNotificationToUser } = require('../socket/socketManager');

const MAX_COMMENT_LENGTH = 10000;

// Columns of a comment "c" with its author "u", as formatComment expects them
const COMMENT_COLUMNS = `
        c.id,
        c.content,
        c.timestamp,
        c.likes,
        c.user_id AS author_id,
        u.username AS name,
        u.role,
        u.years_experience,
        u.company_name,
        u.industry,
        u.avatar_url AS author_avatar`;

const formatComment = (row) => ({
  id: row.id,
  content: row.content,
  timestamp: row.timestamp,
  likes: row.likes,
  liked: row.liked, // by the user who asks
  author: {
    name: row.name,
    authorId: row.author_id,
    avatar: row.author_avatar || null // Fallback avatar handled by initials component
  },
  role: row.role,
  years_experience: row.years_experience,
  company_name: row.company_name,
  industry: row.industry
});

/** The comment text, or null after answering the request with the reason it is refused. */
function readContent(req, res) {
  const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
  if (content && content.length <= MAX_COMMENT_LENGTH) return content;
  res.status(400).json({
    message: content ? `Comments can be at most ${MAX_COMMENT_LENGTH} characters.` : 'Comment cannot be empty.',
  });
  return null;
}

/** Likes or unlikes a comment. Same contract as liking a post: { liked: true | false }, or a toggle without it. */
exports.toggleComment = async (req, res) => {
  const commentId = parseId(req.params.commentId);
  if (!commentId) return res.status(404).json({ message: 'Comment not found' });

  try {
    const result = await setLike('comment', commentId, req.user.userId, req.body?.liked);
    if (!result) return res.status(404).json({ message: 'Comment not found' });
    res.json({ liked: result.liked, likes: result.item.likes });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
};

exports.getAllComments = async (req, res) => {
  const postId = parseId(req.params.postId);
  const userId = req.user.userId; // Get the current logged-in user's ID
  if (!postId) return res.status(404).json({ message: 'Post not found' });

  try {
    const access = await getPostAccess(postId, userId);
    if (!access) return res.status(404).json({ message: 'Post not found' });
    if (access === 'read') {
      return res.status(403).json({ message: 'Only members of this community can see the comments.', code: 'MEMBERS_ONLY' });
    }
    const { rows } = await pool.query(`
      SELECT ${COMMENT_COLUMNS},
        EXISTS (SELECT 1 FROM comment_likes cl WHERE cl.comment_id = c.id AND cl.user_id = $2) AS liked
      FROM comments c
      JOIN users u ON c.user_id = u.id
      WHERE c.post_id = $1
      ORDER BY c.timestamp ASC
    `, [postId, userId]);
    res.json(rows.map(formatComment));
  } catch (err) {
    console.error(err);
    res.status(500).send('Error fetching comments');
  }
}

exports.hasUserLikedComment = async (req, res) => {
  const { commentId } = req.params;
  const userId = req.user.userId; // Assuming req.user.userId is set by your JWT middleware

  try {
    const likeCheck = await pool.query(
      'SELECT * FROM comment_likes WHERE comment_id = $1 AND user_id = $2',
      [commentId, userId]
    );

    const liked = likeCheck.rows.length > 0;

    return res.json({ liked });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Tells the post's author and everyone mentioned. Runs after the response, so it handles its own errors.
async function notifyAboutComment({ content, postId, userId, post }) {
  try {
    const actorRes = await pool.query('SELECT username FROM users WHERE id = $1', [userId]);
    const actorName = actorRes.rows[0]?.username || 'Someone';

    // Only notify if the commenter is not the author, and the author still has access
    if (post.author_id !== userId && (await filterWhoCanSee(postId, [post.author_id])).length && await isAllowedByPreferences(post.author_id, 'comment')) {
      const text = `${actorName} commented on your post "${post.title}"`;
      await pool.query(
        `INSERT INTO notifications (user_id, actor_id, type, text, post_id, read, timestamp)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
        [
          post.author_id, // recipient
          userId,         // actor (the one who commented)
          'comment',
          text,
          postId,
          false
        ]
      );
      sendNotificationToUser(post.author_id, { type: 'comment', text, post_id: postId });
    }

    // Selected mentions carry the user's id. Only a comment without any falls back to typed @usernames.
    try {
      let mentionTokens = getMentionedIds(content);
      if (!mentionTokens.length) {
        mentionTokens = content.match(/@\w+/g)?.map((mention) => mention.slice(1)) || [];
      }
      const uniqueTokens = [...new Set(mentionTokens)];

      for (const token of uniqueTokens) {
        let mentionedUserId = null;
        if (typeof token === 'number') {
          mentionedUserId = token;
        } else {
          // Otherwise, try to resolve by username
          try {
            const u = await pool.query('SELECT id FROM users WHERE username = $1 LIMIT 1', [token]);
            if (u.rows[0]) mentionedUserId = u.rows[0].id;
          } catch (e) {
            // ignore lookup errors and continue
          }
        }

        if (!mentionedUserId) {
          continue;
        }
        if (mentionedUserId === userId) continue; // don't notify self
        if (!(await filterWhoCanSee(postId, [mentionedUserId])).length) continue;

        try {
          if (await isAllowedByPreferences(mentionedUserId, 'mention')) {
            const text = `${actorName} mentioned you`;
            await pool.query(
              `INSERT INTO notifications (user_id, actor_id, type, text, post_id, read, timestamp)
               VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
              [
                mentionedUserId, // recipient
                userId,          // actor (the one who mentioned)
                'mention',
                text,
                postId,
                false
              ]
            );
            sendNotificationToUser(mentionedUserId, { type: 'mention', text, post_id: postId });
          }
        } catch (err) {
          console.error('Error notifying mentioned user in comment:', mentionedUserId, err);
        }
      }
    } catch (err) {
      console.error('Error processing mentions for comment:', err);
    }
  } catch (err) {
    console.error('Error notifying about comment:', err);
  }
}

/**
 * Adds a comment and answers with it, in the same form as getAllComments.
 *
 * When a client does not know whether its first attempt arrived, it repeats the request
 * with retryAfterMs, the time since that attempt. A comment with the same text that
 * this user made on the post since then is that attempt, and is returned as it is.
 */
exports.createComment = async (req, res) => {
  const postId = parseId(req.params.postId);
  const userId = req.user.userId;
  const rawContent = readContent(req, res);
  if (!rawContent) return;
  if (!postId) return res.status(404).json({ message: 'Post not found' });
  const { retryAfterMs } = req.body;
  // plus some seconds for the time requests spend travelling
  const lookBackMs = Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? Math.min(retryAfterMs, 24 * 3600 * 1000) + 5000 : null;

  try {
    const content = await resolveMentions(rawContent);
    const { rows } = await pool.query(
      `WITH target AS (
         SELECT id, author_id, title FROM posts WHERE id = $1 AND ${canTakePart('posts', '$2')}
       ), earlier AS (
         SELECT * FROM comments
         WHERE post_id = $1 AND user_id = $2 AND content = $3
           AND timestamp >= NOW() - $4::float8 * INTERVAL '1 millisecond'
         ORDER BY id DESC LIMIT 1
       ), added AS (
         INSERT INTO comments (post_id, user_id, content)
         SELECT target.id, $2, $3 FROM target WHERE NOT EXISTS (SELECT 1 FROM earlier)
         RETURNING *
       ), c AS (
         SELECT *, TRUE AS created FROM added UNION ALL SELECT *, FALSE FROM earlier
       )
       SELECT ${COMMENT_COLUMNS}, c.created, target.author_id AS post_author_id, target.title AS post_title,
         EXISTS (SELECT 1 FROM comment_likes cl WHERE cl.comment_id = c.id AND cl.user_id = $2) AS liked
       FROM c CROSS JOIN target JOIN users u ON u.id = c.user_id`,
      [postId, userId, content, lookBackMs]
    );
    if (!rows.length) return res.status(404).json({ message: 'Post not found' });
    const [row] = rows;

    res.status(row.created ? 201 : 200).json(formatComment(row));
    if (row.created) {
      notifyAboutComment({ content, postId, userId, post: { author_id: row.post_author_id, title: row.post_title } });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
};

exports.deleteComment = async (req, res) => {
  const { commentId } = req.params;
  const userId = req.user.userId;

  try {
    // Only the author can delete a comment. Its likes go with it (ON DELETE CASCADE).
    const { rowCount } = await pool.query(
      'DELETE FROM comments WHERE id = $1 AND user_id = $2',
      [commentId, userId]
    );

    if (rowCount === 0) {
      return res.status(404).json({ message: 'Comment not found or you do not have permission to delete it' });
    }

    res.json({ message: 'Comment deleted successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
}

exports.editComment = async (req, res) => {
  const { commentId } = req.params;
  const userId = req.user.userId;
  const rawContent = readContent(req, res);
  if (!rawContent) return;

  try {
    const content = await resolveMentions(rawContent);
    // Only the author can edit a comment
    const { rowCount } = await pool.query(
      'UPDATE comments SET content = $1 WHERE id = $2 AND user_id = $3',
      [content, commentId, userId]
    );

    if (rowCount === 0) {
      return res.status(404).json({ message: 'Comment not found or you do not have permission to edit it' });
    }

    res.json({ message: 'Comment updated successfully', content });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
}
