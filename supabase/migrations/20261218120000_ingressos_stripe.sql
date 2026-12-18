-- Ingressos de eventos pagos via Stripe (em euro, pensado para o evento na Espanha).
--
-- ingresso_eventos  -> o evento (página pública em /entradas/:slug)
-- ingresso_tipos    -> os ingressos à venda e o preço (editáveis no /admin/ingressos)
-- ingresso_pedidos  -> cada cobrança gerada (pela página pública ou pelo admin)
--
-- Quem grava pedidos são as edge functions stripe-ingresso-checkout e stripe-ingresso-webhook,
-- com service role. O público só lê eventos e ingressos ativos; pedidos só admin vê.
--
-- As chaves do Stripe NÃO ficam no banco: são secrets das edge functions
-- (STRIPE_EU_SECRET_KEY e STRIPE_EU_WEBHOOK_SECRET), separadas da conta usada nas parcelas
-- em reais (billing_config 'stripe').

CREATE TABLE IF NOT EXISTS public.ingresso_eventos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  titulo text NOT NULL,
  descricao text,
  local text,
  cidade text,
  data_evento timestamptz,
  moeda text NOT NULL DEFAULT 'eur' CHECK (moeda ~ '^[a-z]{3}$'),
  imagem_url text,
  ativo boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ingresso_tipos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  evento_id uuid NOT NULL REFERENCES public.ingresso_eventos(id) ON DELETE CASCADE,
  nome text NOT NULL,
  descricao text,
  preco_centavos integer NOT NULL CHECK (preco_centavos >= 50),
  capacidade integer CHECK (capacidade IS NULL OR capacidade > 0),
  ordem integer NOT NULL DEFAULT 0,
  ativo boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ingresso_tipos_evento ON public.ingresso_tipos(evento_id, ordem);

CREATE TABLE IF NOT EXISTS public.ingresso_pedidos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  evento_id uuid NOT NULL REFERENCES public.ingresso_eventos(id) ON DELETE RESTRICT,
  tipo_id uuid REFERENCES public.ingresso_tipos(id) ON DELETE SET NULL,
  tipo_nome text NOT NULL,                 -- cópia do nome no momento da compra
  quantidade integer NOT NULL DEFAULT 1 CHECK (quantidade BETWEEN 1 AND 20),
  valor_unitario_centavos integer NOT NULL CHECK (valor_unitario_centavos >= 50),
  valor_total_centavos integer NOT NULL CHECK (valor_total_centavos >= 50),
  moeda text NOT NULL DEFAULT 'eur',
  comprador_nome text NOT NULL,
  comprador_email text NOT NULL,
  comprador_telefone text,
  status text NOT NULL DEFAULT 'pendente'
    CHECK (status IN ('pendente', 'pago', 'expirado', 'reembolsado', 'cancelado')),
  origem text NOT NULL DEFAULT 'site' CHECK (origem IN ('site', 'admin')),
  criado_por uuid,                         -- auth.uid() do admin, quando origem = 'admin'
  observacao text,
  stripe_session_id text UNIQUE,
  stripe_payment_intent_id text,
  checkout_url text,
  crm_lead_id uuid REFERENCES public.crm_leads(id) ON DELETE SET NULL,
  pago_em timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ingresso_pedidos_evento ON public.ingresso_pedidos(evento_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ingresso_pedidos_tipo_status ON public.ingresso_pedidos(tipo_id, status);
CREATE INDEX IF NOT EXISTS idx_ingresso_pedidos_pi ON public.ingresso_pedidos(stripe_payment_intent_id);

-- RLS -----------------------------------------------------------------------------------
ALTER TABLE public.ingresso_eventos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ingresso_tipos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ingresso_pedidos ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ingresso_eventos publico le ativos" ON public.ingresso_eventos;
CREATE POLICY "ingresso_eventos publico le ativos" ON public.ingresso_eventos
  FOR SELECT USING (ativo OR public.is_admin());
DROP POLICY IF EXISTS "ingresso_eventos admin gerencia" ON public.ingresso_eventos;
CREATE POLICY "ingresso_eventos admin gerencia" ON public.ingresso_eventos
  FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "ingresso_tipos publico le ativos" ON public.ingresso_tipos;
CREATE POLICY "ingresso_tipos publico le ativos" ON public.ingresso_tipos
  FOR SELECT USING (
    public.is_admin()
    OR (ativo AND EXISTS (SELECT 1 FROM public.ingresso_eventos e WHERE e.id = evento_id AND e.ativo))
  );
DROP POLICY IF EXISTS "ingresso_tipos admin gerencia" ON public.ingresso_tipos;
CREATE POLICY "ingresso_tipos admin gerencia" ON public.ingresso_tipos
  FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

-- Pedidos: só admin lê e ajusta (status/observação). Criação é pela edge function.
DROP POLICY IF EXISTS "ingresso_pedidos admin le" ON public.ingresso_pedidos;
CREATE POLICY "ingresso_pedidos admin le" ON public.ingresso_pedidos
  FOR SELECT USING (public.is_admin());
DROP POLICY IF EXISTS "ingresso_pedidos admin atualiza" ON public.ingresso_pedidos;
CREATE POLICY "ingresso_pedidos admin atualiza" ON public.ingresso_pedidos
  FOR UPDATE USING (public.is_admin()) WITH CHECK (public.is_admin());

-- Vagas restantes por ingresso, visível na página pública sem expor pedidos.
-- Conta pagos + pendentes recentes (checkout aberto há menos de 30 min segura a vaga).
CREATE OR REPLACE FUNCTION public.ingresso_vendidos(p_tipo_id uuid)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(SUM(quantidade), 0)::integer
  FROM public.ingresso_pedidos
  WHERE tipo_id = p_tipo_id
    AND (status = 'pago' OR (status = 'pendente' AND created_at > now() - interval '30 minutes'));
$$;
GRANT EXECUTE ON FUNCTION public.ingresso_vendidos(uuid) TO anon, authenticated, service_role;

-- Quadro do CRM onde caem os compradores --------------------------------------------------
-- Nenhuma coluna é is_final_stage: essa flag abre o fluxo de contrato/parcelas do Kanban,
-- que não se aplica a ingresso.
DO $$
DECLARE
  v_board uuid;
BEGIN
  SELECT id INTO v_board FROM public.crm_boards WHERE slug = 'ingressos-eventos';
  IF v_board IS NULL THEN
    INSERT INTO public.crm_boards (name, slug, description, icon, color, is_active, sort_order)
    VALUES ('Ingressos (Stripe)', 'ingressos-eventos',
            'Compradores de ingressos pagos pelo Stripe (eventos internacionais, em euro).',
            'Ticket', '#635bff', true, 90)
    RETURNING id INTO v_board;

    INSERT INTO public.crm_columns (board_id, name, color, sort_order, is_final_stage) VALUES
      (v_board, 'Checkout iniciado', '#f59e0b', 0, false),
      (v_board, 'Ingresso pago',     '#10b981', 1, false),
      (v_board, 'Reembolsado',       '#ef4444', 2, false);
  END IF;
END $$;
