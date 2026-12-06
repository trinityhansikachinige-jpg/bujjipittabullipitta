import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
 "Access-Control-Allow-Origin": "*",
 "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
 "Access-Control-Allow-Methods": "POST, OPTIONS"
};

Deno.serve(async (req) => {
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return new Response("Method not allowed",{status:405,headers:cors});
 const url=Deno.env.get("SUPABASE_URL")||"", key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")||"", resend=Deno.env.get("RESEND_API_KEY")||"";
 if(!url||!key||!resend)return Response.json({ok:false,message:"Supabase/Resend secrets are missing"},{status:500,headers:cors});
 const db=createClient(url,key,{auth:{persistSession:false}});
 const auth=req.headers.get("Authorization")||"";
 const cronSecret=Deno.env.get("NOTIFICATION_CRON_SECRET")||"";
 let allowed=Boolean(cronSecret&&auth===`Bearer ${cronSecret}`);
 if(!allowed&&auth.startsWith("Bearer ")){
  const userClient=createClient(url,Deno.env.get("SUPABASE_ANON_KEY")||"",{global:{headers:{Authorization:auth}}});
  const {data:{user}}=await userClient.auth.getUser();
  if(user){const {data:profile}=await db.from("profiles").select("role").eq("id",user.id).maybeSingle();allowed=profile?.role==="admin";}
 }
 if(!allowed)return Response.json({ok:false,message:"Administrator authorization required"},{status:401,headers:cors});
 const {data:settings}=await db.from("store_settings").select("admin_notification_email,store_name").limit(1).maybeSingle();
 if(!settings?.admin_notification_email)return Response.json({ok:false,message:"Set the admin notification email in Store Settings"},{headers:cors});
 const {data:rows,error}=await db.from("admin_notifications").select("*").is("sent_at",null).order("created_at").limit(25);
 if(error)return Response.json({ok:false,message:error.message},{status:500,headers:cors});
 let sent=0, failed=0;
 for(const row of rows||[]){
  let res: Response;
  try { res=await fetch("https://api.resend.com/emails",{method:"POST",headers:{Authorization:`Bearer ${resend}`,"Content-Type":"application/json"},body:JSON.stringify({from:Deno.env.get("NOTIFICATION_FROM")||"Store notifications <onboarding@resend.dev>",to:[settings.admin_notification_email],subject:`${settings.store_name||"Store"}: ${row.title}`,text:row.body})}); } catch { failed++; continue; }
  if(res.ok){
   const {error:markError}=await db.from("admin_notifications").update({sent_at:new Date().toISOString()}).eq("id",row.id).is("sent_at",null);
   if(markError)failed++; else sent++;
  } else failed++;
 }
 return Response.json({ok:failed===0,sent,failed,message:failed?`${failed} notification(s) could not be sent; check RESEND_API_KEY / NOTIFICATION_FROM`:undefined},{headers:cors});
});
