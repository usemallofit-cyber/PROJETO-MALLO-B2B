import React, { useState, useEffect, useMemo, useCallback } from "react";
import { supabase } from "./supabaseClient";
import { Plus, X, MessageCircle, RefreshCw, Search, Trash2, Phone, MapPin, User, Store, ShoppingBag, Clock } from "lucide-react";

// CRM da Mallô — funil de vendas no estilo Pipedrive, com uma aba para o
// ATACADO (lojistas) e outra para o VAREJO (cliente final / loja física).
// Os cartões do atacado nascem sozinhos (cadastro novo, carrinho aberto,
// recompra) pela função crm_sync do banco; quem pode ver cada cartão é
// decidido pelas regras do próprio banco (representante só vê a cartela dele).

const T = {
  ink: "#17161A", inkSoft: "#232228", ivory: "#F6F1E8", ivorySoft: "#EDE6D8",
  wine: "#8C3A3A", wineDark: "#6E2C2C", sand: "#C9B08A", graphite: "#5A564C",
  line: "#DCD2BE", ok: "#4B6355",
};

const STAGE_KEYS = ["novo", "catalogo", "negociando", "fechado"];
const STAGE_LABELS = {
  atacado: { novo: "Novo contato", catalogo: "Catálogo enviado", negociando: "Negociando", fechado: "Pedido fechado", perdido: "Perdido" },
  varejo: { novo: "Novo contato", catalogo: "Atendimento", negociando: "Negociando", fechado: "Venda fechada", perdido: "Perdido" },
};
const ORIGEM_LABELS = { cadastro: "Cadastro no app", carrinho: "Carrinho aberto", recompra: "Recompra", base: "Cliente da base", manual: "Manual", site: "Site" };
const ORIGEM_COLORS = { cadastro: "#2F6F8F", carrinho: "#B5651D", recompra: T.ok, base: T.graphite, manual: T.graphite, site: "#6B4C9A" };
const CANCELADOS = ["Pedido cancelado", "Pagamento expirado", "Aguardando pagamento"];

function brl(n) { return "R$ " + (Number(n) || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function parseValor(v) {
  if (typeof v === "number") return v;
  let s = String(v ?? "").replace(/[^0-9,.\-]/g, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  const n = parseFloat(s); return isNaN(n) ? 0 : n;
}
function diasDesde(d) { if (!d) return null; return Math.max(0, Math.floor((Date.now() - new Date(d).getTime()) / 86400000)); }
function textoDias(n) { return n === null ? "" : n === 0 ? "hoje" : n === 1 ? "há 1 dia" : `há ${n} dias`; }
// WhatsApp precisa do número com DDI. Números brasileiros de 10/11 dígitos
// ganham o 55 na frente.
function waNumber(tel) {
  const d = String(tel || "").replace(/\D/g, "");
  if (d.length === 10 || d.length === 11) return "55" + d;
  return d.length >= 12 ? d : "";
}
function waLink(tel, msg) { const n = waNumber(tel); return n ? `https://wa.me/${n}?text=${encodeURIComponent(msg || "")}` : ""; }

// Mensagens prontas para o WhatsApp, por etapa do funil. {nome} vira o
// primeiro nome do cliente.
function modelosMensagem(deal) {
  const nome = String(deal.nome || "").trim().split(/\s+/)[0] || "";
  const oi = nome ? `Oi, ${nome}! ` : "Oi! ";
  if (deal.canal === "varejo") return [
    { titulo: "Primeiro contato", texto: `${oi}Aqui é da Mallô Fitness. Chegaram peças novas e lembrei de você. Quer que eu te mande as fotos?` },
    { titulo: "Retomar conversa", texto: `${oi}Conseguiu ver as peças que te mandei? Separo o seu tamanho para você?` },
    { titulo: "Pós-venda", texto: `${oi}Obrigada pela compra! Gostou das peças? Qualquer coisa, estou por aqui.` },
  ];
  return [
    { titulo: "Boas-vindas", texto: `${oi}Aqui é da Mallô Fitness. Vi seu cadastro no nosso catálogo de atacado. Posso te ajudar a montar seu primeiro pedido?` },
    { titulo: "Enviar catálogo", texto: `${oi}Te mandei o link do catálogo atualizado da Mallô com as peças em pronta entrega. Qualquer dúvida sobre grade ou tamanhos, me chama!` },
    { titulo: "Carrinho aberto", texto: `${oi}Vi que você separou algumas peças no carrinho do catálogo. Quer ajuda para fechar o pedido ou ajustar a grade?` },
    { titulo: "Reposição", texto: `${oi}Já faz um tempinho do seu último pedido. Chegaram reposições e novidades. Quer que eu te mande o que tem em pronta entrega?` },
    { titulo: "Pós-venda", texto: `${oi}Seu pedido chegou certinho? Como as peças estão saindo na loja?` },
  ];
}

const inputStyle = { width: "100%", border: `1px solid ${T.line}`, borderRadius: 3, padding: "9px 10px", fontSize: 13.5, outline: "none", background: "#fff", boxSizing: "border-box", fontFamily: "inherit" };
const labelStyle = { display: "block", fontSize: 10.5, color: T.graphite, textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 4, marginTop: 10 };
const btnPrimary = { display: "inline-flex", alignItems: "center", gap: 6, background: T.wine, color: "#fff", border: "none", borderRadius: 3, padding: "9px 16px", fontSize: 13, cursor: "pointer" };
const btnGhost = { display: "inline-flex", alignItems: "center", gap: 5, background: "#fff", color: T.graphite, border: `1px solid ${T.line}`, borderRadius: 3, padding: "7px 11px", fontSize: 12, cursor: "pointer" };
const overlayStyle = { position: "fixed", inset: 0, background: "rgba(23,22,26,0.55)", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 60, padding: "24px 12px", overflowY: "auto" };

export default function CRMPanel({ session, users = {}, clients = [], orders = [] }) {
  const isStaff = session.role === "admin" || session.role === "admincentral";
  const [canal, setCanal] = useState("atacado");
  const [deals, setDeals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [erro, setErro] = useState("");
  const [busca, setBusca] = useState("");
  const [dono, setDono] = useState(isStaff ? "" : session.username);
  const [verPerdidos, setVerPerdidos] = useState(false);
  const [aberto, setAberto] = useState(null);   // id do cartão aberto
  const [novo, setNovo] = useState(false);
  const [dragId, setDragId] = useState(null);
  const [dragOver, setDragOver] = useState(null);

  // Quem pode ser responsável por um cartão: equipe interna e representantes.
  const responsaveis = useMemo(() => Object.entries(users)
    .filter(([, u]) => ["admin", "admincentral", "representante"].includes(u.role))
    .map(([username, u]) => ({ username, name: u.name || username, role: u.role }))
    .sort((a, b) => a.name.localeCompare(b.name)), [users]);
  const nomeDe = useCallback((username) => users[username]?.name || username || "Sem responsável", [users]);

  const carregar = useCallback(async (sincronizar = true) => {
    setLoading(true); setErro("");
    try {
      if (sincronizar) {
        const { error: e1 } = await supabase.rpc("crm_sync");
        if (e1) console.warn("crm_sync:", e1.message);
      }
      const { data, error } = await supabase.from("crm_deals").select("*").order("position").order("created_at", { ascending: false });
      if (error) throw error;
      setDeals(data || []);
    } catch (e) {
      setErro(/relation .*crm_deals.* does not exist/i.test(e.message || "")
        ? "As tabelas do CRM ainda não foram criadas no banco."
        : "Não consegui carregar o CRM agora: " + (e.message || e));
    }
    setLoading(false);
  }, []);
  useEffect(() => { carregar(true); }, [carregar]);

  const filtrados = useMemo(() => {
    const q = busca.trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
    return deals.filter((d) => d.canal === canal)
      .filter((d) => !dono || (dono === "__none__" ? !d.owner_username : d.owner_username === dono))
      .filter((d) => !q || `${d.nome} ${d.cidade || ""} ${d.telefone || ""}`.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").includes(q));
  }, [deals, canal, dono, busca]);

  const colunas = verPerdidos ? [...STAGE_KEYS, "perdido"] : STAGE_KEYS;
  const labels = STAGE_LABELS[canal];

  async function registrar(dealId, kind, text) {
    const { error } = await supabase.from("crm_activities").insert({ deal_id: dealId, kind, text, by_username: session.username });
    if (error) console.warn("atividade:", error.message);
  }

  async function salvarDeal(id, patch, atividade) {
    const antes = deals.find((d) => d.id === id);
    setDeals((list) => list.map((d) => d.id === id ? { ...d, ...patch } : d));
    const { data, error } = await supabase.from("crm_deals").update(patch).eq("id", id).select().maybeSingle();
    if (error || !data) {
      setDeals((list) => list.map((d) => d.id === id ? antes : d));
      alert("Não foi possível salvar: " + (error?.message || "sem permissão para este cartão."));
      return false;
    }
    setDeals((list) => list.map((d) => d.id === id ? data : d));
    if (atividade) await registrar(id, atividade.kind, atividade.text);
    return true;
  }

  async function moverPara(id, stage) {
    const d = deals.find((x) => x.id === id);
    if (!d || d.stage === stage) return;
    let patch = { stage };
    if (stage === "perdido") {
      const motivo = prompt("Por que este cliente foi perdido? (opcional)");
      if (motivo === null) return;
      patch.lost_reason = motivo || null;
    }
    await salvarDeal(id, patch, { kind: "etapa", text: `Movido para "${STAGE_LABELS[d.canal][stage]}"${patch.lost_reason ? ` — motivo: ${patch.lost_reason}` : ""}` });
  }

  const totalAberto = filtrados.filter((d) => !["fechado", "perdido"].includes(d.stage)).reduce((a, d) => a + Number(d.valor || 0), 0);
  const fechadosMes = filtrados.filter((d) => d.stage === "fechado" && d.closed_at && new Date(d.closed_at).getMonth() === new Date().getMonth() && new Date(d.closed_at).getFullYear() === new Date().getFullYear());
  const parados = filtrados.filter((d) => !["fechado", "perdido"].includes(d.stage) && diasDesde(d.stage_changed_at) >= 7).length;

  return (
    <div>
      {/* Atacado / Varejo */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 16 }}>
        <div style={{ display: "flex", background: T.ivorySoft, borderRadius: 4, padding: 3 }}>
          {[{ id: "atacado", label: "Atacado", icon: Store }, { id: "varejo", label: "Varejo", icon: ShoppingBag }].map((c) => {
            const Icon = c.icon; const ativo = canal === c.id;
            return (
              <button key={c.id} onClick={() => setCanal(c.id)} style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 16px", border: "none", borderRadius: 3, cursor: "pointer", fontSize: 13, background: ativo ? T.wine : "transparent", color: ativo ? "#fff" : T.graphite, fontWeight: ativo ? 600 : 400 }}>
                <Icon size={14} /> {c.label} <span style={{ fontSize: 11, opacity: 0.8 }}>({deals.filter((d) => d.canal === c.id && !["fechado", "perdido"].includes(d.stage)).length})</span>
              </button>
            );
          })}
        </div>
        <div style={{ flex: 1 }} />
        <button onClick={() => carregar(true)} style={btnGhost} title="Atualizar e buscar cadastros e carrinhos novos"><RefreshCw size={13} /> Atualizar</button>
        <button onClick={() => setNovo(true)} style={btnPrimary}><Plus size={14} /> Novo cartão</button>
      </div>

      {/* Filtros e resumo */}
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 14 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, background: "#fff", border: `1px solid ${T.line}`, borderRadius: 3, padding: "0 10px", minWidth: 200, flex: "1 1 200px", maxWidth: 320 }}>
          <Search size={14} color={T.graphite} />
          <input value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar cliente, cidade, telefone" style={{ ...inputStyle, border: "none", padding: "8px 0" }} />
        </div>
        {isStaff && (
          <select value={dono} onChange={(e) => setDono(e.target.value)} style={{ ...inputStyle, width: "auto", minWidth: 190 }}>
            <option value="">Todos os responsáveis</option>
            <option value={session.username}>Meus cartões</option>
            <option value="__none__">Sem responsável</option>
            {responsaveis.filter((r) => r.username !== session.username).map((r) => <option key={r.username} value={r.username}>{r.name}{r.role === "representante" ? " (representante)" : ""}</option>)}
          </select>
        )}
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, color: T.graphite, cursor: "pointer" }}>
          <input type="checkbox" checked={verPerdidos} onChange={(e) => setVerPerdidos(e.target.checked)} /> Mostrar perdidos
        </label>
      </div>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 18 }}>
        <Resumo titulo="Em negociação" valor={brl(totalAberto)} />
        <Resumo titulo={canal === "atacado" ? "Pedidos fechados no mês" : "Vendas fechadas no mês"} valor={`${fechadosMes.length} · ${brl(fechadosMes.reduce((a, d) => a + Number(d.valor || 0), 0))}`} />
        <Resumo titulo="Parados há 7+ dias" valor={String(parados)} alerta={parados > 0} />
      </div>

      {erro && <div style={{ background: "#FBEAEA", border: "1px solid #E5B5B5", color: T.wineDark, padding: 14, borderRadius: 4, fontSize: 13, marginBottom: 14 }}>{erro}</div>}
      {loading && !deals.length && <div style={{ padding: 30, textAlign: "center", color: T.graphite, fontSize: 13 }}>Carregando o funil…</div>}

      {/* Kanban */}
      <div style={{ display: "flex", gap: 12, overflowX: "auto", paddingBottom: 12, alignItems: "flex-start" }}>
        {colunas.map((stage) => {
          const cards = filtrados.filter((d) => d.stage === stage);
          const soma = cards.reduce((a, d) => a + Number(d.valor || 0), 0);
          return (
            <div key={stage}
              onDragOver={(e) => { e.preventDefault(); setDragOver(stage); }}
              onDragLeave={() => setDragOver((s) => s === stage ? null : s)}
              onDrop={(e) => { e.preventDefault(); setDragOver(null); if (dragId) moverPara(dragId, stage); setDragId(null); }}
              style={{ flex: "0 0 260px", minWidth: 260, background: dragOver === stage ? "#EADFCB" : T.ivorySoft, borderRadius: 5, padding: 10, minHeight: 200, transition: "background .15s" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 10, padding: "0 2px" }}>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: stage === "perdido" ? T.graphite : T.ink, textTransform: "uppercase", letterSpacing: 0.5 }}>{labels[stage]} <span style={{ color: T.graphite, fontWeight: 400 }}>{cards.length}</span></div>
                <div style={{ fontSize: 11.5, color: T.graphite }}>{soma ? brl(soma) : ""}</div>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {cards.map((d) => (
                  <Cartao key={d.id} d={d} dono={nomeDe(d.owner_username)} mostrarDono={isStaff}
                    onOpen={() => setAberto(d.id)}
                    onDragStart={() => setDragId(d.id)} onDragEnd={() => { setDragId(null); setDragOver(null); }} />
                ))}
                {!cards.length && <div style={{ fontSize: 12, color: T.graphite, textAlign: "center", padding: "18px 6px", border: `1px dashed ${T.line}`, borderRadius: 4 }}>Arraste um cartão para cá</div>}
              </div>
            </div>
          );
        })}
      </div>

      {aberto && deals.find((d) => d.id === aberto) && (
        <FichaCartao
          deal={deals.find((d) => d.id === aberto)} session={session} isStaff={isStaff}
          responsaveis={responsaveis} nomeDe={nomeDe}
          client={clients.find((c) => c.id === deals.find((d) => d.id === aberto)?.client_id)}
          orders={orders}
          onClose={() => setAberto(null)}
          onSave={salvarDeal} onMove={moverPara} onRegistrar={registrar}
          onExcluir={async (id) => {
            if (!confirm("Excluir este cartão e todo o histórico dele? Isso não pode ser desfeito.")) return;
            const { error } = await supabase.from("crm_deals").delete().eq("id", id);
            if (error) { alert("Não foi possível excluir: " + error.message); return; }
            setDeals((list) => list.filter((d) => d.id !== id)); setAberto(null);
          }}
        />
      )}
      {novo && (
        <NovoCartao canal={canal} session={session} isStaff={isStaff} responsaveis={responsaveis} clients={clients}
          onClose={() => setNovo(false)}
          onCriado={(row) => { setDeals((list) => [row, ...list]); setNovo(false); setAberto(row.id); }}
          onRegistrar={registrar} />
      )}
    </div>
  );
}

function Resumo({ titulo, valor, alerta }) {
  return (
    <div style={{ background: "#fff", border: `1px solid ${alerta ? "#E8C58F" : T.line}`, borderRadius: 4, padding: "10px 14px", minWidth: 150 }}>
      <div style={{ fontSize: 10.5, textTransform: "uppercase", letterSpacing: 0.5, color: T.graphite }}>{titulo}</div>
      <div style={{ fontSize: 16, color: alerta ? "#8A5A12" : T.ink, marginTop: 2, fontWeight: 600 }}>{valor}</div>
    </div>
  );
}

function Cartao({ d, dono, mostrarDono, onOpen, onDragStart, onDragEnd }) {
  const parado = diasDesde(d.stage_changed_at);
  return (
    <div draggable onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; onDragStart(); }} onDragEnd={onDragEnd} onClick={onOpen}
      style={{ background: "#fff", border: `1px solid ${T.line}`, borderLeft: `3px solid ${parado !== null && parado >= 7 && !["fechado", "perdido"].includes(d.stage) ? "#B3261E" : T.line}`, borderRadius: 4, padding: "10px 11px", cursor: "pointer", boxShadow: "0 1px 2px rgba(0,0,0,0.04)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600, color: T.ink, lineHeight: 1.25 }}>{d.nome}</div>
        {Number(d.valor) > 0 && <div style={{ fontSize: 12, color: T.ok, whiteSpace: "nowrap", fontWeight: 600 }}>{brl(d.valor)}</div>}
      </div>
      {d.cidade && <div style={{ fontSize: 11.5, color: T.graphite, marginTop: 3, display: "flex", alignItems: "center", gap: 4 }}><MapPin size={11} /> {d.cidade}</div>}
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 7, flexWrap: "wrap" }}>
        <span style={{ fontSize: 10.5, padding: "2px 7px", borderRadius: 10, background: (ORIGEM_COLORS[d.origem] || T.graphite) + "18", color: ORIGEM_COLORS[d.origem] || T.graphite }}>{ORIGEM_LABELS[d.origem] || d.origem}</span>
        {!["fechado", "perdido"].includes(d.stage) && parado !== null && (
          <span style={{ fontSize: 10.5, color: parado >= 7 ? "#B3261E" : T.graphite, display: "flex", alignItems: "center", gap: 3 }}><Clock size={10} /> {textoDias(parado)}</span>
        )}
      </div>
      {mostrarDono && <div style={{ fontSize: 11, color: T.graphite, marginTop: 6, display: "flex", alignItems: "center", gap: 4 }}><User size={10} /> {dono}</div>}
    </div>
  );
}

function Modal({ titulo, onClose, children, largura = 720 }) {
  useEffect(() => {
    const esc = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", esc); return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
  return (
    <div style={overlayStyle} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={{ background: T.ivory, borderRadius: 6, width: "100%", maxWidth: largura, overflow: "hidden" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 18px", borderBottom: `1px solid ${T.line}`, background: "#fff" }}>
          <div style={{ fontFamily: "Georgia, serif", fontSize: 18, color: T.ink }}>{titulo}</div>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: T.graphite, display: "flex" }}><X size={18} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

function FichaCartao({ deal, session, isStaff, responsaveis, nomeDe, client, orders, onClose, onSave, onMove, onRegistrar, onExcluir }) {
  const [form, setForm] = useState(() => ({ nome: deal.nome || "", telefone: deal.telefone || "", cidade: deal.cidade || "", valor: Number(deal.valor) ? Number(deal.valor).toFixed(2).replace(".", ",") : "", notes: deal.notes || "", owner_username: deal.owner_username || "" }));
  const [atividades, setAtividades] = useState([]);
  const [nota, setNota] = useState("");
  const [mensagem, setMensagem] = useState("");
  const labels = STAGE_LABELS[deal.canal];

  const carregarAtividades = useCallback(async () => {
    const { data } = await supabase.from("crm_activities").select("*").eq("deal_id", deal.id).order("created_at", { ascending: false }).limit(60);
    setAtividades(data || []);
  }, [deal.id]);
  useEffect(() => { carregarAtividades(); }, [carregarAtividades]);

  // Histórico de compras do cliente (só pedidos que essa pessoa já pode ver).
  const compras = useMemo(() => {
    if (!deal.client_id) return null;
    const lista = orders.filter((o) => o.clientId === deal.client_id && !CANCELADOS.includes(o.status)).sort((a, b) => new Date(b.date) - new Date(a.date));
    const total = (o) => (o.items || []).reduce((a, it) => a + parseValor(it.price) * (Number(it.qty) || 0), 0);
    const fat = lista.reduce((a, o) => a + total(o), 0);
    const modelos = {};
    lista.forEach((o) => (o.items || []).forEach((it) => { modelos[it.model] = (modelos[it.model] || 0) + (Number(it.qty) || 0); }));
    return { lista, fat, total, ultima: lista[0]?.date, favoritos: Object.entries(modelos).sort((a, b) => b[1] - a[1]).slice(0, 4) };
  }, [deal.client_id, orders]);

  const alterado = form.nome !== (deal.nome || "") || form.telefone !== (deal.telefone || "") || form.cidade !== (deal.cidade || "")
    || Math.abs(parseValor(form.valor) - Number(deal.valor || 0)) > 0.001 || form.notes !== (deal.notes || "") || form.owner_username !== (deal.owner_username || "");

  async function salvar() {
    if (!form.nome.trim()) { alert("Informe o nome do cliente."); return; }
    const patch = { nome: form.nome.trim(), telefone: form.telefone.trim() || null, cidade: form.cidade.trim() || null, valor: parseValor(form.valor), notes: form.notes.trim() || null };
    if (isStaff) patch.owner_username = form.owner_username || null;
    const trocouDono = isStaff && (form.owner_username || "") !== (deal.owner_username || "");
    const ok = await onSave(deal.id, patch, trocouDono ? { kind: "sistema", text: `Responsável: ${nomeDe(form.owner_username) }` } : null);
    if (ok) carregarAtividades();
  }

  async function adicionarNota(kind = "nota", texto = nota) {
    if (!texto.trim()) return;
    await onRegistrar(deal.id, kind, texto.trim());
    if (kind === "nota") setNota("");
    carregarAtividades();
  }

  function abrirWhatsApp() {
    const link = waLink(form.telefone || deal.telefone, mensagem);
    if (!link) { alert("Este cartão não tem um telefone de WhatsApp válido. Preencha o telefone com DDD e salve."); return; }
    window.open(link, "_blank", "noopener");
    adicionarNota("whatsapp", `WhatsApp aberto${mensagem ? `: "${mensagem.slice(0, 140)}${mensagem.length > 140 ? "…" : ""}"` : ""}`);
  }

  const iconeKind = { nota: "📝", whatsapp: "💬", ligacao: "📞", etapa: "➡️", sistema: "•" };

  return (
    <Modal titulo={deal.nome} onClose={onClose} largura={860}>
      <div style={{ display: "flex", flexWrap: "wrap" }}>
        {/* Coluna esquerda: dados */}
        <div style={{ flex: "1 1 330px", padding: 18, borderRight: `1px solid ${T.line}`, minWidth: 0 }}>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
            {[...STAGE_KEYS, "perdido"].map((s) => (
              <button key={s} onClick={() => onMove(deal.id, s)} style={{ fontSize: 11.5, padding: "5px 9px", borderRadius: 12, cursor: "pointer", border: `1px solid ${deal.stage === s ? T.wine : T.line}`, background: deal.stage === s ? T.wine : "#fff", color: deal.stage === s ? "#fff" : T.graphite }}>{labels[s]}</button>
            ))}
          </div>
          <div style={{ fontSize: 11.5, color: T.graphite, marginBottom: 4 }}>
            {deal.canal === "atacado" ? "Atacado" : "Varejo"} · {ORIGEM_LABELS[deal.origem] || deal.origem} · nesta etapa {textoDias(diasDesde(deal.stage_changed_at))}
            {deal.stage === "perdido" && deal.lost_reason ? ` · motivo: ${deal.lost_reason}` : ""}
          </div>

          <label style={labelStyle}>Nome</label>
          <input value={form.nome} onChange={(e) => setForm({ ...form, nome: e.target.value })} style={inputStyle} />
          <div style={{ display: "flex", gap: 10 }}>
            <div style={{ flex: 1 }}>
              <label style={labelStyle}>WhatsApp / telefone</label>
              <input value={form.telefone} onChange={(e) => setForm({ ...form, telefone: e.target.value })} placeholder="(11) 99999-0000" style={inputStyle} />
            </div>
            <div style={{ flex: 1 }}>
              <label style={labelStyle}>Valor (R$)</label>
              <input value={form.valor} onChange={(e) => setForm({ ...form, valor: e.target.value })} placeholder="0,00" style={inputStyle} />
            </div>
          </div>
          <label style={labelStyle}>Cidade</label>
          <input value={form.cidade} onChange={(e) => setForm({ ...form, cidade: e.target.value })} style={inputStyle} />
          {isStaff ? (
            <>
              <label style={labelStyle}>Responsável</label>
              <select value={form.owner_username} onChange={(e) => setForm({ ...form, owner_username: e.target.value })} style={inputStyle}>
                <option value="">Sem responsável</option>
                {responsaveis.map((r) => <option key={r.username} value={r.username}>{r.name}{r.role === "representante" ? " (representante)" : ""}</option>)}
              </select>
            </>
          ) : (
            <div style={{ fontSize: 12, color: T.graphite, marginTop: 10 }}>Responsável: {nomeDe(deal.owner_username)}</div>
          )}
          <label style={labelStyle}>Anotações fixas</label>
          <textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={3} placeholder="Preferências, tamanhos que mais vende, melhor horário…" style={{ ...inputStyle, resize: "vertical" }} />
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 12, gap: 8 }}>
            {isStaff ? <button onClick={() => onExcluir(deal.id)} style={{ ...btnGhost, color: T.wineDark }}><Trash2 size={13} /> Excluir</button> : <span />}
            <button onClick={salvar} disabled={!alterado} style={{ ...btnPrimary, opacity: alterado ? 1 : 0.5, cursor: alterado ? "pointer" : "default" }}>Salvar alterações</button>
          </div>

          {compras && (
            <div style={{ marginTop: 18, background: "#fff", border: `1px solid ${T.line}`, borderRadius: 4, padding: 12 }}>
              <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.5, color: T.graphite, marginBottom: 6 }}>Histórico de compras</div>
              {compras.lista.length ? (
                <>
                  <div style={{ fontSize: 13, color: T.ink }}>{compras.lista.length} pedido(s) · {brl(compras.fat)} · ticket médio {brl(compras.fat / compras.lista.length)}</div>
                  <div style={{ fontSize: 12, color: T.graphite, marginTop: 3 }}>Última compra {textoDias(diasDesde(compras.ultima))}</div>
                  {compras.favoritos.length > 0 && <div style={{ fontSize: 12, color: T.graphite, marginTop: 6 }}>Mais compra: {compras.favoritos.map(([m, q]) => `${m} (${q})`).join(", ")}</div>}
                  <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 3 }}>
                    {compras.lista.slice(0, 5).map((o) => (
                      <div key={o.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: T.graphite }}>
                        <span>{new Date(o.date).toLocaleDateString("pt-BR")} · {o.status}</span><span>{brl(compras.total(o))}</span>
                      </div>
                    ))}
                  </div>
                </>
              ) : <div style={{ fontSize: 12.5, color: T.graphite }}>Ainda não fez pedidos.</div>}
              {client && (client.instagram || client.email) && <div style={{ fontSize: 12, color: T.graphite, marginTop: 8 }}>{[client.instagram, client.email].filter(Boolean).join(" · ")}</div>}
            </div>
          )}
        </div>

        {/* Coluna direita: WhatsApp e histórico */}
        <div style={{ flex: "1 1 360px", padding: 18, minWidth: 0 }}>
          <div style={{ background: "#fff", border: `1px solid ${T.line}`, borderRadius: 5, padding: 12 }}>
            <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.5, color: T.graphite, marginBottom: 8 }}>Mensagens prontas</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {modelosMensagem(deal).map((m) => (
                <button key={m.titulo} onClick={() => setMensagem(m.texto)} style={{ ...btnGhost, padding: "5px 9px", fontSize: 11.5 }}>{m.titulo}</button>
              ))}
            </div>
          </div>

          <div style={{ marginTop: 14 }}>
            <label style={{ ...labelStyle, marginTop: 0 }}>Mensagem para o WhatsApp</label>
            <textarea value={mensagem} onChange={(e) => setMensagem(e.target.value)} rows={4} placeholder="Escreva a mensagem ou escolha uma pronta acima" style={{ ...inputStyle, resize: "vertical" }} />
            <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
              <button onClick={abrirWhatsApp} style={{ ...btnPrimary, background: "#1F7A4D" }}><MessageCircle size={14} /> Abrir no WhatsApp</button>
              <button onClick={() => { const t = prompt("Resumo da ligação:"); if (t) adicionarNota("ligacao", t); }} style={btnGhost}><Phone size={13} /> Registrar ligação</button>
            </div>
          </div>

          <div style={{ marginTop: 18 }}>
            <label style={{ ...labelStyle, marginTop: 0 }}>Histórico</label>
            <div style={{ display: "flex", gap: 6 }}>
              <input value={nota} onChange={(e) => setNota(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") adicionarNota(); }} placeholder="Escreva uma anotação e tecle Enter" style={inputStyle} />
              <button onClick={() => adicionarNota()} style={btnGhost}>Anotar</button>
            </div>
            <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8, maxHeight: 300, overflowY: "auto" }}>
              {atividades.map((a) => (
                <div key={a.id} style={{ fontSize: 12.5, color: T.ink, borderLeft: `2px solid ${T.line}`, paddingLeft: 8 }}>
                  <div>{iconeKind[a.kind] || "•"} {a.text}</div>
                  <div style={{ fontSize: 10.5, color: T.graphite, marginTop: 2 }}>{new Date(a.created_at).toLocaleString("pt-BR")}{a.by_username ? ` · ${nomeDe(a.by_username)}` : " · automático"}</div>
                </div>
              ))}
              {!atividades.length && <div style={{ fontSize: 12, color: T.graphite }}>Nenhum registro ainda.</div>}
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function NovoCartao({ canal, session, isStaff, responsaveis, clients, onClose, onCriado, onRegistrar }) {
  const [form, setForm] = useState({ canal, client_id: "", nome: "", telefone: "", cidade: "", valor: "", owner_username: session.username, notes: "" });
  const [salvando, setSalvando] = useState(false);
  const clientesVisiveis = useMemo(() => [...clients].sort((a, b) => (a.buyerName || "").localeCompare(b.buyerName || "")), [clients]);

  function escolherCliente(id) {
    const c = clients.find((x) => x.id === id);
    if (!c) { setForm({ ...form, client_id: "" }); return; }
    setForm({ ...form, client_id: id, nome: c.buyerName || form.nome, telefone: c.whatsapp || c.phone || form.telefone,
      cidade: [c.cidade, c.uf].filter(Boolean).join("/") || form.cidade, owner_username: isStaff ? (c.repUsername || form.owner_username) : session.username });
  }

  async function criar() {
    if (!form.nome.trim()) { alert("Informe o nome do cliente."); return; }
    setSalvando(true);
    const row = { canal: form.canal, client_id: form.client_id || null, nome: form.nome.trim(), telefone: form.telefone.trim() || null,
      cidade: form.cidade.trim() || null, valor: parseValor(form.valor), notes: form.notes.trim() || null, origem: "manual",
      owner_username: isStaff ? (form.owner_username || null) : session.username };
    const { data, error } = await supabase.from("crm_deals").insert(row).select().single();
    setSalvando(false);
    if (error) { alert("Não foi possível criar o cartão: " + error.message); return; }
    await onRegistrar(data.id, "sistema", "Cartão criado manualmente.");
    onCriado(data);
  }

  return (
    <Modal titulo="Novo cartão" onClose={onClose} largura={520}>
      <div style={{ padding: 18 }}>
        <label style={{ ...labelStyle, marginTop: 0 }}>Canal</label>
        <div style={{ display: "flex", gap: 8 }}>
          {["atacado", "varejo"].map((c) => (
            <button key={c} onClick={() => setForm({ ...form, canal: c, client_id: c === "varejo" ? "" : form.client_id })} style={{ ...btnGhost, background: form.canal === c ? T.wine : "#fff", color: form.canal === c ? "#fff" : T.graphite, borderColor: form.canal === c ? T.wine : T.line }}>{c === "atacado" ? "Atacado" : "Varejo"}</button>
          ))}
        </div>
        {form.canal === "atacado" && clientesVisiveis.length > 0 && (
          <>
            <label style={labelStyle}>Cliente já cadastrado (opcional)</label>
            <select value={form.client_id} onChange={(e) => escolherCliente(e.target.value)} style={inputStyle}>
              <option value="">Lead novo (ainda não é cliente)</option>
              {clientesVisiveis.map((c) => <option key={c.id} value={c.id}>{c.buyerName}{c.cidade ? ` — ${c.cidade}` : ""}</option>)}
            </select>
          </>
        )}
        <label style={labelStyle}>Nome</label>
        <input value={form.nome} onChange={(e) => setForm({ ...form, nome: e.target.value })} placeholder={form.canal === "atacado" ? "Nome da loja ou da compradora" : "Nome da cliente"} style={inputStyle} />
        <div style={{ display: "flex", gap: 10 }}>
          <div style={{ flex: 1 }}>
            <label style={labelStyle}>WhatsApp / telefone</label>
            <input value={form.telefone} onChange={(e) => setForm({ ...form, telefone: e.target.value })} placeholder="(11) 99999-0000" style={inputStyle} />
          </div>
          <div style={{ flex: 1 }}>
            <label style={labelStyle}>Valor previsto (R$)</label>
            <input value={form.valor} onChange={(e) => setForm({ ...form, valor: e.target.value })} placeholder="0,00" style={inputStyle} />
          </div>
        </div>
        <label style={labelStyle}>Cidade</label>
        <input value={form.cidade} onChange={(e) => setForm({ ...form, cidade: e.target.value })} style={inputStyle} />
        {isStaff && (
          <>
            <label style={labelStyle}>Responsável</label>
            <select value={form.owner_username} onChange={(e) => setForm({ ...form, owner_username: e.target.value })} style={inputStyle}>
              <option value="">Sem responsável</option>
              {responsaveis.map((r) => <option key={r.username} value={r.username}>{r.name}{r.role === "representante" ? " (representante)" : ""}</option>)}
            </select>
          </>
        )}
        <label style={labelStyle}>Anotações</label>
        <textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} style={{ ...inputStyle, resize: "vertical" }} />
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, padding: 16, borderTop: `1px solid ${T.line}`, background: "#fff" }}>
        <button onClick={onClose} style={btnGhost}>Cancelar</button>
        <button onClick={criar} disabled={salvando} style={{ ...btnPrimary, opacity: salvando ? 0.6 : 1 }}>{salvando ? "Criando…" : "Criar cartão"}</button>
      </div>
    </Modal>
  );
}
