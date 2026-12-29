# Billing — Phase C runbook (cojoin.app)

> **Run every command below in a real terminal (WSL for build/deploy), not in Claude Code's `!` shell.**
> Secrets are typed interactively, and the deploy needs your Cloudflare login.
> Nothing in this file is executed automatically.

Worker: `teams` (`src/web/wrangler.toml`) · D1 database: `alook-app` (binding `DB`).
Migrations `0098`, `0099`, `0101` (`product_plan`, `billing_price`, `user_billing`) are already applied.

## 1. Worker secrets

From `src/web/`:

```bash
npx wrangler secret put STRIPE_SECRET_KEY               # sk_live_… / sk_test_…
npx wrangler secret put STRIPE_WEBHOOK_SECRET           # whsec_… for https://cojoin.app/api/stripe/webhook
npx wrangler secret put STRIPE_PORTAL_CONFIGURATION_ID  # bpc_…
npx wrangler secret put STRIPE_RETURN_ORIGIN            # https://cojoin.app
```

Optional, for GA4 purchase analytics:

```bash
npx wrangler secret put GA4_API_SECRET
```

## 2. Seed Stripe prices in D1

Prices live only in Stripe. Create the Studio and House recurring prices in the Stripe dashboard, then
replace `price_STUDIO_ID` / `price_HOUSE_ID` with the real ids:

```bash
npx wrangler d1 execute alook-app --remote --command "
INSERT INTO billing_price (price_id, plan_id, portal_configuration_id, enabled) VALUES
  ('price_STUDIO_ID', 'studio', NULL, 1),
  ('price_HOUSE_ID',  'house',  NULL, 1);
"
```

Verify:

```bash
npx wrangler d1 execute alook-app --remote --command "SELECT price_id, plan_id, enabled FROM billing_price;"
```

## 3. Clear a test user's founder flag

Founders bypass checkout. To test the paid flow with your own account, replace `USER_ID`:

```bash
npx wrangler d1 execute alook-app --remote --command "
UPDATE user_product_plan SET is_founder = 0 WHERE user_id = 'USER_ID';
"
```

## 4. Build and deploy (WSL)

The OpenNext build fails on Windows; run it in WSL:

```bash
cd /mnt/f/alook_ai/alook-subscription
pnpm install
export NODE_OPTIONS=--max-old-space-size=6144
pnpm --filter @ameyateams/web typecheck
pnpm --filter @ameyateams/web build
pnpm --filter @ameyateams/web deploy
```

After deploy: open https://cojoin.app/pricing, start a Studio checkout with a Stripe test card, and confirm
the Stripe webhook delivery to `/api/stripe/webhook` returns 2xx.
