-- REVIEW ONLY. NOT APPLIED.
-- Reconciles the existing public.place_order(jsonb) RPC to the confirmed live
-- schema. It adds only the idempotency key required for retry protection and
-- never reads or writes inventory/age columns.
-- Obtain explicit owner approval and inspect every precondition before running.

begin;

do $$
declare
 v_required record;
 v_table text;
 v_shipping_nullable boolean;
 v_payment_attnum smallint;
 v_payment_constraint record;
 v_payment_constraint_count integer:=0;
 v_payment_constraint_shape text;
begin
 if to_regprocedure('public.place_order(jsonb)') is null then
  raise exception 'Existing public.place_order(jsonb) is missing; stop for manual review';
 end if;

 for v_required in
  select * from (values
   ('products','id'),('products','name'),('products','price'),('products','active'),
   ('products','sizes'),('products','image_url'),
   ('orders','id'),('orders','order_reference'),('orders','customer_id'),
   ('orders','customer_name'),('orders','customer_phone'),('orders','customer_email'),
   ('orders','delivery_address'),('orders','delivery_city'),('orders','delivery_pincode'),
   ('orders','shipping_method_id'),('orders','shipping_method_name'),
   ('orders','payment_method'),('orders','customer_notes'),('orders','status'),
   ('orders','subtotal'),('orders','delivery_fee'),('orders','total'),
   ('order_items','order_id'),('order_items','product_id'),('order_items','product_name'),
   ('order_items','product_image_url'),('order_items','size'),('order_items','quantity'),
   ('order_items','unit_price'),('order_items','line_total'),
   ('order_events','order_id'),('order_events','status'),('order_events','note'),('order_events','created_by'),
   ('admin_notifications','kind'),('admin_notifications','title'),('admin_notifications','body'),
   ('admin_notifications','related_order_id'),
   ('store_settings','id'),('store_settings','upi_id'),('store_settings','upi_qr_image_url'),
   ('store_settings','qr_payments_enabled')
  ) as required(table_name,column_name)
 loop
  if not exists(
   select 1 from information_schema.columns
   where table_schema='public'
     and table_name=v_required.table_name
     and column_name=v_required.column_name
  ) then
   raise exception 'Required live column public.%.% is missing; migration stopped without changes',
    v_required.table_name,v_required.column_name;
  end if;
 end loop;

 if exists(
  select 1 from information_schema.columns
  where table_schema='public' and table_name='orders'
    and column_name in ('id','order_reference')
    and column_default is null
 ) then
  raise exception 'orders.id and orders.order_reference must have server-side defaults; migration stopped for manual review';
 end if;

 foreach v_table in array array[
  'order_events','admin_notifications','store_settings','upi_payments'
 ] loop
  if to_regclass(format('public.%I',v_table)) is null then
   raise exception 'Required existing table public.% is missing; migration stopped without changes',v_table;
  end if;
 end loop;

 select is_nullable='YES'
 into v_shipping_nullable
 from information_schema.columns
 where table_schema='public'
   and table_name='orders'
   and column_name='shipping_method_id';

 if v_shipping_nullable is distinct from true then
  raise exception 'orders.shipping_method_id must be nullable to save fixed-fee Home Delivery without a fabricated UUID';
 end if;

 if exists(
  select 1 from public.orders
  where payment_method not in ('cash_on_delivery','pay_at_store','upi','upi_qr')
 ) then
  raise exception 'Unexpected existing payment_method value; migration stopped for manual review';
 end if;

 select attnum into v_payment_attnum
 from pg_attribute
 where attrelid='public.orders'::regclass
   and attname='payment_method'
   and not attisdropped;

 for v_payment_constraint in
  select conname,pg_get_expr(conbin,conrelid) as expression
  from pg_constraint
  where conrelid='public.orders'::regclass
    and contype='c'
    and v_payment_attnum=any(conkey)
 loop
  v_payment_constraint_count:=v_payment_constraint_count+1;
  if v_payment_constraint_count>1 then
   raise exception 'Multiple payment_method constraints found; migration stopped for manual review';
  end if;

  v_payment_constraint_shape:=lower(v_payment_constraint.expression);
  v_payment_constraint_shape:=replace(v_payment_constraint_shape,'::text[]','');
  v_payment_constraint_shape:=replace(v_payment_constraint_shape,'::text','');
  v_payment_constraint_shape:=regexp_replace(v_payment_constraint_shape,'[[:space:]()''"]','','g');

  if v_payment_constraint_shape='payment_method=anyarray[cash_on_delivery,pay_at_store,upi_qr]' then
   execute format('alter table public.orders drop constraint %I',v_payment_constraint.conname);
  elsif v_payment_constraint_shape<>'payment_method=anyarray[cash_on_delivery,pay_at_store,upi,upi_qr]' then
   raise exception 'Unexpected payment_method constraint; migration stopped for manual review';
  end if;
 end loop;

 if v_payment_constraint_count=0 or
    v_payment_constraint_shape='payment_method=anyarray[cash_on_delivery,pay_at_store,upi_qr]' then
  alter table public.orders
   add constraint orders_payment_method_check
   check(payment_method in ('cash_on_delivery','pay_at_store','upi','upi_qr')) not valid;
  alter table public.orders validate constraint orders_payment_method_check;
 end if;
end;
$$;

alter table public.orders
 add column if not exists idempotency_key text;

create unique index if not exists orders_checkout_idempotency_key_uq
 on public.orders(idempotency_key)
 where idempotency_key is not null;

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
 v_qty integer;
 v_seen_products integer:=0;
 v_expected_products integer;
 v_customer_id uuid:=auth.uid();
 v_name text;
 v_phone text;
 v_items jsonb;
 v_payment_method text;
 v_idempotency_key text;
 v_delivery_address text;
 v_settings public.store_settings%rowtype;
begin
 if p_customer is null or jsonb_typeof(p_customer) is distinct from 'object' then
  raise exception 'Invalid order request';
 end if;

 v_name:=nullif(trim(p_customer->>'customer_name'),'');
 v_phone:=nullif(regexp_replace(coalesce(p_customer->>'customer_phone',''),'\D','','g'),'');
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

 if v_name is null or length(v_name)>100 or v_phone is null
    or length(v_phone)<10 or length(v_phone)>15 then
  raise exception 'Valid customer name and phone are required';
 end if;
 if length(v_phone)=10 then
  v_phone:='91'||v_phone;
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
 if p_customer->>'delivery_pincode' !~ '^[0-9]{6}$' then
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
  if v_qty<1 or v_qty>20 then
   raise exception 'You can order at most 20 of any one product';
  end if;
  if length(coalesce(v_item->>'size',''))>30 then
   raise exception 'Invalid product size';
  end if;
 end loop;

 select count(distinct item->>'product_id')::integer
 into v_expected_products
 from jsonb_array_elements(v_items) as items(item);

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
  if v_qty>20 then
   raise exception 'You can order at most 20 of any one product';
  end if;
  if v_product.price<=0 then
   raise exception 'Product price is not configured for %',v_product.name;
  end if;
  v_subtotal:=v_subtotal+(v_product.price*v_qty);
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
  else
   v_size:=null;
  end if;
 end loop;

 v_delivery_address:=concat_ws(
  E'\n',
  nullif(trim(p_customer->>'delivery_address'),''),
  'State: '||trim(p_customer->>'delivery_state')
 );

 insert into public.orders(
  customer_id,customer_name,customer_phone,customer_email,
  delivery_address,delivery_city,delivery_pincode,
  shipping_method_id,shipping_method_name,payment_method,customer_notes,status,
  subtotal,delivery_fee,total,idempotency_key
 )
 values(
  v_customer_id,v_name,v_phone,nullif(trim(p_customer->>'customer_email'),''),
  v_delivery_address,trim(p_customer->>'delivery_city'),
  trim(p_customer->>'delivery_pincode'),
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

commit;
