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
