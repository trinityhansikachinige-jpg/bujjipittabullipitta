import assert from "node:assert/strict";
import {
 HOME_DELIVERY_FEE,
 MAX_QTY_PER_PRODUCT,
 availablePaymentMethods,
 computeOrderTotals,
 hasAvailableStock,
 isSizeValidForProduct,
 isUuid,
 isValidIndianMobile,
 isValidUtr,
 maxPurchasableQty,
 normalizeIndianPhone,
 normalizeUtr,
 validateCheckoutInput,
 validateImageFile
} from "../src/storeHelpers.js";

const validProdId = "11111111-1111-4111-8111-111111111111";
const validProdId2 = "22222222-2222-4222-8222-222222222222";

// 1. Fixed ₹50 delivery fee & totals
assert.equal(HOME_DELIVERY_FEE, 50, "Home delivery fee must be ₹50");
assert.equal(MAX_QTY_PER_PRODUCT, 20, "Max qty per product must be 20");
{
 const totals = computeOrderTotals([
  { product_id: validProdId, qty: 2, price: 600 },
  { product_id: validProdId2, qty: 1, price: 350 }
 ]);
 assert.equal(totals.subtotal, 1550);
 assert.equal(totals.deliveryFee, 50);
 assert.equal(totals.total, 1600, "Delivery fee must be added exactly once");
}
{
 const totals = computeOrderTotals([]);
 assert.deepEqual(totals, { subtotal: 0, deliveryFee: 0, total: 0 }, "Empty carts should not show a delivery-only charge");
}
{
 const invalidTotals = computeOrderTotals([{ product_id: "bad-id", qty: 1, price: 500 }]);
 assert.ok(Number.isNaN(invalidTotals.subtotal), "Invalid items produce NaN subtotal");
 assert.ok(Number.isNaN(invalidTotals.total), "Invalid items produce NaN total");
}

// 2. Indian phone normalization & validation
assert.equal(normalizeIndianPhone("9876543210"), "9876543210");
assert.equal(normalizeIndianPhone("+91 98765 43210"), "9876543210");
assert.equal(normalizeIndianPhone("919876543210"), "9876543210");
assert.equal(normalizeIndianPhone("09876543210"), "9876543210");
assert.equal(isValidIndianMobile("+91 9876543210"), true);
assert.equal(isValidIndianMobile("5876543210"), false);
assert.equal(isValidIndianMobile("987654321"), false);

// 3. UTR validation
assert.equal(normalizeUtr("  utr123-abc "), "UTR123-ABC");
assert.equal(isValidUtr("UTR123456"), true);
assert.equal(isValidUtr("12345"), false);
assert.equal(isValidUtr("UTR$BAD"), false);

// 4. Stock & size helpers
const activeProduct = { id: validProdId, name: "Silk Saree", price: 1200, active: true, stock: 3, sizes: ["Free Size"] };
const outOfStockProduct = { id: validProdId2, name: "Kurti", price: 800, active: true, stock: 0, sizes: ["M", "L"] };
const inactiveProduct = { id: validProdId2, name: "Archived Kurti", price: 800, active: false, stock: 5, sizes: ["M"] };

assert.equal(hasAvailableStock(activeProduct, 3), true);
assert.equal(hasAvailableStock(activeProduct, 4), false);
assert.equal(hasAvailableStock({ ...activeProduct, stock: 1 }, 1), true);
assert.equal(hasAvailableStock({ ...activeProduct, stock: undefined }, 1), false);
assert.equal(maxPurchasableQty({ ...activeProduct, stock: null }), 0);
assert.equal(hasAvailableStock(outOfStockProduct, 1), false);
assert.equal(hasAvailableStock(inactiveProduct, 1), false);
assert.equal(maxPurchasableQty(activeProduct), 3);
assert.equal(maxPurchasableQty(outOfStockProduct), 0);
assert.equal(isSizeValidForProduct(outOfStockProduct, "m"), true);
assert.equal(isSizeValidForProduct(outOfStockProduct, ""), false);
assert.equal(isSizeValidForProduct(outOfStockProduct, "XXL"), false);
assert.equal(isSizeValidForProduct({ sizes: [] }, ""), true);

// 5. Checkout validation across payment methods, stock, sizes, and address
const baseCheckout = {
 name: "Asha Devi",
 phone: "+91 98765 43210",
 address: "12 Temple Road",
 city: "Puttaparthi",
 state: "Andhra Pradesh",
 pincode: "515134",
 payment_method: "cash_on_delivery"
};
const validSettings = {
 upi_id: "store@upi",
 upi_qr_image_url: "https://example.supabase.co/storage/v1/object/public/upi-qr/qr.png",
 qr_payments_enabled: true
};

{
 const res = validateCheckoutInput({
  items: [{ product_id: validProdId, qty: 2, price: 1200, size: "Free Size" }],
  products: [activeProduct],
  checkout: baseCheckout,
  settings: validSettings,
  supabaseConfigured: true,
  idempotencyKey: "key-1"
 });
 assert.equal(res.ok, true);
 assert.equal(res.mobile, "9876543210");
 assert.equal(res.payload.delivery_pincode, "515134");
 assert.equal(res.payload.items[0].quantity, 2);
}

{
 // Combined quantity across duplicate lines for same product exceeds stock
 const res = validateCheckoutInput({
  items: [
   { product_id: validProdId, qty: 2, price: 1200, size: "Free Size" },
   { product_id: validProdId, qty: 2, price: 1200, size: "Free Size" }
  ],
  products: [activeProduct],
  checkout: baseCheckout,
  settings: validSettings,
  supabaseConfigured: true,
  idempotencyKey: "key-2"
 });
 assert.equal(res.ok, false);
 assert.match(res.message, /Only 3 in stock/i);
}

{
 // Out of stock blocked
 const res = validateCheckoutInput({
  items: [{ product_id: validProdId2, qty: 1, price: 800, size: "M" }],
  products: [outOfStockProduct],
  checkout: baseCheckout,
  settings: validSettings,
  supabaseConfigured: true,
  idempotencyKey: "key-3"
 });
 assert.equal(res.ok, false);
 assert.match(res.message, /out of stock/i);
}
{
 // A missing/invalid stock value fails closed rather than making an unknown quantity sellable.
 const res = validateCheckoutInput({
  items: [{ product_id: validProdId, qty: 1, price: 1200, size: "Free Size" }],
  products: [{ ...activeProduct, stock: null }],
  checkout: baseCheckout,
  settings: validSettings,
  supabaseConfigured: true,
  idempotencyKey: "key-stock-unknown"
 });
 assert.equal(res.ok, false);
 assert.match(res.message, /out of stock/i);
}

{
 // Unconfigured UPI QR blocked
 const res = validateCheckoutInput({
  items: [{ product_id: validProdId, qty: 1, price: 1200, size: "Free Size" }],
  products: [activeProduct],
  checkout: { ...baseCheckout, payment_method: "upi_qr" },
  settings: { ...validSettings, qr_payments_enabled: false },
  supabaseConfigured: true,
  idempotencyKey: "key-4"
 });
 assert.equal(res.ok, false);
 assert.match(res.message, /QR payment is not configured/i);
}

{
 // Preview mode cannot place orders
 const res = validateCheckoutInput({
  items: [{ product_id: validProdId, qty: 1, price: 1200, size: "Free Size" }],
  products: [activeProduct],
  checkout: baseCheckout,
  settings: validSettings,
  supabaseConfigured: false,
  idempotencyKey: "key-5"
 });
 assert.equal(res.ok, false);
 assert.match(res.message, /Supabase is not configured/i);
}

// 5b. Only configured payment options are offered at checkout
assert.deepEqual(availablePaymentMethods({}), ["cash_on_delivery", "pay_at_store"], "No UPI ID: only COD / Pay at Store");
assert.deepEqual(availablePaymentMethods({ upi_id: "shop@upi" }), ["upi", "cash_on_delivery", "pay_at_store"]);
assert.deepEqual(availablePaymentMethods({ upi_id: "shop@upi", qr_payments_enabled: true, upi_qr_image_url: "" }), ["upi", "cash_on_delivery", "pay_at_store"], "QR needs an image");
assert.deepEqual(availablePaymentMethods({ upi_id: "shop@upi", qr_payments_enabled: true, upi_qr_image_url: "https://x/qr.png" }), ["upi", "upi_qr", "cash_on_delivery", "pay_at_store"]);

// 6. Image validation
assert.equal(validateImageFile({ type: "image/jpeg", size: 1024 }).ok, true);
assert.equal(validateImageFile({ type: "image/gif", size: 1024 }).ok, false);
assert.equal(validateImageFile({ type: "image/png", size: 6 * 1024 * 1024 }).ok, false);
assert.equal(isUuid(validProdId), true);
assert.equal(isUuid("not-a-uuid"), false);

console.log("All store helper unit tests passed (delivery fee, totals, phone, UTR, stock, sizes, checkout validation, image checks).");
