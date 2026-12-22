-- VentureFlock Migration 011: Posts that belong to a community, and who may see them
--
-- Additive only: existing rows are not changed.
--
-- Until now a post had no community. Existing posts keep community_id NULL and stay what
-- they are: general posts in the feed of every signed-in user.
--
-- visibility matters only for posts of a community. It defaults to 'members', so that a
-- post is never public unless somebody chose that.

ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS community_id INTEGER;

ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS visibility VARCHAR(20) NOT NULL DEFAULT 'members';

DO $$
BEGIN
  -- CASCADE, not SET NULL: without its community, a members-only post would become a general post
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'posts_community_id_fkey') THEN
    ALTER TABLE posts
      ADD CONSTRAINT posts_community_id_fkey
      FOREIGN KEY (community_id) REFERENCES communities(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'posts_visibility_check') THEN
    ALTER TABLE posts
      ADD CONSTRAINT posts_visibility_check CHECK (visibility IN ('members', 'public'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_posts_community
  ON posts (community_id, timestamp DESC) WHERE community_id IS NOT NULL;

-- Finds the latest invitation of each person, and somebody's latest join request
CREATE INDEX IF NOT EXISTS idx_community_invitations_latest
  ON community_invitations (community_id, invited_user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_community_join_requests_latest
  ON community_join_requests (community_id, user_id, created_at DESC);
