import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  round2,
  calculateCashReconciliation,
  calculateDigitalReconciliation,
  calculateGlobalClosing,
  resolveInitialCash,
  filterActiveDailyRecordsForClosing,
  mergeCashMovements,
  mergeCrediarioReceipts,
  suggestMachinePix
} from '../utils/closingCalculations.ts';

// ---------------------------------------------------------------------------
// Helpers locais que espelham exatamente a contagem por denominações e a
// regra de retirada sugerida implementadas em components/CashClosing.tsx
// ---------------------------------------------------------------------------
const DENOMINATIONS = [
  { key: '100', val: 100 },
  { key: '50', val: 50 },
  { key: '20', val: 20 },
  { key: '10', val: 10 },
  { key: '5', val: 5 },
  { key: '2', val: 2 },
  { key: '1', val: 1 },
  { key: '0.50', val: 0.5 },
  { key: '0.25', val: 0.25 },
  { key: '0.10', val: 0.1 },
  { key: '0.05', val: 0.05 }
];

function sumCurrencyCount(currencyCount) {
  return round2(
    DENOMINATIONS.reduce(
      (acc, d) => acc + (Number(currencyCount[d.key] || 0) * d.val),
      0
    )
  );
}

// Regra de retirada sugerida (CashClosing.tsx):
// 100: todas, 50: >2, 20: >5, 10: >10, 5: >10, 2: >15
function computeSuggestedWithdrawal(c) {
  let total = 0;
  if (c['100']) total += c['100'] * 100;
  if (c['50'] && c['50'] > 2) total += (c['50'] - 2) * 50;
  if (c['20'] && c['20'] > 5) total += (c['20'] - 5) * 20;
  if (c['10'] && c['10'] > 10) total += (c['10'] - 10) * 10;
  if (c['5'] && c['5'] > 10) total += (c['5'] - 10) * 5;
  if (c['2'] && c['2'] > 15) total += (c['2'] - 15) * 2;
  return round2(total);
}

function sumCardGridByBrand(gridByBrand) {
  const brands = ['Visa', 'Master', 'Elo', 'Outros'];
  const totals = {
    m1_debit: 0,
    m1_credit: 0,
    m1_installments: 0,
    m2_debit: 0,
    m2_credit: 0,
    m2_installments: 0,
    others: round2(gridByBrand.others || 0)
  };
  for (const b of brands) {
    const row = gridByBrand[b] || {};
    totals.m1_debit = round2(totals.m1_debit + (row.m1_debit || 0));
    totals.m1_credit = round2(totals.m1_credit + (row.m1_credit || 0));
    totals.m1_installments = round2(totals.m1_installments + (row.m1_installments || 0));
    totals.m2_debit = round2(totals.m2_debit + (row.m2_debit || 0));
    totals.m2_credit = round2(totals.m2_credit + (row.m2_credit || 0));
    totals.m2_installments = round2(totals.m2_installments + (row.m2_installments || 0));
  }
  return totals;
}

// PRNG determinístico Mulberry32 com seed fixa para fuzzing reproduzível
function createSeededRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickMoney(rng, maxReais = 1500, allowZeroProb = 0.2) {
  if (rng() < allowZeroProb) return 0;
  const edge = rng();
  if (edge < 0.1) return round2(0.01 + Math.floor(rng() * 99) / 100);
  if (edge < 0.2) return round2(1 / 3 + Math.floor(rng() * 50) * 1.11); // dízimas
  return round2(Math.floor(rng() * maxReais * 100) / 100);
}

describe('Bateria Combinatória & Fuzzing: Fechamento de Caixa BelaFarma', () => {
  describe('1. Gaveta Física — resolveInitialCash, fontes, deduções, denominações, movimentos e janela', () => {
    it('resolveInitialCash: prioriza savedFormState.initialCash > 0 sobre savedNextInitial e history', () => {
      const val = resolveInitialCash({
        savedFormState: { initialCash: '350.75' },
        savedNextInitial: 280.00,
        history: [{ id: 'CLS-1', date: '2026-11-30T22:00:00', totalInDrawer: 900, safeDeposit: 500 }]
      });
      assert.strictEqual(val, 350.75);
    });

    it('resolveInitialCash: quando savedFormState.initialCash é 0/nulo/inválido e savedNextInitial > 0, usa savedNextInitial', () => {
      assert.strictEqual(
        resolveInitialCash({
          savedFormState: { initialCash: 0 },
          savedNextInitial: 245.50,
          history: [{ id: 'CLS-1', date: '2026-11-30T22:00:00', totalInDrawer: 900, safeDeposit: 500 }]
        }),
        245.50
      );
      assert.strictEqual(
        resolveInitialCash({
          savedFormState: { initialCash: '0' },
          savedNextInitial: '312.40',
          history: []
        }),
        312.40
      );
      assert.strictEqual(
        resolveInitialCash({
          savedFormState: { initialCash: null },
          savedNextInitial: 0,
          history: [{ id: 'CLS-1', date: '2026-11-30T22:00:00', totalInDrawer: 900, safeDeposit: 500 }]
        }),
        0
      );
    });

    it('resolveInitialCash: faz fallback para último fechamento físico válido (totalInDrawer - safeDeposit) ignorando PREV*', () => {
      const val = resolveInitialCash({
        savedFormState: { initialCash: 0 },
        savedNextInitial: null,
        history: [
          { id: 'PREV-2026-11-30', date: '2026-12-01T08:00:00', totalInDrawer: 1000, safeDeposit: 100 },
          { id: 'prev-old', date: '2026-11-29T23:00:00', totalInDrawer: 800, safeDeposit: 0 },
          { id: 'CLS-OLDER', date: '2026-11-28T22:00:00', totalInDrawer: 500, safeDeposit: 200 },
          { id: 'CLS-LATEST', date: '2026-11-30T22:00:00', totalInDrawer: 785.45, safeDeposit: 450.00 }
        ]
      });
      assert.strictEqual(val, 335.45);
    });

    it('resolveInitialCash: clampa em 0 quando safeDeposit > totalInDrawer e retorna 0 sem histórico válido', () => {
      assert.strictEqual(
        resolveInitialCash({
          history: [{ id: 'CLS-1', date: '2026-11-30T22:00:00', totalInDrawer: 200, safeDeposit: 350 }]
        }),
        0
      );
      assert.strictEqual(resolveInitialCash({}), 0);
      assert.strictEqual(
        resolveInitialCash({
          history: [{ id: 'PREV-1', date: '2026-11-30T22:00:00', totalInDrawer: 500, safeDeposit: 100 }]
        }),
        0
      );
    });

    it('Gaveta Física: combina todas as entradas (dinheiro, crediário, extras, suprimentos [F4], não cadastrados/consignado) e deduções (despesas, sangrias)', () => {
      const counts = {
        '100': 2,  // 200.00
        '50': 4,   // 200.00
        '20': 7,   // 140.00
        '10': 12,  // 120.00
        '5': 11,   // 55.00
        '2': 18,   // 36.00
        '1': 9,    // 9.00
        '0.50': 6, // 3.00
        '0.25': 5, // 1.25
        '0.10': 4, // 0.40
        '0.05': 3  // 0.15
      };
      const counted = sumCurrencyCount(counts);
      assert.strictEqual(counted, 764.80);

      // Retirada sugerida:
      // 100: 2*100=200 | 50: (4-2)*50=100 | 20: (7-5)*20=40 | 10: (12-10)*10=20 | 5: (11-10)*5=5 | 2: (18-15)*2=6 => 371
      assert.strictEqual(computeSuggestedWithdrawal(counts), 371.00);

      // Entradas: initial(200) + cashSales(550.20) + creditReceipts(80.50) + extra(25.10) + suprimentos(100.00) + nonRegistered/consignado(44.00) = 999.80
      // Saídas: expenses(35.00) + sangrias(200.00) = 235.00
      // Esperado: 999.80 - 235.00 = 764.80
      const res = calculateCashReconciliation({
        initialCash: 200.00,
        cashSales: 550.20,
        creditReceipts: 80.50,
        receivedExtra: 25.10,
        suprimentos: 100.00,
        nonRegistered: 44.00,
        expenses: 35.00,
        sangrias: 200.00,
        countedInDrawer: counted
      });

      assert.strictEqual(res.totalInflows, 999.80);
      assert.strictEqual(res.totalOutflows, 235.00);
      assert.strictEqual(res.expectedInDrawer, 764.80);
      assert.strictEqual(res.cashDifference, 0.00);
      assert.strictEqual(res.totalCashHandled, 964.80); // 764.80 + 200.00
      assert.strictEqual(res.isBalanced, true);
    });

    it('Regra de retirada sugerida respeita exatamente os limites mínimos de fundo de troco', () => {
      // Exatamente nos limites: nenhuma retirada sugerida (exceto moedas não entram e 100=0)
      const atLimits = {
        '100': 0, '50': 2, '20': 5, '10': 10, '5': 10, '2': 15,
        '1': 50, '0.50': 40, '0.25': 40, '0.10': 100, '0.05': 100
      };
      assert.strictEqual(computeSuggestedWithdrawal(atLimits), 0);

      // 1 unidade acima de cada limite
      const oneAbove = {
        '100': 1, '50': 3, '20': 6, '10': 11, '5': 11, '2': 16,
        '1': 10, '0.50': 10, '0.25': 10, '0.10': 10, '0.05': 10
      };
      // 100 + 50 + 20 + 10 + 5 + 2 = 187
      assert.strictEqual(computeSuggestedWithdrawal(oneAbove), 187);
    });

    it('mergeCashMovements: deduplica sangria idêntica (acentos/espaços/caixa) e soma sangrias e suprimentos distintos', () => {
      const merged = mergeCashMovements(
        [
          { id: 'dr-1', desc: 'Sangria para Cofre  Depósito', val: 300.00 },
          { id: 'dr-2', desc: 'Pagamento Motoboy', val: 45.50 },
          { id: 'dr-zero', desc: 'Inválida', val: 0 }
        ],
        [
          // Idêntica à dr-1 (sem acento e espaços colapsados): deve ser deduplicada
          { id: 'pdv-1', movement_type: 'SANGRIA', reason: 'sangria para cofre deposito', amount: 300.00 },
          // ID igual ao dr-2: deduplicada
          { id: 'dr-2', movement_type: 'SANGRIA', reason: 'Pagamento Motoboy', amount: 45.50 },
          // Segunda sangria com mesmo texto da dr-1 mas agora sem match disponível -> soma!
          { id: 'pdv-2', movement_type: 'SANGRIA', reason: 'Sangria para Cofre Depósito', amount: 300.00 },
          // Sangria distinta
          { id: 'pdv-3', movement_type: 'SANGRIA', reason: 'Sangria Noturna', amount: 120.25 },
          // Suprimentos [F4]
          { id: 'sup-1', movement_type: 'SUPRIMENTO', reason: 'Reforço de Troco Manhã', amount: 150.00 },
          { id: 'sup-1', movement_type: 'SUPRIMENTO', reason: 'Duplicado por ID', amount: 150.00 },
          { id: 'sup-2', movement_type: 'supRimento', reason: 'Troco Tarde', amount: 50.00 },
          { id: 'sup-neg', movement_type: 'SUPRIMENTO', reason: 'Negativo', amount: -10 }
        ]
      );

      assert.strictEqual(merged.sangrias.length, 4);
      const totalSangrias = round2(merged.sangrias.reduce((acc, s) => acc + s.val, 0));
      assert.strictEqual(totalSangrias, 765.75); // 300 + 45.50 + 300 + 120.25

      assert.strictEqual(merged.suprimentos.length, 2);
      const totalSuprimentos = round2(merged.suprimentos.reduce((acc, s) => acc + s.val, 0));
      assert.strictEqual(totalSuprimentos, 200.00);
    });

    it('filterActiveDailyRecordsForClosing: ignora lançados, inclui hoje, inclui ontem só antes das 06:00 sem fechamento e bloqueia 2+ dias atrás', () => {
      const records = [
        { id: 'r-today-open', date: '2026-12-01', lancado: false },
        { id: 'r-today-closed-bool', date: '2026-12-01', lancado: true },
        { id: 'r-today-closed-num', date: '2026-12-01', lancado: 1 },
        { id: 'r-yesterday-open', date: '2026-11-30', lancado: false },
        { id: 'r-2days-ago', date: '2026-11-29', lancado: false },
        { id: 'r-no-date', date: '', lancado: false }
      ];

      // Caso 1: Madrugada (04:30) e ontem NÃO teve fechamento físico (apenas PREV*)
      const dawnNoYesterdayClosing = filterActiveDailyRecordsForClosing(
        records,
        [{ id: 'PREV-2026-11-30', date: '2026-11-30T22:00:00' }],
        new Date(2026, 11, 1, 4, 30, 0)
      );
      assert.deepStrictEqual(
        dawnNoYesterdayClosing.map((r) => r.id),
        ['r-today-open', 'r-yesterday-open']
      );

      // Caso 2: Madrugada (05:59) e ontem JÁ teve fechamento físico
      const dawnWithYesterdayClosing = filterActiveDailyRecordsForClosing(
        records,
        [{ id: 'CLS-2026-11-30', date: '2026-11-30T22:00:00' }],
        new Date(2026, 11, 1, 5, 59, 0)
      );
      assert.deepStrictEqual(
        dawnWithYesterdayClosing.map((r) => r.id),
        ['r-today-open']
      );

      // Caso 3: Exatamente 06:00 (ou 14:00) mesmo sem fechamento de ontem -> não inclui ontem
      const afterSixAm = filterActiveDailyRecordsForClosing(
        records,
        [],
        new Date(2026, 11, 1, 6, 0, 0)
      );
      assert.deepStrictEqual(
        afterSixAm.map((r) => r.id),
        ['r-today-open']
      );
    });
  });

  describe('2. Crediário — Vendas novas, recebimentos em todas as modalidades e mergeCrediarioReceipts', () => {
    it('Abate vendas em crediário novo de totalSales e reconcilia recebimentos em Dinheiro, Débito, Crédito, Pix e Outros', () => {
      // Venda bruta: 2000.00 = 500 Dinheiro + 300 Débito + 400 Crédito + 250 Pix + 150 Outros + 400 Crediário novo
      // Recebimentos de crediário antigo: 80 Dinheiro + 45 Débito + 65 Crédito + 90 Pix + 20 Outros = 300
      const res = calculateGlobalClosing({
        cash: {
          initialCash: 300.00,
          cashSales: 500.00,
          creditReceipts: 80.00,
          receivedExtra: 10.00,
          suprimentos: 50.00,
          nonRegistered: 15.00,
          expenses: 40.00,
          sangrias: 150.00,
          countedInDrawer: 765.00 // 300 + 500 + 80 + 10 + 50 + 15 - 40 - 150 = 765
        },
        digital: {
          cardGrid: {
            m1_debit: 200.00,
            m2_debit: 145.00,          // 345 = 300 + 45
            m1_credit: 265.00,
            m2_credit: 100.00,         // 365
            m1_installments: 60.00,
            m2_installments: 40.00,    // 100 -> 365 + 100 = 465 = 400 + 65
            others: 170.00             // 150 + 20 = 170
          },
          pixMachine: 190.00,
          pixDirect: 150.00,           // 340 = 250 + 90
          erpDebit: 300.00,
          erpCredit: 320.00,
          erpInstallments: 80.00,      // 320 + 80 = 400
          erpPix: 250.00,
          erpOthers: 150.00,
          creditReceiptsDebit: 45.00,
          creditReceiptsCredit: 65.00,
          creditReceiptsPix: 90.00,
          creditReceiptsOthers: 20.00
        },
        totalSales: 2000.00,
        totalCrediario: 400.00
      });

      assert.strictEqual(res.cash.cashDifference, 0);
      assert.strictEqual(res.digital.totalDigitalCrediarioReceipts, 220.00);
      assert.strictEqual(res.digital.erpDigitalExpected, 1320.00);
      assert.strictEqual(res.digital.totalDigitalCounted, 1320.00);
      assert.strictEqual(res.digital.debitDifference, 0);
      assert.strictEqual(res.digital.creditDifference, 0);
      assert.strictEqual(res.digital.pixDifference, 0);
      assert.strictEqual(res.digital.digitalDifference, 0);
      assert.strictEqual(res.globalDifference, 0);
      // totalConferido = (765 + 150) + 1320 = 2235
      // subtotalSoma = (2000 - 400) + 300 + 80 + 220 + 10 + 50 + 15 - 40 = 2235
      assert.strictEqual(res.totalConferido, 2235.00);
      assert.strictEqual(res.subtotalSoma, 2235.00);
      assert.strictEqual(res.isBalanced, true);
    });

    it('mergeCrediarioReceipts: deduplica por ID e por (cliente normalizado, valor) e filtra apenas dinheiro', () => {
      const merged = mergeCrediarioReceipts(
        [
          { id: 'dr-1', date: '2026-12-01', customer: 'João da Silva', val: 75.50 },
          { id: 'dr-2', date: '2026-12-01', customer: 'Maria Souza', val: 40.00 },
          { id: 'dr-0', date: '2026-12-01', customer: 'Inválido', val: 0 }
        ],
        [
          // Mesmo ID -> ignorado
          { id: 'dr-1', date: '2026-12-01', customer: 'João da Silva', val: 75.50, paymentMethod: 'DINHEIRO' },
          // Mesmo cliente normalizado e mesmo valor que dr-2 -> deduplicado
          { id: 'CARDPAY-10', date: '2026-12-01', customer: '  MARIA   SOUZA ', val: 40.00, paymentMethod: 'cash' },
          // Segundo pagamento da Maria Souza de R$ 40,00 no mesmo dia -> não tem mais match disponível, entra!
          { id: 'CARDPAY-11', date: '2026-12-01', customer: 'Maria Souza', val: 40.00, paymentMethod: 'cash' },
          // Pagamentos digitais não devem entrar no merge em dinheiro
          { id: 'CARDPAY-12', date: '2026-12-01', customer: 'Ana Lima', val: 120.00, paymentMethod: 'pix' },
          { id: 'CARDPAY-13', date: '2026-12-01', customer: 'Ana Lima', val: 55.00, paymentMethod: 'debit' },
          // Pagamento em dinheiro novo -> entra!
          { id: 'CONTREC-99', date: '2026-12-01', customer: 'José Pereira', val: 62.30, paymentMethod: 'DINHEIRO' }
        ]
      );

      assert.strictEqual(merged.length, 4);
      const total = round2(merged.reduce((acc, i) => acc + i.val, 0));
      assert.strictEqual(total, 217.80); // 75.50 + 40.00 + 40.00 + 62.30
      assert.deepStrictEqual(
        merged.map((m) => m.id),
        ['dr-1', 'dr-2', 'CARDPAY-11', 'CONTREC-99']
      );
    });
  });

  describe('3. Digital & Maquininhas — Grade M1/M2 × Bandeiras × Modalidades, suggestMachinePix e divergências', () => {
    it('Consolida grade completa M1/M2 × (Visa, Master, Elo, Outros) × (Débito, Crédito 1x, Parcelado) + others', () => {
      const fullGrid = {
        Visa: { m1_debit: 110.10, m1_credit: 220.20, m1_installments: 330.30, m2_debit: 40.40, m2_credit: 50.50, m2_installments: 60.60 },
        Master: { m1_debit: 120.00, m1_credit: 130.00, m1_installments: 140.00, m2_debit: 25.00, m2_credit: 35.00, m2_installments: 45.00 },
        Elo: { m1_debit: 70.50, m1_credit: 80.25, m1_installments: 90.00, m2_debit: 10.00, m2_credit: 15.00, m2_installments: 20.00 },
        Outros: { m1_debit: 15.00, m1_credit: 12.00, m1_installments: 0, m2_debit: 5.00, m2_credit: 8.00, m2_installments: 10.00 },
        others: 42.75
      };

      const cardGrid = sumCardGridByBrand(fullGrid);
      // Débito: M1(315.60) + M2(80.40) = 396.00
      // Crédito 1x: M1(442.45) + M2(108.50) = 550.95
      // Parcelado: M1(560.30) + M2(135.60) = 695.90
      // Others: 42.75
      const res = calculateDigitalReconciliation({
        cardGrid,
        pixMachine: 185.00,
        pixDirect: 65.00,
        erpDebit: 396.00,
        erpCredit: 550.95,
        erpInstallments: 695.90,
        erpPix: 250.00,
        erpOthers: 42.75
      });

      assert.strictEqual(res.totalDebitCounted, 396.00);
      assert.strictEqual(res.totalCreditCounted, 550.95);
      assert.strictEqual(res.totalInstallmentsCounted, 695.90);
      assert.strictEqual(res.totalCardsCounted, 1685.60);
      assert.strictEqual(res.totalPixCounted, 250.00);
      assert.strictEqual(res.totalDigitalCounted, 1935.60);
      assert.strictEqual(res.digitalDifference, 0);
      assert.strictEqual(res.isBalanced, true);
    });

    it('suggestMachinePix nunca duplica pixDirect e nunca retorna negativo', () => {
      assert.strictEqual(suggestMachinePix(300.00, 50.00, 120.45), 229.55);
      assert.strictEqual(suggestMachinePix(100.00, 0, 100.00), 0);
      assert.strictEqual(suggestMachinePix(100.00, 20.00, 150.00), 0);
      assert.strictEqual(suggestMachinePix(0, 0, 0), 0);
    });

    it('Detecta divergências isoladas e combinadas com cashDifference (incluindo tolerância de R$ 0,04 vs R$ 0,05)', () => {
      const resDiff = calculateGlobalClosing({
        cash: {
          initialCash: 200,
          cashSales: 300,
          creditReceipts: 0,
          expenses: 0,
          sangrias: 0,
          countedInDrawer: 490.00 // -10.00
        },
        digital: {
          cardGrid: {
            m1_debit: 95.00,  // esperado 100 -> -5.00
            m1_credit: 215.00 // esperado 200 -> +15.00
          },
          pixMachine: 70.00,
          pixDirect: 20.00,   // esperado 100 -> -10.00 (mas +50 no total? -5 + 15 - 10 = 0!)
          erpDebit: 100.00,
          erpCredit: 200.00,
          erpPix: 100.00
        },
        totalSales: 700,
        totalCrediario: 0
      });

      assert.strictEqual(resDiff.digital.debitDifference, -5.00);
      assert.strictEqual(resDiff.digital.creditDifference, 15.00);
      assert.strictEqual(resDiff.digital.pixDifference, -10.00);
      assert.strictEqual(resDiff.digital.digitalDifference, 0.00);
      assert.strictEqual(resDiff.cash.cashDifference, -10.00);
      assert.strictEqual(resDiff.globalDifference, -10.00);
      assert.strictEqual(resDiff.isBalanced, false);

      // Tolerância < 0.05
      const tolOk = calculateCashReconciliation({
        initialCash: 100, cashSales: 100, creditReceipts: 0, expenses: 0, sangrias: 0, countedInDrawer: 200.04
      });
      assert.strictEqual(tolOk.isBalanced, true);

      const tolFail = calculateCashReconciliation({
        initialCash: 100, cashSales: 100, creditReceipts: 0, expenses: 0, sangrias: 0, countedInDrawer: 200.05
      });
      assert.strictEqual(tolFail.isBalanced, false);
    });
  });

  describe('4. Fuzzing Determinístico — 250 cenários equilibrados + 250 cenários com desvios injetados', () => {
    it('250 cenários aleatórios equilibrados com 16+ variáveis simultâneas fecham com diferença exata 0.00', () => {
      const rng = createSeededRng(20261201);

      for (let i = 0; i < 250; i++) {
        const initialCash = pickMoney(rng, 600, 0.1);
        const cashSales = pickMoney(rng, 2500, 0.1);
        const creditReceiptsCash = pickMoney(rng, 400, 0.25);
        const receivedExtra = pickMoney(rng, 150, 0.4);
        const suprimentos = pickMoney(rng, 300, 0.4);
        const nonRegistered = pickMoney(rng, 120, 0.5);
        const expenses = pickMoney(rng, 250, 0.3);
        const sangrias = pickMoney(rng, 800, 0.3);

        const expectedInDrawer = round2(
          initialCash + cashSales + creditReceiptsCash + receivedExtra + suprimentos + nonRegistered - expenses - sangrias
        );
        const countedInDrawer = expectedInDrawer;

        const m1_debit = pickMoney(rng, 900, 0.15);
        const m2_debit = pickMoney(rng, 500, 0.25);
        const creditReceiptsDebit = pickMoney(rng, Math.min(200, round2(m1_debit + m2_debit)), 0.35);
        const erpDebit = round2(m1_debit + m2_debit - creditReceiptsDebit);

        const m1_credit = pickMoney(rng, 800, 0.15);
        const m2_credit = pickMoney(rng, 400, 0.25);
        const m1_installments = pickMoney(rng, 600, 0.3);
        const m2_installments = pickMoney(rng, 300, 0.4);
        const totalCardsCred = round2(m1_credit + m2_credit + m1_installments + m2_installments);
        const creditReceiptsCredit = pickMoney(rng, Math.min(250, totalCardsCred), 0.35);
        const erpCreditPlusInst = round2(totalCardsCred - creditReceiptsCredit);
        const erpCredit = round2(erpCreditPlusInst * 0.65);
        const erpInstallments = round2(erpCreditPlusInst - erpCredit);

        const pixMachine = pickMoney(rng, 500, 0.2);
        const pixDirect = pickMoney(rng, 400, 0.3);
        const totalPix = round2(pixMachine + pixDirect);
        const creditReceiptsPix = pickMoney(rng, Math.min(180, totalPix), 0.35);
        const erpPix = round2(totalPix - creditReceiptsPix);

        const others = pickMoney(rng, 200, 0.5);
        const creditReceiptsOthers = pickMoney(rng, Math.min(80, others), 0.5);
        const erpOthers = round2(others - creditReceiptsOthers);

        const totalCrediario = pickMoney(rng, 600, 0.25);
        const totalSales = round2(cashSales + erpDebit + erpCredit + erpInstallments + erpPix + erpOthers + totalCrediario);

        const res = calculateGlobalClosing({
          cash: {
            initialCash,
            cashSales,
            creditReceipts: creditReceiptsCash,
            receivedExtra,
            suprimentos,
            nonRegistered,
            expenses,
            sangrias,
            countedInDrawer
          },
          digital: {
            cardGrid: {
              m1_debit,
              m1_credit,
              m1_installments,
              m2_debit,
              m2_credit,
              m2_installments,
              others
            },
            pixMachine,
            pixDirect,
            erpDebit,
            erpCredit,
            erpInstallments,
            erpPix,
            erpOthers,
            creditReceiptsDebit,
            creditReceiptsCredit,
            creditReceiptsPix,
            creditReceiptsOthers
          },
          totalSales,
          totalCrediario
        });

        assert.strictEqual(res.cash.cashDifference, 0, `Iteração ${i}: cashDifference deve ser 0`);
        assert.strictEqual(res.digital.digitalDifference, 0, `Iteração ${i}: digitalDifference deve ser 0`);
        assert.strictEqual(res.globalDifference, 0, `Iteração ${i}: globalDifference deve ser 0`);
        assert.strictEqual(res.totalConferido, res.subtotalSoma, `Iteração ${i}: totalConferido === subtotalSoma`);
        assert.strictEqual(res.isBalanced, true, `Iteração ${i}: isBalanced deve ser true`);
      }
    });

    it('250 variações com desvios injetados (deltaCash, deltaDigital) preservam invariantes algébricos exatos', () => {
      const rng = createSeededRng(987654321);

      for (let i = 0; i < 250; i++) {
        const initialCash = pickMoney(rng, 500, 0.1);
        const cashSales = pickMoney(rng, 1800, 0.1);
        const creditReceipts = pickMoney(rng, 300, 0.2);
        const receivedExtra = pickMoney(rng, 100, 0.4);
        const suprimentos = pickMoney(rng, 200, 0.4);
        const nonRegistered = pickMoney(rng, 80, 0.5);
        const expenses = pickMoney(rng, 200, 0.3);
        const sangrias = pickMoney(rng, 600, 0.3);

        const expectedInDrawer = round2(
          initialCash + cashSales + creditReceipts + receivedExtra + suprimentos + nonRegistered - expenses - sangrias
        );

        const deltaCash = round2((rng() - 0.5) * 200);
        const countedInDrawer = round2(expectedInDrawer + deltaCash);

        const erpDebit = pickMoney(rng, 800, 0.1);
        const erpCredit = pickMoney(rng, 700, 0.1);
        const erpInstallments = pickMoney(rng, 500, 0.3);
        const erpPix = pickMoney(rng, 600, 0.15);
        const erpOthers = pickMoney(rng, 150, 0.5);

        const creditReceiptsDebit = pickMoney(rng, 100, 0.4);
        const creditReceiptsCredit = pickMoney(rng, 120, 0.4);
        const creditReceiptsPix = pickMoney(rng, 90, 0.4);
        const creditReceiptsOthers = pickMoney(rng, 50, 0.5);

        const deltaDebit = round2((rng() - 0.5) * 60);
        const deltaCredit = round2((rng() - 0.5) * 80);
        const deltaPix = round2((rng() - 0.5) * 70);
        const deltaOthers = round2((rng() - 0.5) * 40);
        const deltaDigital = round2(deltaDebit + deltaCredit + deltaPix + deltaOthers);

        const m1_debit = round2(erpDebit + creditReceiptsDebit + deltaDebit);
        const m1_credit = round2(erpCredit + creditReceiptsCredit + deltaCredit);
        const m1_installments = erpInstallments;
        const pixMachine = round2(erpPix + creditReceiptsPix + deltaPix);
        const others = round2(erpOthers + creditReceiptsOthers + deltaOthers);

        const totalCrediario = pickMoney(rng, 400, 0.3);
        const totalSales = round2(cashSales + erpDebit + erpCredit + erpInstallments + erpPix + erpOthers + totalCrediario);

        const res = calculateGlobalClosing({
          cash: {
            initialCash,
            cashSales,
            creditReceipts,
            receivedExtra,
            suprimentos,
            nonRegistered,
            expenses,
            sangrias,
            countedInDrawer
          },
          digital: {
            cardGrid: {
              m1_debit,
              m1_credit,
              m1_installments,
              m2_debit: 0,
              m2_credit: 0,
              m2_installments: 0,
              others
            },
            pixMachine,
            pixDirect: 0,
            erpDebit,
            erpCredit,
            erpInstallments,
            erpPix,
            erpOthers,
            creditReceiptsDebit,
            creditReceiptsCredit,
            creditReceiptsPix,
            creditReceiptsOthers
          },
          totalSales,
          totalCrediario
        });

        assert.strictEqual(res.cash.cashDifference, deltaCash, `Variação ${i}: cashDifference`);
        assert.strictEqual(res.digital.digitalDifference, deltaDigital, `Variação ${i}: digitalDifference`);
        assert.strictEqual(
          res.globalDifference,
          round2(deltaCash + deltaDigital),
          `Variação ${i}: globalDifference`
        );
        assert.strictEqual(
          res.isBalanced,
          Math.abs(round2(deltaCash + deltaDigital)) < 0.05,
          `Variação ${i}: isBalanced`
        );
      }
    });
  });
});
