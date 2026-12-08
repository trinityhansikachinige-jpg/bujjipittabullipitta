-- Migration 013: Master Audit Fixes (apply after 012)
-- Additive and idempotent:
--   1. Ensures handle_new_user trigger + backfills missing public.profiles for existing auth.users
--   2. Non-destructively restores customer_id ownership for any logged-in orders whose
--      customer_id was NULL while customer_email matches a verified auth.users account
--   3. Removes default delivery_charge and fixed default stock from products, and adds
--      products.delivery_charge_configured + trigger so legacy 011 default-0 rows cannot
--      bypass checkout while intentionally configured Rs.0 delivery charges stay preserved
--   4. Enforces authenticated-only new orders in place_order(jsonb) + server-side delivery_charge
--      validation (rejects NULL/unconfigured delivery charges) while preserving historical guest tracking
--   5. Adds read_at / read_by on admin_notifications + exchange notification enrichment/dedupe
--   6. Adds customer_order_cancelled WhatsApp notification event + trigger + enhanced snapshot fields

begin;

do $$
begin
 if to_regclass('public.whatsapp_notifications') is null
    or to_regclass('public.profiles') is null
    or to_regprocedure('public.enqueue_order_whatsapp_notifications(uuid)') is null
    or not exists(
     select 1 from information_schema.columns
     where table_schema='public' and table_name='products' and column_name='delivery_charge'
    )
    or not exists(
     select 1 from information_schema.columns
     where table_schema='public' and table_name='products' and column_name='age_options'
    )
    or not exists(
     select 1 from information_schema.columns
     where table_schema='public' and table_name='orders' and column_name='idempotency_key'
    )
    or not exists(
     select 1 from information_schema.columns
     where table_schema='public' and table_name='orders' and column_name='stock_restored_at'
    )
    or not exists(
     select 1 from information_schema.columns
     where table_schema='public' and table_name='order_items' and column_name='delivery_charge'
    )
    or not exists(
     select 1 from information_schema.columns
     where table_schema='public' and table_name='order_items' and column_name='age'
    )
    or not exists(
     select 1 from information_schema.columns
     where table_schema='public' and table_name='admin_notifications' and column_name='dedupe_key'
    )
    or not exists(
     select 1 from storage.buckets where id in ('product-images','upi-qr')
    ) then
  raise exception 'Apply migrations 008 through 012 before 013';
 end if;
end;
$$;

-- 1. Ensure every auth.users row has a matching public.profiles row so customer_id FK never fails.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
begin
 insert into public.profiles(id,full_name,phone,role,created_at)
 values(
  new.id,
  coalesce(nullif(trim(new.raw_user_meta_data->>'full_name'),''),''),
  coalesce(nullif(trim(new.phone),''),nullif(trim(new.raw_user_meta_data->>'phone'),'')),
  'customer'::public.app_role,
  coalesce(new.created_at,now())
 )
 on conflict(id) do nothing;
 return new;
end;
$$;
revoke all on function public.handle_new_user() from public, anon, authenticated;

do $$
begin
 if not exists(
  select 1 from pg_trigger
  where tgrelid='auth.users'::regclass and tgname='on_auth_user_created' and not tgisinternal
 ) then
  create trigger on_auth_user_created
   after insert on auth.users
   for each row execute procedure public.handle_new_user();
 end if;
end;
$$;

insert into public.profiles(id,full_name,phone,role,created_at)
select
 u.id,
 coalesce(nullif(trim(u.raw_user_meta_data->>'full_name'),''),''),
 coalesce(nullif(trim(u.phone),''),nullif(trim(u.raw_user_meta_data->>'phone'),'')),
 'customer'::public.app_role,
 coalesce(u.created_at,now())
from auth.users u
where not exists(select 1 from public.profiles p where p.id=u.id)
on conflict(id) do nothing;

-- 2. Recover customer_id safely for historical orders placed with logged-in email when customer_id is NULL.
-- Guest checkout does not collect customer_email, so only confirmed logged-in account emails match.
update public.orders o
set customer_id=u.id,
    updated_at=now()
from auth.users u
where o.customer_id is null
  and o.customer_email is not null
  and length(trim(o.customer_email))>0
  and lower(trim(o.customer_email))=lower(trim(u.email))
  and u.email_confirmed_at is not null
  and exists(select 1 from public.profiles p where p.id=u.id);

-- 3. Remove automatic delivery_charge and stock defaults, and track explicit delivery configuration.
-- Existing product stock values and products_stock_nonnegative check (stock >= 0) remain preserved.
-- Existing products.delivery_charge values (including 0) are never overwritten; delivery_charge_configured
-- distinguishes unconfigured legacy 011 default-0 rows (false) from Admin-configured Rs.0 or positive charges (true).
do $$
declare v_col_existed boolean;
begin
 select exists(
  select 1 from information_schema.columns
  where table_schema='public' and table_name='products' and column_name='delivery_charge_configured'
 ) into v_col_existed;

 alter table public.products
  add column if not exists delivery_charge_configured boolean not null default false;

 if not v_col_existed then
  update public.products
  set delivery_charge_configured = true
  where delivery_charge is not null and delivery_charge > 0;
 end if;
end;
$$;

alter table public.products
 alter column delivery_charge drop default;
alter table public.products
 alter column delivery_charge drop not null;
alter table public.products
 alter column stock drop default;

create or replace function public.sync_product_delivery_charge_configured()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
begin
 if new.delivery_charge is null or new.delivery_charge < 0 then
  new.delivery_charge_configured:=false;
 elsif tg_op='INSERT' then
  new.delivery_charge_configured:=true;
 elsif tg_op='UPDATE' then
  if new.delivery_charge_configured is distinct from old.delivery_charge_configured then
   new.delivery_charge_configured:=coalesce(new.delivery_charge_configured,false);
  elsif new.delivery_charge is distinct from old.delivery_charge then
   new.delivery_charge_configured:=true;
  else
   new.delivery_charge_configured:=old.delivery_charge_configured;
  end if;
 end if;
 return new;
end;
$$;
revoke all on function public.sync_product_delivery_charge_configured() from public, anon, authenticated;

drop trigger if exists products_sync_delivery_charge_configured on public.products;
create trigger products_sync_delivery_charge_configured
 before insert or update on public.products
 for each row execute function public.sync_product_delivery_charge_configured();

-- 4. Admin notifications read/unread tracking + deduplicated exchange request notifications.
alter table public.admin_notifications
 add column if not exists read_at timestamptz,
 add column if not exists read_by uuid references public.profiles(id) on delete set null;

create or replace function public.notify_exchange_request()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
begin
 insert into public.admin_notifications(kind,title,body,related_order_id,dedupe_key)
 values(
  'exchange_request',
  'Exchange requested by customer',
  'A customer requested an exchange. Review it in Admin > Requests.'||E'\n'||
  'Request ID: '||new.id::text||E'\n'||'Reason: '||coalesce(new.reason,'-'),
  new.order_id,
  'exchange_request:'||new.id::text
 )
 on conflict (dedupe_key) where dedupe_key is not null do nothing;
 return null;
end;
$$;
revoke all on function public.notify_exchange_request() from public, anon, authenticated;

do $$
declare v_trg record;
begin
 for v_trg in
  select t.tgname from pg_trigger t
  where t.tgrelid='public.exchange_requests'::regclass and not tgisinternal
    and t.tgfoid=to_regprocedure('public.notify_request_created()')
 loop
  execute format('drop trigger %I on public.exchange_requests',v_trg.tgname);
 end loop;
end;
$$;
drop trigger if exists exchange_requests_notify_admin on public.exchange_requests;
create trigger exchange_requests_notify_admin
 after insert on public.exchange_requests
 for each row execute function public.notify_exchange_request();

-- 5. Allow customer_order_cancelled WhatsApp notification type + trigger.
do $$
declare v_c record;
begin
 for v_c in
  select conname
  from pg_constraint
  where conrelid='public.whatsapp_notifications'::regclass
    and contype='c'
    and pg_get_constraintdef(oid) ilike '%event_type%'
 loop
  execute format('alter table public.whatsapp_notifications drop constraint %I', v_c.conname);
 end loop;
end;
$$;

alter table public.whatsapp_notifications
 add constraint whatsapp_notifications_event_type_check
 check (event_type in ('admin_new_order','customer_order_confirmation','customer_order_delivered','customer_order_cancelled'));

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
 v_items_json jsonb;
 v_primary_image text;
 v_placed_at text;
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
  when v_order.status::text='cancelled' then
   case when v_payment.status::text='verified'
        then 'Order Cancelled (UPI Verified - Refund Due Rs.'||v_order.total||')'
        else 'Order Cancelled' end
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

 select coalesce(
  jsonb_agg(
   jsonb_build_object(
    'product_id', i.product_id,
    'product_name', i.product_name,
    'product_image_url', coalesce(nullif(trim(i.product_image_url),''), nullif(trim(p.image_url),'')),
    'size', i.size,
    'age', i.age,
    'quantity', i.quantity,
    'unit_price', i.unit_price,
    'line_total', i.line_total,
    'delivery_charge', coalesce(i.delivery_charge,0)
   )
   order by i.product_name, i.id
  ),
  '[]'::jsonb
 ),
 coalesce(
  (select coalesce(nullif(trim(i2.product_image_url),''), nullif(trim(p2.image_url),''))
   from public.order_items i2
   left join public.products p2 on p2.id=i2.product_id
   where i2.order_id=v_order.id
     and coalesce(nullif(trim(i2.product_image_url),''), nullif(trim(p2.image_url),'')) is not null
   order by i2.id
   limit 1),
  ''
 )
 into v_items_json, v_primary_image
 from public.order_items i
 left join public.products p on p.id=i.product_id
 where i.order_id=v_order.id;

 select coalesce(string_agg(
  i.product_name
  ||coalesce(' ['||nullif(concat_ws(', ',nullif(i.size,''),nullif(i.age,'')),'')||']','')
  ||' x '||i.quantity
  ||' @ Rs.'||i.unit_price
  ||' = Subtotal Rs.'||i.line_total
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
 v_placed_at:=to_char(v_order.created_at at time zone 'Asia/Kolkata','DD Mon YYYY, HH12:MI AM')||' IST';

 return jsonb_build_object(
  'order_id',v_order.id,
  'order_reference',v_order.order_reference,
  'order_status',v_order.status::text,
  'placed_at',v_placed_at,
  'customer_name',v_order.customer_name,
  'customer_phone',v_order.customer_phone,
  'address_line',coalesce(nullif(trim(v_order.delivery_address),''),'-'),
  'delivery_city',coalesce(nullif(trim(v_order.delivery_city),''),'-'),
  'delivery_state',coalesce(nullif(trim(v_order.delivery_state),''),'-'),
  'delivery_pincode',coalesce(nullif(trim(v_order.delivery_pincode),''),'-'),
  'delivery_address',v_address_text,
  'subtotal',v_order.subtotal,
  'delivery_fee',v_order.delivery_fee,
  'delivery_breakdown',v_delivery_breakdown,
  'total',v_order.total,
  'payment_method',v_order.payment_method,
  'payment_method_label',v_payment_method_label,
  'payment_status',v_payment_status,
  'primary_image_url',nullif(v_primary_image,''),
  'items',v_items_json,
  'items_summary',v_items_summary
 );
end;
$$;
revoke all on function public.whatsapp_order_snapshot(uuid) from public, anon, authenticated;

create or replace function public.notify_whatsapp_order_cancelled()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_snap jsonb;
 v_phone text;
begin
 if new.status::text='cancelled' and old.status::text is distinct from 'cancelled' then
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
    'customer_order_cancelled',
    'customer',
    v_phone,
    new.id,
    v_snap,
    'wa:customer_order_cancelled:'||new.id::text
   )
   on conflict (dedupe_key) do nothing;
  end if;
 end if;
 return null;
exception when others then
 raise warning 'whatsapp cancelled notification enqueue skipped for %: %', new.id, sqlerrm;
 return null;
end;
$$;
revoke all on function public.notify_whatsapp_order_cancelled() from public, anon, authenticated;

drop trigger if exists orders_notify_whatsapp_cancelled on public.orders;
create trigger orders_notify_whatsapp_cancelled
 after update of status on public.orders
 for each row execute function public.notify_whatsapp_order_cancelled();

-- 6. Require authenticated login for new orders & reject NULL/unconfigured delivery charges on server.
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
 if v_customer_id is null then
  raise exception 'Please sign in or create an account before placing an order';
 end if;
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

 -- Ensure the authenticated user has a profile row before referencing customer_id.
 insert into public.profiles(id,full_name,phone,role)
 values(v_customer_id,v_name,v_phone,'customer'::public.app_role)
 on conflict(id) do nothing;

 select count(distinct (item->>'product_id')::uuid)::integer
 into v_expected_products
 from jsonb_array_elements(v_items) as items(item);

 -- Lock distinct products in deterministic UUID order, verify active/price/stock/configured delivery,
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
  if not coalesce(v_product.delivery_charge_configured,false)
     or v_product.delivery_charge is null
     or v_product.delivery_charge<0 then
   raise exception 'Delivery charge is not configured for %',v_product.name;
  end if;
  if v_product.stock<=0 then
   raise exception '% is currently out of stock',v_product.name;
  end if;
  if v_qty>v_product.stock then
   raise exception 'Only % left in stock for %',v_product.stock,v_product.name;
  end if;
  v_subtotal:=v_subtotal+(v_product.price*v_qty);
  v_fee:=v_fee+v_product.delivery_charge;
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
  v_customer_id,v_name,v_phone,nullif(trim(coalesce(p_customer->>'customer_email','')),''),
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
   v_size,v_age,v_product.delivery_charge,v_qty,v_product.price,v_product.price*v_qty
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
revoke all on function public.place_order(jsonb) from public, anon;
grant execute on function public.place_order(jsonb) to authenticated;

commit;
