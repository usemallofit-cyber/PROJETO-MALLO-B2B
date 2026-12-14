import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { supabase } from "./supabaseClient";
import { Plus, X, MessageCircle, Search, RefreshCw, Gift, Ticket, UserPlus, Check, Ban, Pencil } from "lucide-react";

// Varejo da loja física: CASHBACK (cada compra gera um cupom com % do valor
// pago, liberado no dia seguinte e válido por N dias) e CUPONS promocionais.
// Todas as contas de venda são feitas no servidor (funções varejo_venda e
// varejo_cancelar_venda); a tela só mostra e confirma.

const T = {
  ink: "#17161A", ivory: "#F6F1E8", ivorySoft: "#EDE6D8", wine: "#8C3A3A", wineDark: "#6E2C2C",
  sand: "#C9B08A", graphite: "#5A564C", line: "#DCD2BE", ok: "#4B6355",
};
const inputStyle = { width: "100%", border: `1px solid ${T.line}`, borderRadius: 3, padding: "9px 10px", fontSize: 13.5, outline: "none", background: "#fff", boxSizing: "border-box", fontFamily: "inherit" };
const labelStyle = { display: "block", fontSize: 10.5, color: T.graphite, textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 4, marginTop: 10 };
const btnPrimary = { display: "inline-flex", alignItems: "center", gap: 6, background: T.wine, color: "#fff", border: "none", borderRadius: 3, padding: "9px 16px", fontSize: 13, cursor: "pointer" };
const btnGhost = { display: "inline-flex", alignItems: "center", gap: 5, background: "#fff", color: T.graphite, border: `1px solid ${T.line}`, borderRadius: 3, padding: "7px 11px", fontSize: 12, cursor: "pointer" };
const card = { background: "#fff", border: `1px solid ${T.line}`, borderRadius: 5, padding: 16 };
const th = { padding: "8px 10px", fontSize: 10.5, textTransform: "uppercase", color: T.graphite, textAlign: "left", borderBottom: `1px solid ${T.line}`, whiteSpace: "nowrap" };
const td = { padding: "9px 10px", fontSize: 13, borderBottom: `1px solid ${T.ivorySoft}`, verticalAlign: "top" };

function brl(n) { return "R$ " + (Number(n) || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function parseValor(v) {
  if (typeof v === "number") return v;
  let s = String(v ?? "").replace(/[^0-9,.\-]/g, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  const n = parseFloat(s); return isNaN(n) ? 0 : n;
}
function dataBR(d) { return d ? new Date(d).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }) : "—"; }
function dataHoraBR(d) { return d ? new Date(d).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—"; }
function soDigitos(s) { return String(s || "").replace(/\D/g, ""); }
function foneBR(d) {
  const s = soDigitos(d);
  if (s.length === 11) return `(${s.slice(0, 2)}) ${s.slice(2, 7)}-${s.slice(7)}`;
  if (s.length === 10) return `(${s.slice(0, 2)}) ${s.slice(2, 6)}-${s.slice(6)}`;
  return s;
}
function waLink(whatsapp, msg) { const s = soDigitos(whatsapp); return s.length >= 10 ? `https://wa.me/${s.length <= 11 ? "55" + s : s}?text=${encodeURIComponent(msg)}` : ""; }
function primeiroNome(n) { return String(n || "").trim().split(/\s+/)[0] || ""; }
async function rpc(nome, args) {
  const { data, error } = await supabase.rpc(nome, args);
  if (error) throw new Error((error.message || "Erro").replace(/^.*?ERROR:\s*/, ""));
  return data;
}

// Situação de um cupom de cashback agora.
function statusCashback(c, agora = Date.now()) {
  if (!c.ativo) return { id: "cancelado", label: "Cancelado", color: T.graphite };
  if (Number(c.saldo) <= 0) return { id: "usado", label: "Usado", color: T.graphite };
  if (new Date(c.valido_de).getTime() > agora) return { id: "liberar", label: `Libera ${dataBR(c.valido_de)}`, color: "#B5651D" };
  if (c.valido_ate && new Date(c.valido_ate).getTime() < agora) return { id: "vencido", label: "Vencido", color: "#B3261E" };
  return { id: "disponivel", label: "Disponível", color: T.ok };
}
function Badge({ s }) { return <span style={{ fontSize: 11, padding: "2px 8px", borderRadius: 10, background: s.color + "18", color: s.color, whiteSpace: "nowrap" }}>{s.label}</span>; }

function useVarejoDados() {
  const [dados, setDados] = useState({ clientes: [], cupons: [], vendas: [], config: null, carregando: true, erro: "" });
  const carregar = useCallback(async () => {
    setDados((d) => ({ ...d, carregando: true, erro: "" }));
    try {
      const [cl, cp, vd, cf] = await Promise.all([
        supabase.from("varejo_clientes").select("*").order("nome"),
        supabase.from("cupons").select("*").order("created_at", { ascending: false }),
        supabase.from("varejo_vendas").select("*").order("created_at", { ascending: false }).limit(1000),
        supabase.from("cashback_config").select("*").eq("id", 1).maybeSingle(),
      ]);
      const err = cl.error || cp.error || vd.error || cf.error;
      if (err) throw err;
      setDados({ clientes: cl.data || [], cupons: cp.data || [], vendas: vd.data || [], config: cf.data, carregando: false, erro: "" });
    } catch (e) {
      setDados((d) => ({ ...d, carregando: false, erro: /does not exist/i.test(e.message || "") ? "As tabelas do cashback ainda não foram criadas no banco." : "Não consegui carregar agora: " + (e.message || e) }));
    }
  }, []);
  useEffect(() => { carregar(); }, [carregar]);
  return [dados, carregar];
}

function saldoCliente(cupons, clienteId) {
  const agora = Date.now();
  let disponivel = 0, aLiberar = 0, proxVenc = null;
  cupons.forEach((c) => {
    if (c.tipo !== "cashback" || c.cliente_id !== clienteId) return;
    const s = statusCashback(c, agora);
    if (s.id === "disponivel") { disponivel += Number(c.saldo); if (!proxVenc || new Date(c.valido_ate) < new Date(proxVenc)) proxVenc = c.valido_ate; }
    if (s.id === "liberar") aLiberar += Number(c.saldo);
  });
  return { disponivel, aLiberar, proxVenc };
}

/* ======================= CASHBACK ======================= */
export function CashbackPanel({ session }) {
  const [dados, recarregar] = useVarejoDados();
  const [aba, setAba] = useState("venda");
  const [extrato, setExtrato] = useState(null);
  const cfg = dados.config;
  const podeCancelar = session.role === "admin" || session.role === "admincentral";

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 16 }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontFamily: "Georgia, serif", fontSize: 20, color: T.ink }}><Gift size={18} color={T.wine} /> Cashback — loja física</div>
          {cfg && <div style={{ fontSize: 12.5, color: T.graphite, marginTop: 4 }}>
            {cfg.ativo ? <>{Number(cfg.percentual)}% de cada compra · libera no dia seguinte · vale {cfg.validade_dias} dias · cobre até {Number(cfg.limite_uso_pct)}% da compra</> : <b style={{ color: T.wineDark }}>Cashback pausado: as vendas não estão gerando cupom novo.</b>}
          </div>}
        </div>
        <div style={{ display: "flex", background: T.ivorySoft, borderRadius: 4, padding: 3 }}>
          {[["venda", "Nova venda"], ["clientes", "Clientes"], ["vendas", "Vendas"], ...(session.role === "admincentral" ? [["config", "Regras"]] : [])].map(([id, label]) => (
            <button key={id} onClick={() => setAba(id)} style={{ padding: "7px 14px", border: "none", borderRadius: 3, cursor: "pointer", fontSize: 12.5, background: aba === id ? T.wine : "transparent", color: aba === id ? "#fff" : T.graphite }}>{label}</button>
          ))}
        </div>
      </div>
      {dados.erro && <div style={{ background: "#FBEAEA", border: "1px solid #E5B5B5", color: T.wineDark, padding: 14, borderRadius: 4, fontSize: 13, marginBottom: 14 }}>{dados.erro}</div>}

      {aba === "venda" && <NovaVenda dados={dados} recarregar={recarregar} onVerCliente={setExtrato} />}
      {aba === "clientes" && <ListaClientes dados={dados} onVerCliente={setExtrato} />}
      {aba === "vendas" && <ListaVendas dados={dados} recarregar={recarregar} podeCancelar={podeCancelar} />}
      {aba === "config" && cfg && <RegrasCashback cfg={cfg} recarregar={recarregar} />}

      {extrato && <ExtratoCliente cliente={dados.clientes.find((c) => c.id === extrato)} dados={dados} onClose={() => setExtrato(null)} />}
    </div>
  );
}

function NovaVenda({ dados, recarregar, onVerCliente }) {
  const [busca, setBusca] = useState("");
  const [clienteId, setClienteId] = useState(null);
  const [cadastro, setCadastro] = useState(null); // {nome, whatsapp, cpf}
  const [valor, setValor] = useState("");
  const [cupom, setCupom] = useState("");
  const [usarCashback, setUsarCashback] = useState(true);
  const [obs, setObs] = useState("");
  const [sim, setSim] = useState(null);
  const [simErro, setSimErro] = useState("");
  const [salvando, setSalvando] = useState(false);
  const [recibo, setRecibo] = useState(null);
  const cliente = dados.clientes.find((c) => c.id === clienteId);
  const saldo = cliente ? saldoCliente(dados.cupons, cliente.id) : null;

  const encontrados = useMemo(() => {
    const q = busca.trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
    const dig = soDigitos(busca);
    if (q.length < 2) return [];
    return dados.clientes.filter((c) => (dig.length >= 3 && ((c.whatsapp || "").includes(dig) || (c.cpf || "").includes(dig)))
      || c.nome.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").includes(q)).slice(0, 8);
  }, [busca, dados.clientes]);

  // Simula no servidor a cada mudança (com pequeno atraso).
  const seq = useRef(0);
  useEffect(() => {
    setSim(null); setSimErro("");
    if (!cliente || parseValor(valor) <= 0) return;
    const meu = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const r = await rpc("varejo_venda", { p_cliente_id: cliente.id, p_valor: parseValor(valor), p_cupom_promo: cupom.trim() || null, p_usar_cashback: usarCashback, p_obs: null, p_confirmar: false });
        if (meu === seq.current) setSim(r);
      } catch (e) { if (meu === seq.current) setSimErro(e.message); }
    }, 350);
    return () => clearTimeout(t);
  }, [cliente?.id, valor, cupom, usarCashback]); // eslint-disable-line

  async function cadastrar() {
    try {
      const r = await rpc("varejo_salvar_cliente", { p_nome: cadastro.nome, p_whatsapp: cadastro.whatsapp, p_cpf: cadastro.cpf || null, p_email: null, p_aniversario: null });
      await recarregar(); setClienteId(r.id); setCadastro(null); setBusca("");
    } catch (e) { alert(e.message); }
  }

  async function confirmar() {
    if (!sim) return;
    setSalvando(true);
    try {
      const r = await rpc("varejo_venda", { p_cliente_id: cliente.id, p_valor: parseValor(valor), p_cupom_promo: cupom.trim() || null, p_usar_cashback: usarCashback, p_obs: obs || null, p_confirmar: true });
      setRecibo({ ...r, cliente });
      setValor(""); setCupom(""); setObs(""); setSim(null);
      recarregar();
    } catch (e) { alert(e.message); }
    setSalvando(false);
  }

  function msgRecibo(r) {
    const nome = primeiroNome(r.cliente.nome);
    let m = `Oi${nome ? ", " + nome : ""}! Obrigada pela compra na Mallô 💜`;
    if (Number(r.cashback_gerado) > 0) m += `\nVocê ganhou ${brl(r.cashback_gerado)} de cashback (cupom ${r.cupom_gerado}). Ele libera em ${dataBR(r.libera_em)} e vale até ${dataBR(r.vence_em)} para usar aqui na loja.`;
    return m;
  }

  if (recibo) {
    const link = waLink(recibo.cliente.whatsapp, msgRecibo(recibo));
    return (
      <div style={{ ...card, maxWidth: 520 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, color: T.ok, fontWeight: 600 }}><Check size={18} /> Venda registrada</div>
        <div style={{ fontSize: 14, marginTop: 10 }}>{recibo.cliente.nome}</div>
        <Linhas r={recibo} />
        {Number(recibo.cashback_gerado) > 0 && (
          <div style={{ marginTop: 12, background: T.ivory, borderRadius: 4, padding: 12, fontSize: 13 }}>
            Cupom de cashback <b style={{ letterSpacing: 1 }}>{recibo.cupom_gerado}</b> de <b>{brl(recibo.cashback_gerado)}</b><br />
            Libera em {dataBR(recibo.libera_em)} · vale até {dataBR(recibo.vence_em)}
          </div>
        )}
        <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
          {link && <a href={link} target="_blank" rel="noreferrer" style={{ ...btnPrimary, background: "#1F7A4D", textDecoration: "none" }}><MessageCircle size={14} /> Enviar no WhatsApp</a>}
          <button onClick={() => { setRecibo(null); setClienteId(null); }} style={btnGhost}><Plus size={13} /> Nova venda</button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "flex-start" }}>
      <div style={{ ...card, flex: "1 1 340px", minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>1. Cliente</div>
        {cliente ? (
          <div style={{ marginTop: 10, background: T.ivory, borderRadius: 4, padding: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <div>
                <div style={{ fontSize: 14.5, fontWeight: 600 }}>{cliente.nome}</div>
                <div style={{ fontSize: 12, color: T.graphite }}>{foneBR(cliente.whatsapp)}{cliente.cpf ? ` · CPF ${cliente.cpf.slice(0, 3)}.***.***-${cliente.cpf.slice(-2)}` : ""}</div>
              </div>
              <button onClick={() => setClienteId(null)} style={{ ...btnGhost, padding: "4px 8px" }}>Trocar</button>
            </div>
            <div style={{ display: "flex", gap: 16, marginTop: 10, fontSize: 12.5, flexWrap: "wrap" }}>
              <div><span style={{ color: T.graphite }}>Disponível</span><br /><b style={{ color: T.ok, fontSize: 15 }}>{brl(saldo.disponivel)}</b>{saldo.proxVenc && <span style={{ fontSize: 11, color: T.graphite }}> · vence {dataBR(saldo.proxVenc)}</span>}</div>
              <div><span style={{ color: T.graphite }}>A liberar</span><br /><b style={{ fontSize: 15 }}>{brl(saldo.aLiberar)}</b></div>
            </div>
            <button onClick={() => onVerCliente(cliente.id)} style={{ background: "none", border: "none", color: T.wine, fontSize: 12, cursor: "pointer", padding: 0, marginTop: 8 }}>Ver extrato</button>
          </div>
        ) : cadastro ? (
          <div style={{ marginTop: 6 }}>
            <label style={labelStyle}>Nome</label>
            <input value={cadastro.nome} onChange={(e) => setCadastro({ ...cadastro, nome: e.target.value })} style={inputStyle} autoFocus />
            <div style={{ display: "flex", gap: 10 }}>
              <div style={{ flex: 1 }}><label style={labelStyle}>WhatsApp</label><input value={cadastro.whatsapp} onChange={(e) => setCadastro({ ...cadastro, whatsapp: e.target.value })} placeholder="(11) 99999-0000" style={inputStyle} /></div>
              <div style={{ flex: 1 }}><label style={labelStyle}>CPF (opcional)</label><input value={cadastro.cpf} onChange={(e) => setCadastro({ ...cadastro, cpf: e.target.value })} style={inputStyle} /></div>
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
              <button onClick={cadastrar} style={btnPrimary}><UserPlus size={14} /> Cadastrar cliente</button>
              <button onClick={() => setCadastro(null)} style={btnGhost}>Cancelar</button>
            </div>
          </div>
        ) : (
          <div style={{ marginTop: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, ...inputStyle, padding: "0 10px" }}>
              <Search size={14} color={T.graphite} />
              <input value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="WhatsApp, CPF ou nome da cliente" style={{ ...inputStyle, border: "none", padding: "9px 0" }} autoFocus />
            </div>
            <div style={{ marginTop: 6 }}>
              {encontrados.map((c) => {
                const s = saldoCliente(dados.cupons, c.id);
                return (
                  <button key={c.id} onClick={() => { setClienteId(c.id); setBusca(""); }} style={{ display: "flex", width: "100%", justifyContent: "space-between", gap: 8, background: "#fff", border: "none", borderBottom: `1px solid ${T.ivorySoft}`, padding: "9px 4px", cursor: "pointer", textAlign: "left" }}>
                    <span><b style={{ fontSize: 13 }}>{c.nome}</b><br /><span style={{ fontSize: 12, color: T.graphite }}>{foneBR(c.whatsapp)}</span></span>
                    <span style={{ fontSize: 12, color: T.ok, whiteSpace: "nowrap" }}>{s.disponivel > 0 ? brl(s.disponivel) : ""}</span>
                  </button>
                );
              })}
              {busca.trim().length >= 2 && !encontrados.length && <div style={{ fontSize: 12.5, color: T.graphite, padding: "8px 2px" }}>Nenhuma cliente encontrada.</div>}
            </div>
            <button onClick={() => { const d = soDigitos(busca); setCadastro({ nome: d.length >= 8 ? "" : busca.trim(), whatsapp: d.length >= 10 && d.length <= 11 ? busca.trim() : "", cpf: "" }); }} style={{ ...btnGhost, marginTop: 10 }}><UserPlus size={13} /> Cadastrar nova cliente</button>
          </div>
        )}
      </div>

      <div style={{ ...card, flex: "1 1 340px", minWidth: 0, opacity: cliente ? 1 : 0.5, pointerEvents: cliente ? "auto" : "none" }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: T.ink }}>2. Compra</div>
        <div style={{ display: "flex", gap: 10 }}>
          <div style={{ flex: 1 }}><label style={labelStyle}>Valor da compra (R$)</label><input value={valor} onChange={(e) => setValor(e.target.value)} inputMode="decimal" placeholder="0,00" style={{ ...inputStyle, fontSize: 16 }} /></div>
          <div style={{ flex: 1 }}><label style={labelStyle}>Cupom promocional</label><input value={cupom} onChange={(e) => setCupom(e.target.value.toUpperCase())} placeholder="Opcional" style={{ ...inputStyle, textTransform: "uppercase" }} /></div>
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13, marginTop: 12, cursor: "pointer" }}>
          <input type="checkbox" checked={usarCashback} onChange={(e) => setUsarCashback(e.target.checked)} /> Usar o cashback disponível da cliente
        </label>
        <label style={labelStyle}>Observação (opcional)</label>
        <input value={obs} onChange={(e) => setObs(e.target.value)} placeholder="Ex.: 2 conjuntos, pagou no Pix" style={inputStyle} />
        {simErro && <div style={{ fontSize: 12.5, color: T.wineDark, marginTop: 10 }}>{simErro}</div>}
        {sim && <Linhas r={sim} />}
        {sim && Number(sim.cashback_disponivel) > Number(sim.desconto_cashback) && usarCashback && Number(sim.desconto_cashback) > 0 && (
          <div style={{ fontSize: 11.5, color: T.graphite, marginTop: 6 }}>O cashback cobre no máximo {brl(sim.limite_cashback)} nesta compra. O restante ({brl(sim.cashback_disponivel - sim.desconto_cashback)}) continua no saldo.</div>
        )}
        <button onClick={confirmar} disabled={!sim || salvando} style={{ ...btnPrimary, width: "100%", justifyContent: "center", marginTop: 14, padding: 12, fontSize: 14, opacity: sim && !salvando ? 1 : 0.5 }}>
          {salvando ? "Registrando…" : sim ? `Confirmar venda · cobrar ${brl(sim.valor_pago)}` : "Confirmar venda"}
        </button>
      </div>
    </div>
  );
}

function Linhas({ r }) {
  const linha = (l, v, cor, forte) => (
    <div style={{ display: "flex", justifyContent: "space-between", fontSize: forte ? 15 : 13, padding: "4px 0", color: cor || T.ink, fontWeight: forte ? 600 : 400 }}><span>{l}</span><span>{v}</span></div>
  );
  return (
    <div style={{ marginTop: 12, borderTop: `1px solid ${T.line}`, paddingTop: 8 }}>
      {linha("Compra", brl(r.valor_bruto))}
      {Number(r.desconto_promo) > 0 && linha(`Cupom ${r.cupom_promo}`, "− " + brl(r.desconto_promo), T.wine)}
      {Number(r.desconto_cashback) > 0 && linha("Cashback usado", "− " + brl(r.desconto_cashback), T.wine)}
      {linha("A cobrar", brl(r.valor_pago), T.ink, true)}
      {Number(r.cashback_gerado) > 0 && linha(`Cashback novo (libera ${dataBR(r.libera_em)})`, "+ " + brl(r.cashback_gerado), T.ok)}
    </div>
  );
}

function ListaClientes({ dados, onVerCliente }) {
  const [busca, setBusca] = useState("");
  const linhas = useMemo(() => {
    const q = busca.trim().toLowerCase(); const dig = soDigitos(busca);
    return dados.clientes
      .filter((c) => !q || c.nome.toLowerCase().includes(q) || (dig.length >= 3 && (c.whatsapp || "").includes(dig)))
      .map((c) => {
        const vs = dados.vendas.filter((v) => v.cliente_id === c.id && !v.cancelada);
        return { c, s: saldoCliente(dados.cupons, c.id), compras: vs.length, total: vs.reduce((a, v) => a + Number(v.valor_pago), 0), ultima: vs[0]?.created_at };
      })
      .sort((a, b) => (b.ultima || "").localeCompare(a.ultima || ""));
  }, [dados, busca]);
  const totalDisp = linhas.reduce((a, l) => a + l.s.disponivel, 0), totalLib = linhas.reduce((a, l) => a + l.s.aLiberar, 0);
  return (
    <div style={card}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 10 }}>
        <input value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar por nome ou WhatsApp" style={{ ...inputStyle, maxWidth: 300 }} />
        <div style={{ fontSize: 12.5, color: T.graphite }}>{linhas.length} cliente(s) · saldo disponível {brl(totalDisp)} · a liberar {brl(totalLib)}</div>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr><th style={th}>Cliente</th><th style={th}>WhatsApp</th><th style={th}>Compras</th><th style={th}>Última</th><th style={th}>Disponível</th><th style={th}>A liberar</th><th style={th}></th></tr></thead>
          <tbody>
            {linhas.map(({ c, s, compras, total, ultima }) => (
              <tr key={c.id} onClick={() => onVerCliente(c.id)} style={{ cursor: "pointer" }}>
                <td style={td}><b>{c.nome}</b></td>
                <td style={td}>{foneBR(c.whatsapp)}</td>
                <td style={td}>{compras} · {brl(total)}</td>
                <td style={td}>{dataBR(ultima)}</td>
                <td style={{ ...td, color: T.ok, fontWeight: 600 }}>{brl(s.disponivel)}</td>
                <td style={td}>{brl(s.aLiberar)}</td>
                <td style={td}>{s.disponivel > 0 && c.whatsapp && (
                  <a onClick={(e) => e.stopPropagation()} href={waLink(c.whatsapp, `Oi, ${primeiroNome(c.nome)}! Você tem ${brl(s.disponivel)} de cashback na Mallô para usar aqui na loja${s.proxVenc ? ` até ${dataBR(s.proxVenc)}` : ""}. Vem escolher suas peças! 💜`)} target="_blank" rel="noreferrer" title="Avisar saldo no WhatsApp" style={{ color: "#1F7A4D", display: "inline-flex" }}><MessageCircle size={16} /></a>
                )}</td>
              </tr>
            ))}
            {!linhas.length && <tr><td colSpan={7} style={{ ...td, color: T.graphite, textAlign: "center", padding: 24 }}>{dados.carregando ? "Carregando…" : "Nenhuma cliente ainda."}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ListaVendas({ dados, recarregar, podeCancelar }) {
  const nome = (id) => dados.clientes.find((c) => c.id === id)?.nome || "—";
  const codigo = (id) => dados.cupons.find((c) => c.id === id)?.codigo;
  const hoje = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
  const deHoje = dados.vendas.filter((v) => !v.cancelada && dataBR(v.created_at) === hoje);
  async function cancelar(v) {
    if (!confirm(`Cancelar a venda de ${brl(v.valor_pago)} para ${nome(v.cliente_id)}? O cashback usado volta para o saldo da cliente e o cashback gerado por esta venda é anulado.`)) return;
    try {
      const r = await rpc("varejo_cancelar_venda", { p_venda_id: v.id });
      if (Number(r?.cashback_ja_usado) > 0) alert(`Venda cancelada. Atenção: ${brl(r.cashback_ja_usado)} do cashback dessa venda já tinham sido usados em outra compra.`);
      recarregar();
    } catch (e) { alert(e.message); }
  }
  return (
    <div style={card}>
      <div style={{ fontSize: 12.5, color: T.graphite, marginBottom: 10 }}>Hoje: {deHoje.length} venda(s) · {brl(deHoje.reduce((a, v) => a + Number(v.valor_pago), 0))} recebidos · {brl(deHoje.reduce((a, v) => a + Number(v.desconto_cashback) + Number(v.desconto_promo), 0))} em descontos</div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr><th style={th}>Data</th><th style={th}>Cliente</th><th style={th}>Compra</th><th style={th}>Descontos</th><th style={th}>Pago</th><th style={th}>Cashback gerado</th><th style={th}>Vendedora</th><th style={th}></th></tr></thead>
          <tbody>
            {dados.vendas.map((v) => (
              <tr key={v.id} style={{ opacity: v.cancelada ? 0.5 : 1 }}>
                <td style={td}>{dataHoraBR(v.created_at)}</td>
                <td style={td}>{nome(v.cliente_id)}{v.obs && <div style={{ fontSize: 11.5, color: T.graphite }}>{v.obs}</div>}</td>
                <td style={td}>{brl(v.valor_bruto)}</td>
                <td style={td}>{Number(v.desconto_promo) > 0 && <div>Cupom {codigo(v.cupom_promo_id)}: −{brl(v.desconto_promo)}</div>}{Number(v.desconto_cashback) > 0 && <div>Cashback: −{brl(v.desconto_cashback)}</div>}</td>
                <td style={{ ...td, fontWeight: 600 }}>{brl(v.valor_pago)}</td>
                <td style={td}>{Number(v.cashback_gerado) > 0 ? <>{brl(v.cashback_gerado)} <span style={{ fontSize: 11, color: T.graphite }}>{codigo(v.cupom_gerado_id)}</span></> : "—"}</td>
                <td style={td}>{v.vendedor_username}</td>
                <td style={td}>{v.cancelada ? <span style={{ fontSize: 11.5, color: T.wineDark }}>Cancelada</span> : podeCancelar && <button onClick={() => cancelar(v)} title="Cancelar venda" style={{ ...btnGhost, padding: "4px 7px" }}><Ban size={13} /></button>}</td>
              </tr>
            ))}
            {!dados.vendas.length && <tr><td colSpan={8} style={{ ...td, color: T.graphite, textAlign: "center", padding: 24 }}>{dados.carregando ? "Carregando…" : "Nenhuma venda lançada ainda."}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RegrasCashback({ cfg, recarregar }) {
  const [f, setF] = useState({ ativo: cfg.ativo, percentual: String(cfg.percentual), limite_uso_pct: String(cfg.limite_uso_pct), validade_dias: String(cfg.validade_dias), carencia_dias: String(cfg.carencia_dias) });
  async function salvar() {
    const patch = { ativo: f.ativo, percentual: parseValor(f.percentual), limite_uso_pct: parseValor(f.limite_uso_pct), validade_dias: parseInt(f.validade_dias) || 30, carencia_dias: parseInt(f.carencia_dias) || 0, updated_at: new Date().toISOString() };
    const { error } = await supabase.from("cashback_config").update(patch).eq("id", 1);
    if (error) { alert("Não foi possível salvar: " + error.message); return; }
    alert("Regras salvas. Valem para as próximas vendas; cupons já gerados não mudam."); recarregar();
  }
  const campo = (k, l, suf) => (<div style={{ flex: "1 1 150px" }}><label style={labelStyle}>{l}</label><div style={{ display: "flex", alignItems: "center", gap: 6 }}><input value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} style={inputStyle} /><span style={{ fontSize: 12, color: T.graphite }}>{suf}</span></div></div>);
  return (
    <div style={{ ...card, maxWidth: 620 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13.5, cursor: "pointer" }}><input type="checkbox" checked={f.ativo} onChange={(e) => setF({ ...f, ativo: e.target.checked })} /> Cashback ligado (vendas geram cupom)</label>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        {campo("percentual", "Cashback por compra", "%")}
        {campo("limite_uso_pct", "Cupom cobre no máximo", "% da compra")}
        {campo("carencia_dias", "Libera depois de", "dia(s)")}
        {campo("validade_dias", "Vale por", "dias")}
      </div>
      <div style={{ fontSize: 11.5, color: T.graphite, marginTop: 10 }}>"Libera depois de 1 dia" = a partir da 00:00 do dia seguinte à compra (horário de Brasília).</div>
      <button onClick={salvar} style={{ ...btnPrimary, marginTop: 14 }}>Salvar regras</button>
    </div>
  );
}

function ExtratoCliente({ cliente, dados, onClose }) {
  if (!cliente) return null;
  const cupons = dados.cupons.filter((c) => c.tipo === "cashback" && c.cliente_id === cliente.id);
  const vendas = dados.vendas.filter((v) => v.cliente_id === cliente.id);
  const s = saldoCliente(dados.cupons, cliente.id);
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(23,22,26,0.55)", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 60, padding: "24px 12px", overflowY: "auto" }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={{ background: T.ivory, borderRadius: 6, width: "100%", maxWidth: 760 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 18px", borderBottom: `1px solid ${T.line}`, background: "#fff", borderRadius: "6px 6px 0 0" }}>
          <div><div style={{ fontFamily: "Georgia, serif", fontSize: 18 }}>{cliente.nome}</div><div style={{ fontSize: 12, color: T.graphite }}>{foneBR(cliente.whatsapp)} · cliente desde {dataBR(cliente.created_at)}</div></div>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: T.graphite }}><X size={18} /></button>
        </div>
        <div style={{ padding: 18 }}>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <div style={{ ...card, padding: 12, flex: 1 }}><div style={{ fontSize: 10.5, color: T.graphite, textTransform: "uppercase" }}>Disponível</div><div style={{ fontSize: 18, fontWeight: 600, color: T.ok }}>{brl(s.disponivel)}</div></div>
            <div style={{ ...card, padding: 12, flex: 1 }}><div style={{ fontSize: 10.5, color: T.graphite, textTransform: "uppercase" }}>A liberar</div><div style={{ fontSize: 18, fontWeight: 600 }}>{brl(s.aLiberar)}</div></div>
          </div>
          <div style={{ fontSize: 12, fontWeight: 600, margin: "16px 0 6px", textTransform: "uppercase", color: T.graphite }}>Cupons de cashback</div>
          <div style={{ ...card, padding: 0, overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr><th style={th}>Cupom</th><th style={th}>Valor</th><th style={th}>Saldo</th><th style={th}>Libera</th><th style={th}>Vence</th><th style={th}>Situação</th></tr></thead>
              <tbody>{cupons.map((c) => (
                <tr key={c.id}><td style={{ ...td, letterSpacing: 1 }}>{c.codigo}</td><td style={td}>{brl(c.valor)}</td><td style={td}>{brl(c.saldo)}</td><td style={td}>{dataBR(c.valido_de)}</td><td style={td}>{dataBR(c.valido_ate)}</td><td style={td}><Badge s={statusCashback(c)} /></td></tr>
              ))}{!cupons.length && <tr><td colSpan={6} style={{ ...td, color: T.graphite }}>Nenhum cupom ainda.</td></tr>}</tbody>
            </table>
          </div>
          <div style={{ fontSize: 12, fontWeight: 600, margin: "16px 0 6px", textTransform: "uppercase", color: T.graphite }}>Compras</div>
          <div style={{ ...card, padding: 0, overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr><th style={th}>Data</th><th style={th}>Compra</th><th style={th}>Descontos</th><th style={th}>Pago</th><th style={th}>Cashback</th></tr></thead>
              <tbody>{vendas.map((v) => (
                <tr key={v.id} style={{ opacity: v.cancelada ? 0.5 : 1 }}><td style={td}>{dataHoraBR(v.created_at)}{v.cancelada && " (cancelada)"}</td><td style={td}>{brl(v.valor_bruto)}</td><td style={td}>{brl(Number(v.desconto_promo) + Number(v.desconto_cashback))}</td><td style={td}>{brl(v.valor_pago)}</td><td style={td}>{brl(v.cashback_gerado)}</td></tr>
              ))}{!vendas.length && <tr><td colSpan={5} style={{ ...td, color: T.graphite }}>Nenhuma compra ainda.</td></tr>}</tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ======================= CUPONS ======================= */
export function CuponsPanel({ session }) {
  const [dados, recarregar] = useVarejoDados();
  const [aba, setAba] = useState("promo");
  const [editando, setEditando] = useState(null); // null | "novo" | cupom
  const promos = dados.cupons.filter((c) => c.tipo === "promo");
  const cashbacks = dados.cupons.filter((c) => c.tipo === "cashback");
  const nome = (id) => dados.clientes.find((c) => c.id === id)?.nome || "—";
  const [filtroCb, setFiltroCb] = useState("");

  function statusPromo(c) {
    const agora = Date.now();
    if (!c.ativo) return { label: "Desativado", color: T.graphite };
    if (new Date(c.valido_de).getTime() > agora) return { label: `Começa ${dataBR(c.valido_de)}`, color: "#B5651D" };
    if (c.valido_ate && new Date(c.valido_ate).getTime() < agora) return { label: "Vencido", color: "#B3261E" };
    if (c.limite_usos && c.usos >= c.limite_usos) return { label: "Esgotado", color: T.graphite };
    return { label: "Ativo", color: T.ok };
  }
  async function alternar(c) {
    const { error } = await supabase.from("cupons").update({ ativo: !c.ativo }).eq("id", c.id);
    if (error) alert("Não foi possível alterar: " + error.message); else recarregar();
  }

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 16 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontFamily: "Georgia, serif", fontSize: 20 }}><Ticket size={18} color={T.wine} /> Cupons — loja física</div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <div style={{ display: "flex", background: T.ivorySoft, borderRadius: 4, padding: 3 }}>
            {[["promo", `Promocionais (${promos.length})`], ["cashback", `Cashback (${cashbacks.length})`]].map(([id, l]) => (
              <button key={id} onClick={() => setAba(id)} style={{ padding: "7px 14px", border: "none", borderRadius: 3, cursor: "pointer", fontSize: 12.5, background: aba === id ? T.wine : "transparent", color: aba === id ? "#fff" : T.graphite }}>{l}</button>
            ))}
          </div>
          <button onClick={recarregar} style={btnGhost}><RefreshCw size={13} /></button>
          {aba === "promo" && <button onClick={() => setEditando("novo")} style={btnPrimary}><Plus size={14} /> Novo cupom</button>}
        </div>
      </div>
      {dados.erro && <div style={{ background: "#FBEAEA", border: "1px solid #E5B5B5", color: T.wineDark, padding: 14, borderRadius: 4, fontSize: 13, marginBottom: 14 }}>{dados.erro}</div>}

      {aba === "promo" && (
        <div style={{ ...card, padding: 0, overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr><th style={th}>Código</th><th style={th}>Desconto</th><th style={th}>Regras</th><th style={th}>Validade</th><th style={th}>Usos</th><th style={th}>Situação</th><th style={th}></th></tr></thead>
            <tbody>
              {promos.map((c) => (
                <tr key={c.id}>
                  <td style={td}><b style={{ letterSpacing: 1 }}>{c.codigo}</b>{c.descricao && <div style={{ fontSize: 11.5, color: T.graphite }}>{c.descricao}</div>}</td>
                  <td style={td}>{c.modo === "percentual" ? `${Number(c.valor)}%` : brl(c.valor)}</td>
                  <td style={{ ...td, fontSize: 12, color: T.graphite }}>
                    {Number(c.compra_minima) > 0 && <div>Compra mínima {brl(c.compra_minima)}</div>}
                    {c.um_por_cliente && <div>1 uso por cliente</div>}
                    {c.cliente_id && <div>Só para {nome(c.cliente_id)}</div>}
                  </td>
                  <td style={{ ...td, fontSize: 12 }}>{dataBR(c.valido_de)} → {c.valido_ate ? dataBR(c.valido_ate) : "sem fim"}</td>
                  <td style={td}>{c.usos}{c.limite_usos ? ` / ${c.limite_usos}` : ""}</td>
                  <td style={td}><Badge s={statusPromo(c)} /></td>
                  <td style={{ ...td, whiteSpace: "nowrap" }}>
                    <button onClick={() => setEditando(c)} title="Editar" style={{ ...btnGhost, padding: "4px 7px" }}><Pencil size={12} /></button>{" "}
                    <button onClick={() => alternar(c)} style={{ ...btnGhost, padding: "4px 8px" }}>{c.ativo ? "Desativar" : "Ativar"}</button>
                  </td>
                </tr>
              ))}
              {!promos.length && <tr><td colSpan={7} style={{ ...td, color: T.graphite, textAlign: "center", padding: 24 }}>{dados.carregando ? "Carregando…" : "Nenhum cupom promocional ainda. Clique em \"Novo cupom\"."}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {aba === "cashback" && (
        <div style={card}>
          <select value={filtroCb} onChange={(e) => setFiltroCb(e.target.value)} style={{ ...inputStyle, maxWidth: 220, marginBottom: 10 }}>
            <option value="">Todas as situações</option><option value="disponivel">Disponíveis</option><option value="liberar">A liberar</option><option value="usado">Usados</option><option value="vencido">Vencidos</option><option value="cancelado">Cancelados</option>
          </select>
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr><th style={th}>Cupom</th><th style={th}>Cliente</th><th style={th}>Valor</th><th style={th}>Saldo</th><th style={th}>Libera</th><th style={th}>Vence</th><th style={th}>Situação</th></tr></thead>
              <tbody>
                {cashbacks.filter((c) => !filtroCb || statusCashback(c).id === filtroCb).map((c) => (
                  <tr key={c.id}><td style={{ ...td, letterSpacing: 1 }}>{c.codigo}</td><td style={td}>{nome(c.cliente_id)}</td><td style={td}>{brl(c.valor)}</td><td style={td}>{brl(c.saldo)}</td><td style={td}>{dataBR(c.valido_de)}</td><td style={td}>{dataBR(c.valido_ate)}</td><td style={td}><Badge s={statusCashback(c)} /></td></tr>
                ))}
                {!cashbacks.length && <tr><td colSpan={7} style={{ ...td, color: T.graphite, textAlign: "center", padding: 24 }}>Os cupons de cashback aparecem aqui conforme as vendas são lançadas na aba Cashback.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {editando && <FormCupom cupom={editando === "novo" ? null : editando} clientes={dados.clientes} session={session} onClose={() => setEditando(null)} onSalvo={() => { setEditando(null); recarregar(); }} />}
    </div>
  );
}

function paraInputData(d) { if (!d) return ""; const x = new Date(d); return new Date(x.getTime() - x.getTimezoneOffset() * 60000).toISOString().slice(0, 10); }

function FormCupom({ cupom, clientes, session, onClose, onSalvo }) {
  const [f, setF] = useState(() => cupom ? {
    codigo: cupom.codigo, modo: cupom.modo, valor: String(cupom.valor).replace(".", ","), valido_de: paraInputData(cupom.valido_de), valido_ate: paraInputData(cupom.valido_ate),
    limite_usos: cupom.limite_usos ? String(cupom.limite_usos) : "", um_por_cliente: cupom.um_por_cliente, compra_minima: Number(cupom.compra_minima) ? String(cupom.compra_minima).replace(".", ",") : "",
    cliente_id: cupom.cliente_id || "", descricao: cupom.descricao || "",
  } : { codigo: "", modo: "percentual", valor: "", valido_de: paraInputData(new Date()), valido_ate: "", limite_usos: "", um_por_cliente: true, compra_minima: "", cliente_id: "", descricao: "" });
  const [salvando, setSalvando] = useState(false);

  async function salvar() {
    const codigo = f.codigo.trim().toUpperCase().replace(/\s+/g, "");
    const valor = parseValor(f.valor);
    if (!/^[A-Z0-9_-]{3,20}$/.test(codigo)) { alert("Código: de 3 a 20 letras ou números, sem espaço."); return; }
    if (valor <= 0) { alert("Informe o valor do desconto."); return; }
    if (f.modo === "percentual" && valor > 100) { alert("Desconto em % não pode passar de 100."); return; }
    if (f.valido_ate && f.valido_de && f.valido_ate < f.valido_de) { alert("A data final é antes da inicial."); return; }
    const row = {
      codigo, modo: f.modo, valor,
      valido_de: f.valido_de ? new Date(f.valido_de + "T00:00:00-03:00").toISOString() : new Date().toISOString(),
      valido_ate: f.valido_ate ? new Date(f.valido_ate + "T23:59:59-03:00").toISOString() : null,
      limite_usos: parseInt(f.limite_usos) || null, um_por_cliente: f.um_por_cliente, compra_minima: parseValor(f.compra_minima),
      cliente_id: f.cliente_id || null, descricao: f.descricao.trim() || null,
    };
    setSalvando(true);
    const { error } = cupom
      ? await supabase.from("cupons").update(row).eq("id", cupom.id)
      : await supabase.from("cupons").insert({ ...row, tipo: "promo", usos: 0, created_by: session.username });
    setSalvando(false);
    if (error) { alert(/duplicate|unique/i.test(error.message) ? "Já existe um cupom com esse código." : "Não foi possível salvar: " + error.message); return; }
    onSalvo();
  }
  function gerar() { const ch = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let s = ""; for (let i = 0; i < 6; i++) s += ch[Math.floor(Math.random() * ch.length)]; setF({ ...f, codigo: s }); }

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(23,22,26,0.55)", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 60, padding: "24px 12px", overflowY: "auto" }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={{ background: T.ivory, borderRadius: 6, width: "100%", maxWidth: 520 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 18px", borderBottom: `1px solid ${T.line}`, background: "#fff", borderRadius: "6px 6px 0 0" }}>
          <div style={{ fontFamily: "Georgia, serif", fontSize: 18 }}>{cupom ? `Editar ${cupom.codigo}` : "Novo cupom promocional"}</div>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: T.graphite }}><X size={18} /></button>
        </div>
        <div style={{ padding: 18 }}>
          <label style={{ ...labelStyle, marginTop: 0 }}>Código</label>
          <div style={{ display: "flex", gap: 6 }}>
            <input value={f.codigo} onChange={(e) => setF({ ...f, codigo: e.target.value.toUpperCase() })} placeholder="Ex.: BEMVINDA10" disabled={!!cupom && cupom.usos > 0} style={{ ...inputStyle, textTransform: "uppercase", letterSpacing: 1 }} />
            {!cupom && <button onClick={gerar} style={btnGhost}>Gerar</button>}
          </div>
          <div style={{ display: "flex", gap: 10 }}>
            <div style={{ flex: 1 }}><label style={labelStyle}>Tipo</label>
              <select value={f.modo} onChange={(e) => setF({ ...f, modo: e.target.value })} style={inputStyle}><option value="percentual">% de desconto</option><option value="valor">Valor fixo (R$)</option></select></div>
            <div style={{ flex: 1 }}><label style={labelStyle}>{f.modo === "percentual" ? "Desconto (%)" : "Desconto (R$)"}</label>
              <input value={f.valor} onChange={(e) => setF({ ...f, valor: e.target.value })} inputMode="decimal" style={inputStyle} /></div>
          </div>
          <div style={{ display: "flex", gap: 10 }}>
            <div style={{ flex: 1 }}><label style={labelStyle}>Começa em</label><input type="date" value={f.valido_de} onChange={(e) => setF({ ...f, valido_de: e.target.value })} style={inputStyle} /></div>
            <div style={{ flex: 1 }}><label style={labelStyle}>Termina em (opcional)</label><input type="date" value={f.valido_ate} onChange={(e) => setF({ ...f, valido_ate: e.target.value })} style={inputStyle} /></div>
          </div>
          <div style={{ display: "flex", gap: 10 }}>
            <div style={{ flex: 1 }}><label style={labelStyle}>Compra mínima (R$)</label><input value={f.compra_minima} onChange={(e) => setF({ ...f, compra_minima: e.target.value })} placeholder="Sem mínimo" style={inputStyle} /></div>
            <div style={{ flex: 1 }}><label style={labelStyle}>Limite total de usos</label><input value={f.limite_usos} onChange={(e) => setF({ ...f, limite_usos: e.target.value.replace(/\D/g, "") })} placeholder="Sem limite" style={inputStyle} /></div>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13, marginTop: 12, cursor: "pointer" }}><input type="checkbox" checked={f.um_por_cliente} onChange={(e) => setF({ ...f, um_por_cliente: e.target.checked })} /> Cada cliente só pode usar uma vez</label>
          <label style={labelStyle}>Só para uma cliente (opcional)</label>
          <select value={f.cliente_id} onChange={(e) => setF({ ...f, cliente_id: e.target.value })} style={inputStyle}>
            <option value="">Qualquer cliente</option>
            {clientes.map((c) => <option key={c.id} value={c.id}>{c.nome} — {foneBR(c.whatsapp)}</option>)}
          </select>
          <label style={labelStyle}>Descrição interna</label>
          <input value={f.descricao} onChange={(e) => setF({ ...f, descricao: e.target.value })} placeholder="Ex.: campanha de Natal" style={inputStyle} />
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, padding: 16, borderTop: `1px solid ${T.line}`, background: "#fff", borderRadius: "0 0 6px 6px" }}>
          <button onClick={onClose} style={btnGhost}>Cancelar</button>
          <button onClick={salvar} disabled={salvando} style={{ ...btnPrimary, opacity: salvando ? 0.6 : 1 }}>{salvando ? "Salvando…" : "Salvar cupom"}</button>
        </div>
      </div>
    </div>
  );
}
