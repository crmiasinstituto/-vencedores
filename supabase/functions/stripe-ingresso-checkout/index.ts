// stripe-ingresso-checkout
//
// Gera um link de pagamento (Stripe Checkout) para ingresso de evento, em euro.
//
// Dois jeitos de chamar:
//  - Página pública (/entradas/:slug): o preço é SEMPRE o cadastrado em ingresso_tipos.
//  - Admin (/admin/ingressos, "Gerar cobrança"): pode mandar valor_unitario_centavos para
//    cobrar um valor diferente. Só é aceito se quem chama for admin (is_admin() com o JWT dele).
//
// Cada chamada cria um ingresso_pedidos 'pendente' e um lead no quadro "Ingressos (Stripe)"
// do CRM, coluna "Checkout iniciado". O stripe-ingresso-webhook marca como pago depois.
//
// Secrets: STRIPE_EU_SECRET_KEY (obrigatório), PUBLIC_SITE_URL (opcional,
// padrão https://iasinstituto.com.br).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const ALLOWED_ORIGINS = [
  "https://iasinstituto.com.br",
  "https://www.iasinstituto.com.br",
  "https://squaad.com.br",
  "http://localhost:8080",
  "http://localhost:5173",
];

function cors(req: Request) {
  const origin = req.headers.get("origin") ?? "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Vary": "Origin",
  };
}

const CRM_BOARD_SLUG = "ingressos-eventos";
const CRM_COLUNA_INICIAL = "Checkout iniciado";

// Telefone internacional só com dígitos, com código do país (ex.: 34612345678).
function normalizaTelefone(raw: unknown): string {
  let n = String(raw ?? "").replace(/\D/g, "");
  if (n.startsWith("00")) n = n.slice(2);
  return n;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

Deno.serve(async (req) => {
  const headers = { ...cors(req), "Content-Type": "application/json" };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });

  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  if (req.method !== "POST") return json({ error: "Método não permitido" }, 405);

  const stripeKey = Deno.env.get("STRIPE_EU_SECRET_KEY");
  if (!stripeKey) return json({ error: "Stripe não configurado (STRIPE_EU_SECRET_KEY)." }, 500);
  const siteUrl = (Deno.env.get("PUBLIC_SITE_URL") ?? "https://iasinstituto.com.br").replace(/\/$/, "");

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "JSON inválido" }, 400);
  }

  const tipoId = String(body.tipo_id ?? "");
  const quantidade = Math.floor(Number(body.quantidade ?? 1));
  const nome = String(body.nome ?? "").trim().slice(0, 120);
  const email = String(body.email ?? "").trim().toLowerCase().slice(0, 200);
  const telefone = normalizaTelefone(body.telefone);
  const observacao = body.observacao ? String(body.observacao).slice(0, 500) : null;
  const valorCustom = body.valor_unitario_centavos;

  if (!tipoId) return json({ error: "Escolha um ingresso." }, 400);
  if (!Number.isInteger(quantidade) || quantidade < 1 || quantidade > 20) {
    return json({ error: "Quantidade deve ser de 1 a 20." }, 400);
  }
  if (nome.length < 2) return json({ error: "Informe o nome." }, 400);
  if (!EMAIL_RE.test(email)) return json({ error: "E-mail inválido." }, 400);
  if (telefone.length < 8 || telefone.length > 15) {
    return json({ error: "Telefone inválido. Use o código do país (ex.: +34 612 345 678)." }, 400);
  }

  // --- Admin? Só admin pode alterar o valor. ------------------------------------------
  let adminUserId: string | null = null;
  const authHeader = req.headers.get("authorization") ?? "";
  if (valorCustom !== undefined && valorCustom !== null) {
    const userClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData } = await userClient.auth.getUser();
    const { data: isAdmin } = await userClient.rpc("is_admin");
    if (!userData?.user || isAdmin !== true) {
      return json({ error: "Só administradores podem alterar o valor da cobrança." }, 403);
    }
    adminUserId = userData.user.id;
  }

  // --- Ingresso e evento -----------------------------------------------------------------
  const { data: tipo } = await supabase
    .from("ingresso_tipos")
    .select("id, nome, preco_centavos, capacidade, ativo, evento_id, ingresso_eventos(id, slug, titulo, moeda, ativo, data_evento, cidade)")
    .eq("id", tipoId)
    .maybeSingle();

  // deno-lint-ignore no-explicit-any
  const evento = (tipo as any)?.ingresso_eventos;
  if (!tipo || !evento) return json({ error: "Ingresso não encontrado." }, 404);
  // Admin pode cobrar ingresso/evento inativo (ex.: venda fechada no site, venda direta ainda aberta).
  if (!adminUserId && (!tipo.ativo || !evento.ativo)) {
    return json({ error: "Este ingresso não está mais à venda." }, 410);
  }

  let valorUnitario = tipo.preco_centavos as number;
  if (adminUserId) {
    const v = Math.round(Number(valorCustom));
    if (!Number.isFinite(v) || v < 50 || v > 10_000_00) {
      return json({ error: "Valor inválido (mínimo 0,50, máximo 10.000,00)." }, 400);
    }
    valorUnitario = v;
  }

  if (tipo.capacidade) {
    const { data: vendidos } = await supabase.rpc("ingresso_vendidos", { p_tipo_id: tipo.id });
    if ((vendidos ?? 0) + quantidade > tipo.capacidade) {
      return json({ error: "Ingressos esgotados para esta opção." }, 409);
    }
  }

  // --- Pedido pendente -------------------------------------------------------------------
  const { data: pedido, error: pedidoErr } = await supabase
    .from("ingresso_pedidos")
    .insert({
      evento_id: evento.id,
      tipo_id: tipo.id,
      tipo_nome: tipo.nome,
      quantidade,
      valor_unitario_centavos: valorUnitario,
      valor_total_centavos: valorUnitario * quantidade,
      moeda: evento.moeda,
      comprador_nome: nome,
      comprador_email: email,
      comprador_telefone: telefone,
      origem: adminUserId ? "admin" : "site",
      criado_por: adminUserId,
      observacao,
    })
    .select("id")
    .single();
  if (pedidoErr || !pedido) {
    console.error("[ingresso] erro criando pedido:", pedidoErr);
    return json({ error: "Não foi possível criar o pedido." }, 500);
  }

  // --- Stripe Checkout -------------------------------------------------------------------
  const volta = `${siteUrl}/entradas/${evento.slug}?pedido=${pedido.id}`;
  // Página pública: 30 min (segura a vaga). Admin: 24 h, para o cliente pagar com calma.
  const expiraEm = Math.floor(Date.now() / 1000) + (adminUserId ? 23 * 3600 : 31 * 60);
  const params = new URLSearchParams({
    mode: "payment",
    locale: "es",
    customer_email: email,
    expires_at: String(expiraEm),
    "line_items[0][quantity]": String(quantidade),
    "line_items[0][price_data][currency]": evento.moeda,
    "line_items[0][price_data][unit_amount]": String(valorUnitario),
    "line_items[0][price_data][product_data][name]": `${evento.titulo} — ${tipo.nome}`,
    "metadata[ingresso_pedido_id]": pedido.id,
    "metadata[origem]": "ingresso",
    "payment_intent_data[metadata][ingresso_pedido_id]": pedido.id,
    "payment_intent_data[description]": `${evento.titulo} — ${tipo.nome} x${quantidade}`,
    success_url: `${volta}&status=ok`,
    cancel_url: `${volta}&status=cancelado`,
  });

  const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${stripeKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": `ingresso-${pedido.id}`,
    },
    body: params.toString(),
  });
  const session = await stripeRes.json();

  if (!stripeRes.ok || !session?.url) {
    console.error("[ingresso] erro Stripe:", session?.error ?? session);
    await supabase.from("ingresso_pedidos").update({ status: "cancelado", observacao: `Erro Stripe: ${session?.error?.message ?? "desconhecido"}` }).eq("id", pedido.id);
    return json({ error: "Não foi possível abrir o pagamento. Tente de novo em instantes." }, 502);
  }

  await supabase
    .from("ingresso_pedidos")
    .update({ stripe_session_id: session.id, checkout_url: session.url, updated_at: new Date().toISOString() })
    .eq("id", pedido.id);

  // --- CRM (não bloqueia a venda se falhar) ----------------------------------------------
  try {
    const leadId = await registraLeadNoCrm(supabase, {
      nome, email, telefone,
      evento: evento.titulo,
      tipo: tipo.nome,
      total: (valorUnitario * quantidade) / 100,
      moeda: evento.moeda,
      origem: adminUserId ? "admin" : "site",
    });
    if (leadId) await supabase.from("ingresso_pedidos").update({ crm_lead_id: leadId }).eq("id", pedido.id);
  } catch (e) {
    console.error("[ingresso] falha registrando lead no CRM:", e);
  }

  return json({ url: session.url, pedido_id: pedido.id });
});

// deno-lint-ignore no-explicit-any
async function registraLeadNoCrm(supabase: any, d: {
  nome: string; email: string; telefone: string; evento: string; tipo: string;
  total: number; moeda: string; origem: string;
}): Promise<string | null> {
  const { data: board } = await supabase.from("crm_boards").select("id, name").eq("slug", CRM_BOARD_SLUG).maybeSingle();
  if (!board) return null;
  const { data: coluna } = await supabase
    .from("crm_columns").select("id, name").eq("board_id", board.id).eq("name", CRM_COLUNA_INICIAL).maybeSingle();
  if (!coluna) return null;

  const tags = ["Ingresso Stripe", d.evento, d.tipo];
  const valor = `${d.total.toFixed(2)} ${d.moeda.toUpperCase()}`;

  const { data: existente } = await supabase
    .from("crm_leads").select("id, tags").eq("board_id", board.id).eq("whatsapp", d.telefone).maybeSingle();

  if (existente) {
    const merged = Array.from(new Set([...(existente.tags ?? []), ...tags]));
    await supabase.from("crm_leads")
      .update({ email: d.email, tags: merged, evento: d.evento, last_interaction_at: new Date().toISOString() })
      .eq("id", existente.id);
    return existente.id;
  }

  const { data: lead, error } = await supabase
    .from("crm_leads")
    .insert({
      board_id: board.id,
      column_id: coluna.id,
      name: d.nome,
      whatsapp: d.telefone,
      email: d.email,
      evento: d.evento,
      source: "stripe_ingresso",
      tags,
      notes: `Checkout de ingresso (${d.origem}): ${d.tipo} — ${valor}`,
    })
    .select("id")
    .single();
  if (error || !lead) {
    console.error("[ingresso] erro criando lead:", error);
    return null;
  }

  await supabase.from("crm_activities").insert({
    lead_id: lead.id,
    board_id: board.id,
    board_name: board.name,
    activity_type: "lead_created",
    to_column_name: coluna.name,
    description: `${d.nome} abriu o checkout do ingresso ${d.tipo} (${valor})`,
    metadata: { source: "stripe_ingresso", evento: d.evento, origem: d.origem },
  });
  return lead.id;
}
