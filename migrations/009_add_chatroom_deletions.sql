-- VentureFlock Migration 009: Archive, retention and audit record of deleted chat rooms
--
-- Additive only: one new table, nothing existing is changed or deleted.
--
-- One row for every deletion of a custom chat room. It is both the to-do list of the
-- cleanup job and the audit record, so it outlives the room: ids are plain numbers without
-- foreign keys, and no message content is ever stored here.

CREATE TABLE IF NOT EXISTS community_chatroom_deletions (
  id SERIAL PRIMARY KEY,
  chatroom_id INTEGER NOT NULL,
  community_id INTEGER NOT NULL,
  room_name TEXT NOT NULL,
  community_name TEXT NOT NULL,
  messaging_permission VARCHAR(20) NOT NULL,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_by INTEGER,

  archive_status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (archive_status IN ('pending', 'verified', 'failed')),
  archive_location TEXT,          -- bucket/key of the encrypted archive
  archive_key TEXT,               -- decrypts this one archive; erased together with it
  archive_sha256 TEXT,
  archived_at TIMESTAMPTZ,
  message_count INTEGER,
  redis_cleaned_at TIMESTAMPTZ,

  -- Set only once the archive has been verified: nothing is purged without it.
  purge_after TIMESTAMPTZ,
  purge_status VARCHAR(20) NOT NULL DEFAULT 'not_scheduled'
    CHECK (purge_status IN ('not_scheduled', 'scheduled', 'purging', 'completed', 'cancelled')),
  purge_attachments JSONB,        -- files still to be removed while purging
  purged_at TIMESTAMPTZ,
  restored_at TIMESTAMPTZ,
  restored_by INTEGER,

  -- Bookkeeping of the cleanup job
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TIMESTAMPTZ,
  lease_until TIMESTAMPTZ,

  CHECK (purge_after IS NULL OR archived_at IS NOT NULL)
);

-- A room has at most one deletion that is neither restored nor purged
CREATE UNIQUE INDEX IF NOT EXISTS uq_chatroom_deletions_open
  ON community_chatroom_deletions (chatroom_id) WHERE purge_status IN ('not_scheduled', 'scheduled', 'purging');
CREATE INDEX IF NOT EXISTS idx_chatroom_deletions_community
  ON community_chatroom_deletions (community_id, deleted_at DESC);
