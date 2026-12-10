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
  | "admin_order_cancelled"
  | "customer_order_confirmation"
  | "customer_order_delivered"
  | "customer_order_cancelled";
 recipient_role: "admin" | "customer";
 recipient_phone: string | null;
 order_id: string;
 created_at?: string;
 payload: Record<string, unknown>;
};

const verifyMetaWebhookSignature = async (req: Request, rawBody: string): Promise<{ ok: boolean; error?: string }> => {
 const appSecret = String(Deno.env.get("WHATSAPP_APP_SECRET") || "").trim();
 if (!appSecret) {
  return { ok: false, error: "WHATSAPP_APP_SECRET secret is required for Meta webhook POST verification" };
 }
 const sig = String(req.headers.get("X-Hub-Signature-256") || "");
 if (!/^sha256=[0-9a-f]{64}$/i.test(sig)) {
  return { ok: false, error: "Missing or malformed X-Hub-Signature-256 header" };
 }
 try {
  const key = await crypto.subtle.importKey(
   "raw",
   new TextEncoder().encode(appSecret),
   { name: "HMAC", hash: "SHA-256" },
   false,
   ["sign"]
  );
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const expected = "sha256=" + Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const actualBytes = new TextEncoder().encode(sig.toLowerCase());
  const expectedBytes = new TextEncoder().encode(expected.toLowerCase());
  if (actualBytes.length !== expectedBytes.length) {
   return { ok: false, error: "Invalid webhook signature" };
  }
  let diff = 0;
  for (let i = 0; i < actualBytes.length; i++) {
   diff |= actualBytes[i] ^ expectedBytes[i];
  }
  return diff === 0 ? { ok: true } : { ok: false, error: "Invalid webhook signature" };
 } catch {
  return { ok: false, error: "Webhook signature verification failed" };
 }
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
  adminOrderText: string;
  adminCancelled: string;
  adminItem: string;
  customerConfirm: string;
  customerDelivered: string;
  customerCancelled: string;
  lang: string;
  useAdminImageHeader: boolean;
 },
 headerMedia: { mediaId: string | null; accessibleLink: string | null },
 forceTextOnly = false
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
  const includeHeader = !forceTextOnly && templates.useAdminImageHeader && Boolean(headerMedia.mediaId || headerMedia.accessibleLink);
  templateName = !includeHeader && templates.adminOrderText ? templates.adminOrderText : templates.adminOrder;
  if (includeHeader) {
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
  const primaryImgText = String(headerMedia.accessibleLink || p.primary_image_url || "").trim();
  const itemsWithImageFallback = !includeHeader && primaryImgText
   ? `${itemsSummary} | Img: ${primaryImgText}`
   : itemsSummary;
  params = [
   orderLabel,
   placedAt,
   `${customerName} | ${customerPhone}`,
   fullAddress,
   itemsWithImageFallback,
   `Subtotal Rs.${subtotal} | Delivery Rs.${deliveryFee} (${deliveryBreakdown}) | Total Rs.${total}`,
   paymentMethod,
   paymentStatus
  ];
 } else if (row.event_type === "admin_order_cancelled") {
  templateName = templates.adminCancelled;
  const cancelReason = String(p.cancellation_reason || p.order_status || "cancelled");
  params = [
   orderLabel,
   `${customerName} | ${customerPhone}`,
   itemsSummary,
   `${String(p.order_status || "cancelled").toUpperCase()} (${cancelReason})`,
   `${paymentMethod} | ${paymentStatus} | Total Rs.${total}`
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

 // Meta WhatsApp Webhook verification challenge (GET)
 if (req.method === "GET") {
  const reqUrl = new URL(req.url);
  const mode = reqUrl.searchParams.get("hub.mode");
  const token = reqUrl.searchParams.get("hub.verify_token") || "";
  const challenge = reqUrl.searchParams.get("hub.challenge") || "";
  const expectedToken = String(Deno.env.get("WHATSAPP_WEBHOOK_VERIFY_TOKEN") || "").trim();
  if (mode === "subscribe" && expectedToken && token === expectedToken) {
   return new Response(challenge, { status: 200 });
  }
  return reply({ ok: false, message: "Webhook verification failed" }, 403);
 }

 if (req.method !== "POST") return reply({ ok: false, message: "Method not allowed" }, 405);

 const url = Deno.env.get("SUPABASE_URL") || "";
 const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
 if (!url || !key) return reply({ ok: false, message: "Supabase service credentials are missing" }, 500);

 const db = createClient(url, key, { auth: { persistSession: false } });
 const rawBody = await req.text().catch(() => "");
 let body: Record<string, unknown> = {};
 try {
  body = rawBody ? JSON.parse(rawBody) : {};
 } catch {
  body = {};
 }

 // Meta WhatsApp Cloud API delivery/read status webhook updates
 if (body?.object === "whatsapp_business_account" && Array.isArray(body?.entry)) {
  const sigCheck = await verifyMetaWebhookSignature(req, rawBody);
  if (!sigCheck.ok) return reply({ ok: false, message: sigCheck.error || "Invalid webhook signature" }, 403);
  let updated = 0;
  for (const entry of body.entry as Array<Record<string, unknown>>) {
   const changes = Array.isArray(entry?.changes) ? (entry.changes as Array<Record<string, unknown>>) : [];
   for (const ch of changes) {
    const value = (ch?.value || {}) as Record<string, unknown>;
    const statuses = Array.isArray(value?.statuses) ? (value.statuses as Array<Record<string, unknown>>) : [];
    for (const st of statuses) {
     const wamid = String(st?.id || "").trim();
     const status = String(st?.status || "").trim();
     const errList = Array.isArray(st?.errors) ? (st.errors as Array<Record<string, unknown>>) : [];
     const errText = errList.length ? String(errList[0]?.title || errList[0]?.message || "") : null;
     if (wamid && status) {
      const { data: hit } = await db.rpc("record_whatsapp_webhook_status", {
       p_message_id: wamid,
       p_status: status,
       p_error: errText,
       p_payload: st
      });
      if (hit) updated++;
     }
    }
   }
  }
  return reply({ ok: true, updated });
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
 let adminNumber = normalizePhone(Deno.env.get("ADMIN_WHATSAPP_NUMBER") || "");
 if (!adminNumber) {
  const { data: settingsRow } = await db.from("store_settings").select("whatsapp_number").eq("id", 1).maybeSingle();
  adminNumber = normalizePhone(settingsRow?.whatsapp_number || "");
 }
 const apiVersion = String(Deno.env.get("WHATSAPP_API_VERSION") || "v21.0").trim();
 const fallbackImageUrl = String(Deno.env.get("WHATSAPP_ADMIN_FALLBACK_IMAGE_URL") || "").trim();
 const templates = {
  adminOrder: String(Deno.env.get("WHATSAPP_ADMIN_ORDER_TEMPLATE") || "admin_new_order_alert").trim(),
  adminOrderText: String(Deno.env.get("WHATSAPP_ADMIN_ORDER_TEXT_TEMPLATE") || "").trim(),
  adminCancelled: String(Deno.env.get("WHATSAPP_ADMIN_CANCELLED_TEMPLATE") || "admin_order_cancelled").trim(),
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
  let rawApiResponse: Record<string, unknown> | null = null;

  const recipient = row.recipient_role === "admin"
   ? adminNumber
   : normalizePhone(row.recipient_phone);

  if (!accessToken || !phoneNumberId) {
   detail = "Meta WhatsApp secrets (WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID) are not configured";
  } else if (!recipient) {
   detail = row.recipient_role === "admin"
    ? "ADMIN_WHATSAPP_NUMBER secret (and Store Settings WhatsApp number fallback) is not configured or invalid"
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
    let mediaWarning = "";
    if (row.event_type === "admin_new_order" && templates.useAdminImageHeader && primaryImageUrl) {
     const mediaRes = await resolveAndUploadImageMedia(primaryImageUrl, { apiVersion, phoneNumberId, accessToken });
     headerMedia = { mediaId: mediaRes.mediaId, accessibleLink: mediaRes.accessibleLink };
     if (!headerMedia.mediaId && !headerMedia.accessibleLink && mediaRes.error) {
      mediaWarning = `Item #1 image note: ${mediaRes.error}`;
     }
    }

    const sendTemplate = async (forceTextOnly: boolean) => {
     const metaPayload = buildTemplateRequest(row, recipient, templates, headerMedia, forceTextOnly);
     const res = await fetch(graphUrl, {
      method: "POST",
      headers: {
       Authorization: `Bearer ${accessToken}`,
       "Content-Type": "application/json"
      },
      body: JSON.stringify(metaPayload)
     });
     const parsed = await res.json().catch(() => null);
     return { res, parsed, metaPayload };
    };

    const canSendHeader = row.event_type === "admin_new_order" && templates.useAdminImageHeader && Boolean(headerMedia.mediaId || headerMedia.accessibleLink);
    let attempt = await sendTemplate(!canSendHeader);
    // If Meta rejects due to header mismatch (e.g. template configured without header or missing image), retry cleanly with text-only fallback
    if (
     row.event_type === "admin_new_order" &&
     (!attempt.res.ok || !attempt.parsed?.messages?.[0]?.id) &&
     (canSendHeader || templates.adminOrderText)
    ) {
     const errCode = Number(attempt.parsed?.error?.code || 0);
     const errText = String(attempt.parsed?.error?.message || "").toLowerCase();
     if (errCode === 132000 || errCode === 132012 || errText.includes("header") || errText.includes("parameter") || !canSendHeader) {
      const fallbackAttempt = await sendTemplate(true);
      if (fallbackAttempt.res.ok && fallbackAttempt.parsed?.messages?.[0]?.id) {
       attempt = fallbackAttempt;
      }
     }
    }

    const { res, parsed } = attempt;
    rawApiResponse = parsed && typeof parsed === "object" ? parsed : { status: res.status };
    const metaMsgId = parsed?.messages?.[0]?.id;

    if (res.ok && typeof metaMsgId === "string" && metaMsgId.length > 0) {
     ok = true;
     messageId = metaMsgId;
     if (mediaWarning) detail = mediaWarning;

     // For multi-product orders, deliver each subsequent item's distinct product photo once accepted.
     // Note: never reset ok=false after main summary acceptance, otherwise retries resend the main summary.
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
       detail = `Summary accepted (${metaMsgId}); extra photo warning: ${extraFailures.join(" | ")}`;
      }
     }
    } else {
     const errMsg = parsed?.error?.message || `Meta WhatsApp HTTP ${res.status}`;
     const errCode = parsed?.error?.code ? ` (#${parsed.error.code})` : "";
     detail = [mediaWarning, `${errMsg}${errCode}`].filter(Boolean).join(" | ").slice(0, 450);
    }
   } catch (err) {
    detail = err instanceof Error ? err.message : "Network error calling Meta WhatsApp Cloud API";
   }
  }

  const { error: completeError } = await db.rpc("complete_whatsapp_notification", {
   p_id: row.id,
   p_sent: ok,
   p_message_id: messageId,
   p_error: detail || null,
   p_api_response: rawApiResponse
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
