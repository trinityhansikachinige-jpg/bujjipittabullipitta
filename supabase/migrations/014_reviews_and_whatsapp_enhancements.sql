-- Migration 014: Product Reviews, Star Ratings & Owner WhatsApp Reliability (apply after 013)
-- Additive and idempotent:
--   1. Creates public.product_reviews with unique (product_id, customer_id), sanitization trigger,
--      and RLS enforcing public read of approved reviews + verified buyer write/manage ownership
--   2. Adds server-side completed-purchase verification RPCs:
--      eligible_completed_order_for_review, can_customer_review_product, submit_product_review,
--      update_product_review, delete_product_review, and get_product_rating_summaries
--   3. Enhances public.whatsapp_notifications for owner cancellation alerts ('admin_order_cancelled'),
--      honest Meta API acceptance vs webhook delivery tracking ('accepted', 'delivered', 'read', 'failed'),
--      API response logging, and cancellation reason enrichment in whatsapp_order_snapshot(uuid)
--   4. Preserves all existing products, stock rules, orders, categories, delivery charges, and storage objects

begin;

do $$
begin
 if to_regclass('public.products') is null
    or to_regclass('public.profiles') is null
    or to_regclass('public.orders') is null
    or to_regclass('public.order_items') is null
    or to_regclass('public.upi_payments') is null
    or to_regclass('public.whatsapp_notifications') is null
    or to_regprocedure('public.whatsapp_order_snapshot(uuid)') is null then
  raise exception 'Apply migrations 008 through 013 before 014';
 end if;
end;
$$;

-- 1. Product Reviews table, uniqueness, sanitization & RLS
create table if not exists public.product_reviews (
 id uuid primary key default gen_random_uuid(),
 product_id uuid not null references public.products(id) on delete cascade,
 customer_id uuid not null references public.profiles(id) on delete cascade,
 order_id uuid references public.orders(id) on delete set null,
 reviewer_name text not null default 'Verified Customer',
 rating smallint not null check (rating between 1 and 5),
 review_text text not null check (length(trim(review_text)) between 3 and 2000),
 approved boolean not null default true,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 constraint product_reviews_product_customer_uq unique (product_id, customer_id)
);

create index if not exists product_reviews_product_created_idx
 on public.product_reviews(product_id, created_at desc);
create index if not exists product_reviews_customer_idx
 on public.product_reviews(customer_id);

-- Server-side completed-purchase check: only customers with a delivered order for the product
-- (and without a rejected UPI payment) are eligible to review that product.
create or replace function public.eligible_completed_order_for_review(
 p_customer_id uuid,
 p_product_id uuid
)
returns uuid
language plpgsql
stable
security definer
set search_path=public,pg_temp
as $$
declare
 v_caller uuid:=auth.uid();
 v_order_id uuid;
begin
 if p_customer_id is null or p_product_id is null then
  return null;
 end if;
 if v_caller is distinct from p_customer_id and not public.is_admin() then
  return null;
 end if;

 select o.id into v_order_id
 from public.orders o
 join public.order_items oi on oi.order_id=o.id
 where o.customer_id=p_customer_id
   and oi.product_id=p_product_id
   and o.status::text='delivered'
   and not exists(
    select 1 from public.upi_payments up
    where up.order_id=o.id and up.status::text='rejected'
   )
 order by o.created_at desc
 limit 1;

 return v_order_id;
end;
$$;
revoke all on function public.eligible_completed_order_for_review(uuid,uuid) from public;
grant execute on function public.eligible_completed_order_for_review(uuid,uuid) to authenticated;

create or replace function public.sanitize_product_review()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_clean_text text;
 v_clean_name text;
 v_profile_name text;
 v_order_id uuid;
begin
 v_clean_text:=regexp_replace(coalesce(new.review_text,''),'<[^>]*>','','g');
 v_clean_text:=regexp_replace(v_clean_text,'[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]','','g');
 v_clean_text:=trim(regexp_replace(v_clean_text,'[[:space:]]+',' ','g'));
 if length(v_clean_text)<3 or length(v_clean_text)>2000 then
  raise exception 'Review must be between 3 and 2000 characters';
 end if;
 if new.rating is null or new.rating<1 or new.rating>5 then
  raise exception 'Rating must be between 1 and 5 stars';
 end if;

 new.review_text:=v_clean_text;
 new.updated_at:=now();

 if not public.is_admin() then
  if new.customer_id is distinct from auth.uid() then
   raise exception 'You can only submit reviews for your own account';
  end if;
  v_order_id:=public.eligible_completed_order_for_review(auth.uid(),new.product_id);
  if v_order_id is null then
   raise exception 'Only customers with a delivered purchase of this product can write a review';
  end if;
  if tg_op='INSERT' then
   new.order_id:=v_order_id;
   new.approved:=true;
  else
   new.order_id:=old.order_id;
   new.approved:=old.approved;
  end if;
 end if;

 select nullif(trim(p.full_name),'') into v_profile_name
 from public.profiles p where p.id=new.customer_id;

 if not public.is_admin() then
  v_clean_name:=regexp_replace(coalesce(v_profile_name,'Verified Buyer'),'<[^>]*>','','g');
 else
  v_clean_name:=regexp_replace(coalesce(nullif(trim(new.reviewer_name),''),v_profile_name,'Verified Buyer'),'<[^>]*>','','g');
 end if;
 v_clean_name:=trim(regexp_replace(v_clean_name,'[[:space:]]+',' ','g'));
 new.reviewer_name:=left(coalesce(nullif(v_clean_name,''),'Verified Buyer'),80);

 return new;
end;
$$;
revoke all on function public.sanitize_product_review() from public, anon, authenticated;

drop trigger if exists product_reviews_sanitize on public.product_reviews;
create trigger product_reviews_sanitize
 before insert or update on public.product_reviews
 for each row execute function public.sanitize_product_review();

alter table public.product_reviews enable row level security;
revoke all on table public.product_reviews from public, anon, authenticated;
grant select on table public.product_reviews to anon, authenticated;
grant insert, update, delete on table public.product_reviews to authenticated;

drop policy if exists product_reviews_public_select on public.product_reviews;
create policy product_reviews_public_select on public.product_reviews
 for select to anon, authenticated
 using(approved=true or customer_id=auth.uid() or public.is_admin());

drop policy if exists product_reviews_owner_insert on public.product_reviews;
create policy product_reviews_owner_insert on public.product_reviews
 for insert to authenticated
 with check(
  customer_id=auth.uid()
  and approved=true
  and public.eligible_completed_order_for_review(auth.uid(),product_id) is not null
 );

drop policy if exists product_reviews_owner_update on public.product_reviews;
create policy product_reviews_owner_update on public.product_reviews
 for update to authenticated
 using(customer_id=auth.uid() and public.eligible_completed_order_for_review(auth.uid(),product_id) is not null)
 with check(customer_id=auth.uid() and public.eligible_completed_order_for_review(auth.uid(),product_id) is not null);

drop policy if exists product_reviews_owner_delete on public.product_reviews;
create policy product_reviews_owner_delete on public.product_reviews
 for delete to authenticated
 using(customer_id=auth.uid() or public.is_admin());

drop policy if exists product_reviews_admin_update on public.product_reviews;
create policy product_reviews_admin_update on public.product_reviews
 for update to authenticated
 using(public.is_admin())
 with check(public.is_admin());

-- Public rating aggregates (no customer PII exposed; reflects approved reviews accurately)
create or replace function public.get_product_rating_summaries()
returns table(
 product_id uuid,
 average_rating numeric(3,2),
 review_count bigint,
 rating_1 bigint,
 rating_2 bigint,
 rating_3 bigint,
 rating_4 bigint,
 rating_5 bigint
)
language sql
stable
security definer
set search_path=public,pg_temp
as $$
 select
  r.product_id,
  round(avg(r.rating)::numeric,2) as average_rating,
  count(*)::bigint as review_count,
  count(*) filter (where r.rating=1)::bigint as rating_1,
  count(*) filter (where r.rating=2)::bigint as rating_2,
  count(*) filter (where r.rating=3)::bigint as rating_3,
  count(*) filter (where r.rating=4)::bigint as rating_4,
  count(*) filter (where r.rating=5)::bigint as rating_5
 from public.product_reviews r
 where r.approved=true
 group by r.product_id;
$$;
revoke all on function public.get_product_rating_summaries() from public;
grant execute on function public.get_product_rating_summaries() to anon, authenticated;

create or replace function public.can_customer_review_product(p_product_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path=public,pg_temp
as $$
declare
 v_customer_id uuid:=auth.uid();
 v_review_id uuid;
 v_order_id uuid;
begin
 if p_product_id is null then
  return jsonb_build_object('eligible',false,'already_reviewed',false,'reason','Invalid product');
 end if;
 if v_customer_id is null then
  return jsonb_build_object(
   'eligible',false,
   'already_reviewed',false,
   'reason','Sign in with an account that completed a purchase of this product to write a review.'
  );
 end if;

 select r.id into v_review_id
 from public.product_reviews r
 where r.product_id=p_product_id and r.customer_id=v_customer_id
 limit 1;
 if v_review_id is not null then
  return jsonb_build_object(
   'eligible',false,
   'already_reviewed',true,
   'review_id',v_review_id,
   'reason','You have already submitted a review for this product.'
  );
 end if;

 v_order_id:=public.eligible_completed_order_for_review(v_customer_id,p_product_id);
 if v_order_id is null then
  return jsonb_build_object(
   'eligible',false,
   'already_reviewed',false,
   'reason','Only customers with a delivered purchase of this product can submit a review.'
  );
 end if;

 return jsonb_build_object(
  'eligible',true,
  'already_reviewed',false,
  'order_id',v_order_id,
  'reason','Verified buyer eligible to review'
 );
end;
$$;
revoke all on function public.can_customer_review_product(uuid) from public;
grant execute on function public.can_customer_review_product(uuid) to anon, authenticated;

create or replace function public.submit_product_review(
 p_product_id uuid,
 p_rating integer,
 p_review_text text
)
returns jsonb
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_customer_id uuid:=auth.uid();
 v_order_id uuid;
 v_reviewer_name text;
 v_row public.product_reviews%rowtype;
begin
 if v_customer_id is null then
  raise exception 'Please sign in to submit a product review';
 end if;
 if p_product_id is null or not exists(select 1 from public.products where id=p_product_id) then
  raise exception 'Product not found';
 end if;
 if p_rating is null or p_rating<1 or p_rating>5 then
  raise exception 'Select a rating between 1 and 5 stars';
 end if;
 if exists(select 1 from public.product_reviews where product_id=p_product_id and customer_id=v_customer_id) then
  raise exception 'You have already reviewed this product';
 end if;

 v_order_id:=public.eligible_completed_order_for_review(v_customer_id,p_product_id);
 if v_order_id is null then
  raise exception 'Only customers with a delivered purchase of this product can submit a review';
 end if;

 select coalesce(
  nullif(trim(p.full_name),''),
  (select nullif(trim(o.customer_name),'') from public.orders o where o.id=v_order_id),
  'Verified Buyer'
 )
 into v_reviewer_name
 from public.profiles p
 where p.id=v_customer_id;

 insert into public.product_reviews(product_id,customer_id,order_id,reviewer_name,rating,review_text,approved)
 values(p_product_id,v_customer_id,v_order_id,coalesce(v_reviewer_name,'Verified Buyer'),p_rating::smallint,p_review_text,true)
 returning * into v_row;

 return jsonb_build_object(
  'id',v_row.id,
  'product_id',v_row.product_id,
  'customer_id',v_row.customer_id,
  'reviewer_name',v_row.reviewer_name,
  'rating',v_row.rating,
  'review_text',v_row.review_text,
  'approved',v_row.approved,
  'created_at',v_row.created_at,
  'updated_at',v_row.updated_at
 );
end;
$$;
revoke all on function public.submit_product_review(uuid,integer,text) from public, anon;
grant execute on function public.submit_product_review(uuid,integer,text) to authenticated;

create or replace function public.update_product_review(
 p_review_id uuid,
 p_rating integer,
 p_review_text text
)
returns jsonb
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_customer_id uuid:=auth.uid();
 v_row public.product_reviews%rowtype;
begin
 if v_customer_id is null then
  raise exception 'Please sign in to update your review';
 end if;
 if p_rating is null or p_rating<1 or p_rating>5 then
  raise exception 'Select a rating between 1 and 5 stars';
 end if;
 select * into v_row from public.product_reviews where id=p_review_id;
 if not found or v_row.customer_id is distinct from v_customer_id then
  raise exception 'Review not found or permission denied';
 end if;
 if not coalesce(v_row.approved,false) then
  raise exception 'This review has been moderated by store administration';
 end if;
 if public.eligible_completed_order_for_review(v_customer_id,v_row.product_id) is null then
  raise exception 'Only verified buyers with a completed order can maintain this review';
 end if;

 update public.product_reviews
 set rating=p_rating::smallint,
     review_text=p_review_text,
     updated_at=now()
 where id=p_review_id and customer_id=v_customer_id
 returning * into v_row;

 return jsonb_build_object(
  'id',v_row.id,
  'product_id',v_row.product_id,
  'customer_id',v_row.customer_id,
  'reviewer_name',v_row.reviewer_name,
  'rating',v_row.rating,
  'review_text',v_row.review_text,
  'approved',v_row.approved,
  'created_at',v_row.created_at,
  'updated_at',v_row.updated_at
 );
end;
$$;
revoke all on function public.update_product_review(uuid,integer,text) from public, anon;
grant execute on function public.update_product_review(uuid,integer,text) to authenticated;

create or replace function public.delete_product_review(p_review_id uuid)
returns boolean
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_customer_id uuid:=auth.uid();
begin
 if v_customer_id is null then
  raise exception 'Please sign in to delete your review';
 end if;
 delete from public.product_reviews
 where id=p_review_id
   and (customer_id=v_customer_id or public.is_admin());
 if not found then
  raise exception 'Review not found or permission denied';
 end if;
 return true;
end;
$$;
revoke all on function public.delete_product_review(uuid) from public, anon;
grant execute on function public.delete_product_review(uuid) to authenticated;

-- 2. WhatsApp Notification Lifecycle Tracking & Owner Cancellation Alerts
do $$
declare v_c record;
begin
 for v_c in
  select conname
  from pg_constraint
  where conrelid='public.whatsapp_notifications'::regclass
    and contype='c'
    and (pg_get_constraintdef(oid) ilike '%event_type%' or pg_get_constraintdef(oid) ilike '%status%')
 loop
  execute format('alter table public.whatsapp_notifications drop constraint %I', v_c.conname);
 end loop;
end;
$$;

alter table public.whatsapp_notifications
 add column if not exists delivery_status text not null default 'queued',
 add column if not exists api_response jsonb,
 add column if not exists accepted_at timestamptz,
 add column if not exists delivered_at timestamptz,
 add column if not exists read_at timestamptz;

alter table public.whatsapp_notifications
 add constraint whatsapp_notifications_event_type_check
 check (event_type in (
  'admin_new_order',
  'admin_order_cancelled',
  'customer_order_confirmation',
  'customer_order_delivered',
  'customer_order_cancelled'
 ));

alter table public.whatsapp_notifications
 add constraint whatsapp_notifications_status_check
 check (status in ('queued','processing','accepted','delivered','read','sent','failed'));

alter table public.whatsapp_notifications
 add constraint whatsapp_notifications_delivery_status_check
 check (delivery_status in ('queued','processing','accepted','delivered','read','failed'));

create index if not exists whatsapp_notifications_provider_msg_idx
 on public.whatsapp_notifications(provider_message_id) where provider_message_id is not null;

-- Update snapshot to include cancellation reason when present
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
 v_cancel_reason text;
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
 select coalesce(
  (select r.reason from public.cancellation_requests r where r.order_id=p_order_id order by r.created_at desc limit 1),
  ''
 ) into v_cancel_reason;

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
        when v_payment.status::text='pending_verification'
        then 'Order Cancelled (UPI UTR '||coalesce(v_payment.utr,'submitted')||' - check refund)'
        else 'Order Cancelled (No verified payment)' end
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
  'cancellation_reason',coalesce(nullif(trim(v_cancel_reason),''),'Cancelled'),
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

-- Enqueue BOTH owner ('admin_order_cancelled') and customer ('customer_order_cancelled') notifications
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

  insert into public.whatsapp_notifications(
   event_type,recipient_role,recipient_phone,order_id,payload,dedupe_key
  )
  values(
   'admin_order_cancelled',
   'admin',
   null,
   new.id,
   v_snap,
   'wa:admin_order_cancelled:'||new.id::text
  )
  on conflict (dedupe_key) do nothing;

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

do $$
declare
 v_trg record;
 v_has_expected boolean:=false;
begin
 for v_trg in
  select t.tgname, pg_get_triggerdef(t.oid) as def
  from pg_trigger t
  where t.tgrelid='public.orders'::regclass
    and not t.tgisinternal
    and t.tgfoid=to_regprocedure('public.notify_whatsapp_order_cancelled()')
 loop
  if v_trg.tgname='orders_notify_whatsapp_cancelled'
     and v_trg.def ilike '%after update of status on public.orders%for each row execute function public.notify_whatsapp_order_cancelled()%' then
   v_has_expected:=true;
  else
   execute format('drop trigger if exists %I on public.orders',v_trg.tgname);
  end if;
 end loop;

 if not v_has_expected then
  drop trigger if exists orders_notify_whatsapp_cancelled on public.orders;
  create trigger orders_notify_whatsapp_cancelled
   after update of status on public.orders
   for each row execute function public.notify_whatsapp_order_cancelled();
 end if;
end;
$$;

drop function if exists public.complete_whatsapp_notification(uuid,boolean,text,text);
create or replace function public.complete_whatsapp_notification(
 p_id uuid,
 p_sent boolean,
 p_message_id text default null,
 p_error text default null,
 p_api_response jsonb default null
)
returns void
language sql
security definer
set search_path=public,pg_temp
as $$
 update public.whatsapp_notifications
 set status=case when p_sent then 'accepted' else 'failed' end,
     delivery_status=case when p_sent then 'accepted' else 'failed' end,
     accepted_at=case when p_sent then coalesce(accepted_at,now()) else accepted_at end,
     sent_at=case when p_sent then now() else null end,
     claimed_at=null,
     provider_message_id=coalesce(nullif(trim(coalesce(p_message_id,'')),''),provider_message_id),
     last_error=case when p_sent then nullif(left(trim(coalesce(p_error,'')),500),'') else left(coalesce(nullif(trim(p_error),''),'Meta WhatsApp delivery failed'),500) end,
     api_response=coalesce(p_api_response,api_response),
     updated_at=now()
 where id=p_id and sent_at is null;
$$;
revoke all on function public.complete_whatsapp_notification(uuid,boolean,text,text,jsonb) from public;
revoke execute on function public.complete_whatsapp_notification(uuid,boolean,text,text,jsonb) from anon, authenticated;
grant execute on function public.complete_whatsapp_notification(uuid,boolean,text,text,jsonb) to service_role;

create or replace function public.record_whatsapp_webhook_status(
 p_message_id text,
 p_status text,
 p_error text default null,
 p_payload jsonb default null
)
returns boolean
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_norm text:=lower(trim(coalesce(p_status,'')));
begin
 if nullif(trim(coalesce(p_message_id,'')),'') is null then
  return false;
 end if;
 if v_norm not in ('sent','accepted','delivered','read','failed') then
  return false;
 end if;

 update public.whatsapp_notifications
 set status=case
      when v_norm='sent' then 'accepted'
      when v_norm='failed' then 'failed'
      else v_norm
     end,
     delivery_status=case when v_norm='sent' then 'accepted' else v_norm end,
     delivered_at=case when v_norm in ('delivered','read') then coalesce(delivered_at,now()) else delivered_at end,
     read_at=case when v_norm='read' then coalesce(read_at,now()) else read_at end,
     last_error=case when v_norm='failed' then left(coalesce(nullif(trim(p_error),''),'Meta webhook reported delivery failure'),500) else last_error end,
     api_response=coalesce(p_payload,api_response),
     updated_at=now()
 where provider_message_id=trim(p_message_id);

 return found;
end;
$$;
revoke all on function public.record_whatsapp_webhook_status(text,text,text,jsonb) from public;
revoke execute on function public.record_whatsapp_webhook_status(text,text,text,jsonb) from anon, authenticated;
grant execute on function public.record_whatsapp_webhook_status(text,text,text,jsonb) to service_role;

commit;
