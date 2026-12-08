-- Migration 010: Product management updates (apply after 008 and 009)
-- Additive and idempotent:
--   1. Adds products.age_options (text[] not null default '{}') for Kids age options (1 Year .. 15 Years)
--   2. Removes fixed default stock from products.stock without modifying existing stock values
--   3. Preserves products_slug_key uniqueness (frontend generates unique internal slugs + 23505 retry)
--   4. Adds order_items.age (text) and updates place_order(jsonb) to validate & persist selected age
--   5. Updates admin_notification_order_details(uuid) to include selected age in notification item lines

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
  where table_schema='public' and table_name='orders' and column_name='idempotency_key'
 ) then
  raise exception 'Apply migration 008 before 010';
 end if;
end;
$$;

alter table public.products
 add column if not exists age_options text[] not null default '{}';

-- Remove fixed default stock; Admin must explicitly select stock for new products without touching existing rows.
alter table public.products
 alter column stock drop default;

alter table public.order_items
 add column if not exists age text;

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
  if length(coalesce(v_item->>'age',''))>30 then
   raise exception 'Invalid product age';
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
   order_id,product_id,product_name,product_image_url,size,age,quantity,unit_price,line_total
  )
  values(
   v_order.id,v_product.id,v_product.name,v_product.image_url,
   v_size,v_age,v_qty,v_product.price,v_product.price*v_qty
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
     ||' x '||i.quantity||' @ Rs.'||i.unit_price,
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
