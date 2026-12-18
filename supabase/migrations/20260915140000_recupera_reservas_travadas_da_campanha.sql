-- Reserva que ficou pendurada não volta pra fila sozinha — e ninguém percebe.
--
-- O motor reserva o lote em email_sends antes de chamar o Resend (é a trava anti-duplicação).
-- Se a invocação morre entre a reserva e a resposta, a linha fica `pending` em email_sends e
-- `sending` na fila: o cron não retoma, porque ele só procura campanha com fila `pending`.
-- A campanha 04 parou assim em 17.194/17.267, com 51 presos desde 14:35, e a 03 tinha 800
-- na mesma situação desde 11/09.
--
-- A janela existe pra não atropelar uma invocação viva: a edge function para de abrir lote
-- aos 100s e é abatida no teto de CPU perto dos 150s, então nada legítimo fica reservado por
-- 15 minutos. Devolver antes disso arriscaria confirmar e devolver o mesmo envio — e a regra
-- da casa é nunca duplicar.
create or replace function public.email_campanha_recuperar_travados(p_minutos int default 15)
returns int
language plpgsql
security definer
set search_path to 'public'
as $$
declare v_ids uuid[];
begin
  select array_agg(e.id) into v_ids
    from email_sends e
    join email_campaigns c on c.id = e.campaign_id
   where e.status = 'pending'
     and e.created_at < now() - make_interval(mins => p_minutos)
     and c.status in ('sending', 'paused');

  if v_ids is null then return 0; end if;
  return public.email_campanha_devolver(v_ids);
end $$;

-- O cron passa a limpar o que travou antes de mandar a campanha seguir.
select cron.alter_job(
  23,
  command => $cron$
  select public.email_campanha_recuperar_travados(15);
  select public.cron_edge_call(
    'email-campanha-retomar','send-email-campaign',
    jsonb_build_object('campaign_id', c.id),'service',5000,
    jsonb_build_object('User-Agent','Mozilla/5.0')
  )
  from email_campaigns c
  where c.status = 'sending'
    and coalesce(c.source_type, 'campaign') = 'campaign'
    and exists (
      select 1 from email_campaign_leads l
      where l.campaign_id = c.id and l.status = 'pending'
    );
  $cron$
);
