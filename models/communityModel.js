const pool = require('../db');

// Updated to match DB schema: supports slug column, default chatrooms
exports.createCommunity = async ({ name, description, tagline, tags, created_by, banner_url = null, logo_url = null, chatrooms, slug = null }) => {
  const query = `
    INSERT INTO communities 
      (name, description, tagline, tags, created_by, banner_url, logo_url, chatrooms, slug) 
    VALUES 
      ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    RETURNING *;
  `;
  const values = [name, description, tagline, tags, created_by, banner_url, logo_url, chatrooms || ['general', 'announcements'], slug];
  const { rows } = await pool.query(query, values);
  return rows[0];
};

exports.addChatroom = async (communityId, chatroomName) => {
  const result = await pool.query(
    `UPDATE communities SET chatrooms = array_append(chatrooms, $1)
     WHERE id = $2 AND NOT (chatrooms @> ARRAY[$1]) RETURNING *`,
    [chatroomName, communityId]
  );
  return result.rows[0];
};

exports.getAllCommunities = async (userId) => {
  const result = await pool.query(
    `
    SELECT 
      c.*, 
      CASE 
        WHEN cm.user_id IS NOT NULL THEN true 
        ELSE false 
      END AS joined
    FROM 
      communities c
    LEFT JOIN 
      community_members cm 
    ON 
      c.id = cm.community_id AND cm.user_id = $1
    ORDER BY 
      c.created_at DESC
    `,
    [userId]
  );

  return result.rows;
};

exports.getJoinedCommunitiesForUser = async (userId) => {
  const result = await pool.query(
    `
    SELECT 
      c.*
    FROM 
      communities c
    INNER JOIN 
      community_members cm 
    ON 
      c.id = cm.community_id
    WHERE 
      cm.user_id = $1
    ORDER BY 
      c.created_at DESC
    `,
    [userId]
  );

  return result.rows;
};

// Resolves community by either string slug or numeric ID (with fallback)
exports.getCommunityById = async (idOrSlug, userId) => {
  if (!idOrSlug) return null;
  const str = String(idOrSlug).trim();
  const isNumeric = /^\d+$/.test(str);

  const query = `
    SELECT 
      c.*, 
      CASE 
        WHEN cm.user_id IS NOT NULL THEN true 
        ELSE false 
      END AS joined
    FROM 
      communities c
    LEFT JOIN 
      community_members cm 
    ON 
      c.id = cm.community_id AND cm.user_id = $2
    WHERE 
      c.slug = $1 ${isNumeric ? 'OR c.id = $3' : ''}
    LIMIT 1
  `;
  const params = isNumeric ? [str, userId, parseInt(str, 10)] : [str, userId];
  const result = await pool.query(query, params);

  return result.rows[0];
};

exports.getCommunityPosts = async (creatorId) => {
  const result = await pool.query(
    `
    SELECT 
      p.*, 
      u.username AS author_name, 
      u.avatar_url AS author_avatar
    FROM 
      posts p
    JOIN 
      users u ON p.author_id = u.id
    WHERE 
      p.author_id = $1
    ORDER BY 
      p.timestamp DESC
    `,
    [creatorId]
  );

  return result.rows;
};

exports.updateCommunity = async (id, fields) => {
  const { name, description, tagline, banner, logo, slug } = fields;
  let query;
  let values;
  if (slug) {
    query = `UPDATE communities SET name=$1, description=$2, tagline=$3, banner=$4, logo=$5, slug=$6 WHERE id=$7 RETURNING *`;
    values = [name, description, tagline, banner, logo, slug, id];
  } else {
    query = `UPDATE communities SET name=$1, description=$2, tagline=$3, banner=$4, logo=$5 WHERE id=$6 RETURNING *`;
    values = [name, description, tagline, banner, logo, id];
  }
  const result = await pool.query(query, values);
  return result.rows[0];
};

exports.deleteCommunity = async (id) => {
  await pool.query(`DELETE FROM communities WHERE id = $1`, [id]);
};
