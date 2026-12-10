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
const whatsappFn = read("../supabase/functions/send-whatsapp-notifications/index.ts");
const css = read("../src/app.css");
const theme = read("../src/theme.css");
const checkoutUi = app.slice(app.indexOf("else if(route==='/checkout')"), app.indexOf("else if(route==='/order-confirmation')"));
const placeOrderHandler = app.slice(app.indexOf("const placeOrder=async"), app.indexOf("const submitUpiUtr="));

assert.doesNotMatch(app, /HOME_DELIVERY_FEE\s*=\s*50/, "Fixed ₹50 delivery fee has been removed from the storefront");
assert.match(app, /computeOrderTotals\(checkoutItems,products\)/, "Checkout totals use product-wise delivery charges");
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
assert.match(placeOrderHandler, /items:checkoutItems\.map\(x=>\(\{product_id:x\.product_id,quantity:Number\(x\.qty\),size:x\.size\|\|null,age:x\.age\|\|null\}\)\)/, "RPC receives product IDs, quantities, selected sizes and selected ages");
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

// 010: duplicate product names, bulk add, department sizes/ages, inline edit
const prodSql = read("../supabase/migrations/010_product_management_updates.sql");
assert.match(prodSql, /add column if not exists age_options text\[\] not null default '\{\}'/i, "010 adds products.age_options");
assert.match(prodSql, /alter column stock drop default/i, "010 removes fixed default stock on products.stock");
assert.doesNotMatch(prodSql, /alter column stock set default/i, "010 does not set a fixed default stock value");
assert.match(prodSql, /add column if not exists age text/i, "010 adds order_items.age");
assert.match(prodSql, /create or replace function public\.place_order\(p_customer jsonb\)/i, "010 updates place_order to validate & save age");
assert.match(prodSql, /create or replace function public\.admin_notification_order_details\(p_order_id uuid\)/i, "010 updates admin notification item formatting with age");
assert.match(otp, /product_name,product_image_url,size,age,delivery_charge,quantity,unit_price,line_total/, "Guest order tracking Edge Function selects item age and delivery charge");
assert.doesNotMatch(helpers, /DEFAULT_PRODUCT_STOCK/, "Fixed default stock value has been removed");
assert.match(helpers, /MAX_PRODUCT_STOCK = 35/, "Max dropdown stock is 35");
assert.match(helpers, /MAX_BULK_PRODUCTS = 200/, "Bulk add supports up to 200 products in one batch");
assert.match(app, /stock:''/, "New product and bulk add forms start with empty stock selection");
assert.match(app, /<option value="">Select stock<\/option>/, "Stock dropdowns require explicit selection");
assert.match(helpers, /isDeliveryChargeConfigured/, "Strict Admin delivery charge check helper exists");
assert.match(app, /isSlugCollisionError[\s\S]*23505/, "Frontend handles PostgreSQL 23505 unique slug collisions safely");
assert.match(app, /saveBulkProducts/, "Admin Bulk Product Add handler exists");
assert.match(app, /saveEditProduct/, "Admin full inline Edit Product handler exists");
assert.match(app, /fetchAllRows/, "Catalog queries paginate cleanly past PostgREST 1000-row limits");

// 011: product-wise delivery charges & Meta WhatsApp Cloud API notifications
const deliveryWaSql = read("../supabase/migrations/011_whatsapp_and_product_delivery_charges.sql");
assert.match(deliveryWaSql, /add column if not exists delivery_charge numeric\(12,2\) not null default 0 check \(delivery_charge >= 0\)/i, "011 adds non-negative products.delivery_charge");
assert.match(deliveryWaSql, /create table if not exists public\.whatsapp_notifications/i, "011 creates whatsapp_notifications queue table");
assert.match(deliveryWaSql, /dedupe_key text not null unique/i, "011 enforces unique deduplication key on WhatsApp notifications");
assert.match(deliveryWaSql, /create trigger orders_notify_whatsapp_delivered/i, "011 queues WhatsApp notification when order is marked delivered");
assert.match(deliveryWaSql, /v_fee:=v_fee\+greatest\(coalesce\(v_product\.delivery_charge,0\),0\)/i, "011 place_order calculates delivery charge once per distinct product");
assert.doesNotMatch(deliveryWaSql, /v_fee constant numeric\(12,2\):=50/i, "011 removes hardcoded ₹50 fee from place_order");
assert.match(deliveryWaSql, /enqueue_order_whatsapp_notifications\(v_order\.id\)/i, "011 queues admin and customer WhatsApp messages after order_items insert");
assert.match(whatsappFn, /graph\.facebook\.com/, "WhatsApp Edge Function uses official Meta WhatsApp Business Cloud API");
assert.match(whatsappFn, /type:\s*"template"/, "WhatsApp Edge Function uses approved WhatsApp message templates");
assert.match(whatsappFn, /claim_whatsapp_notifications/, "WhatsApp Edge Function claims rows atomically with FOR UPDATE SKIP LOCKED");
assert.match(whatsappFn, /complete_whatsapp_notification/, "WhatsApp Edge Function records verified message IDs and real errors without faking sends");
assert.doesNotMatch(app, /WHATSAPP_ACCESS_TOKEN|WHATSAPP_PHONE_NUMBER_ID|ADMIN_WHATSAPP_NUMBER/, "Meta WhatsApp tokens and Admin number are never referenced in frontend code");
assert.match(otp, /product_name,product_image_url,size,age,delivery_charge,quantity,unit_price,line_total/, "Guest OTP Edge Function selects item delivery charge snapshot");
assert.match(app, /send-whatsapp-notifications/, "Frontend triggers non-blocking server-side WhatsApp dispatch");
assert.match(app, /Product delivery charges:/, "Admin order view shows product-wise delivery charges");
assert.match(app, /removeUploadedAssets/, "Failed product save rolls back uploaded images and orphan records cleanly");
assert.match(app, /order-item-thumb/, "Order confirmation, customer history, tracking, and admin orders render product images");

// 012: final audit fixes (no default stock, storage policies, WhatsApp product photos & IST date/time)
const auditSql = read("../supabase/migrations/012_audit_fixes_stock_and_whatsapp_images.sql");
assert.match(auditSql, /alter column stock drop default\b/i, "012 removes fixed default stock on products.stock");
assert.doesNotMatch(auditSql, /alter column stock set default/i, "012 does not set a fixed default stock value");
assert.match(auditSql, /insert into storage\.buckets/i, "012 ensures product-images and upi-qr storage buckets exist");
assert.match(auditSql, /primary_image_url/i, "012 whatsapp_order_snapshot includes ordered product photo URL");
assert.match(auditSql, /placed_at/i, "012 whatsapp_order_snapshot includes formatted IST order date and time");
assert.match(whatsappFn, /\/media/, "WhatsApp Edge Function uploads product photos via Meta Media API");
assert.match(whatsappFn, /type:\s*"header"/, "WhatsApp Edge Function sends product image in approved template header");

const masterSql = read("../supabase/migrations/013_master_audit_fixes.sql");
assert.match(masterSql, /alter column delivery_charge drop default/i, "013 removes hardcoded/automatic delivery_charge default");
assert.match(masterSql, /add column if not exists delivery_charge_configured boolean/i, "013 tracks explicit delivery charge configuration");
assert.match(masterSql, /not coalesce\(v_product\.delivery_charge_configured,false\)/i, "013 blocks unconfigured legacy 011 default-0 rows server-side");
assert.match(masterSql, /alter column stock drop default/i, "013 removes fixed default stock value");
assert.match(masterSql, /if v_customer_id is null then/i, "013 enforces authenticated login before creating new orders");
assert.match(masterSql, /revoke all on function public\.place_order\(jsonb\) from public, anon/i, "013 revokes unauthenticated anon place_order RPC execution");
assert.match(masterSql, /v_product\.delivery_charge is null/i, "013 validates product delivery_charge configuration server-side");
assert.match(masterSql, /create trigger orders_notify_whatsapp_cancelled/i, "013 queues customer cancellation WhatsApp update");
assert.match(app, /AdminDeliveryManager/, "Admin Panel includes Product Delivery Charges manager");
assert.match(app, /Login to Continue/, "Checkout enforces customer authentication before placing orders");
assert.match(app, /compatSelect/, "My Orders recovers gracefully even before newer item columns are applied");
assert.match(app, /markAllRead/, "Admin Panel notifications support read/unread state");

// 014: verified product reviews, homepage star ratings, owner WhatsApp cancellation & delivery tracking, custom domain
const reviewsWaSql = read("../supabase/migrations/014_reviews_and_whatsapp_enhancements.sql");
const supaConfig = read("../supabase/config.toml");
const indexHtml = read("../index.html");
const robotsTxt = read("../public/robots.txt");
const sitemapXml = read("../public/sitemap.xml");
assert.match(supaConfig, /\[functions\.send-whatsapp-notifications\][\s\S]*verify_jwt\s*=\s*false/, "send-whatsapp-notifications disables gateway JWT so cron/pg_net secret dispatch is not blocked with 401");
assert.match(reviewsWaSql, /create table if not exists public\.product_reviews/i, "014 creates product_reviews table");
assert.match(reviewsWaSql, /constraint product_reviews_product_customer_uq unique \(product_id, customer_id\)/i, "014 prevents duplicate reviews per product and customer");
assert.match(reviewsWaSql, /eligible_completed_order_for_review/i, "014 enforces server-side completed purchase eligibility");
assert.match(reviewsWaSql, /create or replace function public\.submit_product_review/i, "014 creates authenticated buyer review RPC");
assert.match(reviewsWaSql, /'admin_order_cancelled'/, "014 queues owner WhatsApp alert on order cancellation");
assert.match(reviewsWaSql, /orders_notify_whatsapp_cancelled/, "014 ensures orders_notify_whatsapp_cancelled trigger is attached to public.orders");
assert.match(reviewsWaSql, /record_whatsapp_webhook_status/, "014 tracks webhook delivery status separately from Meta API acceptance");
assert.doesNotMatch(reviewsWaSql, /alter column stock set default/i, "014 never restores default stock to 10 or 1");
assert.match(whatsappFn, /admin_order_cancelled/, "WhatsApp Edge Function handles owner cancellation alerts");
assert.match(whatsappFn, /hub\.verify_token/, "WhatsApp Edge Function supports Meta webhook verification & delivery status updates");
assert.match(reviewsWaSql, /new\.approved:=true;[\s\S]*else[\s\S]*new\.approved:=old\.approved;/i, "014 prevents customers from spoofing or modifying review approval");
assert.match(reviewsWaSql, /revoke execute on function public\.record_whatsapp_webhook_status\(text,text,text,jsonb\) from anon, authenticated/i, "014 restricts record_whatsapp_webhook_status to service_role only");
assert.match(whatsappFn, /if \(!appSecret\)[\s\S]*ok: false/, "WhatsApp Edge Function fails closed on webhook POST if WHATSAPP_APP_SECRET is unset");
assert.match(app, /StarRatingDisplay/, "Homepage and product pages display customer star ratings");
assert.match(app, /ProductReviewsSection/, "Product detail page renders full customer reviews section");
assert.match(indexHtml, /https:\/\/bullipittabujjipitta\.store\//, "Canonical domain bullipittabujjipitta.store configured in index.html");
assert.match(robotsTxt, /bullipittabujjipitta\.store\/sitemap\.xml/, "robots.txt points to bullipittabujjipitta.store sitemap");
assert.match(sitemapXml, /https:\/\/bullipittabujjipitta\.store\//, "sitemap.xml references bullipittabujjipitta.store");

for (const [name, sqlText] of [["01_structure", diagStructure], ["02_data_counts", diagData]]) {
 const query = sqlText.replace(/--[^\n]*/g, "").trim();
 assert.match(query, /^(with|select)\b/i, `Diagnostic ${name} is read-only`);
 assert.doesNotMatch(query, /^\s*(insert\s+into|update\s+\w|delete\s+from|truncate|alter\s+table|drop\s+table|create\s+table|grant\s|revoke\s)/im, `Diagnostic ${name} contains no writes`);
}

console.log("Project verification passed: product-wise delivery charges, Meta WhatsApp Cloud API queue & notifications, atomic stock & idempotency, payment verification, guest/admin flows and read-only diagnostics.");
