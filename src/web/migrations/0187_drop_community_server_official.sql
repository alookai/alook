-- Drop deprecated community_server.official column after all reads moved to community_server.badge
-- (0183 backfilled official = 1 into badge = 'official'; zero-refs enforced by d1-deprecated-columns.json).
-- SQLite drops the column together with its inline CHECK (official IN (0, 1)) from 0100.

ALTER TABLE community_server DROP COLUMN official;
