-- Migration 011: Product-wise Delivery Charges & Automatic WhatsApp Notifications (apply after 010)
-- Additive and idempotent:
--   1. Adds products.delivery_charge (numeric(12,2) not null default 0 check (delivery_charge >= 0))
--   2. Adds order_items.delivery_charge snapshot (numeric(12,2) not null default 0 check (delivery_charge >= 0))
--   3. Replaces fixed ₹50 delivery fee in place_order(jsonb) with server-calculated sum of
--      distinct products' delivery_charge (quantity does NOT multiply delivery charge)
--   4. Preserves stock locking, stock decrement, age/size checks, idempotency, payment checks, and existing order totals
--   5. Adds public.whatsapp_notifications queue, deduplication keys, delivered-status trigger,
--      service_role atomic claim/complete helpers, admin-only SELECT RLS, and non-blocking pg_net dispatch
--   6. Updates admin_notification_order_details(uuid) to include product-wise delivery charges

begin;

do $$
begin
 if to_regclass('public.products') is null
    or to_regclass('public.orders') is null
    or to_regclass('public.order_items') is null
    or to_regclass('public.categories') is null
    or to_regclass('public.store_settings') is null
    or to_regclass('public.upi_payments') is null
    or to_regclass('public.order_events') is null
    or to_regclass('public.admin_notifications') is null then
  raise exception 'Required store tables are missing; migration stopped without changes';
 end if;
 if not exists(
  select 1 from information_schema.columns
  where table_schema='public' and table_name='products' and column_name='stock'
 ) or not exists(
  select 1 from information_schema.columns
  where table_schema='public' and table_name='products' and column_name='age_options'
 ) or not exists(
  select 1 from information_schema.columns
  where table_schema='public' and table_name='orders' and column_name='idempotency_key'
 ) or not exists(
  select 1 from information_schema.columns
  where table_schema='public' and table_name='order_items' and column_name='age'
 ) then
  raise exception 'Apply migrations 008 and 010 before 011';
 end if;
end;
$$;

alter table public.products
 add column if not exists delivery_charge numeric(12,2) not null default 0 check (delivery_charge >= 0);

alter table public.order_items
 add column if not exists delivery_charge numeric(12,2) not null default 0 check (delivery_charge >= 0);

create table if not exists public.whatsapp_notifications (
 id uuid primary key default gen_random_uuid(),
 event_type text not null check (event_type in ('admin_new_order','customer_order_confirmation','customer_order_delivered')),
 recipient_role text not null check (recipient_role in ('admin','customer')),
 recipient_phone text,
 order_id uuid not null references public.orders(id) on delete cascade,
 payload jsonb not null default '{}'::jsonb,
 dedupe_key text not null unique,
 status text not null default 'queued' check (status in ('queued','processing','sent','failed')),
 attempts integer not null default 0,
 provider_message_id text,
 last_error text,
 claimed_at timestamptz,
 sent_at timestamptz,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);

create index if not exists whatsapp_notifications_unsent_idx
 on public.whatsapp_notifications(created_at) where sent_at is null;
create index if not exists whatsapp_notifications_order_idx
 on public.whatsapp_notifications(order_id);

alter table public.whatsapp_notifications enable row level security;
revoke all on table public.whatsapp_notifications from public, anon, authenticated;
grant select on table public.whatsapp_notifications to authenticated;
drop policy if exists "Admins view whatsapp notifications" on public.whatsapp_notifications;
create policy "Admins view whatsapp notifications"
 on public.whatsapp_notifications for select to authenticated
 using (public.is_admin());

create or replace function public.whatsapp_order_snapshot(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path=public,pg_temp
as $$
declare
 v_order public.orders%rowtype;
 v_payment public.upi_payments%rowtype;
 v_payment_method_label text;
 v_payment_status text;
 v_items_summary text;
 v_delivery_breakdown text;
 v_address_text text;
begin
 select * into v_order from public.orders where id=p_order_id;
 if not found then
  return '{}'::jsonb;
 end if;

 select * into v_payment from public.upi_payments where order_id=p_order_id limit 1;

 v_payment_method_label:=case v_order.payment_method
  when 'upi' then 'UPI Payment'
  when 'upi_qr' then 'QR Code Payment'
  when 'cash_on_delivery' then 'Cash on Delivery'
  when 'pay_at_store' then 'Pay at Store'
  else coalesce(v_order.payment_method,'Unknown')
 end;

 v_payment_status:=case
  when v_order.payment_method in ('upi','upi_qr') then
   case v_payment.status::text
    when 'verified' then 'Payment Verified (Paid)'
    when 'rejected' then 'Payment Rejected - resubmit valid UTR'
    when 'pending_verification' then 'Pending Payment Verification (UTR: '||coalesce(v_payment.utr,'submitted')||')'
    else 'Pending Payment Verification (Awaiting UTR)'
   end
  when v_order.payment_method='cash_on_delivery' then 'Cash on Delivery (Unpaid until delivered)'
  when v_order.payment_method='pay_at_store' then 'Pay at Store (Unpaid until store confirmation)'
  else 'Pending'
 end;

 select coalesce(string_agg(
  i.product_name
  ||coalesce(' ['||nullif(concat_ws(', ',nullif(i.size,''),nullif(i.age,'')),'')||']','')
  ||' x '||i.quantity
  ||' @ Rs.'||i.unit_price
  ||' (Del: Rs.'||coalesce(i.delivery_charge,0)||')',
  '; ' order by i.product_name, i.id
 ), '-')
 into v_items_summary
 from public.order_items i
 where i.order_id=v_order.id;

 select coalesce(string_agg(
  d.product_name||': Rs.'||d.delivery_charge,
  '; ' order by d.product_name
 ), '-')
 into v_delivery_breakdown
 from (
  select coalesce(i.product_id::text, i.product_name) as product_key,
         min(i.product_name) as product_name,
         max(coalesce(i.delivery_charge,0)) as delivery_charge
  from public.order_items i
  where i.order_id=v_order.id
  group by coalesce(i.product_id::text, i.product_name)
 ) d;

 v_address_text:=coalesce(nullif(concat_ws(', ',v_order.delivery_address,v_order.delivery_city,v_order.delivery_state,v_order.delivery_pincode),''),'-');

 return jsonb_build_object(
  'order_id',v_order.id,
  'order_reference',v_order.order_reference,
  'order_status',v_order.status::text,
  'customer_name',v_order.customer_name,
  'customer_phone',v_order.customer_phone,
  'delivery_address',v_address_text,
  'subtotal',v_order.subtotal,
  'delivery_fee',v_order.delivery_fee,
  'delivery_breakdown',v_delivery_breakdown,
  'total',v_order.total,
  'payment_method',v_order.payment_method,
  'payment_method_label',v_payment_method_label,
  'payment_status',v_payment_status,
  'items_summary',v_items_summary
 );
end;
$$;
revoke all on function public.whatsapp_order_snapshot(uuid) from public, anon, authenticated;

create or replace function public.enqueue_order_whatsapp_notifications(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_snap jsonb;
 v_phone text;
begin
 v_snap:=public.whatsapp_order_snapshot(p_order_id);
 if v_snap is null or v_snap='{}'::jsonb then
  return;
 end if;
 v_phone:=regexp_replace(coalesce(v_snap->>'customer_phone',''),'\D','','g');
 if length(v_phone)=11 and v_phone like '0%' then
  v_phone:=substr(v_phone,2);
 end if;
 if length(v_phone)=10 then
  v_phone:='91'||v_phone;
 end if;

 insert into public.whatsapp_notifications(
  event_type,recipient_role,recipient_phone,order_id,payload,dedupe_key
 )
 values(
  'admin_new_order',
  'admin',
  null,
  p_order_id,
  v_snap,
  'wa:admin_new_order:'||p_order_id::text
 )
 on conflict (dedupe_key) do nothing;

 if length(v_phone)>=10 and length(v_phone)<=15 then
  insert into public.whatsapp_notifications(
   event_type,recipient_role,recipient_phone,order_id,payload,dedupe_key
  )
  values(
   'customer_order_confirmation',
   'customer',
   v_phone,
   p_order_id,
   v_snap,
   'wa:customer_order_confirmation:'||p_order_id::text
  )
  on conflict (dedupe_key) do nothing;
 end if;
exception when others then
 raise warning 'whatsapp order enqueue skipped for %: %', p_order_id, sqlerrm;
end;
$$;
revoke all on function public.enqueue_order_whatsapp_notifications(uuid) from public, anon, authenticated;

create or replace function public.notify_whatsapp_order_delivered()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_snap jsonb;
 v_phone text;
begin
 if new.status::text='delivered' and old.status::text is distinct from 'delivered' then
  v_snap:=public.whatsapp_order_snapshot(new.id);
  v_phone:=regexp_replace(coalesce(new.customer_phone,''),'\D','','g');
  if length(v_phone)=11 and v_phone like '0%' then
   v_phone:=substr(v_phone,2);
  end if;
  if length(v_phone)=10 then
   v_phone:='91'||v_phone;
  end if;
  if length(v_phone)>=10 and length(v_phone)<=15 then
   insert into public.whatsapp_notifications(
    event_type,recipient_role,recipient_phone,order_id,payload,dedupe_key
   )
   values(
    'customer_order_delivered',
    'customer',
    v_phone,
    new.id,
    v_snap,
    'wa:customer_order_delivered:'||new.id::text
   )
   on conflict (dedupe_key) do nothing;
  end if;
 end if;
 return null;
exception when others then
 raise warning 'whatsapp delivered notification enqueue skipped for %: %', new.id, sqlerrm;
 return null;
end;
$$;
revoke all on function public.notify_whatsapp_order_delivered() from public, anon, authenticated;

drop trigger if exists orders_notify_whatsapp_delivered on public.orders;
create trigger orders_notify_whatsapp_delivered
 after update of status on public.orders
 for each row execute function public.notify_whatsapp_order_delivered();

create or replace function public.claim_whatsapp_notifications(p_limit integer default 25, p_order_id uuid default null)
returns setof public.whatsapp_notifications
language sql
security definer
set search_path=public,pg_temp
as $$
 update public.whatsapp_notifications w
 set claimed_at=now(),
     attempts=w.attempts+1,
     status='processing',
     updated_at=now()
 where w.id in (
  select c.id from public.whatsapp_notifications c
  where c.sent_at is null
    and c.attempts<8
    and (p_order_id is null or c.order_id=p_order_id)
    and (c.claimed_at is null or c.claimed_at<now()-interval '5 minutes')
  order by c.created_at
  limit greatest(1,least(coalesce(p_limit,25),100))
  for update skip locked
 )
 returning w.*;
$$;
revoke all on function public.claim_whatsapp_notifications(integer,uuid) from public;
revoke execute on function public.claim_whatsapp_notifications(integer,uuid) from anon, authenticated;
grant execute on function public.claim_whatsapp_notifications(integer,uuid) to service_role;

create or replace function public.complete_whatsapp_notification(
 p_id uuid,
 p_sent boolean,
 p_message_id text default null,
 p_error text default null
)
returns void
language sql
security definer
set search_path=public,pg_temp
as $$
 update public.whatsapp_notifications
 set status=case when p_sent then 'sent' else 'failed' end,
     sent_at=case when p_sent then now() else null end,
     claimed_at=null,
     provider_message_id=case when p_sent then nullif(trim(coalesce(p_message_id,'')),'') else provider_message_id end,
     last_error=case when p_sent then null else left(coalesce(nullif(trim(p_error),''),'Meta WhatsApp delivery failed'),500) end,
     updated_at=now()
 where id=p_id and sent_at is null;
$$;
revoke all on function public.complete_whatsapp_notification(uuid,boolean,text,text) from public;
revoke execute on function public.complete_whatsapp_notification(uuid,boolean,text,text) from anon, authenticated;
grant execute on function public.complete_whatsapp_notification(uuid,boolean,text,text) to service_role;

create or replace function public.dispatch_whatsapp_notifications()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_url text;
 v_secret text;
begin
 if to_regclass('vault.decrypted_secrets') is null or to_regnamespace('net') is null then
  return null;
 end if;
 execute 'select decrypted_secret from vault.decrypted_secrets where name=$1 limit 1'
  into v_url using 'whatsapp_notifications_function_url';
 execute 'select decrypted_secret from vault.decrypted_secrets where name=$1 limit 1'
  into v_secret using 'whatsapp_notifications_cron_secret';
 if nullif(v_secret,'') is null then
  execute 'select decrypted_secret from vault.decrypted_secrets where name=$1 limit 1'
   into v_secret using 'admin_notifications_cron_secret';
 end if;
 if nullif(v_url,'') is null or nullif(v_secret,'') is null then
  return null;
 end if;
 execute 'select net.http_post(url:=$1, body:=$2, headers:=$3)'
  using v_url, '{}'::jsonb,
        jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||v_secret);
 return null;
exception when others then
 raise warning 'whatsapp notification dispatch skipped: %', sqlerrm;
 return null;
end;
$$;
revoke all on function public.dispatch_whatsapp_notifications() from public, anon, authenticated;

drop trigger if exists whatsapp_notifications_dispatch on public.whatsapp_notifications;
create trigger whatsapp_notifications_dispatch
 after insert on public.whatsapp_notifications
 for each statement execute function public.dispatch_whatsapp_notifications();

-- Updated place_order(p_customer jsonb):
-- Calculates delivery_fee server-side as the sum of products.delivery_charge once per distinct product
-- (quantity does NOT multiply delivery_charge), saves item delivery_charge snapshots, and queues WhatsApp notifications.
create or replace function public.place_order(p_customer jsonb)
returns jsonb
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_order public.orders%rowtype;
 v_item jsonb;
 v_product public.products%rowtype;
 v_size text;
 v_age text;
 v_subtotal numeric(12,2):=0;
 v_fee numeric(12,2):=0;
 v_max_qty constant integer:=20;
 v_qty integer;
 v_seen_products integer:=0;
 v_expected_products integer;
 v_customer_id uuid:=auth.uid();
 v_name text;
 v_phone text;
 v_items jsonb;
 v_payment_method text;
 v_idempotency_key text;
 v_settings public.store_settings%rowtype;
begin
 if p_customer is null or jsonb_typeof(p_customer) is distinct from 'object' then
  raise exception 'Invalid order request';
 end if;

 v_name:=nullif(trim(p_customer->>'customer_name'),'');
 v_phone:=nullif(regexp_replace(coalesce(p_customer->>'customer_phone',''),'\D','','g'),'');
 if length(v_phone)=11 and v_phone like '0%' then
  v_phone:=substr(v_phone,2);
 end if;
 if v_name is null or length(v_name)>100 or v_phone is null
    or length(v_phone)<10 or length(v_phone)>15 then
  raise exception 'Valid customer name and phone are required';
 end if;
 if length(v_phone)=10 then
  v_phone:='91'||v_phone;
 end if;
 v_items:=p_customer->'items';
 v_payment_method:=coalesce(p_customer->>'payment_method','cash_on_delivery');
 v_idempotency_key:=nullif(trim(p_customer->>'idempotency_key'),'');

 if v_idempotency_key is null or length(v_idempotency_key)>100 then
  raise exception 'Invalid order request; refresh checkout and try again';
 end if;

 perform pg_advisory_xact_lock(hashtextextended('place_order:'||v_idempotency_key,0));
 select * into v_order
 from public.orders
 where idempotency_key=v_idempotency_key;
 if found then
  if v_order.customer_phone is distinct from v_phone
     or v_order.customer_id is distinct from v_customer_id then
   raise exception 'Unable to validate the previous checkout attempt';
  end if;
  return jsonb_build_object(
   'id',v_order.id,
   'order_reference',v_order.order_reference,
   'status',v_order.status,
   'subtotal',v_order.subtotal,
   'delivery_fee',v_order.delivery_fee,
   'total',v_order.total,
   'payment_method',v_order.payment_method,
   'duplicate',true
  );
 end if;

 if v_payment_method not in ('cash_on_delivery','pay_at_store','upi','upi_qr') then
  raise exception 'Invalid payment method';
 end if;
 if v_payment_method in ('upi','upi_qr') then
  select * into v_settings
  from public.store_settings
  where id=1;
  if not found or nullif(trim(v_settings.upi_id),'') is null then
   raise exception 'UPI payment is not configured';
  end if;
  if v_payment_method='upi_qr'
     and (not v_settings.qr_payments_enabled
          or nullif(trim(v_settings.upi_qr_image_url),'') is null) then
   raise exception 'UPI QR payment is not configured';
  end if;
 end if;

 if v_items is null or jsonb_typeof(v_items) is distinct from 'array'
    or jsonb_array_length(v_items)=0 or jsonb_array_length(v_items)>50 then
  raise exception 'Cart is empty or invalid';
 end if;
 if coalesce(trim(p_customer->>'delivery_address'),'')=''
    or coalesce(trim(p_customer->>'delivery_city'),'')=''
    or coalesce(trim(p_customer->>'delivery_state'),'')=''
    or coalesce(trim(p_customer->>'delivery_pincode'),'')='' then
  raise exception 'Complete delivery address is required';
 end if;
 if trim(p_customer->>'delivery_pincode') !~ '^[0-9]{6}$' then
  raise exception 'Enter a valid 6-digit PIN code';
 end if;

 for v_item in select * from jsonb_array_elements(v_items)
 loop
  if jsonb_typeof(v_item) is distinct from 'object'
     or coalesce(v_item->>'product_id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or coalesce(v_item->>'quantity','') !~ '^[0-9]{1,2}$' then
   raise exception 'Cart is empty or invalid';
  end if;
  v_qty:=(v_item->>'quantity')::integer;
  if v_qty<1 or v_qty>v_max_qty then
   raise exception 'You can order at most % of any one product',v_max_qty;
  end if;
  if length(coalesce(v_item->>'size',''))>30 then
   raise exception 'Invalid product size';
  end if;
  if length(coalesce(v_item->>'age',''))>30 then
   raise exception 'Invalid product age';
  end if;
 end loop;

 select count(distinct (item->>'product_id')::uuid)::integer
 into v_expected_products
 from jsonb_array_elements(v_items) as items(item);

 -- Lock distinct products in deterministic UUID order, verify active/price/stock/delivery,
 -- add delivery_charge ONCE per distinct product, and decrement stock once.
 for v_product in
  select p.*
  from public.products p
  where p.id in (
   select distinct (item->>'product_id')::uuid
   from jsonb_array_elements(v_items) as items(item)
  )
  order by p.id
  for update
 loop
  if not v_product.active then
   raise exception 'A selected product is unavailable';
  end if;
  v_qty:=(
   select sum((item->>'quantity')::integer)::integer
   from jsonb_array_elements(v_items) as items(item)
   where (item->>'product_id')::uuid=v_product.id
  );
  if v_qty>v_max_qty then
   raise exception 'You can order at most % of any one product',v_max_qty;
  end if;
  if v_product.price<=0 then
   raise exception 'Product price is not configured for %',v_product.name;
  end if;
  if v_product.stock<=0 then
   raise exception '% is currently out of stock',v_product.name;
  end if;
  if v_qty>v_product.stock then
   raise exception 'Only % left in stock for %',v_product.stock,v_product.name;
  end if;
  v_subtotal:=v_subtotal+(v_product.price*v_qty);
  v_fee:=v_fee+greatest(coalesce(v_product.delivery_charge,0),0);
  update public.products
  set stock=stock-v_qty,updated_at=now()
  where id=v_product.id;
  v_seen_products:=v_seen_products+1;
 end loop;
 if v_seen_products<>v_expected_products then
  raise exception 'A selected product is unavailable';
 end if;

 for v_item in select * from jsonb_array_elements(v_items)
 loop
  select * into v_product
  from public.products
  where id=(v_item->>'product_id')::uuid;
  v_size:=nullif(trim(coalesce(v_item->>'size','')),'');
  if coalesce(cardinality(v_product.sizes),0)>0 then
   if v_size is null then
    raise exception 'Please select a size for %',v_product.name;
   end if;
   if not exists(
    select 1 from unnest(v_product.sizes) as sizes(product_size)
    where lower(trim(product_size))=lower(v_size)
   ) then
    raise exception 'The selected size is not available for %',v_product.name;
   end if;
  end if;
  v_age:=nullif(trim(coalesce(v_item->>'age','')),'');
  if coalesce(cardinality(v_product.age_options),0)>0 then
   if v_age is null then
    raise exception 'Please select an age for %',v_product.name;
   end if;
   if not exists(
    select 1 from unnest(v_product.age_options) as ages(product_age)
    where lower(trim(product_age))=lower(v_age)
   ) then
    raise exception 'The selected age is not available for %',v_product.name;
   end if;
  end if;
 end loop;

 insert into public.orders(
  customer_id,customer_name,customer_phone,customer_email,
  delivery_address,delivery_city,delivery_state,delivery_pincode,
  shipping_method_id,shipping_method_name,payment_method,customer_notes,status,
  subtotal,delivery_fee,total,idempotency_key
 )
 values(
  v_customer_id,v_name,v_phone,nullif(trim(p_customer->>'customer_email'),''),
  trim(p_customer->>'delivery_address'),trim(p_customer->>'delivery_city'),
  trim(p_customer->>'delivery_state'),trim(p_customer->>'delivery_pincode'),
  null,'Product-wise Delivery',v_payment_method,nullif(trim(p_customer->>'customer_notes'),''),
  'pending',v_subtotal,v_fee,v_subtotal+v_fee,v_idempotency_key
 )
 returning * into v_order;

 for v_item in select * from jsonb_array_elements(v_items)
 loop
  select * into v_product
  from public.products
  where id=(v_item->>'product_id')::uuid;
  v_qty:=(v_item->>'quantity')::integer;
  v_size:=nullif(trim(coalesce(v_item->>'size','')),'');
  if coalesce(cardinality(v_product.sizes),0)>0 then
   select product_size into v_size
   from unnest(v_product.sizes) as sizes(product_size)
   where lower(trim(product_size))=lower(v_size)
   limit 1;
  else
   v_size:=null;
  end if;
  v_age:=nullif(trim(coalesce(v_item->>'age','')),'');
  if coalesce(cardinality(v_product.age_options),0)>0 then
   select product_age into v_age
   from unnest(v_product.age_options) as ages(product_age)
   where lower(trim(product_age))=lower(v_age)
   limit 1;
  else
   v_age:=null;
  end if;
  insert into public.order_items(
   order_id,product_id,product_name,product_image_url,size,age,delivery_charge,quantity,unit_price,line_total
  )
  values(
   v_order.id,v_product.id,v_product.name,v_product.image_url,
   v_size,v_age,greatest(coalesce(v_product.delivery_charge,0),0),v_qty,v_product.price,v_product.price*v_qty
  );
 end loop;

 insert into public.order_events(order_id,status,note,created_by)
 values(v_order.id,'pending','Order placed',v_customer_id);
 insert into public.admin_notifications(kind,title,body,related_order_id)
 values(
  'new_order',
  'New order received',
  v_order.order_reference||' · '||v_name||' · ₹'||v_order.total,
  v_order.id
 );

 -- Queue WhatsApp notifications after order_items exist; failure inside never rolls back the order.
 perform public.enqueue_order_whatsapp_notifications(v_order.id);

 return jsonb_build_object(
  'id',v_order.id,
  'order_reference',v_order.order_reference,
  'status',v_order.status,
  'subtotal',v_order.subtotal,
  'delivery_fee',v_order.delivery_fee,
  'total',v_order.total,
  'payment_method',v_order.payment_method
 );
end;
$$;
revoke all on function public.place_order(jsonb) from public;
grant execute on function public.place_order(jsonb) to anon,authenticated;

create or replace function public.admin_notification_order_details(p_order_id uuid)
returns text
language sql
stable
security definer
set search_path=public,pg_temp
as $$
 select concat_ws(E'\n',
  'Order ID: '||o.id::text,
  'Order reference: '||o.order_reference,
  'Order status: '||o.status::text,
  'Customer: '||o.customer_name,
  'Phone: '||o.customer_phone,
  'Email: '||coalesce(nullif(o.customer_email,''),'-'),
  'Customer type: '||case when o.customer_id is null then 'guest' else 'registered' end,
  'Delivery address: '||coalesce(nullif(concat_ws(', ',o.delivery_address,o.delivery_city,o.delivery_state,o.delivery_pincode),''),'-'),
  'Items: '||coalesce((
    select string_agg(
     i.product_name
     ||coalesce(' ('||nullif(concat_ws(', ',nullif(i.size,''),nullif(i.age,'')),'')||')','')
     ||' x '||i.quantity||' @ Rs.'||i.unit_price||' [Del: Rs.'||coalesce(i.delivery_charge,0)||']',
     '; ' order by i.product_name)
    from public.order_items i where i.order_id=o.id),'-'),
  'Subtotal: Rs.'||o.subtotal||' | Delivery: Rs.'||o.delivery_fee||' | Total: Rs.'||o.total,
  'Payment method: '||o.payment_method,
  'Payment status: '||case
    when o.payment_method in ('upi','upi_qr') then coalesce(
      (select p.status::text||' (UTR '||p.utr||')' from public.upi_payments p where p.order_id=o.id),
      'awaiting UTR - not paid')
    when o.payment_method='cash_on_delivery' then 'unpaid - collect cash on delivery'
    else 'unpaid - collect at store' end,
  'Placed at: '||to_char(o.created_at at time zone 'Asia/Kolkata','YYYY-MM-DD HH24:MI')||' IST')
 from public.orders o
 where o.id=p_order_id;
$$;
revoke all on function public.admin_notification_order_details(uuid) from public;
revoke execute on function public.admin_notification_order_details(uuid) from anon,authenticated;

commit;
