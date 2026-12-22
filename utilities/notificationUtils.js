const pool = require('../db');

// Map notification types to preference categories
const typeToCategory = {
  like: 'postReplies', // likes are considered post-related
  comment: 'postReplies',
  mention: 'mentions',
  post: 'productUpdates', // generic post creation -> could be productUpdates or communityUpdates depending on context
  community: 'communityUpdates',
  announcement: 'communityUpdates',
};

/** Whether these stored preferences allow a type of notification. Everything is allowed unless turned off. */
function preferencesAllow(prefs, notifType) {
  // The global email/push settings are not considered here, only the categories
  return prefs?.categories?.[typeToCategory[notifType] || 'productUpdates'] !== false;
}

async function isAllowedByPreferences(recipientId, notifType) {
  try {
    const result = await pool.query(`SELECT notification_preferences FROM users WHERE id = $1`, [recipientId]);
    return preferencesAllow(result.rows[0]?.notification_preferences, notifType);
  } catch (err) {
    console.error('Error checking notification preferences:', err);
    // On error, default to allowing notifications to avoid missing important alerts
    return true;
  }
}

module.exports = { isAllowedByPreferences, preferencesAllow, typeToCategory };
