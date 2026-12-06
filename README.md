# Bulli Pitta Bujji Pitta — Sri Sathya Sai Cloth Store

A standalone React + Vite storefront migrated from the supplied YeshBe export. The rose/pink visual direction, centered wordmark, blush hero, Women/Men/Kids collection bands, product cards and plum footer are retained. The original exported project is preserved separately in the original-backup ZIP.

## Run locally

1. Install Node.js 20+.
2. Copy `.env.example` to `.env`.
3. Run `npm install`.
4. Run `npm run dev` and open the local URL printed by Vite.
5. Run `npm run build` for a production build.

Without Supabase configuration, the site opens in local preview mode with an empty catalogue and a browser-local cart. Preview mode cannot place orders or verify payments and must not be used for real customer data.

## Existing Supabase project

This repository is configured for an existing Supabase project. Do not create a replacement project, reset the database, or run `supabase db push`. The confirmed live products table has no stock or age-group columns, and orders has no idempotency, delivery-state or stock-restoration columns. Migrations 002–005 are superseded and must not be applied to this live schema. Migration 008 is a local-only final proposal; it must be reviewed against fresh read-only diagnostics and explicitly approved by the project owner before any production execution. Do not apply 006 or 007 separately; their required functions/checkout logic are included in 008. See [supabase/README.md](./supabase/README.md).

1. Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in `.env`. Use the publishable/anon key only; never put the service-role key in frontend environment variables.
2. If the project needs an administrator, register the account and have the owner explicitly approve this trusted role change before running it in the SQL Editor after replacing the email:
   ```sql
   update public.profiles p set role='admin'
   from auth.users u where p.id=u.id and u.email='YOUR_ADMIN_EMAIL';
   ```
   Customer self-registration always creates the `customer` role.
3. Deploy or update Edge Functions only after reviewing their configuration:
   - `supabase functions deploy guest-order-otp`
   - `supabase functions deploy send-admin-notifications`
4. Configure Edge Function secrets:
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY` (publishable/anon key, used to validate an administrator session)
   - `SUPABASE_SERVICE_ROLE_KEY` (Edge Functions only; never frontend)
   - `TWILIO_ACCOUNT_SID`
   - `TWILIO_AUTH_TOKEN`
   - `TWILIO_VERIFY_SERVICE_SID`
   - `RESEND_API_KEY`
   - `NOTIFICATION_FROM` (optional)\n   - `NOTIFICATION_CRON_SECRET` (recommended for a scheduled invocation; send as a Bearer token)
5. Configure the store's admin notification email in the private `store_settings` table. The public storefront view excludes this private address.
6. Set the WhatsApp number, categories, products, store settings and notification email. Before applying the proposed inventory migration, reconcile actual stock counts; unknown existing inventory is initialized to zero and therefore hidden from customers until an administrator sets a verified quantity.
7. Configure a scheduled invocation of `send-admin-notifications` (or invoke it from a trusted backend workflow) to deliver queued admin email notifications. Set `NOTIFICATION_CRON_SECRET` and send `Authorization: Bearer <secret>` from the scheduler; an authenticated administrator session is also accepted.

## Implemented workflows

- Guest checkout; customer account registration and login are optional.
- Authenticated customer order history.
- Guest order tracking by unique order reference plus Twilio Verify SMS code. Reference alone is not sufficient. Phone numbers should be supplied in international format (10-digit Indian numbers are normalized to +91).
- Cart quantities are positive integers, limited to 20 per product and current stock; checkout enforces stock atomically in the database after the owner-approved inventory migration is applied.
- Server-side order pricing and atomic order/order-item creation.
- Admin-only product, category, delivery and store settings management.
- Product image uploads to the `product-images` Supabase Storage bucket.
- Customer cancellation and exchange requests; admin review and approval/rejection.
- Cancellation and exchange requests retain their admin review flow. The final proposed migration restores stock once for eligible cancellations of orders created after inventory enforcement is enabled; it does not fabricate restores for legacy orders.
- Contact form, configurable WhatsApp link, optional offers and queued admin notifications.

## Security notes

- RLS protects customer records and administrative data.
- Admin role assignment is a trusted SQL operation, not a browser action.
- Guest order records are never publicly queryable. The Edge Function sends and verifies OTPs and mints a short-lived session token for guest cancellation/exchange requests.
- The public `storefront_settings` view intentionally omits the admin notification email.
- The service-role key is used only by Edge Functions.
- Manual UPI/QR, Cash on Delivery and Pay at Store are supported; there is no automatic payment gateway.
- UPI submissions remain pending until an administrator verifies the actual bank transaction. WhatsApp screenshots need an administrator to record the verified transaction reference; the application does not infer payment from a screenshot or customer message.

## External configuration still needed

A real Supabase project, admin account, Twilio Verify service, Resend account/API key, store contact/WhatsApp number, delivery options, UPI ID, owner UPI payee name, UPI QR image, and real product catalogue/images are owner-supplied configuration. The repository cannot activate those third-party accounts or invent owner payment details.
