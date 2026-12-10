import assert from "node:assert/strict";
import {
 KIDS_AGES,
 KIDS_SIZES,
 MAX_BULK_PRODUCTS,
 MAX_PRODUCT_STOCK,
 MAX_QTY_PER_PRODUCT,
 MENS_PANT_SIZES,
 MENS_SHIRT_SIZES,
 STOCK_OPTIONS,
 WOMENS_SIZES,
 accurateOrderPaymentStatus,
 availablePaymentMethods,
 computeDeliveryFee,
 computeOrderTotals,
 computeProductRatingStats,
 formatWhatsAppPhone,
 generateUniqueProductSlug,
 hasAvailableStock,
 isAgeValidForProduct,
 isDeliveryChargeConfigured,
 isSizeValidForProduct,
 isUuid,
 isValidIndianMobile,
 isValidUtr,
 maxPurchasableQty,
 normalizeIndianPhone,
 normalizeUtr,
 sanitizeReviewText,
 sanitizeWhatsAppParam,
 sizeOptionsForProduct,
 sortReviewsNewestFirst,
 validateCheckoutInput,
 validateImageFile,
 validateProductInput,
 validateReviewInput
} from "../src/storeHelpers.js";

const validProdId = "11111111-1111-4111-8111-111111111111";
const validProdId2 = "22222222-2222-4222-8222-222222222222";
const validProdId3 = "33333333-3333-4333-8333-333333333333";

// 1. Admin-controlled product-wise delivery charges & totals (never auto-invented, once per distinct product)
assert.equal(isDeliveryChargeConfigured({ delivery_charge: null }), false, "NULL delivery charge is not configured");
assert.equal(isDeliveryChargeConfigured({ delivery_charge: 0 }), true, "Explicit ₹0 delivery charge is configured");
assert.equal(isDeliveryChargeConfigured({ delivery_charge: 0, delivery_charge_configured: false }), false, "Unconfigured legacy 011 default-0 row is rejected");
assert.equal(isDeliveryChargeConfigured({ delivery_charge: 0, delivery_charge_configured: true }), true, "Intentionally configured ₹0 delivery charge stays allowed");
assert.equal(MAX_QTY_PER_PRODUCT, 20, "Max qty per product must be 20");
{
 // Unconfigured legacy 011 default-0 row (delivery_charge: 0, delivery_charge_configured: false) also blocks checkout
 const legacyZeroTotals = computeOrderTotals([{ product_id: validProdId, qty: 1, price: 800 }], [
  { id: validProdId, name: "Legacy Zero Product", delivery_charge: 0, delivery_charge_configured: false }
 ]);
 assert.ok(Number.isNaN(legacyZeroTotals.deliveryFee), "Legacy unconfigured 0 row must not invent free delivery");
 assert.deepEqual(legacyZeroTotals.unconfiguredProducts, ["Legacy Zero Product"]);

 // Unconfigured product delivery charge refuses to invent ₹0 or ₹50
 const unconfiguredCatalog = [{ id: validProdId, name: "Unconfigured Saree", delivery_charge: null }];
 const unconfiguredTotals = computeOrderTotals([{ product_id: validProdId, qty: 1, price: 800 }], unconfiguredCatalog);
 assert.ok(Number.isNaN(unconfiguredTotals.deliveryFee), "Unconfigured delivery must not invent a fee");
 assert.deepEqual(unconfiguredTotals.unconfiguredProducts, ["Unconfigured Saree"]);

 // Product A ₹500 with ₹40 delivery: qty 2 => subtotal 1000, delivery 40 (NOT 80), total 1040
 const catalog = [{ id: validProdId, name: "Product A", delivery_charge: 40 }];
 const totals = computeOrderTotals([
  { product_id: validProdId, qty: 2, price: 500 }
 ], catalog);
 assert.equal(totals.subtotal, 1000);
 assert.equal(totals.deliveryFee, 40, "Delivery charge must apply once per product regardless of quantity");
 assert.equal(totals.total, 1040);

 // Same product split across two variant lines (e.g., S and M) still charges delivery once
 const splitVariantTotals = computeOrderTotals([
  { product_id: validProdId, qty: 1, price: 500, size: "S" },
  { product_id: validProdId, qty: 1, price: 500, size: "M" }
 ], catalog);
 assert.equal(splitVariantTotals.subtotal, 1000);
 assert.equal(splitVariantTotals.deliveryFee, 40, "Distinct variants of the same product still incur one delivery charge");
 assert.equal(splitVariantTotals.total, 1040);
}
{
 // Product A (₹40 del) + Product B (₹60 del) => ₹100 delivery
 const catalog = [
  { id: validProdId, name: "Product A", delivery_charge: 40 },
  { id: validProdId2, name: "Product B", delivery_charge: 60 },
  { id: validProdId3, name: "Product C", delivery_charge: 25 }
 ];
 const twoProducts = computeOrderTotals([
  { product_id: validProdId, qty: 3, price: 600 },
  { product_id: validProdId2, qty: 2, price: 350 }
 ], catalog);
 assert.equal(twoProducts.subtotal, 2500);
 assert.equal(twoProducts.deliveryFee, 100);
 assert.equal(twoProducts.total, 2600);

 // Three distinct products => ₹40 + ₹60 + ₹25 = ₹125
 const threeProducts = computeOrderTotals([
  { product_id: validProdId, qty: 2, price: 500 },
  { product_id: validProdId2, qty: 1, price: 300 },
  { product_id: validProdId3, qty: 4, price: 200 }
 ], catalog);
 assert.equal(threeProducts.subtotal, 2100);
 assert.equal(threeProducts.deliveryFee, 125);
 assert.equal(threeProducts.total, 2225);

 // Zero delivery charge product
 const zeroDel = computeOrderTotals([
  { product_id: validProdId, qty: 2, price: 500 }
 ], [{ id: validProdId, name: "Free Ship Saree", delivery_charge: 0 }]);
 assert.equal(zeroDel.deliveryFee, 0);
 assert.equal(zeroDel.total, 1000);
}
{
 const totals = computeOrderTotals([]);
 assert.deepEqual(totals, { subtotal: 0, deliveryFee: 0, total: 0, deliveryBreakdown: [], unconfiguredProducts: [] }, "Empty carts should have zero subtotal and delivery");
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
const activeProduct = { id: validProdId, name: "Silk Saree", price: 1200, delivery_charge: 0, active: true, stock: 3, sizes: ["Free Size"] };
const outOfStockProduct = { id: validProdId2, name: "Kurti", price: 800, delivery_charge: 40, active: true, stock: 0, sizes: ["M", "L"] };
const inactiveProduct = { id: validProdId2, name: "Archived Kurti", price: 800, delivery_charge: 40, active: false, stock: 5, sizes: ["M"] };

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

// 7. Duplicate product slugs, stock 1-35 without default, department sizes/ages, and bulk product validation
assert.equal(MAX_PRODUCT_STOCK, 35);
assert.equal(MAX_BULK_PRODUCTS, 200, "Bulk add supports up to 200 products in one batch");
assert.equal(STOCK_OPTIONS.length, 35);
assert.equal(STOCK_OPTIONS[0], 1);
assert.equal(STOCK_OPTIONS[34], 35);

const slugA = generateUniqueProductSlug("Cotton Frock");
const slugB = generateUniqueProductSlug("Cotton Frock");
assert.notEqual(slugA, slugB, "Duplicate product names generate distinct unique slugs");
assert.match(slugA, /^cotton-frock-[a-z0-9]+$/);
assert.match(slugB, /^cotton-frock-[a-z0-9]+$/);

assert.equal(KIDS_AGES.length, 15);
assert.equal(KIDS_AGES[0], "1 Year");
assert.equal(KIDS_AGES[14], "15 Years");
assert.deepEqual(KIDS_SIZES, ["32-34", "24-26", "26-38", "38-40", "40-42"]);
assert.deepEqual(MENS_PANT_SIZES, ["28", "30", "32", "34", "36", "38", "40", "42", "44", "46", "48"]);
assert.deepEqual(MENS_SHIRT_SIZES, ["S", "M", "L", "XL", "XXL", "XXXL"]);
assert.deepEqual(WOMENS_SIZES, ["S", "M", "L", "XL", "XXL", "XXXL", "4XL", "5XL"]);

assert.deepEqual(sizeOptionsForProduct("women", "Kurtis"), WOMENS_SIZES);
assert.deepEqual(sizeOptionsForProduct("men", "Trousers"), MENS_PANT_SIZES);
assert.deepEqual(sizeOptionsForProduct("men", "Men's Pants"), MENS_PANT_SIZES);
assert.deepEqual(sizeOptionsForProduct("men", "Men's Shirts"), MENS_SHIRT_SIZES);
assert.deepEqual(sizeOptionsForProduct("kids", "Kids Frocks"), KIDS_SIZES);

const sampleCategories = [
 { id: "cat-women-kurtis", name: "Kurtis", department: "women" },
 { id: "cat-men-trousers", name: "Trousers", department: "men" },
 { id: "cat-kids-frocks", name: "Kids Frocks", department: "kids" }
];

const missingStockKids = validateProductInput({
 name: "Cotton Frock",
 department: "kids",
 category_id: "cat-kids-frocks",
 price: "799",
 delivery_charge: "0",
 stock: "",
 sizes: ["32-34", "24-26"],
 age_options: ["3 Years", "4 Years"],
 description: "Soft cotton frock"
}, { categories: sampleCategories, isEdit: false });
assert.equal(missingStockKids.ok, false, "Stock must be explicitly selected on creation (no silent default 1)");
assert.match(missingStockKids.message, /1 and 35/i);

const validKidsProduct = validateProductInput({
 name: "Cotton Frock",
 department: "kids",
 category_id: "cat-kids-frocks",
 price: "799",
 delivery_charge: "0",
 stock: "35",
 sizes: ["32-34", "24-26"],
 age_options: ["3 Years", "4 Years"],
 description: "Soft cotton frock"
}, { categories: sampleCategories, isEdit: false });
assert.equal(validKidsProduct.ok, true);
assert.equal(validKidsProduct.value.stock, 35, "Selected stock up to 35 saves cleanly");
assert.equal(validKidsProduct.value.delivery_charge, 0);
assert.deepEqual(validKidsProduct.value.age_options, ["3 Years", "4 Years"]);

// Products that do not need sizes or ages (e.g., Sarees/Dupattas/Kids Accessories) must save freely
const noSizeKids = validateProductInput({
 name: "Kids Blankets",
 department: "kids",
 category_id: "cat-kids-frocks",
 price: "799",
 delivery_charge: "40",
 stock: "1",
 sizes: [],
 age_options: []
}, { categories: sampleCategories, isEdit: false });
assert.equal(noSizeKids.ok, true, "Unnecessary size/age restrictions are not forced on products without them");

// Blank delivery charge on new product creation refuses to invent a default charge
const missingDeliveryCharge = validateProductInput({
 name: "Cotton Frock",
 department: "kids",
 category_id: "cat-kids-frocks",
 price: "799",
 delivery_charge: "",
 stock: "1"
}, { categories: sampleCategories, isEdit: false });
assert.equal(missingDeliveryCharge.ok, false);
assert.match(missingDeliveryCharge.message, /delivery charge/i);

const invalidNewStock = validateProductInput({
 name: "Silk Kurti",
 department: "women",
 category_id: "cat-women-kurtis",
 price: "1200",
 delivery_charge: "0",
 stock: "36",
 sizes: ["S", "4XL", "5XL"]
}, { categories: sampleCategories, isEdit: false });
assert.equal(invalidNewStock.ok, false);

const zeroNewStock = validateProductInput({
 name: "Silk Kurti",
 department: "women",
 category_id: "cat-women-kurtis",
 price: "1200",
 delivery_charge: "0",
 stock: "0",
 sizes: ["S"]
}, { categories: sampleCategories, isEdit: false });
assert.equal(zeroNewStock.ok, false, "New products require stock between 1 and 35");

const blankEditStock = validateProductInput({
 name: "Silk Kurti",
 department: "women",
 category_id: "cat-women-kurtis",
 price: "1200",
 stock: "",
 sizes: ["S"]
}, { categories: sampleCategories, isEdit: true });
assert.equal(blankEditStock.ok, false, "Edit also requires explicit stock selection");

const overMaxEditStock = validateProductInput({
 name: "Silk Kurti",
 department: "women",
 category_id: "cat-women-kurtis",
 price: "1200",
 stock: "36",
 sizes: ["S"]
}, { categories: sampleCategories, isEdit: true });
assert.equal(overMaxEditStock.ok, false, "Edit caps selectable stock at 35");

const preservedZeroStockEdit = validateProductInput({
 name: "Silk Kurti",
 department: "women",
 category_id: "cat-women-kurtis",
 price: "1200",
 stock: "0",
 sizes: ["S", "5XL"]
}, { categories: sampleCategories, isEdit: true });
assert.equal(preservedZeroStockEdit.ok, true);
assert.equal(preservedZeroStockEdit.value.stock, 0, "Edit preserves existing sold-out 0 stock");

// Product delivery charge validation (₹0 allowed, negative rejected, edit updates charge cleanly)
{
 const zeroChargeProduct = validateProductInput({
  name: "Free Delivery Kurti",
  department: "women",
  category_id: "cat-women-kurtis",
  price: "900",
  delivery_charge: "0",
  stock: "10",
  sizes: ["M"]
 }, { categories: sampleCategories, isEdit: false });
 assert.equal(zeroChargeProduct.ok, true);
 assert.equal(zeroChargeProduct.value.delivery_charge, 0);

 const negChargeProduct = validateProductInput({
  name: "Bad Charge",
  department: "women",
  category_id: "cat-women-kurtis",
  price: "900",
  delivery_charge: "-15",
  stock: "10",
  sizes: ["M"]
 }, { categories: sampleCategories, isEdit: false });
 assert.equal(negChargeProduct.ok, false);

 const editedCharge = validateProductInput({
  name: "Free Delivery Kurti",
  department: "women",
  category_id: "cat-women-kurtis",
  price: "900",
  delivery_charge: "65",
  stock: "10",
  sizes: ["M"]
 }, { categories: sampleCategories, isEdit: true });
 assert.equal(editedCharge.ok, true);
 assert.equal(editedCharge.value.delivery_charge, 65);
}

// UPI and COD calculations match for the same products
{
 const pA = { id: validProdId, name: "Product A", price: 500, delivery_charge: 40, active: true, stock: 5, sizes: ["M"] };
 const items = [{ product_id: validProdId, qty: 2, price: 500, delivery_charge: 40, size: "M" }];
 const codRes = validateCheckoutInput({
  items, products: [pA], checkout: { ...baseCheckout, payment_method: "cash_on_delivery" }, settings: validSettings, supabaseConfigured: true, idempotencyKey: "k-cod"
 });
 const upiRes = validateCheckoutInput({
  items, products: [pA], checkout: { ...baseCheckout, payment_method: "upi" }, settings: validSettings, supabaseConfigured: true, idempotencyKey: "k-upi"
 });
 assert.equal(codRes.ok, true);
 assert.equal(upiRes.ok, true);
 assert.deepEqual(computeOrderTotals(items, [pA]), {
  subtotal: 1000,
  deliveryFee: 40,
  total: 1040,
  deliveryBreakdown: [{ product_id: validProdId, name: "Product A", delivery_charge: 40 }],
  unconfiguredProducts: []
 });
}

// WhatsApp phone formatting, parameter sanitization & truthful payment statuses
assert.equal(formatWhatsAppPhone("9876543210"), "919876543210");
assert.equal(formatWhatsAppPhone("+91 98765 43210"), "919876543210");
assert.equal(formatWhatsAppPhone("09876543210"), "919876543210");
assert.equal(sanitizeWhatsAppParam("Line 1\nLine 2\t    End"), "Line 1 | Line 2 | End");
assert.match(accurateOrderPaymentStatus("upi", null), /Pending Payment Verification/i);
assert.doesNotMatch(accurateOrderPaymentStatus("upi", { status: "pending_verification" }), /Paid|Successful/i);
assert.match(accurateOrderPaymentStatus("upi", { status: "verified" }), /Verified \(Paid\)/i);
assert.match(accurateOrderPaymentStatus("cash_on_delivery", null), /Cash on Delivery/i);

// Kids checkout requires both size and age when age_options exist
const kidsProductRecord = { id: validProdId, name: "Cotton Frock", price: 799, delivery_charge: 40, active: true, stock: 5, sizes: ["32-34", "24-26"], age_options: ["5 Years", "6 Years"] };
assert.equal(isAgeValidForProduct(kidsProductRecord, "5 Years"), true);
assert.equal(isAgeValidForProduct(kidsProductRecord, ""), false);
assert.equal(isAgeValidForProduct(kidsProductRecord, "12 Years"), false);
{
 const unauthCheckout = validateCheckoutInput({
  items: [{ product_id: validProdId, qty: 1, price: 799, delivery_charge: 40, size: "32-34", age: "5 Years" }],
  products: [kidsProductRecord],
  checkout: baseCheckout,
  settings: validSettings,
  supabaseConfigured: true,
  idempotencyKey: "key-unauth",
  isLoggedIn: false
 });
 assert.equal(unauthCheckout.ok, false);
 assert.match(unauthCheckout.message, /log in|create an account/i);

 const legacyZeroCheckout = validateCheckoutInput({
  items: [{ product_id: validProdId, qty: 1, price: 799, delivery_charge: 0, delivery_charge_configured: false, size: "32-34", age: "5 Years" }],
  products: [{ ...kidsProductRecord, delivery_charge: 0, delivery_charge_configured: false }],
  checkout: baseCheckout,
  settings: validSettings,
  supabaseConfigured: true,
  idempotencyKey: "key-legacy-zero"
 });
 assert.equal(legacyZeroCheckout.ok, false);
 assert.match(legacyZeroCheckout.message, /Delivery charge has not been configured/i);

 const unconfiguredDeliveryCheckout = validateCheckoutInput({
  items: [{ product_id: validProdId, qty: 1, price: 799, delivery_charge: null, size: "32-34", age: "5 Years" }],
  products: [{ ...kidsProductRecord, delivery_charge: null }],
  checkout: baseCheckout,
  settings: validSettings,
  supabaseConfigured: true,
  idempotencyKey: "key-nodel"
 });
 assert.equal(unconfiguredDeliveryCheckout.ok, false);
 assert.match(unconfiguredDeliveryCheckout.message, /Delivery charge has not been configured/i);
 const missingAgeCheckout = validateCheckoutInput({
  items: [{ product_id: validProdId, qty: 1, price: 799, size: "32-34", age: "" }],
  products: [kidsProductRecord],
  checkout: baseCheckout,
  settings: validSettings,
  supabaseConfigured: true,
  idempotencyKey: "key-kids-1"
 });
 assert.equal(missingAgeCheckout.ok, false);
 assert.match(missingAgeCheckout.message, /select an available age/i);

 const validAgeCheckout = validateCheckoutInput({
  items: [{ product_id: validProdId, qty: 1, price: 799, size: "32-34", age: "5 Years" }],
  products: [kidsProductRecord],
  checkout: baseCheckout,
  settings: validSettings,
  supabaseConfigured: true,
  idempotencyKey: "key-kids-2"
 });
 assert.equal(validAgeCheckout.ok, true);
 assert.equal(validAgeCheckout.payload.items[0].age, "5 Years");
 assert.equal(validAgeCheckout.payload.items[0].size, "32-34");
}

// 8. Product star ratings, review sanitization/validation, breakdown & newest-first sorting
assert.deepEqual(
 computeProductRatingStats([]),
 { averageRating: 0, reviewCount: 0, breakdown: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 } },
 "Products without reviews report zero count/rating without fabricated numbers"
);
assert.equal(sanitizeReviewText("<b>Lovely</b>   fabric!\nGreat fit"), "Lovely fabric! Great fit");
assert.equal(validateReviewInput({ rating: 0, review_text: "Good" }).ok, false, "Rating below 1 rejected");
assert.equal(validateReviewInput({ rating: 6, review_text: "Good" }).ok, false, "Rating above 5 rejected");
assert.equal(validateReviewInput({ rating: 5, review_text: "Hi" }).ok, false, "Short review (<3 chars) rejected");
assert.equal(validateReviewInput({ rating: 5, review_text: "<b>  </b>" }).ok, false, "HTML-only empty review rejected");
const validRev = validateReviewInput({ rating: 4, review_text: " Soft <script>cotton</script> fabric, fits well. " });
assert.equal(validRev.ok, true);
assert.equal(validRev.value.rating, 4);
assert.equal(validRev.value.review_text, "Soft cotton fabric, fits well.");

const sampleReviews = [
 { id: "r1", rating: 5, created_at: "2026-12-01T10:00:00Z", approved: true },
 { id: "r2", rating: 4, created_at: "2026-12-03T10:00:00Z", approved: true },
 { id: "r3", rating: 5, created_at: "2026-12-02T10:00:00Z", approved: true },
 { id: "r4", rating: 1, created_at: "2026-12-04T10:00:00Z", approved: false }
];
assert.deepEqual(
 sortReviewsNewestFirst(sampleReviews.filter(r => r.approved)).map(r => r.id),
 ["r2", "r3", "r1"],
 "Approved reviews sort newest first"
);
assert.deepEqual(
 computeProductRatingStats(sampleReviews),
 { averageRating: 4.67, reviewCount: 3, breakdown: { 5: 2, 4: 1, 3: 0, 2: 0, 1: 0 } },
 "Approved rating average, count, and 1-5 breakdown exclude unapproved reviews"
);

console.log("All store helper unit tests passed (delivery fee, totals, phone, UTR, stock, sizes, ages, slugs, product/checkout/review validation, ratings, image checks).");
