-- As duas colunas de pausa que a tela já usava e o banco nunca teve.
--
-- `pause_reason` é renderizado em EmailCampaignDetail e escrito por usePauseEmailCampaign /
-- useResumeEmailCampaign junto com `paused_at`. Como nenhuma das duas existia, o UPDATE
-- falhava inteiro: o botão "Pausar" só devolvia "Erro ao pausar", e uma campanha parada não
-- tinha onde dizer por quê — a tela mostrava "Enviando 0/17.267" por quatro dias (11 a
-- 15/09) enquanto o que segurava o disparo era a cota mensal do Resend.
alter table public.email_campaigns
  add column if not exists pause_reason text,
  add column if not exists paused_at timestamptz;

comment on column public.email_campaigns.pause_reason is
  'Por que a campanha parou (ex.: cota mensal do Resend esgotada). Limpo ao retomar.';
