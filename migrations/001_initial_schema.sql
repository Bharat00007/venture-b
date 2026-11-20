-- VentureFlock Migration 001: Initial Base Schema
-- Idempotent schema initialization for fresh environments

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  username VARCHAR(255) NOT NULL,
  full_name VARCHAR(255),
  password VARCHAR(255) NOT NULL,
  role VARCHAR(50),
  company_name VARCHAR(255),
  industry VARCHAR(255),
  years_experience VARCHAR(10),
  bio TEXT,
  location TEXT,
  avatar_url TEXT,
  address TEXT,
  contact_no VARCHAR(20),
  is_verified BOOLEAN DEFAULT FALSE,
  email_verification_token TEXT,
  password_reset_token TEXT,
  password_reset_expires TIMESTAMP,
  nda_signed_name VARCHAR(255),
  nda_signature_image BYTEA,
  nda_signed_at TIMESTAMPTZ DEFAULT NULL,
  nda_valid_until TIMESTAMPTZ DEFAULT NULL,
  nda_document_url TEXT
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  expires_at TIMESTAMP NOT NULL,
  revoked BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS posts (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  type VARCHAR(20) DEFAULT 'question',
  author_id INTEGER REFERENCES users(id),
  timestamp TIMESTAMPTZ DEFAULT NOW(),
  likes INTEGER DEFAULT 0,
  liked BOOLEAN DEFAULT FALSE,
  tags TEXT[],
  image TEXT,
  views INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS post_views (
  id SERIAL PRIMARY KEY,
  post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id),
  timestamp TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS comments (
  id SERIAL PRIMARY KEY,
  post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id),
  content TEXT NOT NULL,
  timestamp TIMESTAMPTZ DEFAULT NOW(),
  likes INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS post_likes (
  id SERIAL PRIMARY KEY,
  post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS comment_likes (
  id SERIAL PRIMARY KEY,
  comment_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE (comment_id, user_id)
);

CREATE TABLE IF NOT EXISTS post_bookmarks (
  id SERIAL PRIMARY KEY,
  post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  actor_id INTEGER REFERENCES users(id),
  type VARCHAR(50),
  text TEXT,
  post_id INTEGER,
  link TEXT,
  read BOOLEAN DEFAULT FALSE,
  timestamp TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS communities (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  members INTEGER DEFAULT 0,
  joined BOOLEAN DEFAULT FALSE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  tagline VARCHAR(255),
  description TEXT NOT NULL,
  banner_url TEXT,
  logo_url TEXT,
  posts INTEGER DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  tags TEXT[],
  chatrooms TEXT[] DEFAULT ARRAY['general','announcements']
);

CREATE TABLE IF NOT EXISTS community_members (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  community_id INTEGER NOT NULL REFERENCES communities(id),
  role VARCHAR(20) DEFAULT 'member',
  joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, community_id)
);

CREATE TABLE IF NOT EXISTS community_user_settings (
  id SERIAL PRIMARY KEY,
  community_id INTEGER REFERENCES communities(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  all_messages BOOLEAN DEFAULT TRUE,
  mentions BOOLEAN DEFAULT TRUE,
  reactions BOOLEAN DEFAULT FALSE,
  announcements BOOLEAN DEFAULT TRUE,
  UNIQUE (community_id, user_id)
);

CREATE TABLE IF NOT EXISTS community_reports (
  id SERIAL PRIMARY KEY,
  community_id INTEGER NOT NULL,
  reported_type VARCHAR(10) NOT NULL,
  reported_id TEXT NOT NULL,
  reported_by INTEGER NOT NULL,
  reported_user_id INTEGER,
  reported_user_email TEXT,
  reason TEXT,
  status VARCHAR(20) DEFAULT 'open',
  created_at TIMESTAMP DEFAULT NOW(),
  resolved_by INTEGER,
  resolved_at TIMESTAMP
);
