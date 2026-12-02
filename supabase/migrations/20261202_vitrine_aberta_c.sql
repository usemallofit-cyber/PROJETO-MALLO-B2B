-- =============================================================
-- Vitrine aberta (sem login) + autocadastro da lojista — parte C
-- Só ADICIONA coisas.
-- =============================================================

-- Vitrine pública: modelos, cores e 1 foto por cor. SEM preço, custo ou
-- estoque — só o "a partir de" de cada categoria. Mostra apenas modelos
-- com alguma peça de pronta entrega.
create or replace function public.public_catalog()
returns jsonb
language sql stable security definer set search_path = public as $$
  with prods as (
    select p.id, p.model, p.category, p.description, p.price, p.variants
    from products p
    where exists (
      select 1 from jsonb_array_elements(coalesce(p.variants, '[]'::jsonb)) v,
                    jsonb_each_text(coalesce(v->'stock', '{}'::jsonb)) s
      where s.value ~ '^\d+$' and s.value::int > 0)
  )
  select jsonb_build_object(
    'categories', coalesce((select categories from settings where id = 1), '[]'::jsonb),
    'whatsapp', coalesce((select order_whatsapp from settings where id = 1), ''),
    'fromPrices', coalesce((select jsonb_object_agg(category, minp) from (
        select category, min(public.mallo_parse_brl(price)) minp from prods
        where public.mallo_parse_brl(price) > 0 group by category) x), '{}'::jsonb),
    'products', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'model', p.model, 'category', p.category, 'description', p.description,
        'variants', coalesce((select jsonb_agg(jsonb_build_object(
            'id', v.value->>'id', 'color', v.value->>'color', 'hex', v.value->>'hex',
            'image', case when jsonb_typeof(v.value->'images'->0) = 'string' then v.value->'images'->>0 else null end)
          order by v.ordinality)
          from jsonb_array_elements(coalesce(p.variants, '[]'::jsonb)) with ordinality v), '[]'::jsonb))
        order by p.category, p.model) from prods p), '[]'::jsonb)
  )
$$;
revoke all on function public.public_catalog() from public;
grant execute on function public.public_catalog() to anon, authenticated;

-- Controle de abuso do autocadastro (só o servidor lê/escreve)
create table if not exists public.signup_attempts (
  id bigserial primary key,
  ip text,
  created_at timestamptz default now()
);
alter table public.signup_attempts enable row level security;
create index if not exists signup_attempts_ip_idx on public.signup_attempts (ip, created_at);

-- Dados do autocadastro no cadastro do cliente
alter table public.clients
  add column if not exists nome_loja text,
  add column if not exists origem text,               -- 'autocadastro' | null
  add column if not exists aceita_novidades boolean,
  add column if not exists created_at timestamptz default now();
