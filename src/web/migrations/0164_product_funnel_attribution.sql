CREATE TABLE user_attribution (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  entry_source TEXT NOT NULL CONSTRAINT ck_user_attribution_entry_source
    CHECK (entry_source IN ('web_landing', 'invite', 'desktop', 'web_direct')),
  client_type TEXT NOT NULL CONSTRAINT ck_user_attribution_client_type
    CHECK (client_type IN ('web', 'desktop')),
  signup_method TEXT NOT NULL CONSTRAINT ck_user_attribution_signup_method
    CHECK (signup_method IN ('email', 'google', 'github', 'apple', 'unknown')),
  signup_app_version TEXT NOT NULL CONSTRAINT ck_user_attribution_app_version
    CHECK (length(signup_app_version) BETWEEN 1 AND 32),
  first_landing_page TEXT CONSTRAINT ck_user_attribution_landing_page
    CHECK (
      first_landing_page IS NULL
      OR (
        length(first_landing_page) BETWEEN 1 AND 256
        AND substr(first_landing_page, 1, 1) = '/'
        AND instr(first_landing_page, '?') = 0
        AND instr(first_landing_page, '#') = 0
      )
    ),
  first_referrer_host TEXT CONSTRAINT ck_user_attribution_referrer_host
    CHECK (first_referrer_host IS NULL OR length(first_referrer_host) BETWEEN 1 AND 255),
  utm_source TEXT CONSTRAINT ck_user_attribution_utm_source
    CHECK (utm_source IS NULL OR length(utm_source) BETWEEN 1 AND 128),
  utm_medium TEXT CONSTRAINT ck_user_attribution_utm_medium
    CHECK (utm_medium IS NULL OR length(utm_medium) BETWEEN 1 AND 128),
  utm_campaign TEXT CONSTRAINT ck_user_attribution_utm_campaign
    CHECK (utm_campaign IS NULL OR length(utm_campaign) BETWEEN 1 AND 128),
  utm_content TEXT CONSTRAINT ck_user_attribution_utm_content
    CHECK (utm_content IS NULL OR length(utm_content) BETWEEN 1 AND 128),
  utm_term TEXT CONSTRAINT ck_user_attribution_utm_term
    CHECK (utm_term IS NULL OR length(utm_term) BETWEEN 1 AND 128),
  first_touch_at TEXT,
  attributed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_user_attribution_created
  ON user_attribution(created_at, user_id);

CREATE INDEX idx_user_attribution_version_created
  ON user_attribution(signup_app_version, created_at);

CREATE INDEX idx_user_attribution_entry_created
  ON user_attribution(entry_source, created_at);

CREATE TABLE product_funnel_event (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  event_name TEXT NOT NULL CONSTRAINT ck_product_funnel_event_name
    CHECK (event_name IN ('sign_up', 'first_human_message', 'runtime_connected', 'begin_checkout', 'purchase')),
  app_version TEXT NOT NULL CONSTRAINT ck_product_funnel_event_app_version
    CHECK (length(app_version) BETWEEN 1 AND 32),
  conversation_type TEXT CONSTRAINT ck_product_funnel_event_conversation_type
    CHECK (
      (event_name = 'first_human_message' AND conversation_type IS NOT NULL AND conversation_type IN ('dm', 'channel', 'thread', 'workbench'))
      OR (event_name != 'first_human_message' AND conversation_type IS NULL)
    ),
  plan_id TEXT CONSTRAINT ck_product_funnel_event_plan_id
    CHECK (
      (event_name IN ('begin_checkout', 'purchase') AND plan_id IS NOT NULL AND length(plan_id) BETWEEN 1 AND 64)
      OR (event_name NOT IN ('begin_checkout', 'purchase') AND plan_id IS NULL)
    ),
  purchase_type TEXT CONSTRAINT ck_product_funnel_event_purchase_type
    CHECK (
      (event_name = 'purchase' AND purchase_type IS NOT NULL AND purchase_type IN ('initial_subscription', 'renewal', 'upgrade', 'other'))
      OR (event_name != 'purchase' AND purchase_type IS NULL)
    ),
  currency TEXT CONSTRAINT ck_product_funnel_event_currency
    CHECK (
      (event_name IN ('begin_checkout', 'purchase') AND currency IS NOT NULL AND length(currency) = 3)
      OR (event_name NOT IN ('begin_checkout', 'purchase') AND currency IS NULL)
    ),
  value_minor INTEGER CONSTRAINT ck_product_funnel_event_value_minor
    CHECK (
      (event_name IN ('begin_checkout', 'purchase') AND value_minor IS NOT NULL AND value_minor >= 0)
      OR (event_name NOT IN ('begin_checkout', 'purchase') AND value_minor IS NULL)
    ),
  source_id TEXT NOT NULL CONSTRAINT ck_product_funnel_event_source_id
    CHECK (length(source_id) BETWEEN 1 AND 128),
  dedupe_key TEXT NOT NULL CONSTRAINT ck_product_funnel_event_dedupe_key
    CHECK (length(dedupe_key) BETWEEN 1 AND 160),
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX uq_product_funnel_event_dedupe
  ON product_funnel_event(dedupe_key);

CREATE INDEX idx_product_funnel_event_user_name
  ON product_funnel_event(user_id, event_name);

CREATE INDEX idx_product_funnel_event_version_name_created
  ON product_funnel_event(app_version, event_name, created_at);

CREATE INDEX idx_product_funnel_event_created_name
  ON product_funnel_event(created_at, event_name);
