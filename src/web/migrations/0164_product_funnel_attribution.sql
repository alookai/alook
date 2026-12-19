CREATE TABLE user_attribution (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  entry_source TEXT NOT NULL CONSTRAINT ck_user_attribution_entry_source
    CHECK (entry_source IN ('web_landing', 'invite', 'desktop', 'mobile', 'web_direct')),
  client_type TEXT NOT NULL CONSTRAINT ck_user_attribution_client_type
    CHECK (client_type IN ('web', 'desktop', 'mobile')),
  signup_method TEXT NOT NULL CONSTRAINT ck_user_attribution_signup_method
    CHECK (signup_method IN ('email', 'google', 'github', 'apple', 'unknown')),
  signup_app_version TEXT NOT NULL CONSTRAINT ck_user_attribution_app_version
    CHECK (length(signup_app_version) BETWEEN 1 AND 32),
  first_landing_page TEXT CONSTRAINT ck_user_attribution_landing_page
    CHECK (first_landing_page IS NULL OR (length(first_landing_page) BETWEEN 1 AND 256 AND substr(first_landing_page, 1, 1) = '/' AND instr(first_landing_page, '?') = 0 AND instr(first_landing_page, '#') = 0)),
  first_referrer_host TEXT CONSTRAINT ck_user_attribution_referrer_host
    CHECK (first_referrer_host IS NULL OR length(first_referrer_host) BETWEEN 1 AND 255),
  utm_source TEXT CONSTRAINT ck_user_attribution_utm_source CHECK (utm_source IS NULL OR length(utm_source) BETWEEN 1 AND 128),
  utm_medium TEXT CONSTRAINT ck_user_attribution_utm_medium CHECK (utm_medium IS NULL OR length(utm_medium) BETWEEN 1 AND 128),
  utm_campaign TEXT CONSTRAINT ck_user_attribution_utm_campaign CHECK (utm_campaign IS NULL OR length(utm_campaign) BETWEEN 1 AND 128),
  utm_content TEXT CONSTRAINT ck_user_attribution_utm_content CHECK (utm_content IS NULL OR length(utm_content) BETWEEN 1 AND 128),
  utm_term TEXT CONSTRAINT ck_user_attribution_utm_term CHECK (utm_term IS NULL OR length(utm_term) BETWEEN 1 AND 128),
  first_touch_at TEXT,
  attributed_at TEXT,
  first_human_message_at TEXT,
  first_human_message_surface TEXT,
  first_human_message_app_version TEXT,
  first_checkout_at TEXT,
  first_checkout_plan_id TEXT,
  first_checkout_app_version TEXT,
  created_at TEXT NOT NULL,
  CONSTRAINT ck_user_attribution_first_human_message CHECK (
    (first_human_message_at IS NULL AND first_human_message_surface IS NULL AND first_human_message_app_version IS NULL)
    OR (first_human_message_at IS NOT NULL AND first_human_message_surface IS NOT NULL AND first_human_message_surface IN ('dm', 'channel', 'thread', 'workbench') AND first_human_message_app_version IS NOT NULL AND length(first_human_message_app_version) BETWEEN 1 AND 32)
  ),
  CONSTRAINT ck_user_attribution_first_checkout CHECK (
    (first_checkout_at IS NULL AND first_checkout_plan_id IS NULL AND first_checkout_app_version IS NULL)
    OR (first_checkout_at IS NOT NULL AND first_checkout_plan_id IS NOT NULL AND length(first_checkout_plan_id) BETWEEN 1 AND 64 AND first_checkout_app_version IS NOT NULL AND length(first_checkout_app_version) BETWEEN 1 AND 32)
  )
);

CREATE INDEX idx_user_attribution_created ON user_attribution(created_at, user_id);
CREATE INDEX idx_user_attribution_version_created ON user_attribution(signup_app_version, created_at);
