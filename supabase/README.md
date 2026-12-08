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

## Migration 010 — product management updates (apply after 008 and 009)

`010_product_management_updates.sql` is additive and idempotent. It adds `products.age_options`
(`text[] not null default '{}'`), drops any fixed `products.stock` column default (`ALTER COLUMN stock DROP DEFAULT`)
without modifying existing rows' stock counts, adds `order_items.age`, updates `place_order(jsonb)`
to validate and save selected item `age` alongside `size`, and updates `admin_notification_order_details`
to display age and size together. `products_slug_key` uniqueness is preserved.

## Migration 011 — product-wise delivery charges & Meta WhatsApp notifications (apply after 010)

`011_whatsapp_and_product_delivery_charges.sql` is additive and idempotent:
- Adds `products.delivery_charge` (`numeric(12,2) not null default 0 check (delivery_charge >= 0)`) and
  `order_items.delivery_charge` snapshot so edits never alter historical orders.
- Replaces the fixed ₹50 delivery fee in `place_order(jsonb)` with server-computed sum of `delivery_charge`
  **once per distinct product** (quantity never multiplies delivery charge), preserving stock locks,
  idempotency, age/size checks, and existing order totals.
- Creates `public.whatsapp_notifications` with unique `dedupe_key`, triggers for `admin_new_order`,
  `customer_order_confirmation`, and `customer_order_delivered`, atomic `claim_whatsapp_notifications` /
  `complete_whatsapp_notification` helpers (`service_role` only), admin-only `SELECT` RLS, and optional
  `pg_net` automatic dispatch.

### Meta WhatsApp Business Cloud API Setup & Required Secrets
1. Deploy the Edge Function: `supabase functions deploy send-whatsapp-notifications`
2. Configure these Supabase Edge Function secrets (`supabase secrets set ...`):
   - `WHATSAPP_ACCESS_TOKEN`: Meta WhatsApp Business Cloud API System User access token
   - `WHATSAPP_PHONE_NUMBER_ID`: Your WhatsApp Business Phone Number ID from Meta Developer Portal
   - `ADMIN_WHATSAPP_NUMBER`: Admin mobile number with country code (e.g. `919876543210`)
   - `WHATSAPP_CRON_SECRET`: Long random bearer secret (or reuse `NOTIFICATION_CRON_SECRET`)
   - Optional overrides: `WHATSAPP_API_VERSION` (default `v21.0`), `WHATSAPP_TEMPLATE_LANG` (default `en`),
     `WHATSAPP_ADMIN_ORDER_TEMPLATE` (default `admin_new_order_alert`),
     `WHATSAPP_CUSTOMER_CONFIRM_TEMPLATE` (default `customer_order_confirmation`),
     `WHATSAPP_CUSTOMER_DELIVERED_TEMPLATE` (default `customer_order_delivered`).
3. Create and get these 3 utility message templates approved in Meta Business Manager:
   - `admin_new_order_alert` (Header: **Media / Image**, Body `{{1}}`..`{{8}}`): Header = Ordered product image; Body = `{{1}}` Order ID/Ref, `{{2}}` Order Date & Time (IST), `{{3}}` Customer Name & Phone, `{{4}}` Complete Delivery Address, `{{5}}` Product Names/Sizes/Ages/Qty/Prices/Del, `{{6}}` Subtotal/Delivery Breakdown/Total Amount, `{{7}}` Payment Method, `{{8}}` Payment Status (include heading **"New Order Received"** in template text).
   - `customer_order_confirmation` (Body `{{1}}`..`{{5}}`): Order ID/Ref, Product details, Total/Delivery, Payment Method, Payment Status.
   - `customer_order_delivered` (Body `{{1}}`..`{{4}}`): Customer Name, Order ID/Ref, Total Amount, Payment Status.
4. Optional Vault + `pg_net` instant server dispatch (in addition to checkout/admin triggers):
   ```sql
   select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/send-whatsapp-notifications','whatsapp_notifications_function_url');
   select vault.create_secret('<same value as WHATSAPP_CRON_SECRET>','whatsapp_notifications_cron_secret');
   ```
5. Check WhatsApp queue delivery status and Meta error logs in **Admin > Notifications**.

## Migration 012 — audit fixes: no default stock, storage policies & WhatsApp product images (apply after 011)

## Migration 013 — master audit fixes (apply after 012)

`013_master_audit_fixes.sql` is additive and idempotent:
- Ensures `handle_new_user()` trigger on `auth.users` exists and backfills missing `public.profiles` rows.
- Non-destructively restores `orders.customer_id` ownership for logged-in orders whose `customer_email`
  matches a confirmed `auth.users` account when `customer_id` was `NULL` (preserving historical guest orders).
- Removes automatic `delivery_charge` default (`products.delivery_charge` is nullable until Admin configures it), adds `products.delivery_charge_configured` + trigger so legacy `011` default-`0` rows cannot pass checkout while intentionally configured `₹0` delivery charges are preserved, and drops any fixed `products.stock` default while keeping `stock >= 0` sold-out support.
- Enforces `auth.uid() IS NOT NULL` (revoking `anon` execute on `place_order(jsonb)`) and server-side checks that
  every ordered product has an Admin-configured `delivery_charge >= 0`.
- Adds `admin_notifications.read_at` / `read_by`, exchange request notification dedupe, and
  `customer_order_cancelled` WhatsApp notification trigger + multi-product photo support.
- Optional multi-product photo template secret: `WHATSAPP_ADMIN_ITEM_TEMPLATE` (e.g. `admin_order_item_photo`
  with Image Header + 7 body vars: Order Ref, Product Name, Size, Kids Age, Qty, Unit Price, Subtotal),
  and `WHATSAPP_CUSTOMER_CANCELLED_TEMPLATE` (`customer_order_cancelled`).
