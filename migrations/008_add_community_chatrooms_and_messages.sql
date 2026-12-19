-- VentureFlock Migration 008: Database-backed community chat rooms and messages
--
-- Additive only: no existing table, column or row is dropped or deleted.
-- communities.chatrooms (TEXT[]) is kept and mirrored by the application so the
-- previous backend build keeps working if a rollback is needed.

CREATE TABLE IF NOT EXISTS community_chatrooms (
  id SERIAL PRIMARY KEY,
  community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  room_type VARCHAR(20) NOT NULL DEFAULT 'custom'
    CHECK (room_type IN ('general', 'announcements', 'custom')),
  messaging_permission VARCHAR(20) NOT NULL DEFAULT 'everyone'
    CHECK (messaging_permission IN ('everyone', 'admins_moderators')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Soft delete: the room disappears from the app, its messages are retained.
  deleted_at TIMESTAMPTZ,
  deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- Target of the composite foreign key on community_messages.
  UNIQUE (id, community_id),
  CHECK (room_type = 'custom' OR deleted_at IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_community_chatrooms_active_name
  ON community_chatrooms (community_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_community_chatrooms_default_type
  ON community_chatrooms (community_id, room_type) WHERE room_type <> 'custom';

CREATE TABLE IF NOT EXISTS community_messages (
  id TEXT NOT NULL,
  community_id INTEGER NOT NULL,
  chatroom_id INTEGER NOT NULL,
  sender_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  content TEXT NOT NULL DEFAULT '',
  message_type VARCHAR(20) NOT NULL DEFAULT 'text',
  attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  reactions JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  edited BOOLEAN NOT NULL DEFAULT FALSE,
  reply_to_message_id TEXT,
  -- Millisecond precision so the timestamp survives a JSON round trip as a cursor.
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chatroom_id, id),
  -- The database itself guarantees a message's room belongs to its community.
  FOREIGN KEY (chatroom_id, community_id)
    REFERENCES community_chatrooms (id, community_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_community_messages_room_history
  ON community_messages (chatroom_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_community_messages_sender_id
  ON community_messages (sender_id);

-- Every community gets its two system rooms, including communities whose
-- chatrooms array is NULL or is missing one of them.
INSERT INTO community_chatrooms
  (community_id, name, room_type, messaging_permission, created_by, created_at)
SELECT c.id, d.name, d.name, d.permission, c.created_by, COALESCE(c.created_at, NOW())
FROM communities c
CROSS JOIN (VALUES
  (1, 'general', 'everyone'),
  (2, 'announcements', 'admins_moderators')
) AS d(position, name, permission)
ORDER BY c.id, d.position
ON CONFLICT DO NOTHING;

-- Existing custom rooms keep their names and today's behaviour: everyone can post.
INSERT INTO community_chatrooms
  (community_id, name, room_type, messaging_permission, created_by, created_at)
SELECT c.id, r.name, 'custom', 'everyone', NULL, COALESCE(c.created_at, NOW())
FROM communities c
CROSS JOIN LATERAL unnest(c.chatrooms) WITH ORDINALITY AS r(name, position)
WHERE r.name IS NOT NULL
  AND r.name NOT IN ('general', 'announcements')
ORDER BY c.id, r.position
ON CONFLICT DO NOTHING;
