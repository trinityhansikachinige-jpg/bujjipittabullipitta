-- 02_data_counts_readonly.sql
-- READ-ONLY data health check. Run AFTER 01_structure_readonly.sql.
-- Single SELECT, aggregate counts only: no names, phones, addresses, UPI IDs,
-- emails or any row-level customer data are returned. Nothing is modified.
-- Uses only columns confirmed in the live schema.
-- Result columns: section | item | value.

select * from (

 select '01 products' as section, 'total / active' as item,
        (xpath('/row/v/text()', query_to_xml(
         'select count(*)||'' / ''||count(*) filter (where active) as v from public.products',
         false,true,'')))[1]::text as value

 union all
 select '01 products', 'products with no sizes defined (size not required at checkout)',
        case when exists(select 1 from information_schema.columns where table_schema='public' and table_name='products' and column_name='sizes')
             then (xpath('/row/v/text()', query_to_xml(
               'select count(*) as v from public.products where coalesce(cardinality(sizes),0)=0',false,true,'')))[1]::text
             else 'sizes column missing' end

 union all
 select '02 orders', 'orders by status',
        coalesce((xpath('/row/v/text()', query_to_xml(
         'select coalesce(string_agg(status::text||'' x''||n, '', '' order by status::text),''(none)'') as v from (select status, count(*) n from public.orders group by status) t',
         false,true,'')))[1]::text,'(none)')

 union all
 select '02 orders', 'delivery_fee values (this tells you which place_order version created the orders)',
        coalesce((xpath('/row/v/text()', query_to_xml(
         'select coalesce(string_agg(delivery_fee::text||'' x''||n, '', '' order by delivery_fee),''(none)'') as v from (select delivery_fee, count(*) n from public.orders group by delivery_fee) t',
         false,true,'')))[1]::text,'(none)')

 union all
 select '02 orders', 'payment_method distribution',
        coalesce((xpath('/row/v/text()', query_to_xml(
         'select coalesce(string_agg(payment_method||'' x''||n, '', '' order by payment_method),''(none)'') as v from (select payment_method, count(*) n from public.orders group by payment_method) t',
         false,true,'')))[1]::text,'(none)')

 union all
 select '02 orders', 'orders where total <> subtotal + delivery_fee (expect 0)',
        (xpath('/row/v/text()', query_to_xml(
         'select count(*) as v from public.orders where total <> subtotal + delivery_fee',false,true,'')))[1]::text

 union all
 select '02 orders', 'orders whose subtotal <> sum of their item line totals (expect 0)',
        (xpath('/row/v/text()', query_to_xml(
         'select count(*) as v from public.orders o where o.subtotal <> coalesce((select sum(i.line_total) from public.order_items i where i.order_id=o.id),0)',
         false,true,'')))[1]::text

 union all
 select '02 orders', 'orders with no items (expect 0)',
        (xpath('/row/v/text()', query_to_xml(
         'select count(*) as v from public.orders o where not exists(select 1 from public.order_items i where i.order_id=o.id)',
         false,true,'')))[1]::text

 union all
 select '02 orders', 'duplicate idempotency keys (expect 0)',
        case when exists(select 1 from information_schema.columns where table_schema='public' and table_name='orders' and column_name='idempotency_key')
             then (xpath('/row/v/text()', query_to_xml(
               'select count(*) as v from (select idempotency_key from public.orders where idempotency_key is not null group by 1 having count(*)>1) t',false,true,'')))[1]::text
             else 'idempotency_key column missing' end

 union all
 select '02 orders', 'cancelled orders',
        (xpath('/row/v/text()', query_to_xml(
         'select count(*) as v from public.orders where status::text=''cancelled''',false,true,'')))[1]::text

 union all
 select '03 payments', 'upi_payments by status',
        coalesce((xpath('/row/v/text()', query_to_xml(
         'select coalesce(string_agg(status::text||'' x''||n, '', '' order by status::text),''(none)'') as v from (select status, count(*) n from public.upi_payments group by status) t',
         false,true,'')))[1]::text,'(none)')

 union all
 select '03 payments', 'UPI orders with no UTR submission (admin cannot verify these in the Payments tab)',
        (xpath('/row/v/text()', query_to_xml(
         'select count(*) as v from public.orders o where o.payment_method in (''upi'',''upi_qr'') and not exists(select 1 from public.upi_payments p where p.order_id=o.id)',
         false,true,'')))[1]::text

 union all
 select '04 admin / settings', 'admin profiles (count only)',
        (xpath('/row/v/text()', query_to_xml(
         'select count(*) as v from public.profiles where role::text=''admin''',false,true,'')))[1]::text

 union all
 select '04 admin / settings', 'UPI ID configured in store_settings (yes/no only)',
        case when exists(select 1 from information_schema.columns where table_schema='public' and table_name='store_settings' and column_name='upi_id')
             then (xpath('/row/v/text()', query_to_xml(
               'select (count(*) filter (where nullif(trim(upi_id),'''') is not null) > 0)::text as v from public.store_settings',false,true,'')))[1]::text
             else 'upi_id column missing' end

) d
order by section, item;
