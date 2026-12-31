/**
 * Serviço de Fechamento de Caixa ao Vivo (Híbrido: Digifarma + Belinha PDV + Crediário)
 * Projetado com injeção de dependências ({ db, queryDigifarmaFn, now }) para testabilidade determinística.
 */

const round2 = (num) => {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
};

/**
 * Calcula a data comercial vigente considerando virada às 03:00 da manhã.
 * @param {Date|string|number} nowInput
 */
function getBusinessDayInfo(nowInput = new Date()) {
  const d = nowInput instanceof Date ? new Date(nowInput.getTime()) : new Date(nowInput);
  if (d.getHours() < 3) {
    d.setDate(d.getDate() - 1);
  }
  const pad = (num) => String(num).padStart(2, '0');
  const businessDateYmd = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const businessDayStart = `${businessDateYmd} 03:00:00`;

  const nextD = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
  const nextDayYmd = `${nextD.getFullYear()}-${pad(nextD.getMonth() + 1)}-${pad(nextD.getDate())}`;
  const businessDayEnd = `${nextDayYmd} 03:00:00`;

  return {
    businessDateYmd,
    businessDayStart,
    businessDayEnd,
    nextDayYmd
  };
}

/**
 * Classifica TIPO_PAGAMENTO_ID / BANDEIRA do Digifarma para os buckets do fechamento.
 */
function classifyDigifarmaPaymentType(tipoPagamentoId, bandeira) {
  const tipo = Number(tipoPagamentoId);
  const band = String(bandeira || '').toUpperCase();

  if (tipo === 1) return 'dinheiro';
  // PIX Direto na Conta: TIPO_PAGAMENTO_ID 8 com BANDEIRA 'PIX DIRETO' (Issue #45)
  if (band.includes('DIRETO') && (tipo === 8 || tipo === 15 || band.includes('PIX'))) return 'pixDirect';
  if (tipo === 8 || tipo === 15 || band.includes('PIX')) return 'pix';
  if (tipo === 4) {
    if (band.includes('DEBITO') || band.includes('DÉBITO')) return 'debit';
    return 'credit';
  }
  if (tipo === 5) return 'crediario';
  return 'outros';
}

/**
 * Classifica método de pagamento local (Belinha / card_payments) para crediarioReceipts.
 */
function classifyCrediarioReceiptMethod(paymentMethod) {
  const pm = String(paymentMethod || '').toUpperCase().trim();
  if (pm === 'DINHEIRO') return 'cash';
  if (pm.includes('DEBITO') || pm.includes('DÉBITO')) return 'debit';
  if (pm.includes('CREDITO') || pm.includes('CRÉDITO') || pm.includes('CARTAO') || pm.includes('CARTÃO')) return 'credit';
  // PIX Direto na Conta (Issue #45) antes do PIX genérico da maquininha
  if (pm.includes('DIRETO')) return 'pixDirect';
  if (pm.includes('PIX')) return 'pix';
  return 'outros';
}

/**
 * Agrega pagamentos do Digifarma por venda aplicando abatimento de VALOR_CANCELADO e
 * de eventual saldo excedente de CAB_VENDAS.VALOR_DEVOLUCAO (Bug #7).
 */
function aggregateDigifarmaPayments(rows = []) {
  const totals = {
    dinheiro: 0,
    debit: 0,
    credit: 0,
    pix: 0,
    pixDirect: 0,
    crediario: 0,
    outros: 0,
    qtdVendas: 0
  };

  if (!Array.isArray(rows) || rows.length === 0) {
    return totals;
  }

  // Suporte defensivo caso receba linhas pré-agrupadas (TOTAL/QTD) sem VENDA_NOTA_ID
  const hasPerSaleRows = rows.some((r) => r.VENDA_NOTA_ID !== undefined && r.VALOR !== undefined);
  if (!hasPerSaleRows) {
    for (const row of rows) {
      const valor = round2(parseFloat(row.TOTAL ?? row.VALOR ?? 0) || 0);
      const qtd = parseInt(row.QTD || 1, 10);
      if (valor <= 0) continue;
      totals.qtdVendas += qtd;
      const bucket = classifyDigifarmaPaymentType(row.TIPO_PAGAMENTO_ID, row.BANDEIRA);
      totals[bucket] = round2(totals[bucket] + valor);
    }
    return totals;
  }

  const bySale = new Map();
  for (const row of rows) {
    const vendaId = row.VENDA_NOTA_ID;
    if (!bySale.has(vendaId)) {
      bySale.set(vendaId, []);
    }
    bySale.get(vendaId).push(row);
  }

  for (const [, saleRows] of bySale.entries()) {
    const valorDevolucao = round2(parseFloat(saleRows[0]?.VALOR_DEVOLUCAO || 0) || 0);
    let sumFpCancelado = 0;

    const prepared = saleRows.map((r) => {
      const val = round2(parseFloat(r.VALOR || 0) || 0);
      const canc = round2(parseFloat(r.VALOR_CANCELADO || 0) || 0);
      sumFpCancelado = round2(sumFpCancelado + canc);
      return {
        tipo: r.TIPO_PAGAMENTO_ID,
        bandeira: r.BANDEIRA,
        net: Math.max(0, round2(val - canc))
      };
    });

    if (valorDevolucao > sumFpCancelado + 0.009) {
      let extraDevolucao = round2(valorDevolucao - sumFpCancelado);
      for (const item of prepared) {
        if (extraDevolucao <= 0) break;
        if (item.net <= 0) continue;
        const abater = Math.min(item.net, extraDevolucao);
        item.net = round2(item.net - abater);
        extraDevolucao = round2(extraDevolucao - abater);
      }
    }

    let saleHasNetValue = false;
    for (const item of prepared) {
      if (item.net <= 0) continue;
      saleHasNetValue = true;
      const bucket = classifyDigifarmaPaymentType(item.tipo, item.bandeira);
      totals[bucket] = round2(totals[bucket] + item.net);
    }

    if (saleHasNetValue) {
      totals.qtdVendas += 1;
    }
  }

  return totals;
}

/**
 * Fallback puro compatível com mapDigifarmaPayment (erp-sales.service.js).
 */
function resolveMapDigifarmaPaymentFn(customFn, localDb) {
  if (typeof customFn === 'function') return customFn;
  try {
    const modPath = require.resolve('../modules/erp/erp-sales.service');
    if (require.cache[modPath] || !localDb || !localDb.memory) {
      const { mapDigifarmaPayment } = require('../modules/erp/erp-sales.service');
      if (typeof mapDigifarmaPayment === 'function') return mapDigifarmaPayment;
    }
  } catch (_) {}

  return (fp) => {
    const id = fp.id;
    const desc = (fp.descricao || '').toUpperCase();
    const valor = parseFloat(fp.valor || 0);
    let method = 'OUTROS';
    if (id === 1) method = 'DINHEIRO';
    else if (id === 4) method = (desc.includes('DEBITO') || desc.includes('DÉBITO')) ? 'CARTAO_DEBITO' : 'CARTAO_CREDITO';
    else if (id === 5) method = 'CREDIARIO';
    else if ((id === 8 || id === 15 || id === 14 || desc.includes('PIX')) && desc.includes('DIRETO')) method = 'PIX_DIRETO';
    else if (id === 8 || id === 15 || id === 14 || desc.includes('PIX')) method = 'PIX';
    return { method, amount: valor, card_brand: desc || undefined };
  };
}

/**
 * Processa vendas locais do Belinha PDV ainda não refletidas no Digifarma (ou fora do cache offline).
 */
function collectUnsyncedBelinhaSales(db, businessDayInfo, excludeDigifarmaIds = null) {
  const result = {
    dinheiro: 0,
    debit: 0,
    credit: 0,
    pix: 0,
    pixDirect: 0,
    crediario: 0,
    outros: 0,
    qtdVendas: 0,
    belinhaSalesCount: 0,
    crediarioItems: []
  };

  if (!db) return result;

  try {
    const startDate = businessDayInfo.businessDateYmd;
    const endDate = businessDayInfo.nextDayYmd;
    const cutoffTime = '03:00:00';

    const salesRows = db.prepare(`
      SELECT
        s.id,
        s.total_value,
        COALESCE(s.returned_value, 0) AS returned_value,
        s.customer_id,
        s.customer_name,
        s.digifarma_venda_id,
        s.digifarma_sync_status
      FROM sales s
      WHERE (s.sale_date > ? OR (s.sale_date = ? AND s.sale_time >= ?))
        AND (s.sale_date < ? OR (s.sale_date = ? AND s.sale_time < ?))
        AND s.status = 'CONCLUIDA'
        AND (
          ? = 1
          OR s.digifarma_venda_id IS NULL
          OR s.digifarma_sync_status IS NULL
          OR s.digifarma_sync_status <> 'SINCRONIZADO'
        )
    `).all(
      startDate,
      startDate,
      cutoffTime,
      endDate,
      endDate,
      cutoffTime,
      excludeDigifarmaIds ? 1 : 0
    );

    const getPaymentsStmt = db.prepare(`
      SELECT id, payment_method, amount, COALESCE(change_amount, 0) AS change_amount, card_brand
      FROM sale_payments
      WHERE sale_id = ?
      ORDER BY rowid ASC
    `);

    for (const sale of salesRows) {
      if (excludeDigifarmaIds && sale.digifarma_venda_id) {
        const dfId = Number(sale.digifarma_venda_id);
        if (dfId > 0 && excludeDigifarmaIds.has(dfId)) {
          continue;
        }
      }
      // Quando não há excludeDigifarmaIds (modo online), a query já filtra apenas não sincronizadas.
      // Em modo offline (excludeDigifarmaIds !== null), se a venda foi sincronizada no Digifarma e o Digifarma não está no cache, incluímos apenas se não estiver em excludeDigifarmaIds.

      const spRows = getPaymentsStmt.all(sale.id);
      if (!spRows || spRows.length === 0) continue;

      const saleTotal = round2(parseFloat(sale.total_value || 0) || 0);
      const returnedVal = round2(parseFloat(sale.returned_value || 0) || 0);
      const sumAmounts = round2(spRows.reduce((acc, p) => acc + (parseFloat(p.amount) || 0), 0));
      const hasChange = spRows.some((p) => (parseFloat(p.change_amount) || 0) > 0);
      const subtractChange = sumAmounts > saleTotal + 0.05 && hasChange;

      const netPayments = spRows.map((p) => {
        const amt = round2(parseFloat(p.amount) || 0);
        const chg = round2(parseFloat(p.change_amount) || 0);
        const method = String(p.payment_method || '').toUpperCase();
        const netAmt = subtractChange && method === 'DINHEIRO' && chg > 0
          ? Math.max(0, round2(amt - chg))
          : amt;
        return {
          method,
          cardBrand: String(p.card_brand || '').toUpperCase(),
          amt: netAmt
        };
      });

      let netSum = round2(netPayments.reduce((acc, p) => acc + p.amt, 0));
      if (returnedVal > 0 && netSum > saleTotal + 0.009) {
        let excess = round2(netSum - saleTotal);
        for (const p of netPayments) {
          if (excess <= 0) break;
          if (p.amt <= 0) continue;
          const abater = Math.min(p.amt, excess);
          p.amt = round2(p.amt - abater);
          excess = round2(excess - abater);
        }
      }

      let hasPositivePayment = false;
      for (const p of netPayments) {
        if (p.amt <= 0) continue;
        hasPositivePayment = true;
        const m = p.method;
        if (m === 'DINHEIRO') {
          result.dinheiro = round2(result.dinheiro + p.amt);
        } else if (m === 'CARTAO_DEBITO' || m.includes('DEBITO') || m.includes('DÉBITO')) {
          result.debit = round2(result.debit + p.amt);
        } else if (m === 'CARTAO_CREDITO' || m.includes('CREDITO') || m.includes('CRÉDITO') || m.includes('CARTAO') || m.includes('CARTÃO')) {
          result.credit = round2(result.credit + p.amt);
        } else if (m === 'PIX_DIRETO' || m.includes('DIRETO')) {
          result.pixDirect = round2(result.pixDirect + p.amt);
        } else if (m.includes('PIX')) {
          result.pix = round2(result.pix + p.amt);
        } else if (m.includes('CREDIARIO') || m.includes('CONVENIO') || m.includes('CONVÊNIO')) {
          result.crediario = round2(result.crediario + p.amt);
          result.crediarioItems.push({
            id: `BELINHA-${sale.id}`,
            client: sale.customer_name || 'Cliente Crediário',
            val: p.amt,
            customerId: sale.customer_id || undefined
          });
        } else {
          result.outros = round2(result.outros + p.amt);
        }
      }

      if (hasPositivePayment) {
        result.qtdVendas += 1;
        result.belinhaSalesCount += 1;
      }
    }
  } catch (err) {
    console.warn('[CashClosingLive] Erro ao ler vendas locais do Belinha PDV:', err.message);
  }

  return result;
}

/**
 * Coleta recebimentos de crediário do dia (SQLite card_payments + Firebird CONTAS_RECEBIDAS sem duplicação).
 */
async function collectCrediarioReceipts({ db, queryDigifarmaFn, businessDayInfo, digifarmaOnline }) {
  const receipts = {
    cash: 0,
    debit: 0,
    credit: 0,
    pix: 0,
    pixDirect: 0,
    outros: 0,
    total: 0,
    items: []
  };

  const linkedContrecIds = new Set();

  // 1. SQLite card_payments do dia comercial
  if (db) {
    try {
      const cpRows = db.prepare(`
        SELECT
          cp.id,
          cp.card_id,
          cp.amount,
          cp.payment_method,
          cp.paid_at,
          cp.notes,
          cp.digifarma_contrec_id,
          bc.customer_name
        FROM card_payments cp
        JOIN belafarma_cards bc ON bc.id = cp.card_id
        WHERE datetime(cp.paid_at) >= datetime(?) AND datetime(cp.paid_at) < datetime(?)
        ORDER BY cp.paid_at ASC, cp.id ASC
      `).all(businessDayInfo.businessDayStart, businessDayInfo.businessDayEnd);

      for (const cp of cpRows) {
        const contrecId = Number(cp.digifarma_contrec_id);
        if (contrecId > 0) {
          linkedContrecIds.add(contrecId);
        }
        const amt = round2(parseFloat(cp.amount || 0) || 0);
        if (amt <= 0) continue;

        const bucket = classifyCrediarioReceiptMethod(cp.payment_method);
        receipts[bucket] = round2(receipts[bucket] + amt);
        receipts.items.push({
          id: `CARDPAY-${cp.id}`,
          date: String(cp.paid_at || businessDayInfo.businessDateYmd).slice(0, 10),
          customer: cp.customer_name || 'Cliente Crediário',
          val: amt,
          paymentMethod: bucket,
          rawMethod: cp.payment_method || 'DINHEIRO',
          description: cp.notes || 'Recebimento Crediário (Belinha)',
          source: 'BELINHA'
        });
      }
    } catch (cpErr) {
      console.warn('[CashClosingLive] Erro ao consultar card_payments:', cpErr.message);
    }
  }

  // 2. Digifarma CONTAS_RECEBIDAS do dia (excluindo os já vinculados via linkedContrecIds)
  if (digifarmaOnline && typeof queryDigifarmaFn === 'function') {
    try {
      const sqlContas = `
        SELECT
          cr.CONTREC_ID,
          cr.CLIENTE_ID,
          c.CLIENTE AS NOME_CLIENTE,
          cr.CONTREC_DATAPAG,
          cr.CONTREC_VALORPAG,
          cr.DINHEIRO,
          cr.CARTAO,
          cr.OUTROS,
          crf.TIPO_PAGAMENTO_ID,
          crf.BANDEIRA,
          crf.VALOR AS FPAGTO_VALOR
        FROM CONTAS_RECEBIDAS cr
        LEFT JOIN CONTAS_RECEBIDAS_FPAGTOS crf ON crf.CONTREC_ID = cr.CONTREC_ID
        LEFT JOIN CLIENTES c ON c.CLIENTE_ID = cr.CLIENTE_ID
        WHERE cr.CONTREC_DATAPAG >= ? AND cr.CONTREC_DATAPAG < ?
        ORDER BY cr.CONTREC_DATAPAG ASC, cr.CONTREC_ID ASC
      `;
      const crRows = await queryDigifarmaFn(
        sqlContas,
        [businessDayInfo.businessDayStart, businessDayInfo.businessDayEnd],
        10000
      );

      if (Array.isArray(crRows) && crRows.length > 0) {
        const byContrec = new Map();
        for (const r of crRows) {
          const cid = Number(r.CONTREC_ID);
          if (!cid || linkedContrecIds.has(cid)) continue;
          if (!byContrec.has(cid)) byContrec.set(cid, []);
          byContrec.get(cid).push(r);
        }

        const dfBucketToReceiptBucket = (dfBucket) => {
          if (dfBucket === 'dinheiro') return 'cash';
          if (dfBucket === 'debit') return 'debit';
          if (dfBucket === 'credit') return 'credit';
          if (dfBucket === 'pixDirect') return 'pixDirect';
          if (dfBucket === 'pix') return 'pix';
          return 'outros';
        };

        for (const [contrecId, rows] of byContrec.entries()) {
          const header = rows[0];
          const customerName = String(header.NOME_CLIENTE || '').trim() || 'Cliente Digifarma';
          const paidDate = businessDayInfo.businessDateYmd;

          const crfRows = rows.filter(
            (r) => r.TIPO_PAGAMENTO_ID !== null && r.TIPO_PAGAMENTO_ID !== undefined && (parseFloat(r.FPAGTO_VALOR) || 0) > 0
          );

          if (crfRows.length > 0) {
            crfRows.forEach((crf, idx) => {
              const amt = round2(parseFloat(crf.FPAGTO_VALOR) || 0);
              if (amt <= 0) return;
              const dfBucket = classifyDigifarmaPaymentType(crf.TIPO_PAGAMENTO_ID, crf.BANDEIRA);
              const bucket = dfBucketToReceiptBucket(dfBucket);
              receipts[bucket] = round2(receipts[bucket] + amt);
              receipts.items.push({
                id: `CONTREC-${contrecId}-${idx + 1}`,
                date: paidDate,
                customer: customerName,
                val: amt,
                paymentMethod: bucket,
                rawMethod: crf.BANDEIRA || String(crf.TIPO_PAGAMENTO_ID),
                description: `Recebimento Crediário Digifarma #${contrecId}`,
                source: 'DIGIFARMA'
              });
            });
          } else {
            // Fallback pelas colunas de cabeçalho cr.DINHEIRO / cr.CARTAO / cr.OUTROS (apenas 1x por CONTREC_ID)
            const din = round2(parseFloat(header.DINHEIRO || 0) || 0);
            const cart = round2(parseFloat(header.CARTAO || 0) || 0);
            const out = round2(parseFloat(header.OUTROS || 0) || 0);

            if (din > 0) {
              receipts.cash = round2(receipts.cash + din);
              receipts.items.push({
                id: `CONTREC-${contrecId}-CASH`,
                date: paidDate,
                customer: customerName,
                val: din,
                paymentMethod: 'cash',
                rawMethod: 'DINHEIRO',
                description: `Recebimento Crediário Digifarma #${contrecId}`,
                source: 'DIGIFARMA'
              });
            }
            if (cart > 0) {
              receipts.credit = round2(receipts.credit + cart);
              receipts.items.push({
                id: `CONTREC-${contrecId}-CARD`,
                date: paidDate,
                customer: customerName,
                val: cart,
                paymentMethod: 'credit',
                rawMethod: 'CARTAO',
                description: `Recebimento Crediário Digifarma #${contrecId}`,
                source: 'DIGIFARMA'
              });
            }
            if (out > 0) {
              receipts.outros = round2(receipts.outros + out);
              receipts.items.push({
                id: `CONTREC-${contrecId}-OTHERS`,
                date: paidDate,
                customer: customerName,
                val: out,
                paymentMethod: 'outros',
                rawMethod: 'OUTROS',
                description: `Recebimento Crediário Digifarma #${contrecId}`,
                source: 'DIGIFARMA'
              });
            }
          }
        }
      }
    } catch (crErr) {
      console.warn('[CashClosingLive] Erro ao consultar CONTAS_RECEBIDAS no Digifarma:', crErr.message);
    }
  }

  receipts.total = round2(
    receipts.cash + receipts.debit + receipts.credit + receipts.pix + receipts.pixDirect + receipts.outros
  );

  return receipts;
}

/**
 * Busca os dados ao vivo consolidados para o Fechamento de Caixa.
 * @param {Object} deps
 * @param {Object} [deps.db] Instância SQLite (better-sqlite3)
 * @param {Function} [deps.queryDigifarmaFn] Função async(sql, params, timeout)
 * @param {Date|string|number} [deps.now] Data/hora de referência
 * @param {Function} [deps.listarCrediarioDoDiaFn] Opcional para testes
 * @param {Function} [deps.mapDigifarmaPaymentFn] Opcional para testes
 */
async function getLiveClosingData({
  db,
  queryDigifarmaFn,
  now = new Date(),
  listarCrediarioDoDiaFn,
  mapDigifarmaPaymentFn
} = {}) {
  const localDb = db || require('../database');
  const queryFn = queryDigifarmaFn || require('./digifarma.service').queryDigifarma;
  const businessDayInfo = getBusinessDayInfo(now);
  const { businessDateYmd, businessDayStart, businessDayEnd, nextDayYmd } = businessDayInfo;

  let digiVendas = 0;
  let digiFundoCaixa = 0;
  let digiDinheiro = 0;
  let digiCredit = 0;
  let digiDebit = 0;
  let digiPix = 0;
  let digiPixDirect = 0;
  let digiCrediario = 0;
  let digiOutros = 0;
  let digiCrediarioList = [];
  let digiOffline = false;

  const sqlPagamentos = `
    SELECT
      fp.VENDA_NOTA_ID,
      fp.TIPO_PAGAMENTO_ID,
      fp.BANDEIRA,
      COALESCE(fp.VALOR, 0) AS VALOR,
      COALESCE(fp.VALOR_CANCELADO, 0) AS VALOR_CANCELADO,
      COALESCE(v.VALOR_DEVOLUCAO, 0) AS VALOR_DEVOLUCAO
    FROM CAB_VENDAS_FPAGTOS fp
    JOIN CAB_VENDAS v ON fp.VENDA_NOTA_ID = v.VENDA_NOTA_ID
    WHERE v.CAIXA_ID > 0
      AND v.VENDA_DATA_HORA >= ? AND v.VENDA_DATA_HORA < ?
      AND (v.CANCELADO IS NULL OR v.CANCELADO <> 'S')
    ORDER BY fp.ORDEM_ID ASC, fp.CAB_VENDAS_FPAGTO_ID ASC
  `;

  // Fundo de caixa: o último CAIXA aberto até o fim do dia comercial vigente.
  // Sem o filtro, um CAIXA aberto depois (ex.: na madrugada seguinte, antes
  // do fechamento) seria usado como fundo do dia anterior.
  const sqlFundoCaixa = `
    SELECT FIRST 1 VALOR_ABERTURA
    FROM CAIXA
    WHERE ABERTURA <= ?
    ORDER BY ABERTURA DESC
  `;

  try {
    const pagResult = await queryFn(sqlPagamentos, [businessDayStart, businessDayEnd], 10000);
    const fundoCaixaResult = await queryFn(sqlFundoCaixa, [businessDayEnd], 5000);

    if (fundoCaixaResult && fundoCaixaResult.length > 0) {
      digiFundoCaixa = round2(parseFloat(fundoCaixaResult[0].VALOR_ABERTURA || 0) || 0);
    }

    const agg = aggregateDigifarmaPayments(pagResult || []);
    digiDinheiro = agg.dinheiro;
    digiPix = agg.pix;
    digiPixDirect = agg.pixDirect || 0;
    digiDebit = agg.debit;
    digiCredit = agg.credit;
    digiCrediario = agg.crediario;
    digiOutros = agg.outros;
    digiVendas = agg.qtdVendas;

    // Buscar lista descritiva de crediários do dia diretamente no FICHARIO do Digifarma (evita bug UTC de listarCrediarioDoDia)
    try {
      if (typeof listarCrediarioDoDiaFn === 'function') {
        digiCrediarioList = await listarCrediarioDoDiaFn(businessDayStart);
      } else {
        const fichRows = await queryFn(
          `
            SELECT
              c.FICHARIO_ID AS ID,
              cli.CLIENTE AS CLIENTNAME,
              c.FICHARIO_VALOR AS AMOUNT,
              c.FICHARIO_DATACOMPRA AS PURCHASEDATE
            FROM FICHARIO c
            LEFT JOIN CLIENTES cli ON c.CLIENTE_ID = cli.CLIENTE_ID
            LEFT JOIN CAB_VENDAS v ON c.VENDA_NOTA_ID = v.VENDA_NOTA_ID
            WHERE (
              (v.VENDA_DATA_HORA IS NOT NULL
                AND v.VENDA_DATA_HORA >= ? AND v.VENDA_DATA_HORA < ?
                AND (v.CANCELADO IS NULL OR v.CANCELADO <> 'S'))
              OR
              (v.VENDA_DATA_HORA IS NULL
                AND CAST(c.FICHARIO_DATACOMPRA AS DATE) >= ? AND CAST(c.FICHARIO_DATACOMPRA AS DATE) < ?)
            )
            ORDER BY c.FICHARIO_DATACOMPRA DESC
          `,
          // A janela do dia comercial (03:00-03:00) é aplicada sobre
          // CAB_VENDAS.VENDA_DATA_HORA, não sobre FICHARIO_DATACOMPRA:
          // no Digifarma real FICHARIO_DATACOMPRA é gravado sempre às
          // 00:00:00 (sem hora), então filtrar por ele com 03:00-03:00
          // retornaria 0 registros e sumiria com o crediário do dia.
          // O fallback por data (CAST AS DATE) vale só para lançamento
          // avulso no FICHARIO sem venda vinculada. Vendas canceladas
          // ficam fora da lista, igual ao bucket de crediário.
          [businessDayStart, businessDayEnd, businessDateYmd, nextDayYmd],
          5000
        );
        digiCrediarioList = (fichRows || []).map((r) => ({
          id: String(r.ID ?? r.id ?? Date.now()),
          client: String(r.CLIENTNAME || r.clientName || r.CLIENTE || 'Cliente Digifarma').trim(),
          val: round2(Number(r.AMOUNT ?? r.amount ?? 0) || 0),
          purchaseDate: r.PURCHASEDATE ?? r.purchaseDate
        }));
      }
    } catch (cErr) {
      console.warn('[CashClosingLive] Erro ao buscar crediários do dia no Digifarma:', cErr.message);
    }

    if (digiCrediario === 0 && Array.isArray(digiCrediarioList) && digiCrediarioList.length > 0) {
      digiCrediario = round2(digiCrediarioList.reduce((acc, item) => acc + (Number(item.val) || 0), 0));
    }
  } catch (fbErr) {
    console.warn('[CashClosingLive] Digifarma offline ou inacessível no live-closing:', fbErr.message);
    digiOffline = true;
  }

  let dinheiro = 0;
  let credit = 0;
  let debit = 0;
  let pix = 0;
  let pixDirect = 0;
  let crediario = 0;
  let outros = 0;
  let qtdVendas = 0;
  let crediarioList = [];
  let belinhaSalesCount = 0;

  const mergeCrediarioItems = (baseList, extraItems) => {
    const out = [];
    const seenIds = new Set();
    for (const item of [...(baseList || []), ...(extraItems || [])]) {
      if (!item) continue;
      const id = String(item.id || '');
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      out.push(item);
    }
    return out;
  };

  if (!digiOffline) {
    // Digifarma online + vendas locais Belinha PDV ainda NÃO sincronizadas (híbrido sem duplicação)
    dinheiro = digiDinheiro;
    credit = digiCredit;
    debit = digiDebit;
    pix = digiPix;
    pixDirect = digiPixDirect;
    crediario = digiCrediario;
    outros = digiOutros;
    qtdVendas = digiVendas;
    crediarioList = mergeCrediarioItems(digiCrediarioList, []);

    const belinhaPending = collectUnsyncedBelinhaSales(localDb, businessDayInfo, null);
    dinheiro = round2(dinheiro + belinhaPending.dinheiro);
    credit = round2(credit + belinhaPending.credit);
    debit = round2(debit + belinhaPending.debit);
    pix = round2(pix + belinhaPending.pix);
    pixDirect = round2(pixDirect + (belinhaPending.pixDirect || 0));
    crediario = round2(crediario + belinhaPending.crediario);
    outros = round2(outros + belinhaPending.outros);
    qtdVendas += belinhaPending.qtdVendas;
    belinhaSalesCount = belinhaPending.belinhaSalesCount;
    crediarioList = mergeCrediarioItems(crediarioList, belinhaPending.crediarioItems);
  } else {
    // Fallback offline: limpa cache antigo, parseia formas_pagamento do cache de hoje e soma vendas locais não presentes no cache
    const mapPayFn = resolveMapDigifarmaPaymentFn(mapDigifarmaPaymentFn, localDb);
    const cachedVendaNotaIds = new Set();

    if (localDb) {
      try {
        localDb.prepare(`
          DELETE FROM digifarma_vendas_hoje_cache
          WHERE date(atualizado_em) < ?
        `).run(businessDateYmd);

        const cacheRows = localDb.prepare(`
          SELECT venda_nota_id, data_hora, valor_total, cancelado, formas_pagamento
          FROM digifarma_vendas_hoje_cache
          WHERE (cancelado IS NULL OR cancelado <> 'S')
            AND date(atualizado_em) >= ?
        `).all(businessDateYmd);

        for (const r of cacheRows) {
          const notaId = Number(r.venda_nota_id);
          if (notaId > 0) cachedVendaNotaIds.add(notaId);

          let rawPayments = [];
          try {
            rawPayments = JSON.parse(r.formas_pagamento || '[]');
          } catch (_) {
            rawPayments = [];
          }

          if (Array.isArray(rawPayments) && rawPayments.length > 0) {
            let rowHasValue = false;
            for (const fp of rawPayments) {
              const mapped = mapPayFn(fp);
              const amt = round2(parseFloat(mapped?.amount || 0) || 0);
              if (amt <= 0) continue;
              rowHasValue = true;
              const m = String(mapped?.method || 'OUTROS').toUpperCase();
              if (m === 'DINHEIRO') dinheiro = round2(dinheiro + amt);
              else if (m === 'CARTAO_DEBITO') debit = round2(debit + amt);
              else if (m === 'CARTAO_CREDITO') credit = round2(credit + amt);
              else if (m === 'PIX_DIRETO') pixDirect = round2(pixDirect + amt);
              else if (m === 'PIX') pix = round2(pix + amt);
              else if (m === 'CREDIARIO') crediario = round2(crediario + amt);
              else outros = round2(outros + amt);
            }
            if (rowHasValue) qtdVendas += 1;
          } else {
            const valTot = round2(parseFloat(r.valor_total || 0) || 0);
            if (valTot > 0) {
              outros = round2(outros + valTot);
              qtdVendas += 1;
            }
          }
        }
      } catch (cErr) {
        console.warn('[CashClosingLive] Erro ao ler cache de vendas do Digifarma:', cErr.message);
      }
    }

    const belinhaLocal = collectUnsyncedBelinhaSales(localDb, businessDayInfo, cachedVendaNotaIds);
    dinheiro = round2(dinheiro + belinhaLocal.dinheiro);
    credit = round2(credit + belinhaLocal.credit);
    debit = round2(debit + belinhaLocal.debit);
    pix = round2(pix + belinhaLocal.pix);
    pixDirect = round2(pixDirect + (belinhaLocal.pixDirect || 0));
    crediario = round2(crediario + belinhaLocal.crediario);
    outros = round2(outros + belinhaLocal.outros);
    qtdVendas += belinhaLocal.qtdVendas;
    belinhaSalesCount = belinhaLocal.belinhaSalesCount;
    crediarioList = mergeCrediarioItems(crediarioList, belinhaLocal.crediarioItems);
  }

  const totalSales = round2(dinheiro + credit + debit + pix + pixDirect + crediario + outros);

  const crediarioReceipts = await collectCrediarioReceipts({
    db: localDb,
    queryDigifarmaFn: queryFn,
    businessDayInfo,
    digifarmaOnline: !digiOffline
  });

  return {
    totalSales,
    dinheiro,
    credit,
    debit,
    pix,
    pixDirect,
    crediario,
    crediarioList,
    crediarioReceipts,
    outros,
    qtdVendas,
    fundoCaixa: digiFundoCaixa,
    digifarmaOffline: digiOffline,
    isOffline: digiOffline,
    belinhaSalesCount,
    businessDateYmd,
    businessDayStart
  };
}

module.exports = {
  getBusinessDayInfo,
  classifyDigifarmaPaymentType,
  classifyCrediarioReceiptMethod,
  aggregateDigifarmaPayments,
  collectUnsyncedBelinhaSales,
  collectCrediarioReceipts,
  getLiveClosingData
};
