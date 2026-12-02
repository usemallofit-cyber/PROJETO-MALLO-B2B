// Conversa com a API do Asaas. A chave fica só no servidor (segredo
// ASAAS_API_KEY no Supabase) — nunca vai para o navegador.
// ASAAS_ENV = "production" usa a conta real; qualquer outro valor usa o sandbox.

export const PAID_STATUSES = new Set(["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"]);

export function asaasBase(): string {
  return Deno.env.get("ASAAS_ENV") === "production"
    ? "https://api.asaas.com/v3"
    : "https://api-sandbox.asaas.com/v3";
}

export class AsaasError extends Error {
  status: number;
  data: unknown;
  constructor(message: string, status: number, data: unknown) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function asaas(path: string, init: RequestInit = {}): Promise<any> {
  const key = Deno.env.get("ASAAS_API_KEY");
  if (!key) throw new AsaasError("Pagamento online ainda não configurado (falta a chave do Asaas).", 500, null);
  const res = await fetch(asaasBase() + path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "mallo-b2b",
      "access_token": key,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let data: any = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = Array.isArray(data?.errors) && data.errors.length
      ? data.errors.map((e: any) => e.description).join("; ")
      : `Asaas respondeu ${res.status}`;
    throw new AsaasError(msg, res.status, data);
  }
  return data;
}

// Cancela uma cobrança que ainda não foi paga (ignora erro: pode já ter sido removida)
export async function cancelPayment(paymentId?: string | null) {
  if (!paymentId) return;
  try { await asaas(`/payments/${paymentId}`, { method: "DELETE" }); }
  catch (e) { console.warn("Não consegui cancelar a cobrança", paymentId, String(e)); }
}

export async function cancelInstallment(installmentId?: string | null) {
  if (!installmentId) return;
  try { await asaas(`/installments/${installmentId}`, { method: "DELETE" }); }
  catch (e) { console.warn("Não consegui cancelar o parcelamento", installmentId, String(e)); }
}

export async function cancelCardCharge(order: { asaas_card_installment_id?: string | null; asaas_card_payment_id?: string | null }) {
  if (order.asaas_card_installment_id) await cancelInstallment(order.asaas_card_installment_id);
  else await cancelPayment(order.asaas_card_payment_id);
}

// Data de hoje no horário de Brasília (vencimento da cobrança)
export function todaySP(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
}
