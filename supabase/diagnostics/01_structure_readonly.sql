-- 01_structure_readonly.sql
-- READ-ONLY structural diagnostic for the production Supabase project.
-- Paste into the Supabase SQL Editor and run it as ONE statement.
-- It is a single SELECT that reads only system catalogs (pg_proc, pg_constraint,
-- pg_policies, ...). It reads NO customer, order or product rows, changes
-- nothing, and prints no secrets. Result columns: section | item | value.
--
-- Send the full result (export as CSV or copy the grid) back for review.

with
expected_fn(name) as (
 values ('place_order'),('submit_upi_payment'),('submit_guest_upi_payment'),
        ('review_upi_payment'),('review_cancellation_request'),
        ('review_exchange_request'),('record_verified_upi_payment'),('guest_order_after_otp'),
        ('guest_order_request'),('is_admin')
),
fn as (
 select p.oid, p.proname, pg_get_function_identity_arguments(p.oid) as args,
        p.prosecdef, p.proconfig, pg_get_functiondef(p.oid) as def
 from pg_proc p
 join pg_namespace n on n.oid=p.pronamespace
 where n.nspname='public'
   and (p.proname in (select name from expected_fn)
        or p.proname='restore_stock_on_order_cancel')
),
expected_col(t,c) as (
 values ('orders','idempotency_key'),('orders','shipping_method_id'),
        ('orders','delivery_fee'),('orders','payment_method'),('orders','status'),
        ('products','sizes'),('products','active'),('order_items','product_id'),('order_items','size'),
        ('order_items','quantity'),('order_items','line_total')
)
select * from (

 -- 01 migration history ---------------------------------------------------
 select '01 migration history' as section,
        'supabase_migrations.schema_migrations' as item,
        case when to_regclass('supabase_migrations.schema_migrations') is null
             then 'TABLE NOT FOUND'
             else coalesce((xpath('/row/v/text()', query_to_xml(
               'select coalesce(string_agg(version || coalesce('' '' || name, ''''), '', '' order by version), ''(no rows)'') as v from supabase_migrations.schema_migrations',
               false, true, '')))[1]::text, '(unreadable)')
        end as value

 -- 02 functions: existence, SECURITY DEFINER, search_path, who may execute --
 union all
 select '02 functions', f.proname||'('||f.args||')',
        'security_definer='||f.prosecdef
        ||'; config='||coalesce(f.proconfig::text,'none')
        ||'; exec anon='||has_function_privilege('anon',f.oid,'execute')
        ||' authenticated='||has_function_privilege('authenticated',f.oid,'execute')
        ||' service_role='||has_function_privilege('service_role',f.oid,'execute')
        ||'; PUBLIC grant='||(case when exists(
             select 1 from pg_proc p2,
                  aclexplode(coalesce(p2.proacl, acldefault('f',p2.proowner))) a
             where p2.oid=f.oid and a.grantee=0 and a.privilege_type='EXECUTE')
           then 'YES' else 'no' end)
 from fn f
 union all
 select '02 functions', 'MISSING: '||e.name, 'function not found in schema public'
 from expected_fn e
 where not exists(select 1 from fn where fn.proname=e.name)

 -- 03 place_order: what the LIVE function actually does ------------------
 union all
 select '03 place_order', 'delivery fee constant (expect 50)',
        coalesce((regexp_match(def,
          'v_fee[[:space:]]+(constant[[:space:]]+)?numeric\([0-9, ]+\)[[:space:]]*:=[[:space:]]*([0-9.]+)','i'))[2],
          'NOT FOUND - read the full definition row below')
 from fn where proname='place_order'
 union all
 select '03 place_order', 'stock decrement statements (expect 0; live schema has no inventory)',
        (select count(*)::text from regexp_matches(def,'stock[[:space:]]*=[[:space:]]*stock[[:space:]]*-','gi'))
 from fn where proname='place_order'
 union all
 select '03 place_order', 'uses FOR UPDATE row lock', (def ~* 'for[[:space:]]+update')::text
 from fn where proname='place_order'
 union all
 select '03 place_order', 'idempotency_key handling', (def ~* 'idempotency_key')::text
 from fn where proname='place_order'
 union all
 select '03 place_order', 'advisory lock on idempotency key (005)', (def ~* 'pg_advisory_xact_lock')::text
 from fn where proname='place_order'
 union all
 select '03 place_order', 'per-order quantity limit (005)', (def ~* 'v_max_qty')::text
 from fn where proname='place_order'
 union all
 select '03 place_order', 'size validation (005)', (def ~* 'sizes')::text
 from fn where proname='place_order'
 union all
 select '03 place_order', 'mentions cash_on_delivery', (def ~ 'cash_on_delivery')::text
 from fn where proname='place_order'
 union all
 select '03 place_order', 'FULL LIVE DEFINITION', def
 from fn where proname='place_order'

 -- 04 columns -------------------------------------------------------------
 union all
 select '04 columns', e.t||'.'||e.c,
        coalesce(c.data_type||'; nullable='||c.is_nullable||'; default='||coalesce(c.column_default,'none'),
                 'MISSING')
 from expected_col e
 left join information_schema.columns c
   on c.table_schema='public' and c.table_name=e.t and c.column_name=e.c

 -- 05 constraints on the order and item tables ----------------------------
 union all
 select '05 constraints', c.conrelid::regclass::text||' :: '||c.conname,
        pg_get_constraintdef(c.oid)
 from pg_constraint c
 where c.conrelid in (select oid from pg_class
                      where relnamespace='public'::regnamespace
                        and relname in ('orders','products','order_items','upi_payments'))
   and c.contype in ('c','f','u','p')

 -- 06 indexes -------------------------------------------------------------
 union all
 select '06 indexes', tablename||' :: '||indexname, indexdef
 from pg_indexes
 where schemaname='public' and tablename in ('orders','products','order_items','upi_payments')

 -- 07 triggers ------------------------------------------------------------
 union all
 select '07 triggers', t.tgrelid::regclass::text||' :: '||t.tgname, pg_get_triggerdef(t.oid)
 from pg_trigger t
 where not t.tgisinternal
   and (t.tgrelid::regclass::text like 'public.%' or t.tgrelid::regclass::text='auth.users')

 -- 08 row level security ---------------------------------------------------
 union all
 select '08 rls enabled', c.relname,
        'rls='||c.relrowsecurity||'; forced='||c.relforcerowsecurity
 from pg_class c
 where c.relnamespace='public'::regnamespace and c.relkind='r'

 -- 09 policies --------------------------------------------------------------
 union all
 select '09 policies', schemaname||'.'||tablename||' :: '||policyname,
        'cmd='||cmd||'; roles='||roles::text||'; using='||coalesce(qual,'-')
        ||'; with_check='||coalesce(with_check,'-')
 from pg_policies
 where schemaname='public'
    or (schemaname='storage' and tablename='objects' and policyname ~* 'product|upi')

 -- 10 table privileges held by anon / authenticated / PUBLIC --------------
 union all
 select '10 table grants', c.relname||' -> '||coalesce(r.rolname,'PUBLIC'),
        string_agg(a.privilege_type, ', ' order by a.privilege_type)
 from pg_class c
 cross join lateral aclexplode(c.relacl) a
 left join pg_roles r on r.oid=a.grantee
 where c.relnamespace='public'::regnamespace and c.relkind in ('r','v')
   and coalesce(r.rolname,'PUBLIC') in ('anon','authenticated','PUBLIC')
 group by c.relname, coalesce(r.rolname,'PUBLIC')

 -- 11 storage buckets -------------------------------------------------------
 union all
 select '11 storage buckets', b.id, 'public='||b.public
 from storage.buckets b where b.id in ('product-images','upi-qr')
 union all
 select '11 storage buckets', 'MISSING: '||e.id, 'bucket not found'
 from (values ('product-images'),('upi-qr')) e(id)
 where not exists(select 1 from storage.buckets b where b.id=e.id)

) d
order by section, item;
