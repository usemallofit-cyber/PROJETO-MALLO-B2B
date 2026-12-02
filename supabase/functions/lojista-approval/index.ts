import { createClient } from "jsr:@supabase/supabase-js@2";

// Aprovar ou recusar um autocadastro de lojista (só admin/admincentral).
//  - approve: libera os preços e a compra (acesso "atacado")
//  - reject:  apaga o login; o cadastro de cliente criado pelo autocadastro
//             também é apagado se não tiver nenhum pedido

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

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  try {
    const token = (req.headers.get("authorization") || "").replace("Bearer ", "");
    if (!token) return json({ error: "Não autenticado." }, origin, 401);
    const { data: userData, error: userErr } = await createClient(SUPABASE_URL, ANON_KEY).auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: "Sessão inválida." }, origin, 401);

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const { data: caller } = await admin.from("profiles").select("role").eq("id", userData.user.id).single();
    if (!caller || !["admin", "admincentral"].includes(caller.role)) return json({ error: "Sem permissão." }, origin, 403);

    const { action, username } = await req.json().catch(() => ({}));
    const { data: target } = await admin.from("profiles").select("id, role, access").eq("username", String(username || "")).maybeSingle();
    if (!target || target.role !== "client") return json({ error: "Cadastro não encontrado." }, origin, 404);

    if (action === "approve") {
      const { error } = await admin.from("profiles").update({ access: "atacado" }).eq("id", target.id);
      if (error) return json({ error: error.message }, origin, 400);
      return json({ ok: true, access: "atacado" }, origin);
    }

    if (action === "reject") {
      if (target.access !== "pendente") return json({ error: "Só dá para recusar cadastros em análise." }, origin, 409);
      const { data: acct } = await admin.from("client_accounts").select("client_id").eq("username", username).maybeSingle();
      await admin.from("client_accounts").delete().eq("username", username);
      if (acct?.client_id) {
        const { data: cli } = await admin.from("clients").select("id, origem").eq("id", acct.client_id).maybeSingle();
        const { count } = await admin.from("orders").select("id", { count: "exact", head: true }).eq("client_id", acct.client_id);
        if (cli?.origem === "autocadastro" && !count) await admin.from("clients").delete().eq("id", acct.client_id);
      }
      await admin.from("profiles").delete().eq("id", target.id);
      await admin.auth.admin.deleteUser(target.id);
      return json({ ok: true }, origin);
    }

    return json({ error: "Ação desconhecida." }, origin, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, origin, 500);
  }
});
