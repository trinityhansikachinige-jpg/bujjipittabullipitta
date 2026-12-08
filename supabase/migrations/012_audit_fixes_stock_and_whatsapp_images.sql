-- Migration 012: Final Audit Fixes — No Default Stock, Storage Policies & WhatsApp Product Images (apply after 011)
-- Additive and idempotent:
--   1. Removes any fixed products.stock column default so admins must explicitly select stock (no default stock value, without altering existing stock)
--   2. Ensures storage buckets ('product-images', 'upi-qr') and RLS storage policies exist cleanly
--   3. Enhances public.whatsapp_order_snapshot(uuid) to include primary_image_url, full items array
--      (with each item's product_image_url), and formatted IST order date & time

begin;

do $$
begin
 if to_regclass('public.whatsapp_notifications') is null
    or not exists(
     select 1 from information_schema.columns
     where table_schema='public' and table_name='products' and column_name='delivery_charge'
    )
    or not exists(
     select 1 from information_schema.columns
     where table_schema='public' and table_name='order_items' and column_name='delivery_charge'
    ) then
  raise exception 'Apply migration 011 before 012';
 end if;
end;
$$;

-- Admins must explicitly select stock (there must be no default stock value); existing product stock counts remain untouched.
alter table public.products
 alter column stock drop default;

-- Ensure Storage buckets & permissions are present and correctly configured.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values
 ('product-images','product-images',true,5242880,array['image/jpeg','image/png','image/webp']),
 ('upi-qr','upi-qr',true,5242880,array['image/jpeg','image/png','image/webp'])
on conflict(id) do update
set public=excluded.public,
    file_size_limit=excluded.file_size_limit,
    allowed_mime_types=excluded.allowed_mime_types;

drop policy if exists product_image_public_read on storage.objects;
create policy product_image_public_read on storage.objects
 for select to anon,authenticated
 using(bucket_id='product-images');

drop policy if exists product_image_admin_insert on storage.objects;
create policy product_image_admin_insert on storage.objects
 for insert to authenticated
 with check(bucket_id='product-images' and public.is_admin());

drop policy if exists product_image_admin_update on storage.objects;
create policy product_image_admin_update on storage.objects
 for update to authenticated
 using(bucket_id='product-images' and public.is_admin())
 with check(bucket_id='product-images' and public.is_admin());

drop policy if exists product_image_admin_delete on storage.objects;
create policy product_image_admin_delete on storage.objects
 for delete to authenticated
 using(bucket_id='product-images' and public.is_admin());

drop policy if exists upi_qr_public_read on storage.objects;
create policy upi_qr_public_read on storage.objects
 for select to anon,authenticated
 using(bucket_id='upi-qr');

drop policy if exists upi_qr_admin_insert on storage.objects;
create policy upi_qr_admin_insert on storage.objects
 for insert to authenticated
 with check(bucket_id='upi-qr' and public.is_admin());

drop policy if exists upi_qr_admin_update on storage.objects;
create policy upi_qr_admin_update on storage.objects
 for update to authenticated
 using(bucket_id='upi-qr' and public.is_admin())
 with check(bucket_id='upi-qr' and public.is_admin());

drop policy if exists upi_qr_admin_delete on storage.objects;
create policy upi_qr_admin_delete on storage.objects
 for delete to authenticated
 using(bucket_id='upi-qr' and public.is_admin());

-- Include ordered product image URLs, itemized details, and IST date/time in WhatsApp snapshots.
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

commit;