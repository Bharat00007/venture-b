const pool = require('../db');

exports.getNotifications = async (req, res) => {
  const userId = req.user.userId;
  try {
    const result = await pool.query(
      `SELECT n.*, 
              recipient.username AS recipient_name, 
              recipient.avatar_url AS recipient_avatar,
              COALESCE(NULLIF(TRIM(recipient.full_name), ''), recipient.username) AS recipient_display_name,
              actor.username AS actor_name,
              COALESCE(NULLIF(TRIM(actor.full_name), ''), actor.username) AS actor_display_name,
              actor.avatar_url AS actor_avatar,
              actor.id AS actor_id,
              CASE WHEN invitation.status = 'pending' AND invitation.expires_at <= NOW() THEN 'expired'
                   ELSE invitation.status END AS invitation_status
         FROM notifications n
    LEFT JOIN users recipient ON n.user_id = recipient.id
    LEFT JOIN users actor ON n.actor_id = actor.id
    LEFT JOIN community_invitations invitation
           ON n.type = 'community_invitation' AND invitation.id = n.reference_id AND invitation.invited_user_id = n.user_id
        WHERE n.user_id = $1
     ORDER BY n.timestamp DESC`,
      [userId]
    );
    const notifications = result.rows.map(n => ({
      id: n.id,
      type: n.type,
      text: n.text,
      post_id: n.post_id,
      link: n.link,
      reference_id: n.reference_id || null,
      // An invitation that is gone was deleted with its community
      metadata: n.type === 'community_invitation'
        ? { ...n.metadata, invitationStatus: n.invitation_status || 'no longer available' }
        : n.metadata || null,
      read: n.read,
      timestamp: n.timestamp,
      recipient: {
        name: n.recipient_name || "Someone",
        displayName: n.recipient_display_name || null,
        avatar: n.recipient_avatar || null
      },
      actor: {
        id: n.actor_id,
        name: n.actor_name || "Someone",
        displayName: n.actor_display_name || null,
        avatar: n.actor_avatar || null
      }
    }));
    res.json(notifications);
  } catch (err) {
    console.error('Error fetching notifications:', err);
    res.status(500).json({ message: 'Failed to fetch notifications' });
  }
};

exports.markAsRead = async (req, res) => {
  const notificationId = req.params.id;
  const userId = req.user.userId;
  try {
    await pool.query(
      'UPDATE notifications SET read = TRUE WHERE id = $1 AND user_id = $2',
      [notificationId, userId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Error marking notification as read:', err);
    res.status(500).json({ message: 'Failed to mark as read' });
  }
};

exports.markAllAsRead = async (req, res) => {
  const userId = req.user.userId;
  try {
    await pool.query(
      'UPDATE notifications SET read = TRUE WHERE user_id = $1',
      [userId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Error marking all notifications as read:', err);
    res.status(500).json({ message: 'Failed to mark all as read' });
  }
}