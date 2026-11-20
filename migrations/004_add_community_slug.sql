-- VentureFlock Migration 004: Add slug column to communities and populate unique slugs

ALTER TABLE communities ADD COLUMN IF NOT EXISTS slug VARCHAR(255) UNIQUE;

UPDATE communities
SET slug = LOWER(
  REGEXP_REPLACE(
    REGEXP_REPLACE(TRIM(name), '[^a-zA-Z0-9\s-]', '', 'g'),
    '\s+', '-', 'g'
  )
) || '-' || id
WHERE slug IS NULL;

CREATE INDEX IF NOT EXISTS idx_communities_slug ON communities(slug);
