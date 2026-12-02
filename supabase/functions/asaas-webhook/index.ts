import { createClient } from "jsr:@supabase/supabase-js@2";
import { asaas, AsaasError, cancelCardCharge, cancelPayment, PAID_STATUSES } from "../_shared/asaas.ts";

// Aviso de pagamento do Asaas. Duas travas de segurança:
//  1) o token secreto (ASAAS_WEBHOOK_TOKEN) tem de bater com o cabeçalho asaas-access-token;
//  2) mesmo assim, o status da cobrança é conferido direto na API do Asaas —
//     um aviso falso nunca marca pedido como pago.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ok = (extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ received: true, ...extra }), { status: 200, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("ok");

  const expected = Deno.env.get("ASAAS_WEBHOOK_TOKEN");
  if (!expected || req.headers.get("asaas-access-token") !== expected) {
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  }

  const payload = await req.json().catch(() => ({}));
  const event = String(payload?.event || "");
  const paymentId = payload?.payment?.id;
  // Qualquer evento de cobrança serve de gatilho; quem decide se foi pago é a
  // consulta ao Asaas logo abaixo (inclui "receber em dinheiro" feito no painel).
  if (!paymentId || !event.startsWith("PAYMENT_") || event.includes("DELETED")) return ok({ ignored: event });

  try {
    const pay = await asaas(`/payments/${paymentId}`);
    if (!PAID_STATUSES.has(pay.status)) return ok({ ignored: "não pago", status: pay.status });

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    let order: any = null;
    if (pay.externalReference) {
      ({ data: order } = await admin.from("orders").select("*").eq("id", pay.externalReference).maybeSingle());
    }
    if (!order) {
      const filters = [`asaas_pix_payment_id.eq.${pay.id}`, `asaas_card_payment_id.eq.${pay.id}`];
      if (pay.installment) filters.push(`asaas_card_installment_id.eq.${pay.installment}`);
      ({ data: order } = await admin.from("orders").select("*").or(filters.join(",")).maybeSingle());
    }
    if (!order || order.channel !== "lojista") return ok({ ignored: "pedido não encontrado" });

    const method = pay.billingType === "PIX" ? "PIX" : "CREDIT_CARD";
    const { data: res, error } = await admin.rpc("lojista_confirm_payment", {
      p_order_id: order.id, p_method: method, p_installments: method === "PIX" ? 1 : (order.card_installments || 1),
    });
    if (error) throw error;

    // Pagou por um meio: a outra cobrança deixa de valer
    if (method === "PIX") await cancelCardCharge(order);
    else await cancelPayment(order.asaas_pix_payment_id);

    return ok({ order: order.id, result: res });
  } catch (e) {
    // Cobrança apagada/inexistente: não há o que fazer (não pedir reenvio)
    if (e instanceof AsaasError && (e.status === 404 || e.status === 400)) return ok({ ignored: "cobrança não encontrada" });
    // Erro temporário: responde 500 para o Asaas tentar de novo mais tarde
    console.error("Erro no webhook do Asaas:", e);
    return new Response(JSON.stringify({ error: "retry" }), { status: 500 });
  }
});
