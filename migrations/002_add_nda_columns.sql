-- VentureFlock Migration 002: Add NDA signature columns and nda_signatures table

ALTER TABLE users
ADD COLUMN IF NOT EXISTS nda_signed_name VARCHAR(255),
ADD COLUMN IF NOT EXISTS nda_signature_image BYTEA,
ADD COLUMN IF NOT EXISTS nda_signed_at TIMESTAMPTZ DEFAULT NULL,
ADD COLUMN IF NOT EXISTS nda_document_url TEXT,
ADD COLUMN IF NOT EXISTS address TEXT,
ADD COLUMN IF NOT EXISTS contact_no VARCHAR(20),
ADD COLUMN IF NOT EXISTS signature_method VARCHAR(20) DEFAULT 'draw',
ADD COLUMN IF NOT EXISTS nda_version VARCHAR(50) DEFAULT 'v1.0';

CREATE TABLE IF NOT EXISTS nda_signatures (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  signed_name VARCHAR(255) NOT NULL,
  signature_image BYTEA,
  signature_method VARCHAR(20) DEFAULT 'draw',
  signed_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  ip_address VARCHAR(45),
  user_agent TEXT,
  nda_document_url TEXT,
  address TEXT,
  contact_no VARCHAR(20),
  document_version VARCHAR(50) DEFAULT 'v1.0',
  ip_verified BOOLEAN DEFAULT TRUE,
  ip_source VARCHAR(50),
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_nda_signatures_user_id ON nda_signatures(user_id);
CREATE INDEX IF NOT EXISTS idx_nda_signatures_signed_at ON nda_signatures(signed_at);
