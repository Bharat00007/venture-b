-- 010: Community Privacy (public/private), Join Requests, and Direct User Invitations

-- 1. Add privacy column to communities (default 'public' preserves all existing communities)
ALTER TABLE communities
  ADD COLUMN IF NOT EXISTS privacy VARCHAR(20) NOT NULL DEFAULT 'public';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'communities_privacy_check'
  ) THEN
    ALTER TABLE communities
      ADD CONSTRAINT communities_privacy_check CHECK (privacy IN ('public', 'private'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_communities_privacy ON communities(privacy);

-- 2. Join requests table for private communities
CREATE TABLE IF NOT EXISTS community_join_requests (
  id SERIAL PRIMARY KEY,
  community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_community_join_requests_pending_unique
  ON community_join_requests(community_id, user_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_community_join_requests_comm_status
  ON community_join_requests(community_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_community_join_requests_user_status
  ON community_join_requests(user_id, status);

-- 3. Direct community invitations table (for both public and private communities)
CREATE TABLE IF NOT EXISTS community_invitations (
  id SERIAL PRIMARY KEY,
  community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  inviter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invited_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'revoked', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '14 days'),
  accepted_at TIMESTAMPTZ,
  declined_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_community_invitations_pending_unique
  ON community_invitations(community_id, invited_user_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_community_invitations_invited_user
  ON community_invitations(invited_user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_community_invitations_comm_status
  ON community_invitations(community_id, status, created_at DESC);

-- 4. Optional notification metadata for interactive invitation/request notifications
ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS reference_id INTEGER;

ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS metadata JSONB;
