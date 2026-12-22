const pool = require('../db');

/**
 * Converts a string into a clean, URL-friendly slug.
 * Example: "Developers & Creators!" -> "developers-creators"
 */
function slugify(text) {
  if (!text) return 'community';
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')  // remove non-alphanumeric except spaces and dashes
    .replace(/[\s_-]+/g, '-')   // replace spaces, underscores, multiple dashes with single dash
    .replace(/^-+|-+$/g, '')    // remove leading and trailing dashes
    || 'community';
}

/**
 * Generates a guaranteed unique slug for a community.
 * If base slug already exists, appends incrementing counter (-2, -3, etc.).
 */
async function generateUniqueSlug(name, existingCommunityId = null) {
  const baseSlug = slugify(name);
  let slug = baseSlug;
  let counter = 1;

  while (true) {
    const query = existingCommunityId
      ? 'SELECT id FROM communities WHERE slug = $1 AND id != $2 LIMIT 1'
      : 'SELECT id FROM communities WHERE slug = $1 LIMIT 1';
    const params = existingCommunityId ? [slug, existingCommunityId] : [slug];
    const { rows } = await pool.query(query, params);

    if (rows.length === 0) {
      return slug;
    }

    counter++;
    slug = `${baseSlug}-${counter}`;
  }
}

/**
 * Resolves a community identifier (which may be either a numeric ID or a slug)
 * into the canonical community record { id, slug, name, created_by }.
 */
async function resolveCommunity(idOrSlug) {
  if (!idOrSlug) return null;
  const str = String(idOrSlug).trim();
  const isNumeric = /^\d+$/.test(str);

  if (isNumeric) {
    const byId = await pool.query(
      'SELECT id, slug, name, created_by, privacy FROM communities WHERE id = $1 LIMIT 1',
      [parseInt(str, 10)]
    );
    if (byId.rows.length > 0) return byId.rows[0];
  }

  const bySlug = await pool.query(
    'SELECT id, slug, name, created_by, privacy FROM communities WHERE slug = $1 LIMIT 1',
    [str]
  );
  if (bySlug.rows.length > 0) return bySlug.rows[0];

  return null;
}

module.exports = {
  slugify,
  generateUniqueSlug,
  resolveCommunity,
};

