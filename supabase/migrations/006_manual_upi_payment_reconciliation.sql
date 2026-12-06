-- REVIEW ONLY. NOT APPLIED.
-- Adds an admin-only path to record a payment verified from the store's bank
-- account when proof arrived outside the customer UTR submission flow.
-- No existing rows or table definitions are changed.
-- Apply only after reviewing the live schema and with explicit owner approval.

begin;

do $$
begin
 if to_regclass('public.orders') is null
    or to_regclass('public.upi_payments') is null
    or to_regclass('public.order_events') is null
    or to_regprocedure('public.is_admin()') is null then
  raise exception 'Required order, payment, event or admin objects are missing; migration stopped';
 end if;

 if not exists(
  select 1 from information_schema.columns
  where table_schema='public' and table_name='upi_payments' and column_name='reviewed_by'
 ) or not exists(
  select 1 from information_schema.columns
  where table_schema='public' and table_name='upi_payments' and column_name='reviewed_at'
 ) or not exists(
  select 1 from information_schema.columns
  where table_schema='public' and table_name='upi_payments' and column_name='admin_note'
 ) then
  raise exception 'Expected UPI review columns are missing; migration stopped';
 end if;
end;
$$;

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

commit;
