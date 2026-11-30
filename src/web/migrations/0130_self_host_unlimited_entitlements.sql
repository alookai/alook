UPDATE product_plan_entitlement
SET value_json = '10000', updated_at = datetime('now')
WHERE entitlement_key IN ('bots.max', 'machines.max');
