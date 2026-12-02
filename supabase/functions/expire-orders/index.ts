import { createClient } from "jsr:@supabase/supabase-js@2";
import { asaas, cancelCardCharge, cancelPayment, PAID_STATUSES } from "../_shared/asaas.ts";

// Roda a cada minuto (agendado no banco). Para cada pedido de lojista cujo
// prazo de pagamento acabou:
//  - se foi pago agora mesmo (aviso ainda não chegou), confirma o pagamento;
//  - senão, cancela as cobranças no Asaas e devolve as peças ao estoque.
// Só mexe em pedidos que JÁ venceram, então chamar a mais não causa dano.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

async function paidCharge(ids: (string | null)[]) {
  for (const id of ids) {
    if (!id) continue;
    try {
      const p = await asaas(`/payments/${id}`);
      if (PAID_STATUSES.has(p.status)) return p;
    } catch (e) { console.warn("Não consegui consultar a cobrança", id, String(e)); }
  }
  return null;
}

Deno.serve(async () => {
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const { data: due, error } = await admin.from("orders")
    .select("id, card_installments, asaas_pix_payment_id, asaas_card_payment_id, asaas_card_installment_id")
    .eq("payment_status", "pending").lt("payment_expires_at", new Date().toISOString()).limit(50);
  if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500 });

  let expired = 0, confirmed = 0;
  for (const o of due || []) {
    const paid = await paidCharge([o.asaas_pix_payment_id, o.asaas_card_payment_id]);
    if (paid) {
      const method = paid.billingType === "PIX" ? "PIX" : "CREDIT_CARD";
      await admin.rpc("lojista_confirm_payment", { p_order_id: o.id, p_method: method, p_installments: method === "PIX" ? 1 : (o.card_installments || 1) });
      if (method === "PIX") await cancelCardCharge(o); else await cancelPayment(o.asaas_pix_payment_id);
      confirmed++;
      continue;
    }
    await cancelPayment(o.asaas_pix_payment_id);
    await cancelCardCharge(o);
    const { data: rel } = await admin.rpc("lojista_release_order", { p_order_id: o.id, p_status: "Pagamento expirado" });
    if (rel?.ok) expired++;
  }
  return new Response(JSON.stringify({ expired, confirmed }), { headers: { "Content-Type": "application/json" } });
});
