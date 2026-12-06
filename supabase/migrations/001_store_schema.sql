-- BASELINE ONLY — do not apply to an existing production Supabase project.
-- This file creates a complete schema and is retained for reference/testing.
-- Bulli Pitta Bujji Pitta: standalone store schema
create extension if not exists pgcrypto;

create type public.app_role as enum ('customer','admin');
create type public.order_status as enum ('pending','confirmed','packed','shipped','delivered','cancelled');
create type public.request_status as enum ('pending','approved','rejected');
create type public.payment_status as enum ('pending_verification','verified','rejected');

create table public.profiles (
 id uuid primary key references auth.users(id) on delete cascade,
 full_name text,
 phone text,
 role public.app_role not null default 'customer',
 created_at timestamptz not null default now()
);
create table public.categories (
 id uuid primary key default gen_random_uuid(),
 name text not null,
 slug text not null unique,
 department text not null check(department in ('women','men','kids')),
 tagline text,
 description text,
 image_url text,
 sort_order int not null default 0,
 active boolean not null default true,
 created_at timestamptz not null default now()
);
create table public.products (
 id uuid primary key default gen_random_uuid(),
 name text not null,
 slug text not null unique,
 department text not null check(department in ('women','men','kids')),
 category_id uuid references public.categories(id) on delete set null,
 category text,
 description text,
 fabric_care text,
 price numeric(12,2) not null check(price >= 0),
 compare_at_price numeric(12,2) check(compare_at_price is null or compare_at_price>=0),
 sizes text[] not null default '{}',
 image_url text,
 featured boolean not null default false,
 active boolean not null default true,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);
create table public.product_images (
 id uuid primary key default gen_random_uuid(),
 product_id uuid not null references public.products(id) on delete cascade,
 url text not null,
 sort_order int not null default 0,
 created_at timestamptz not null default now()
);
create table public.shipping_methods (
 id uuid primary key default gen_random_uuid(),
 name text not null,
 description text,
 price numeric(12,2) not null default 0 check(price >= 0),
 free_above numeric(12,2) check(free_above is null or free_above>=0),
 requires_address boolean not null default true,
 active boolean not null default true,
 sort_order int not null default 0,
 created_at timestamptz not null default now()
);
create table public.store_settings (
 id integer primary key default 1 check(id=1),
 store_name text not null default 'Bulli Pitta Bujji Pitta',
 whatsapp_number text,
 contact_email text,
 store_address text,
 upi_id text,
 upi_payee_name text,
 upi_qr_image_url text,
 qr_payments_enabled boolean not null default false,
 offer_enabled boolean not null default false,
 offer_threshold numeric(12,2) not null default 0 check(offer_threshold >= 0),
 offer_text text,
 admin_notification_email text,
 updated_at timestamptz not null default now()
);
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  order_reference text not null unique default ('BP-'||to_char(now(),'YYYY')||'-'||upper(substr(encode(gen_random_bytes(12),'hex'),1,12))),
  customer_id uuid references public.profiles(id) on delete set null,
  customer_name text not null,
  customer_phone text not null,
  customer_email text,
  delivery_address text,
  delivery_city text,
  delivery_pincode text,
  shipping_method_id uuid references public.shipping_methods(id) on delete set null,
  shipping_method_name text not null,
  payment_method text not null check(payment_method in ('cash_on_delivery','pay_at_store','upi_qr')),
  customer_notes text,
  tracking_number text,
  carrier text,
  estimated_delivery date,
  status public.order_status not null default 'pending',
  subtotal numeric(12,2) not null check(subtotal>=0),
  delivery_fee numeric(12,2) not null check(delivery_fee>=0),
  total numeric(12,2) not null check(total>=0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index orders_customer_created_idx on public.orders(customer_id,created_at desc);
create index orders_phone_idx on public.orders(customer_phone);
create table public.order_items (
 id uuid primary key default gen_random_uuid(),
 order_id uuid not null references public.orders(id) on delete cascade,
 product_id uuid references public.products(id) on delete set null,
 product_name text not null,
 product_image_url text,
 size text,
 quantity integer not null check(quantity >= 1),
 unit_price numeric(12,2) not null check(unit_price >= 0),
 line_total numeric(12,2) not null check(line_total >= 0)
);
create table public.order_events (
 id uuid primary key default gen_random_uuid(),
 order_id uuid not null references public.orders(id) on delete cascade,
 status public.order_status not null,
 note text,
 created_by uuid references auth.users(id) on delete set null,
 created_at timestamptz not null default now()
);
create table public.upi_payments (
 id uuid primary key default gen_random_uuid(),
 order_id uuid not null unique references public.orders(id) on delete cascade,
 utr text not null,
 status public.payment_status not null default 'pending_verification',
 submitted_by uuid references auth.users(id) on delete set null,
 submitted_at timestamptz not null default now(),
 reviewed_by uuid references auth.users(id) on delete set null,
 reviewed_at timestamptz,
 admin_note text,
 constraint upi_payments_utr_format check(length(trim(utr)) between 6 and 50 and utr ~ '^[A-Za-z0-9][A-Za-z0-9-]*$')
);
create unique index upi_payments_unique_utr on public.upi_payments(utr);
create table public.guest_order_sessions (
 id uuid primary key default gen_random_uuid(),
 order_id uuid not null references public.orders(id) on delete cascade,
 token_hash text not null unique,
 expires_at timestamptz not null,
 created_at timestamptz not null default now()
);
create table public.cancellation_requests (
 id uuid primary key default gen_random_uuid(),
 order_id uuid not null references public.orders(id) on delete cascade,
 customer_id uuid references public.profiles(id) on delete set null,
 reason text not null,
 status public.request_status not null default 'pending',
 admin_note text,
 reviewed_by uuid references auth.users(id),
 reviewed_at timestamptz,
 created_at timestamptz not null default now()
);
create table public.exchange_requests (
 id uuid primary key default gen_random_uuid(),
 order_id uuid not null references public.orders(id) on delete cascade,
 customer_id uuid references public.profiles(id) on delete set null,
 reason text not null,
 status public.request_status not null default 'pending',
 admin_note text,
 reviewed_by uuid references auth.users(id),
 reviewed_at timestamptz,
 created_at timestamptz not null default now()
);
create table public.contact_messages (
 id uuid primary key default gen_random_uuid(),
 name text not null,
 email text,
 phone text,
 message text not null,
 created_at timestamptz not null default now()
);
create table public.admin_notifications (
 id uuid primary key default gen_random_uuid(),
 kind text not null,
 title text not null,
 body text not null,
 related_order_id uuid references public.orders(id) on delete cascade,
 sent_at timestamptz,
 created_at timestamptz not null default now()
);

create or replace function public.is_admin() returns boolean language sql stable security definer set search_path=public as $$
 select exists(select 1 from public.profiles where id=auth.uid() and role='admin');
$$;
revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to anon,authenticated;

create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path=public as $$
 begin
  insert into public.profiles(id,full_name,phone,role)
  values(new.id,coalesce(new.raw_user_meta_data->>'full_name',''),new.raw_user_meta_data->>'phone','customer')
  on conflict(id) do nothing;
  return new;
 end;
$$;
create trigger on_auth_user_created after insert on auth.users for each row execute procedure public.handle_new_user();

-- Trusted checkout transaction for guest or authenticated customer.
create or replace function public.place_order(p_customer jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare
 v_order public.orders%rowtype;
 v_item jsonb;
 v_product public.products%rowtype;
 v_shipping public.shipping_methods%rowtype;
 v_subtotal numeric(12,2):=0;
 v_fee numeric(12,2):=0;
 v_qty int;
 v_customer_id uuid:=auth.uid();
 v_name text:=nullif(trim(p_customer->>'customer_name'),'');
 v_phone text:=nullif(regexp_replace(coalesce(p_customer->>'customer_phone',''),'\D','','g'),'');
 v_items jsonb:=p_customer->'items';
 v_payment_method text:=coalesce(p_customer->>'payment_method','cash_on_delivery');
 v_settings public.store_settings%rowtype;
begin
 if v_name is null or length(v_name)>100 or v_phone is null or length(v_phone)<10 or length(v_phone)>15 then raise exception 'Valid customer name and phone are required'; end if;
 if length(v_phone)=10 then v_phone:='91'||v_phone; end if;
 if v_payment_method not in ('cash_on_delivery','pay_at_store','upi_qr') then raise exception 'Invalid payment method'; end if;
 if v_payment_method='upi_qr' then
  select * into v_settings from public.store_settings where id=1;
  if not found or not v_settings.qr_payments_enabled or nullif(trim(v_settings.upi_id),'') is null or nullif(trim(v_settings.upi_qr_image_url),'') is null then raise exception 'UPI QR payments are not configured'; end if;
 end if;
 if coalesce(jsonb_typeof(v_items),'')<>'array' then raise exception 'Cart is empty or invalid'; end if;
 if jsonb_array_length(v_items)=0 or jsonb_array_length(v_items)>50 then raise exception 'Cart is empty or invalid'; end if;
 select * into v_shipping from public.shipping_methods where id=(p_customer->>'shipping_method_id')::uuid and active=true;
 if not found then raise exception 'Selected delivery method is unavailable'; end if;
 if v_shipping.requires_address and (coalesce(trim(p_customer->>'delivery_address'),'')='' or coalesce(trim(p_customer->>'delivery_city'),'')='' or coalesce(trim(p_customer->>'delivery_pincode'),'')='') then raise exception 'Delivery address is required'; end if;
 for v_item in select * from jsonb_array_elements(v_items) loop
   v_qty:= (v_item->>'quantity')::int;
   if v_qty<1 then raise exception 'Invalid item quantity'; end if;
   select * into v_product from public.products where id=(v_item->>'product_id')::uuid and active=true;
   if not found then raise exception 'A selected product is unavailable'; end if;
   v_subtotal:=v_subtotal+(v_product.price*v_qty);
 end loop;
 v_fee:=case when v_shipping.free_above is not null and v_shipping.free_above>0 and v_subtotal>=v_shipping.free_above then 0 else v_shipping.price end;
 insert into public.orders(customer_id,customer_name,customer_phone,customer_email,delivery_address,delivery_city,delivery_pincode,shipping_method_id,shipping_method_name,payment_method,customer_notes,subtotal,delivery_fee,total)
 values(v_customer_id,v_name,v_phone,nullif(p_customer->>'customer_email',''),nullif(p_customer->>'delivery_address',''),nullif(p_customer->>'delivery_city',''),nullif(p_customer->>'delivery_pincode',''),v_shipping.id,v_shipping.name,v_payment_method,nullif(p_customer->>'customer_notes',''),v_subtotal,v_fee,v_subtotal+v_fee)
 returning * into v_order;
 for v_item in select * from jsonb_array_elements(v_items) loop
   select * into v_product from public.products where id=(v_item->>'product_id')::uuid;
   v_qty:=(v_item->>'quantity')::int;
   insert into public.order_items(order_id,product_id,product_name,product_image_url,size,quantity,unit_price,line_total)
   values(v_order.id,v_product.id,v_product.name,v_product.image_url,nullif(v_item->>'size',''),v_qty,v_product.price,v_product.price*v_qty);
 end loop;
 insert into public.order_events(order_id,status,note,created_by) values(v_order.id,'pending','Order placed',v_customer_id);
 insert into public.admin_notifications(kind,title,body,related_order_id) values('new_order','New order received',v_order.order_reference||' · '||v_name||' · ₹'||v_order.total,v_order.id);
 return jsonb_build_object('id',v_order.id,'order_reference',v_order.order_reference,'status',v_order.status,'subtotal',v_order.subtotal,'delivery_fee',v_order.delivery_fee,'total',v_order.total,'payment_method',v_order.payment_method);
end;
$$;
revoke all on function public.place_order(jsonb) from public;
grant execute on function public.place_order(jsonb) to anon,authenticated;

-- Service-role only: fetch guest order after OTP verification and mint short-lived request session.
create or replace function public.guest_order_after_otp(p_reference text,p_phone text,p_session_token_hash text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare o public.orders%rowtype;
begin
 select * into o
 from public.orders
 where order_reference = p_reference
 and customer_phone = case
   when length(regexp_replace(coalesce(p_phone,''), '\D', '', 'g')) = 10
   then '91' || regexp_replace(coalesce(p_phone,''), '\D', '', 'g')
   else regexp_replace(coalesce(p_phone,''), '\D', '', 'g')
 end
 and customer_id is null;
 if not found then raise exception 'Order not found'; end if;
 insert into public.guest_order_sessions(order_id,token_hash,expires_at) values(o.id,p_session_token_hash,now()+interval '20 minutes');
 return jsonb_build_object('id',o.id,'order_reference',o.order_reference,'status',o.status,'total',o.total,'created_at',o.created_at,'customer_name',o.customer_name,'tracking_number',o.tracking_number,'carrier',o.carrier,'estimated_delivery',o.estimated_delivery,'payment_method',o.payment_method);
end; $$;
revoke all on function public.guest_order_after_otp(text,text,text) from public;
grant execute on function public.guest_order_after_otp(text,text,text) to service_role;

create or replace function public.guest_order_request(p_token_hash text,p_kind text,p_reason text)
returns uuid language plpgsql security definer set search_path=public as $$
declare s public.guest_order_sessions%rowtype; o public.orders%rowtype; new_id uuid;
begin
 select * into s from public.guest_order_sessions where token_hash=p_token_hash and expires_at>now();
 if not found then raise exception 'Guest verification expired'; end if;
 select * into o from public.orders where id=s.order_id;
 if length(trim(p_reason))<4 or length(p_reason)>1000 then raise exception 'Please provide a valid reason'; end if;
 if p_kind='cancellation' then
  if o.status not in ('pending','confirmed','packed') then raise exception 'This order can no longer be cancelled'; end if;
  if exists(select 1 from public.cancellation_requests where order_id=o.id and status='pending') then raise exception 'A cancellation request is already pending'; end if;
  insert into public.cancellation_requests(order_id,reason) values(s.order_id,trim(p_reason)) returning id into new_id;
 elsif p_kind='exchange' then
  if o.status<>'delivered' then raise exception 'Exchange requests are available after delivery'; end if;
  if exists(select 1 from public.exchange_requests where order_id=o.id and status='pending') then raise exception 'An exchange request is already pending'; end if;
  insert into public.exchange_requests(order_id,reason) values(s.order_id,trim(p_reason)) returning id into new_id;
 else raise exception 'Invalid request type'; end if;
 return new_id;
end; $$;
revoke all on function public.guest_order_request(text,text,text) from public;
grant execute on function public.guest_order_request(text,text,text) to service_role;

create or replace function public.submit_upi_payment(p_order_id uuid,p_utr text)
returns uuid language plpgsql security definer set search_path=public as $$
declare v_order public.orders%rowtype; v_payment_id uuid; v_utr text:=upper(trim(p_utr));
begin
 if auth.uid() is null then raise exception 'Customer sign-in required'; end if;
 if length(v_utr)<6 or length(v_utr)>50 or v_utr !~ '^[A-Z0-9][A-Z0-9-]*$' then raise exception 'Enter a valid UTR or UPI transaction reference (6-50 letters, numbers or hyphens)'; end if;
 select * into v_order from public.orders where id=p_order_id and customer_id=auth.uid() and payment_method='upi_qr';
 if not found then raise exception 'UPI payment does not belong to this customer'; end if;
 if exists(select 1 from public.upi_payments where order_id=p_order_id) then raise exception 'A UTR has already been submitted for this order'; end if;
 if exists(select 1 from public.upi_payments where utr=v_utr) then raise exception 'This UTR has already been submitted'; end if;
 insert into public.upi_payments(order_id,utr,status,submitted_by)
 values(p_order_id,v_utr,'pending_verification',auth.uid()) returning id into v_payment_id;
 insert into public.admin_notifications(kind,title,body,related_order_id)
 values('upi_payment_pending','UPI payment pending verification','Review UTR '||v_utr||' for order '||v_order.order_reference,v_order.id);
 return v_payment_id;
end; $$;
revoke all on function public.submit_upi_payment(uuid,text) from public;
grant execute on function public.submit_upi_payment(uuid,text) to authenticated;

create or replace function public.submit_guest_upi_payment(p_token_hash text,p_utr text)
returns uuid language plpgsql security definer set search_path=public as $$
declare s public.guest_order_sessions%rowtype; v_order public.orders%rowtype; v_payment_id uuid; v_utr text:=upper(trim(p_utr));
begin
 if length(v_utr)<6 or length(v_utr)>50 or v_utr !~ '^[A-Z0-9][A-Z0-9-]*$' then raise exception 'Enter a valid UTR or UPI transaction reference (6-50 letters, numbers or hyphens)'; end if;
 select * into s from public.guest_order_sessions where token_hash=p_token_hash and expires_at>now();
 if not found then raise exception 'Guest verification expired'; end if;
 select * into v_order from public.orders where id=s.order_id and customer_id is null and payment_method='upi_qr';
 if not found then raise exception 'UPI payment does not belong to this guest order'; end if;
 if exists(select 1 from public.upi_payments where order_id=v_order.id) then raise exception 'A UTR has already been submitted for this order'; end if;
 if exists(select 1 from public.upi_payments where utr=v_utr) then raise exception 'This UTR has already been submitted'; end if;
 insert into public.upi_payments(order_id,utr,status,submitted_by)
 values(v_order.id,v_utr,'pending_verification',null) returning id into v_payment_id;
 insert into public.admin_notifications(kind,title,body,related_order_id)
 values('upi_payment_pending','UPI payment pending verification','Review UTR '||v_utr||' for order '||v_order.order_reference,v_order.id);
 return v_payment_id;
end; $$;
revoke all on function public.submit_guest_upi_payment(text,text) from public;
grant execute on function public.submit_guest_upi_payment(text,text) to service_role;

create or replace function public.review_upi_payment(p_payment_id uuid,p_status text,p_admin_note text default '')
returns void language plpgsql security definer set search_path=public as $$
declare v_status public.payment_status;
begin
 if not public.is_admin() then raise exception 'Administrator access required'; end if;
 if p_status='verified' then v_status:='verified'; elsif p_status='rejected' then v_status:='rejected'; else raise exception 'Invalid payment status'; end if;
 update public.upi_payments
 set status=v_status,reviewed_by=auth.uid(),reviewed_at=now(),admin_note=nullif(trim(p_admin_note),'')
 where id=p_payment_id and status='pending_verification';
 if not found then raise exception 'Payment is no longer pending verification'; end if;
end; $$;
revoke all on function public.review_upi_payment(uuid,text,text) from public;
grant execute on function public.review_upi_payment(uuid,text,text) to authenticated;

create or replace function public.review_cancellation_request(p_request_id uuid,p_approved boolean,p_admin_note text default '')
returns void language plpgsql security definer set search_path=public as $$
declare r public.cancellation_requests%rowtype;
begin
 if not public.is_admin() then raise exception 'Administrator access required'; end if;
 select * into r from public.cancellation_requests where id=p_request_id for update;
 if not found or r.status<>'pending' then raise exception 'Request is no longer pending'; end if;
 update public.cancellation_requests set status=case when p_approved then 'approved'::public.request_status else 'rejected'::public.request_status end,admin_note=p_admin_note,reviewed_by=auth.uid(),reviewed_at=now() where id=p_request_id;
 if p_approved then
  update public.orders set status='cancelled',updated_at=now() where id=r.order_id and status in ('pending','confirmed','packed');
  if not found then raise exception 'This order can no longer be cancelled'; end if;
  insert into public.order_events(order_id,status,note,created_by) values(r.order_id,'cancelled','Cancellation approved by administrator',auth.uid());
 end if;
end; $$;
revoke all on function public.review_cancellation_request(uuid,boolean,text) from public;
grant execute on function public.review_cancellation_request(uuid,boolean,text) to authenticated;

create or replace function public.review_exchange_request(p_request_id uuid,p_approved boolean,p_admin_note text default '')
returns void language plpgsql security definer set search_path=public as $$
begin
 if not public.is_admin() then raise exception 'Administrator access required'; end if;
 update public.exchange_requests set status=case when p_approved then 'approved'::public.request_status else 'rejected'::public.request_status end,admin_note=p_admin_note,reviewed_by=auth.uid(),reviewed_at=now()
 where id=p_request_id and status='pending';
 if not found then raise exception 'Request is no longer pending'; end if;
end; $$;
revoke all on function public.review_exchange_request(uuid,boolean,text) from public;
grant execute on function public.review_exchange_request(uuid,boolean,text) to authenticated;

create unique index cancellation_one_pending_per_order on public.cancellation_requests(order_id) where status='pending';
create unique index exchange_one_pending_per_order on public.exchange_requests(order_id) where status='pending';

-- RLS
alter table public.profiles enable row level security;
alter table public.categories enable row level security;
alter table public.products enable row level security;
alter table public.product_images enable row level security;
alter table public.shipping_methods enable row level security;
alter table public.store_settings enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.order_events enable row level security;
alter table public.upi_payments enable row level security;
alter table public.guest_order_sessions enable row level security;
alter table public.cancellation_requests enable row level security;
alter table public.exchange_requests enable row level security;
alter table public.contact_messages enable row level security;
alter table public.admin_notifications enable row level security;

create policy profiles_select_self_admin on public.profiles for select to authenticated using(id=auth.uid() or public.is_admin());
create policy profiles_update_self on public.profiles for update to authenticated using(id=auth.uid()) with check(id=auth.uid() and role='customer');
create policy categories_public_read on public.categories for select to anon,authenticated using(active or public.is_admin());
create policy categories_admin_all on public.categories for all to authenticated using(public.is_admin()) with check(public.is_admin());
create policy products_public_read on public.products for select to anon,authenticated using(active or public.is_admin());
create policy products_admin_all on public.products for all to authenticated using(public.is_admin()) with check(public.is_admin());
create policy product_images_public_read on public.product_images for select to anon,authenticated using(true);
create policy product_images_admin_all on public.product_images for all to authenticated using(public.is_admin()) with check(public.is_admin());
create policy shipping_public_read on public.shipping_methods for select to anon,authenticated using(active or public.is_admin());
create policy shipping_admin_all on public.shipping_methods for all to authenticated using(public.is_admin()) with check(public.is_admin());
create policy settings_admin_all on public.store_settings for all to authenticated using(public.is_admin()) with check(public.is_admin());
create or replace view public.storefront_settings with (security_barrier=true) as
 select id,store_name,whatsapp_number,contact_email,store_address,upi_id,upi_payee_name,upi_qr_image_url,qr_payments_enabled,offer_enabled,offer_threshold,offer_text
 from public.store_settings;
grant select on public.storefront_settings to anon,authenticated;
create policy orders_customer_select on public.orders for select to authenticated using(customer_id=auth.uid() or public.is_admin());
create policy orders_admin_update on public.orders for update to authenticated using(public.is_admin()) with check(public.is_admin());
create policy order_items_owner_admin_select on public.order_items for select to authenticated using(exists(select 1 from public.orders o where o.id=order_id and (o.customer_id=auth.uid() or public.is_admin())));
create policy order_events_owner_admin_select on public.order_events for select to authenticated using(exists(select 1 from public.orders o where o.id=order_id and (o.customer_id=auth.uid() or public.is_admin())));
create policy order_events_admin_insert on public.order_events for insert to authenticated with check(public.is_admin());
create policy upi_payments_owner_admin_select on public.upi_payments for select to authenticated using(public.is_admin() or exists(select 1 from public.orders o where o.id=order_id and o.customer_id=auth.uid()));
create policy cancellation_owner_select on public.cancellation_requests for select to authenticated using(customer_id=auth.uid() or exists(select 1 from public.orders o where o.id=order_id and o.customer_id=auth.uid()) or public.is_admin());
create policy cancellation_owner_insert on public.cancellation_requests for insert to authenticated with check((customer_id is null or customer_id=auth.uid()) and exists(select 1 from public.orders o where o.id=order_id and o.customer_id=auth.uid() and o.status in ('pending','confirmed','packed')));
create policy cancellation_admin_update on public.cancellation_requests for update to authenticated using(public.is_admin()) with check(public.is_admin());
create policy exchange_owner_select on public.exchange_requests for select to authenticated using(customer_id=auth.uid() or exists(select 1 from public.orders o where o.id=order_id and o.customer_id=auth.uid()) or public.is_admin());
create policy exchange_owner_insert on public.exchange_requests for insert to authenticated with check((customer_id is null or customer_id=auth.uid()) and exists(select 1 from public.orders o where o.id=order_id and o.customer_id=auth.uid() and o.status='delivered'));
create policy exchange_admin_update on public.exchange_requests for update to authenticated using(public.is_admin()) with check(public.is_admin());
create policy contact_public_insert on public.contact_messages for insert to anon,authenticated with check(length(trim(name))>0 and length(trim(message))>0);
create policy contact_admin_select on public.contact_messages for select to authenticated using(public.is_admin());
create policy notifications_admin_only on public.admin_notifications for all to authenticated using(public.is_admin()) with check(public.is_admin());

-- Bucket: public product image reads; writes are admin-only.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('product-images','product-images',true,5242880,array['image/jpeg','image/png','image/webp'])
on conflict(id) do nothing;
create policy product_image_public_read on storage.objects for select to anon,authenticated using(bucket_id='product-images');
create policy product_image_admin_insert on storage.objects for insert to authenticated with check(bucket_id='product-images' and public.is_admin());
create policy product_image_admin_update on storage.objects for update to authenticated using(bucket_id='product-images' and public.is_admin()) with check(bucket_id='product-images' and public.is_admin());
create policy product_image_admin_delete on storage.objects for delete to authenticated using(bucket_id='product-images' and public.is_admin());

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('upi-qr','upi-qr',true,5242880,array['image/jpeg','image/png','image/webp'])
on conflict(id) do nothing;
create policy upi_qr_public_read on storage.objects for select to anon,authenticated using(bucket_id='upi-qr');
create policy upi_qr_admin_insert on storage.objects for insert to authenticated with check(bucket_id='upi-qr' and public.is_admin());
create policy upi_qr_admin_update on storage.objects for update to authenticated using(bucket_id='upi-qr' and public.is_admin()) with check(bucket_id='upi-qr' and public.is_admin());
create policy upi_qr_admin_delete on storage.objects for delete to authenticated using(bucket_id='upi-qr' and public.is_admin());

-- Notify administrators for customer-submitted requests, including authenticated requests.
create or replace function public.notify_request_created() returns trigger language plpgsql security definer set search_path=public as $$
begin
 insert into public.admin_notifications(kind,title,body,related_order_id)
 values(case when tg_table_name='cancellation_requests' then 'cancellation_request' else 'exchange_request' end,
        'New customer request', 'A customer submitted a request for order '||new.order_id::text, new.order_id);
 return new;
end; $$;
create trigger cancellation_notify after insert on public.cancellation_requests for each row execute procedure public.notify_request_created();
create trigger exchange_notify after insert on public.exchange_requests for each row execute procedure public.notify_request_created();

-- Security-definer functions are intentionally not exposed to anonymous browser SQL calls.


-- Explicit API grants; row-level security remains the enforcement boundary.
grant usage on schema public to anon, authenticated;
grant select on public.categories, public.products, public.product_images, public.shipping_methods, public.storefront_settings to anon, authenticated;
grant select, insert, update, delete on public.categories, public.products, public.product_images, public.shipping_methods to authenticated;
grant select on public.profiles, public.orders, public.order_items, public.order_events, public.upi_payments, public.cancellation_requests, public.exchange_requests, public.contact_messages, public.admin_notifications to authenticated;
grant update on public.profiles, public.orders to authenticated;
grant insert, update on public.cancellation_requests, public.exchange_requests to authenticated;
grant insert on public.contact_messages to anon, authenticated;
grant update on public.admin_notifications to authenticated;
grant all on public.store_settings to authenticated;
grant insert on public.order_events to authenticated;
