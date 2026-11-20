-- VentureFlock Migration 005: Add NDA 2-year validity expiration date, ensure TIMESTAMPTZ, and backfill

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'users' AND column_name = 'nda_signed_at' AND data_type = 'timestamp without time zone'
  ) THEN
    ALTER TABLE users
      ALTER COLUMN nda_signed_at TYPE TIMESTAMPTZ
      USING CASE WHEN nda_signed_at IS NULL THEN NULL ELSE nda_signed_at AT TIME ZONE 'UTC' END;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'nda_signatures' AND column_name = 'signed_at' AND data_type = 'timestamp without time zone'
  ) THEN
    ALTER TABLE nda_signatures
      ALTER COLUMN signed_at TYPE TIMESTAMPTZ
      USING CASE WHEN signed_at IS NULL THEN NULL ELSE signed_at AT TIME ZONE 'UTC' END;
  END IF;
END $$;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS nda_valid_until TIMESTAMPTZ DEFAULT NULL;

ALTER TABLE nda_signatures
  ADD COLUMN IF NOT EXISTS valid_until TIMESTAMPTZ DEFAULT NULL;

ALTER TABLE nda_signatures
  ALTER COLUMN signed_at SET DEFAULT NOW();

UPDATE nda_signatures
SET valid_until = COALESCE(signed_at, created_at AT TIME ZONE 'UTC') + INTERVAL '2 years'
WHERE valid_until IS NULL
  AND COALESCE(signed_at, created_at AT TIME ZONE 'UTC') IS NOT NULL;

UPDATE users
SET nda_valid_until = nda_signed_at + INTERVAL '2 years'
WHERE nda_valid_until IS NULL
  AND nda_signed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_nda_signatures_valid_until ON nda_signatures(valid_until);
CREATE INDEX IF NOT EXISTS idx_users_nda_valid_until ON users(nda_valid_until);
