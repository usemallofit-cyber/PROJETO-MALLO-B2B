-- =============================================================
-- Vitrine da lojista + pagamento online (Asaas) — parte A
-- Só ADICIONA coisas: não muda nada do que já funciona hoje.
-- =============================================================

-- Configurações gerais da venda direta (lojista)
alter table public.settings
  add column if not exists lojista_min_order numeric default 500,
  add column if not exists lojista_max_installments integer default 3,
  add column if not exists lojista_payment_minutes integer default 15;

-- Cliente: id do cadastro no Asaas (criado na primeira compra)
alter table public.clients
  add column if not exists asaas_customer_id text;

-- Pedido: dados do pagamento online
alter table public.orders
  add column if not exists channel text,                    -- 'lojista' = venda direta pelo app
  add column if not exists payment_status text,             -- pending | paid | expired | paid_no_stock
  add column if not exists payment_expires_at timestamptz,
  add column if not exists paid_at timestamptz,
  add column if not exists payment_total numeric,
  add column if not exists payment_method text,             -- PIX | CREDIT_CARD
  add column if not exists card_installments integer,
  add column if not exists asaas_pix_payment_id text,
  add column if not exists pix_qr_image text,
  add column if not exists pix_copy_paste text,
  add column if not exists asaas_card_payment_id text,
  add column if not exists asaas_card_installment_id text,
  add column if not exists card_invoice_url text;

create index if not exists orders_payment_pending_idx
  on public.orders (payment_expires_at) where payment_status = 'pending';

-- Login da lojista -> cadastro de cliente + pedido mínimo especial
create table if not exists public.client_accounts (
  username   text primary key,
  client_id  text references public.clients(id) on delete set null,
  min_order  numeric,              -- vazio = usa o mínimo padrão das configurações
  updated_at timestamptz default now()
);
alter table public.client_accounts enable row level security;
drop policy if exists client_accounts_admin on public.client_accounts;
create policy client_accounts_admin on public.client_accounts for all to authenticated
  using (app_role() = any (array['admin','admincentral']))
  with check (app_role() = any (array['admin','admincentral']));
drop policy if exists client_accounts_own on public.client_accounts;
create policy client_accounts_own on public.client_accounts for select to authenticated
  using (username = current_username());

-- Lê preço no formato do app ("82,50", "1.234,56", "77") — igual ao parseBRL do App.jsx
create or replace function public.mallo_parse_brl(t text)
returns numeric language plpgsql immutable as $$
declare s text := btrim(coalesce(t, '')); last_dot int;
begin
  s := regexp_replace(s, '[^0-9,.\-]', '', 'g');
  if s = '' then return 0; end if;
  if position(',' in s) > 0 then
    s := replace(replace(s, '.', ''), ',', '.');
  elsif position('.' in s) > 0 then
    last_dot := length(s) - position('.' in reverse(s)) + 1;
    if length(s) - last_dot = 3 then s := replace(s, '.', ''); end if;
  end if;
  return coalesce(nullif(s, '')::numeric, 0);
exception when others then return 0;
end $$;

-- Vitrine segura: produtos SEM custo e SEM estoque "em produção".
-- Preço só aparece para quem tem acesso de atacado (ou equipe/representante).
create or replace function public.catalog_products()
returns setof public.products
language sql stable security definer set search_path = public as $$
  select p.id, p.model, p.sku, p.category, p.description,
    case when app_role() = any (array['admin','admincentral','representante'])
           or (select access from profiles where id = auth.uid()) = 'atacado'
         then p.price else null end,
    null::text,
    coalesce((select jsonb_agg(v.value - 'stockProducao' order by v.ordinality)
              from jsonb_array_elements(coalesce(p.variants, '[]'::jsonb)) with ordinality v), '[]'::jsonb),
    p.next_item_seq, p.updated_at, p.ncm, p.cfop, p.unit, p.cest
  from public.products p
  where auth.uid() is not null
$$;
revoke all on function public.catalog_products() from public, anon;
grant execute on function public.catalog_products() to authenticated;

-- Pedidos da própria lojista SEM o custo das peças (o app da lojista lê por aqui,
-- não direto da tabela orders, para o custo nunca chegar ao navegador dela).
create or replace function public.my_orders()
returns setof jsonb
language sql stable security definer set search_path = public as $$
  select (to_jsonb(o) - 'commission_pct')
         || jsonb_build_object('items', coalesce((select jsonb_agg(x - 'costPrice' order by ord)
                                                  from jsonb_array_elements(coalesce(o.items, '[]'::jsonb)) with ordinality t(x, ord)), '[]'::jsonb))
  from public.orders o
  where o.seller_username = current_username()
$$;
revoke all on function public.my_orders() from public, anon;
grant execute on function public.my_orders() to authenticated;

create or replace function public.my_order_payment_status(p_order_id text)
returns text
language sql stable security definer set search_path = public as $$
  select payment_status from public.orders where id = p_order_id and seller_username = current_username()
$$;
revoke all on function public.my_order_payment_status(text) from public, anon;
grant execute on function public.my_order_payment_status(text) to authenticated;

-- Reserva o pedido da lojista: confere estoque, calcula preço NO SERVIDOR,
-- abate o estoque e grava o pedido como "Aguardando pagamento". Tudo de uma vez.
create or replace function public.lojista_reserve_order(
  p_order_id text, p_username text, p_seller_name text, p_client_id text, p_client_name text,
  p_items jsonb, p_min numeric, p_minutes integer, p_note text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  it jsonb; v_prod record; v_variants jsonb; v_var jsonb; v_idx int; i int;
  v_qty int; v_size text; v_avail int; v_price numeric; v_img jsonb;
  v_merged jsonb; v_items jsonb := '[]'::jsonb; v_short jsonb := '[]'::jsonb;
  v_total numeric := 0; v_now timestamptz := now(); v_exp timestamptz;
begin
  select coalesce(jsonb_agg(jsonb_build_object('productId', pid, 'variantId', vid, 'size', sz, 'qty', q) order by pid, vid, sz), '[]'::jsonb)
    into v_merged
  from (select x->>'productId' pid, x->>'variantId' vid, x->>'size' sz,
               sum(greatest(0, coalesce((x->>'qty')::int, 0))) q
        from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) x
        group by 1, 2, 3) s
  where q > 0;
  if jsonb_array_length(v_merged) = 0 then return jsonb_build_object('error', 'Carrinho vazio.'); end if;

  -- 1ª volta: trava os produtos, confere estoque e calcula o total
  for it in select * from jsonb_array_elements(v_merged) loop
    select * into v_prod from products where id = it->>'productId' for update;
    if not found then
      v_short := v_short || jsonb_build_object('model', '?', 'motivo', 'produto não encontrado'); continue;
    end if;
    v_variants := coalesce(v_prod.variants, '[]'::jsonb); v_idx := null;
    for i in 0 .. jsonb_array_length(v_variants) - 1 loop
      if v_variants->i->>'id' = it->>'variantId' then v_idx := i; exit; end if;
    end loop;
    if v_idx is null then
      v_short := v_short || jsonb_build_object('model', v_prod.model, 'motivo', 'cor não encontrada'); continue;
    end if;
    v_var := v_variants->v_idx; v_qty := (it->>'qty')::int; v_size := it->>'size';
    v_avail := coalesce((v_var->'stock'->>v_size)::int, 0);
    if v_avail < v_qty then
      v_short := v_short || jsonb_build_object('model', v_prod.model, 'color', v_var->>'color', 'size', v_size, 'requested', v_qty, 'available', v_avail);
      continue;
    end if;
    v_price := public.mallo_parse_brl(v_prod.price);
    if v_price <= 0 then
      v_short := v_short || jsonb_build_object('model', v_prod.model, 'motivo', 'produto sem preço'); continue;
    end if;
    v_img := v_var->'images'->0;
    if v_img is not null and jsonb_typeof(v_img) <> 'string' then v_img := null; end if;
    v_total := v_total + v_price * v_qty;
    v_items := v_items || jsonb_build_object(
      'model', v_prod.model, 'category', v_prod.category, 'color', v_var->>'color', 'size', v_size, 'qty', v_qty,
      'price', v_price, 'costPrice', public.mallo_parse_brl(v_prod.cost_price), 'image', v_img,
      'sku', coalesce(v_prod.sku, ''), 'productId', v_prod.id, 'variantId', v_var->>'id', 'stockType', 'pronta');
  end loop;

  if jsonb_array_length(v_short) > 0 then
    return jsonb_build_object('error', 'Estoque insuficiente para um ou mais itens.', 'shortages', v_short);
  end if;
  v_total := round(v_total, 2);
  if v_total < coalesce(p_min, 0) then
    return jsonb_build_object('error', 'O pedido mínimo é de R$ ' || replace(to_char(p_min, 'FM999999990.00'), '.', ','), 'min', p_min, 'total', v_total);
  end if;

  -- 2ª volta: abate o estoque (os produtos já estão travados)
  for it in select * from jsonb_array_elements(v_merged) loop
    select variants into v_variants from products where id = it->>'productId';
    v_idx := null;
    for i in 0 .. jsonb_array_length(v_variants) - 1 loop
      if v_variants->i->>'id' = it->>'variantId' then v_idx := i; exit; end if;
    end loop;
    v_qty := (it->>'qty')::int; v_size := it->>'size';
    v_avail := coalesce((v_variants->v_idx->'stock'->>v_size)::int, 0);
    update products set variants = jsonb_set(v_variants, array[v_idx::text, 'stock', v_size], to_jsonb(v_avail - v_qty)), updated_at = now()
      where id = it->>'productId';
    update stock_items set order_id = p_order_id
      where id in (select id from stock_items
                   where product_id = it->>'productId' and variant_id = it->>'variantId' and size = v_size and order_id is null
                   order by seq asc limit v_qty);
  end loop;

  v_exp := v_now + make_interval(mins => greatest(1, coalesce(p_minutes, 15)));
  insert into orders (id, date, client_name, client_id, seller_name, seller_role, seller_username, items, status, status_log,
                      note, payment_condition, channel, payment_status, payment_expires_at, payment_total)
  values (p_order_id, v_now, p_client_name, p_client_id, p_seller_name, 'client', p_username, v_items,
          'Aguardando pagamento',
          jsonb_build_array(jsonb_build_object('status', 'Aguardando pagamento', 'by', p_seller_name, 'when', v_now)),
          nullif(btrim(coalesce(p_note, '')), ''),
          jsonb_build_object('label', 'Pagamento online (Pix ou cartão)', 'total', v_total, 'discountPct', 0, 'installments', 1),
          'lojista', 'pending', v_exp, v_total);

  return jsonb_build_object('ok', true, 'order_id', p_order_id, 'total', v_total, 'items', v_items, 'expires_at', v_exp);
end $$;

-- Devolve o estoque de um pedido da lojista que não foi pago no prazo
create or replace function public.lojista_release_order(p_order_id text, p_status text default 'Pagamento expirado')
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_o record; it jsonb; v_variants jsonb; v_idx int; i int; v_avail int;
begin
  select * into v_o from orders where id = p_order_id for update;
  if not found then return jsonb_build_object('error', 'Pedido não encontrado.'); end if;
  if v_o.payment_status is distinct from 'pending' then
    return jsonb_build_object('ok', false, 'payment_status', v_o.payment_status);
  end if;
  for it in select * from jsonb_array_elements(coalesce(v_o.items, '[]'::jsonb)) loop
    select variants into v_variants from products where id = it->>'productId' for update;
    if not found then continue; end if;
    v_idx := null;
    for i in 0 .. jsonb_array_length(coalesce(v_variants, '[]'::jsonb)) - 1 loop
      if v_variants->i->>'id' = it->>'variantId' then v_idx := i; exit; end if;
    end loop;
    if v_idx is null then continue; end if;
    if v_variants->v_idx->'stock' is null then
      v_variants := jsonb_set(v_variants, array[v_idx::text, 'stock'], '{}'::jsonb);
    end if;
    v_avail := coalesce((v_variants->v_idx->'stock'->>(it->>'size'))::int, 0);
    update products set variants = jsonb_set(v_variants, array[v_idx::text, 'stock', it->>'size'], to_jsonb(v_avail + (it->>'qty')::int)), updated_at = now()
      where id = it->>'productId';
  end loop;
  update stock_items set order_id = null where order_id = p_order_id;
  update orders set payment_status = 'expired', status = p_status,
         status_log = coalesce(status_log, '[]'::jsonb) || jsonb_build_array(jsonb_build_object('status', p_status, 'by', 'Sistema', 'when', now())),
         updated_at = now()
   where id = p_order_id;
  return jsonb_build_object('ok', true);
end $$;

-- Confirma o pagamento. Se o pedido já tinha expirado (pagou depois do prazo),
-- tenta reservar as peças de novo; se não houver estoque, marca "Pago sem estoque".
create or replace function public.lojista_confirm_payment(p_order_id text, p_method text, p_installments integer default 1)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_o record; it jsonb; v_variants jsonb; v_idx int; i int; v_avail int; v_ok boolean := true;
  v_label text; v_status text := 'Pagamento confirmado';
begin
  select * into v_o from orders where id = p_order_id for update;
  if not found then return jsonb_build_object('error', 'Pedido não encontrado.'); end if;
  if v_o.payment_status in ('paid', 'paid_no_stock') then return jsonb_build_object('ok', true, 'already', true); end if;

  if v_o.payment_status = 'expired' then
    -- confere se ainda há estoque para tudo
    for it in select * from jsonb_array_elements(coalesce(v_o.items, '[]'::jsonb)) loop
      select variants into v_variants from products where id = it->>'productId' for update;
      v_idx := null;
      for i in 0 .. jsonb_array_length(coalesce(v_variants, '[]'::jsonb)) - 1 loop
        if v_variants->i->>'id' = it->>'variantId' then v_idx := i; exit; end if;
      end loop;
      if v_idx is null or coalesce((v_variants->v_idx->'stock'->>(it->>'size'))::int, 0) < (it->>'qty')::int then
        v_ok := false;
      end if;
    end loop;
    if v_ok then
      for it in select * from jsonb_array_elements(coalesce(v_o.items, '[]'::jsonb)) loop
        select variants into v_variants from products where id = it->>'productId';
        v_idx := null;
        for i in 0 .. jsonb_array_length(v_variants) - 1 loop
          if v_variants->i->>'id' = it->>'variantId' then v_idx := i; exit; end if;
        end loop;
        v_avail := coalesce((v_variants->v_idx->'stock'->>(it->>'size'))::int, 0);
        update products set variants = jsonb_set(v_variants, array[v_idx::text, 'stock', it->>'size'], to_jsonb(v_avail - (it->>'qty')::int)), updated_at = now()
          where id = it->>'productId';
        update stock_items set order_id = p_order_id
          where id in (select id from stock_items
                       where product_id = it->>'productId' and variant_id = it->>'variantId' and size = it->>'size' and order_id is null
                       order by seq asc limit (it->>'qty')::int);
      end loop;
      v_status := 'Pagamento confirmado';
    else
      v_status := 'Pago sem estoque';
    end if;
  end if;

  v_label := case when p_method = 'PIX' then 'Pix (pago online)'
                  else 'Cartão ' || coalesce(p_installments, 1) || 'x (pago online)' end;
  update orders set
    payment_status = case when v_status = 'Pago sem estoque' then 'paid_no_stock' else 'paid' end,
    status = v_status, paid_at = now(), payment_method = p_method,
    card_installments = case when p_method = 'PIX' then null else coalesce(p_installments, 1) end,
    payment_condition = jsonb_build_object('label', v_label, 'total', payment_total, 'discountPct', 0, 'installments', coalesce(p_installments, 1)),
    status_log = coalesce(status_log, '[]'::jsonb) || jsonb_build_array(jsonb_build_object('status', v_status, 'by', 'Asaas', 'when', now())),
    updated_at = now()
  where id = p_order_id;
  return jsonb_build_object('ok', true, 'status', v_status);
end $$;

revoke all on function public.lojista_reserve_order(text, text, text, text, text, jsonb, numeric, integer, text) from public, anon, authenticated;
revoke all on function public.lojista_release_order(text, text) from public, anon, authenticated;
revoke all on function public.lojista_confirm_payment(text, text, integer) from public, anon, authenticated;
grant execute on function public.lojista_reserve_order(text, text, text, text, text, jsonb, numeric, integer, text) to service_role;
grant execute on function public.lojista_release_order(text, text) to service_role;
grant execute on function public.lojista_confirm_payment(text, text, integer) to service_role;
