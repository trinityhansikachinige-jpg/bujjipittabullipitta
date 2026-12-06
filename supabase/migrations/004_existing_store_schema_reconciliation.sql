-- SUPERSEDED FOR THE CONFIRMED LIVE SCHEMA — DO NOT APPLY.
-- This historical proposal adds inventory/age/delivery-state columns that do
-- not exist in the confirmed live schema. Migration 007 is the replacement
-- checkout proposal; it intentionally does not create inventory columns.
--
-- REVIEW ONLY: additive reconciliation for the existing store schema.
-- Do not run `supabase db push` until the unapplied 001-003 migration history
-- has been reconciled; the standard runner will attempt those files first.
-- If stock is missing, existing products receive zero stock because actual
-- inventory cannot be inferred. The owner must set verified quantities before
-- products are purchasable.

begin;

do $$
declare
 v_table text;
 v_shipping_nullable boolean;
 v_shipping_fk boolean;
begin
 foreach v_table in array array[
  'products',
  'orders',
  'shipping_methods',
  'store_settings',
  'order_items',
  'order_events',
  'upi_payments',
  'guest_order_sessions',
  'admin_notifications'
 ] loop
  if to_regclass(format('public.%I',v_table)) is null then
   raise exception 'Required existing table public.% is missing; migration stopped without changes',v_table;
  end if;
 end loop;

 if to_regprocedure('public.is_admin()') is null
    or to_regprocedure('public.place_order(jsonb)') is null
    or to_regprocedure('public.guest_order_after_otp(text,text,text)') is null
    or to_regprocedure('public.guest_order_request(text,text,text)') is null
    or to_regprocedure('public.submit_upi_payment(uuid,text)') is null
    or to_regprocedure('public.submit_guest_upi_payment(text,text)') is null
    or to_regprocedure('public.review_upi_payment(uuid,text,text)') is null then
  raise exception 'Expected existing store/payment functions are missing; migration stopped for manual review';
 end if;

 select is_nullable='YES'
 into v_shipping_nullable
 from information_schema.columns
 where table_schema='public'
   and table_name='orders'
   and column_name='shipping_method_id';

 if v_shipping_nullable is distinct from true then
  raise exception 'orders.shipping_method_id must remain nullable for Home Delivery; no foreign key or column change was made';
 end if;

 select exists(
  select 1
  from pg_constraint fk
  join pg_attribute a
    on a.attrelid=fk.conrelid
   and a.attname='shipping_method_id'
   and a.attnum=any(fk.conkey)
  where fk.conrelid='public.orders'::regclass
    and fk.confrelid='public.shipping_methods'::regclass
    and fk.contype='f'
    and array_length(fk.conkey,1)=1
    and fk.confdeltype='n'
 ) into v_shipping_fk;

 if not v_shipping_fk then
  raise exception 'Expected orders.shipping_method_id foreign key with ON DELETE SET NULL is missing; migration stopped for manual review';
 end if;
end;
$$;

alter table public.products
 add column if not exists stock integer not null default 0;

alter table public.products
 add column if not exists age_group text;

alter table public.orders
 add column if not exists delivery_state text;

alter table public.orders
 add column if not exists idempotency_key text;

do $$
declare
 v_constraint record;
 v_normalized text;
 v_payment_method_attnum smallint;
 v_has_stock_check boolean;
 v_has_payment_check boolean;
begin
 select exists(
  select 1
  from pg_constraint c
  where c.conrelid='public.products'::regclass
    and c.contype='c'
    and pg_get_constraintdef(c.oid) ~* 'stock[[:space:]]*>=[[:space:]]*0'
 ) into v_has_stock_check;

 if not v_has_stock_check then
  alter table public.products
   add constraint products_stock_nonnegative check (stock >= 0) not valid;
 end if;

 for v_constraint in
  select c.conname
  from pg_constraint c
  where c.conrelid='public.products'::regclass
    and c.contype='c'
    and pg_get_constraintdef(c.oid) ~* 'stock[[:space:]]*>=[[:space:]]*0'
    and not c.convalidated
 loop
  execute format('alter table public.products validate constraint %I',v_constraint.conname);
 end loop;

 select a.attnum
 into v_payment_method_attnum
 from pg_attribute a
 where a.attrelid='public.orders'::regclass
   and a.attname='payment_method'
   and not a.attisdropped;

 if v_payment_method_attnum is null then
  raise exception 'orders.payment_method is missing; migration stopped';
 end if;

 v_has_payment_check:=false;
 for v_constraint in
  select c.conname, pg_get_expr(c.conbin,c.conrelid) as expression
  from pg_constraint c
  where c.conrelid='public.orders'::regclass
    and c.contype='c'
    and v_payment_method_attnum=any(c.conkey)
 loop
  v_normalized:=lower(v_constraint.expression);
  v_normalized:=replace(v_normalized,'::text[]','');
  v_normalized:=replace(v_normalized,'::text','');
  v_normalized:=regexp_replace(v_normalized,'[[:space:]()''"]','','g');

  if v_normalized='payment_method=anyarray[cash_on_delivery,pay_at_store,upi_qr]' then
   execute format('alter table public.orders drop constraint %I',v_constraint.conname);
  elsif v_normalized='payment_method=anyarray[cash_on_delivery,pay_at_store,upi,upi_qr]' then
   v_has_payment_check:=true;
  else
   raise exception 'Unexpected check constraint % on orders.payment_method; migration stopped for manual review',v_constraint.conname;
  end if;
 end loop;

 if not v_has_payment_check then
  alter table public.orders
   add constraint orders_payment_method_check
   check (payment_method in ('cash_on_delivery','pay_at_store','upi','upi_qr')) not valid;
 end if;

 for v_constraint in
  select c.conname
  from pg_constraint c
  where c.conrelid='public.orders'::regclass
    and c.contype='c'
    and v_payment_method_attnum=any(c.conkey)
    and not c.convalidated
 loop
  execute format('alter table public.orders validate constraint %I',v_constraint.conname);
 end loop;
end;
$$;

create unique index if not exists orders_idempotency_key_idx
 on public.orders(idempotency_key)
 where idempotency_key is not null;

do $$
declare
 v_policy record;
 v_qual text;
 v_normalized text;
begin
 select p.permissive,p.roles,p.cmd,p.qual
 into v_policy
 from pg_policies p
 where p.schemaname='public'
   and p.tablename='products'
   and p.policyname='products_public_read';

 if found then
  if v_policy.permissive<>'PERMISSIVE'
     or v_policy.cmd<>'SELECT'
     or not ('anon'::name=any(v_policy.roles))
     or not ('authenticated'::name=any(v_policy.roles)) then
   raise exception 'Unexpected products_public_read policy roles or command; migration stopped for manual review';
  end if;

  v_qual:=lower(coalesce(v_policy.qual,''));
  v_normalized:=regexp_replace(v_qual,'[[:space:]()''"]','','g');
  if v_normalized not in (
    'activeoris_admin',
    'activeorpublic.is_admin',
    'activeandstock>0oris_admin',
    'activeandstock>0orpublic.is_admin'
  ) then
   raise exception 'Unexpected products_public_read definition; migration stopped for manual review';
  end if;

  drop policy products_public_read on public.products;
 end if;

 create policy products_public_read on public.products
  for select to anon,authenticated
  using((active and stock>0) or public.is_admin());
end;
$$;

create or replace function public.place_order(p_customer jsonb)
returns jsonb
language plpgsql
security definer
set search_path=public
as $$
declare
 v_order public.orders%rowtype;
 v_item jsonb;
 v_product public.products%rowtype;
 v_subtotal numeric(12,2):=0;
 v_fee numeric(12,2):=50;
 v_qty int;
 v_customer_id uuid:=auth.uid();
 v_name text:=nullif(trim(p_customer->>'customer_name'),'');
 v_phone text:=nullif(regexp_replace(coalesce(p_customer->>'customer_phone',''),'\D','','g'),'');
 v_items jsonb:=p_customer->'items';
 v_payment_method text:=coalesce(p_customer->>'payment_method','cash_on_delivery');
 v_idempotency_key text:=nullif(trim(p_customer->>'idempotency_key'),'');
 v_settings public.store_settings%rowtype;
begin
 if v_idempotency_key is not null then
  select * into v_order from public.orders where idempotency_key=v_idempotency_key;
  if found then
   return jsonb_build_object('id',v_order.id,'order_reference',v_order.order_reference,'status',v_order.status,'subtotal',v_order.subtotal,'delivery_fee',v_order.delivery_fee,'total',v_order.total,'payment_method',v_order.payment_method,'duplicate',true);
  end if;
 end if;

 if v_name is null or length(v_name)>100 or v_phone is null or length(v_phone)<10 or length(v_phone)>15 then
  raise exception 'Valid customer name and phone are required';
 end if;
 if length(v_phone)=10 then v_phone:='91'||v_phone; end if;
 if v_payment_method not in ('cash_on_delivery','pay_at_store','upi','upi_qr') then
  raise exception 'Invalid payment method';
 end if;
 if v_payment_method in ('upi','upi_qr') then
  select * into v_settings from public.store_settings where id=1;
  if not found or nullif(trim(v_settings.upi_id),'') is null then
   raise exception 'UPI payment is not configured';
  end if;
  if v_payment_method='upi_qr'
     and (not v_settings.qr_payments_enabled or nullif(trim(v_settings.upi_qr_image_url),'') is null) then
   raise exception 'QR payment is not configured';
  end if;
 end if;

 if v_items is null or jsonb_typeof(v_items) is distinct from 'array' then
  raise exception 'Cart is empty or invalid';
 end if;
 if jsonb_array_length(v_items)=0 or jsonb_array_length(v_items)>50 then
  raise exception 'Cart is empty or invalid';
 end if;
 if coalesce(trim(p_customer->>'delivery_address'),'')=''
    or coalesce(trim(p_customer->>'delivery_city'),'')=''
    or coalesce(trim(p_customer->>'delivery_state'),'')=''
    or coalesce(trim(p_customer->>'delivery_pincode'),'')='' then
  raise exception 'Complete delivery address is required';
 end if;

 for v_item in
  select jsonb_build_object(
   'product_id',item->>'product_id',
   'quantity',sum((item->>'quantity')::int)
  )
  from jsonb_array_elements(v_items) as items(item)
  group by item->>'product_id'
  order by item->>'product_id'
 loop
  v_qty:=(v_item->>'quantity')::int;
  if v_qty is null or v_qty<1 then
   raise exception 'Invalid item quantity';
  end if;
  select * into v_product
  from public.products
  where id=(v_item->>'product_id')::uuid and active=true
  for update;
  if not found then
   raise exception 'A selected product is unavailable';
  end if;
  if v_product.price<=0 then
   raise exception 'Product price is not configured for %',v_product.name;
  end if;
  if v_qty>v_product.stock then
   raise exception 'Requested quantity is unavailable for %',v_product.name;
  end if;
  v_subtotal:=v_subtotal+(v_product.price*v_qty);
  update public.products
  set stock=stock-v_qty,updated_at=now()
  where id=v_product.id;
 end loop;

 insert into public.orders(
  customer_id,customer_name,customer_phone,customer_email,
  delivery_address,delivery_city,delivery_state,delivery_pincode,
  shipping_method_id,shipping_method_name,payment_method,customer_notes,
  subtotal,delivery_fee,total,idempotency_key
 )
 values(
  v_customer_id,v_name,v_phone,nullif(p_customer->>'customer_email',''),
  nullif(p_customer->>'delivery_address',''),nullif(p_customer->>'delivery_city',''),
  nullif(p_customer->>'delivery_state',''),nullif(p_customer->>'delivery_pincode',''),
  null,'Home Delivery',v_payment_method,nullif(p_customer->>'customer_notes',''),
  v_subtotal,v_fee,v_subtotal+v_fee,v_idempotency_key
 )
 returning * into v_order;

 for v_item in select * from jsonb_array_elements(v_items) loop
  select * into v_product from public.products where id=(v_item->>'product_id')::uuid;
  v_qty:=(v_item->>'quantity')::int;
  insert into public.order_items(
   order_id,product_id,product_name,product_image_url,size,quantity,unit_price,line_total
  )
  values(
   v_order.id,v_product.id,v_product.name,v_product.image_url,
   nullif(v_item->>'size',''),v_qty,v_product.price,v_product.price*v_qty
  );
 end loop;

 insert into public.order_events(order_id,status,note,created_by)
 values(v_order.id,'pending','Order placed',v_customer_id);
 insert into public.admin_notifications(kind,title,body,related_order_id)
 values('new_order','New order received',v_order.order_reference||' · '||v_name||' · ₹'||v_order.total,v_order.id);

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
set search_path=public
as $$
declare
 v_order public.orders%rowtype;
 v_payment_id uuid;
 v_utr text:=upper(trim(p_utr));
begin
 if auth.uid() is null then
  raise exception 'Customer sign-in required';
 end if;
 if length(v_utr)<6 or length(v_utr)>50 or v_utr !~ '^[A-Z0-9][A-Z0-9-]*$' then
  raise exception 'Enter a valid UTR or UPI transaction reference';
 end if;
 select * into v_order
 from public.orders
 where id=p_order_id and customer_id=auth.uid() and payment_method in ('upi','upi_qr');
 if not found then
  raise exception 'UPI payment does not belong to this customer';
 end if;
 if exists(select 1 from public.upi_payments where order_id=p_order_id) then
  raise exception 'A UTR has already been submitted';
 end if;
 if exists(select 1 from public.upi_payments where utr=v_utr) then
  raise exception 'This UTR has already been submitted';
 end if;
 insert into public.upi_payments(order_id,utr,status,submitted_by)
 values(p_order_id,v_utr,'pending_verification',auth.uid())
 returning id into v_payment_id;
 insert into public.admin_notifications(kind,title,body,related_order_id)
 values('upi_payment_pending','UPI payment pending verification','Review UTR '||v_utr||' for order '||v_order.order_reference,v_order.id);
 return v_payment_id;
end;
$$;
revoke all on function public.submit_upi_payment(uuid,text) from public;
grant execute on function public.submit_upi_payment(uuid,text) to authenticated;

create or replace function public.submit_guest_upi_payment(p_token_hash text,p_utr text)
returns uuid
language plpgsql
security definer
set search_path=public
as $$
declare
 s public.guest_order_sessions%rowtype;
 v_order public.orders%rowtype;
 v_payment_id uuid;
 v_utr text:=upper(trim(p_utr));
begin
 if length(v_utr)<6 or length(v_utr)>50 or v_utr !~ '^[A-Z0-9][A-Z0-9-]*$' then
  raise exception 'Enter a valid UTR or UPI transaction reference';
 end if;
 select * into s
 from public.guest_order_sessions
 where token_hash=p_token_hash and expires_at>now();
 if not found then
  raise exception 'Guest verification expired';
 end if;
 select * into v_order
 from public.orders
 where id=s.order_id and customer_id is null and payment_method in ('upi','upi_qr');
 if not found then
  raise exception 'UPI payment does not belong to this guest order';
 end if;
 if exists(select 1 from public.upi_payments where order_id=v_order.id) then
  raise exception 'A UTR has already been submitted';
 end if;
 if exists(select 1 from public.upi_payments where utr=v_utr) then
  raise exception 'This UTR has already been submitted';
 end if;
 insert into public.upi_payments(order_id,utr,status,submitted_by)
 values(v_order.id,v_utr,'pending_verification',null)
 returning id into v_payment_id;
 insert into public.admin_notifications(kind,title,body,related_order_id)
 values('upi_payment_pending','UPI payment pending verification','Review UTR '||v_utr||' for order '||v_order.order_reference,v_order.id);
 return v_payment_id;
end;
$$;
revoke all on function public.submit_guest_upi_payment(text,text) from public;
revoke execute on function public.submit_guest_upi_payment(text,text) from anon,authenticated;
grant execute on function public.submit_guest_upi_payment(text,text) to service_role;

revoke all on function public.guest_order_after_otp(text,text,text) from public;
revoke execute on function public.guest_order_after_otp(text,text,text) from anon,authenticated;
grant execute on function public.guest_order_after_otp(text,text,text) to service_role;

revoke all on function public.guest_order_request(text,text,text) from public;
revoke execute on function public.guest_order_request(text,text,text) from anon,authenticated;
grant execute on function public.guest_order_request(text,text,text) to service_role;

commit;
