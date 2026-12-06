-- SUPERSEDED FOR THE CONFIRMED LIVE SCHEMA — DO NOT APPLY.
-- This historical function reads/decrements products.stock, which does not
-- exist in the live project. See migration 007 for the replacement proposal.

create or replace function public.place_order(p_customer jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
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
 if v_name is null or length(v_name)>100 or v_phone is null or length(v_phone)<10 or length(v_phone)>15 then raise exception 'Valid customer name and phone are required'; end if;
 if length(v_phone)=10 then v_phone:='91'||v_phone; end if;
 if v_payment_method not in ('cash_on_delivery','pay_at_store','upi','upi_qr') then raise exception 'Invalid payment method'; end if;
 if v_payment_method='upi' or v_payment_method='upi_qr' then
  select * into v_settings from public.store_settings where id=1;
  if not found or nullif(trim(v_settings.upi_id),'') is null then raise exception 'UPI payment is not configured'; end if;
  if v_payment_method='upi_qr' and (not v_settings.qr_payments_enabled or nullif(trim(v_settings.upi_qr_image_url),'') is null) then raise exception 'QR payment is not configured'; end if;
 end if;
 if v_items is null or jsonb_typeof(v_items) is distinct from 'array' then raise exception 'Cart is empty or invalid'; end if;
 if jsonb_array_length(v_items)=0 or jsonb_array_length(v_items)>50 then raise exception 'Cart is empty or invalid'; end if;
 if coalesce(trim(p_customer->>'delivery_address'),'')='' or
    coalesce(trim(p_customer->>'delivery_city'),'')='' or
    coalesce(trim(p_customer->>'delivery_state'),'')='' or
    coalesce(trim(p_customer->>'delivery_pincode'),'')='' then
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
  if v_qty is null or v_qty<1 then raise exception 'Invalid item quantity'; end if;
  select * into v_product from public.products where id=(v_item->>'product_id')::uuid and active=true for update;
  if not found then raise exception 'A selected product is unavailable'; end if;
  if v_product.price<=0 then raise exception 'Product price is not configured for %',v_product.name; end if;
  if v_qty>v_product.stock then raise exception 'Requested quantity is unavailable for %',v_product.name; end if;
  v_subtotal:=v_subtotal+(v_product.price*v_qty);
 end loop;
 insert into public.orders(customer_id,customer_name,customer_phone,customer_email,delivery_address,delivery_city,delivery_state,delivery_pincode,shipping_method_id,shipping_method_name,payment_method,customer_notes,subtotal,delivery_fee,total,idempotency_key)
 values(v_customer_id,v_name,v_phone,nullif(p_customer->>'customer_email',''),nullif(p_customer->>'delivery_address',''),nullif(p_customer->>'delivery_city',''),nullif(p_customer->>'delivery_state',''),nullif(p_customer->>'delivery_pincode',''),null,'Home Delivery',v_payment_method,nullif(p_customer->>'customer_notes',''),v_subtotal,v_fee,v_subtotal+v_fee,v_idempotency_key)
 returning * into v_order;
 for v_item in select * from jsonb_array_elements(v_items) loop
  select * into v_product from public.products where id=(v_item->>'product_id')::uuid;
  v_qty:=(v_item->>'quantity')::int;
  insert into public.order_items(order_id,product_id,product_name,product_image_url,size,quantity,unit_price,line_total)
  values(v_order.id,v_product.id,v_product.name,v_product.image_url,nullif(v_item->>'size',''),v_qty,v_product.price,v_product.price*v_qty);
  update public.products set stock=stock-v_qty,updated_at=now() where id=v_product.id;
 end loop;
 insert into public.order_events(order_id,status,note,created_by) values(v_order.id,'pending','Order placed',v_customer_id);
 insert into public.admin_notifications(kind,title,body,related_order_id) values('new_order','New order received',v_order.order_reference||' · '||v_name||' · ₹'||v_order.total,v_order.id);
 return jsonb_build_object('id',v_order.id,'order_reference',v_order.order_reference,'status',v_order.status,'subtotal',v_order.subtotal,'delivery_fee',v_order.delivery_fee,'total',v_order.total,'payment_method',v_order.payment_method);
end;
$$;
revoke all on function public.place_order(jsonb) from public;
grant execute on function public.place_order(jsonb) to anon,authenticated;
