import { createClient } from "npm:@supabase/supabase-js@2";

// Delivers queued rows from public.admin_notifications to the store's admin email via Resend.
// Invoked automatically by the admin_notifications_dispatch trigger (migration 009, pg_net) with
// "Authorization: Bearer <NOTIFICATION_CRON_SECRET>", by an optional pg_cron safety-net job, or by
// an administrator from Admin > Notifications. Rows are claimed atomically, so concurrent
// invocations never email the same notification twice; Resend's Idempotency-Key (= row id) also
// protects against a retry after a crash between "sent" and "marked sent".

const cors = {
 "Access-Control-Allow-Origin": "*",
 "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
 "Access-Control-Allow-Methods": "POST, OPTIONS"
};
const reply = (body: Record<string, unknown>, status = 200) =>
 Response.json(body, { status, headers: cors });

Deno.serve(async (req) => {
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return reply({ok:false,message:"Method not allowed"},405);
 const url=Deno.env.get("SUPABASE_URL")||"", key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")||"", resend=Deno.env.get("RESEND_API_KEY")||"";
 if(!url||!key||!resend)return reply({ok:false,message:"Supabase/Resend secrets are missing"},500);
 const db=createClient(url,key,{auth:{persistSession:false}});

 const auth=req.headers.get("Authorization")||"";
 const cronSecret=Deno.env.get("NOTIFICATION_CRON_SECRET")||"";
 let allowed=Boolean(cronSecret&&auth===`Bearer ${cronSecret}`);
 if(!allowed&&auth.startsWith("Bearer ")){
  const userClient=createClient(url,Deno.env.get("SUPABASE_ANON_KEY")||"",{global:{headers:{Authorization:auth}},auth:{persistSession:false}});
  const {data:{user}}=await userClient.auth.getUser();
  if(user){const {data:profile}=await db.from("profiles").select("role").eq("id",user.id).maybeSingle();allowed=profile?.role==="admin";}
 }
 if(!allowed)return reply({ok:false,message:"Administrator authorization required"},401);

 const {data:settings,error:settingsError}=await db.from("store_settings").select("admin_notification_email,store_name").limit(1).maybeSingle();
 if(settingsError)return reply({ok:false,message:settingsError.message},500);
 const to=String(settings?.admin_notification_email||"").trim();
 if(!to)return reply({ok:false,sent:0,failed:0,message:"Set the admin notification email in Admin > Settings; notifications stay queued until then"},409);

 const {data:rows,error}=await db.rpc("claim_admin_notifications",{p_limit:25});
 if(error)return reply({ok:false,message:`Could not claim notifications (is migration 009 applied?): ${error.message}`},500);

 const from=Deno.env.get("NOTIFICATION_FROM")||"Store notifications <onboarding@resend.dev>";
 const store=settings?.store_name||"Store";
 let sent=0, failed=0; const errors: string[]=[];
 for(const row of (rows||[]) as Array<{id:string,title:string,body:string}>){
  let ok=false, detail="";
  try{
   const res=await fetch("https://api.resend.com/emails",{method:"POST",headers:{Authorization:`Bearer ${resend}`,"Content-Type":"application/json","Idempotency-Key":`admin-notification-${row.id}`},body:JSON.stringify({from,to:[to],subject:`${store}: ${row.title}`,text:row.body})});
   ok=res.ok;
   if(!ok){const t=await res.text().catch(()=>"");detail=`Resend HTTP ${res.status}: ${t.slice(0,300)}`;}
  }catch(e){detail=e instanceof Error?e.message:"network error";}
  const {error:markError}=await db.rpc("complete_admin_notification",{p_id:row.id,p_sent:ok,p_error:ok?null:detail});
  if(ok&&!markError)sent++;
  else{failed++;errors.push(detail||markError?.message||"unknown error");}
 }
 return reply({ok:failed===0,sent,failed,message:failed?`${failed} notification(s) could not be sent: ${errors[0]}`:undefined},failed&&!sent?502:200);
});
