-- Chaves da conta Stripe em euro (ingressos), cadastradas pela tela /admin/ingressos.
--
-- Uma linha só (id = 1). Ninguém lê pelo navegador: a política deixa só o service role,
-- igual à integration_keys. Quem grava e lê é a edge function stripe-ingresso-checkout
-- (ação de configuração, só para admin) e o stripe-ingresso-webhook.
-- A tela recebe apenas um resumo (final da chave, modo, nome da conta), nunca a chave.
--
-- Se a linha não existir, as functions caem nos secrets STRIPE_EU_SECRET_KEY /
-- STRIPE_EU_WEBHOOK_SECRET do Supabase.

CREATE TABLE IF NOT EXISTS public.ingresso_stripe_config (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  secret_key text,
  webhook_secret text,
  modo text CHECK (modo IN ('live', 'test')),
  conta_id text,
  conta_nome text,
  conta_pais text,
  conta_moeda text,
  atualizado_por uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ingresso_stripe_config ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role only on ingresso_stripe_config" ON public.ingresso_stripe_config;
CREATE POLICY "Service role only on ingresso_stripe_config" ON public.ingresso_stripe_config
  FOR ALL USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');

REVOKE ALL ON public.ingresso_stripe_config FROM anon, authenticated;
