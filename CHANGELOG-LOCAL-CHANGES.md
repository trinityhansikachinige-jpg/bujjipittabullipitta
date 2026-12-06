# Local checkout and inventory-readiness changes

## Confirmed production facts

- The existing live `public.place_order(p_customer jsonb)` requires a shipping-method UUID even
  though checkout uses fixed ₹50 Home Delivery and sends none.
- Live `products` has no `stock` or `age_group`; live `orders` has no `idempotency_key`,
  `delivery_state`, or `stock_restored_at`.
- `shipping_methods` was reported empty. Existing UPI submission/review functions are present;
  `record_verified_upi_payment` is missing. No migration-history table was found.

## Local implementation

- Product visibility, direct purchase, quantity controls, and checkout fail closed for absent,
  invalid, inactive, or zero stock. New admin products default to one unit; administrators can set
  verified stock quantities.
- Checkout uses current product rows for client display, sends IDs/quantities/sizes only, calculates
  the ₹50 delivery fee once, serializes duplicate submissions with a session idempotency key, times
  out stalled RPC calls, displays errors, and clears loading state in `finally`.
- Migration 008 is the single local final proposal. Unknown existing stock is initialized to zero;
  future products default to one. It replaces `place_order(jsonb)` in place with row locking,
  server-side pricing, size validation, atomic stock decrement and idempotency.
- Migration 008 also restricts customer reads to active, in-stock products while retaining admin
  visibility; protects UTR uniqueness; prevents UPI review for cancelled orders; makes admin order
  status/event updates atomic; and restores stock once only for eligible cancellations of orders
  created after the new checkout is enabled.
- Migrations 006 and 007 are superseded by the functions and checkout logic in 008. Do not apply
  them separately. Migrations 001–005 are historical/incompatible with the confirmed live schema.

## Production and validation status

No Supabase connection, production SQL, migration, deployment, or live order was performed during
this local editing round. Migration 008 requires owner review, fresh read-only schema/policy checks,
and explicit approval. Because existing inventory is unknown, all pre-existing products become
unavailable until the owner sets verified quantities in Admin. COD and UPI/QR orders remain unpaid
until actual payment is received or manually verified; no refund automation is inferred.

Local tests/build results will be recorded after they are run. Previous pre-edit build results do
not validate these latest changes.


## Repair round (static review, not yet built or run)

Fixed in code:
- guest-order-otp Edge Function: `normalizePhone()` ran for every action, so guest UTR submission
  (`submit_payment`) and guest cancellation/exchange (`request`), which send no phone, always failed
  with "Enter phone number with country code". Phone is now required only for send/verify.
- guest OTP phone matching accepts both `91XXXXXXXXXX` (place_order format) and legacy 10-digit rows,
  in the Edge Function and in `guest_order_after_otp` (008).
- Frontend: every Edge Function error showed the generic "Edge Function returned a non-2xx status
  code"; `invokeEdge` now surfaces the function's own message (wrong code, unknown order, etc.).
- Frontend: broken product images were removed from React-managed DOM (`parent.remove()`), which can
  crash later renders with a removeChild error; they are now hidden instead.
- Frontend: after a failed order (e.g. last unit sold to someone else) the catalogue is reloaded so
  stock shown matches the server.
- send-admin-notifications: reports failed sends instead of always `ok:true`.
- 008: customers could insert cancellation/exchange requests already marked `approved` (table INSERT
  grant + permissive policy). Restrictive `*_insert_pending_only` policies now require pending,
  admin fields empty and `customer_id = auth.uid()`.
- 008: `review_cancellation_request` redefined: admin-only, locks request and order, restores stock
  via the existing trigger exactly once, and closes requests for already-cancelled orders.
- 008: `admin_update_order_status` closes pending cancellation requests when an admin cancels.
- 008: re-running no longer fails on the deparsed restrictive stock policy (`stock>0oris_admin`);
  prechecks now include the columns its functions write (updated_at, tracking fields, customer_id).

- CSS: admin order/product rows now wrap at <=700px (previously only <=430px), so actions and the
  status select stay usable on phones and small tablets.
