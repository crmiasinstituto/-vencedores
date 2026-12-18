// stripe-ingresso-webhook
//
// Recebe os eventos do Stripe (conta em euro) para ingressos criados pelo
// stripe-ingresso-checkout. Configurar no Stripe: Developers -> Webhooks -> endpoint
//   https://<projeto>.supabase.co/functions/v1/stripe-ingresso-webhook
// com os eventos:
//   checkout.session.completed
//   checkout.session.async_payment_succeeded
//   checkout.session.async_payment_failed
//   checkout.session.expired
//   charge.refunded
//
// Signing secret (whsec_... desse endpoint): cadastrado na tela /admin/ingressos
// (tabela ingresso_stripe_config) ou, na falta, no secret STRIPE_EU_WEBHOOK_SECRET.
// verify_jwt = false em supabase/config.toml: quem chama é o Stripe, sem JWT do Supabase.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CRM_BOARD_SLUG = "ingressos-eventos";
const COLUNA_PAGO = "Ingresso pago";
const COLUNA_REEMBOLSO = "Reembolsado";
const TOLERANCIA_SEGUNDOS = 300;

function iguaisTempoConstante(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function assinaturaValida(payload: string, header: string, secret: string): Promise<boolean> {
  const partes = header.split(",").map((p) => p.trim());
  const t = partes.find((p) => p.startsWith("t="))?.slice(2);
  const assinaturas = partes.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!t || assinaturas.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCIA_SEGUNDOS) return false;

  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  const esperado = Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return assinaturas.some((s) => iguaisTempoConstante(s, esperado));
}

const ok = (body: unknown = { received: true }) =>
  new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Método não permitido", { status: 405 });

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  // Signing secret cadastrado na tela /admin/ingressos; senão, o secret do Supabase.
  const { data: cfg } = await supabase.from("ingresso_stripe_config").select("webhook_secret").eq("id", 1).maybeSingle();
  const secret = cfg?.webhook_secret || Deno.env.get("STRIPE_EU_WEBHOOK_SECRET");
  if (!secret) {
    console.error("[ingresso-webhook] signing secret não configurado");
    return new Response("Webhook não configurado", { status: 500 });
  }

  const payload = await req.text();
  if (!(await assinaturaValida(payload, req.headers.get("stripe-signature") ?? "", secret))) {
    return new Response("Assinatura inválida", { status: 400 });
  }

  const event = JSON.parse(payload);
  const obj = event.data?.object ?? {};
  console.log(`[ingresso-webhook] ${event.type} ${event.id}`);

  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const pedidoId = obj.metadata?.ingresso_pedido_id;
        if (!pedidoId) return ok({ ignorado: "não é ingresso" });
        // completed com boleto/transferência ainda não pago: espera o async_payment_succeeded.
        if (obj.payment_status !== "paid") return ok({ aguardando: obj.payment_status });
        await marcaPago(supabase, pedidoId, obj, event.id);
        break;
      }

      case "checkout.session.async_payment_failed":
      case "checkout.session.expired": {
        const pedidoId = obj.metadata?.ingresso_pedido_id;
        if (!pedidoId) return ok({ ignorado: "não é ingresso" });
        await supabase
          .from("ingresso_pedidos")
          .update({ status: "expirado", updated_at: new Date().toISOString() })
          .eq("id", pedidoId)
          .eq("status", "pendente");
        break;
      }

      case "charge.refunded": {
        // Só reembolso total muda o status; parcial fica registrado no próprio Stripe.
        if (!obj.refunded || !obj.payment_intent) return ok({ ignorado: "reembolso parcial" });
        const { data: pedidos } = await supabase
          .from("ingresso_pedidos")
          .update({ status: "reembolsado", updated_at: new Date().toISOString() })
          .eq("stripe_payment_intent_id", obj.payment_intent)
          .eq("status", "pago")
          .select("id, crm_lead_id, comprador_nome, tipo_nome");
        for (const p of pedidos ?? []) {
          await moveLead(supabase, p.crm_lead_id, COLUNA_REEMBOLSO, `Reembolso do ingresso ${p.tipo_nome} (${p.comprador_nome})`);
        }
        break;
      }

      default:
        return ok({ ignorado: event.type });
    }
    return ok();
  } catch (e) {
    console.error("[ingresso-webhook] erro:", e);
    // 500 faz o Stripe tentar de novo; o processamento é idempotente.
    return new Response(JSON.stringify({ error: String(e) }), { status: 500 });
  }
});

// deno-lint-ignore no-explicit-any
async function marcaPago(supabase: any, pedidoId: string, session: any, eventId: string) {
  const agora = new Date().toISOString();
  // Só atualiza quem ainda não está pago: reentregas do Stripe não duplicam nada.
  const { data: pedido, error } = await supabase
    .from("ingresso_pedidos")
    .update({
      status: "pago",
      pago_em: agora,
      stripe_payment_intent_id: session.payment_intent ?? null,
      stripe_session_id: session.id,
      updated_at: agora,
    })
    .eq("id", pedidoId)
    .in("status", ["pendente", "expirado", "cancelado"])
    .select("id, crm_lead_id, comprador_nome, comprador_email, comprador_telefone, tipo_nome, quantidade, valor_total_centavos, moeda, ingresso_eventos(titulo)")
    .maybeSingle();
  if (error) throw error;
  if (!pedido) return; // já estava pago

  const valor = `${(pedido.valor_total_centavos / 100).toFixed(2)} ${String(pedido.moeda).toUpperCase()}`;
  const titulo = pedido.ingresso_eventos?.titulo ?? "Evento";

  await moveLead(
    supabase,
    pedido.crm_lead_id,
    COLUNA_PAGO,
    `Pagou ${pedido.quantidade}x ${pedido.tipo_nome} — ${valor}`,
    ["Ingresso pago"],
  );

  // Mesmo log usado por Eduzz/Kirvano, para aparecer junto nas conferências de webhook.
  await supabase.from("webhook_event_log").insert({
    provider: "stripe_eu",
    event_type: "ingresso_pago",
    dedupe_key: eventId,
    customer_name: pedido.comprador_nome,
    customer_email: pedido.comprador_email,
    customer_phone: pedido.comprador_telefone,
    product_name: `${titulo} — ${pedido.tipo_nome}`,
    amount: pedido.valor_total_centavos / 100,
    crm_lead_id: pedido.crm_lead_id,
    raw_payload: { session_id: session.id, payment_intent: session.payment_intent, moeda: pedido.moeda },
  }).then(({ error: e }: { error: unknown }) => e && console.error("[ingresso-webhook] log:", e));
}

// deno-lint-ignore no-explicit-any
async function moveLead(supabase: any, leadId: string | null, colunaNome: string, descricao: string, novasTags: string[] = []) {
  if (!leadId) return;
  const { data: board } = await supabase.from("crm_boards").select("id, name").eq("slug", CRM_BOARD_SLUG).maybeSingle();
  if (!board) return;
  const { data: coluna } = await supabase
    .from("crm_columns").select("id, name").eq("board_id", board.id).eq("name", colunaNome).maybeSingle();
  if (!coluna) return;

  const { data: lead } = await supabase
    .from("crm_leads").select("id, tags, column_id").eq("id", leadId).maybeSingle();
  if (!lead || lead.column_id === coluna.id) return;
  const { data: colunaAnterior } = lead.column_id
    ? await supabase.from("crm_columns").select("name").eq("id", lead.column_id).maybeSingle()
    : { data: null };

  const tags = Array.from(new Set([...(lead.tags ?? []), ...novasTags]));
  await supabase
    .from("crm_leads")
    .update({ column_id: coluna.id, tags, last_interaction_at: new Date().toISOString() })
    .eq("id", leadId);

  await supabase.from("crm_activities").insert({
    lead_id: leadId,
    board_id: board.id,
    board_name: board.name,
    activity_type: "column_change",
    from_column_name: colunaAnterior?.name ?? null,
    to_column_name: coluna.name,
    description: descricao,
    metadata: { source: "stripe_ingresso" },
  });
}
