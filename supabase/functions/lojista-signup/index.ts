import { createClient } from "jsr:@supabase/supabase-js@2";

// Autocadastro da lojista (sem login). Cria:
//  - o login (e-mail + senha que ela escolheu), já confirmado;
//  - o perfil como cliente "pendente" (vê a vitrine, mas sem preços);
//  - o cadastro de cliente (CPF/CNPJ, endereço) já ligado ao login.
// Os preços só aparecem depois que a Mallô aprova no Painel ADM.
// Proteções: limite de tentativas por IP e no total, campo-isca para robôs,
// CPF/CNPJ válido e único, e captcha (se TURNSTILE_SECRET_KEY estiver configurado).

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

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
const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "");
const clean = (s: unknown, max = 200) => String(s ?? "").trim().slice(0, max);

function cpfValido(c: string) {
  if (c.length !== 11 || /^(\d)\1+$/.test(c)) return false;
  for (const t of [9, 10]) {
    let s = 0;
    for (let i = 0; i < t; i++) s += Number(c[i]) * (t + 1 - i);
    const d = ((s * 10) % 11) % 10;
    if (d !== Number(c[t])) return false;
  }
  return true;
}
function cnpjValido(c: string) {
  if (c.length !== 14 || /^(\d)\1+$/.test(c)) return false;
  const calc = (n: number) => {
    const pesos = n === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const s = pesos.reduce((a, p, i) => a + Number(c[i]) * p, 0);
    const r = s % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return calc(12) === Number(c[12]) && calc(13) === Number(c[13]);
}
function slug(s: string) {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "").slice(0, 14) || "loja";
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, origin, 405);

  try {
    const b = await req.json().catch(() => ({}));
    // Campo-isca: invisível para pessoas, robôs costumam preencher
    if (clean(b.website)) return json({ ok: true }, origin);

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "desconhecido";

    // Limites: 15 por IP por hora e 100 no total por dia
    const umaHora = new Date(Date.now() - 3600_000).toISOString();
    const umDia = new Date(Date.now() - 86400_000).toISOString();
    const { count: porIp } = await admin.from("signup_attempts").select("id", { count: "exact", head: true }).eq("ip", ip).gte("created_at", umaHora);
    const { count: total } = await admin.from("signup_attempts").select("id", { count: "exact", head: true }).gte("created_at", umDia);
    if ((porIp || 0) >= 15 || (total || 0) >= 100) {
      return json({ error: "Muitas tentativas de cadastro agora. Tente de novo mais tarde ou fale com a gente no WhatsApp." }, origin, 429);
    }
    await admin.from("signup_attempts").insert({ ip });

    // Captcha (Cloudflare Turnstile), quando a chave secreta estiver configurada
    const tsSecret = Deno.env.get("TURNSTILE_SECRET_KEY");
    if (tsSecret) {
      const form = new FormData();
      form.append("secret", tsSecret);
      form.append("response", clean(b.captchaToken, 4000));
      if (ip !== "desconhecido") form.append("remoteip", ip);
      const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
      const v = await r.json().catch(() => ({}));
      if (!v?.success) return json({ error: "A verificação de segurança falhou. Recarregue a página e tente de novo." }, origin, 400);
    }

    // ---------- validação ----------
    const tipo = b.tipo === "PF" ? "PF" : "PJ";
    const doc = digits(b.documento);
    const nome = clean(b.nome, 80), sobrenome = clean(b.sobrenome, 80);
    const nomeLoja = clean(b.nomeLoja, 120), razaoSocial = clean(b.razaoSocial, 160);
    const email = clean(b.email, 160).toLowerCase();
    const whatsapp = digits(b.whatsapp);
    const instagram = clean(b.instagram, 80).replace(/^@/, "");
    const cep = digits(b.cep);
    const logradouro = clean(b.logradouro, 160), numero = clean(b.numero, 20), complemento = clean(b.complemento, 80);
    const bairro = clean(b.bairro, 80), cidade = clean(b.cidade, 80), uf = clean(b.uf, 2).toUpperCase();
    const senha = String(b.senha || "");

    const erros: string[] = [];
    if (tipo === "PJ" && !cnpjValido(doc)) erros.push("CNPJ inválido");
    if (tipo === "PF" && !cpfValido(doc)) erros.push("CPF inválido");
    if (!nome || !sobrenome) erros.push("nome e sobrenome");
    if (tipo === "PJ" && !razaoSocial) erros.push("razão social");
    if (!nomeLoja) erros.push(tipo === "PJ" ? "nome da loja" : "nome da sua loja ou marca");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) erros.push("e-mail válido");
    if (whatsapp.length < 10 || whatsapp.length > 13) erros.push("WhatsApp com DDD");
    if (cep.length !== 8 || !logradouro || !numero || !bairro || !cidade || uf.length !== 2) erros.push("endereço completo");
    if (senha.length < 8) erros.push("senha com pelo menos 8 caracteres");
    if (!b.aceiteDados) erros.push("concordar com o uso dos dados para análise do cadastro");
    if (erros.length) return json({ error: "Confira: " + erros.join(", ") + "." }, origin, 400);

    // CNPJ: confere na Receita (BrasilAPI) se existe e está ATIVO.
    // Se a consulta estiver fora do ar, segue só com a validação dos dígitos.
    if (tipo === "PJ") {
      try {
        const r = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${doc}`, { signal: AbortSignal.timeout(6000) });
        if (r.status === 404) return json({ error: "Este CNPJ não foi encontrado na Receita Federal. Confira os números." }, origin, 400);
        if (r.ok) {
          const d = await r.json();
          const sit = String(d?.descricao_situacao_cadastral || "").toUpperCase();
          if (sit && sit !== "ATIVA") return json({ error: `Este CNPJ não está ativo na Receita (situação: ${sit}). Fale com a gente no WhatsApp.` }, origin, 400);
        }
      } catch { /* consulta indisponível */ }
    }

    // CPF/CNPJ já com login de lojista?
    const campoDoc = tipo === "PJ" ? "cnpj" : "cpf";
    const { data: existentes } = await admin.from("clients").select("id, cnpj, cpf, rep_username");
    const mesmoDoc = (existentes || []).filter((c: any) => digits(c[campoDoc]) === doc);
    if (mesmoDoc.length) {
      const { data: contas } = await admin.from("client_accounts").select("username").in("client_id", mesmoDoc.map((c: any) => c.id));
      if (contas && contas.length) {
        return json({ error: `Já existe um cadastro com este ${tipo === "PJ" ? "CNPJ" : "CPF"}. Entre com seu e-mail e senha, ou fale com a gente no WhatsApp.` }, origin, 409);
      }
    }

    // ---------- cria o login ----------
    const { data: created, error: createErr } = await admin.auth.admin.createUser({ email, password: senha, email_confirm: true });
    if (createErr || !created?.user) {
      const jaExiste = /already|registered|exists/i.test(createErr?.message || "");
      return json({ error: jaExiste ? "Este e-mail já tem cadastro. Use \"Entrar\" ou fale com a gente no WhatsApp." : "Não foi possível criar seu acesso agora. Tente de novo." }, origin, jaExiste ? 409 : 400);
    }
    const userId = created.user.id;

    let username = `loj_${slug(nomeLoja)}`;
    for (let i = 0; i < 20; i++) {
      const { data: ex } = await admin.from("profiles").select("id").eq("username", username).maybeSingle();
      if (!ex) break;
      username = `loj_${slug(nomeLoja)}${Math.random().toString(36).slice(2, 5)}`;
    }

    const desfaz = async () => { await admin.auth.admin.deleteUser(userId); };
    const { error: profErr } = await admin.from("profiles").insert({ id: userId, username, name: nomeLoja, role: "client", access: "pendente" });
    if (profErr) { await desfaz(); return json({ error: "Não foi possível concluir o cadastro agora. Tente de novo." }, origin, 500); }

    // Reaproveita o cadastro de cliente se o CPF/CNPJ já existia (ex.: cliente de representante)
    let clientId = mesmoDoc[0]?.id as string | undefined;
    const dadosCliente: Record<string, unknown> = {
      buyer_name: `${nome} ${sobrenome}`, razao_social: tipo === "PJ" ? razaoSocial : null, nome_loja: nomeLoja,
      email, whatsapp, phone: whatsapp, instagram: instagram || null,
      cep, logradouro, numero, complemento: complemento || null, bairro, cidade, uf,
      address: `${logradouro}, ${numero}${complemento ? " - " + complemento : ""} - ${bairro}, ${cidade}/${uf} - CEP ${cep}`,
      aceita_novidades: !!b.aceitaNovidades,
    };
    if (clientId) {
      await admin.from("clients").update({ nome_loja: nomeLoja, aceita_novidades: !!b.aceitaNovidades }).eq("id", clientId);
    } else {
      clientId = "cli_" + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
      const { error: cliErr } = await admin.from("clients").insert({ id: clientId, [campoDoc]: doc, origem: "autocadastro", ...dadosCliente });
      if (cliErr) {
        await admin.from("profiles").delete().eq("id", userId); await desfaz();
        return json({ error: "Não foi possível salvar seus dados agora. Tente de novo." }, origin, 500);
      }
    }
    await admin.from("client_accounts").upsert({ username, client_id: clientId, updated_at: new Date().toISOString() });

    return json({ ok: true, email }, origin);
  } catch (e) {
    console.error("Erro no autocadastro:", e);
    return json({ error: "Não foi possível concluir o cadastro agora. Tente de novo." }, origin, 500);
  }
});
