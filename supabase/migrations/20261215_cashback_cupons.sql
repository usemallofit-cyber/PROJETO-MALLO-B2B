-- Cashback e cupons do VAREJO (loja física).
--  * Cada venda lançada no balcão gera um cupom de cashback (10% do valor pago),
--    liberado a partir do dia seguinte (00:00, horário de Brasília) e válido por 30 dias.
--  * Cupom de cashback cobre no máximo 50% da compra.
--  * Cupons promocionais (código, % ou R$, validade, limite de usos).
-- Só cria objetos NOVOS; nada do que já existe é alterado.
-- Toda gravação de venda passa por funções do servidor, que refazem as contas
-- (a tela não consegue "inventar" desconto).

-- Permissão por área do Painel ADM: admincentral sempre; funcionário (admin)
-- se não tiver lista de permissões (acesso total) ou se a área estiver marcada.
create or replace function public.tem_area(p_area text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((
    select case
      when p.role = 'admincentral' then true
      when p.role = 'admin' then (p.permissions is null or p.permissions ? p_area)
      else false end
    from public.profiles p where p.id = auth.uid()), false);
$$;
revoke all on function public.tem_area(text) from public, anon;
grant execute on function public.tem_area(text) to authenticated;

create table if not exists public.cashback_config (
  id              int primary key default 1 check (id = 1),
  ativo           boolean not null default true,
  percentual      numeric not null default 10 check (percentual >= 0 and percentual <= 100),
  limite_uso_pct  numeric not null default 50 check (limite_uso_pct > 0 and limite_uso_pct <= 100),
  validade_dias   int not null default 30 check (validade_dias > 0),
  carencia_dias   int not null default 1 check (carencia_dias >= 0),
  updated_at      timestamptz not null default now()
);
insert into public.cashback_config (id) values (1) on conflict (id) do nothing;

create table if not exists public.varejo_clientes (
  id          text primary key default ('vc_' || replace(gen_random_uuid()::text, '-', '')),
  nome        text not null,
  whatsapp    text unique,            -- só dígitos, com DDD
  cpf         text unique,            -- só dígitos
  email       text,
  aniversario date,
  created_at  timestamptz not null default now(),
  created_by  text
);

create table if not exists public.cupons (
  id              text primary key default ('cp_' || replace(gen_random_uuid()::text, '-', '')),
  codigo          text not null unique,
  tipo            text not null check (tipo in ('cashback', 'promo')),
  modo            text not null default 'valor' check (modo in ('valor', 'percentual')),
  valor           numeric not null check (valor > 0),
  saldo           numeric,                 -- cashback: quanto ainda resta
  cliente_id      text references public.varejo_clientes(id) on delete cascade,
  valido_de       timestamptz not null default now(),
  valido_ate      timestamptz,
  limite_usos     int,                     -- promo: total de usos (null = sem limite)
  usos            int not null default 0,
  um_por_cliente  boolean not null default false,
  compra_minima   numeric not null default 0,
  ativo           boolean not null default true,
  descricao       text,
  venda_origem_id text,
  created_at      timestamptz not null default now(),
  created_by      text
);
create index if not exists cupons_cliente_idx on public.cupons (cliente_id, tipo);

create table if not exists public.varejo_vendas (
  id                text primary key default ('vv_' || replace(gen_random_uuid()::text, '-', '')),
  cliente_id        text not null references public.varejo_clientes(id),
  valor_bruto       numeric not null check (valor_bruto > 0),
  cupom_promo_id    text references public.cupons(id),
  desconto_promo    numeric not null default 0,
  desconto_cashback numeric not null default 0,
  valor_pago        numeric not null,
  cashback_gerado   numeric not null default 0,
  cupom_gerado_id   text references public.cupons(id),
  vendedor_username text,
  obs               text,
  cancelada         boolean not null default false,
  cancelada_em      timestamptz,
  cancelada_por     text,
  created_at        timestamptz not null default now()
);
create index if not exists varejo_vendas_cliente_idx on public.varejo_vendas (cliente_id, created_at desc);

create table if not exists public.cupom_usos (
  id          bigint generated always as identity primary key,
  cupom_id    text not null references public.cupons(id),
  venda_id    text not null references public.varejo_vendas(id),
  cliente_id  text references public.varejo_clientes(id),
  valor       numeric not null,
  created_at  timestamptz not null default now()
);
create index if not exists cupom_usos_cupom_idx on public.cupom_usos (cupom_id);

-- Regras de acesso: leitura para quem tem a área Cashback ou Cupons.
-- Gravação de vendas/cashback só pelas funções abaixo. Cupom promocional e
-- configuração podem ser editados direto por quem tem a área Cupons.
alter table public.cashback_config enable row level security;
alter table public.varejo_clientes enable row level security;
alter table public.cupons enable row level security;
alter table public.varejo_vendas enable row level security;
alter table public.cupom_usos enable row level security;

create policy cashback_config_select on public.cashback_config for select to authenticated
  using (public.tem_area('cashback') or public.tem_area('cupons'));
create policy cashback_config_update on public.cashback_config for update to authenticated
  using (public.app_role() = 'admincentral') with check (public.app_role() = 'admincentral');

create policy varejo_clientes_select on public.varejo_clientes for select to authenticated
  using (public.tem_area('cashback') or public.tem_area('cupons'));
create policy varejo_clientes_update on public.varejo_clientes for update to authenticated
  using (public.tem_area('cashback')) with check (public.tem_area('cashback'));

create policy cupons_select on public.cupons for select to authenticated
  using (public.tem_area('cashback') or public.tem_area('cupons'));
create policy cupons_promo_insert on public.cupons for insert to authenticated
  with check (public.tem_area('cupons') and tipo = 'promo' and usos = 0);
create policy cupons_promo_update on public.cupons for update to authenticated
  using (public.tem_area('cupons') and tipo = 'promo') with check (public.tem_area('cupons') and tipo = 'promo');

create policy varejo_vendas_select on public.varejo_vendas for select to authenticated
  using (public.tem_area('cashback') or public.tem_area('cupons'));
create policy cupom_usos_select on public.cupom_usos for select to authenticated
  using (public.tem_area('cashback') or public.tem_area('cupons'));

-- Código de cupom fácil de ditar (sem 0/O, 1/I).
create or replace function public.gerar_codigo_cupom(p_prefixo text) returns text
language plpgsql volatile set search_path = public as $$
declare c text; chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; i int;
begin
  loop
    c := p_prefixo;
    for i in 1..6 loop c := c || substr(chars, 1 + floor(random() * length(chars))::int, 1); end loop;
    exit when not exists (select 1 from public.cupons where codigo = c);
  end loop;
  return c;
end $$;

-- Cadastra ou encontra a cliente pelo WhatsApp (ou CPF).
create or replace function public.varejo_salvar_cliente(p_nome text, p_whatsapp text, p_cpf text default null, p_email text default null, p_aniversario date default null)
returns public.varejo_clientes
language plpgsql security definer set search_path = public as $$
declare v_wa text := nullif(regexp_replace(coalesce(p_whatsapp, ''), '\D', '', 'g'), '');
        v_cpf text := nullif(regexp_replace(coalesce(p_cpf, ''), '\D', '', 'g'), '');
        r public.varejo_clientes;
begin
  if not public.tem_area('cashback') then raise exception 'Sem permissão para o cashback.'; end if;
  if v_wa is null and v_cpf is null then raise exception 'Informe o WhatsApp ou o CPF da cliente.'; end if;
  if v_wa is not null and length(v_wa) not between 10 and 13 then raise exception 'WhatsApp inválido: use DDD + número.'; end if;
  if v_cpf is not null and length(v_cpf) <> 11 then raise exception 'CPF inválido: precisa ter 11 dígitos.'; end if;
  if v_wa is not null and length(v_wa) in (12, 13) and v_wa like '55%' then v_wa := substr(v_wa, 3); end if;

  select * into r from varejo_clientes
   where (v_wa is not null and whatsapp = v_wa) or (v_cpf is not null and cpf = v_cpf)
   order by (whatsapp = v_wa) desc nulls last limit 1;
  if found then
    update varejo_clientes set
      nome = coalesce(nullif(btrim(p_nome), ''), nome),
      whatsapp = coalesce(whatsapp, v_wa),
      cpf = coalesce(cpf, v_cpf),
      email = coalesce(nullif(btrim(p_email), ''), email),
      aniversario = coalesce(p_aniversario, aniversario)
    where id = r.id returning * into r;
    return r;
  end if;
  if nullif(btrim(p_nome), '') is null then raise exception 'Informe o nome da cliente.'; end if;
  insert into varejo_clientes (nome, whatsapp, cpf, email, aniversario, created_by)
  values (btrim(p_nome), v_wa, v_cpf, nullif(btrim(p_email), ''), p_aniversario, public.current_username())
  returning * into r;
  return r;
end $$;

-- Calcula (p_confirmar = false) ou grava (true) uma venda do balcão.
-- Ordem: 1) cupom promocional  2) cashback da cliente, até o limite (50%) do
-- que sobrou  3) cashback novo = percentual sobre o valor efetivamente pago.
create or replace function public.varejo_venda(
  p_cliente_id text, p_valor numeric, p_cupom_promo text default null,
  p_usar_cashback boolean default true, p_obs text default null, p_confirmar boolean default false)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  cfg public.cashback_config;
  cli public.varejo_clientes;
  promo public.cupons;
  v_bruto numeric := round(coalesce(p_valor, 0), 2);
  v_desc_promo numeric := 0;
  v_base numeric; v_limite numeric; v_desc_cb numeric := 0; v_resta numeric;
  v_pago numeric; v_cb_novo numeric := 0;
  v_disp numeric := 0;
  v_venda text; v_cupom_novo public.cupons; v_libera timestamptz;
  c record; v_usar numeric;
  v_usados jsonb := '[]'::jsonb;
  v_agora timestamptz := now();
begin
  if not public.tem_area('cashback') then raise exception 'Sem permissão para o cashback.'; end if;
  if v_bruto <= 0 then raise exception 'Informe o valor da compra.'; end if;
  select * into cfg from cashback_config where id = 1;
  select * into cli from varejo_clientes where id = p_cliente_id;
  if not found then raise exception 'Cliente não encontrada.'; end if;

  -- 1) cupom promocional
  if nullif(btrim(p_cupom_promo), '') is not null then
    select * into promo from cupons where codigo = upper(btrim(p_cupom_promo)) and tipo = 'promo'
      for update;
    if not found then raise exception 'Cupom % não existe.', upper(btrim(p_cupom_promo)); end if;
    if not promo.ativo then raise exception 'Cupom % está desativado.', promo.codigo; end if;
    if promo.valido_de > v_agora then raise exception 'Cupom % ainda não começou a valer.', promo.codigo; end if;
    if promo.valido_ate is not null and promo.valido_ate < v_agora then raise exception 'Cupom % venceu.', promo.codigo; end if;
    if promo.cliente_id is not null and promo.cliente_id <> cli.id then raise exception 'Cupom % é de outra cliente.', promo.codigo; end if;
    if promo.limite_usos is not null and promo.usos >= promo.limite_usos then raise exception 'Cupom % já atingiu o limite de usos.', promo.codigo; end if;
    if v_bruto < promo.compra_minima then raise exception 'Cupom % vale para compras a partir de R$ %.', promo.codigo, public.crm_brl(promo.compra_minima); end if;
    if promo.um_por_cliente and exists (select 1 from cupom_usos u join varejo_vendas v on v.id = u.venda_id
         where u.cupom_id = promo.id and u.cliente_id = cli.id and not v.cancelada) then
      raise exception 'Esta cliente já usou o cupom %.', promo.codigo;
    end if;
    v_desc_promo := case when promo.modo = 'percentual' then round(v_bruto * promo.valor / 100, 2) else least(promo.valor, v_bruto) end;
  end if;

  -- 2) cashback disponível (liberado, dentro da validade, com saldo)
  v_base := v_bruto - v_desc_promo;
  select coalesce(sum(saldo), 0) into v_disp from cupons
   where cliente_id = cli.id and tipo = 'cashback' and ativo and saldo > 0
     and valido_de <= v_agora and (valido_ate is null or valido_ate >= v_agora);
  v_limite := round(v_base * cfg.limite_uso_pct / 100, 2);
  if p_usar_cashback then v_desc_cb := least(v_disp, v_limite); end if;
  v_pago := v_base - v_desc_cb;
  if cfg.ativo then v_cb_novo := round(v_pago * cfg.percentual / 100, 2); end if;
  v_libera := (date_trunc('day', v_agora at time zone 'America/Sao_Paulo') + make_interval(days => cfg.carencia_dias)) at time zone 'America/Sao_Paulo';

  if not p_confirmar then
    return jsonb_build_object('valor_bruto', v_bruto, 'desconto_promo', v_desc_promo, 'cupom_promo', promo.codigo,
      'cashback_disponivel', v_disp, 'limite_cashback', v_limite, 'desconto_cashback', v_desc_cb,
      'valor_pago', v_pago, 'cashback_gerado', v_cb_novo, 'libera_em', v_libera,
      'vence_em', v_libera + make_interval(days => cfg.validade_dias));
  end if;

  insert into varejo_vendas (cliente_id, valor_bruto, cupom_promo_id, desconto_promo, desconto_cashback, valor_pago, vendedor_username, obs)
  values (cli.id, v_bruto, promo.id, v_desc_promo, v_desc_cb, v_pago, public.current_username(), nullif(btrim(p_obs), ''))
  returning id into v_venda;

  if promo.id is not null and v_desc_promo > 0 then
    update cupons set usos = usos + 1 where id = promo.id;
    insert into cupom_usos (cupom_id, venda_id, cliente_id, valor) values (promo.id, v_venda, cli.id, v_desc_promo);
  end if;

  -- consome os cupons de cashback que vencem primeiro
  v_resta := v_desc_cb;
  for c in select * from cupons
     where cliente_id = cli.id and tipo = 'cashback' and ativo and saldo > 0
       and valido_de <= v_agora and (valido_ate is null or valido_ate >= v_agora)
     order by valido_ate nulls last, created_at
     for update
  loop
    exit when v_resta <= 0;
    v_usar := least(c.saldo, v_resta);
    update cupons set saldo = saldo - v_usar, usos = usos + 1 where id = c.id;
    insert into cupom_usos (cupom_id, venda_id, cliente_id, valor) values (c.id, v_venda, cli.id, v_usar);
    v_usados := v_usados || jsonb_build_object('codigo', c.codigo, 'valor', v_usar);
    v_resta := v_resta - v_usar;
  end loop;

  if v_cb_novo > 0 then
    insert into cupons (codigo, tipo, modo, valor, saldo, cliente_id, valido_de, valido_ate, descricao, venda_origem_id, created_by)
    values (public.gerar_codigo_cupom('CB'), 'cashback', 'valor', v_cb_novo, v_cb_novo, cli.id, v_libera,
            v_libera + make_interval(days => cfg.validade_dias), cfg.percentual || '% de cashback', v_venda, public.current_username())
    returning * into v_cupom_novo;
    update varejo_vendas set cashback_gerado = v_cb_novo, cupom_gerado_id = v_cupom_novo.id where id = v_venda;
  end if;

  return jsonb_build_object('venda_id', v_venda, 'valor_bruto', v_bruto, 'desconto_promo', v_desc_promo, 'cupom_promo', promo.codigo,
    'desconto_cashback', v_desc_cb, 'cupons_usados', v_usados, 'valor_pago', v_pago,
    'cashback_gerado', v_cb_novo, 'cupom_gerado', v_cupom_novo.codigo,
    'libera_em', v_cupom_novo.valido_de, 'vence_em', v_cupom_novo.valido_ate);
end $$;

-- Cancela uma venda: devolve o saldo dos cupons usados e anula o cashback que
-- ela gerou (o que ainda não foi gasto).
create or replace function public.varejo_cancelar_venda(p_venda_id text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v public.varejo_vendas; u record; gerado public.cupons; v_ja_usado numeric := 0;
begin
  if public.app_role() not in ('admin', 'admincentral') or not public.tem_area('cashback') then
    raise exception 'Sem permissão para cancelar vendas.';
  end if;
  select * into v from varejo_vendas where id = p_venda_id for update;
  if not found then raise exception 'Venda não encontrada.'; end if;
  if v.cancelada then raise exception 'Esta venda já foi cancelada.'; end if;

  for u in select cu.*, cp.tipo from cupom_usos cu join cupons cp on cp.id = cu.cupom_id where cu.venda_id = v.id loop
    if u.tipo = 'cashback' then
      update cupons set saldo = saldo + u.valor, usos = greatest(usos - 1, 0) where id = u.cupom_id;
    else
      update cupons set usos = greatest(usos - 1, 0) where id = u.cupom_id;
    end if;
  end loop;

  if v.cupom_gerado_id is not null then
    select * into gerado from cupons where id = v.cupom_gerado_id for update;
    v_ja_usado := gerado.valor - coalesce(gerado.saldo, 0);
    update cupons set ativo = false, saldo = 0 where id = gerado.id;
  end if;

  update varejo_vendas set cancelada = true, cancelada_em = now(), cancelada_por = public.current_username() where id = v.id;
  return jsonb_build_object('ok', true, 'cashback_ja_usado', v_ja_usado);
end $$;

revoke all on function public.gerar_codigo_cupom(text) from public, anon, authenticated;
revoke all on function public.varejo_salvar_cliente(text, text, text, text, date) from public, anon;
grant execute on function public.varejo_salvar_cliente(text, text, text, text, date) to authenticated;
revoke all on function public.varejo_venda(text, numeric, text, boolean, text, boolean) from public, anon;
grant execute on function public.varejo_venda(text, numeric, text, boolean, text, boolean) to authenticated;
revoke all on function public.varejo_cancelar_venda(text) from public, anon;
grant execute on function public.varejo_cancelar_venda(text) to authenticated;
