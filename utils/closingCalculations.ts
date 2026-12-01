/**
 * Utilitário de Cálculos do Fechamento de Caixa - BelaFarma
 * 
 * Regras Financeiras:
 * 1. Dinheiro Físico (Gaveta):
 *    Gaveta Esperada = Saldo Inicial (Troco) + Vendas em Dinheiro (Digifarma)
 *                      + Recebimento de Crediário (fiado antigo pago hoje em dinheiro)
 *                      + Entradas Extras + Produtos Não Cadastrados
 *                      - Despesas Pagas pelo Caixa - Sangrias Realizadas
 *    Diferença de Dinheiro = Dinheiro Físico Contado na Gaveta - Gaveta Esperada
 * 
 * 2. Valores Digitais (Cartões & Pix):
 *    Cartões Conferidos = M1 (Débito + Crédito 1x + Parcelado) + M2 (Débito + Crédito 1x + Parcelado) + Outros
 *    Pix Conferido = Pix Maquininhas (comprovante POS) + Pix Direto na Conta (Banco Inter / WhatsApp)
 *    Total Digital Conferido = Cartões Conferidos + Pix Conferido
 *    Total Digital Esperado = Débito + Crédito (à vista + parcelado) + Pix + Outros do Digifarma
 *    Diferença Digital = Total Digital Conferido - Total Digital Esperado
 * 
 * 3. Totalizador Geral:
 *    Divergência Global = Diferença de Dinheiro + Diferença Digital
 */

export const round2 = (num: number): number => {
  if (isNaN(num) || !isFinite(num)) return 0;
  return Math.round((Number(num) + Number.EPSILON) * 100) / 100;
};

export interface CashReconciliationInput {
  initialCash: number;       // Saldo inicial (troco de abertura)
  cashSales: number;         // Vendas do dia recebidas em dinheiro no Digifarma
  creditReceipts: number;    // Recebimento de fiado/crediário antigo pago em dinheiro
  receivedExtra?: number;    // Entradas extras avulsas
  suprimentos?: number;      // Suprimentos / reforços de troco colocados no caixa durante o dia
  nonRegistered?: number;    // Vendas sem cadastro em dinheiro
  expenses: number;          // Despesas operacionais pagas em dinheiro
  sangrias: number;          // Sangrias / retiradas intermediárias realizadas no dia
  countedInDrawer: number;   // Total de cédulas e moedas contadas na gaveta
}

export interface CashReconciliationResult {
  expectedInDrawer: number;    // Saldo que deveria estar na gaveta no final
  countedInDrawer: number;     // Saldo físico apurado
  cashDifference: number;      // countedInDrawer - expectedInDrawer (positivo = sobra, negativo = falta)
  totalCashHandled: number;    // countedInDrawer + sangrias
  totalInflows: number;        // initialCash + cashSales + creditReceipts + receivedExtra + nonRegistered
  totalOutflows: number;       // expenses + sangrias
  isBalanced: boolean;         // Math.abs(cashDifference) < 0.05
}

export interface CardGridValues {
  m1_debit?: number;
  m1_credit?: number;
  m1_installments?: number;
  m2_debit?: number;
  m2_credit?: number;
  m2_installments?: number;
  others?: number;
}

export interface DigitalReconciliationInput {
  cardGrid: CardGridValues;
  pixMachine: number;        // Pix lançado pela maquininha de cartão (filipeta)
  pixDirect: number;         // Pix recebido na conta bancária (Banco Inter)
  erpDebit: number;          // Vendas Débito no Digifarma
  erpCredit: number;         // Vendas Crédito à Vista no Digifarma
  erpInstallments?: number;  // Vendas Crédito Parcelado no Digifarma
  erpPix: number;            // Total Pix registrado no Digifarma
  erpOthers?: number;        // Outras modalidades digitais no Digifarma
  creditReceiptsDebit?: number;   // Recebimentos de crediário no Débito
  creditReceiptsCredit?: number;  // Recebimentos de crediário no Crédito
  creditReceiptsPix?: number;     // Recebimentos de crediário no Pix
  creditReceiptsOthers?: number;  // Recebimentos de crediário em Outras formas digitais
}

export interface DigitalReconciliationResult {
  totalDebitCounted: number;
  totalCreditCounted: number;
  totalInstallmentsCounted: number;
  totalCardsCounted: number;
  totalPixCounted: number;
  totalDigitalCounted: number;
  totalDigitalCrediarioReceipts: number;
  erpDigitalExpected: number;
  digitalDifference: number; // totalDigitalCounted - erpDigitalExpected
  debitDifference: number;
  creditDifference: number;
  pixDifference: number;
  isBalanced: boolean;
}

export interface GlobalClosingInput {
  cash: CashReconciliationInput;
  digital: DigitalReconciliationInput;
  totalSales: number;        // Venda Bruta total do Digifarma
  totalCrediario: number;    // Vendas em fiado novo no Digifarma (não liquidadas)
}

export interface GlobalClosingResult {
  cash: CashReconciliationResult;
  digital: DigitalReconciliationResult;
  globalDifference: number;    // cashDifference + digitalDifference
  totalConferido: number;      // countedInDrawer + sangrias + totalDigitalCounted
  subtotalSoma: number;        // Saldo total esperado reconciliado
  isBalanced: boolean;
}

/**
 * Reconciliação do Dinheiro Físico (Gaveta)
 */
export function calculateCashReconciliation(input: CashReconciliationInput): CashReconciliationResult {
  const initialCash = round2(input.initialCash || 0);
  const cashSales = round2(input.cashSales || 0);
  const creditReceipts = round2(input.creditReceipts || 0);
  const receivedExtra = round2(input.receivedExtra || 0);
  const suprimentos = round2(input.suprimentos || 0);
  const nonRegistered = round2(input.nonRegistered || 0);
  const expenses = round2(input.expenses || 0);
  const sangrias = round2(input.sangrias || 0);
  const countedInDrawer = round2(input.countedInDrawer || 0);

  const totalInflows = round2(initialCash + cashSales + creditReceipts + receivedExtra + suprimentos + nonRegistered);
  const totalOutflows = round2(expenses + sangrias);
  const expectedInDrawer = round2(totalInflows - totalOutflows);
  const cashDifference = round2(countedInDrawer - expectedInDrawer);
  const totalCashHandled = round2(countedInDrawer + sangrias);

  return {
    expectedInDrawer,
    countedInDrawer,
    cashDifference,
    totalCashHandled,
    totalInflows,
    totalOutflows,
    isBalanced: Math.abs(cashDifference) < 0.05,
  };
}

/**
 * Reconciliação dos Valores Digitais (Cartões e Pix)
 */
export function calculateDigitalReconciliation(input: DigitalReconciliationInput): DigitalReconciliationResult {
  const g = input.cardGrid || {};
  const m1_deb = round2(g.m1_debit || 0);
  const m1_cred = round2(g.m1_credit || 0);
  const m1_inst = round2(g.m1_installments || 0);
  const m2_deb = round2(g.m2_debit || 0);
  const m2_cred = round2(g.m2_credit || 0);
  const m2_inst = round2(g.m2_installments || 0);
  const others = round2(g.others || 0);

  const totalDebitCounted = round2(m1_deb + m2_deb);
  const totalCreditCounted = round2(m1_cred + m2_cred);
  const totalInstallmentsCounted = round2(m1_inst + m2_inst);
  const totalCardsCounted = round2(totalDebitCounted + totalCreditCounted + totalInstallmentsCounted + others);

  const pixMachine = round2(input.pixMachine || 0);
  const pixDirect = round2(input.pixDirect || 0);
  const totalPixCounted = round2(pixMachine + pixDirect);

  const totalDigitalCounted = round2(totalCardsCounted + totalPixCounted);

  const erpDebit = round2(input.erpDebit || 0);
  const erpCredit = round2(input.erpCredit || 0);
  const erpInstallments = round2(input.erpInstallments || 0);
  const erpPix = round2(input.erpPix || 0);
  const erpOthers = round2(input.erpOthers || 0);

  const creditReceiptsDebit = round2(input.creditReceiptsDebit || 0);
  const creditReceiptsCredit = round2(input.creditReceiptsCredit || 0);
  const creditReceiptsPix = round2(input.creditReceiptsPix || 0);
  const creditReceiptsOthers = round2(input.creditReceiptsOthers || 0);

  const totalDigitalCrediarioReceipts = round2(
    creditReceiptsDebit + creditReceiptsCredit + creditReceiptsPix + creditReceiptsOthers
  );

  const expectedDebit = round2(erpDebit + creditReceiptsDebit);
  const expectedCredit = round2(erpCredit + erpInstallments + creditReceiptsCredit);
  const expectedPix = round2(erpPix + creditReceiptsPix);
  const expectedOthers = round2(erpOthers + creditReceiptsOthers);

  const erpDigitalExpected = round2(expectedDebit + expectedCredit + expectedPix + expectedOthers);
  const digitalDifference = round2(totalDigitalCounted - erpDigitalExpected);

  const debitDifference = round2(totalDebitCounted - expectedDebit);
  const creditDifference = round2((totalCreditCounted + totalInstallmentsCounted) - expectedCredit);
  const pixDifference = round2(totalPixCounted - expectedPix);

  return {
    totalDebitCounted,
    totalCreditCounted,
    totalInstallmentsCounted,
    totalCardsCounted,
    totalPixCounted,
    totalDigitalCounted,
    totalDigitalCrediarioReceipts,
    erpDigitalExpected,
    digitalDifference,
    debitDifference,
    creditDifference,
    pixDifference,
    isBalanced: Math.abs(digitalDifference) < 0.05,
  };
}

/**
 * Reconciliação Global Completa
 */
export function calculateGlobalClosing(input: GlobalClosingInput): GlobalClosingResult {
  const cashRes = calculateCashReconciliation(input.cash);
  const digitalRes = calculateDigitalReconciliation(input.digital);

  const globalDifference = round2(cashRes.cashDifference + digitalRes.digitalDifference);

  // Total conferido no dia = Dinheiro físico em circulação (gaveta + sangrias) + Meios digitais
  const totalConferido = round2(cashRes.totalCashHandled + digitalRes.totalDigitalCounted);

  // Saldo esperado global:
  // Vendas totais líquidas de fiado novo + Saldo Inicial + Recebimentos de Fiado (dinheiro + digitais) + Extras + Suprimentos + Não cadastrados - Despesas
  const totalSales = round2(input.totalSales || 0);
  const totalCrediario = round2(input.totalCrediario || 0);
  const initialCash = round2(input.cash.initialCash || 0);
  const creditReceiptsCash = round2(input.cash.creditReceipts || 0);
  const totalDigitalCrediarioReceipts = round2(digitalRes.totalDigitalCrediarioReceipts || 0);
  const receivedExtra = round2(input.cash.receivedExtra || 0);
  const suprimentos = round2(input.cash.suprimentos || 0);
  const nonRegistered = round2(input.cash.nonRegistered || 0);
  const expenses = round2(input.cash.expenses || 0);

  const subtotalSoma = round2(
    (totalSales - totalCrediario) +
      initialCash +
      creditReceiptsCash +
      totalDigitalCrediarioReceipts +
      receivedExtra +
      suprimentos +
      nonRegistered -
      expenses
  );

  return {
    cash: cashRes,
    digital: digitalRes,
    globalDifference,
    totalConferido,
    subtotalSoma,
    isBalanced: Math.abs(globalDifference) < 0.05,
  };
}

export interface ResolveInitialCashInput {
  savedFormState?: { initialCash?: number | string | null } | null;
  savedNextInitial?: number | string | null;
  history?: Array<{
    id?: string;
    date?: string;
    totalInDrawer?: number;
    safeDeposit?: number;
  }> | null;
}

/**
 * Resolve o Saldo Inicial (Troco) priorizando estado salvo válido > troco salvo do último fechamento > último fechamento físico (ignorando PREV*).
 */
export function resolveInitialCash({
  savedFormState,
  savedNextInitial,
  history,
}: ResolveInitialCashInput): number {
  if (savedFormState && savedFormState.initialCash !== undefined && savedFormState.initialCash !== null) {
    const formVal = Number(savedFormState.initialCash);
    if (Number.isFinite(formVal) && formVal > 0) {
      return round2(formVal);
    }
  }

  if (savedNextInitial !== undefined && savedNextInitial !== null && savedNextInitial !== '') {
    const nextVal = Number(savedNextInitial);
    if (Number.isFinite(nextVal) && nextVal >= 0) {
      return round2(nextVal);
    }
  }

  const physicalClosings = (history || []).filter(
    (h) => h && !String(h.id || '').toUpperCase().startsWith('PREV')
  );
  if (physicalClosings.length > 0) {
    const sorted = [...physicalClosings].sort((a, b) => {
      const ta = a.date ? new Date(a.date).getTime() : 0;
      const tb = b.date ? new Date(b.date).getTime() : 0;
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    });
    const last = sorted[0];
    const diff = round2((Number(last.totalInDrawer) || 0) - (Number(last.safeDeposit) || 0));
    return diff >= 0 ? diff : 0;
  }

  return 0;
}

function toLocalYmdHelper(dateInput: string | Date): string {
  if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
    return dateInput.trim();
  }
  const d = dateInput instanceof Date ? new Date(dateInput.getTime()) : new Date(dateInput);
  if (isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export interface DailyRecordLike {
  id: string;
  date: string;
  lancado?: boolean;
  [key: string]: any;
}

export interface ClosingHistoryLike {
  id?: string;
  date?: string;
  [key: string]: any;
}

/**
 * Filtra os registros diários pendentes (!r.lancado) dentro da janela do dia comercial:
 * hoje, ou ontem também se agora < 06:00 e ontem ainda não possuir fechamento no histórico.
 */
export function filterActiveDailyRecordsForClosing<T extends DailyRecordLike>(
  dailyRecords: T[],
  history: ClosingHistoryLike[],
  now: Date = new Date()
): T[] {
  const refNow = new Date(now.getTime());
  const todayYmd = toLocalYmdHelper(refNow);
  const yesterdayDate = new Date(refNow.getFullYear(), refNow.getMonth(), refNow.getDate() - 1);
  const yesterdayYmd = toLocalYmdHelper(yesterdayDate);

  const yesterdayClosed = (history || []).some(
    (h) => h && !String(h.id || '').toUpperCase().startsWith('PREV') && h.date && toLocalYmdHelper(h.date) === yesterdayYmd
  );

  const allowedDates = new Set<string>([todayYmd]);
  if (refNow.getHours() < 6 && !yesterdayClosed) {
    allowedDates.add(yesterdayYmd);
  }

  return (dailyRecords || []).filter((r) => {
    if (!r || r.lancado) return false;
    if (!r.date) return false;
    const recYmd = toLocalYmdHelper(r.date);
    return allowedDates.has(recYmd);
  });
}

export interface CashMovementItem {
  id: string;
  desc: string;
  val: number;
}

export interface PdvCashMovementInput {
  id?: string;
  movement_type?: string;
  amount?: number;
  val?: number;
  reason?: string;
  desc?: string;
}

function normalizeMovementDesc(text: string): string {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

/**
 * Mescla SANGRIA do DailyRecords com movimentações [F4] (deduplicando entradas idênticas)
 * e separa SUPRIMENTO do [F4].
 */
export function mergeCashMovements(
  dailySangrias: Array<{ id?: string; desc?: string; val?: number }> = [],
  pdvMovements: PdvCashMovementInput[] = []
): { sangrias: CashMovementItem[]; suprimentos: CashMovementItem[] } {
  const sangrias: CashMovementItem[] = [];
  const suprimentos: CashMovementItem[] = [];
  const seenSangriaIds = new Set<string>();
  const seenSuprimentoIds = new Set<string>();
  const dailyKeyCounts = new Map<string, number>();

  for (const s of dailySangrias || []) {
    if (!s) continue;
    const val = round2(Number(s.val) || 0);
    if (val <= 0) continue;
    const id = String(s.id || `daily-sangria-${sangrias.length + 1}`);
    if (seenSangriaIds.has(id)) continue;
    const desc = String(s.desc || 'Sangria de Caixa').trim();
    seenSangriaIds.add(id);
    sangrias.push({ id, desc, val });

    const key = `${normalizeMovementDesc(desc)}|${val.toFixed(2)}`;
    dailyKeyCounts.set(key, (dailyKeyCounts.get(key) || 0) + 1);
  }

  for (const m of pdvMovements || []) {
    if (!m) continue;
    const tipo = String(m.movement_type || '').toUpperCase().trim();
    const val = round2(Number(m.amount ?? m.val) || 0);
    if (val <= 0) continue;

    if (tipo === 'SANGRIA') {
      const id = String(m.id || `pdv-sangria-${sangrias.length + 1}`);
      if (seenSangriaIds.has(id)) continue;
      const desc = String(m.reason || m.desc || 'Sangria de Caixa').trim();
      const key = `${normalizeMovementDesc(desc)}|${val.toFixed(2)}`;
      const availableMatches = dailyKeyCounts.get(key) || 0;
      if (availableMatches > 0) {
        dailyKeyCounts.set(key, availableMatches - 1);
        continue;
      }
      seenSangriaIds.add(id);
      sangrias.push({ id, desc, val });
    } else if (tipo === 'SUPRIMENTO') {
      const id = String(m.id || `pdv-suprimento-${suprimentos.length + 1}`);
      if (seenSuprimentoIds.has(id)) continue;
      const desc = String(m.reason || m.desc || 'Suprimento / Reforço de Caixa').trim();
      seenSuprimentoIds.add(id);
      suprimentos.push({ id, desc, val });
    }
  }

  return { sangrias, suprimentos };
}

export interface CreditReceiptEntry {
  id: string;
  date: string;
  customer: string;
  val: number;
  description?: string;
  paymentMethod?: string;
}

/**
 * Mescla recebimentos de crediário em dinheiro legados (DailyRecords)
 * com os recebimentos em dinheiro vindos de card_payments / CONTAS_RECEBIDAS,
 * deduplicando por ID ou (cliente_normalizado, val).
 */
export function mergeCrediarioReceipts(
  dailyCreditReceipts: CreditReceiptEntry[] = [],
  liveCrediarioCashItems: CreditReceiptEntry[] = []
): CreditReceiptEntry[] {
  const result: CreditReceiptEntry[] = [];
  const seenIds = new Set<string>();
  const dailyKeyCounts = new Map<string, number>();

  for (const item of dailyCreditReceipts || []) {
    if (!item) continue;
    const val = round2(Number(item.val) || 0);
    if (val <= 0) continue;
    const id = String(item.id || `daily-rec-${result.length + 1}`);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const customer = String(item.customer || 'Cliente').trim();
    result.push({
      id,
      date: String(item.date || ''),
      customer,
      val,
      description: item.description,
      paymentMethod: item.paymentMethod,
    });
    const key = `${normalizeMovementDesc(customer)}|${val.toFixed(2)}`;
    dailyKeyCounts.set(key, (dailyKeyCounts.get(key) || 0) + 1);
  }

  for (const item of liveCrediarioCashItems || []) {
    if (!item) continue;
    if (
      item.paymentMethod &&
      item.paymentMethod !== 'cash' &&
      String(item.paymentMethod).toUpperCase() !== 'DINHEIRO'
    ) {
      continue;
    }
    const val = round2(Number(item.val) || 0);
    if (val <= 0) continue;
    const id = String(item.id || `live-rec-${result.length + 1}`);
    if (seenIds.has(id)) continue;
    const customer = String(item.customer || 'Cliente').trim();
    const key = `${normalizeMovementDesc(customer)}|${val.toFixed(2)}`;
    const availableMatches = dailyKeyCounts.get(key) || 0;
    if (availableMatches > 0) {
      dailyKeyCounts.set(key, availableMatches - 1);
      continue;
    }
    seenIds.add(id);
    result.push({
      id,
      date: String(item.date || ''),
      customer,
      val,
      description: item.description,
      paymentMethod: item.paymentMethod || 'cash',
    });
  }

  return result;
}

/**
 * Sugere o valor de Pix da Maquininha deduzindo o Pix Direto do total esperado (Vendas Pix + Rec. Crediário Pix).
 */
export function suggestMachinePix(
  erpPixTotal: number,
  creditReceiptsPix: number = 0,
  pixDirect: number = 0
): number {
  return Math.max(
    0,
    round2((Number(erpPixTotal || 0) + Number(creditReceiptsPix || 0)) - Number(pixDirect || 0))
  );
}
