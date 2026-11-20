-- VentureFlock Migration 003: Add actor_id and link columns to notifications table

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS actor_id INTEGER REFERENCES users(id);
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS link TEXT;
