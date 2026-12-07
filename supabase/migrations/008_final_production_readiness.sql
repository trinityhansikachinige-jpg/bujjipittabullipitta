-- 008_final_production_readiness.sql
-- FINAL PRODUCTION RECONCILIATION (ADDITIVE & IDEMPOTENT).
-- Do NOT run automatically; review preconditions and apply via Supabase SQL Editor
-- after running diagnostics/01_structure_readonly.sql and 02_data_counts_readonly.sql.
--
-- What this migration safely ensures:
--   1. Verifies all core store tables, enums, and functions exist before modifying anything.
--   2. Adds products.stock. Existing products with unknown stock are safely initialized to 0;
--      new admin-created products default to 1. Existing positive counts are preserved.
--      Adds check (stock >= 0) without duplicating existing constraints.
--   3. Adds orders.delivery_state, orders.idempotency_key, and orders.stock_restored_at if missing.
--   4. Ensures orders.payment_method allows ('cash_on_delivery','pay_at_store','upi','upi_qr')
--      without creating duplicate constraints.
--   5. Creates missing indexes safely (checking pg_indexes to avoid duplicates).
--   6. Replaces public.place_order(jsonb) with atomic stock checking/decrement (FOR UPDATE),
--      fixed ₹50 Home Delivery fee, server-side pricing, size validation, and advisory-lock
--      idempotency.
--   7. Updates submit_upi_payment and submit_guest_upi_payment to accept both 'upi' and 'upi_qr'
--      and allow resubmission after rejection.
--   8. Hardens review_upi_payment, record_verified_upi_payment, guest_order_after_otp,
--      review_exchange_request, adds idempotent stock restoration on order cancellation
--      (guarded by orders.stock_restored_at), and strips overly broad public/anon/authenticated
--      table & function privileges while enforcing RLS on all store tables.

begin;

do $$
declare
 v_table text;
 v_required record;
 v_shipping_nullable boolean;
 v_payment_attnum smallint;
 v_payment_constraint record;
 v_payment_constraint_shape text;
 v_payment_methods_found text;
 v_payment_leftover text;
 v_has_valid_payment_check boolean := false;
 v_has_stock_check boolean := false;
 v_stock_attnum smallint;
 v_stock_type text;
 v_stock_constraint record;
 v_stock_constraint_shape text;
begin
 foreach v_table in array array[
  'profiles','categories','products','product_images','shipping_methods',
  'store_settings','orders','order_items','order_events','upi_payments',
  'guest_order_sessions','cancellation_requests','exchange_requests','admin_notifications'
 ] loop
  if to_regclass(format('public.%I',v_table)) is null then
   raise exception 'Required table public.% is missing; migration stopped without changes',v_table;
  end if;
 end loop;

 if to_regprocedure('public.is_admin()') is null
    or to_regprocedure('public.place_order(jsonb)') is null
    or to_regprocedure('public.submit_upi_payment(uuid,text)') is null
    or to_regprocedure('public.submit_guest_upi_payment(text,text)') is null
    or to_regprocedure('public.review_upi_payment(uuid,text,text)') is null
    or to_regprocedure('public.review_cancellation_request(uuid,boolean,text)') is null
    or to_regprocedure('public.review_exchange_request(uuid,boolean,text)') is null
    or to_regprocedure('public.guest_order_after_otp(text,text,text)') is null
    or to_regprocedure('public.guest_order_request(text,text,text)') is null then
  raise exception 'Expected store/order/payment functions are missing; migration stopped for manual review';
 end if;

 for v_required in
  select * from (values
   ('products','id'),('products','name'),('products','price'),('products','active'),
   ('products','sizes'),('products','image_url'),('products','updated_at'),
   ('orders','created_at'),('orders','updated_at'),('orders','tracking_number'),
   ('orders','carrier'),('orders','estimated_delivery'),
   ('cancellation_requests','customer_id'),('exchange_requests','customer_id'),
   ('orders','id'),('orders','order_reference'),('orders','customer_id'),
   ('orders','customer_name'),('orders','customer_phone'),('orders','customer_email'),
   ('orders','delivery_address'),('orders','delivery_city'),('orders','delivery_pincode'),
   ('orders','shipping_method_id'),('orders','shipping_method_name'),('orders','payment_method'),
   ('orders','customer_notes'),('orders','status'),('orders','subtotal'),
   ('orders','delivery_fee'),('orders','total'),
   ('order_items','order_id'),('order_items','product_id'),('order_items','product_name'),
   ('order_items','product_image_url'),('order_items','size'),('order_items','quantity'),
   ('order_items','unit_price'),('order_items','line_total'),
   ('order_events','order_id'),('order_events','status'),('order_events','note'),('order_events','created_by'),
   ('upi_payments','id'),('upi_payments','order_id'),('upi_payments','utr'),('upi_payments','status'),
   ('upi_payments','submitted_by'),('upi_payments','submitted_at'),('upi_payments','reviewed_by'),
   ('upi_payments','reviewed_at'),('upi_payments','admin_note'),
   ('store_settings','id'),('store_settings','upi_id'),('store_settings','upi_qr_image_url'),
   ('store_settings','qr_payments_enabled'),
   ('guest_order_sessions','order_id'),('guest_order_sessions','token_hash'),('guest_order_sessions','expires_at'),
   ('cancellation_requests','id'),('cancellation_requests','order_id'),('cancellation_requests','status'),
   ('cancellation_requests','admin_note'),('cancellation_requests','reviewed_by'),('cancellation_requests','reviewed_at'),
   ('exchange_requests','id'),('exchange_requests','order_id'),('exchange_requests','status'),
   ('exchange_requests','admin_note'),('exchange_requests','reviewed_by'),('exchange_requests','reviewed_at'),
   ('admin_notifications','kind'),('admin_notifications','title'),('admin_notifications','body'),
   ('admin_notifications','related_order_id')
  ) as required(table_name,column_name)
 loop
  if not exists(
   select 1 from information_schema.columns
   where table_schema='public' and table_name=v_required.table_name
     and column_name=v_required.column_name
  ) then
   raise exception 'Required live column public.%.% is missing; migration stopped before changes',
    v_required.table_name,v_required.column_name;
  end if;
 end loop;

 select is_nullable='YES'
 into v_shipping_nullable
 from information_schema.columns
 where table_schema='public'
   and table_name='orders'
   and column_name='shipping_method_id';

 if v_shipping_nullable is distinct from true then
  raise exception 'orders.shipping_method_id must be nullable for fixed-fee Home Delivery';
 end if;

 if exists(
  select 1 from information_schema.columns
  where table_schema='public' and table_name='orders'
    and column_name in ('id','order_reference')
    and column_default is null
 ) then
  raise exception 'orders.id and orders.order_reference must have server-side defaults';
 end if;

 if exists(
  select 1 from public.orders
  where payment_method not in ('cash_on_delivery','pay_at_store','upi','upi_qr')
 ) then
  raise exception 'Unexpected existing orders.payment_method value found; migration stopped';
 end if;

 -- Unknown legacy inventory is unavailable, not an invented sellable quantity.
 select data_type into v_stock_type
 from information_schema.columns
 where table_schema='public' and table_name='products' and column_name='stock';
 if not found then
  alter table public.products add column stock integer;
 elsif v_stock_type<>'integer' then
  raise exception 'products.stock exists with type %, expected integer; migration stopped',v_stock_type;
 end if;

 update public.products set stock=0 where stock is null;
 if exists(select 1 from public.products where stock<0) then
  raise exception 'Negative products.stock values exist; migration stopped for manual review';
 end if;
 alter table public.products alter column stock set default 1;
 alter table public.products alter column stock set not null;

 select attnum into v_stock_attnum
 from pg_attribute
 where attrelid='public.products'::regclass and attname='stock' and not attisdropped;
 for v_stock_constraint in
  select conname,pg_get_expr(conbin,conrelid) as expression
  from pg_constraint
  where conrelid='public.products'::regclass and contype='c'
    and v_stock_attnum=any(conkey)
 loop
  v_stock_constraint_shape:=lower(v_stock_constraint.expression);
  v_stock_constraint_shape:=regexp_replace(v_stock_constraint_shape,'[[:space:]()''"]','','g');
  if v_stock_constraint_shape='stock>=0' then
   v_has_stock_check:=true;
  elsif v_stock_constraint_shape='stock>0' then
   raise exception 'Positive-only stock constraint % prevents sold-out products; migration stopped for owner review',
    v_stock_constraint.conname;
  else
   raise exception 'Unexpected stock constraint %; migration stopped for manual review',v_stock_constraint.conname;
  end if;
 end loop;

 if not v_has_stock_check then
  alter table public.products
   add constraint products_stock_nonnegative check(stock>=0) not valid;
  alter table public.products validate constraint products_stock_nonnegative;
 end if;

 -- Ensure orders.payment_method constraint allows all four frontend methods without duplicates.
 select attnum into v_payment_attnum
 from pg_attribute
 where attrelid='public.orders'::regclass
   and attname='payment_method'
   and not attisdropped;

 for v_payment_constraint in
  select conname, pg_get_expr(conbin,conrelid) as expression
  from pg_constraint
  where conrelid='public.orders'::regclass
    and contype='c'
    and v_payment_attnum=any(conkey)
 loop
  v_payment_constraint_shape:=lower(v_payment_constraint.expression);
  v_payment_constraint_shape:=replace(v_payment_constraint_shape,'::character varying[]','');
  v_payment_constraint_shape:=replace(v_payment_constraint_shape,'::character varying','');
  v_payment_constraint_shape:=replace(v_payment_constraint_shape,'::varchar[]','');
  v_payment_constraint_shape:=replace(v_payment_constraint_shape,'::varchar','');
  v_payment_constraint_shape:=replace(v_payment_constraint_shape,'::text[]','');
  v_payment_constraint_shape:=replace(v_payment_constraint_shape,'::text','');
  v_payment_constraint_shape:=regexp_replace(v_payment_constraint_shape,'[[:space:]()''"]','','g');

  if v_payment_constraint_shape='payment_methodisnotnull' then
   continue;
  end if;

  select coalesce(string_agg(distinct m[1], ',' order by m[1]), '')
  into v_payment_methods_found
  from regexp_matches(v_payment_constraint_shape, '(cash_on_delivery|pay_at_store|upi_qr|upi)', 'g') as t(m);

  v_payment_leftover:=regexp_replace(
   v_payment_constraint_shape,
   '(cash_on_delivery|pay_at_store|upi_qr|upi|payment_method|anyarray|or|=|\[|\]|,)',
   '',
   'g'
  );

  if v_payment_leftover='' and v_payment_methods_found='cash_on_delivery,pay_at_store,upi_qr' then
   execute format('alter table public.orders drop constraint %I', v_payment_constraint.conname);
  elsif v_payment_leftover='' and v_payment_methods_found='cash_on_delivery,pay_at_store,upi,upi_qr' then
   v_has_valid_payment_check:=true;
  else
   raise exception 'Unexpected orders.payment_method constraint % (%); migration stopped for review',
    v_payment_constraint.conname, v_payment_constraint.expression;
  end if;
 end loop;

 if not v_has_valid_payment_check then
  alter table public.orders
   add constraint orders_payment_method_check
   check (payment_method in ('cash_on_delivery','pay_at_store','upi','upi_qr')) not valid;
  alter table public.orders validate constraint orders_payment_method_check;
 end if;
end;
$$;

alter table public.orders
 add column if not exists delivery_state text,
 add column if not exists idempotency_key text,
 add column if not exists stock_restored_at timestamptz;

do $$
begin
 if not exists(
  select 1 from pg_indexes
  where schemaname='public' and tablename='orders'
    and indexdef ~* 'create unique index.*\(idempotency_key\)'
 ) then
  create unique index orders_checkout_idempotency_key_uq
   on public.orders(idempotency_key)
   where idempotency_key is not null;
 end if;

 if not exists(
  select 1 from pg_indexes
  where schemaname='public' and tablename='order_items'
    and indexdef ~* '\(order_id[,)]'
 ) then
  create index order_items_order_id_idx on public.order_items(order_id);
 end if;

 if not exists(
  select 1 from pg_indexes
  where schemaname='public' and tablename='order_events'
    and indexdef ~* '\(order_id[,)]'
 ) then
  create index order_events_order_id_idx on public.order_events(order_id, created_at);
 end if;

 if not exists(
  select 1 from pg_indexes
  where schemaname='public' and tablename='upi_payments'
    and indexdef ~* '\(status[,)]'
 ) then
  create index upi_payments_status_submitted_idx on public.upi_payments(status, submitted_at desc);
 end if;

 if exists(
  select 1
  from public.upi_payments
  where utr is not null
  group by upper(trim(utr))
  having count(*)>1
 ) then
  raise exception 'Duplicate UTR references exist; migration stopped for manual review';
 end if;

 if not exists(
  select 1 from pg_indexes
  where schemaname='public' and tablename='upi_payments'
    and indexname='upi_payments_utr_unique_idx'
    and indexdef ilike '%unique%'
    and indexdef ilike '%upper%'
    and indexdef ilike '%utr%'
 ) then
  if exists(
   select 1 from pg_class
   where relnamespace='public'::regnamespace
     and relname='upi_payments_utr_unique_idx'
     and relkind='i'
  ) then
   raise exception 'upi_payments_utr_unique_idx exists with an unexpected definition';
  end if;
  create unique index upi_payments_utr_unique_idx
   on public.upi_payments(upper(trim(utr)))
   where utr is not null;
 end if;
end;
$$;

-- Enforce RLS across all store tables, keep active+in-stock products readable for customers
-- while admins retain full visibility, and lock down overly broad public/anon/authenticated grants.
do $$
declare
 v_qual text;
 v_rls_enabled boolean;
 v_policy record;
 v_tbl text;
begin
 foreach v_tbl in array array[
  'profiles','categories','products','product_images','shipping_methods',
  'store_settings','orders','order_items','order_events','upi_payments',
  'guest_order_sessions','cancellation_requests','exchange_requests',
  'contact_messages','admin_notifications'
 ] loop
  execute format('alter table public.%I enable row level security', v_tbl);
 end loop;

 -- Fail closed if any sensitive table has an unconditionally open (true) permissive policy.
 if exists(
  select 1 from pg_policies p
  where p.schemaname='public'
    and p.permissive='PERMISSIVE'
    and p.tablename in (
     'profiles','store_settings','orders','order_items','order_events',
     'upi_payments','guest_order_sessions','cancellation_requests',
     'exchange_requests','admin_notifications'
    )
    and (
     lower(regexp_replace(coalesce(p.qual,''),'[[:space:]()]','','g')) in ('true','1=1')
     or lower(regexp_replace(coalesce(p.with_check,''),'[[:space:]()]','','g')) in ('true','1=1')
    )
 ) then
  raise exception 'Unsafe open SELECT/ALL RLS policy detected on private table; migration stopped for manual review';
 end if;

 if exists(
  select 1 from pg_policies p
  where p.schemaname='public'
    and p.tablename='guest_order_sessions'
    and ('anon'::name=any(p.roles) or 'authenticated'::name=any(p.roles) or 'public'::name=any(p.roles))
 ) then
  raise exception 'Unexpected client policy on guest_order_sessions; migration stopped for manual review';
 end if;

 select relrowsecurity into v_rls_enabled
 from pg_class where oid='public.products'::regclass;
 if not v_rls_enabled then
  raise exception 'RLS must already be enabled on products; migration stopped';
 end if;

 select * into v_policy
 from pg_policies
 where schemaname='public' and tablename='products' and policyname='products_public_read';

 if found then
  v_qual:=lower(regexp_replace(coalesce(v_policy.qual,''),'[[:space:]()''"]','','g'));
  if v_qual not in (
   'activeoris_admin','activeorpublic.is_admin',
   'is_adminoractive','public.is_adminoractive',
   'active=trueoris_admin','active=trueorpublic.is_admin',
   'is_adminoractive=true','public.is_adminoractive=true'
  ) or v_policy.permissive<>'PERMISSIVE' or v_policy.cmd<>'SELECT' then
   raise exception 'Unexpected products_public_read policy (%); migration stopped for manual review', v_policy.qual;
  end if;
 else
  create policy products_public_read on public.products
   for select to anon,authenticated
   using(active or public.is_admin());
 end if;

 select * into v_policy
 from pg_policies
 where schemaname='public' and tablename='products'
   and policyname='products_active_read';
 if not found then
  create policy products_active_read on public.products
   as restrictive for select to anon,authenticated
   using(active or public.is_admin());
 end if;

 select * into v_policy
 from pg_policies
 where schemaname='public' and tablename='products'
   and policyname='products_stock_positive_read';
 if found then
  if v_policy.permissive<>'RESTRICTIVE'
     or v_policy.cmd<>'SELECT'
     or lower(regexp_replace(coalesce(v_policy.qual,''),'[[:space:]()''"]','','g'))
        not in ('stock>0orpublic.is_admin','stock>0oris_admin') then
   raise exception 'Unexpected products_stock_positive_read policy; migration stopped for manual review';
  end if;
 else
  create policy products_stock_positive_read on public.products
   as restrictive for select to anon,authenticated
   using(stock>0 or public.is_admin());
 end if;
end;
$$;

-- Strip overly broad Supabase default privileges and grant only the exact minimal privileges required.
revoke all on table
 public.profiles, public.categories, public.products, public.product_images,
 public.shipping_methods, public.store_settings, public.orders, public.order_items,
 public.order_events, public.upi_payments, public.guest_order_sessions,
 public.cancellation_requests, public.exchange_requests, public.contact_messages,
 public.admin_notifications
from public, anon, authenticated;

revoke all on public.storefront_settings from public, anon, authenticated;

grant usage on schema public to anon, authenticated;
grant select on public.categories, public.products, public.product_images, public.shipping_methods, public.storefront_settings to anon, authenticated;
grant select, insert, update, delete on public.categories, public.products, public.product_images, public.shipping_methods, public.store_settings to authenticated;
grant select, update on public.profiles, public.orders to authenticated;
grant select on public.order_items, public.upi_payments, public.contact_messages to authenticated;
grant select, insert on public.order_events to authenticated;
grant select, insert, update on public.cancellation_requests, public.exchange_requests to authenticated;
grant insert on public.contact_messages to anon, authenticated;
grant select, update on public.admin_notifications to authenticated;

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
 v_subtotal numeric(12,2):=0;
 v_fee constant numeric(12,2):=50;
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
 end loop;

 select count(distinct (item->>'product_id')::uuid)::integer
 into v_expected_products
 from jsonb_array_elements(v_items) as items(item);

 -- Lock products in deterministic UUID order, verify active/price/stock, decrement once.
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
  null,'Home Delivery',v_payment_method,nullif(trim(p_customer->>'customer_notes'),''),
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
  insert into public.order_items(
   order_id,product_id,product_name,product_image_url,size,quantity,unit_price,line_total
  )
  values(
   v_order.id,v_product.id,v_product.name,v_product.image_url,
   v_size,v_qty,v_product.price,v_product.price*v_qty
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

create or replace function public.submit_upi_payment(p_order_id uuid,p_utr text)
returns uuid
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_order public.orders%rowtype;
 v_existing public.upi_payments%rowtype;
 v_payment_id uuid;
 v_utr text:=upper(trim(p_utr));
begin
 if auth.uid() is null then
  raise exception 'Customer sign-in required';
 end if;
 if length(v_utr)<6 or length(v_utr)>50 or v_utr !~ '^[A-Z0-9][A-Z0-9-]*$' then
  raise exception 'Enter a valid UTR or UPI transaction reference (6-50 letters, numbers or hyphens)';
 end if;
 select * into v_order
 from public.orders
 where id=p_order_id and customer_id=auth.uid() and payment_method in ('upi','upi_qr')
 for update;
 if not found then
  raise exception 'UPI payment does not belong to this customer';
 end if;
 if v_order.status::text='cancelled' then
  raise exception 'Cannot submit payment for a cancelled order';
 end if;
 perform pg_advisory_xact_lock(hashtextextended('upi_utr:'||v_utr,0));
 if exists(select 1 from public.upi_payments where utr=v_utr and order_id<>p_order_id) then
  raise exception 'This UTR has already been submitted';
 end if;
 select * into v_existing from public.upi_payments where order_id=p_order_id for update;
 if found then
  if v_existing.status='verified' then
   raise exception 'Payment for this order is already verified';
  elsif v_existing.status='pending_verification' then
   raise exception 'A UTR is already pending verification for this order';
  end if;
  update public.upi_payments
  set utr=v_utr,status='pending_verification',submitted_by=auth.uid(),submitted_at=now(),reviewed_by=null,reviewed_at=null,admin_note=null
  where id=v_existing.id
  returning id into v_payment_id;
 else
  insert into public.upi_payments(order_id,utr,status,submitted_by)
  values(p_order_id,v_utr,'pending_verification',auth.uid())
  returning id into v_payment_id;
 end if;
 insert into public.admin_notifications(kind,title,body,related_order_id)
 values('upi_payment_pending','UPI payment pending verification','Review UTR '||v_utr||' for order '||v_order.order_reference,v_order.id);
 return v_payment_id;
end;
$$;
revoke all on function public.submit_upi_payment(uuid,text) from public;
revoke execute on function public.submit_upi_payment(uuid,text) from anon;
grant execute on function public.submit_upi_payment(uuid,text) to authenticated;

create or replace function public.submit_guest_upi_payment(p_token_hash text,p_utr text)
returns uuid
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 s public.guest_order_sessions%rowtype;
 v_order public.orders%rowtype;
 v_existing public.upi_payments%rowtype;
 v_payment_id uuid;
 v_utr text:=upper(trim(p_utr));
begin
 if length(v_utr)<6 or length(v_utr)>50 or v_utr !~ '^[A-Z0-9][A-Z0-9-]*$' then
  raise exception 'Enter a valid UTR or UPI transaction reference (6-50 letters, numbers or hyphens)';
 end if;
 select * into s
 from public.guest_order_sessions
 where token_hash=p_token_hash and expires_at>now();
 if not found then
  raise exception 'Guest verification expired';
 end if;
 select * into v_order
 from public.orders
 where id=s.order_id and customer_id is null and payment_method in ('upi','upi_qr')
 for update;
 if not found then
  raise exception 'UPI payment does not belong to this guest order';
 end if;
 if v_order.status::text='cancelled' then
  raise exception 'Cannot submit payment for a cancelled order';
 end if;
 perform pg_advisory_xact_lock(hashtextextended('upi_utr:'||v_utr,0));
 if exists(select 1 from public.upi_payments where utr=v_utr and order_id<>v_order.id) then
  raise exception 'This UTR has already been submitted';
 end if;
 select * into v_existing from public.upi_payments where order_id=v_order.id for update;
 if found then
  if v_existing.status='verified' then
   raise exception 'Payment for this order is already verified';
  elsif v_existing.status='pending_verification' then
   raise exception 'A UTR is already pending verification for this order';
  end if;
  update public.upi_payments
  set utr=v_utr,status='pending_verification',submitted_by=null,submitted_at=now(),reviewed_by=null,reviewed_at=null,admin_note=null
  where id=v_existing.id
  returning id into v_payment_id;
 else
  insert into public.upi_payments(order_id,utr,status,submitted_by)
  values(v_order.id,v_utr,'pending_verification',null)
  returning id into v_payment_id;
 end if;
 insert into public.admin_notifications(kind,title,body,related_order_id)
 values('upi_payment_pending','UPI payment pending verification','Review UTR '||v_utr||' for order '||v_order.order_reference,v_order.id);
 return v_payment_id;
end;
$$;
revoke all on function public.submit_guest_upi_payment(text,text) from public;
revoke execute on function public.submit_guest_upi_payment(text,text) from anon,authenticated;
grant execute on function public.submit_guest_upi_payment(text,text) to service_role;

create or replace function public.review_upi_payment(p_payment_id uuid,p_status text,p_admin_note text default '')
returns void
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_status public.payment_status;
 v_payment public.upi_payments%rowtype;
 v_order public.orders%rowtype;
begin
 if auth.uid() is null or not public.is_admin() then
  raise exception 'Administrator access required';
 end if;
 if p_status='verified' then v_status:='verified';
 elsif p_status='rejected' then v_status:='rejected';
 else raise exception 'Invalid payment status';
 end if;

 select * into v_payment from public.upi_payments where id=p_payment_id;
 if not found then
  raise exception 'Payment is no longer pending verification';
 end if;
 select * into v_order from public.orders where id=v_payment.order_id for update;
 if not found then
  raise exception 'Payment order was not found';
 end if;
 if v_order.status::text='cancelled' then
  raise exception 'Cannot review payment for a cancelled order';
 end if;

 update public.upi_payments
 set status=v_status,reviewed_by=auth.uid(),reviewed_at=now(),admin_note=nullif(trim(p_admin_note),'')
 where id=p_payment_id and status='pending_verification'
 returning * into v_payment;
 if not found then
  raise exception 'Payment is no longer pending verification';
 end if;

 insert into public.order_events(order_id,status,note,created_by)
 values(
  v_order.id,
  v_order.status,
  case when v_status='verified'
       then 'UPI payment verified by administrator'
       else 'UPI payment rejected by administrator'
  end,
  auth.uid()
 );
end;
$$;
revoke all on function public.review_upi_payment(uuid,text,text) from public;
revoke execute on function public.review_upi_payment(uuid,text,text) from anon;
grant execute on function public.review_upi_payment(uuid,text,text) to authenticated;

create or replace function public.record_verified_upi_payment(p_order_id uuid,p_utr text)
returns uuid
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_order public.orders%rowtype;
 v_payment public.upi_payments%rowtype;
 v_payment_id uuid;
 v_has_payment boolean;
 v_utr text:=upper(trim(p_utr));
begin
 if auth.uid() is null or not public.is_admin() then
  raise exception 'Administrator access required';
 end if;
 if p_order_id is null or v_utr is null
    or length(v_utr)<6 or length(v_utr)>50
    or v_utr !~ '^[A-Z0-9][A-Z0-9-]*$' then
  raise exception 'Enter a valid bank-verified UPI transaction reference';
 end if;

 select * into v_order
 from public.orders
 where id=p_order_id
 for update;
 if not found or v_order.payment_method not in ('upi','upi_qr') then
  raise exception 'UPI order not found';
 end if;
 if v_order.status::text='cancelled' then
  raise exception 'A cancelled order cannot be marked as paid';
 end if;

 select * into v_payment
 from public.upi_payments
 where order_id=p_order_id
 for update;
 v_has_payment:=found;
 if found and v_payment.status='verified' then
  if v_payment.utr=v_utr then
   return v_payment.id;
  end if;
  raise exception 'This order already has a verified payment reference';
 end if;

 perform pg_advisory_xact_lock(hashtextextended('upi_utr:'||v_utr,0));
 if exists(
  select 1 from public.upi_payments
  where utr=v_utr and order_id<>p_order_id
 ) then
  raise exception 'This transaction reference is already recorded for another order';
 end if;

 if v_has_payment then
  update public.upi_payments
  set utr=v_utr,
      status='verified',
      reviewed_by=auth.uid(),
      reviewed_at=now(),
      admin_note=concat_ws(E'\n',nullif(v_payment.admin_note,''),'Manually verified against the store bank account by an administrator.')
  where id=v_payment.id
  returning id into v_payment_id;
 else
  insert into public.upi_payments(order_id,utr,status,submitted_by,reviewed_by,reviewed_at,admin_note)
  values(p_order_id,v_utr,'verified',null,auth.uid(),now(),'Manually verified against the store bank account by an administrator.')
  returning id into v_payment_id;
 end if;

 insert into public.order_events(order_id,status,note,created_by)
 values(v_order.id,v_order.status,'UPI payment manually verified against the store bank account.',auth.uid());

 return v_payment_id;
end;
$$;
revoke all on function public.record_verified_upi_payment(uuid,text) from public;
revoke execute on function public.record_verified_upi_payment(uuid,text) from anon;
grant execute on function public.record_verified_upi_payment(uuid,text) to authenticated;

create or replace function public.guest_order_after_otp(p_reference text,p_phone text,p_session_token_hash text)
returns jsonb
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 o public.orders%rowtype;
 v_phone text:=regexp_replace(coalesce(p_phone,''),'\D','','g');
begin
 if length(v_phone)=10 then v_phone:='91'||v_phone; end if;
 if length(coalesce(p_session_token_hash,''))<>64 then
  raise exception 'Invalid guest session';
 end if;
 select * into o
 from public.orders
 where order_reference = trim(p_reference)
 and customer_id is null
 and (
  -- New orders store '91XXXXXXXXXX'; legacy orders may store the bare 10-digit number.
  regexp_replace(customer_phone,'\D','','g') = v_phone
  or (length(v_phone)=12 and v_phone like '91%'
      and regexp_replace(customer_phone,'\D','','g') = substr(v_phone,3))
 );
 if not found then raise exception 'Order not found'; end if;
 insert into public.guest_order_sessions(order_id,token_hash,expires_at)
 values(o.id,p_session_token_hash,now()+interval '20 minutes');
 return jsonb_build_object(
  'id',o.id,
  'order_reference',o.order_reference,
  'status',o.status,
  'subtotal',o.subtotal,
  'delivery_fee',o.delivery_fee,
  'total',o.total,
  'created_at',o.created_at,
  'customer_name',o.customer_name,
  'delivery_address',o.delivery_address,
  'delivery_city',o.delivery_city,
  'delivery_state',o.delivery_state,
  'delivery_pincode',o.delivery_pincode,
  'tracking_number',o.tracking_number,
  'carrier',o.carrier,
  'estimated_delivery',o.estimated_delivery,
  'payment_method',o.payment_method
 );
end;
$$;
revoke all on function public.guest_order_after_otp(text,text,text) from public;
revoke execute on function public.guest_order_after_otp(text,text,text) from anon,authenticated;
grant execute on function public.guest_order_after_otp(text,text,text) to service_role;

create or replace function public.admin_update_order_status(p_order_id uuid,p_status text)
returns void
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_order public.orders%rowtype;
 v_status public.order_status;
begin
 if auth.uid() is null or not public.is_admin() then
  raise exception 'Administrator access required';
 end if;
 if p_status not in ('pending','confirmed','packed','shipped','delivered','cancelled') then
  raise exception 'Invalid order status';
 end if;
 v_status:=p_status::public.order_status;

 select * into v_order from public.orders where id=p_order_id for update;
 if not found then
  raise exception 'Order not found';
 end if;
 if v_order.status=v_status then
  return;
 end if;
 if v_order.status='cancelled' then
  raise exception 'A cancelled order cannot be reopened';
 end if;
 if v_status='cancelled' and v_order.status not in ('pending','confirmed','packed') then
  raise exception 'Only unshipped orders can be cancelled';
 end if;

 update public.orders
 set status=v_status,updated_at=now()
 where id=p_order_id;
 insert into public.order_events(order_id,status,note,created_by)
 values(p_order_id,v_status,'Status updated by administrator',auth.uid());
 -- Cancelling directly closes any pending customer cancellation request, so it cannot be
 -- "approved" later against an already-cancelled order.
 if v_status='cancelled' then
  update public.cancellation_requests
  set status='approved',admin_note=coalesce(nullif(admin_note,''),'Order cancelled by administrator'),
      reviewed_by=auth.uid(),reviewed_at=now()
  where order_id=p_order_id and status='pending';
 end if;
end;
$$;

-- Cancellation approval: one transaction, order row locked, stock restored by the
-- orders_restore_stock_on_cancel trigger exactly once (guarded by stock_restored_at).
create or replace function public.review_cancellation_request(p_request_id uuid,p_approved boolean,p_admin_note text default '')
returns void
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 r public.cancellation_requests%rowtype;
 o public.orders%rowtype;
begin
 if auth.uid() is null or not public.is_admin() then
  raise exception 'Administrator access required';
 end if;
 select * into r from public.cancellation_requests where id=p_request_id for update;
 if not found or r.status<>'pending' then
  raise exception 'Request is no longer pending';
 end if;
 select * into o from public.orders where id=r.order_id for update;
 if not found then
  raise exception 'Order not found';
 end if;
 if p_approved and o.status::text<>'cancelled'
    and o.status::text not in ('pending','confirmed','packed') then
  raise exception 'This order can no longer be cancelled';
 end if;
 update public.cancellation_requests
 set status=case when p_approved then 'approved'::public.request_status else 'rejected'::public.request_status end,
     admin_note=nullif(trim(coalesce(p_admin_note,'')),''),reviewed_by=auth.uid(),reviewed_at=now()
 where id=p_request_id;
 if p_approved and o.status::text<>'cancelled' then
  update public.orders set status='cancelled',updated_at=now() where id=o.id;
  insert into public.order_events(order_id,status,note,created_by)
  values(o.id,'cancelled','Cancellation approved by administrator',auth.uid());
 end if;
end;
$$;
revoke all on function public.review_cancellation_request(uuid,boolean,text) from public;
revoke execute on function public.review_cancellation_request(uuid,boolean,text) from anon;
grant execute on function public.review_cancellation_request(uuid,boolean,text) to authenticated;

-- Customers may only create *pending* requests for themselves. Without this, the table-level
-- INSERT grant let a signed-in customer insert status='approved' / admin_note / reviewed_by.
-- Restrictive policies only narrow the existing permissive ones; admin RPCs are SECURITY DEFINER.
do $$
declare v_t text;
begin
 foreach v_t in array array['cancellation_requests','exchange_requests'] loop
  if not exists(select 1 from pg_policies where schemaname='public' and tablename=v_t
                and policyname=v_t||'_insert_pending_only') then
   execute format(
    'create policy %I on public.%I as restrictive for insert to anon,authenticated
     with check (status=''pending'' and admin_note is null and reviewed_by is null
                 and reviewed_at is null and customer_id=auth.uid())',
    v_t||'_insert_pending_only', v_t);
  end if;
 end loop;
end;
$$;
revoke all on function public.admin_update_order_status(uuid,text) from public;
revoke execute on function public.admin_update_order_status(uuid,text) from anon;
grant execute on function public.admin_update_order_status(uuid,text) to authenticated;

create or replace function public.restore_stock_on_order_cancel()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_row record;
 v_updated integer;
begin
 if old.status::text='cancelled' and new.status::text is distinct from 'cancelled' then
  raise exception 'A cancelled order cannot be reopened. Place a new order instead.';
 end if;
 if new.status::text='cancelled' and old.status::text is distinct from 'cancelled'
    and old.status::text not in ('pending','confirmed','packed') then
  raise exception 'Stock can only be restored for an order cancelled before shipment';
 end if;
 if new.status::text='cancelled' and old.status::text is distinct from 'cancelled'
    and old.idempotency_key is not null and old.stock_restored_at is null then
  for v_row in
   select product_id, sum(quantity)::integer as qty
   from public.order_items
   where order_id=new.id and product_id is not null and quantity>0
   group by product_id
   order by product_id
  loop
   update public.products
   set stock=stock+v_row.qty,updated_at=now()
   where id=v_row.product_id;
   get diagnostics v_updated=row_count;
   if v_updated=0 then
    raise exception 'Cannot restore inventory for a product missing from this order';
   end if;
  end loop;
  new.stock_restored_at:=now();
 end if;
 return new;
end;
$$;
revoke all on function public.restore_stock_on_order_cancel() from public, anon, authenticated;

create or replace function public.review_exchange_request(p_request_id uuid,p_approved boolean,p_admin_note text default '')
returns void
language plpgsql
security definer
set search_path=public,pg_temp
as $$
begin
 if auth.uid() is null or not public.is_admin() then
  raise exception 'Administrator access required';
 end if;
 update public.exchange_requests
 set status=case when p_approved then 'approved'::public.request_status else 'rejected'::public.request_status end,
     admin_note=nullif(trim(coalesce(p_admin_note,'')),''),reviewed_by=auth.uid(),reviewed_at=now()
 where id=p_request_id and status='pending';
 if not found then
  raise exception 'Request is no longer pending';
 end if;
end;
$$;
revoke all on function public.review_exchange_request(uuid,boolean,text) from public, anon;
grant execute on function public.review_exchange_request(uuid,boolean,text) to authenticated;

revoke all on function public.guest_order_request(text,text,text) from public, anon, authenticated;
grant execute on function public.guest_order_request(text,text,text) to service_role;

do $$
begin
 if to_regprocedure('public.handle_new_user()') is not null then
  revoke all on function public.handle_new_user() from public, anon, authenticated;
 end if;
 if to_regprocedure('public.notify_request_created()') is not null then
  revoke all on function public.notify_request_created() from public, anon, authenticated;
 end if;
end;
$$;

do $$
declare
 v_trigger record;
begin
 select tgfoid,pg_get_triggerdef(oid) as definition
 into v_trigger
 from pg_trigger
 where tgrelid='public.orders'::regclass
   and tgname='orders_restore_stock_on_cancel'
   and not tgisinternal;

 if found then
  if v_trigger.tgfoid<>to_regprocedure('public.restore_stock_on_order_cancel()')
     or v_trigger.definition not ilike '%before update of status on public.orders%'
     or v_trigger.definition not ilike '%for each row execute function public.restore_stock_on_order_cancel()%' then
   raise exception 'Unexpected orders_restore_stock_on_cancel trigger; migration stopped for manual review';
  end if;
 else
  create trigger orders_restore_stock_on_cancel
   before update of status on public.orders
   for each row execute function public.restore_stock_on_order_cancel();
 end if;
end;
$$;

commit;
