import { createClient } from "jsr:@supabase/supabase-js@2";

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
function bucketKey(stockType: string) {
  return stockType === "producao" ? "stockProducao" : "stock";
}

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
    // NOVO: lojista (venda direta) fecha pedido só pela tela de pagamento
    // (função lojista-checkout), que cobra antes de liberar a separação.
    if (profile.role === "client" && profile.access === "atacado") return json({ error: "Lojistas finalizam o pedido pela tela de pagamento." }, origin, 403);
    // Autocadastro ainda em análise: não compra até ser aprovado.
    if (profile.role === "client" && profile.access === "pendente") return json({ error: "Seu cadastro ainda está em análise." }, origin, 403);

    const body = await req.json();
    const { clientName, clientId, items, note, paymentCondition } = body;
    if (!items || !Array.isArray(items) || !items.length) return json({ error: "Carrinho vazio." }, origin, 400);

    const productIds = [...new Set(items.map((i: any) => i.productId).filter(Boolean))];
    const { data: products } = await admin.from("products").select("*").in("id", productIds);
    const prodMap = new Map((products || []).map((p: any) => [p.id, p]));

    const shortages: any[] = [];
    for (const it of items) {
      const p = prodMap.get(it.productId);
      const variant = p?.variants?.find((v: any) => v.id === it.variantId);
      const bucket = bucketKey(it.stockType);
      const available = variant?.[bucket]?.[it.size] || 0;
      if (available < it.qty) shortages.push({ model: it.model, color: it.color, size: it.size, requested: it.qty, available, stockType: it.stockType });
    }
    if (shortages.length) return json({ error: "Estoque insuficiente para um ou mais itens.", shortages }, origin, 409);

    for (const it of items) {
      const p = prodMap.get(it.productId);
      const variant = p.variants.find((v: any) => v.id === it.variantId);
      const bucket = bucketKey(it.stockType);
      if (!variant[bucket]) variant[bucket] = {};
      variant[bucket][it.size] = Math.max(0, (variant[bucket][it.size] || 0) - it.qty);
    }
    for (const p of prodMap.values()) {
      const { error: updErr } = await admin.from("products").update({ variants: (p as any).variants }).eq("id", (p as any).id);
      if (updErr) return json({ error: "Falha ao abater estoque: " + updErr.message }, origin, 500);
    }

    const orderId = uid("ord_");
    const now = new Date().toISOString();
    const orderItems = items.map((it: any) => ({
      model: it.model, category: it.category, color: it.color, size: it.size, qty: it.qty,
      price: it.price, costPrice: it.costPrice || 0, image: it.image || null, sku: it.sku || "",
      productId: it.productId, variantId: it.variantId, stockType: it.stockType || "pronta",
    }));
    const record = {
      id: orderId, date: now, client_name: clientName || profile.name, client_id: clientId || null,
      seller_name: profile.name, seller_role: profile.role, seller_username: profile.username,
      items: orderItems, status: "Enviado à fábrica",
      status_log: [{ status: "Enviado à fábrica", by: profile.name, when: now }],
      note: note || null,
      payment_condition: paymentCondition || null,
    };
    const { error: insErr } = await admin.from("orders").insert(record);
    if (insErr) return json({ error: insErr.message }, origin, 400);

    // Marca peças individuais (numeradas) como vendidas apenas para itens de
    // pronta entrega — peças "em produção" ainda não têm unidade física
    // rastreada até serem confirmadas em "Receber estoque".
    for (const it of items) {
      if ((it.stockType || "pronta") !== "pronta") continue;
      const { data: available } = await admin.from("stock_items")
        .select("id").eq("product_id", it.productId).eq("variant_id", it.variantId).eq("size", it.size)
        .is("order_id", null).order("seq", { ascending: true }).limit(it.qty);
      if (available && available.length) {
        await admin.from("stock_items").update({ order_id: orderId }).in("id", available.map((a: any) => a.id));
      }
    }

    return json({
      order: {
        id: orderId, date: now, clientName: record.client_name, clientId: record.client_id, sellerName: record.seller_name,
        sellerRole: record.seller_role, sellerUsername: record.seller_username,
        items: orderItems, status: record.status, statusLog: record.status_log, note: record.note,
        paymentCondition: record.payment_condition,
      },
    }, origin);
  } catch (e) {
    return json({ error: String(e) }, origin, 500);
  }
});
