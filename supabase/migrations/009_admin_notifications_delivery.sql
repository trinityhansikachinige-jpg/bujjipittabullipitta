-- 009_admin_notifications_delivery.sql
-- Apply AFTER 008 (requires orders.stock_restored_at / idempotency_key). Review before running in
-- the Supabase SQL Editor; it is additive and idempotent (safe to re-run).
--
-- Fixes:
--   1. Admin was never notified when an order was CANCELLED (only, at best, a generic
--      "New customer request" row with a raw UUID). Adds:
--        * 'cancellation_request' notification when a customer/guest requests cancellation;
--        * 'order_cancelled' notification whenever an order actually becomes cancelled
--          (admin approval, admin status change, any path), with stock/refund information.
--   2. Notification bodies only had "reference · name · total". Every order-related notification
--      now carries order ID, reference, status, customer name/phone/email, address, items,
--      amounts, payment method and payment status.
--   3. Duplicate notifications: per-event dedupe keys + unique index; the sender claims rows
--      atomically (FOR UPDATE SKIP LOCKED) so concurrent senders cannot email the same row twice.
--   4. Queued notifications were never delivered unless an admin clicked "Send queued emails".
--      An AFTER INSERT trigger now calls the send-admin-notifications Edge Function through
--      pg_net after the transaction commits, using two Vault secrets (see README). If pg_net /
--      Vault / the secrets are absent, rows simply stay queued (never blocks an order).

begin;

do $$
begin
 if to_regclass('public.admin_notifications') is null or to_regclass('public.orders') is null
    or to_regclass('public.order_items') is null or to_regclass('public.cancellation_requests') is null
    or to_regclass('public.upi_payments') is null then
  raise exception 'Required store tables are missing; migration stopped without changes';
 end if;
 if not exists(select 1 from information_schema.columns where table_schema='public'
               and table_name='orders' and column_name='stock_restored_at') then
  raise exception 'Apply migration 008 before 009';
 end if;
end;
$$;

alter table public.admin_notifications
 add column if not exists claimed_at timestamptz,
 add column if not exists attempts integer not null default 0,
 add column if not exists last_error text,
 add column if not exists dedupe_key text;

create unique index if not exists admin_notifications_dedupe_key_uq
 on public.admin_notifications(dedupe_key) where dedupe_key is not null;
create index if not exists admin_notifications_unsent_idx
 on public.admin_notifications(created_at) where sent_at is null;

-- Human-readable order block used in every order-related notification.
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
    select string_agg(i.product_name||coalesce(' ('||i.size||')','')||' x '||i.quantity||' @ Rs.'||i.unit_price,'; ' order by i.product_name)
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

-- Enrich every order-related notification (including the one place_order inserts) and
-- give new_order rows a dedupe key.
create or replace function public.enrich_admin_notification()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
begin
 if new.related_order_id is not null and position('Order ID: ' in coalesce(new.body,''))=0 then
  new.body:=coalesce(new.body,'')||E'\n\n'||coalesce(public.admin_notification_order_details(new.related_order_id),'');
 end if;
 if new.kind='new_order' and new.dedupe_key is null and new.related_order_id is not null then
  new.dedupe_key:='new_order:'||new.related_order_id::text;
 end if;
 return new;
end;
$$;
revoke all on function public.enrich_admin_notification() from public, anon, authenticated;
drop trigger if exists admin_notifications_enrich on public.admin_notifications;
create trigger admin_notifications_enrich
 before insert on public.admin_notifications
 for each row execute function public.enrich_admin_notification();

-- Customer / guest cancellation request -> one notification per request.
create or replace function public.notify_cancellation_request()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
begin
 insert into public.admin_notifications(kind,title,body,related_order_id,dedupe_key)
 values(
  'cancellation_request',
  'Cancellation requested by customer',
  'A customer requested cancellation. Review it in Admin > Requests.'||E'\n'||
  'Request ID: '||new.id::text||E'\n'||'Reason: '||coalesce(new.reason,'-'),
  new.order_id,
  'cancellation_request:'||new.id::text
 )
 on conflict (dedupe_key) where dedupe_key is not null do nothing;
 return null;
end;
$$;
revoke all on function public.notify_cancellation_request() from public, anon, authenticated;

-- Remove older generic cancellation-request notification triggers so the admin gets one email.
do $$
declare v_trg record;
begin
 for v_trg in
  select t.tgname from pg_trigger t
  where t.tgrelid='public.cancellation_requests'::regclass and not t.tgisinternal
    and t.tgfoid=to_regprocedure('public.notify_request_created()')
 loop
  execute format('drop trigger %I on public.cancellation_requests',v_trg.tgname);
 end loop;
end;
$$;
drop trigger if exists cancellation_requests_notify_admin on public.cancellation_requests;
create trigger cancellation_requests_notify_admin
 after insert on public.cancellation_requests
 for each row execute function public.notify_cancellation_request();

-- Order actually cancelled (any path) -> exactly one notification per order.
create or replace function public.notify_order_cancelled()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_source text;
 v_payment text;
begin
 if new.status::text='cancelled' and old.status::text is distinct from 'cancelled' then
  v_source:=case when exists(select 1 from public.cancellation_requests r
                             where r.order_id=new.id and r.status='approved')
                 then 'customer cancellation request approved by administrator'
                 else 'cancelled by administrator' end;
  select p.status::text into v_payment from public.upi_payments p where p.order_id=new.id;
  insert into public.admin_notifications(kind,title,body,related_order_id,dedupe_key)
  values(
   'order_cancelled',
   'Order cancelled',
   'Order '||new.order_reference||' was cancelled ('||v_source||').'||E'\n'||
   'Stock restored: '||case when new.stock_restored_at is not null then 'yes'
                            when new.idempotency_key is null then 'no (legacy order - adjust stock manually)'
                            else 'no' end||E'\n'||
   'Refund: '||case when v_payment='verified'
                    then 'UPI payment was VERIFIED - refund Rs.'||new.total||' manually to the customer.'
                    else 'no verified payment recorded - no refund due.' end,
   new.id,
   'order_cancelled:'||new.id::text
  )
  on conflict (dedupe_key) where dedupe_key is not null do nothing;
 end if;
 return null;
end;
$$;
revoke all on function public.notify_order_cancelled() from public, anon, authenticated;
drop trigger if exists orders_notify_cancelled on public.orders;
create trigger orders_notify_cancelled
 after update of status on public.orders
 for each row execute function public.notify_order_cancelled();

-- Sender helpers (service_role only): atomic claim + completion.
create or replace function public.claim_admin_notifications(p_limit integer default 25)
returns setof public.admin_notifications
language sql
security definer
set search_path=public,pg_temp
as $$
 update public.admin_notifications n
 set claimed_at=now(), attempts=n.attempts+1
 where n.id in (
  select c.id from public.admin_notifications c
  where c.sent_at is null and c.attempts<8
    and (c.claimed_at is null or c.claimed_at<now()-interval '5 minutes')
  order by c.created_at
  limit greatest(1,least(coalesce(p_limit,25),100))
  for update skip locked
 )
 returning n.*;
$$;
revoke all on function public.claim_admin_notifications(integer) from public;
revoke execute on function public.claim_admin_notifications(integer) from anon,authenticated;
grant execute on function public.claim_admin_notifications(integer) to service_role;

create or replace function public.complete_admin_notification(p_id uuid,p_sent boolean,p_error text default null)
returns void
language sql
security definer
set search_path=public,pg_temp
as $$
 update public.admin_notifications
 set sent_at=case when p_sent then now() else null end,
     claimed_at=null,
     last_error=case when p_sent then null else left(coalesce(p_error,'send failed'),500) end
 where id=p_id and sent_at is null;
$$;
revoke all on function public.complete_admin_notification(uuid,boolean,text) from public;
revoke execute on function public.complete_admin_notification(uuid,boolean,text) from anon,authenticated;
grant execute on function public.complete_admin_notification(uuid,boolean,text) to service_role;

-- Automatic delivery: after the inserting transaction commits, pg_net calls the Edge Function.
-- Needs Vault secrets 'admin_notifications_function_url' and 'admin_notifications_cron_secret'.
create or replace function public.dispatch_admin_notifications()
returns trigger
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
 v_url text;
 v_secret text;
begin
 if to_regclass('vault.decrypted_secrets') is null or to_regnamespace('net') is null then
  return null;
 end if;
 execute 'select decrypted_secret from vault.decrypted_secrets where name=$1 limit 1'
  into v_url using 'admin_notifications_function_url';
 execute 'select decrypted_secret from vault.decrypted_secrets where name=$1 limit 1'
  into v_secret using 'admin_notifications_cron_secret';
 if nullif(v_url,'') is null or nullif(v_secret,'') is null then
  return null;
 end if;
 execute 'select net.http_post(url:=$1, body:=$2, headers:=$3)'
  using v_url, '{}'::jsonb,
        jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||v_secret);
 return null;
exception when others then
 -- Never block an order/cancellation because the notification dispatcher is misconfigured.
 raise warning 'admin notification dispatch skipped: %', sqlerrm;
 return null;
end;
$$;
revoke all on function public.dispatch_admin_notifications() from public, anon, authenticated;
drop trigger if exists admin_notifications_dispatch on public.admin_notifications;
create trigger admin_notifications_dispatch
 after insert on public.admin_notifications
 for each statement execute function public.dispatch_admin_notifications();

commit;
