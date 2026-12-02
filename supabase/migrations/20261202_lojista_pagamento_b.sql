-- =============================================================
-- Vitrine da lojista + pagamento online — parte B
-- Aplicar SÓ DEPOIS que o App.jsx novo estiver no ar (Vercel),
-- porque o app antigo da lojista lê a tabela products direto.
-- =============================================================

-- 1) Lojista (role 'client') deixa de ler/escrever tabelas internas.
--    Ela vê o catálogo só pela função catalog_products() (sem custo).
drop policy if exists products_select on public.products;
create policy products_select on public.products for select to authenticated
  using (app_role() is distinct from 'client');

drop policy if exists stock_items_select on public.stock_items;
create policy stock_items_select on public.stock_items for select to authenticated
  using (app_role() is distinct from 'client');

drop policy if exists cut_batches_select on public.cut_batches;
create policy cut_batches_select on public.cut_batches for select to authenticated
  using (app_role() is distinct from 'client');
drop policy if exists cut_batches_insert on public.cut_batches;
create policy cut_batches_insert on public.cut_batches for insert to authenticated
  with check (app_role() is distinct from 'client');

drop policy if exists app_data_select_authenticated on public.app_data;
create policy app_data_select_authenticated on public.app_data for select to authenticated
  using (app_role() is distinct from 'client');
drop policy if exists app_data_insert_authenticated on public.app_data;
create policy app_data_insert_authenticated on public.app_data for insert to authenticated
  with check (app_role() is distinct from 'client');
drop policy if exists app_data_update_authenticated on public.app_data;
create policy app_data_update_authenticated on public.app_data for update to authenticated
  using (app_role() is distinct from 'client');

-- A lojista vê os próprios pedidos só pela função my_orders() (sem custo)
-- e não pode alterá-los (senão poderia marcar o próprio pedido como pago).
drop policy if exists orders_select on public.orders;
create policy orders_select on public.orders for select to authenticated
  using ((app_role() = any (array['admin','admincentral'])) or (seller_username = current_username() and app_role() is distinct from 'client'));
drop policy if exists orders_write on public.orders;
create policy orders_write on public.orders for all to authenticated
  using ((app_role() = any (array['admin','admincentral'])) or (seller_username = current_username() and app_role() is distinct from 'client'))
  with check ((app_role() = any (array['admin','admincentral'])) or (seller_username = current_username() and app_role() is distinct from 'client'));

-- 2) Agenda: a cada minuto, se houver pedido de lojista vencido, chama expire-orders
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule('mallo-expire-lojista-orders')
  where exists (select 1 from cron.job where jobname = 'mallo-expire-lojista-orders');
select cron.schedule('mallo-expire-lojista-orders', '* * * * *', $cron$
  select net.http_post(
    url := 'https://ysyrkyntkixnnemqgmzw.supabase.co/functions/v1/expire-orders',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body := '{}'::jsonb)
  where exists (select 1 from public.orders where payment_status = 'pending' and payment_expires_at < now());
$cron$);
