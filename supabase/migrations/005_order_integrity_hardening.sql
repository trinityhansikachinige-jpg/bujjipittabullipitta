-- SUPERSEDED FOR THE CONFIRMED LIVE SCHEMA — DO NOT APPLY.
-- This historical proposal depends on stock/restoration columns absent from
-- the confirmed live schema. Migration 007 is the replacement checkout
-- proposal and intentionally does not implement inventory.

-- 005_order_integrity_hardening.sql
-- REVIEW ONLY. NOT APPLIED. Do not run until the read-only diagnostics in
-- supabase/diagnostics/ have been reviewed and the production schema is
-- confirmed to match migration 004 (or 004 has been applied after review).
--
-- What this does (additive / replace-in-place; no table drops, no data deletes):
--   1. Adds nullable column public.orders.stock_restored_at.
--   2. Replaces public.place_order(jsonb) with a hardened version:
--        - fixed Home Delivery fee of 50 (server-authoritative)
--        - per-product quantity limit of 20 per order (all sizes combined)
--        - strict validation of product ids / quantities / sizes
--        - size must match one of the product's sizes when the product has sizes;
--          products with no sizes ignore any submitted size (stored as NULL)
--        - advisory lock per idempotency key so concurrent duplicate
--          submissions cannot both create an order or both deduct stock
--        - stock is checked under row lock and deducted exactly once per
--          product per order
--   3. Adds a trigger that returns stock to inventory exactly once when an
--      order changes to 'cancelled' (admin approval of a cancellation request,
--      or an admin setting the status to cancelled). Guarded by
--      orders.stock_restored_at so it can never restore twice.
--      A cancelled order cannot be reopened (stock would become inconsistent).
--
-- Existing orders cancelled BEFORE this migration are NOT retroactively restored.

begin;

do $$
begin
 if to_regprocedure('public.place_order(jsonb)') is null then
  raise exception 'public.place_order(jsonb) not found; apply/reconcile migration 004 first';
 end if;
 if to_regclass('public.orders') is null or to_regclass('public.products') is null or to_regclass('public.order_items') is null then
  raise exception 'Required tables are missing; migration stopped without changes';
 end if;
 if not exists(select 1 from information_schema.columns where table_schema='public' and table_name='orders' and column_name='idempotency_key')
    or not exists(select 1 from information_schema.columns where table_schema='public' and table_name='orders' and column_name='delivery_state') then
  raise exception 'orders.idempotency_key / delivery_state missing; apply migration 004 first';
 end if;
 if not exists(select 1 from information_schema.columns where table_schema='public' and table_name='products' and column_name='stock')
    or not exists(select 1 from information_schema.columns where table_schema='public' and table_name='products' and column_name='sizes') then
  raise exception 'products.stock / sizes missing; apply migration 004 first';
 end if;
 if exists(
  select 1
  from pg_constraint c
  join pg_attribute a on a.attrelid=c.conrelid and a.attnum=any(c.conkey) and a.attname='payment_method'
  where c.conrelid='public.orders'::regclass and c.contype='c'
    and (position('cash_on_delivery' in pg_get_constraintdef(c.oid))=0
         or position('''upi''' in pg_get_constraintdef(c.oid))=0)
 ) then
  raise exception 'orders.payment_method check does not allow cash_on_delivery and upi; apply migration 004 first';
 end if;
 if not exists(
  select 1 from pg_enum e join pg_type t on t.oid=e.enumtypid
  join pg_namespace n on n.oid=t.typnamespace
  where n.nspname='public' and t.typname='order_status' and e.enumlabel='cancelled'
 ) then
  raise exception 'order_status enum with value cancelled not found; migration stopped';
 end if;
end;
$$;

alter table public.orders
 add column if not exists stock_restored_at timestamptz;

create or replace function public.place_order(p_customer jsonb)
returns jsonb
language plpgsql
security definer
set search_path=public
as $$
declare
 v_order public.orders%rowtype;
 v_item jsonb;
 v_group record;
 v_product public.products%rowtype;
 v_subtotal numeric(12,2):=0;
 v_fee constant numeric(12,2):=50;
 v_max_qty constant int:=20;
 v_qty int;
 v_size text;
 v_customer_id uuid:=auth.uid();
 v_name text:=nullif(trim(p_customer->>'customer_name'),'');
 v_phone text:=nullif(regexp_replace(coalesce(p_customer->>'customer_phone',''),'\D','','g'),'');
 v_items jsonb:=p_customer->'items';
 v_payment_method text:=coalesce(p_customer->>'payment_method','cash_on_delivery');
 v_idempotency_key text:=nullif(trim(p_customer->>'idempotency_key'),'');
 v_settings public.store_settings%rowtype;
begin
 if p_customer is null or jsonb_typeof(p_customer) is distinct from 'object' then
  raise exception 'Invalid order request';
 end if;

 if v_idempotency_key is not null then
  if length(v_idempotency_key)>100 then
   raise exception 'Invalid order request';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('place_order:'||v_idempotency_key,0));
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

 -- Strict per-line validation before anything is locked or changed.
 for v_item in select * from jsonb_array_elements(v_items) loop
  if jsonb_typeof(v_item) is distinct from 'object' then
   raise exception 'Cart is empty or invalid';
  end if;
  if coalesce(v_item->>'product_id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
   raise exception 'A selected product is unavailable';
  end if;
  if coalesce(v_item->>'quantity','') !~ '^[0-9]{1,4}$' then
   raise exception 'Invalid item quantity';
  end if;
  v_qty:=(v_item->>'quantity')::int;
  if v_qty<1 or v_qty>v_max_qty then
   raise exception 'You can order at most % of any one product',v_max_qty;
  end if;
  if length(coalesce(v_item->>'size',''))>30 then
   raise exception 'Invalid size';
  end if;
 end loop;

 -- Lock each product once (stable order), check stock, deduct exactly once.
 for v_group in
  select (item->>'product_id')::uuid as pid, sum((item->>'quantity')::int)::int as qty
  from jsonb_array_elements(v_items) as items(item)
  group by 1
  order by 1
 loop
  if v_group.qty>v_max_qty then
   raise exception 'You can order at most % of any one product',v_max_qty;
  end if;
  select * into v_product
  from public.products
  where id=v_group.pid and active=true
  for update;
  if not found then
   raise exception 'A selected product is unavailable';
  end if;
  if v_product.price<=0 then
   raise exception 'Product price is not configured for %',v_product.name;
  end if;
  if v_group.qty>v_product.stock then
   raise exception 'Requested quantity is unavailable for %',v_product.name;
  end if;
  v_subtotal:=v_subtotal+(v_product.price*v_group.qty);
  update public.products
  set stock=stock-v_group.qty,updated_at=now()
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
  v_size:=nullif(trim(coalesce(v_item->>'size','')),'');
  if coalesce(cardinality(v_product.sizes),0)>0 then
   if v_size is null then
    raise exception 'Please select a size for %',v_product.name;
   end if;
   select s into v_size
   from unnest(v_product.sizes) as u(s)
   where lower(trim(s))=lower(v_size)
   limit 1;
   if v_size is null then
    raise exception 'The selected size is not available for %',v_product.name;
   end if;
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

create or replace function public.restore_stock_on_order_cancel()
returns trigger
language plpgsql
security definer
set search_path=public
as $$
declare
 v_row record;
begin
 if old.status='cancelled' and new.status is distinct from 'cancelled' then
  raise exception 'A cancelled order cannot be reopened. Place a new order instead.';
 end if;
 if new.status='cancelled' and old.status is distinct from 'cancelled' and old.stock_restored_at is null then
  for v_row in
   select product_id, sum(quantity)::int as qty
   from public.order_items
   where order_id=new.id and product_id is not null
   group by product_id
   order by product_id
  loop
   update public.products
   set stock=stock+v_row.qty,updated_at=now()
   where id=v_row.product_id;
  end loop;
  new.stock_restored_at:=now();
 end if;
 return new;
end;
$$;
revoke all on function public.restore_stock_on_order_cancel() from public;

drop trigger if exists orders_restore_stock_on_cancel on public.orders;
create trigger orders_restore_stock_on_cancel
 before update of status on public.orders
 for each row execute function public.restore_stock_on_order_cancel();

commit;
