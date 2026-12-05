# Bulli Pitta Bujji Pitta — Sri Sathya Sai Cloth Store

A standalone React + Vite storefront migrated from the supplied YeshBe export. The rose/pink visual direction, centered wordmark, blush hero, Women/Men/Kids collection bands, product cards and plum footer are retained. The original exported project is preserved separately in the original-backup ZIP.

## Run locally

1. Install Node.js 20+.
2. Copy `.env.example` to `.env`.
3. Run `npm install`.
4. Run `npm run dev` and open the local URL printed by Vite.
5. Run `npm run build` for a production build.

Without Supabase configuration, the site opens in local preview mode with sample products and browser-local demo cart/orders. Preview mode is not secure production storage and must not be used for real customer orders.

## Supabase setup required for production

1. Create a Supabase project.
2. Apply `supabase/migrations/001_store_schema.sql` in the Supabase SQL Editor (or with the Supabase CLI).
3. Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in `.env`. Use the publishable/anon key only; never put the service-role key in frontend environment variables.
4. Create the first administrator by registering the account, then run this trusted SQL in the SQL Editor after replacing the email:
   ```sql
   update public.profiles p set role='admin'
   from auth.users u where p.id=u.id and u.email='YOUR_ADMIN_EMAIL';
   ```
   Customer self-registration always creates the `customer` role.
5. Deploy Edge Functions:
   - `supabase functions deploy guest-order-otp`
   - `supabase functions deploy send-admin-notifications`
6. Configure Edge Function secrets:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY` (Edge Functions only; never frontend)
   - `TWILIO_ACCOUNT_SID`
   - `TWILIO_AUTH_TOKEN`
   - `TWILIO_VERIFY_SERVICE_SID`
   - `RESEND_API_KEY`
   - `NOTIFICATION_FROM` (optional)\n   - `NOTIFICATION_CRON_SECRET` (recommended for a scheduled invocation; send as a Bearer token)
7. Configure the store's admin notification email in the private `store_settings` table. The public storefront view excludes this private address.
8. Set the WhatsApp number, delivery methods, categories, products, offer settings and admin notification email.
9. Configure a scheduled invocation of `send-admin-notifications` (or invoke it from a trusted backend workflow) to deliver queued admin email notifications. Set `NOTIFICATION_CRON_SECRET` and send `Authorization: Bearer <secret>` from the scheduler; an authenticated administrator session is also accepted.

## Implemented workflows

- Guest checkout; customer account registration and login are optional.
- Authenticated customer order history.
- Guest order tracking by unique order reference plus Twilio Verify SMS code. Reference alone is not sufficient. Phone numbers should be supplied in international format (10-digit Indian numbers are normalized to +91).
- Cart quantities are positive integers with no product availability-based maximum.
- Server-side order pricing and atomic order/order-item creation.
- Admin-only product, category, delivery and store settings management.
- Product image uploads to the `product-images` Supabase Storage bucket.
- Customer cancellation and exchange requests; admin review and approval/rejection.
- Cancellation approval changes the order state and writes an event; it does not perform any inventory action.
- Contact form, configurable WhatsApp link, optional offers and queued admin notifications.

## Security notes

- RLS protects customer records and administrative data.
- Admin role assignment is a trusted SQL operation, not a browser action.
- Guest order records are never publicly queryable. The Edge Function sends and verifies OTPs and mints a short-lived session token for guest cancellation/exchange requests.
- The public `storefront_settings` view intentionally omits the admin notification email.
- The service-role key is used only by Edge Functions.
- Manual UPI QR payment, Cash on Delivery and Pay at Store are supported.
- UPI submissions remain pending verification until an authorized administrator reviews the owner's actual UPI/bank transaction.

## External configuration still needed

A real Supabase project, admin account, Twilio Verify service, Resend account/API key, store contact/WhatsApp number, delivery options, UPI ID, owner UPI payee name, UPI QR image, and real product catalogue/images are owner-supplied configuration. The repository cannot activate those third-party accounts or invent owner payment details.
