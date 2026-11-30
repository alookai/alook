INSERT INTO product_plan_entitlement (plan_id, entitlement_key, value_json)
VALUES ('free', 'pages.max', '8'), ('studio', 'pages.max', '32'), ('house', 'pages.max', '64')
ON CONFLICT(plan_id, entitlement_key) DO UPDATE SET
  value_json = excluded.value_json,
  updated_at = datetime('now');

CREATE TRIGGER enforce_owned_page_entitlement_before_insert
BEFORE INSERT ON community_page
WHEN NOT EXISTS (SELECT 1 FROM community_page dup WHERE dup.id = NEW.id)
  AND (SELECT COUNT(*) FROM community_page existing WHERE existing.owner_user_id = NEW.owner_user_id) >= COALESCE((
    SELECT CAST(e.value_json AS INTEGER)
    FROM product_plan_entitlement e
    INNER JOIN product_plan p ON p.id = e.plan_id AND p.is_active = 1
    LEFT JOIN user_product_plan up ON up.user_id = NEW.owner_user_id
    WHERE e.entitlement_key = 'pages.max'
      AND json_type(e.value_json) = 'integer'
      AND CAST(e.value_json AS INTEGER) >= 0
      AND p.id = COALESCE(up.plan_id, (SELECT id FROM product_plan WHERE is_default = 1 AND is_active = 1 LIMIT 1))
    LIMIT 1
  ), 0)
BEGIN
  SELECT RAISE(ABORT, 'PAGE_LIMIT_REACHED');
END;
