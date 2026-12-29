ALTER TABLE community_server
  ADD COLUMN badge TEXT CHECK (badge IS NULL OR badge IN ('official', 'partner'));

UPDATE community_server
SET badge = 'official'
WHERE official = 1 AND badge IS NULL;
