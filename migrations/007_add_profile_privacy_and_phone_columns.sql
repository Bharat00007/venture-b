-- VentureFlock Migration 007: Add user privacy settings, notification preferences, and phone columns

ALTER TABLE users ADD COLUMN IF NOT EXISTS show_activity BOOLEAN DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS allow_mentions BOOLEAN DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_preferences JSONB DEFAULT '{}'::jsonb;

ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_country_code VARCHAR(10);
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_national_number VARCHAR(20);

ALTER TABLE posts ADD COLUMN IF NOT EXISTS media_type VARCHAR(50);
ALTER TABLE communities ADD COLUMN IF NOT EXISTS rules TEXT;

DROP INDEX IF EXISTS users_username_lower_unique;
DROP INDEX IF EXISTS users_full_name_lower_unique;
