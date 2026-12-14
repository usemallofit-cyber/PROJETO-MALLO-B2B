-- CRM da Mallô: funil de vendas (atacado e varejo), histórico de contatos e
-- sugestões da IA. Só cria tabelas e funções NOVAS; nada do que já existe
-- é alterado.
--
-- Quem vê o quê (regras no próprio banco, não só na tela):
--   admin / admincentral (inclui funcionários) -> todos os cartões
--   representante -> só os cartões em que é responsável ou de clientes da cartela dele

create table if not exists public.crm_deals (
  id            text primary key default ('deal_' || replace(gen_random_uuid()::text, '-', '')),
  canal         text not null default 'atacado' check (canal in ('atacado', 'varejo')),
  stage         text not null default 'novo' check (stage in ('novo', 'catalogo', 'negociando', 'fechado', 'perdido')),
  client_id     text references public.clients(id) on delete set null,
  nome          text not null,
  telefone      text,
  cidade        text,
  owner_username text,
  origem        text not null default 'manual',   -- cadastro | carrinho | recompra | base | manual | site
  valor         numeric not null default 0,
  notes         text,
  lost_reason   text,
  source_key    text unique,                       -- evita cartão automático duplicado
  cart_seen_at  timestamptz,                       -- último carrinho já registrado no cartão
  ai_sugestao   jsonb,
  ai_at         timestamptz,
  position      double precision not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  stage_changed_at timestamptz not null default now(),
  closed_at     timestamptz
);
create index if not exists crm_deals_client_idx on public.crm_deals (client_id);
create index if not exists crm_deals_owner_idx on public.crm_deals (owner_username);
create index if not exists crm_deals_canal_stage_idx on public.crm_deals (canal, stage);

create table if not exists public.crm_activities (
  id          bigint generated always as identity primary key,
  deal_id     text not null references public.crm_deals(id) on delete cascade,
  kind        text not null default 'nota',  -- nota | whatsapp | ligacao | etapa | ia | sistema
  text        text not null,
  by_username text,
  created_at  timestamptz not null default now()
);
create index if not exists crm_activities_deal_idx on public.crm_activities (deal_id, created_at desc);

-- Marca automaticamente data de atualização / mudança de etapa
create or replace function public.crm_deals_touch() returns trigger
language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  if tg_op = 'INSERT' and new.stage in ('fechado', 'perdido') then new.closed_at := coalesce(new.closed_at, now()); end if;
  if tg_op = 'UPDATE' and new.stage is distinct from old.stage then
    new.stage_changed_at := now();
    if new.stage in ('fechado', 'perdido') then new.closed_at := coalesce(new.closed_at, now());
    else new.closed_at := null; end if;
  end if;
  return new;
end $$;
drop trigger if exists crm_deals_touch on public.crm_deals;
create trigger crm_deals_touch before insert or update on public.crm_deals
  for each row execute function public.crm_deals_touch();

-- Regras de acesso
alter table public.crm_deals enable row level security;
alter table public.crm_activities enable row level security;

create or replace function public.crm_pode_ver(p_owner text, p_client_id text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(
    public.app_role() in ('admin', 'admincentral')
    or (public.app_role() = 'representante' and (
         p_owner = public.current_username()
         or exists (select 1 from public.clients c where c.id = p_client_id and c.rep_username = public.current_username())
       )),
    false);
$$;

drop policy if exists crm_deals_select on public.crm_deals;
create policy crm_deals_select on public.crm_deals for select to authenticated
  using (public.crm_pode_ver(owner_username, client_id));
drop policy if exists crm_deals_insert on public.crm_deals;
create policy crm_deals_insert on public.crm_deals for insert to authenticated
  with check (public.app_role() in ('admin', 'admincentral')
              or (public.app_role() = 'representante' and owner_username = public.current_username()));
drop policy if exists crm_deals_update on public.crm_deals;
create policy crm_deals_update on public.crm_deals for update to authenticated
  using (public.crm_pode_ver(owner_username, client_id))
  with check (public.crm_pode_ver(owner_username, client_id));
drop policy if exists crm_deals_delete on public.crm_deals;
create policy crm_deals_delete on public.crm_deals for delete to authenticated
  using (public.app_role() in ('admin', 'admincentral'));

drop policy if exists crm_activities_select on public.crm_activities;
create policy crm_activities_select on public.crm_activities for select to authenticated
  using (exists (select 1 from public.crm_deals d where d.id = deal_id));
drop policy if exists crm_activities_insert on public.crm_activities;
create policy crm_activities_insert on public.crm_activities for insert to authenticated
  with check (by_username = public.current_username()
              and exists (select 1 from public.crm_deals d where d.id = deal_id));
drop policy if exists crm_activities_delete on public.crm_activities;
create policy crm_activities_delete on public.crm_activities for delete to authenticated
  using (public.app_role() in ('admin', 'admincentral'));

-- Valor em reais no formato brasileiro (1.405,50)
create or replace function public.crm_brl(v numeric) returns text
language sql immutable as $$
  select translate(to_char(coalesce(v, 0), 'FM999,999,990.00'), ',.', '.,');
$$;

-- Cartões automáticos. Chamada pelo app sempre que o CRM é aberto.
--  1) cliente de atacado sem cartão aberto -> cartão "Novo contato"
--     (cadastro novo, cliente da base, ou recompra 30 dias depois do último fechamento)
--  2) lojista com carrinho aberto -> cartão vai para "Negociando" com o valor do carrinho
--  3) pedido feito depois que o cartão abriu -> cartão vai para "Pedido fechado"
create or replace function public.crm_sync() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_role text := public.app_role();
  v_novos int := 0; v_carrinhos int := 0; v_fechados int := 0;
  r record; v_deal text; v_total numeric; v_qtd int;
begin
  if v_role is null or v_role not in ('admin', 'admincentral', 'representante') then
    raise exception 'Sem permissão';
  end if;

  -- 3) pedidos fechados
  for r in
    select d.id as deal_id, o.id as order_id, o.date,
           (select coalesce(sum((it->>'price')::numeric * (it->>'qty')::numeric), 0) from jsonb_array_elements(o.items) it) as total
    from crm_deals d
    join lateral (
      select * from orders o
      where o.client_id = d.client_id and o.date > d.created_at
        and coalesce(o.status, '') not in ('Pedido cancelado', 'Pagamento expirado', 'Aguardando pagamento')
      order by o.date desc limit 1
    ) o on true
    where d.canal = 'atacado' and d.stage not in ('fechado', 'perdido') and d.client_id is not null
  loop
    update crm_deals set stage = 'fechado', valor = r.total where id = r.deal_id;
    insert into crm_activities (deal_id, kind, text) values
      (r.deal_id, 'sistema', 'Pedido ' || r.order_id || ' fechado: R$ ' || public.crm_brl(r.total));
    v_fechados := v_fechados + 1;
  end loop;

  -- 1) clientes de atacado sem cartão aberto
  for r in
    select c.*,
      (select max(d.closed_at) from crm_deals d where d.client_id = c.id) as ultimo_fechamento,
      exists (select 1 from crm_deals d where d.client_id = c.id) as tem_cartao,
      exists (select 1 from orders o where o.client_id = c.id and coalesce(o.status,'') not in ('Pedido cancelado','Pagamento expirado')) as ja_comprou
    from clients c
    where not exists (select 1 from crm_deals d where d.client_id = c.id and d.stage not in ('fechado', 'perdido'))
  loop
    if r.tem_cartao and (r.ultimo_fechamento is null or r.ultimo_fechamento > now() - interval '30 days') then
      continue;
    end if;
    insert into crm_deals (canal, stage, client_id, nome, telefone, cidade, owner_username, origem, source_key)
    values ('atacado', 'novo', r.id,
            coalesce(nullif(btrim(r.nome_loja), ''), nullif(btrim(r.buyer_name), ''), 'Cliente'),
            coalesce(nullif(r.whatsapp, ''), r.phone),
            nullif(btrim(coalesce(r.cidade, '') || case when coalesce(r.uf, '') <> '' then '/' || r.uf else '' end), ''),
            r.rep_username,
            case when r.ja_comprou then 'recompra' when r.origem = 'autocadastro' then 'cadastro' else 'base' end,
            'cli:' || r.id || ':' || to_char(now(), 'YYYYMMDD'))
    on conflict (source_key) do nothing
    returning id into v_deal;
    if v_deal is not null then
      insert into crm_activities (deal_id, kind, text) values (v_deal, 'sistema',
        case when r.ja_comprou then 'Cartão de recompra criado automaticamente.'
             when r.origem = 'autocadastro' then 'Lojista se cadastrou pelo app.'
             else 'Cliente da base adicionada ao funil.' end);
      v_novos := v_novos + 1;
    end if;
    v_deal := null;
  end loop;

  -- 2) carrinhos abertos de lojistas
  for r in
    select ca.username, ca.items, ca.updated_at, a.client_id, p.name
    from carts ca
    join profiles p on p.username = ca.username and p.role = 'client'
    left join client_accounts a on a.username = ca.username
    where jsonb_array_length(coalesce(ca.items, '[]'::jsonb)) > 0
  loop
    select coalesce(sum(public.mallo_parse_brl(it->>'price') * coalesce((it->>'qty')::numeric, 0)), 0),
           coalesce(sum(coalesce((it->>'qty')::int, 0)), 0)
      into v_total, v_qtd
      from jsonb_array_elements(r.items) it;

    select id into v_deal from crm_deals d
     where d.stage not in ('fechado', 'perdido')
       and ((r.client_id is not null and d.client_id = r.client_id) or d.source_key = 'cart:' || r.username)
     order by d.created_at desc limit 1;

    if v_deal is null then
      insert into crm_deals (canal, stage, client_id, nome, origem, valor, source_key, cart_seen_at,
                             owner_username, telefone)
      select 'atacado', 'negociando', r.client_id, coalesce(c.nome_loja, c.buyer_name, r.name, r.username),
             'carrinho', v_total, 'cart:' || r.username, r.updated_at, c.rep_username, coalesce(nullif(c.whatsapp, ''), c.phone)
      from (select 1) x left join clients c on c.id = r.client_id
      on conflict (source_key) do nothing
      returning id into v_deal;
      if v_deal is not null then
        insert into crm_activities (deal_id, kind, text) values (v_deal, 'sistema',
          'Carrinho aberto: ' || v_qtd || ' peça(s), R$ ' || public.crm_brl(v_total));
        v_carrinhos := v_carrinhos + 1;
      end if;
    else
      update crm_deals set
        stage = case when stage in ('novo', 'catalogo') then 'negociando' else stage end,
        valor = v_total, cart_seen_at = r.updated_at
      where id = v_deal and (cart_seen_at is null or cart_seen_at < r.updated_at);
      if found then
        insert into crm_activities (deal_id, kind, text) values (v_deal, 'sistema',
          'Carrinho aberto: ' || v_qtd || ' peça(s), R$ ' || public.crm_brl(v_total));
        v_carrinhos := v_carrinhos + 1;
      end if;
    end if;
    v_deal := null;
  end loop;

  return jsonb_build_object('novos', v_novos, 'carrinhos', v_carrinhos, 'fechados', v_fechados);
end $$;

revoke all on function public.crm_sync() from public, anon;
grant execute on function public.crm_sync() to authenticated;
revoke all on function public.crm_pode_ver(text, text) from public, anon;
grant execute on function public.crm_pode_ver(text, text) to authenticated;
