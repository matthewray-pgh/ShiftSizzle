# ShiftSizzle: Pricing, Enrollment, Billing and AI-First Positioning

Instructions for Claude Code. Read the whole file before starting. Work the tasks in order. Items marked **[DECIDED]** come from the owner; items marked **[PROPOSED]** are starting values to confirm or tune; items under **Open decisions** must be asked, not guessed.

## 1. Context

- Stack: React 18 + Vite SPA (built into `docs/` for GitHub Pages under `/ShiftSizzle/`), Supabase (Postgres + RLS, auth, Edge Functions). AI runs in Edge Functions `setup-assistant` and `build-schedule` that call the Anthropic API.
- Today there is no billing code: no Stripe, no plan gating, no subscription status. `create_organization` creates a free org.
- Growth model: fully self-service, social-media-only acquisition. No sales team and no support team, so every flow must work without a human.
- Positioning: the app is advertised as **AI scheduling**. Marketing claims must be true, so AI must work end to end before any public launch (Task 0).

## 2. Business rules

### Enrollment [DECIDED]
- Credit card is **required at signup**, collected via Stripe Checkout.
- Every new org gets a **30-day trial** of the selected plan.
- The card is charged automatically at the end of the trial.
- **There is no free tier.** The lowest paid tier is $5/mo.
- Email confirmation is required (see Task 5).

### Tiers

| Tier | Price | Status |
|---|---|---|
| Starter | $5/mo | Price [DECIDED]; limits [PROPOSED] |
| Premium | $19/mo | [PROPOSED] |
| Business | $49/mo | [PROPOSED] |

Annual billing option [PROPOSED]: two months free (price x 10). Offer it at Checkout.

### Limits per tier [PROPOSED, placeholders to tune with real usage data]

| | Starter | Premium | Business |
|---|---|---|---|
| Locations | 1 | 1 | Unlimited |
| Employees | up to 10 | Unlimited | Unlimited |
| AI schedule builds / month | 3 | 30 | 100 |
| Full requirements table | no | yes | yes |
| CSV import/export | no | no | yes |
| Custom roles | no | no | yes |
| Multi-location | no | no | yes |

- The built-in deterministic auto-fill is **not metered** and is available on every tier. Only AI builds (the Anthropic call in `build-schedule`) and AI setup-assistant calls are metered. Count setup-assistant calls against the same monthly AI allowance unless the owner says otherwise.
- **Trial**: during the trial the org gets the features of the plan it selected, with a trial-wide AI cap of 15 builds [PROPOSED]. Do not give every trial the full Business feature set; the plan chosen at Checkout defines the trial.
- Put every number above in a single config module (for example `src/config/plans.js`, mirrored in a shared constants file the Edge Functions can import) so limits change in one place.

### Lifecycle [PROPOSED]
- Trial ends: Stripe charges the card and the subscription becomes `active`.
- Payment fails: `past_due` with a grace period of 7 days. The app shows a banner with a link to the billing portal. After the grace period the org becomes read-only.
- Cancelled: the org stays accessible read-only for 45 days, then becomes inactive. Data is kept so a returning customer does not have to re-onboard. Check the retention period against the Privacy Policy (employee PII is stored).
- Users cancel and manage their plan only through the Stripe billing portal. No support intervention should be required.

## 3. Tasks

Complete each task with tests, and summarize what you changed before moving on.

### Task 0: Make AI work end to end (first, blocks launch and marketing)
Files: `supabase/functions/setup-assistant/index.ts`, `supabase/functions/build-schedule/index.ts`, `src/state/aiAssist.js`.
- Replace `anthropic.messages.parse` with `messages.create` plus explicit JSON extraction and validation. Return a clear error if the result is empty or malformed.
- Pin the Anthropic SDK import to an exact version (no unpinned esm.sh URL).
- Verify the JSON schema is accepted by structured outputs; remove unsupported keywords such as `minimum` and enforce them in code.
- Confirm the model string is valid; make it one constant or an env var.
- Add `console.error` logging with context (function name, org id, status). Never log secrets or full employee PII.
- Add request size limits and a timeout.
- In `aiAssist.js`, stop silently treating every error as "AI unavailable." Distinguish "not deployed", "failed" and "over limit", and tell the user when the fallback auto-fill was used instead of AI. A user who tapped "AI schedule" must never receive a non-AI result without being told.
- Send `last_week` from the client, since the prompt relies on it.
- Acceptance: both functions return `{ ok: true, ... }` or `{ error }` with an appropriate HTTP status on every failure path.
- Human-assisted: the owner deploys (`supabase secrets set ANTHROPIC_API_KEY=...`, `supabase functions deploy setup-assistant build-schedule`) and smoke tests. Prepare the exact commands and a manual end-to-end checklist.

### Task 1: Data model
- Add a migration with subscription fields on `organizations` (or a new `subscriptions` table keyed by org): `stripe_customer_id`, `stripe_subscription_id`, `plan` (starter|premium|business), `billing_interval` (month|year), `status` (trialing|active|past_due|canceled|incomplete), `trial_ends_at`, `current_period_end`, `cancel_at_period_end`.
- Add an AI usage table (for example `ai_usage`: org id, period start, kind, count) or a counter with an RPC for atomic increment and check.
- RLS: members can read their org's subscription and usage; only the service role writes them.
- `create_organization` must no longer create an unbilled org. An org without an active or trialing subscription is blocked from the app (see Task 4).

### Task 2: Stripe
- Create Edge Functions: `create-checkout-session` (subscription mode, 30-day trial, card required, plan and interval as inputs, metadata carrying org id), `create-portal-session`, and `stripe-webhook`.
- Webhook events to handle at minimum: `checkout.session.completed`, `customer.subscription.created|updated|deleted`, `customer.subscription.trial_will_end`, `invoice.payment_failed`, `invoice.paid`. Verify signatures and make handlers idempotent.
- Keep the Stripe secret key and webhook secret in Supabase secrets only. Never expose them to the client.
- Use Stripe Checkout and the Stripe billing portal; do not handle card details in the app.
- Human-assisted: the owner creates the Stripe products and prices (Starter/Premium/Business, monthly and annual) and gives you the price IDs through env config. Document the exact steps and the webhook URL to register. Use Stripe test mode and the published test cards for all development.

### Task 3: Plan enforcement and AI metering
- Server-side enforcement is authoritative. In both AI Edge Functions, look up the org's plan and status and the current period's AI usage before calling Anthropic; reject over-limit requests with a clear error code the client can display. Increment usage only after a successful AI call.
- Enforce employee, location and feature gates in the app and, where it matters for cost or data integrity, at the database or function level (do not rely on hidden buttons alone).
- Show upgrade prompts where a limit is hit (for example "You've used 3 of 3 AI builds this month") with a link to change plan.
- Orgs that are read-only (past_due after grace, canceled) cannot write schedules or call AI.

### Task 4: Signup flow
- New flow: create account, confirm email, choose plan and interval, Stripe Checkout (card required, trial begins), return to the app.
- Show plain trial terms before Checkout: trial length, the date and amount of the first charge, how to cancel. State that the card will be charged automatically when the trial ends.
- Handle abandoned Checkout (account exists, no subscription): show a "finish setup" screen, not the app.

### Task 5: Public-signup hardening
- Turn on email confirmation (`enable_confirmations = true`).
- Review auth rate limits; add a captcha if abuse appears.
- The card requirement plus AI caps are the main defenses against trial farming; also rate limit AI functions per org and per IP.

### Task 6: Trial and billing emails
- The app has no email sending today. Do not build a full notification system. Use Stripe's built-in customer emails where possible (trial ending reminder, receipts, failed payment) and enable them in Stripe settings.
- Send the trial-ending reminder 3 to 7 days before the first charge. Document what must be configured in Stripe.
- Flag clearly to the owner anything that still needs a custom email.

### Task 7: Legal
- Add Terms of Service and Privacy Policy pages linked from signup. They must cover automatic renewal, trial terms, cancellation, refunds, AI-generated schedules (review before publishing), and storage of employee PII. Draft them as starting points and tell the owner they need review by a lawyer.
- Auto-renewal and free-trial cancellation rules vary by state and country. Note this to the owner as something to verify before launch.

### Task 8: Pricing and landing page
- Update the existing pricing page (`shiftsizzle-pricing.html` if present, otherwise the landing page in the app) to match this spec:
  - Remove "No credit card" messaging and the free "Simmer" ticket. Show three paid tiers with the 30-day trial and the annual option.
  - Make AI scheduling the headline. Show AI builds per month on each tier.
  - Suggested framing: AI builds your week in a minute and handles call-outs when plans change. The differentiators beyond "AI scheduling" (7shifts and Homebase also advertise auto-scheduling) are scan-to-onboard, call-out handling, and a calm, error-resistant builder.
  - Competitor comparison: keep generic labels ("Tier 1 competitor", "Tier 2 competitor"), price and trial length only, no feature rows and no payroll or time-clock claims. Re-verify competitor prices before publishing; they change. Remove any competitor row that cannot be verified.
  - Do not publish AI claims until Task 0 is complete and verified on a deployed backend.

### Task 9: Monitoring and security
- Add error monitoring (Sentry or similar) to the client and log Edge Function failures.
- Review RLS policies now that strangers can create orgs, including the new subscription and usage tables.

### Task 10: Tests
- Unit tests for plan config, limit checks, usage counting and lifecycle state transitions.
- Webhook handler tests with recorded Stripe event fixtures, including duplicate delivery.
- A manual end-to-end checklist: signup, Checkout with a test card, trial start, AI build within the cap, over-cap rejection, plan upgrade through the portal, failed payment, cancellation, read-only behavior.

## 4. Open decisions (ask the owner; do not assume)
1. Actual cost per AI build and per setup-assistant call (needed to confirm the AI caps and that Starter is profitable after Stripe fees of about 2.9% + $0.30, roughly $0.45 on $5).
2. Final Starter limits: employee cap, AI allowance, and whether Starter should include any Premium features.
3. Whether setup-assistant calls count against the monthly AI allowance.
4. Trial-wide AI cap (proposed 15) and whether trials should be one per email or per business.
5. Past-due grace period (proposed 7 days) and post-cancellation retention (proposed 45 days).
6. Annual discount (proposed two months free).
7. Whether to keep the deterministic auto-fill as an unmetered fallback on all tiers (proposed yes).
8. Refund policy.

## 5. Out of scope for this release
Call-out broadcast, email/SMS/push notifications beyond the Stripe emails above, employee-initiated shift swaps, call-out reliability reporting, and payroll, time clock or compliance features. Do not make marketing claims about any of these.
