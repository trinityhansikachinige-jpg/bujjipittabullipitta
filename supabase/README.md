# Supabase notes

The configured Supabase project already contains production data. Never create a replacement
project, reset it, run `supabase db push`, or execute a migration without explicit owner approval.
No SQL in this repository has been run against production.

## Confirmed live schema & local-only readiness plan

- Live `products` does not yet have `stock` (no `age_group` column is used).
- Live `orders` does not yet have `idempotency_key`, `delivery_state`, or `stock_restored_at`.
- Existing `public.place_order(p_customer jsonb)` currently requires a shipping-method UUID, while
  checkout uses a fixed ₹50 Home Delivery fee.
- Existing `submit_upi_payment` / `submit_guest_upi_payment` / `review_upi_payment` functions exist,
  while `record_verified_upi_payment(uuid, text)` is missing.

Migration 008 is a **proposal only**, not a confirmed live migration. It fails closed if its expected
tables, columns, policies, or constraints differ. It adds stock tracking: unknown legacy stock is
initialized to zero (not guessed), and new product rows default to one. The owner must reconcile
actual counts in Admin before re-enabling those existing products for sale.

## Review before any production change

1. Re-run the read-only diagnostics against the existing project and inspect the actual schema,
   policies, function bodies, payment constraints, and current order data. No migration-history table
   was found, so do not infer applied state from local filenames.
2. Review migration 008 as one final migration. It replaces existing functions in place; do not
   separately apply migrations 006 or 007, which are superseded by the copies in 008.
3. Do not apply migrations 001–005 to the existing project. Several are historical and conflict
   with confirmed live schema.
4. Have the project owner review the SQL, reconcile unknown legacy product stock counts, and
   explicitly approve each production action. No SQL in this repository has been executed against
   production. Never use `supabase db push` or run production changes automatically.

Migration 008's main changes are: stock backfill to 0 for unknown legacy inventory and default 1 for
future products; a non-negative stock constraint; customer storefront filtering for active,
stock-positive products while preserving admin visibility; atomic row-locked size/stock/price
validation and decrement in `place_order`; idempotency; fixed ₹50 Home Delivery; UPI duplicate-UTR
protection and cancelled-order review guards; atomic admin order-status/event updates; and one-time
stock restoration only for eligible cancellations of orders created by the new checkout.

Only the project owner may approve production execution. Do not send API keys or service-role
credentials. Never run these migrations from this repository automatically.

## Existing project configuration

The frontend uses only `VITE_SUPABASE_URL` and the publishable/anon key. Service-role credentials
belong only in trusted Edge Function secrets. Guest tracking and UTR submission use the existing
OTP/guest-session flow. UPI proofs are manually checked; QR images and payment details must be
verified by the owner from the existing store settings and storage configuration.

## Migration 009 — admin order/cancellation notifications (apply after 008)

`009_admin_notifications_delivery.sql` is additive and idempotent. It adds a notification for every
cancellation request and for every order that actually becomes cancelled, puts full order details
(order ID, reference, status, customer, phone, email, address, items, amounts, payment method/status)
in every order notification, prevents duplicate notifications, and makes delivery automatic.

After applying 008 and 009:
1. Deploy the updated function: `supabase functions deploy send-admin-notifications`.
2. Function secrets: `RESEND_API_KEY`, `NOTIFICATION_CRON_SECRET` (long random string),
   `NOTIFICATION_FROM` (a sender on a domain verified in Resend; the default `onboarding@resend.dev`
   only delivers to the Resend account owner's own address), plus `SUPABASE_ANON_KEY`.
3. Enable the `pg_net` extension (Database > Extensions) and add two Vault secrets (SQL Editor):
   ```sql
   select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/send-admin-notifications','admin_notifications_function_url');
   select vault.create_secret('<same value as NOTIFICATION_CRON_SECRET>','admin_notifications_cron_secret');
   ```
   Each new notification then calls the function right after the order/cancellation commits.
4. Optional retry safety net (pg_cron enabled):
   ```sql
   select cron.schedule('admin-notifications-retry','*/5 * * * *',$$select net.http_post(
     url:=(select decrypted_secret from vault.decrypted_secrets where name='admin_notifications_function_url'),
     headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||(select decrypted_secret from vault.decrypted_secrets where name='admin_notifications_cron_secret')),
     body:='{}'::jsonb)$$);
   ```
5. Set the admin notification email in Admin > Settings. Failed sends show in Admin > Notifications
   with the Resend error and are retried (up to 8 attempts).
