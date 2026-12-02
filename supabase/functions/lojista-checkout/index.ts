import { createClient } from "jsr:@supabase/supabase-js@2";
import { asaas, AsaasError, cancelCardCharge, cancelPayment, todaySP } from "../_shared/asaas.ts";

// Checkout da lojista (venda direta):
//  - create: reserva as peças por alguns minutos e gera o Pix
//  - card:   gera o link de pagamento no cartão (com parcelas)
//  - cancel: a lojista desistiu — devolve as peças ao estoque
// O preço é sempre calculado no servidor; o que vem do navegador é só
// produto, cor, tamanho e quantidade.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;

function cors(origin: string | null) {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}
function json(body: unknown, origin: string | null, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(origin), "Content-Type": "application/json" } });
}
function uid(prefix = "") {
  return prefix + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
}
const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "");

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });

  try {
    const token = (req.headers.get("authorization") || "").replace("Bearer ", "");
    if (!token) return json({ error: "Não autenticado." }, origin, 401);
    const anonClient = createClient(SUPABASE_URL, ANON_KEY);
    const { data: userData, error: userErr } = await anonClient.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: "Sessão inválida." }, origin, 401);

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const { data: profile } = await admin.from("profiles").select("username, name, role, access").eq("id", userData.user.id).single();
    if (!profile) return json({ error: "Perfil não encontrado." }, origin, 403);
    if (profile.role !== "client" || profile.access !== "atacado") {
      return json({ error: "Esta área é só para lojistas com acesso de atacado." }, origin, 403);
    }

    const body = await req.json().catch(() => ({}));
    const action = body.action || "create";

    const { data: settings } = await admin.from("settings")
      .select("lojista_min_order, lojista_max_installments, lojista_payment_minutes").eq("id", 1).maybeSingle();
    const maxInstallments = Math.max(1, Number(settings?.lojista_max_installments ?? 3));
    const minutes = Math.max(1, Number(settings?.lojista_payment_minutes ?? 15));

    // ---------------- criar pedido + Pix ----------------
    if (action === "create") {
      const rawItems = Array.isArray(body.items) ? body.items : [];
      if (!rawItems.length) return json({ error: "Carrinho vazio." }, origin, 400);
      if (rawItems.length > 200) return json({ error: "Carrinho grande demais." }, origin, 400);
      const items = rawItems.map((it: any) => ({
        productId: String(it?.productId || ""), variantId: String(it?.variantId || ""),
        size: String(it?.size || ""), qty: Math.floor(Number(it?.qty) || 0),
      }));
      if (items.some((it: any) => !it.productId || !it.variantId || !it.size || it.qty < 1 || it.qty > 999)) {
        return json({ error: "Há itens inválidos no carrinho." }, origin, 400);
      }

      const { data: account } = await admin.from("client_accounts").select("client_id, min_order").eq("username", profile.username).maybeSingle();
      const { data: client } = account?.client_id
        ? await admin.from("clients").select("*").eq("id", account.client_id).maybeSingle()
        : { data: null };
      const doc = digits(client?.cnpj) || digits(client?.cpf);
      if (!client || (doc.length !== 11 && doc.length !== 14)) {
        return json({ error: "Seu cadastro ainda não está completo para pagar online (falta CPF ou CNPJ). Fale com a gente no WhatsApp." }, origin, 400);
      }

      const minOrder = account?.min_order ?? settings?.lojista_min_order ?? 500;
      const orderId = uid("loj_");
      const clientName = client.buyer_name || client.razao_social || profile.name;
      const { data: reserved, error: rErr } = await admin.rpc("lojista_reserve_order", {
        p_order_id: orderId, p_username: profile.username, p_seller_name: profile.name || profile.username,
        p_client_id: client.id, p_client_name: clientName, p_items: items, p_min: minOrder,
        p_minutes: minutes, p_note: String(body.note || "").slice(0, 1000),
      });
      if (rErr) return json({ error: "Não foi possível reservar as peças: " + rErr.message }, origin, 500);
      if (reserved?.error) return json(reserved, origin, reserved.shortages ? 409 : 400);

      try {
        let customerId = client.asaas_customer_id as string | null;
        const createCustomer = async () => {
          const c = await asaas("/customers", {
            method: "POST",
            body: JSON.stringify({
              name: client.razao_social || client.buyer_name || profile.name,
              cpfCnpj: doc,
              email: client.email || undefined,
              mobilePhone: digits(client.whatsapp || client.phone) || undefined,
              externalReference: client.id,
              notificationDisabled: true,
            }),
          });
          await admin.from("clients").update({ asaas_customer_id: c.id }).eq("id", client.id);
          return c.id as string;
        };
        if (!customerId) customerId = await createCustomer();

        const chargeBody = (customer: string) => JSON.stringify({
          customer, billingType: "PIX", value: Number(reserved.total), dueDate: todaySP(),
          description: `Pedido ${orderId} - Mallô atacado`, externalReference: orderId,
        });
        let pay;
        try {
          pay = await asaas("/payments", { method: "POST", body: chargeBody(customerId) });
        } catch (e) {
          // cliente apagado no Asaas (comum ao trocar sandbox/produção): recria uma vez
          if (e instanceof AsaasError && e.status === 400 && /customer|cliente/i.test(e.message)) {
            customerId = await createCustomer();
            pay = await asaas("/payments", { method: "POST", body: chargeBody(customerId) });
          } else throw e;
        }
        const qr = await asaas(`/payments/${pay.id}/pixQrCode`);
        await admin.from("orders").update({
          asaas_pix_payment_id: pay.id, pix_qr_image: qr.encodedImage || null, pix_copy_paste: qr.payload || null,
        }).eq("id", orderId);

        return json({
          order: {
            id: orderId, total: reserved.total, expiresAt: reserved.expires_at, items: reserved.items,
            pixQrImage: qr.encodedImage || null, pixCopyPaste: qr.payload || null, maxInstallments,
          },
        }, origin);
      } catch (e) {
        // Não deixa as peças presas se o Asaas falhar
        await admin.rpc("lojista_release_order", { p_order_id: orderId, p_status: "Pedido cancelado" });
        return json({ error: "Não foi possível gerar o pagamento agora. " + String((e as Error).message || e) }, origin, 502);
      }
    }

    // As outras ações mexem num pedido que já existe — só da própria lojista
    const orderId = String(body.orderId || "");
    const { data: order } = await admin.from("orders").select("*").eq("id", orderId).eq("seller_username", profile.username).maybeSingle();
    if (!order || order.channel !== "lojista") return json({ error: "Pedido não encontrado." }, origin, 404);

    // ---------------- link do cartão ----------------
    if (action === "card") {
      if (order.payment_status !== "pending" || new Date(order.payment_expires_at).getTime() < Date.now()) {
        return json({ error: "Este pedido não está mais aguardando pagamento." }, origin, 409);
      }
      const n = Math.min(maxInstallments, Math.max(1, Math.floor(Number(body.installments) || 1)));
      if (order.card_invoice_url && order.card_installments === n) return json({ invoiceUrl: order.card_invoice_url, installments: n }, origin);

      const { data: client } = await admin.from("clients").select("asaas_customer_id").eq("id", order.client_id).maybeSingle();
      if (!client?.asaas_customer_id) return json({ error: "Cadastro de pagamento não encontrado. Gere o pedido de novo." }, origin, 409);

      if (order.asaas_card_payment_id) await cancelCardCharge(order);
      const total = Number(order.payment_total);
      const base = {
        customer: client.asaas_customer_id, billingType: "CREDIT_CARD", dueDate: todaySP(),
        description: `Pedido ${order.id} - Mallô atacado`, externalReference: order.id,
      };
      const pay = await asaas("/payments", {
        method: "POST",
        body: JSON.stringify(n > 1 ? { ...base, installmentCount: n, totalValue: total } : { ...base, value: total }),
      });
      await admin.from("orders").update({
        asaas_card_payment_id: pay.id, asaas_card_installment_id: pay.installment || null,
        card_invoice_url: pay.invoiceUrl || null, card_installments: n,
      }).eq("id", order.id);
      return json({ invoiceUrl: pay.invoiceUrl, installments: n }, origin);
    }

    // ---------------- desistir ----------------
    if (action === "cancel") {
      if (order.payment_status !== "pending") return json({ ok: false, paymentStatus: order.payment_status }, origin);
      await cancelPayment(order.asaas_pix_payment_id);
      await cancelCardCharge(order);
      const { data: rel } = await admin.rpc("lojista_release_order", { p_order_id: order.id, p_status: "Pedido cancelado" });
      return json(rel || { ok: true }, origin);
    }

    return json({ error: "Ação desconhecida." }, origin, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, origin, 500);
  }
});
