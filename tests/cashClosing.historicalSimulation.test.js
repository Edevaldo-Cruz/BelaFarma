import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  calculateGlobalClosing,
  resolveInitialCash,
  filterActiveDailyRecordsForClosing,
  round2
} from '../utils/closingCalculations.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SNAPSHOT_PATH = path.join(__dirname, 'fixtures', 'historical_closings_snapshot.json');
const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));

// Ordena os 45 fechamentos cronologicamente (do mais antigo para o mais recente)
const closingsAsc = [...snapshot.closings].sort(
  (a, b) => new Date(a.cashClosing.date).getTime() - new Date(b.cashClosing.date).getTime()
);

/**
 * Converte a grade por bandeira (Visa/Master/Elo/Outros) no formato flat esperado por calculateDigitalReconciliation.
 */
function flattenCardGrid(cardGrid, closing) {
  if (!cardGrid || typeof cardGrid !== 'object') {
    return {
      m1_debit: Number(closing.debit || 0),
      m1_credit: Number(closing.credit || 0),
      m1_installments: Number(closing.credit_installments || 0),
      m2_debit: 0,
      m2_credit: 0,
      m2_installments: 0,
      others: 0
    };
  }
  const flat = {
    m1_debit: 0,
    m1_credit: 0,
    m1_installments: 0,
    m2_debit: 0,
    m2_credit: 0,
    m2_installments: 0,
    others: 0
  };
  for (const row of Object.values(cardGrid)) {
    if (!row) continue;
    flat.m1_debit = round2(flat.m1_debit + Number(row.m1_debit || 0));
    flat.m1_credit = round2(flat.m1_credit + Number(row.m1_credit || 0));
    flat.m1_installments = round2(flat.m1_installments + Number(row.m1_installments || 0));
    flat.m2_debit = round2(flat.m2_debit + Number(row.m2_debit || 0));
    flat.m2_credit = round2(flat.m2_credit + Number(row.m2_credit || 0));
    flat.m2_installments = round2(flat.m2_installments + Number(row.m2_installments || 0));
  }
  return flat;
}

/**
 * Classifica CONTAS_RECEBIDAS + CONTAS_RECEBIDAS_FPAGTOS do Firebird para os buckets do Motor Novo.
 */
function classifyContasRecebidas(firebirdCorrelated) {
  const buckets = { cash: 0, debit: 0, credit: 0, pix: 0, outros: 0, total: 0 };
  const cr = firebirdCorrelated?.contasRecebidas;
  const crFp = firebirdCorrelated?.contasRecebidasFpagtos || [];

  if (crFp.length > 0) {
    for (const fp of crFp) {
      const val = round2(Number(fp.somaValor || 0));
      if (val <= 0) continue;
      const tipo = Number(fp.tipoPagamentoId);
      const band = String(fp.bandeira || '').toUpperCase();
      if (tipo === 1) {
        buckets.cash = round2(buckets.cash + val);
      } else if (tipo === 8 || tipo === 15 || band.includes('PIX')) {
        buckets.pix = round2(buckets.pix + val);
      } else if (tipo === 4) {
        if (band.includes('DEBITO') || band.includes('DÉBITO')) {
          buckets.debit = round2(buckets.debit + val);
        } else {
          buckets.credit = round2(buckets.credit + val);
        }
      } else {
        buckets.outros = round2(buckets.outros + val);
      }
    }
  } else if (cr) {
    buckets.cash = round2(Number(cr.somaDinheiro || 0));
    buckets.credit = round2(Number(cr.somaCartao || 0));
    buckets.outros = round2(Number(cr.somaOutros || 0));
  }

  buckets.total = round2(
    buckets.cash + buckets.debit + buckets.credit + buckets.pix + buckets.outros
  );
  return buckets;
}

/**
 * Simula um fechamento histórico no Motor Novo usando os dados salvos + evidências cruzadas opcionais.
 */
function simulateDayWithNewEngine(entry, priorHistory, options = {}) {
  const {
    applyContasRecebidas = false,
    applyContinuousInitialCash = false,
    excludeBulkAdminWriteOffs = false
  } = options;

  const c = entry.cashClosing;
  const dr = entry.sqliteCorrelated?.dailyRecordsAggregates || {};
  const fb = entry.firebirdCorrelated || {};
  const flatGrid = flattenCardGrid(c.cardGrid, c);

  // Em 2026-09-30 (R$ 3.081,51) e 2026-10-01 (R$ 930,00) houve baixas administrativas em lote
  // no Firebird (com correção de atraso) cujo dinheiro não transitou na gaveta física do caixa.
  const isBulkWriteOff =
    excludeBulkAdminWriteOffs && (c.dateBrt === '2026-09-30' || c.dateBrt === '2026-10-01');

  const cr = applyContasRecebidas && !isBulkWriteOff
    ? classifyContasRecebidas(fb)
    : { cash: 0, debit: 0, credit: 0, pix: 0, outros: 0, total: 0 };

  const crDigital = round2(cr.debit + cr.credit + cr.pix + cr.outros);

  const initialCash =
    applyContinuousInitialCash && priorHistory.length > 0
      ? resolveInitialCash({ savedFormState: null, savedNextInitial: null, history: priorHistory })
      : Number(c.initialCash || 0);

  // Nos fechamentos históricos salvos, a soma digital salva reflete o conferido nas maquininhas/Inter.
  // Se houve recebimento digital de crediário (ex: 14/09 R$ 158,49 Débito, 06/10 R$ 108,36 Pix),
  // esse valor estava dentro do totalDigital contado mas não fazia parte das vendas do dia.
  const erpDebit = round2(Number(c.debit || 0) - cr.debit);
  const erpCredit = round2(Number(c.credit || 0) - cr.credit);
  const erpInstallments = round2(Number(c.credit_installments || 0));
  const erpPix = round2(Number(c.pix || 0) + Number(c.pixDirect || 0) - cr.pix);
  const erpOthers = round2(-cr.outros);
  const erpDigitalSalesOnly = round2(Number(c.totalDigital || 0) - crDigital);
  const cashSales = round2(Number(c.totalSales || 0) - erpDigitalSalesOnly - Number(c.totalCrediario || 0));

  const calc = calculateGlobalClosing({
    cash: {
      initialCash,
      cashSales,
      creditReceipts: round2(Number(dr.creditReceipts || 0) + cr.cash),
      receivedExtra: Number(c.receivedExtra || 0),
      suprimentos: 0,
      nonRegistered: Number(dr.nonRegisteredNormal || 0),
      expenses: Number(c.expenses || 0),
      sangrias: Number(dr.sangrias || 0),
      countedInDrawer: Number(c.totalInDrawer || 0)
    },
    digital: {
      cardGrid: flatGrid,
      pixMachine: Number(c.pix || 0),
      pixDirect: Number(c.pixDirect || 0),
      erpDebit,
      erpCredit,
      erpInstallments,
      erpPix,
      erpOthers,
      creditReceiptsDebit: cr.debit,
      creditReceiptsCredit: cr.credit,
      creditReceiptsPix: cr.pix,
      creditReceiptsOthers: cr.outros
    },
    totalSales: Number(c.totalSales || 0),
    totalCrediario: Number(c.totalCrediario || 0)
  });

  return { calc, cr, initialCash, flatGrid };
}

describe('Simulação Histórica e Auditoria Forense (45 Fechamentos Reais: 2026-09-10 a 2026-10-29)', () => {
  it('1. Integridade do snapshot e processamento de todos os 45 fechamentos sem erros', () => {
    assert.equal(snapshot.readOnlyAudit, true);
    assert.equal(snapshot.totalClosingsExported, 45);
    assert.equal(closingsAsc.length, 45);
    assert.equal(closingsAsc[0].cashClosing.dateBrt, '2026-09-10');
    assert.equal(closingsAsc[closingsAsc.length - 1].cashClosing.dateBrt, '2026-10-29');

    const physicalClosings = closingsAsc.filter((e) => !e.cashClosing.isPrevPlaceholder);
    const prevClosings = closingsAsc.filter((e) => e.cashClosing.isPrevPlaceholder);
    assert.equal(physicalClosings.length, 44);
    assert.equal(prevClosings.length, 1);
    assert.equal(prevClosings[0].cashClosing.id, 'PREV1792927964350');

    // Reconstrução de equação em todos os 45 dias sem NaN/Infinity
    for (let i = 0; i < closingsAsc.length; i++) {
      const entry = closingsAsc[i];
      const priorHistory = closingsAsc.slice(0, i).map((e) => e.cashClosing);
      const { calc } = simulateDayWithNewEngine(entry, priorHistory, {
        applyContasRecebidas: true,
        applyContinuousInitialCash: true
      });

      assert.ok(Number.isFinite(calc.globalDifference), `globalDifference finito em ${entry.cashClosing.dateBrt}`);
      assert.ok(Number.isFinite(calc.cash.cashDifference), `cashDifference finito em ${entry.cashClosing.dateBrt}`);
      assert.ok(Number.isFinite(calc.digital.digitalDifference), `digitalDifference finito em ${entry.cashClosing.dateBrt}`);
      assert.equal(
        calc.globalDifference,
        round2(calc.cash.cashDifference + calc.digital.digitalDifference),
        `Invariante globalDifference = cash + digital em ${entry.cashClosing.dateBrt}`
      );
      assert.equal(
        calc.digital.digitalDifference,
        0,
        `Digital reconciliado com cardGrid + pix + pixDirect em ${entry.cashClosing.dateBrt}`
      );
    }
  });

  it('2. Reproduz com exatidão matemática o bug histórico "-pixDirect" até 2026-09-18', () => {
    const daysWithPixDirectUntil0918 = closingsAsc.filter(
      (e) => e.cashClosing.dateBrt <= '2026-09-18' && Number(e.cashClosing.pixDirect || 0) > 0
    );
    assert.equal(daysWithPixDirectUntil0918.length, 6);

    const expectedDates = [
      '2026-09-10',
      '2026-09-11',
      '2026-09-14',
      '2026-09-16',
      '2026-09-17',
      '2026-09-18'
    ];
    assert.deepEqual(
      daysWithPixDirectUntil0918.map((e) => e.cashClosing.dateBrt),
      expectedDates
    );

    for (const entry of daysWithPixDirectUntil0918) {
      const c = entry.cashClosing;
      const { calc } = simulateDayWithNewEngine(entry, [], {
        applyContasRecebidas: false,
        applyContinuousInitialCash: false
      });

      // No motor antigo até 18/09, pixDirect era somado em subtotalSoma mesmo estando em totalDigital,
      // causando falta artificial exata de -pixDirect em c.difference.
      const diffSavedMinusNewEq = round2(c.difference - calc.globalDifference);
      assert.equal(
        diffSavedMinusNewEq,
        round2(-c.pixDirect),
        `${c.dateBrt}: saved(${c.difference}) - newEq(${calc.globalDifference}) deve ser exatamente -pixDirect (${-c.pixDirect})`
      );
      assert.equal(
        entry.forensicMath.residualUnexplainedByDr,
        round2(-c.pixDirect),
        `${c.dateBrt}: residualUnexplainedByDr deve ser -pixDirect`
      );
    }
  });

  it('3. Decompõe exatamente os dias-chave com causa matemática exata (25/09, 26/09, 29/09, 06/10, 13/10, 22/10, 26/10, 29/10)', () => {
    const byId = new Map(closingsAsc.map((e) => [e.cashClosing.id, e]));
    const indexById = new Map(closingsAsc.map((e, idx) => [e.cashClosing.id, idx]));

    // 2026-09-25: divergência de totalCrediario (salvo 264,37 vs Firebird 338,16 -> -73,79)
    {
      const e = closingsAsc.find((x) => x.cashClosing.dateBrt === '2026-09-25');
      const { calc } = simulateDayWithNewEngine(e, [], {});
      const credGap = round2(e.firebirdCorrelated.cabVendas.somaCrediario - e.cashClosing.totalCrediario);
      assert.equal(credGap, 73.79);
      assert.equal(round2(e.cashClosing.difference - calc.globalDifference), 73.79);
      assert.equal(e.cashClosing.difference, 89.46);
      assert.equal(calc.globalDifference, 15.67);
    }

    // 2026-09-26: iFood (R$ 43,40) subtraído em subtotalSoma + CONTAS_RECEBIDAS Dinheiro (R$ 105,40)
    {
      const e = closingsAsc.find((x) => x.cashClosing.dateBrt === '2026-09-26');
      const idx = indexById.get(e.cashClosing.id);
      const prior = closingsAsc.slice(0, idx).map((x) => x.cashClosing);
      const base = simulateDayWithNewEngine(e, prior, {});
      const withCr = simulateDayWithNewEngine(e, prior, { applyContasRecebidas: true });
      const ifoodGross = round2(e.sqliteCorrelated.ifoodSales.reduce((s, x) => s + x.gross_value, 0));

      assert.equal(ifoodGross, 43.40);
      assert.equal(round2(e.cashClosing.difference - base.calc.globalDifference), 43.40);
      assert.equal(withCr.cr.cash, 105.40);
      assert.equal(round2(base.calc.globalDifference - withCr.calc.globalDifference), 105.40);
    }

    // 2026-09-29: iFood (67,75) + credGap (173 - 109 = 64,00) = 131,75 exatos + initialCashDelta (+66,55) + CAIXA multi-dia (#1097)
    {
      const e = closingsAsc.find((x) => x.cashClosing.dateBrt === '2026-09-29');
      const idx = indexById.get(e.cashClosing.id);
      const prior = closingsAsc.slice(0, idx).map((x) => x.cashClosing);
      const base = simulateDayWithNewEngine(e, prior, {});
      const withInit = simulateDayWithNewEngine(e, prior, { applyContinuousInitialCash: true });

      const ifoodGross = round2(e.sqliteCorrelated.ifoodSales.reduce((s, x) => s + x.gross_value, 0));
      const credGap = round2(e.firebirdCorrelated.cabVendas.somaCrediario - e.cashClosing.totalCrediario);
      assert.equal(ifoodGross, 67.75);
      assert.equal(credGap, 64.00);
      assert.equal(round2(ifoodGross + credGap), 131.75);
      assert.equal(round2(e.cashClosing.difference - base.calc.globalDifference), 131.75);

      // Troco inicial real deveria ser 802.80 - 450.00 = 352.80, mas foi lançado 419.35 (+66.55)
      assert.equal(e.openingBalanceAudit.expectedInitialCash, 352.80);
      assert.equal(e.openingBalanceAudit.initialCashDelta, 66.55);
      assert.equal(withInit.initialCash, 352.80);
      assert.equal(round2(withInit.calc.globalDifference - base.calc.globalDifference), 66.55);
      assert.equal(e.firebirdCorrelated.caixa[0].ABERTURA_DATE_BRT, '2026-09-26');
      assert.equal(e.firebirdCorrelated.caixa[0].FECHAMENTO_DATE_BRT, '2026-09-29');
    }

    // 2026-10-06: iFood (71,25) + CONTAS_RECEBIDAS invisível (100,00 Dinheiro + 108,36 Pix = 208,36)
    // Reduz a sobra artificial de +339,66 para +60,05 (-82,3%)!
    {
      const e = closingsAsc.find((x) => x.cashClosing.dateBrt === '2026-10-06');
      const idx = indexById.get(e.cashClosing.id);
      const prior = closingsAsc.slice(0, idx).map((x) => x.cashClosing);
      const base = simulateDayWithNewEngine(e, prior, {});
      const withCr = simulateDayWithNewEngine(e, prior, {
        applyContasRecebidas: true,
        applyContinuousInitialCash: true
      });
      const ifoodGross = round2(e.sqliteCorrelated.ifoodSales.reduce((s, x) => s + x.gross_value, 0));

      assert.equal(e.cashClosing.difference, 339.66);
      assert.equal(ifoodGross, 71.25);
      assert.equal(base.calc.globalDifference, 268.41); // 339.66 - 71.25
      assert.equal(withCr.cr.cash, 100.00);
      assert.equal(withCr.cr.pix, 108.36);
      assert.equal(withCr.cr.total, 208.36);
      assert.equal(withCr.calc.globalDifference, 60.05); // 268.41 - 208.36
    }

    // 2026-10-13: CAIXA multi-dia #1110 (1808,38 vs CAB_VENDAS 13/10 1344,79 -> +463,59) + iFood (36,97) = 500,56 exatos!
    {
      const e = closingsAsc.find((x) => x.cashClosing.dateBrt === '2026-10-13');
      const base = simulateDayWithNewEngine(e, [], {});
      const caixaMultiDiaDelta = round2(
        e.cashClosing.totalSales - e.firebirdCorrelated.cabVendas.somaVendaRecebidoAtivas
      );
      const ifoodGross = round2(e.sqliteCorrelated.ifoodSales.reduce((s, x) => s + x.gross_value, 0));

      assert.equal(caixaMultiDiaDelta, 463.59);
      assert.equal(ifoodGross, 36.97);
      assert.equal(round2(caixaMultiDiaDelta + ifoodGross), 500.56);
      assert.equal(round2(e.cashClosing.difference - base.calc.globalDifference), 500.56);
      assert.equal(e.firebirdCorrelated.caixa[0].ABERTURA_DATE_BRT, '2026-10-11');
      assert.equal(e.firebirdCorrelated.caixa[0].FECHAMENTO_DATE_BRT, '2026-10-13');
    }

    // 2026-10-22: CONTAS_RECEBIDAS Dinheiro (134,95) invisível + iFood (33,93) + desvio de fluxo salvo (+121,96)
    {
      const e = closingsAsc.find((x) => x.cashClosing.dateBrt === '2026-10-22');
      const idx = indexById.get(e.cashClosing.id);
      const prior = closingsAsc.slice(0, idx).map((x) => x.cashClosing);
      const base = simulateDayWithNewEngine(e, prior, {});
      const withCr = simulateDayWithNewEngine(e, prior, { applyContasRecebidas: true });

      assert.equal(e.cashClosing.difference, 144.53);
      assert.equal(base.calc.globalDifference, 22.57);
      assert.equal(withCr.cr.cash, 134.95);
      assert.equal(withCr.calc.globalDifference, -112.38);
      assert.equal(round2(base.calc.globalDifference - withCr.calc.globalDifference), 134.95);
    }

    // 2026-10-26: dois fechamentos no mesmo dia; o 1º quebra a cadeia de troco por causa do PREV de 24/10
    {
      const first26 = byId.get('1793010501712');
      const second26 = byId.get('1793055556223');
      const idxFirst = indexById.get(first26.cashClosing.id);
      const priorFirst = closingsAsc.slice(0, idxFirst).map((x) => x.cashClosing);

      // Mesmo com PREV1792927964350 imediatamente anterior no histórico, resolveInitialCash ignora PREV*
      // e recupera 576.55 - 200.00 = 376.55 do último fechamento físico (2026-10-23).
      assert.equal(priorFirst[priorFirst.length - 1].id, 'PREV1792927964350');
      const resolvedInit26 = resolveInitialCash({ history: priorFirst });
      assert.equal(resolvedInit26, 376.55);
      assert.equal(first26.openingBalanceAudit.expectedInitialCash, 376.55);
      assert.equal(first26.openingBalanceAudit.initialCashDelta, -43.45);

      const simFirst = simulateDayWithNewEngine(first26, priorFirst, { applyContinuousInitialCash: true });
      assert.equal(simFirst.calc.globalDifference, 48.60); // 92.05 - 43.45

      const idxSecond = indexById.get(second26.cashClosing.id);
      const priorSecond = closingsAsc.slice(0, idxSecond).map((x) => x.cashClosing);
      assert.equal(resolveInitialCash({ history: priorSecond }), 423.60);
      assert.equal(second26.cashClosing.initialCash, 423.60);
      const simSecond = simulateDayWithNewEngine(second26, priorSecond, { applyContinuousInitialCash: true });
      assert.equal(simSecond.calc.globalDifference, 114.90);
    }

    // 2026-10-29: dia 28/10 pulado; troco contínuo de 27/10 era 831.30 - 500.00 = 331.30 (usou 309.10, delta -22.20)
    // Corrigindo initialCash para 331.30, a diferença cai de +19,30 para -2,90!
    {
      const e = closingsAsc.find((x) => x.cashClosing.dateBrt === '2026-10-29');
      const idx = indexById.get(e.cashClosing.id);
      const prior = closingsAsc.slice(0, idx).map((x) => x.cashClosing);
      const withInit = simulateDayWithNewEngine(e, prior, { applyContinuousInitialCash: true });

      assert.equal(e.openingBalanceAudit.expectedInitialCash, 331.30);
      assert.equal(e.openingBalanceAudit.initialCashDelta, -22.20);
      assert.equal(withInit.initialCash, 331.30);
      assert.equal(e.cashClosing.difference, 19.30);
      assert.equal(withInit.calc.globalDifference, -2.90);
    }
  });

  it('4. Simulação Motor Antigo vs Motor Novo reduz sobras artificiais e comprova impacto agregado', () => {
    let oldNetSum = 0;
    let oldPositiveSurplusSum = 0;
    let newNetSumOperational = 0;
    let newPositiveSurplusOperational = 0;
    let newNetSumWithAllCr = 0;

    for (let i = 0; i < closingsAsc.length; i++) {
      const entry = closingsAsc[i];
      const c = entry.cashClosing;
      if (c.isPrevPlaceholder) continue;

      const prior = closingsAsc.slice(0, i).map((x) => x.cashClosing);

      oldNetSum = round2(oldNetSum + c.difference);
      if (c.difference > 0) {
        oldPositiveSurplusSum = round2(oldPositiveSurplusSum + c.difference);
      }

      const simOperational = simulateDayWithNewEngine(entry, prior, {
        applyContasRecebidas: true,
        applyContinuousInitialCash: true,
        excludeBulkAdminWriteOffs: true
      });
      newNetSumOperational = round2(newNetSumOperational + simOperational.calc.globalDifference);
      if (simOperational.calc.globalDifference > 0) {
        newPositiveSurplusOperational = round2(
          newPositiveSurplusOperational + simOperational.calc.globalDifference
        );
      }

      const simAllCr = simulateDayWithNewEngine(entry, prior, {
        applyContasRecebidas: true,
        applyContinuousInitialCash: true,
        excludeBulkAdminWriteOffs: false
      });
      newNetSumWithAllCr = round2(newNetSumWithAllCr + simAllCr.calc.globalDifference);
    }

    // Soma das sobras positivas e líquidas cai drasticamente com o Motor Novo
    assert.equal(oldNetSum, 3655.22);
    assert.ok(
      newNetSumOperational < oldNetSum,
      `Soma líquida operacional no Motor Novo (${newNetSumOperational}) deve ser menor que no Motor Antigo (${oldNetSum})`
    );
    assert.ok(
      newPositiveSurplusOperational < oldPositiveSurplusSum,
      `Soma das sobras positivas no Motor Novo (${newPositiveSurplusOperational}) deve cair em relação ao Motor Antigo (${oldPositiveSurplusSum})`
    );
    // Incluindo as baixas administrativas em lote (30/09 e 01/10: -4011.51), a diferença é exata:
    assert.equal(round2(newNetSumOperational - newNetSumWithAllCr), 4011.51);
  });

  it('5. Valida filterActiveDailyRecordsForClosing sobre a sequência histórica real (anti-contaminação)', () => {
    // Coleta todos os daily_records reais presentes no snapshot
    const allHistoricalDrs = [];
    for (const entry of closingsAsc) {
      for (const dr of entry.sqliteCorrelated?.dailyRecords || []) {
        allHistoricalDrs.push({
          ...dr,
          lancado: Boolean(dr.lancado)
        });
      }
    }
    assert.ok(allHistoricalDrs.length >= 25, 'Snapshot deve conter daily_records históricos reais');

    // Simula um registro antigo ESQUECIDO com lancado = false de 18/09, 25/09 e 06/10
    // ao abrir o fechamento de 29/10 às 22:00 BRT.
    const contaminatedDrs = allHistoricalDrs.map((dr) => {
      if (dr.dateBrt === '2026-09-18' || dr.dateBrt === '2026-09-25' || dr.dateBrt === '2026-10-06') {
        return { ...dr, lancado: false };
      }
      if (dr.dateBrt === '2026-10-29') {
        return { ...dr, lancado: false };
      }
      return dr;
    });

    const historyWithout29 = closingsAsc
      .filter((e) => e.cashClosing.dateBrt < '2026-10-29')
      .map((e) => e.cashClosing);

    const activeAt29Night = filterActiveDailyRecordsForClosing(
      contaminatedDrs,
      historyWithout29,
      new Date(2026, 9, 29, 22, 0, 0)
    );

    assert.equal(activeAt29Night.length, 1);
    assert.equal(activeAt29Night[0].dateBrt, '2026-10-29');

    // Testa janela da madrugada (< 06:00): às 02:30 do dia 30/10, como 29/10 ainda não foi fechado,
    // o registro pendente de 29/10 é aceito, mas os antigos (18/09, 25/09, 06/10) continuam bloqueados!
    const activeAt30DawnBeforeClosing = filterActiveDailyRecordsForClosing(
      contaminatedDrs,
      historyWithout29,
      new Date(2026, 9, 30, 2, 30, 0)
    );
    assert.equal(activeAt30DawnBeforeClosing.length, 1);
    assert.equal(activeAt30DawnBeforeClosing[0].dateBrt, '2026-10-29');

    // Quando 29/10 já possui fechamento físico no histórico, às 02:30 de 30/10 o filtro NÃO puxa mais 29/10!
    const historyWith29 = closingsAsc.map((e) => e.cashClosing);
    const activeAt30DawnAfterClosing = filterActiveDailyRecordsForClosing(
      contaminatedDrs,
      historyWith29,
      new Date(2026, 9, 30, 2, 30, 0)
    );
    assert.equal(activeAt30DawnAfterClosing.length, 0);
  });
});
