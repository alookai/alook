-- Per-member per-server personal bot-privacy flag (1 = hidden by default).
-- Strictly personal: server admins/owners cannot control or bypass it.
ALTER TABLE community_server_member ADD COLUMN hide_my_bots INTEGER NOT NULL DEFAULT 1;
