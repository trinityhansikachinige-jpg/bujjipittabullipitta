export const HOME_DELIVERY_FEE = 50;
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

export const computeOrderTotals = items => {
  if (!Array.isArray(items) || !items.length) {
    return { subtotal: 0, deliveryFee: 0, total: 0 };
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
    return { subtotal: Number.NaN, deliveryFee: HOME_DELIVERY_FEE, total: Number.NaN };
  }
  const subtotal = items.reduce((sum, item) => sum + Number(item.price) * Number(item.qty), 0);
  return {
    subtotal,
    deliveryFee: HOME_DELIVERY_FEE,
    total: subtotal + HOME_DELIVERY_FEE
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
  customerEmail
}) => {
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
        size: x.size || null
      }))
    }
  };
};
