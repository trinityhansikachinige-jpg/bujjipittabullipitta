import { createClient } from "npm:@supabase/supabase-js@2";

// Sends queued WhatsApp notifications from public.whatsapp_notifications via the official Meta
// WhatsApp Business Cloud API using approved message templates and per-product photo media delivery.
//
// Security & Reliability:
// - All Meta credentials (WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, ADMIN_WHATSAPP_NUMBER)
//   live strictly in Supabase Edge Function secrets and are never returned to the browser.
// - Each distinct ordered product photo is verified server-side for HTTPS reachability and uploaded
//   to Meta's /media API (with verified HTTPS link fallback) so every ordered item uses its own photo.
// - Rows are claimed atomically with PostgreSQL FOR UPDATE SKIP LOCKED via
//   claim_whatsapp_notifications(), preventing duplicate sends across concurrent invocations/retries.
// - Failures (including multi-item photo delivery failures) are recorded in last_error with
//   status='failed' and sent_at=NULL; placed orders are never rolled back.

const cors = {
 "Access-Control-Allow-Origin": "*",
 "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
 "Access-Control-Allow-Methods": "POST, OPTIONS"
};

const reply = (body: Record<string, unknown>, status = 200) =>
 Response.json(body, { status, headers: cors });

const isUuid = (value: string) =>
 /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

const normalizePhone = (value: unknown) => {
 const digits = String(value || "").replace(/\D/g, "");
 if (!digits) return "";
 if (digits.length === 10) return `91${digits}`;
 if (digits.length === 11 && digits.startsWith("0")) return `91${digits.slice(1)}`;
 if (digits.length >= 10 && digits.length <= 15) return digits;
 return "";
};

const sanitizeParam = (value: unknown, maxLen = 900) => {
 const cleaned = String(value ?? "")
  .replace(/[\r\n\t]+/g, " | ")
  .replace(/ {4,}/g, " ")
  .trim();
 if (!cleaned) return "-";
 return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
};

type SnapshotItem = {
 product_id?: string | null;
 product_name?: string;
 product_image_url?: string | null;
 size?: string | null;
 age?: string | null;
 quantity?: number;
 unit_price?: number;
 line_total?: number;
 delivery_charge?: number;
};

type QueuedWhatsAppRow = {
 id: string;
 event_type:
  | "admin_new_order"
  | "customer_order_confirmation"
  | "customer_order_delivered"
  | "customer_order_cancelled";
 recipient_role: "admin" | "customer";
 recipient_phone: string | null;
 order_id: string;
 created_at?: string;
 payload: Record<string, unknown>;
};

const ALLOWED_IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_WHATSAPP_IMAGE_BYTES = 5 * 1024 * 1024;

// Verify HTTPS reachability + MIME type and upload bytes to Meta /media endpoint.
const resolveAndUploadImageMedia = async (
 imageUrl: string,
 cfg: { apiVersion: string; phoneNumberId: string; accessToken: string }
): Promise<{ mediaId: string | null; accessibleLink: string | null; error: string | null }> => {
 const rawUrl = String(imageUrl || "").trim();
 if (!rawUrl) return { mediaId: null, accessibleLink: null, error: null };
 let parsedUrl: URL;
 try {
  parsedUrl = new URL(rawUrl);
  if (parsedUrl.protocol !== "https:") {
   return { mediaId: null, accessibleLink: null, error: "Product image URL must use HTTPS" };
  }
 } catch {
  return { mediaId: null, accessibleLink: null, error: "Invalid product image URL" };
 }

 try {
  const imgRes = await fetch(parsedUrl.href);
  if (!imgRes.ok) {
   return { mediaId: null, accessibleLink: null, error: `Product image unreachable (HTTP ${imgRes.status})` };
  }
  const contentTypeRaw = (imgRes.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const extMime = parsedUrl.pathname.toLowerCase().endsWith(".png")
   ? "image/png"
   : parsedUrl.pathname.toLowerCase().endsWith(".webp")
    ? "image/webp"
    : "image/jpeg";
  const mime = ALLOWED_IMAGE_MIME.has(contentTypeRaw) ? contentTypeRaw : extMime;
  const buffer = await imgRes.arrayBuffer();
  if (!buffer.byteLength || buffer.byteLength > MAX_WHATSAPP_IMAGE_BYTES) {
   return { mediaId: null, accessibleLink: parsedUrl.href, error: "Product image empty or exceeds 5 MB limit" };
  }

  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mime);
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  form.append("file", new Blob([buffer], { type: mime }), `product.${ext}`);

  const uploadRes = await fetch(
   `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(cfg.phoneNumberId)}/media`,
   {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.accessToken}` },
    body: form
   }
  );
  const uploadJson = await uploadRes.json().catch(() => null);
  if (uploadRes.ok && typeof uploadJson?.id === "string" && uploadJson.id) {
   return { mediaId: uploadJson.id, accessibleLink: parsedUrl.href, error: null };
  }
  return { mediaId: null, accessibleLink: parsedUrl.href, error: uploadJson?.error?.message || null };
 } catch (err) {
  return {
   mediaId: null,
   accessibleLink: null,
   error: err instanceof Error ? err.message : "Failed to verify product image URL"
  };
 }
};

const formatPlacedAt = (row: QueuedWhatsAppRow) => {
 const explicit = String(row.payload?.placed_at || "").trim();
 if (explicit) return explicit;
 if (row.created_at) {
  try {
   return new Date(row.created_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST";
  } catch {
   return String(row.created_at);
  }
 }
 return new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST";
};

const formatItemLine = (item: SnapshotItem) => {
 const variant = [item.size, item.age].filter(Boolean).join(", ");
 const qty = Number(item.quantity || 1);
 const price = Number(item.unit_price || 0);
 const sub = Number(item.line_total ?? qty * price);
 const del = Number(item.delivery_charge ?? 0);
 return `${item.product_name || "Item"}${variant ? ` [${variant}]` : ""} x ${qty} @ Rs.${price} = Rs.${sub} (Del: Rs.${del})`;
};

const buildTemplateRequest = (
 row: QueuedWhatsAppRow,
 toPhone: string,
 templates: {
  adminOrder: string;
  adminItem: string;
  customerConfirm: string;
  customerDelivered: string;
  customerCancelled: string;
  lang: string;
  useAdminImageHeader: boolean;
 },
 headerMedia: { mediaId: string | null; accessibleLink: string | null }
) => {
 const p = row.payload || {};
 const orderRef = String(p.order_reference || "-");
 const orderId = String(p.order_id || row.order_id || "-");
 const orderLabel = `${orderRef} (ID: ${orderId})`;
 const placedAt = formatPlacedAt(row);
 const subtotal = String(p.subtotal ?? "0");
 const deliveryFee = String(p.delivery_fee ?? "0");
 const total = String(p.total ?? "0");
 const deliveryBreakdown = String(p.delivery_breakdown || "-");
 const items = Array.isArray(p.items) ? (p.items as SnapshotItem[]) : [];
 const itemsSummary = items.length ? items.map(formatItemLine).join("; ") : String(p.items_summary || "-");
 const paymentMethod = String(p.payment_method_label || p.payment_method || "-");
 const paymentStatus = String(p.payment_status || "Pending");
 const customerName = String(p.customer_name || "Customer");
 const customerPhone = String(p.customer_phone || "-");
 const fullAddress = [
  p.address_line || p.delivery_address,
  p.delivery_city,
  p.delivery_state,
  p.delivery_pincode
 ].filter((v) => String(v || "").trim() && String(v).trim() !== "-").join(", ") || String(p.delivery_address || "-");

 let templateName = templates.adminOrder;
 let params: string[] = [];
 const components: Array<Record<string, unknown>> = [];

 if (row.event_type === "admin_new_order") {
  templateName = templates.adminOrder;
  if (templates.useAdminImageHeader && (headerMedia.mediaId || headerMedia.accessibleLink)) {
   components.push({
    type: "header",
    parameters: [
     {
      type: "image",
      image: headerMedia.mediaId ? { id: headerMedia.mediaId } : { link: headerMedia.accessibleLink }
     }
    ]
   });
  }
  params = [
   orderLabel,
   placedAt,
   `${customerName} | ${customerPhone}`,
   fullAddress,
   itemsSummary,
   `Subtotal Rs.${subtotal} | Delivery Rs.${deliveryFee} (${deliveryBreakdown}) | Total Rs.${total}`,
   paymentMethod,
   paymentStatus
  ];
 } else if (row.event_type === "customer_order_confirmation") {
  templateName = templates.customerConfirm;
  params = [
   orderLabel,
   itemsSummary,
   `Rs.${total} (Subtotal Rs.${subtotal} + Delivery Rs.${deliveryFee})`,
   paymentMethod,
   paymentStatus
  ];
 } else if (row.event_type === "customer_order_cancelled") {
  templateName = templates.customerCancelled;
  params = [
   customerName,
   orderLabel,
   `Rs.${total}`,
   paymentStatus
  ];
 } else {
  templateName = templates.customerDelivered;
  params = [
   customerName,
   orderLabel,
   `Rs.${total}`,
   paymentStatus
  ];
 }

 components.push({
  type: "body",
  parameters: params.map((text) => ({ type: "text", text: sanitizeParam(text) }))
 });

 return {
  messaging_product: "whatsapp",
  recipient_type: "individual",
  to: toPhone,
  type: "template",
  template: {
   name: templateName,
   language: { code: templates.lang },
   components
  }
 };
};

Deno.serve(async (req) => {
 if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
 if (req.method !== "POST") return reply({ ok: false, message: "Method not allowed" }, 405);

 const url = Deno.env.get("SUPABASE_URL") || "";
 const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
 if (!url || !key) return reply({ ok: false, message: "Supabase service credentials are missing" }, 500);

 const db = createClient(url, key, { auth: { persistSession: false } });
 let body: Record<string, unknown> = {};
 try {
  body = await req.json();
 } catch {
  body = {};
 }

 const auth = req.headers.get("Authorization") || "";
 const cronSecret = Deno.env.get("WHATSAPP_CRON_SECRET") || Deno.env.get("NOTIFICATION_CRON_SECRET") || "";
 let allowed = Boolean(cronSecret && auth === `Bearer ${cronSecret}`);
 let scopedOrderId: string | null = null;

 if (!allowed && auth.startsWith("Bearer ")) {
  const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY") || "", {
   global: { headers: { Authorization: auth } },
   auth: { persistSession: false }
  });
  const { data: { user } } = await userClient.auth.getUser();
  if (user) {
   const { data: profile } = await db.from("profiles").select("role").eq("id", user.id).maybeSingle();
   allowed = profile?.role === "admin";
  }
 }

 if (!allowed) {
  const reqOrderId = String(body.order_id || "").trim();
  const reqIdemKey = String(body.idempotency_key || "").trim();
  if (isUuid(reqOrderId) && reqIdemKey.length >= 6 && reqIdemKey.length <= 100) {
   const { data: orderRow } = await db
    .from("orders")
    .select("id")
    .eq("id", reqOrderId)
    .eq("idempotency_key", reqIdemKey)
    .maybeSingle();
   if (orderRow?.id) {
    allowed = true;
    scopedOrderId = orderRow.id;
   }
  }
 }

 if (!allowed) {
  return reply({ ok: false, message: "Authorization required to dispatch WhatsApp notifications" }, 401);
 }

 if (!scopedOrderId && body.order_id && isUuid(String(body.order_id))) {
  scopedOrderId = String(body.order_id);
 }

 const { data: rows, error: claimError } = await db.rpc("claim_whatsapp_notifications", {
  p_limit: 25,
  p_order_id: scopedOrderId
 });
 if (claimError) {
  return reply(
   { ok: false, message: `Could not claim WhatsApp notifications (is migration 011/013 applied?): ${claimError.message}` },
   500
  );
 }

 const accessToken = String(Deno.env.get("WHATSAPP_ACCESS_TOKEN") || "").trim();
 const phoneNumberId = String(Deno.env.get("WHATSAPP_PHONE_NUMBER_ID") || "").trim();
 const adminNumber = normalizePhone(Deno.env.get("ADMIN_WHATSAPP_NUMBER") || "");
 const apiVersion = String(Deno.env.get("WHATSAPP_API_VERSION") || "v21.0").trim();
 const fallbackImageUrl = String(Deno.env.get("WHATSAPP_ADMIN_FALLBACK_IMAGE_URL") || "").trim();
 const templates = {
  adminOrder: String(Deno.env.get("WHATSAPP_ADMIN_ORDER_TEMPLATE") || "admin_new_order_alert").trim(),
  adminItem: String(Deno.env.get("WHATSAPP_ADMIN_ITEM_TEMPLATE") || "").trim(),
  customerConfirm: String(Deno.env.get("WHATSAPP_CUSTOMER_CONFIRM_TEMPLATE") || "customer_order_confirmation").trim(),
  customerDelivered: String(Deno.env.get("WHATSAPP_CUSTOMER_DELIVERED_TEMPLATE") || "customer_order_delivered").trim(),
  customerCancelled: String(Deno.env.get("WHATSAPP_CUSTOMER_CANCELLED_TEMPLATE") || "customer_order_cancelled").trim(),
  lang: String(Deno.env.get("WHATSAPP_TEMPLATE_LANG") || "en").trim(),
  useAdminImageHeader: String(Deno.env.get("WHATSAPP_ADMIN_ORDER_HAS_IMAGE_HEADER") || "true").toLowerCase() !== "false"
 };

 let sent = 0;
 let failed = 0;
 const errors: string[] = [];

 for (const row of (rows || []) as QueuedWhatsAppRow[]) {
  let ok = false;
  let messageId: string | null = null;
  let detail = "";

  const recipient = row.recipient_role === "admin"
   ? adminNumber
   : normalizePhone(row.recipient_phone);

  if (!accessToken || !phoneNumberId) {
   detail = "Meta WhatsApp secrets (WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID) are not configured";
  } else if (!recipient) {
   detail = row.recipient_role === "admin"
    ? "ADMIN_WHATSAPP_NUMBER secret is not configured or invalid"
    : "Customer phone number is invalid for WhatsApp delivery";
  } else {
   try {
    const graphUrl = `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(phoneNumberId)}/messages`;
    const items = Array.isArray(row.payload?.items) ? (row.payload.items as SnapshotItem[]) : [];
    const primaryImageUrl = String(
     items[0]?.product_image_url ||
     row.payload?.primary_image_url ||
     fallbackImageUrl ||
     ""
    ).trim();

    let headerMedia: { mediaId: string | null; accessibleLink: string | null } = { mediaId: null, accessibleLink: null };
    if (row.event_type === "admin_new_order" && templates.useAdminImageHeader && primaryImageUrl) {
     const mediaRes = await resolveAndUploadImageMedia(primaryImageUrl, { apiVersion, phoneNumberId, accessToken });
     headerMedia = { mediaId: mediaRes.mediaId, accessibleLink: mediaRes.accessibleLink };
     if (!headerMedia.mediaId && !headerMedia.accessibleLink && mediaRes.error) {
      detail = `Item #1 image failed: ${mediaRes.error}`;
     }
    }

    if (!detail) {
     const metaPayload = buildTemplateRequest(row, recipient, templates, headerMedia);
     const res = await fetch(graphUrl, {
      method: "POST",
      headers: {
       Authorization: `Bearer ${accessToken}`,
       "Content-Type": "application/json"
      },
      body: JSON.stringify(metaPayload)
     });
     const parsed = await res.json().catch(() => null);
     const metaMsgId = parsed?.messages?.[0]?.id;

     if (res.ok && typeof metaMsgId === "string" && metaMsgId.length > 0) {
      ok = true;
      messageId = metaMsgId;

      // For multi-product orders, deliver every subsequent product's own actual image paired
      // with its name, size, age, quantity, price, and subtotal. Never reuse another item's image.
      if (row.event_type === "admin_new_order" && items.length > 1) {
       const extraFailures: string[] = [];
       for (let i = 1; i < items.length; i++) {
        const item = items[i];
        const itemImageUrl = String(item?.product_image_url || "").trim();
        if (!itemImageUrl) {
         extraFailures.push(`${item?.product_name || `Item ${i + 1}`}: no product image URL saved`);
         continue;
        }
        const itemMedia = await resolveAndUploadImageMedia(itemImageUrl, { apiVersion, phoneNumberId, accessToken });
        if (!itemMedia.mediaId && !itemMedia.accessibleLink) {
         extraFailures.push(`${item?.product_name || `Item ${i + 1}`}: ${itemMedia.error || "image inaccessible"}`);
         continue;
        }
        const imageObj = itemMedia.mediaId ? { id: itemMedia.mediaId } : { link: itemMedia.accessibleLink };
        const qty = Number(item.quantity || 1);
        const unitPrice = Number(item.unit_price || 0);
        const itemSubtotal = Number(item.line_total ?? qty * unitPrice);
        const itemPayload = templates.adminItem
         ? {
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: recipient,
            type: "template",
            template: {
             name: templates.adminItem,
             language: { code: templates.lang },
             components: [
              { type: "header", parameters: [{ type: "image", image: imageObj }] },
              {
               type: "body",
               parameters: [
                String(row.payload?.order_reference || row.order_id),
                item.product_name || "Item",
                item.size || "-",
                item.age || "-",
                String(qty),
                `Rs.${unitPrice}`,
                `Rs.${itemSubtotal}`
               ].map((t) => ({ type: "text", text: sanitizeParam(t) }))
              }
             ]
            }
           }
         : {
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: recipient,
            type: "image",
            image: {
             ...imageObj,
             caption: sanitizeParam(
              `Order ${row.payload?.order_reference || row.order_id} | ${formatItemLine(item)}`,
              300
             )
            }
           };

        const itemRes = await fetch(graphUrl, {
         method: "POST",
         headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
         body: JSON.stringify(itemPayload)
        });
        const itemParsed = await itemRes.json().catch(() => null);
        if (!itemRes.ok || !itemParsed?.messages?.[0]?.id) {
         const errMsg = itemParsed?.error?.message || `HTTP ${itemRes.status}`;
         extraFailures.push(`${item.product_name || `Item ${i + 1}`}: ${errMsg}`);
        }
       }

       if (extraFailures.length) {
        ok = false;
        detail = `Order summary sent (${metaMsgId}), but additional product photo(s) failed: ${extraFailures.join(" | ")}`;
       }
      }
     } else {
      const errMsg = parsed?.error?.message || `Meta WhatsApp HTTP ${res.status}`;
      const errCode = parsed?.error?.code ? ` (#${parsed.error.code})` : "";
      detail = `${errMsg}${errCode}`.slice(0, 450);
     }
    }
   } catch (err) {
    detail = err instanceof Error ? err.message : "Network error calling Meta WhatsApp Cloud API";
   }
  }

  const { error: completeError } = await db.rpc("complete_whatsapp_notification", {
   p_id: row.id,
   p_sent: ok,
   p_message_id: messageId,
   p_error: ok ? null : detail
  });

  if (ok && !completeError) {
   sent++;
  } else {
   failed++;
   errors.push(detail || completeError?.message || "Unknown WhatsApp dispatch error");
   console.error("whatsapp_notification_failed", {
    id: row.id,
    event_type: row.event_type,
    recipient_role: row.recipient_role,
    order_id: row.order_id,
    error: detail || completeError?.message || "unknown"
   });
  }
 }

 return reply(
  {
   ok: failed === 0,
   sent,
   failed,
   message: failed ? `${failed} WhatsApp notification(s) failed: ${errors[0]}` : undefined
  },
  failed && !sent ? 502 : 200
 );
});
