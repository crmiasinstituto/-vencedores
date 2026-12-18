-- Tag de compra por produto — o que a SellFlux fazia e o webhook direto da Eduzz parou de fazer.
--
-- Os fluxos de e-mail são segmentados por tags no padrão `compra-realizada-<productId>`
-- (compra-realizada-3067980, compra-realizada-3067985, ...). Elas existem em ~6 mil leads
-- porque vieram da importação da SellFlux, que montava a tag a partir do produto da Eduzz.
-- Desde que o webhook passou a cair direto no CRM, nenhuma venda nova recebe essas tags:
-- a Eduzz NÃO manda tag nenhuma no payload — manda `data.items[].productId`, e a tag sempre
-- foi derivada disso do lado de quem recebe.
--
-- A ligação entre a venda e o payload é determinística: sales_events.transaction_id é o
-- `data.id` (id da fatura) que o webhook registrou em webhook_event_log segundos antes.

-- ── Cast de JSON que não derruba a transação ───────────────────────────────────
-- O webhook grava `raw_payload.texto` com `bodyBruto.slice(0, 8000)`: um payload maior que
-- isso chega cortado no meio e `::jsonb` estoura. Como essas funções rodam dentro do INSERT
-- da venda, um cast que levanta exceção derrubaria a venda inteira por causa de uma tag.
create or replace function public.json_ou_nulo(p_texto text)
returns jsonb
language plpgsql
immutable
as $$
begin
  return p_texto::jsonb;
exception when others then
  return null;
end $$;

-- ── Método de pagamento, quando a Eduzz informa ────────────────────────────────
-- Em ~60% dos invoice_paid ela manda "unknown" (o método só é conhecido depois da
-- conciliação). Nesse caso não há tag de método: melhor faltar do que mentir.
create or replace function public.eduzz_metodo_slug(p_metodo text)
returns text
language sql
immutable
as $$
  select case
    when p_metodo is null then null
    when p_metodo ilike 'pix'                       then 'pix'
    when p_metodo ilike 'credit%' or p_metodo ilike '%card%' then 'cartao-credito'
    when p_metodo ilike 'bankslip' or p_metodo ilike '%boleto%' then 'boleto'
    else null
  end;
$$;

-- ── As tags de uma compra, no formato que os fluxos já esperam ──────────────────
--   compra-realizada
--   compra-realizada-<productId>                 (uma por item da fatura)
--   compra-realizada-<metodo>                    (quando conhecido)
--   compra-realizada-<metodo>-<productId>
create or replace function public.eduzz_tags_compra(p_raw jsonb)
returns text[]
language sql
immutable
as $$
  with d as (
    select coalesce(public.json_ou_nulo(p_raw->>'texto'), p_raw->'parsed', p_raw)->'data' as data
  ),
  m as (
    select public.eduzz_metodo_slug(coalesce(
      (select data->>'paymentMethod' from d),
      (select data->'payment'->>'method' from d)
    )) as metodo
  ),
  ids as (
    select distinct it->>'productId' as pid
    from d, lateral jsonb_array_elements(coalesce(d.data->'items', '[]'::jsonb)) it
    where nullif(it->>'productId', '') is not null
  )
  select array(
    select distinct t from (
      select 'compra-realizada' as t
      union all
      select 'compra-realizada-' || (select metodo from m) where (select metodo from m) is not null
      union all
      select 'compra-realizada-' || pid from ids
      union all
      select 'compra-realizada-' || (select metodo from m) || '-' || pid
        from ids where (select metodo from m) is not null
    ) x
  );
$$;

-- ── Aplica no lead, sem apagar o que ele já tem ────────────────────────────────
create or replace function public.aplicar_tags_compra_eduzz()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_raw   jsonb;
  v_tags  text[];
begin
  if new.crm_lead_id is null or coalesce(new.source, '') <> 'eduzz' then
    return new;
  end if;

  -- O payload da venda mora no log do webhook, registrado logo antes por transaction_id.
  select w.raw_payload into v_raw
    from public.webhook_event_log w
   where w.provider = 'eduzz'
     and coalesce(public.json_ou_nulo(w.raw_payload->>'texto'), w.raw_payload->'parsed')->'data'->>'id'
         = new.transaction_id
   order by w.created_at desc
   limit 1;

  if v_raw is null then return new; end if;

  v_tags := public.eduzz_tags_compra(v_raw);
  if array_length(v_tags, 1) is null then return new; end if;

  update public.crm_leads l
     set tags = (select array_agg(distinct t) from unnest(coalesce(l.tags, '{}'::text[]) || v_tags) t),
         updated_at = now()
   where l.id = new.crm_lead_id
     and not (coalesce(l.tags, '{}'::text[]) @> v_tags);

  return new;
exception when others then
  -- Tag é enriquecimento: registrar a venda é que não pode falhar.
  raise warning 'tags de compra eduzz falharam para a venda %: %', new.id, sqlerrm;
  return new;
end $$;

drop trigger if exists trg_tags_compra_eduzz on public.sales_events;
create trigger trg_tags_compra_eduzz
  after insert on public.sales_events
  for each row execute function public.aplicar_tags_compra_eduzz();

-- ── Backfill: todas as compras Eduzz que já entraram sem essas tags ─────────────
with venda as (
  select s.crm_lead_id,
         public.eduzz_tags_compra(w.raw_payload) as tags
    from public.sales_events s
    join lateral (
      select w.raw_payload
        from public.webhook_event_log w
       where w.provider = 'eduzz'
         and coalesce(public.json_ou_nulo(w.raw_payload->>'texto'), w.raw_payload->'parsed')->'data'->>'id'
             = s.transaction_id
       order by w.created_at desc
       limit 1
    ) w on true
   where s.source = 'eduzz'
     and s.crm_lead_id is not null
),
consolidado as (
  select crm_lead_id, array_agg(distinct t) as tags
    from venda, unnest(tags) t
   group by crm_lead_id
)
update public.crm_leads l
   set tags = (select array_agg(distinct x) from unnest(coalesce(l.tags, '{}'::text[]) || c.tags) x),
       updated_at = now()
  from consolidado c
 where l.id = c.crm_lead_id
   and not (coalesce(l.tags, '{}'::text[]) @> c.tags);
