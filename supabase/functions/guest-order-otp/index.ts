import { createClient } from "npm:@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (body: unknown, status=200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const hex = (bytes: Uint8Array) => [...bytes].map(b=>b.toString(16).padStart(2,"0")).join("");
async function sha256(value: string) { return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))); }
function normalizePhone(value: string) { const s=value.trim().replace(/[^\d+]/g,""); if(s.startsWith("+"))return s; if(s.length===10)return "+91"+s; throw new Error("Enter phone number with country code, e.g. +91XXXXXXXXXX"); }

Deno.serve(async (req) => {
 if(req.method==="OPTIONS") return new Response("ok",{headers:cors});
 if(req.method!=="POST") return json({ok:false,message:"Method not allowed"},405);
 try {
  const env=(k:string)=>Deno.env.get(k)||"";
  const url=env("SUPABASE_URL"), service=env("SUPABASE_SERVICE_ROLE_KEY");
  const sid=env("TWILIO_VERIFY_SERVICE_SID"), account=env("TWILIO_ACCOUNT_SID"), token=env("TWILIO_AUTH_TOKEN");
  if(!url||!service||!sid||!account||!token) throw new Error("Guest tracking is not configured. The store owner must configure Supabase and Twilio Verify secrets.");
  const db=createClient(url,service,{auth:{persistSession:false}});
  const body=await req.json(); const action=String(body.action||""); const reference=String(body.order_reference||"").trim();
  const phone=normalizePhone(String(body.phone||""));
  const auth="Basic "+btoa(account+":"+token);
  if(action==="send") {
   const {data:order,error}=await db.from("orders").select("id,customer_phone,customer_id").eq("order_reference",reference).maybeSingle();
   if(error||!order||order.customer_id!==null||order.customer_phone!==phone.replace(/\D/g,"")) return json({ok:false,message:"We could not verify those order details"},404);
   const r=await fetch(`https://verify.twilio.com/v2/Services/${sid}/Verifications`,{method:"POST",headers:{Authorization:auth,"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({To:phone,Channel:"sms"})});
   const result=await r.json(); if(!r.ok)throw new Error(result.message||"Could not send verification code");
   return json({ok:true,message:"Verification code sent"});
  }
  if(action==="verify") {
   const code=String(body.code||"").trim(); if(!/^\d{4,8}$/.test(code)) throw new Error("Enter the verification code");
   const r=await fetch(`https://verify.twilio.com/v2/Services/${sid}/VerificationCheck`,{method:"POST",headers:{Authorization:auth,"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({To:phone,Code:code})});
   const result=await r.json(); if(!r.ok||result.status!=="approved") return json({ok:false,message:"Incorrect or expired verification code"},401);
   const raw=hex(crypto.getRandomValues(new Uint8Array(32))); const hash=await sha256(raw);
   const {data:order,error}=await db.rpc("guest_order_after_otp",{p_reference:reference,p_phone:phone,p_session_token_hash:hash});
   if(error)throw error;
   const {data:items}=await db.from("order_items").select("product_name,product_image_url,size,quantity,unit_price,line_total").eq("order_id",order.id);
   const {data:payment}=await db.from("upi_payments").select("*").eq("order_id",order.id).maybeSingle();
   return json({ok:true,session_token:raw,order:{...order,items:items||[],payment:payment||null}});
  }
  if(action==="request") {
   const raw=String(body.session_token||""); if(raw.length<40)throw new Error("Please verify your order again");
   const hash=await sha256(raw);
   const {data,error}=await db.rpc("guest_order_request",{p_token_hash:hash,p_kind:String(body.request_type||""),p_reason:String(body.reason||"")});
   if(error)throw error;
   return json({ok:true,request_id:data});
  }
  if(action==="submit_payment") {
   const raw=String(body.session_token||""); if(raw.length<40)throw new Error("Please verify your order again");
   const hash=await sha256(raw);
   const utr=String(body.utr||"").trim();
   const {data,error}=await db.rpc("submit_guest_upi_payment",{p_token_hash:hash,p_utr:utr});
   if(error)throw error;
   return json({ok:true,payment_id:data,status:"pending_verification"});
  }
  return json({ok:false,message:"Unknown action"},400);
 } catch(e) { return json({ok:false,message:e instanceof Error?e.message:"Request failed"},400); }
});
