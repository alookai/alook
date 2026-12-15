DROP TRIGGER IF EXISTS delete_attachment_last_message_reference;

CREATE TRIGGER delete_attachment_last_message_reference
AFTER DELETE ON community_message_attachment
BEGIN
  DELETE FROM community_attachment
  WHERE id = OLD.attachment_id
    AND NOT EXISTS (
      SELECT 1 FROM community_message_attachment WHERE attachment_id = OLD.attachment_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM community_page WHERE archive_attachment_id = OLD.attachment_id
    );
END;
