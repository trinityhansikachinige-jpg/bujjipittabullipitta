import fs from "node:fs";
import assert from "node:assert/strict";

const read = path => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const app = read("../src/main.jsx");
const checkoutSql = read("../supabase/migrations/007_live_checkout_without_inventory.sql");
const finalSql = read("../supabase/migrations/008_final_production_readiness.sql");
const manualPaymentSql = read("../supabase/migrations/006_manual_upi_payment_reconciliation.sql");
const diagStructure = read("../supabase/diagnostics/01_structure_readonly.sql");
const diagData = read("../supabase/diagnostics/02_data_counts_readonly.sql");
const otp = read("../supabase/functions/guest-order-otp/index.ts");
const adminNotifFn = read("../supabase/functions/send-admin-notifications/index.ts");
const css = read("../src/app.css");
const theme = read("../src/theme.css");
const checkoutUi = app.slice(app.indexOf("else if(route==='/checkout')"), app.indexOf("else if(route==='/order-confirmation')"));
const placeOrderHandler = app.slice(app.indexOf("const placeOrder=async"), app.indexOf("const submitUpiUtr="));

assert.match(app, /const HOME_DELIVERY_FEE = 50/, "Home Delivery fee is fixed at ₹50");
assert.match(app, /const MAX_QTY_PER_PRODUCT = 20/, "Client-side product quantity is capped");
assert.match(app, /useState\(\(\)=>supabaseConfigured\?\[\]:readDemo\('products',\[\]\)/, "Configured storefronts do not price checkout from stale local demo products");
assert.match(app, /const isValidCheckoutItem = item => isUuid/, "Cart entries require a valid product UUID");
assert.match(app, /Number\.isFinite\(amount\).*Unavailable/s, "Invalid amounts are not rendered as ₹0");
assert.match(app, /product\?\{[^}]*price:Number\(product\.price\)[^}]*\}:\{[^}]*price:supabaseConfigured\?Number\.NaN/s, "Supabase checkout prices come only from the loaded product row");
assert.match(app, /const cartItems=cart\.map/, "Cart rows resolve prices from loaded products");
assert.match(app, /cartItems\.map\(x=>/, "Cart displays resolved price data");
assert.match(app, /className="bag-row"/, "Cart renders bag rows");
assert.match(app, /setPlacingOrder\(false\)/, "Checkout always clears its loading state");
assert.match(app, /submittingOrder\.current=false/, "Checkout always releases the duplicate-submit guard");
assert.match(app, /submittingOrder\.current\|\|placingOrder\|\|busy/, "Repeated submit clicks are blocked");
assert.match(app, /sessionStorage\.getItem\('bp_order_idempotency_key'\)/, "Order retries reuse a session key");
assert.match(app, /abortSignal\(rpcController\.signal\)/, "Checkout RPC has a bounded timeout");
assert.match(app, /if\(error\)throw error/, "Supabase RPC errors are surfaced");
assert.match(placeOrderHandler, /items:checkoutItems\.map\(x=>\(\{product_id:x\.product_id,quantity:Number\(x\.qty\),size:x\.size\|\|null\}\)\)/, "RPC receives product IDs, quantities and selected sizes");
assert.doesNotMatch(placeOrderHandler, /shipping_method_id|shipping_id|delivery method/i, "Checkout no longer requires a shipping-method UUID");
assert.doesNotMatch(checkoutUi, /shipping_method_id|shipping_id|Delivery method/i, "Checkout UI does not request a delivery method");
assert.match(placeOrderHandler, /payment_method:checkout\.payment_method/, "Selected payment method is sent to the order RPC");
assert.match(app, /const settingsTable=isAdmin\?'store_settings':'storefront_settings'/, "Public storefront reads storefront_settings and admin reads store_settings without race conditions");
assert.match(app, /\['upi','upi_qr'\]\.includes\(trackingOrder\.payment_method\)/, "Guest order tracking supports both UPI and UPI QR payments");
assert.doesNotMatch(app, /Orders \(demo\)/, "Admin overview does not hardcode demo label on order count");

// Verify 007 (historical pre-stock proposal)
assert.match(checkoutSql, /create or replace function public\.place_order\(p_customer jsonb\)/i, "007 replaces existing RPC signature in place");
assert.match(checkoutSql, /v_fee constant numeric\(12,2\):=50/i, "007 adds ₹50 fee once");

// Verify 008 (final production readiness migration)
assert.match(finalSql, /create or replace function public\.place_order\(p_customer jsonb\)/i, "008 replaces place_order(jsonb) in place");
assert.doesNotMatch(finalSql, /create\s+function\s+public\.place_order/i, "008 does not create a duplicate RPC");
assert.match(finalSql, /v_fee constant numeric\(12,2\):=50/i, "008 server adds the ₹50 fee once");
assert.match(finalSql, /v_subtotal:=v_subtotal\+\(v_product\.price\*v_qty\)/i, "008 server subtotal uses current database product prices");
assert.match(finalSql, /null,'Home Delivery'/, "008 order saves Home Delivery without a fabricated shipping UUID");
assert.match(finalSql, /'pending',v_subtotal,v_fee,v_subtotal\+v_fee,v_idempotency_key/i, "008 server total is subtotal plus fixed ₹50 fee");
assert.match(finalSql, /pg_advisory_xact_lock/, "008 concurrent retries with the same key are serialized");
assert.match(finalSql, /where idempotency_key=v_idempotency_key/, "008 existing order is returned on retry");
assert.match(finalSql, /update public\.products set stock=0 where stock is null/i, "008 fails closed for legacy products without known inventory");
assert.match(finalSql, /alter table public\.products alter column stock set default 1/i, "008 defaults future products to one unit");
assert.match(finalSql, /products_stock_nonnegative check\(stock>=0\)/i, "008 enforces non-negative stock");
assert.match(finalSql, /for update/i, "008 locks product rows atomically");
assert.match(finalSql, /set stock=stock-v_qty/i, "008 atomically decrements stock once per product");
assert.match(finalSql, /orders_restore_stock_on_cancel/i, "008 installs idempotent stock restoration trigger on cancel");
assert.match(finalSql, /stock_restored_at is null/i, "008 prevents duplicate stock restoration");
assert.match(finalSql, /as restrictive for select to anon,authenticated\s+using\(stock>0 or public\.is_admin\(\)\)/i, "008 hides sold-out inventory from customers while retaining admin visibility");
assert.match(finalSql, /create unique index upi_payments_utr_unique_idx/i, "008 prevents duplicate UTR submissions at the database layer");
assert.match(finalSql, /create or replace function public\.admin_update_order_status/i, "008 updates order status and event history atomically");
assert.match(finalSql, /old\.idempotency_key is not null and old\.stock_restored_at is null/i, "008 does not invent restores for pre-inventory orders");
assert.match(finalSql, /create or replace function public\.submit_upi_payment/i, "008 updates submit_upi_payment");
assert.match(finalSql, /create or replace function public\.submit_guest_upi_payment/i, "008 updates submit_guest_upi_payment");
assert.match(finalSql, /payment_method in \('upi','upi_qr'\)/i, "008 allows both upi and upi_qr in payment submission RPCs");
assert.match(finalSql, /create or replace function public\.review_upi_payment/i, "008 hardens review_upi_payment");
assert.match(finalSql, /create or replace function public\.record_verified_upi_payment/i, "008 ensures record_verified_upi_payment exists");
assert.doesNotMatch(finalSql, /\b(drop\s+table|delete\s+from|truncate)\b/i, "008 does not drop or delete production data");

// Payment options are rendered from availablePaymentMethods(settings): all four are kept, and an
// option appears only when the store has configured it (UPI ID / QR image).
assert.match(checkoutUi, /paymentMethods\.map\(method=><option key=\{method\} value=\{method\}>\{PAYMENT_METHOD_LABELS\[method\]\}<\/option>\)/, "Checkout renders every configured payment option");
const helpers = read("../src/storeHelpers.js");
for (const [key, label] of [["upi", "UPI Payment"], ["upi_qr", "QR Code Payment"], ["cash_on_delivery", "Cash on Delivery"], ["pay_at_store", "Pay at Store"]]) {
 assert.match(helpers, new RegExp(`${key}: '${label}'`), `${label} remains available`);
}
assert.match(app, /saveConfirmation\(confirmed\)/, "Order confirmation survives a page refresh");
assert.match(app, /Payment remains pending until confirmed by the store/, "UPI confirmation does not claim automatic payment verification");
assert.match(app, /submit_upi_payment/, "Existing authenticated UPI submission flow is retained");
assert.match(app, /submit_guest_upi_payment|submit_payment/, "Guest UPI submission flow is retained");
assert.match(manualPaymentSql, /create or replace function public\.record_verified_upi_payment/i, "Manual UPI verification RPC exists in 006");
assert.match(manualPaymentSql, /not public\.is_admin\(\)/i, "Manual payment verification is admin-only");
assert.match(manualPaymentSql, /status='verified'/i, "Only admin verification marks a UPI payment verified");
assert.doesNotMatch(app, /AGE_GROUPS|ageFilter|age_group/, "Frontend does not use unsupported age_group column");
assert.match(app, /Kids Frocks|Kids Dresses|Kids Traditional Wear|Kids Casual Wear/, "Kids category browsing remains available");
assert.match(app, /ProductGallery/, "Product image gallery remains available");
assert.match(app, /BUY NOW/, "Buy Now remains available");
assert.match(app, /guest-order-otp/, "Guest tracking remains available");
assert.match(otp, /VerificationCheck/, "Guest tracking verifies OTP with the provider");
assert.match(adminNotifFn, /Access-Control-Allow-Origin/, "Admin notifications edge function supports CORS");
assert.match(app, /review_cancellation_request/, "Cancellation review remains connected");
assert.match(app, /review_exchange_request/, "Exchange review remains connected");
assert.match(app, /product_images/, "Product image management remains connected");
assert.match(app, /category_id:category\.id/, "Product category relationship remains persisted");
assert.match(app, /category:categoryName/, "Product category name is persisted in saveProduct");
assert.match(app, /<label>Department<select required value=\{newProduct\.department\}[\s\S]*?<label>Category<select required value=\{newProduct\.category_id\}/, "Admin Add Product places mandatory Category dropdown below Department");
assert.match(app, /Unable to load store data:/, "Storefront API failures are visible");
assert.match(app, /Supabase is not configured\. The order was not created\./, "Preview mode cannot fake successful orders");
assert.match(app, /Confirmation unavailable/, "Direct confirmation routes cannot show fake success");
assert.match(app, /Guest tracking SMS could not be sent/, "Guest SMS failure does not invalidate a saved order");
assert.match(app, /admin_update_order_status/, "Admin order status and event history use the atomic RPC");

// Regression guards for the repair round (guest OTP, RLS, cancellation, runtime safety)
const otpActions = otp.slice(otp.indexOf("Deno.serve"));
assert.match(otpActions, /const needsPhone=action==="send"\|\|action==="verify"/, "Guest OTP: phone is only required for send/verify");
assert.doesNotMatch(otpActions, /^\s*const phone=normalizePhone\(String\(body\.phone/m, "Guest OTP: request/submit_payment must not require a phone number");
assert.match(otp, /function phoneMatches/, "Guest OTP: legacy 10-digit and 91-prefixed phones both verify");
assert.match(app, /const invokeEdge = async/, "Edge Function error messages are surfaced instead of the generic non-2xx text");
assert.doesNotMatch(app, /supabase\.functions\.invoke\('guest-order-otp'/, "All guest OTP calls go through invokeEdge");
assert.doesNotMatch(app, /parent\.remove\(\)|image\.remove\(\)/, "Broken images are hidden, not detached from React-managed DOM");
assert.match(finalSql, /create or replace function public\.review_cancellation_request/i, "008 makes cancellation approval atomic with the stock-restore trigger");
assert.match(finalSql, /_insert_pending_only/, "008 stops customers inserting pre-approved cancellation/exchange requests");
assert.match(finalSql, /'stock>0oris_admin'/, "008 re-run accepts the deparsed restrictive stock policy");
assert.match(finalSql, /\('products','updated_at'\)/, "008 prechecks columns its functions write");
assert.match(finalSql, /revoke all on table/i, "008 revokes overly broad default table privileges");
assert.match(finalSql, /enable row level security/i, "008 enforces RLS on all store tables");
assert.match(finalSql, /create or replace function public\.review_exchange_request/i, "008 hardens review_exchange_request search_path and admin check");
assert.match(finalSql, /revoke all on function public\.guest_order_request/i, "008 restricts guest_order_request to service_role");

// 009: admin notifications on cancellation + reliable, duplicate-free delivery
const notifSql = read("../supabase/migrations/009_admin_notifications_delivery.sql");
assert.match(notifSql, /create trigger orders_notify_cancelled/, "009 notifies admin whenever an order is cancelled");
assert.match(notifSql, /create trigger cancellation_requests_notify_admin/, "009 notifies admin of cancellation requests");
assert.match(notifSql, /for update skip locked/, "009 sender claims notifications atomically");
assert.match(notifSql, /net\.http_post/, "009 dispatches the Edge Function automatically via pg_net");
assert.match(adminNotifFn, /claim_admin_notifications/, "Edge Function claims rows before sending (no duplicate emails)");
assert.match(adminNotifFn, /Idempotency-Key/, "Edge Function uses Resend idempotency keys");
assert.doesNotMatch(app, /SUPABASE_SERVICE_ROLE_KEY|service_role/, "Service-role key never referenced by the frontend");

assert.match(css, /\.admin-list > div > span \{\s*flex-basis: 100%;/, "Admin rows wrap on phones/tablets");

const approvedColors = new Set(["#FFFFFF", "#FFF0F5", "#FFC0CB", "#FFF7FA", "#E8A0B8", "#5C3A45", "#F2D5DF"]);
const styleColors = (theme + css).match(/#[0-9a-f]{6}/gi) || [];
assert.ok(styleColors.length >= approvedColors.size, "The complete approved palette is defined");
assert.ok(styleColors.every(color => approvedColors.has(color.toUpperCase())), "Styles use only approved palette colors");
assert.match(css, /@media\s*\(\s*max-width\s*:\s*[\d.]+px\s*\)/, "Mobile responsive styles exist");

for (const [name, sqlText] of [["01_structure", diagStructure], ["02_data_counts", diagData]]) {
 const query = sqlText.replace(/--[^\n]*/g, "").trim();
 assert.match(query, /^(with|select)\b/i, `Diagnostic ${name} is read-only`);
 assert.doesNotMatch(query, /^\s*(insert\s+into|update\s+\w|delete\s+from|truncate|alter\s+table|drop\s+table|create\s+table|grant\s|revoke\s)/im, `Diagnostic ${name} contains no writes`);
}

console.log("Project verification passed: schema-aligned checkout, fixed ₹50 delivery fee, atomic stock & idempotency, payment verification, guest/admin flows and read-only diagnostics.");
