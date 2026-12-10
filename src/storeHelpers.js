export const MAX_QTY_PER_PRODUCT = 20;
export const ALLOWED_PAYMENT_METHODS = ['upi', 'upi_qr', 'cash_on_delivery', 'pay_at_store'];
export const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const isUuid = value =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));

export const normalizeIndianPhone = value => {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
};

export const isValidIndianMobile = value => /^[6-9]\d{9}$/.test(normalizeIndianPhone(value));

export const normalizeUtr = value => String(value || '').trim().toUpperCase();

export const isValidUtr = value => /^[A-Z0-9][A-Z0-9-]{5,49}$/.test(normalizeUtr(value));

export const validateImageFile = file => {
  if (!file) return { ok: false, error: 'Please select an image file.' };
  if (file.type && !ALLOWED_IMAGE_TYPES.includes(file.type)) {
    return { ok: false, error: 'Only JPEG, PNG, and WebP images are supported.' };
  }
  if (typeof file.size === 'number' && file.size > MAX_IMAGE_BYTES) {
    return { ok: false, error: 'Image size must be 5 MB or less.' };
  }
  return { ok: true, error: '' };
};

export const MAX_PRODUCT_STOCK = 35;
export const MAX_BULK_PRODUCTS = 200;
export const isDeliveryChargeConfigured = product => {
  if (product?.delivery_charge_configured === false) return false;
  const raw = product?.delivery_charge;
  if (raw === '' || raw === null || raw === undefined) return false;
  const charge = Number(raw);
  return Number.isFinite(charge) && charge >= 0;
};
export const STOCK_OPTIONS = Array.from({ length: MAX_PRODUCT_STOCK }, (_, index) => index + 1);
export const KIDS_AGES = Array.from({ length: 15 }, (_, index) => `${index + 1} ${index === 0 ? 'Year' : 'Years'}`);
export const KIDS_SIZES = ['32-34', '24-26', '26-38', '38-40', '40-42'];
export const MENS_PANT_SIZES = ['28', '30', '32', '34', '36', '38', '40', '42', '44', '46', '48'];
export const MENS_SHIRT_SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'];
export const WOMENS_SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL', '4XL', '5XL'];

export const isPantsCategory = categoryName =>
  /\b(pant|pants|trouser|trousers|bottom|bottoms|jean|jeans|chino|chinos)\b/i.test(String(categoryName || ''));

export const sizeOptionsForProduct = (department, categoryName = '') => {
  const dept = String(department || '').trim().toLowerCase();
  if (dept === 'men') return isPantsCategory(categoryName) ? MENS_PANT_SIZES : MENS_SHIRT_SIZES;
  if (dept === 'kids') return KIDS_SIZES;
  return WOMENS_SIZES;
};

export const generateUniqueProductSlug = name => {
  const base = String(name || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'product';
  let suffix = '';
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    suffix = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  } else {
    suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(-8);
  }
  return `${base.slice(0, 64)}-${suffix}`;
};

export const parseUniqueList = value => {
  const raw = Array.isArray(value) ? value : String(value || '').split(',');
  const seen = new Set();
  const list = [];
  for (const entry of raw) {
    const cleaned = String(entry || '').trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(cleaned);
  }
  return list;
};

export const hasAvailableStock = (product, requestedQty = 1) => {
  if (!product || product.active !== true) return false;
  const stock = Number(product.stock);
  const requested = Number(requestedQty);
  return Number.isInteger(stock) && stock > 0 && Number.isInteger(requested) && requested > 0 && stock >= requested;
};

export const maxPurchasableQty = product => {
  if (!product || product.active !== true) return 0;
  const stock = Number(product?.stock);
  if (!Number.isInteger(stock) || stock <= 0) return 0;
  return Math.min(MAX_QTY_PER_PRODUCT, stock);
};

export const isSizeValidForProduct = (product, selectedSize) => {
  const sizes = Array.isArray(product?.sizes) ? product.sizes.map(s => String(s || '').trim()).filter(Boolean) : [];
  if (!sizes.length) return true;
  const normalized = String(selectedSize || '').trim().toLowerCase();
  if (!normalized) return false;
  return sizes.some(size => size.toLowerCase() === normalized);
};

export const isAgeValidForProduct = (product, selectedAge) => {
  const ages = Array.isArray(product?.age_options) ? product.age_options.map(a => String(a || '').trim()).filter(Boolean) : [];
  if (!ages.length) return true;
  const normalized = String(selectedAge || '').trim().toLowerCase();
  if (!normalized) return false;
  return ages.some(age => age.toLowerCase() === normalized);
};

export const sanitizeWhatsAppParam = (value, maxLen = 900) => {
  const cleaned = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' | ')
    .replace(/ {4,}/g, ' ')
    .trim();
  if (!cleaned) return '-';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
};

export const sanitizeReviewText = value =>
  String(value ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

export const validateReviewInput = ({ rating, review_text } = {}) => {
  const numericRating = Number(rating);
  if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
    return { ok: false, message: 'Select a star rating between 1 and 5.' };
  }
  const cleanText = sanitizeReviewText(review_text);
  if (cleanText.length < 3) {
    return { ok: false, message: 'Please write at least 3 characters for your review.' };
  }
  if (cleanText.length > 2000) {
    return { ok: false, message: 'Review text must be 2000 characters or less.' };
  }
  return {
    ok: true,
    value: {
      rating: numericRating,
      review_text: cleanText
    }
  };
};

export const sortReviewsNewestFirst = reviews =>
  Array.isArray(reviews)
    ? [...reviews].sort((a, b) => new Date(b?.created_at || 0).getTime() - new Date(a?.created_at || 0).getTime())
    : [];

export const computeProductRatingStats = reviews => {
  const breakdown = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  if (!Array.isArray(reviews) || !reviews.length) {
    return { averageRating: 0, reviewCount: 0, breakdown };
  }
  let sum = 0;
  let count = 0;
  for (const r of reviews) {
    if (!r || r.approved === false) continue;
    const score = Number(r.rating);
    if (!Number.isInteger(score) || score < 1 || score > 5) continue;
    sum += score;
    count += 1;
    breakdown[score] += 1;
  }
  if (!count) {
    return { averageRating: 0, reviewCount: 0, breakdown };
  }
  return {
    averageRating: Math.round((sum / count) * 100) / 100,
    reviewCount: count,
    breakdown
  };
};

export const formatWhatsAppPhone = value => {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}`;
  if (digits.length >= 10 && digits.length <= 15) return digits;
  return '';
};

export const accurateOrderPaymentStatus = (paymentMethod, paymentRow = null) => {
  const method = String(paymentMethod || '');
  if (method === 'upi' || method === 'upi_qr') {
    const status = paymentRow?.status;
    if (status === 'verified') return 'Payment Verified (Paid)';
    if (status === 'rejected') return 'Payment Rejected - resubmit valid UTR';
    if (status === 'pending_verification') return 'Pending Payment Verification (UTR submitted)';
    return 'Pending Payment Verification (Awaiting UTR)';
  }
  if (method === 'cash_on_delivery') return 'Cash on Delivery (Unpaid until delivered)';
  if (method === 'pay_at_store') return 'Pay at Store (Unpaid until store confirmation)';
  return 'Pending';
};

export const validateProductInput = (row, { categories = [], isEdit = false } = {}) => {
  const name = String(row?.name || '').trim();
  const department = String(row?.department || '').trim().toLowerCase();
  const price = Number(row?.price);
  const compareRaw = row?.compare_at_price;
  const compareAt = compareRaw === '' || compareRaw === null || compareRaw === undefined ? null : Number(compareRaw);
  const deliveryRaw = row?.delivery_charge;
  const deliveryBlank = deliveryRaw === '' || deliveryRaw === null || deliveryRaw === undefined;
  const deliveryCharge = deliveryBlank ? null : Number(deliveryRaw);
  const stockRawValue = row?.stock;
  const stockBlank = stockRawValue === '' || stockRawValue === null || stockRawValue === undefined;
  const stockValue = stockBlank ? Number.NaN : Number(stockRawValue);

  if (!name) return { ok: false, message: 'Enter a product name' };
  if (!Number.isFinite(price) || price <= 0) return { ok: false, message: 'Enter a valid price greater than 0' };
  if (compareAt !== null && (!Number.isFinite(compareAt) || compareAt < 0)) {
    return { ok: false, message: 'Compare-at price must be a valid non-negative amount' };
  }
  if (!isEdit && deliveryBlank) {
    return { ok: false, message: 'Enter an Admin-configured delivery charge (enter 0 for free delivery)' };
  }
  if (deliveryCharge !== null && (!Number.isFinite(deliveryCharge) || deliveryCharge < 0)) {
    return { ok: false, message: 'Enter a valid non-negative delivery charge (0 or higher)' };
  }
  if (!['women', 'men', 'kids'].includes(department)) {
    return { ok: false, message: 'Select a valid department (Women, Men or Kids)' };
  }
  if (isEdit) {
    if (!Number.isInteger(stockValue) || stockValue < 0 || stockValue > MAX_PRODUCT_STOCK) {
      return { ok: false, message: `Select a stock quantity between 1 and ${MAX_PRODUCT_STOCK}` };
    }
  } else if (!Number.isInteger(stockValue) || stockValue < 1 || stockValue > MAX_PRODUCT_STOCK) {
    return { ok: false, message: `Select a stock quantity between 1 and ${MAX_PRODUCT_STOCK}` };
  }

  const selectedCategory = categories.find(
    c => c && String(c.id) === String(row?.category_id || '') && String(c.department || '').trim().toLowerCase() === department
  );
  if (!selectedCategory || !String(selectedCategory.name || '').trim()) {
    return { ok: false, message: 'Select a category saved under the selected department before saving this product' };
  }

  const sizes = parseUniqueList(row?.sizes);
  const ageOptions = department === 'kids' ? parseUniqueList(row?.age_options) : [];

  return {
    ok: true,
    value: {
      name,
      department,
      selectedCategory,
      price,
      compare_at_price: compareAt && compareAt > 0 ? compareAt : null,
      delivery_charge: deliveryCharge === null ? null : Math.round(deliveryCharge * 100) / 100,
      delivery_charge_configured: deliveryCharge !== null,
      stock: stockValue,
      sizes,
      age_options: ageOptions,
      description: String(row?.description || '').trim(),
      featured: Boolean(row?.featured),
      active: row?.active !== false
    }
  };
};

export const computeDeliveryFee = (items, products = []) => {
  if (!Array.isArray(items) || !items.length) {
    return { totalDeliveryFee: 0, breakdown: [], unconfiguredProducts: [] };
  }
  const productMap = new Map(
    Array.isArray(products) ? products.filter(Boolean).map(p => [String(p.id), p]) : []
  );
  const seenProducts = new Set();
  const breakdown = [];
  const unconfiguredProducts = [];
  let totalDeliveryFee = 0;

  for (const item of items) {
    if (!isUuid(item?.product_id)) continue;
    const pid = String(item.product_id);
    if (seenProducts.has(pid)) continue;
    seenProducts.add(pid);
    const product = productMap.get(pid);
    const target = product || { delivery_charge: item?.delivery_charge, delivery_charge_configured: item?.delivery_charge_configured };
    if (!isDeliveryChargeConfigured(target)) {
      unconfiguredProducts.push(product?.name || item?.name || 'Product');
      continue;
    }
    const charge = Number(target.delivery_charge);
    if (!Number.isFinite(charge) || charge < 0) {
      return { totalDeliveryFee: Number.NaN, breakdown: [], unconfiguredProducts: [product?.name || item?.name || 'Product'] };
    }
    const normalized = Math.round(charge * 100) / 100;
    totalDeliveryFee += normalized;
    breakdown.push({
      product_id: pid,
      name: product?.name || item?.name || 'Product',
      delivery_charge: normalized
    });
  }

  if (unconfiguredProducts.length > 0) {
    return { totalDeliveryFee: Number.NaN, breakdown, unconfiguredProducts };
  }

  return {
    totalDeliveryFee: Math.round(totalDeliveryFee * 100) / 100,
    breakdown,
    unconfiguredProducts: []
  };
};

export const computeOrderTotals = (items, products = []) => {
  if (!Array.isArray(items) || !items.length) {
    return { subtotal: 0, deliveryFee: 0, total: 0, deliveryBreakdown: [], unconfiguredProducts: [] };
  }
  const valid = items.every(
    item =>
      isUuid(item?.product_id) &&
      Number.isInteger(Number(item?.qty)) &&
      Number(item.qty) >= 1 &&
      Number(item.qty) <= MAX_QTY_PER_PRODUCT &&
      Number.isFinite(Number(item?.price)) &&
      Number(item.price) > 0
  );
  if (!valid) {
    return { subtotal: Number.NaN, deliveryFee: Number.NaN, total: Number.NaN, deliveryBreakdown: [], unconfiguredProducts: [] };
  }
  const subtotal = items.reduce((sum, item) => sum + Number(item.price) * Number(item.qty), 0);
  const { totalDeliveryFee, breakdown, unconfiguredProducts } = computeDeliveryFee(items, products);
  if (!Number.isFinite(totalDeliveryFee) || unconfiguredProducts.length > 0) {
    return {
      subtotal: Math.round(subtotal * 100) / 100,
      deliveryFee: Number.NaN,
      total: Number.NaN,
      deliveryBreakdown: breakdown,
      unconfiguredProducts
    };
  }
  return {
    subtotal: Math.round(subtotal * 100) / 100,
    deliveryFee: totalDeliveryFee,
    total: Math.round((subtotal + totalDeliveryFee) * 100) / 100,
    deliveryBreakdown: breakdown,
    unconfiguredProducts: []
  };
};

// Payment options the store can actually accept right now. UPI needs the owner's UPI ID; QR also
// needs an uploaded QR image and the QR switch. Cash on Delivery and Pay at Store need no setup.
export const PAYMENT_METHOD_LABELS = {
  upi: 'UPI Payment',
  upi_qr: 'QR Code Payment',
  cash_on_delivery: 'Cash on Delivery',
  pay_at_store: 'Pay at Store'
};
export const availablePaymentMethods = settings => ALLOWED_PAYMENT_METHODS.filter(method => {
  if (method === 'upi') return !!String(settings?.upi_id || '').trim();
  if (method === 'upi_qr') return !!(settings?.qr_payments_enabled && String(settings?.upi_id || '').trim() && String(settings?.upi_qr_image_url || '').trim());
  return true;
});

export const validateCheckoutInput = ({
  items,
  products,
  checkout,
  settings,
  supabaseConfigured,
  idempotencyKey,
  customerEmail,
  isLoggedIn = true
}) => {
  if (!isLoggedIn) {
    return { ok: false, message: 'Please log in or create an account before placing an order.' };
  }
  if (!Array.isArray(items) || !items.length) {
    return { ok: false, message: 'Your cart is empty' };
  }
  const productTotals = new Map();
  for (const item of items) {
    if (
      !isUuid(item?.product_id) ||
      !Number.isInteger(Number(item?.qty)) ||
      Number(item.qty) < 1 ||
      Number(item.qty) > MAX_QTY_PER_PRODUCT ||
      !Number.isFinite(Number(item?.price)) ||
      Number(item.price) <= 0
    ) {
      return {
        ok: false,
        message: 'Your cart has invalid or outdated item details. Remove the affected item and add it again before placing your order.'
      };
    }
    const product = Array.isArray(products) ? products.find(p => p.id === item.product_id) : null;
    if (supabaseConfigured && !product) {
      return {
        ok: false,
        message: `${item?.name || 'An item in your cart'} is sold out or no longer available. Please remove it from your cart.`
      };
    }
    if (product) {
      if (product.active !== true) {
        return { ok: false, message: `${product.name} is currently unavailable.` };
      }
      if (!isSizeValidForProduct(product, item.size)) {
        return { ok: false, message: `Please select an available size for ${product.name}.` };
      }
      if (!isAgeValidForProduct(product, item.age)) {
        return { ok: false, message: `Please select an available age for ${product.name}.` };
      }
      if (!isDeliveryChargeConfigured(product)) {
        return { ok: false, message: `Delivery charge has not been configured yet for ${product.name}. Please contact the store before ordering.` };
      }
      const nextTotal = (productTotals.get(product.id) || 0) + Number(item.qty);
      if (nextTotal > MAX_QTY_PER_PRODUCT) {
        return { ok: false, message: `You can order up to ${MAX_QTY_PER_PRODUCT} of ${product.name}` };
      }
      if (!hasAvailableStock(product, nextTotal)) {
        const available = maxPurchasableQty(product);
        return {
          ok: false,
          message: available <= 0 ? `${product.name} is out of stock.` : `Only ${available} in stock for ${product.name}.`
        };
      }
      productTotals.set(product.id, nextTotal);
    }
  }
  const name = String(checkout?.name || '').trim();
  if (!name || name.length > 100) {
    return { ok: false, message: 'Please enter a valid customer name (up to 100 characters)' };
  }
  const mobile = normalizeIndianPhone(checkout?.phone);
  if (!/^[6-9]\d{9}$/.test(mobile)) {
    return { ok: false, message: 'Please enter a valid 10-digit Indian mobile number' };
  }
  const address = String(checkout?.address || '').trim();
  const city = String(checkout?.city || '').trim();
  const state = String(checkout?.state || '').trim();
  const pincode = String(checkout?.pincode || '').trim();
  if (!address || !city || !state || !pincode) {
    return { ok: false, message: 'Complete the full address, city, state and PIN code' };
  }
  if (!/^\d{6}$/.test(pincode)) {
    return { ok: false, message: 'Please enter a valid 6-digit PIN code' };
  }
  const paymentMethod = String(checkout?.payment_method || '');
  if (!ALLOWED_PAYMENT_METHODS.includes(paymentMethod)) {
    return { ok: false, message: 'Choose UPI, QR Code, Cash on Delivery or Pay at Store' };
  }
  if (paymentMethod === 'upi_qr' && (!settings?.qr_payments_enabled || !settings?.upi_id || !settings?.upi_qr_image_url)) {
    return { ok: false, message: 'UPI QR payment is not configured' };
  }
  if (paymentMethod === 'upi' && !settings?.upi_id) {
    return { ok: false, message: 'UPI payment is not configured' };
  }
  if (!supabaseConfigured) {
    return {
      ok: false,
      message: 'Supabase is not configured. The order was not created. Configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.'
    };
  }
  return {
    ok: true,
    mobile,
    payload: {
      customer_name: name,
      customer_phone: mobile,
      customer_email: customerEmail ? String(customerEmail).trim() : null,
      delivery_address: address,
      delivery_city: city,
      delivery_state: state,
      delivery_pincode: pincode,
      payment_method: paymentMethod,
      idempotency_key: idempotencyKey,
      items: items.map(x => ({
        product_id: x.product_id,
        quantity: Number(x.qty),
        size: x.size || null,
        age: x.age || null
      }))
    }
  };
};
