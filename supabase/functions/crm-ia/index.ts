import { createClient } from "jsr:@supabase/supabase-js@2";

// IA do CRM: lê o histórico de um cartão do funil (compras, carrinho,
// anotações) e devolve o próximo passo sugerido + uma mensagem pronta para o
// WhatsApp. Usa a API da Anthropic (chave guardada no Supabase como
// ANTHROPIC_API_KEY — nunca vai para o navegador).
//
// Segurança: o cartão é lido com o login de quem chamou, então as mesmas
// regras do banco valem aqui (representante só consegue pedir sugestão para
// cartões da cartela dele).

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") || "";
const MODEL = Deno.env.get("CRM_IA_MODEL") || "claude-haiku-5-5";

const STAGES: Record<string, string> = {
  novo: "Novo contato", catalogo: "Catálogo enviado", negociando: "Negociando", fechado: "Pedido fechado", perdido: "Perdido",
};
const CANCELADOS = ["Pedido cancelado", "Pagamento expirado", "Aguardando pagamento"];
const SIZES = ["P", "M", "G", "GG"];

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
function brl(n: number) { return "R$ " + (n || 0).toFixed(2).replace(".", ","); }
function dias(a: string | Date, b: Date = new Date()) { return Math.round((b.getTime() - new Date(a).getTime()) / 86400000); }
function parseBRL(v: unknown) {
  if (typeof v === "number") return v;
  let s = String(v ?? "").replace(/[^0-9,.\-]/g, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  const n = parseFloat(s); return isNaN(n) ? 0 : n;
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  try {
    const authHeader = req.headers.get("authorization") || "";
    const token = authHeader.replace("Bearer ", "");
    if (!token) return json({ error: "Não autenticado." }, origin, 401);
    const { data: userData, error: userErr } = await createClient(SUPABASE_URL, ANON_KEY).auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: "Sessão inválida." }, origin, 401);

    const { dealId } = await req.json().catch(() => ({}));
    if (!dealId) return json({ error: "Cartão não informado." }, origin, 400);

    // Lê o cartão COM o login de quem chamou: se a regra do banco não deixa
    // essa pessoa ver o cartão, ele simplesmente não vem.
    const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: authHeader } } });
    const { data: deal } = await asUser.from("crm_deals").select("*").eq("id", String(dealId)).maybeSingle();
    if (!deal) return json({ error: "Cartão não encontrado ou sem permissão." }, origin, 404);

    if (!ANTHROPIC_API_KEY) {
      return json({ error: "A IA ainda não foi configurada: falta cadastrar a chave da Anthropic (ANTHROPIC_API_KEY) no Supabase." }, origin, 503);
    }
    // Evita gastar duas vezes com cliques repetidos.
    if (deal.ai_sugestao && deal.ai_at && Date.now() - new Date(deal.ai_at).getTime() < 60_000) {
      return json({ ok: true, sugestao: deal.ai_sugestao, ai_at: deal.ai_at, cache: true }, origin);
    }

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const [{ data: client }, { data: orders }, { data: acts }, { data: products }] = await Promise.all([
      deal.client_id ? admin.from("clients").select("buyer_name, nome_loja, cidade, uf, origem, created_at").eq("id", deal.client_id).maybeSingle() : Promise.resolve({ data: null }),
      deal.client_id ? admin.from("orders").select("id, date, status, items").eq("client_id", deal.client_id).order("date", { ascending: false }).limit(30) : Promise.resolve({ data: [] }),
      admin.from("crm_activities").select("kind, text, by_username, created_at").eq("deal_id", deal.id).order("created_at", { ascending: false }).limit(15),
      admin.from("products").select("model, category, price, variants"),
    ]);

    // ---- histórico de compras
    const validos = (orders || []).filter((o: any) => !CANCELADOS.includes(o.status || ""));
    const totalPedido = (o: any) => (o.items || []).reduce((a: number, it: any) => a + parseBRL(it.price) * (Number(it.qty) || 0), 0);
    const pecasPedido = (o: any) => (o.items || []).reduce((a: number, it: any) => a + (Number(it.qty) || 0), 0);
    const datas = validos.map((o: any) => new Date(o.date)).sort((a: Date, b: Date) => a.getTime() - b.getTime());
    const intervalos = datas.slice(1).map((d: Date, i: number) => dias(datas[i], d));
    const intervaloMedio = intervalos.length ? Math.round(intervalos.reduce((a: number, b: number) => a + b, 0) / intervalos.length) : null;
    const faturamento = validos.reduce((a: number, o: any) => a + totalPedido(o), 0);
    const modelosComprados: Record<string, number> = {};
    validos.forEach((o: any) => (o.items || []).forEach((it: any) => { modelosComprados[it.model] = (modelosComprados[it.model] || 0) + (Number(it.qty) || 0); }));
    const favoritos = Object.entries(modelosComprados).sort((a, b) => b[1] - a[1]).slice(0, 5);

    // ---- estoque disponível agora (pronta entrega)
    const estoqueModelo = (p: any) => (p.variants || []).reduce((a: number, v: any) => a + SIZES.reduce((s, t) => s + (Number(v.stock?.[t]) || 0), 0), 0);
    const ativos = (products || []).filter((p: any) => String(p.model || "").trim().toUpperCase() !== "TESTE" && estoqueModelo(p) > 0);
    const estoqueFavoritos = favoritos.map(([m]) => {
      const p = ativos.find((x: any) => x.model === m);
      return `${m}: ${p ? estoqueModelo(p) + " peças em estoque" : "sem estoque agora"}`;
    });
    const novidades = ativos.filter((p: any) => !modelosComprados[p.model])
      .sort((a: any, b: any) => estoqueModelo(b) - estoqueModelo(a)).slice(0, 6)
      .map((p: any) => `${p.model} (${p.category}, ${brl(parseBRL(p.price))}, ${estoqueModelo(p)} peças)`);

    const linhas: string[] = [];
    linhas.push(`Canal: ${deal.canal === "varejo" ? "VAREJO (cliente final da loja física/site)" : "ATACADO (lojista que revende)"}`);
    linhas.push(`Cliente: ${deal.nome}${deal.cidade ? " — " + deal.cidade : ""}`);
    linhas.push(`Etapa atual no funil: ${STAGES[deal.stage] || deal.stage} (há ${dias(deal.stage_changed_at)} dia(s))`);
    linhas.push(`Origem do cartão: ${deal.origem}. Cartão aberto há ${dias(deal.created_at)} dia(s).`);
    if (deal.valor) linhas.push(`Valor em negociação: ${brl(Number(deal.valor))}`);
    if (deal.notes) linhas.push(`Anotações do vendedor: ${deal.notes}`);
    if (client) linhas.push(`Cadastro: ${client.origem === "autocadastro" ? "se cadastrou sozinha pelo app" : "cadastrada pela equipe"}${client.created_at ? ", há " + dias(client.created_at) + " dia(s)" : ""}.`);
    if (validos.length) {
      linhas.push(`Compras: ${validos.length} pedido(s), total ${brl(faturamento)}, ticket médio ${brl(faturamento / validos.length)}, média de ${Math.round(validos.reduce((a: number, o: any) => a + pecasPedido(o), 0) / validos.length)} peças por pedido.`);
      linhas.push(`Última compra há ${dias(datas[datas.length - 1])} dia(s).${intervaloMedio ? ` Costuma comprar a cada ~${intervaloMedio} dias.` : ""}`);
      linhas.push(`Modelos que mais comprou: ${favoritos.map(([m, q]) => `${m} (${q} pç)`).join("; ")}`);
      linhas.push(`Estoque atual desses modelos: ${estoqueFavoritos.join("; ")}`);
    } else if (deal.client_id) {
      linhas.push("Ainda não fez nenhum pedido.");
    }
    if (novidades.length) linhas.push(`Modelos com estoque que ela ainda não comprou: ${novidades.join("; ")}`);
    if (acts?.length) linhas.push("Últimos registros do cartão (mais recente primeiro):\n" + acts.map((a: any) => `- ${new Date(a.created_at).toLocaleDateString("pt-BR")} [${a.kind}] ${a.text}`).join("\n"));

    const system = `Você é o assistente comercial da Mallô, confecção brasileira de moda fitness que vende no ATACADO para lojistas (pedido mínimo, revenda) e no VAREJO para a cliente final (loja física e site).
Seu trabalho: olhar o histórico de UM cliente do funil e dizer ao vendedor qual é o próximo passo mais útil AGORA, e deixar pronta uma mensagem curta de WhatsApp.
Regras:
- Português do Brasil, tom próximo e educado, sem exageros nem emojis em excesso (no máximo 1).
- Mensagem de WhatsApp com no máximo 4 frases, chamando a cliente pelo primeiro nome quando houver, e com um convite claro (ver o catálogo, fechar a reposição, tirar dúvida).
- Só cite modelos, preços e estoque que aparecem nos dados. Nunca invente desconto, prazo ou condição.
- Se o cartão já está "Pedido fechado", foque em pós-venda e na próxima reposição.
- Seja concreto: diga o que fazer, quando e por quê, em poucas linhas.`;

    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 900,
        system,
        tools: [{
          name: "sugestao",
          description: "Registra a sugestão de próximo passo para o vendedor.",
          input_schema: {
            type: "object",
            properties: {
              resumo: { type: "string", description: "1 frase sobre a situação da cliente." },
              proximo_passo: { type: "string", description: "O que o vendedor deve fazer agora, em até 3 frases." },
              prioridade: { type: "string", enum: ["alta", "media", "baixa"] },
              etapa_sugerida: { type: "string", enum: Object.keys(STAGES), description: "Etapa em que o cartão deveria estar depois desse passo." },
              mensagem_whatsapp: { type: "string", description: "Mensagem pronta para enviar no WhatsApp." },
            },
            required: ["resumo", "proximo_passo", "prioridade", "etapa_sugerida", "mensagem_whatsapp"],
          },
        }],
        tool_choice: { type: "tool", name: "sugestao" },
        messages: [{ role: "user", content: linhas.join("\n") }],
      }),
    });
    const out = await resp.json().catch(() => null);
    if (!resp.ok) {
      const msg = out?.error?.message || `Erro ${resp.status}`;
      return json({ error: "A IA não respondeu agora: " + msg }, origin, 502);
    }
    const sug = (out?.content || []).find((c: any) => c.type === "tool_use")?.input;
    if (!sug) return json({ error: "A IA não devolveu uma sugestão. Tente de novo." }, origin, 502);

    const agora = new Date().toISOString();
    await admin.from("crm_deals").update({ ai_sugestao: sug, ai_at: agora }).eq("id", deal.id);
    const { data: prof } = await admin.from("profiles").select("username").eq("id", userData.user.id).maybeSingle();
    await admin.from("crm_activities").insert({ deal_id: deal.id, kind: "ia", text: `IA: ${sug.proximo_passo}`, by_username: prof?.username || null });
    return json({ ok: true, sugestao: sug, ai_at: agora }, origin);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, origin, 500);
  }
});
