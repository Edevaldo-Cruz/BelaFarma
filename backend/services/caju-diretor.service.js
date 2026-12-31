/**
 * backend/services/caju-diretor.service.js
 *
 * Consultas estritamente SOMENTE LEITURA para o app do Diretor (/api/caju/*):
 * - Fechamento de caixa (dia específico e histórico)
 * - Resumo de vendas por período (faturamento, margem, canais, formas, grupos, top produtos, por hora)
 * - Resumo agregado do crediário (zero dados pessoais)
 * - Resumo agregado do estoque (custo, venda, negativos, parados 60/90/180d, vencimento)
 *
 * Regras invioláveis:
 * - Zero escrita em SQLite ou Firebird
 * - Zero nome/CPF/telefone de cliente e zero credenciais
 * - Timezone America/Sao_Paulo
 * - Valores monetários com 2 casas decimais; null quando o dado não existe (nunca 0 disfarçado)
 */

const crypto = require('crypto');
const { queryDigifarma: defaultQueryDigifarma } = require('./digifarma.service');
const {
  getLiveClosingData: defaultGetLiveClosingData,
  aggregateDigifarmaPayments,
  collectUnsyncedBelinhaSales
} = require('./cash-closing-live.service');
const {
  DEFAULT_CONFIG: CREDIARIO_DEFAULT_CONFIG,
  CONFIG_KEY: CREDIARIO_CONFIG_KEY,
  calculateAccountFinancials,
  parseSafeDigifarmaId,
  toLocalDateYMD
} = require('./crediario-unified.service');

const TZ_BRT = 'America/Sao_Paulo';

function round2(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function round2OrNull(n) {
  if (n === null || n === undefined || n === '') return null;
  const num = Number(n);
  if (!Number.isFinite(num)) return null;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function getBrtParts(nowInput = new Date()) {
  const d = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ_BRT,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(d);

  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
    ymd: `${map.year}-${map.month}-${map.day}`
  };
}

function hojeBrtYmd(nowInput = new Date()) {
  return getBrtParts(nowInput).ymd;
}

function getDiaComercialBrtYmd(nowInput = new Date()) {
  const p = getBrtParts(nowInput);
  if (p.hour < 3) {
    return addDiasYmd(p.ymd, -1);
  }
  return p.ymd;
}

function addDiasYmd(ymd, deltaDias) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Number(deltaDias || 0)));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function validarDataYmd(str) {
  const s = String(str || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && (dt.getUTCMonth() + 1) === mo && dt.getUTCDate() === d;
}

function diffDiasYmd(ymdFim, ymdInicio) {
  const [y1, m1, d1] = ymdFim.split('-').map(Number);
  const [y2, m2, d2] = ymdInicio.split('-').map(Number);
  return Math.floor((Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / 86400000);
}

function hashOperadorId(userName) {
  const raw = String(userName || '').trim().toLowerCase();
  if (!raw) return null;
  return `op_${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 10)}`;
}

function normTexto(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Classificação de grupo farmacêutico para vendas-resumo:
 * referencia | genericoSimilar | mip | perfumariaHpc | outros
 */
function classificarGrupoVenda(nome, categoriaDb = '', tipoDb = '') {
  const txt = normTexto(`${nome} ${categoriaDb} ${tipoDb}`);
  if (!txt) return 'outros';

  if (/\b(GENERICO|GEN |SIMILAR|SIM |MEDLEY|EMS|NEO QUIMICA|GERMED|EUROFARMA|CIMED|PRATI|TEUTO|GEOLAB|SANDOZ|BIOSINTETICA|ACHE|NOVA QUIMICA|RANBAXY|LEGRAND|BRAINFARMA)/.test(txt)) {
    return 'genericoSimilar';
  }
  if (/\b(PERF|PERFUMARIA|HPC|HIGIENE|COSMET|SHAMP|CONDIC|CREME|DESOD|SABON|FRALDA|ABSORV|LENC|TOALHA|ESCOVA|FIO DENTAL|ENXAG|PROTETOR SOLAR|HIDRAT|ESMAL|TINT|COLORAC|TALCO|COLONIA|MAQUIAGEM|BATOM|BASE |PAMPERS|HUGGIES|ALWAYS|INTIMUS|MILI|TENA|BIGFRAL|POM POM)/.test(txt)) {
    return 'perfumariaHpc';
  }
  if (/\b(MIP|OTC|ISENTO|DORFLEX|NEOSALDINA|DIPIRONA|PARACETAMOL|IBUPROFENO|TYLENOL|ADVIL|BUSCOPAN|ENO |EPOCLER|ESTOMAZIL|ENGOV|BENEG|CIMEGRIPE|RESFENOL|MULTIGRIP|VICK|SORINE|NEOSORO|RINO|VITAMIN|POLIVIT|SUPLEMENT|REDOXON|CENTRUM|LAVITAN|SAL DE FRUTAS|PASTILHA|XAROPE)/.test(txt)) {
    return 'mip';
  }
  if (/\b(REFERENCIA|ETICO|MARCA|MEDICAMENTO|CONTROLADO|ANTIBIOT|RECEITA|COMP|CAPS|DRAG|MG |MCG|ML |SOL INJ|GOTAS|POMADA|GEL |SPRAY NASAL|COLIRIO)/.test(txt)) {
    return 'referencia';
  }
  return 'outros';
}

function criarErroValidacao(mensagem) {
  const err = new Error(mensagem);
  err.statusCode = 400;
  return err;
}

function somarRecebidoPorForma(rec) {
  let soma = 0;
  for (const val of Object.values(rec || {})) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      soma = round2(soma + val);
    }
  }
  return soma;
}

function createCajuDiretorService(db, deps = {}) {
  const queryDigifarma = deps.queryDigifarma || defaultQueryDigifarma;
  const getLiveClosingData = deps.getLiveClosingData || defaultGetLiveClosingData;
  const nowFn = deps.now || (() => new Date());

  /**
   * Consulta métricas complementares de vendas de um dia comercial (03:00 -> 03:00 do dia seguinte)
   * para enriquecer o fechamento (descontos, cancelamentos, devoluções, qtdAtendimentos, qtdItens).
   * Retorna null em qualquer campo indisponível (nunca inventa 0).
   */
  async function consultarMetricasVendasDia(dataYmd) {
    const proximoDia = addDiasYmd(dataYmd, 1);
    const inicioTs = `${dataYmd} 03:00:00`;
    const fimTs = `${proximoDia} 03:00:00`;

    let digiOk = false;
    let descontos = 0;
    let cancelamentos = 0;
    let devolucoes = 0;
    let qtdAtendimentos = 0;
    let qtdItens = 0;
    let digiVendaIds = new Set();

    // 1. Digifarma (sequencial)
    try {
      const cabRows = await queryDigifarma(`
        SELECT
          v.VENDA_NOTA_ID,
          COALESCE(v.VENDA_TOTAL, 0) AS VENDA_TOTAL,
          COALESCE(v.DESCONTO_SUBTOTAL, 0) AS DESCONTO_SUBTOTAL,
          COALESCE(v.VALOR_DEVOLUCAO, 0) AS VALOR_DEVOLUCAO,
          v.CANCELADO
        FROM CAB_VENDAS v
        WHERE v.CAIXA_ID > 0
          AND v.VENDA_DATA_HORA >= CAST(? AS TIMESTAMP)
          AND v.VENDA_DATA_HORA < CAST(? AS TIMESTAMP)
      `, [inicioTs, fimTs], 30000);

      const itemRows = await queryDigifarma(`
        SELECT COALESCE(SUM(iv.ITEMVEND_QUANT), 0) AS QTD_ITENS
        FROM ITEM_VENDAS iv
        JOIN CAB_VENDAS v ON v.VENDA_NOTA_ID = iv.VENDA_NOTA_ID
        WHERE v.CAIXA_ID > 0
          AND (v.CANCELADO IS NULL OR v.CANCELADO <> 'S')
          AND (iv.CANCELADO IS NULL OR iv.CANCELADO <> 'S')
          AND v.VENDA_DATA_HORA >= CAST(? AS TIMESTAMP)
          AND v.VENDA_DATA_HORA < CAST(? AS TIMESTAMP)
      `, [inicioTs, fimTs], 30000);

      digiOk = true;
      for (const r of cabRows || []) {
        const id = Number(r.VENDA_NOTA_ID || 0);
        if (id > 0) digiVendaIds.add(id);
        if (String(r.CANCELADO || '').toUpperCase() === 'S') {
          cancelamentos = round2(cancelamentos + Number(r.VENDA_TOTAL || 0));
        } else {
          qtdAtendimentos += 1;
          descontos = round2(descontos + Number(r.DESCONTO_SUBTOTAL || 0));
          devolucoes = round2(devolucoes + Number(r.VALOR_DEVOLUCAO || 0));
        }
      }

      if (itemRows && itemRows[0]) {
        qtdItens = round2(Number(itemRows[0].QTD_ITENS || 0));
      }
    } catch (_) {
      digiOk = false;
    }

    // 2. Belinha SQLite (vendas não sincronizadas com Digifarma, ou todas se Digifarma offline)
    let sqliteOk = false;
    if (db) {
      try {
        const localSales = db.prepare(`
          SELECT
            s.id,
            s.status,
            COALESCE(s.total_value, 0) AS total_value,
            COALESCE(s.discount_value, 0) AS discount_value,
            COALESCE(s.returned_value, 0) AS returned_value,
            s.digifarma_venda_id,
            s.digifarma_sync_status
          FROM sales s
          WHERE (s.sale_date > ? OR (s.sale_date = ? AND s.sale_time >= '03:00:00'))
            AND (s.sale_date < ? OR (s.sale_date = ? AND s.sale_time < '03:00:00'))
        `).all(dataYmd, dataYmd, proximoDia, proximoDia);

        sqliteOk = true;
        const stmtItens = db.prepare('SELECT COALESCE(SUM(quantity), 0) AS qtd FROM sale_items WHERE sale_id = ?');

        for (const s of localSales || []) {
          const dfId = Number(s.digifarma_venda_id || 0);
          const jaNoDigifarma = digiOk && (
            (dfId > 0 && digiVendaIds.has(dfId)) ||
            String(s.digifarma_sync_status || '').toUpperCase() === 'SINCRONIZADO'
          );
          if (jaNoDigifarma) continue;

          const st = String(s.status || '').toUpperCase();
          if (st === 'CANCELADA') {
            cancelamentos = round2(cancelamentos + Number(s.total_value || 0));
          } else if (st === 'CONCLUIDA' || st === 'FINALIZADA') {
            qtdAtendimentos += 1;
            descontos = round2(descontos + Number(s.discount_value || 0));
            devolucoes = round2(devolucoes + Number(s.returned_value || 0));
            const itRow = stmtItens.get(s.id);
            qtdItens = round2(qtdItens + Number(itRow?.qtd || 0));
          }
        }
      } catch (_) {}
    }

    if (!digiOk && !sqliteOk) {
      return {
        descontos: null,
        cancelamentos: null,
        devolucoes: null,
        qtdAtendimentos: null,
        qtdItens: null,
        fonteVendas: null
      };
    }

    return {
      descontos,
      cancelamentos,
      devolucoes,
      qtdAtendimentos,
      qtdItens,
      fonteVendas: digiOk ? 'digifarma+belinha_sqlite' : 'belinha_sqlite'
    };
  }

  /**
   * Formata um registro salvo da tabela cash_closings no contrato oficial da Issue #48.
   */
  function formatarFechamentoSalvo(row, metricasDia = null) {
    const dataYmd = String(row.date || '').slice(0, 10);
    const vendasBrutas = round2(row.totalSales || 0);
    const cartaoCredito = round2(Number(row.credit || 0) + Number(row.credit_installments || 0));
    const cartaoDebito = round2(row.debit || 0);
    const pix = round2(row.pix || 0);
    const pixDireto = round2(row.pixDirect || 0);
    const crediario = round2(row.totalCrediario || 0);

    // Soma digital informada nas colunas; se totalDigital tiver diferença (ex.: outros), absorve em outros
    const somaDigitalConhecida = round2(cartaoCredito + cartaoDebito + pix + pixDireto);
    const totalDigitalCol = round2(row.totalDigital || somaDigitalConhecida);
    const outrosDigital = totalDigitalCol > somaDigitalConhecida + 0.01
      ? round2(totalDigitalCol - somaDigitalConhecida)
      : 0;

    // Dinheiro líquido de vendas = totalSales - digital - crediario (fechando recebidoPorForma com totalSales)
    const dinheiroVendas = round2(Math.max(0, vendasBrutas - totalDigitalCol - crediario));

    const recebidoPorForma = {
      dinheiro: dinheiroVendas,
      pix,
      pixDireto,
      cartaoCredito,
      cartaoDebito,
      crediario,
      convenio: null,
      outros: outrosDigital
    };

    const contadoGaveta = round2OrNull(row.totalInDrawer);
    const diferenca = round2OrNull(row.difference);
    const esperadoGaveta = (contadoGaveta !== null && diferenca !== null)
      ? round2(contadoGaveta - diferenca)
      : null;

    const qtdAtendimentos = metricasDia && metricasDia.qtdAtendimentos !== null
      ? metricasDia.qtdAtendimentos
      : null;
    const qtdItens = metricasDia && metricasDia.qtdItens !== null
      ? metricasDia.qtdItens
      : null;

    const ticketMedio = (qtdAtendimentos && qtdAtendimentos > 0)
      ? round2(vendasBrutas / qtdAtendimentos)
      : null;
    const pa = (qtdAtendimentos && qtdAtendimentos > 0 && qtdItens !== null)
      ? round2(qtdItens / qtdAtendimentos)
      : null;

    return {
      data: dataYmd,
      operadorId: hashOperadorId(row.userName),
      status: 'fechado',
      abertura: round2OrNull(row.initialCash),
      vendasBrutas,
      descontos: metricasDia ? metricasDia.descontos : null,
      cancelamentos: metricasDia ? metricasDia.cancelamentos : null,
      devolucoes: metricasDia ? metricasDia.devolucoes : null,
      recebidoPorForma,
      totalRecebido: somarRecebidoPorForma(recebidoPorForma),
      sangrias: round2OrNull(row.safeDeposit),
      despesasCaixa: round2OrNull(row.expenses),
      suprimentos: round2OrNull(row.receivedExtra),
      esperadoGaveta,
      contadoGaveta,
      diferenca,
      qtdAtendimentos,
      qtdItens,
      ticketMedio,
      pa,
      fechadoEm: row.date || null
    };
  }

  /**
   * 1A) GET /api/caju/fechamento?data=YYYY-MM-DD (padrão: ontem em BRT)
   */
  async function obterFechamento({ data } = {}) {
    const now = nowFn();
    const diaComercialHoje = getDiaComercialBrtYmd(now);
    const dataAlvo = data ? String(data).trim() : addDiasYmd(hojeBrtYmd(now), -1);

    if (!validarDataYmd(dataAlvo)) {
      throw criarErroValidacao('Parâmetro "data" inválido. Use o formato YYYY-MM-DD.');
    }

    const geradoEm = now.toISOString();

    // 1. Verificar se existe fechamento salvo em cash_closings
    if (db) {
      const saved = db.prepare(`
        SELECT *
        FROM cash_closings
        WHERE substr(date, 1, 10) = ?
        ORDER BY date DESC
        LIMIT 1
      `).get(dataAlvo);

      if (saved) {
        const metricas = await consultarMetricasVendasDia(dataAlvo);
        const fechamento = formatarFechamentoSalvo(saved, metricas);
        return {
          geradoEm,
          fonte: metricas.fonteVendas ? `cash_closings+${metricas.fonteVendas}` : 'cash_closings',
          fechamento
        };
      }
    }

    // 2. Se for o dia comercial atual, usar o Fechamento ao Vivo (status: 'aberto')
    if (dataAlvo === diaComercialHoje) {
      const live = await getLiveClosingData({
        db,
        queryDigifarmaFn: queryDigifarma,
        now
      });
      const metricas = await consultarMetricasVendasDia(dataAlvo);

      const recebidoPorForma = {
        dinheiro: round2(live.dinheiro || 0),
        pix: round2(live.pix || 0),
        pixDireto: round2(live.pixDirect || 0),
        cartaoCredito: round2(live.credit || 0),
        cartaoDebito: round2(live.debit || 0),
        crediario: round2(live.crediario || 0),
        convenio: null,
        outros: round2(live.outros || 0)
      };

      const vendasBrutas = round2(live.totalSales || 0);
      const qtdAtendimentos = Number.isFinite(Number(live.qtdVendas))
        ? Number(live.qtdVendas)
        : (metricas.qtdAtendimentos ?? null);
      const qtdItens = metricas.qtdItens;
      const abertura = (live.fundoCaixa && Number(live.fundoCaixa) > 0) ? round2(live.fundoCaixa) : null;
      const esperadoGaveta = abertura !== null
        ? round2(abertura + recebidoPorForma.dinheiro + round2(live.crediarioReceipts?.cash || 0))
        : null;

      return {
        geradoEm,
        fonte: live.digifarmaOffline ? 'cash_closing_live_offline' : 'cash_closing_live_digifarma+belinha',
        fechamento: {
          data: dataAlvo,
          operadorId: null,
          status: 'aberto',
          abertura,
          vendasBrutas,
          descontos: metricas.descontos,
          cancelamentos: metricas.cancelamentos,
          devolucoes: metricas.devolucoes,
          recebidoPorForma,
          totalRecebido: somarRecebidoPorForma(recebidoPorForma),
          sangrias: null,
          despesasCaixa: null,
          suprimentos: null,
          esperadoGaveta,
          contadoGaveta: null,
          diferenca: null,
          qtdAtendimentos,
          qtdItens,
          ticketMedio: (qtdAtendimentos && qtdAtendimentos > 0) ? round2(vendasBrutas / qtdAtendimentos) : null,
          pa: (qtdAtendimentos && qtdAtendimentos > 0 && qtdItens !== null) ? round2(qtdItens / qtdAtendimentos) : null,
          fechadoEm: null
        }
      };
    }

    // 3. Data passada sem registro em cash_closings: tentar apurar vendas do dia (sem inventar gaveta)
    const proximoDia = addDiasYmd(dataAlvo, 1);
    const inicioTs = `${dataAlvo} 03:00:00`;
    const fimTs = `${proximoDia} 03:00:00`;
    let fpTotals = null;
    let digiOffline = false;

    try {
      const fpRows = await queryDigifarma(`
        SELECT
          v.VENDA_NOTA_ID,
          COALESCE(v.VALOR_DEVOLUCAO, 0) AS VALOR_DEVOLUCAO,
          fp.TIPO_PAGAMENTO_ID,
          fp.BANDEIRA,
          COALESCE(fp.VALOR, 0) AS VALOR,
          COALESCE(fp.VALOR_CANCELADO, 0) AS VALOR_CANCELADO
        FROM CAB_VENDAS_FPAGTOS fp
        JOIN CAB_VENDAS v ON v.VENDA_NOTA_ID = fp.VENDA_NOTA_ID
        WHERE v.CAIXA_ID > 0
          AND (v.CANCELADO IS NULL OR v.CANCELADO <> 'S')
          AND v.VENDA_DATA_HORA >= CAST(? AS TIMESTAMP)
          AND v.VENDA_DATA_HORA < CAST(? AS TIMESTAMP)
      `, [inicioTs, fimTs], 30000);
      fpTotals = aggregateDigifarmaPayments(fpRows || []);
    } catch (_) {
      digiOffline = true;
    }

    const belinhaLocal = collectUnsyncedBelinhaSales(db, {
      businessDateYmd: dataAlvo,
      nextDayYmd: proximoDia
    }, digiOffline ? new Set() : null);

    const hasAnyMovement = Boolean(
      (fpTotals && fpTotals.qtdVendas > 0) ||
      (belinhaLocal && belinhaLocal.qtdVendas > 0)
    );

    if (!hasAnyMovement) {
      return {
        geradoEm,
        fonte: digiOffline ? 'belinha_sqlite' : 'digifarma+belinha_sqlite',
        fechamento: {
          data: dataAlvo,
          operadorId: null,
          status: 'aberto',
          abertura: null,
          vendasBrutas: null,
          descontos: null,
          cancelamentos: null,
          devolucoes: null,
          recebidoPorForma: {
            dinheiro: null,
            pix: null,
            pixDireto: null,
            cartaoCredito: null,
            cartaoDebito: null,
            crediario: null,
            convenio: null,
            outros: null
          },
          totalRecebido: null,
          sangrias: null,
          despesasCaixa: null,
          suprimentos: null,
          esperadoGaveta: null,
          contadoGaveta: null,
          diferenca: null,
          qtdAtendimentos: null,
          qtdItens: null,
          ticketMedio: null,
          pa: null,
          fechadoEm: null
        }
      };
    }

    const metricas = await consultarMetricasVendasDia(dataAlvo);
    const recebidoPorForma = {
      dinheiro: round2((fpTotals?.dinheiro || 0) + belinhaLocal.dinheiro),
      pix: round2((fpTotals?.pix || 0) + belinhaLocal.pix),
      pixDireto: round2((fpTotals?.pixDirect || 0) + (belinhaLocal.pixDirect || 0)),
      cartaoCredito: round2((fpTotals?.credit || 0) + belinhaLocal.credit),
      cartaoDebito: round2((fpTotals?.debit || 0) + belinhaLocal.debit),
      crediario: round2((fpTotals?.crediario || 0) + belinhaLocal.crediario),
      convenio: null,
      outros: round2((fpTotals?.outros || 0) + belinhaLocal.outros)
    };
    const vendasBrutas = somarRecebidoPorForma(recebidoPorForma);
    const qtdAtendimentos = (fpTotals?.qtdVendas || 0) + belinhaLocal.qtdVendas;
    const qtdItens = metricas.qtdItens;

    return {
      geradoEm,
      fonte: digiOffline ? 'belinha_sqlite_sem_fechamento' : 'digifarma+belinha_sem_fechamento',
      fechamento: {
        data: dataAlvo,
        operadorId: null,
        status: 'aberto',
        abertura: null,
        vendasBrutas,
        descontos: metricas.descontos,
        cancelamentos: metricas.cancelamentos,
        devolucoes: metricas.devolucoes,
        recebidoPorForma,
        totalRecebido: vendasBrutas,
        sangrias: null,
        despesasCaixa: null,
        suprimentos: null,
        esperadoGaveta: null,
        contadoGaveta: null,
        diferenca: null,
        qtdAtendimentos,
        qtdItens,
        ticketMedio: qtdAtendimentos > 0 ? round2(vendasBrutas / qtdAtendimentos) : null,
        pa: (qtdAtendimentos > 0 && qtdItens !== null) ? round2(qtdItens / qtdAtendimentos) : null,
        fechadoEm: null
      }
    };
  }

  /**
   * 1B) GET /api/caju/fechamentos?dias=7 (mais recente primeiro)
   */
  async function listarFechamentos({ dias = 7 } = {}) {
    const rawDias = dias === undefined || dias === '' ? 7 : Number(dias);
    if (!Number.isInteger(rawDias) || rawDias < 1 || rawDias > 90) {
      throw criarErroValidacao('Parâmetro "dias" inválido. Informe um número inteiro entre 1 e 90.');
    }

    const now = nowFn();
    const geradoEm = now.toISOString();
    const diaComercialHoje = getDiaComercialBrtYmd(now);
    const dataInicio = addDiasYmd(diaComercialHoje, -(rawDias - 1));

    const fechamentos = [];
    const datasIncluidas = new Set();

    if (db) {
      const rows = db.prepare(`
        SELECT *
        FROM cash_closings
        WHERE substr(date, 1, 10) >= ?
        ORDER BY date DESC
      `).all(dataInicio);

      for (const row of rows || []) {
        const ymd = String(row.date || '').slice(0, 10);
        if (!ymd || datasIncluidas.has(ymd)) continue;
        datasIncluidas.add(ymd);
        fechamentos.push(formatarFechamentoSalvo(row, null));
      }
    }

    // Se hoje (dia comercial atual) ainda não foi fechado, inclui fechamento ao vivo no topo
    if (!datasIncluidas.has(diaComercialHoje)) {
      try {
        const hojeResp = await obterFechamento({ data: diaComercialHoje });
        if (hojeResp?.fechamento) {
          fechamentos.unshift(hojeResp.fechamento);
          datasIncluidas.add(diaComercialHoje);
        }
      } catch (_) {}
    }

    fechamentos.sort((a, b) => String(b.data || '').localeCompare(String(a.data || '')));

    return {
      geradoEm,
      fonte: 'cash_closings+cash_closing_live',
      dias: rawDias,
      total: fechamentos.length,
      fechamentos
    };
  }

  /**
   * 2) GET /api/caju/vendas-resumo?dataInicio=YYYY-MM-DD&dataFim=YYYY-MM-DD
   */
  async function obterVendasResumo({ dataInicio, dataFim } = {}) {
    const now = nowFn();
    const geradoEm = now.toISOString();
    const hoje = hojeBrtYmd(now);

    const ini = dataInicio ? String(dataInicio).trim() : hoje;
    const fim = dataFim ? String(dataFim).trim() : ini;

    if (!validarDataYmd(ini)) {
      throw criarErroValidacao('Parâmetro "dataInicio" inválido. Use o formato YYYY-MM-DD.');
    }
    if (!validarDataYmd(fim)) {
      throw criarErroValidacao('Parâmetro "dataFim" inválido. Use o formato YYYY-MM-DD.');
    }
    if (ini > fim) {
      throw criarErroValidacao('"dataInicio" não pode ser maior que "dataFim".');
    }
    if (diffDiasYmd(fim, ini) > 366) {
      throw criarErroValidacao('Período máximo permitido é de 366 dias.');
    }

    // Alinhado ao dia comercial da farmácia (03:00 -> 03:00 do dia seguinte)
    const inicioTs = `${ini} 03:00:00`;
    const fimProxDia = addDiasYmd(fim, 1);
    const fimTs = `${fimProxDia} 03:00:00`;

    let faturamento = 0;
    let qtdAtendimentos = 0;
    let qtdItens = 0;
    let descontoTotal = 0;
    let valorBrutoItens = 0;

    let receitaComCusto = 0;
    let custoTotalConfiavel = 0;
    let margemFonte = null;

    const porCanal = { balcao: 0, ifood: 0, delivery: 0, whatsapp: 0, outros: 0 };
    const porFormaPagamento = {
      dinheiro: 0,
      pix: 0,
      pixDireto: 0,
      cartaoCredito: 0,
      cartaoDebito: 0,
      crediario: 0,
      convenio: null,
      outros: 0
    };
    const porGrupo = {
      referencia: 0,
      genericoSimilar: 0,
      mip: 0,
      perfumariaHpc: 0,
      outros: 0
    };
    const produtosMap = new Map();
    const horasMap = new Map();
    for (let h = 0; h < 24; h++) {
      horasMap.set(h, { hora: h, qtdAtendimentos: 0, faturamento: 0 });
    }

    const digiVendaIds = new Set();
    let digiOk = false;

    // Mapa auxiliar de canais de entrega registrados no SQLite por digifarma_venda_id
    const canalPorDfId = new Map();
    if (db) {
      try {
        const deliveryMeta = db.prepare(`
          SELECT digifarma_venda_id, is_delivery, delivery_channel
          FROM sales
          WHERE sale_date >= ? AND sale_date <= ?
            AND digifarma_venda_id IS NOT NULL
        `).all(ini, fim);
        for (const m of deliveryMeta || []) {
          const dfId = Number(m.digifarma_venda_id || 0);
          if (dfId > 0) {
            canalPorDfId.set(dfId, {
              isDelivery: Number(m.is_delivery || 0) === 1,
              channel: String(m.delivery_channel || '').toUpperCase()
            });
          }
        }
      } catch (_) {}
    }

    function acumularCanal(valor, isDelivery, channelRaw) {
      const ch = String(channelRaw || '').toUpperCase();
      if (ch.includes('IFOOD')) {
        porCanal.ifood = round2(porCanal.ifood + valor);
      } else if (ch.includes('WHATS')) {
        porCanal.whatsapp = round2(porCanal.whatsapp + valor);
      } else if (isDelivery || ch.includes('DELIV') || ch.includes('TELEFONE')) {
        porCanal.delivery = round2(porCanal.delivery + valor);
      } else if (!ch || ch === 'BALCAO' || ch === 'LOCAL') {
        porCanal.balcao = round2(porCanal.balcao + valor);
      } else {
        porCanal.outros = round2(porCanal.outros + valor);
      }
    }

    // 1. Digifarma (consultas estritamente sequenciais — só acumula após todas as 3 terem sucesso)
    try {
      const cabRows = await queryDigifarma(`
        SELECT
          v.VENDA_NOTA_ID,
          v.VENDA_DATA_HORA,
          COALESCE(v.VENDA_TOTAL, 0) AS VENDA_TOTAL,
          COALESCE(v.DESCONTO_SUBTOTAL, 0) AS DESCONTO_SUBTOTAL,
          COALESCE(v.VALOR_DEVOLUCAO, 0) AS VALOR_DEVOLUCAO
        FROM CAB_VENDAS v
        WHERE v.CAIXA_ID > 0
          AND (v.CANCELADO IS NULL OR v.CANCELADO <> 'S')
          AND v.VENDA_DATA_HORA >= CAST(? AS TIMESTAMP)
          AND v.VENDA_DATA_HORA < CAST(? AS TIMESTAMP)
      `, [inicioTs, fimTs], 45000);

      const fpRows = await queryDigifarma(`
        SELECT
          v.VENDA_NOTA_ID,
          COALESCE(v.VALOR_DEVOLUCAO, 0) AS VALOR_DEVOLUCAO,
          fp.TIPO_PAGAMENTO_ID,
          fp.BANDEIRA,
          COALESCE(fp.VALOR, 0) AS VALOR,
          COALESCE(fp.VALOR_CANCELADO, 0) AS VALOR_CANCELADO
        FROM CAB_VENDAS_FPAGTOS fp
        JOIN CAB_VENDAS v ON v.VENDA_NOTA_ID = fp.VENDA_NOTA_ID
        WHERE v.CAIXA_ID > 0
          AND (v.CANCELADO IS NULL OR v.CANCELADO <> 'S')
          AND v.VENDA_DATA_HORA >= CAST(? AS TIMESTAMP)
          AND v.VENDA_DATA_HORA < CAST(? AS TIMESTAMP)
      `, [inicioTs, fimTs], 45000);

      const itemRows = await queryDigifarma(`
        SELECT
          iv.PRODUTO_ID,
          p.PRODUTO,
          p.APRESENTACAO,
          COALESCE(iv.ITEMVEND_QUANT, 0) AS QTD,
          COALESCE(iv.ITEMVEND_PRVENDA, 0) AS PRVENDA,
          COALESCE(iv.ITEMVEND_QUANT, 0) * COALESCE(iv.ITEMVEND_PRVENDA, 0) AS TOTAL_ITEM,
          COALESCE(p.PROD_CMV, 0) AS PROD_CMV,
          COALESCE(p.VALOR_ULT_COMPRA, 0) AS VALOR_ULT_COMPRA,
          COALESCE(p.PROD_PRCOMPRA, 0) AS PROD_PRCOMPRA
        FROM ITEM_VENDAS iv
        JOIN CAB_VENDAS v ON v.VENDA_NOTA_ID = iv.VENDA_NOTA_ID
        LEFT JOIN PRODUTOS p ON p.PRODUTO_ID = iv.PRODUTO_ID
        WHERE v.CAIXA_ID > 0
          AND (v.CANCELADO IS NULL OR v.CANCELADO <> 'S')
          AND (iv.CANCELADO IS NULL OR iv.CANCELADO <> 'S')
          AND v.VENDA_DATA_HORA >= CAST(? AS TIMESTAMP)
          AND v.VENDA_DATA_HORA < CAST(? AS TIMESTAMP)
      `, [inicioTs, fimTs], 60000);

      // Só acumula quando todas as 3 queries do Digifarma foram bem-sucedidas
      digiOk = true;
      for (const v of cabRows || []) {
        const dfId = Number(v.VENDA_NOTA_ID || 0);
        if (dfId > 0) digiVendaIds.add(dfId);

        const totalLiq = Math.max(0, round2(Number(v.VENDA_TOTAL || 0) - Number(v.VALOR_DEVOLUCAO || 0)));
        const desc = Math.max(0, round2(Number(v.DESCONTO_SUBTOTAL || 0)));
        faturamento = round2(faturamento + totalLiq);
        descontoTotal = round2(descontoTotal + desc);
        valorBrutoItens = round2(valorBrutoItens + totalLiq + desc);
        qtdAtendimentos += 1;

        const metaCanal = canalPorDfId.get(dfId);
        acumularCanal(totalLiq, Boolean(metaCanal?.isDelivery), metaCanal?.channel || '');

        let hora = null;
        if (v.VENDA_DATA_HORA instanceof Date && !Number.isNaN(v.VENDA_DATA_HORA.getTime())) {
          hora = getBrtParts(v.VENDA_DATA_HORA).hour;
        } else if (v.VENDA_DATA_HORA) {
          const s = String(v.VENDA_DATA_HORA);
          const hm = s.match(/(\d{2}):\d{2}/);
          if (hm) hora = Number(hm[1]);
        }
        if (hora !== null && horasMap.has(hora)) {
          const bh = horasMap.get(hora);
          bh.qtdAtendimentos += 1;
          bh.faturamento = round2(bh.faturamento + totalLiq);
        }
      }

      const aggFp = aggregateDigifarmaPayments(fpRows || []);
      porFormaPagamento.dinheiro = round2(porFormaPagamento.dinheiro + aggFp.dinheiro);
      porFormaPagamento.pix = round2(porFormaPagamento.pix + aggFp.pix);
      porFormaPagamento.pixDireto = round2(porFormaPagamento.pixDireto + aggFp.pixDirect);
      porFormaPagamento.cartaoCredito = round2(porFormaPagamento.cartaoCredito + aggFp.credit);
      porFormaPagamento.cartaoDebito = round2(porFormaPagamento.cartaoDebito + aggFp.debit);
      porFormaPagamento.crediario = round2(porFormaPagamento.crediario + aggFp.crediario);
      porFormaPagamento.outros = round2(porFormaPagamento.outros + aggFp.outros);

      for (const it of itemRows || []) {
        const qtd = Number(it.QTD || 0);
        if (qtd <= 0) continue;
        const nome = `${String(it.PRODUTO || '').trim()} ${String(it.APRESENTACAO || '').trim()}`.trim() || `Produto #${it.PRODUTO_ID || '?'}`;
        const fatItem = round2(Number(it.TOTAL_ITEM || 0) > 0 ? Number(it.TOTAL_ITEM) : qtd * Number(it.PRVENDA || 0));
        qtdItens = round2(qtdItens + qtd);

        const grupo = classificarGrupoVenda(nome);
        porGrupo[grupo] = round2(porGrupo[grupo] + fatItem);

        const cmv = Number(it.PROD_CMV || 0);
        const prCompra = Number(it.PROD_PRCOMPRA || 0);
        const ultCompra = Number(it.VALOR_ULT_COMPRA || 0);
        const custoUnit = cmv > 0 ? cmv : (prCompra > 0 ? prCompra : ultCompra);
        if (custoUnit > 0 && fatItem > 0) {
          receitaComCusto = round2(receitaComCusto + fatItem);
          custoTotalConfiavel = round2(custoTotalConfiavel + (custoUnit * qtd));
          margemFonte = 'digifarma_cmv_prcompra_ult_compra';
        }

        const key = String(it.PRODUTO_ID || normTexto(nome));
        const prev = produtosMap.get(key) || { nome, qtd: 0, faturamento: 0 };
        prev.qtd = round2(prev.qtd + qtd);
        prev.faturamento = round2(prev.faturamento + fatItem);
        produtosMap.set(key, prev);
      }
    } catch (_) {
      digiOk = false;
    }

    // 2. Complemento SQLite (vendas Belinha PDV não sincronizadas com Digifarma, ou todas se Digifarma offline)
    if (db) {
      try {
        const localSales = db.prepare(`
          SELECT
            s.id,
            s.sale_date,
            s.sale_time,
            COALESCE(s.total_value, 0) AS total_value,
            COALESCE(s.discount_value, 0) AS discount_value,
            COALESCE(s.returned_value, 0) AS returned_value,
            COALESCE(s.is_delivery, 0) AS is_delivery,
            COALESCE(s.delivery_channel, '') AS delivery_channel,
            s.digifarma_venda_id,
            s.digifarma_sync_status
          FROM sales s
          WHERE (s.sale_date > ? OR (s.sale_date = ? AND s.sale_time >= '03:00:00'))
            AND (s.sale_date < ? OR (s.sale_date = ? AND s.sale_time < '03:00:00'))
            AND UPPER(COALESCE(s.status, '')) IN ('CONCLUIDA', 'FINALIZADA')
        `).all(ini, ini, fimProxDia, fimProxDia);

        const stmtItems = db.prepare(`
          SELECT product_code, product_name, quantity, unit_price, total_price, unit_cost
          FROM sale_items
          WHERE sale_id = ?
        `);
        const stmtPays = db.prepare(`
          SELECT payment_method, amount, COALESCE(change_amount, 0) AS change_amount
          FROM sale_payments
          WHERE sale_id = ?
        `);

        for (const s of localSales || []) {
          const dfId = Number(s.digifarma_venda_id || 0);
          const jaNoDigifarma = digiOk && (
            (dfId > 0 && digiVendaIds.has(dfId)) ||
            String(s.digifarma_sync_status || '').toUpperCase() === 'SINCRONIZADO'
          );
          if (jaNoDigifarma) continue;

          const totalLiq = Math.max(0, round2(Number(s.total_value || 0) - Number(s.returned_value || 0)));
          const desc = Math.max(0, round2(Number(s.discount_value || 0)));
          faturamento = round2(faturamento + totalLiq);
          descontoTotal = round2(descontoTotal + desc);
          valorBrutoItens = round2(valorBrutoItens + totalLiq + desc);
          qtdAtendimentos += 1;

          acumularCanal(totalLiq, Number(s.is_delivery || 0) === 1, s.delivery_channel);

          const hm = String(s.sale_time || '').match(/^(\d{2}):/);
          if (hm) {
            const h = Number(hm[1]);
            if (horasMap.has(h)) {
              const bh = horasMap.get(h);
              bh.qtdAtendimentos += 1;
              bh.faturamento = round2(bh.faturamento + totalLiq);
            }
          }

          const pays = stmtPays.all(s.id);
          for (const p of pays || []) {
            const m = String(p.payment_method || '').toUpperCase();
            const amt = Math.max(0, round2(Number(p.amount || 0) - (m === 'DINHEIRO' ? Number(p.change_amount || 0) : 0)));
            if (amt <= 0) continue;
            if (m === 'DINHEIRO') porFormaPagamento.dinheiro = round2(porFormaPagamento.dinheiro + amt);
            else if (m === 'PIX_DIRETO' || m.includes('DIRETO')) porFormaPagamento.pixDireto = round2(porFormaPagamento.pixDireto + amt);
            else if (m.includes('PIX')) porFormaPagamento.pix = round2(porFormaPagamento.pix + amt);
            else if (m.includes('DEBITO') || m.includes('DÉBITO')) porFormaPagamento.cartaoDebito = round2(porFormaPagamento.cartaoDebito + amt);
            else if (m.includes('CREDITO') || m.includes('CRÉDITO')) porFormaPagamento.cartaoCredito = round2(porFormaPagamento.cartaoCredito + amt);
            else if (m.includes('CREDIARIO') || m.includes('CONVENIO')) porFormaPagamento.crediario = round2(porFormaPagamento.crediario + amt);
            else porFormaPagamento.outros = round2(porFormaPagamento.outros + amt);
          }

          const items = stmtItems.all(s.id);
          for (const it of items || []) {
            const qtd = Number(it.quantity || 0);
            if (qtd <= 0) continue;
            const nome = String(it.product_name || 'Produto').trim();
            const fatItem = round2(Number(it.total_price || 0) > 0 ? Number(it.total_price) : qtd * Number(it.unit_price || 0));
            qtdItens = round2(qtdItens + qtd);

            const grupo = classificarGrupoVenda(nome);
            porGrupo[grupo] = round2(porGrupo[grupo] + fatItem);

            const custoUnit = Number(it.unit_cost || 0);
            if (custoUnit > 0 && fatItem > 0) {
              receitaComCusto = round2(receitaComCusto + fatItem);
              custoTotalConfiavel = round2(custoTotalConfiavel + (custoUnit * qtd));
              margemFonte = margemFonte ? `${margemFonte}+belinha_unit_cost` : 'belinha_unit_cost';
            }

            const key = String(it.product_code || normTexto(nome));
            const prev = produtosMap.get(key) || { nome, qtd: 0, faturamento: 0 };
            prev.qtd = round2(prev.qtd + qtd);
            prev.faturamento = round2(prev.faturamento + fatItem);
            produtosMap.set(key, prev);
          }
        }
      } catch (_) {}
    }

    const ticketMedio = qtdAtendimentos > 0 ? round2(faturamento / qtdAtendimentos) : null;
    const pa = qtdAtendimentos > 0 ? round2(qtdItens / qtdAtendimentos) : null;
    const descontoPct = valorBrutoItens > 0 ? round2((descontoTotal / valorBrutoItens) * 100) : null;
    const margemBrutaEstimada = receitaComCusto > 0
      ? round2(((receitaComCusto - custoTotalConfiavel) / receitaComCusto) * 100)
      : null;

    const topProdutos = Array.from(produtosMap.values())
      .sort((a, b) => (b.faturamento - a.faturamento) || (b.qtd - a.qtd))
      .slice(0, 15);

    const vendasPorHora = Array.from(horasMap.values()).filter(h => h.qtdAtendimentos > 0 || h.faturamento > 0);

    return {
      geradoEm,
      fonte: digiOk ? 'digifarma+belinha_sqlite' : 'belinha_sqlite',
      periodo: { dataInicio: ini, dataFim: fim },
      faturamento,
      qtdAtendimentos,
      qtdItens,
      ticketMedio,
      pa,
      descontoTotal,
      descontoPct,
      margemBrutaEstimada,
      margemFonte: margemBrutaEstimada !== null ? margemFonte : null,
      porCanal,
      porFormaPagamento,
      porGrupo,
      topProdutos,
      vendasPorHora
    };
  }

  /**
   * 3) GET /api/caju/crediario-resumo (somente agregados, zero dados pessoais, zero escrita)
   */
  function obterCrediarioResumo() {
    const now = nowFn();
    const geradoEm = now.toISOString();
    const hojeYmd = hojeBrtYmd(now);
    const corte30dYmd = addDiasYmd(hojeYmd, -30);

    if (!db) {
      return {
        geradoEm,
        fonte: null,
        saldoAberto: null,
        vencidoAte30d: null,
        vencido31a60d: null,
        vencidoAcima60d: null,
        qtdClientesComSaldo: null,
        qtdClientesVencidos: null,
        recebidoUltimos30d: null,
        novosUltimos30d: null,
        inadimplenciaPct: null
      };
    }

    // Ler config sem escrever nada
    let config = { ...CREDIARIO_DEFAULT_CONFIG };
    try {
      const cfgRow = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(CREDIARIO_CONFIG_KEY);
      if (cfgRow?.value) {
        config = { ...config, ...JSON.parse(cfgRow.value) };
      }
    } catch (_) {}

    const cards = db.prepare('SELECT * FROM belafarma_cards').all();
    const dfItemsAll = db.prepare('SELECT * FROM digifarma_crediario_cache ORDER BY data_compra ASC, id ASC').all();
    const localPurchasesAll = db.prepare('SELECT * FROM crediario_local_purchases ORDER BY purchased_at ASC').all();
    const dfPaymentsAll = db.prepare('SELECT cliente_id, valor_pago, data_pag, contrec_id FROM digifarma_crediario_pagamentos_cache').all();
    const localPaymentsAll = db.prepare('SELECT id, card_id, amount, paid_at, digifarma_contrec_id FROM card_payments').all();

    const dfByCli = new Map();
    for (const it of dfItemsAll) {
      if (!it.cliente_id) continue;
      const cid = Number(it.cliente_id);
      if (!dfByCli.has(cid)) dfByCli.set(cid, []);
      dfByCli.get(cid).push(it);
    }

    const localByCard = new Map();
    for (const lp of localPurchasesAll) {
      if (!localByCard.has(lp.card_id)) localByCard.set(lp.card_id, []);
      localByCard.get(lp.card_id).push(lp);
    }

    let saldoAberto = 0;
    let vencidoAte30d = 0;
    let vencido31a60d = 0;
    let vencidoAcima60d = 0;
    let qtdClientesComSaldo = 0;
    let qtdClientesVencidos = 0;

    for (const card of cards) {
      const dfId = parseSafeDigifarmaId(card.digifarma_cliente_id) || parseSafeDigifarmaId(card.customer_id);
      const dfItems = dfId ? (dfByCli.get(Number(dfId)) || []) : [];
      const localItems = localByCard.get(card.id) || [];

      const fin = calculateAccountFinancials(card, dfItems, localItems, config, now);

      if (fin.principalBalance > 0) {
        qtdClientesComSaldo += 1;
      }
      saldoAberto = round2(saldoAberto + Number(fin.totalBalance || 0));

      if (fin.overduePrincipal > 0) {
        qtdClientesVencidos += 1;
      }

      for (const item of fin.openItems || []) {
        const daysLate = Number(item.daysLate || 0);
        const baseAmt = Number(item.remainingAmount ?? item.amount ?? 0);
        const encargos = fin.chargesApplied
          ? round2(Number(item.simulatedFine || 0) + Number(item.simulatedInterest || 0))
          : 0;
        const valor = round2(baseAmt + encargos);
        if (daysLate <= 0 || valor <= 0) continue;
        if (daysLate <= 30) {
          vencidoAte30d = round2(vencidoAte30d + valor);
        } else if (daysLate <= 60) {
          vencido31a60d = round2(vencido31a60d + valor);
        } else {
          vencidoAcima60d = round2(vencidoAcima60d + valor);
        }
      }
    }

    // Recebidos últimos 30 dias (Digifarma + local deduplicado por digifarma_contrec_id)
    const dfPaidByContrecId = new Map();
    let recebidoUltimos30d = 0;
    for (const p of dfPaymentsAll) {
      if (p.contrec_id) {
        const cid = Number(p.contrec_id);
        dfPaidByContrecId.set(cid, round2((dfPaidByContrecId.get(cid) || 0) + Number(p.valor_pago || 0)));
      }
      const d = toLocalDateYMD(p.data_pag);
      if (d && d >= corte30dYmd && d <= hojeYmd) {
        recebidoUltimos30d = round2(recebidoUltimos30d + Number(p.valor_pago || 0));
      }
    }
    for (const lp of localPaymentsAll) {
      const d = toLocalDateYMD(lp.paid_at);
      if (!d || d < corte30dYmd || d > hojeYmd) continue;
      let amt = round2(lp.amount || 0);
      if (lp.digifarma_contrec_id && dfPaidByContrecId.has(Number(lp.digifarma_contrec_id))) {
        amt = Math.max(0, round2(amt - dfPaidByContrecId.get(Number(lp.digifarma_contrec_id))));
      }
      if (amt > 0.05) {
        recebidoUltimos30d = round2(recebidoUltimos30d + amt);
      }
    }

    // Novos lançamentos no crediário nos últimos 30 dias (Digifarma + local não sincronizado)
    let novosUltimos30d = 0;
    for (const it of dfItemsAll) {
      const d = toLocalDateYMD(it.data_compra);
      if (d && d >= corte30dYmd && d <= hojeYmd) {
        const val = Number(it.valor || 0) > 0
          ? Number(it.valor)
          : Number(it.quantidade || 1) * Number(it.preco_unitario || 0);
        if (val > 0) novosUltimos30d = round2(novosUltimos30d + val);
      }
    }
    for (const lp of localPurchasesAll) {
      const st = String(lp.sync_status || '').toUpperCase();
      if (st === 'SYNCED' || st === 'SINCRONIZADO') continue;
      const d = toLocalDateYMD(lp.purchased_at);
      if (d && d >= corte30dYmd && d <= hojeYmd) {
        const val = Number(lp.total_amount || lp.amount || 0);
        if (val > 0) novosUltimos30d = round2(novosUltimos30d + val);
      }
    }

    const totalVencido = round2(vencidoAte30d + vencido31a60d + vencidoAcima60d);
    const inadimplenciaPct = saldoAberto > 0 ? round2((totalVencido / saldoAberto) * 100) : null;

    return {
      geradoEm,
      fonte: 'crediario_unified_sqlite',
      saldoAberto,
      vencidoAte30d,
      vencido31a60d,
      vencidoAcima60d,
      qtdClientesComSaldo,
      qtdClientesVencidos,
      recebidoUltimos30d,
      novosUltimos30d,
      inadimplenciaPct
    };
  }

  /**
   * 4) GET /api/caju/estoque-resumo
   * - Parados 60/90/180d calculados com última venda real no Digifarma
   * - Vencendo 30/60/90d retornam null quando o sistema não possui controle de lote/validade
   */
  async function obterEstoqueResumo() {
    const now = nowFn();
    const geradoEm = now.toISOString();
    const hojeYmd = hojeBrtYmd(now);
    const corte60 = addDiasYmd(hojeYmd, -60);
    const corte90 = addDiasYmd(hojeYmd, -90);
    const corte180 = addDiasYmd(hojeYmd, -180);

    let valorEstoqueCusto = 0;
    let valorEstoqueVenda = 0;
    let qtdNegativos = 0;
    let qtdCustoMaiorQueVenda = 0;
    let excessoCustoEstimado = 0;
    const distorcoes = [];
    const parados60d = { qtd: 0, valorCusto: 0 };
    const parados90d = { qtd: 0, valorCusto: 0 };
    const parados180d = { qtd: 0, valorCusto: 0 };

    let digiOk = false;
    try {
      const produtos = await queryDigifarma(`
        SELECT PRODUTO_ID, COD_BARRAS, PRODUTO, PROD_SALDO, PROD_CMV, VALOR_ULT_COMPRA, PROD_PRCOMPRA, PROD_PRVENDA
        FROM PRODUTOS
        WHERE PROD_ATIVO = 'S'
      `, [], 45000);

      const ultVendas = await queryDigifarma(`
        SELECT iv.PRODUTO_ID, MAX(v.VENDA_DATA_HORA) AS ULT_VENDA
        FROM ITEM_VENDAS iv
        JOIN CAB_VENDAS v ON v.VENDA_NOTA_ID = iv.VENDA_NOTA_ID
        WHERE v.CAIXA_ID > 0
          AND (v.CANCELADO IS NULL OR v.CANCELADO <> 'S')
          AND v.VENDA_DATA_HORA >= CAST(? AS TIMESTAMP)
        GROUP BY iv.PRODUTO_ID
      `, [`${corte180} 00:00:00`], 60000);

      digiOk = true;
      const ultVendaMap = new Map();
      for (const uv of ultVendas || []) {
        const ymd = toLocalDateYMD(uv.ULT_VENDA);
        if (ymd) ultVendaMap.set(uv.PRODUTO_ID, ymd);
      }

      for (const p of produtos || []) {
        const saldo = Number(p.PROD_SALDO || 0);
        if (saldo < 0) {
          qtdNegativos += 1;
          continue;
        }
        if (saldo <= 0) continue;

        const cmv = Number(p.PROD_CMV || 0);
        const prCompra = Number(p.PROD_PRCOMPRA || 0);
        const ultCompra = Number(p.VALOR_ULT_COMPRA || 0);
        const custoUnit = cmv > 0 ? cmv : (prCompra > 0 ? prCompra : ultCompra);
        const origemCusto = cmv > 0 ? 'PROD_CMV' : (prCompra > 0 ? 'PROD_PRCOMPRA' : (ultCompra > 0 ? 'VALOR_ULT_COMPRA' : 'SEM_CUSTO'));
        const vendaUnit = Number(p.PROD_PRVENDA || 0);
        const valCusto = custoUnit > 0 ? round2(saldo * custoUnit) : 0;
        const valVenda = vendaUnit > 0 ? round2(saldo * vendaUnit) : 0;

        valorEstoqueCusto = round2(valorEstoqueCusto + valCusto);
        valorEstoqueVenda = round2(valorEstoqueVenda + valVenda);

        if (vendaUnit > 0 && custoUnit > vendaUnit * 1.1) {
          const excesso = round2((custoUnit - vendaUnit) * saldo);
          qtdCustoMaiorQueVenda += 1;
          excessoCustoEstimado = round2(excessoCustoEstimado + excesso);
          distorcoes.push({
            produtoId: p.PRODUTO_ID,
            ean: String(p.COD_BARRAS || '').trim() || null,
            nome: String(p.PRODUTO || '').trim() || `Produto #${p.PRODUTO_ID}`,
            saldo,
            custoUnit: round2(custoUnit),
            vendaUnit: round2(vendaUnit),
            origemCusto,
            excessoTotal: excesso
          });
        }

        const ultYmd = ultVendaMap.get(p.PRODUTO_ID) || null;
        if (!ultYmd || ultYmd < corte180) {
          parados180d.qtd += 1;
          parados180d.valorCusto = round2(parados180d.valorCusto + valCusto);
          parados90d.qtd += 1;
          parados90d.valorCusto = round2(parados90d.valorCusto + valCusto);
          parados60d.qtd += 1;
          parados60d.valorCusto = round2(parados60d.valorCusto + valCusto);
        } else if (ultYmd < corte90) {
          parados90d.qtd += 1;
          parados90d.valorCusto = round2(parados90d.valorCusto + valCusto);
          parados60d.qtd += 1;
          parados60d.valorCusto = round2(parados60d.valorCusto + valCusto);
        } else if (ultYmd < corte60) {
          parados60d.qtd += 1;
          parados60d.valorCusto = round2(parados60d.valorCusto + valCusto);
        }
      }
    } catch (_) {
      digiOk = false;
    }

    // Fallback para cache local caso Digifarma esteja offline
    if (!digiOk && db) {
      try {
        const cached = db.prepare(`
          SELECT saldo, custo_unitario, ultima_compra_valor, preco_venda, vendas_60d, vendas_90d
          FROM compras_estoque_cache
        `).all();
        if (cached && cached.length > 0) {
          for (const c of cached) {
            const saldo = Number(c.saldo || 0);
            if (saldo < 0) {
              qtdNegativos += 1;
              continue;
            }
            if (saldo <= 0) continue;
            const custo = Number(c.ultima_compra_valor || c.custo_unitario || 0);
            const venda = Number(c.preco_venda || 0);
            const valCusto = custo > 0 ? round2(saldo * custo) : 0;
            const valVenda = venda > 0 ? round2(saldo * venda) : 0;
            valorEstoqueCusto = round2(valorEstoqueCusto + valCusto);
            valorEstoqueVenda = round2(valorEstoqueVenda + valVenda);
            if (Number(c.vendas_60d || 0) <= 0) {
              parados60d.qtd += 1;
              parados60d.valorCusto = round2(parados60d.valorCusto + valCusto);
            }
            if (Number(c.vendas_90d || 0) <= 0) {
              parados90d.qtd += 1;
              parados90d.valorCusto = round2(parados90d.valorCusto + valCusto);
            }
          }
          return {
            geradoEm,
            fonte: 'compras_estoque_cache_fallback',
            valorEstoqueCusto,
            valorEstoqueVenda,
            qtdNegativos,
            parados60d,
            parados90d,
            parados180d: null,
            vencendo30d: null,
            vencendo60d: null,
            vencendo90d: null,
            vencimentoFonte: null
          };
        }
      } catch (_) {}
    }

    if (!digiOk) {
      return {
        geradoEm,
        fonte: null,
        valorEstoqueCusto: null,
        valorEstoqueVenda: null,
        qtdNegativos: null,
        parados60d: null,
        parados90d: null,
        parados180d: null,
        vencendo30d: null,
        vencendo60d: null,
        vencendo90d: null,
        vencimentoFonte: null
      };
    }

    const amostraTopDistortions = distorcoes
      .slice()
      .sort((a, b) => b.excessoTotal - a.excessoTotal)
      .slice(0, 15);

    return {
      geradoEm,
      fonte: 'digifarma_produtos_e_vendas',
      valorEstoqueCusto,
      valorEstoqueVenda,
      qtdNegativos,
      parados60d,
      parados90d,
      parados180d,
      alertasCadastro: {
        qtdCustoMaiorQueVenda,
        excessoCustoEstimado,
        amostraTopDistortions
      },
      // Sem controle de lote/validade por unidade no Digifarma/Belinha -> null (nunca 0 disfarçado)
      vencendo30d: null,
      vencendo60d: null,
      vencendo90d: null,
      vencimentoFonte: null
    };
  }

  return {
    obterFechamento,
    listarFechamentos,
    obterVendasResumo,
    obterCrediarioResumo,
    obterEstoqueResumo
  };
}

module.exports = {
  createCajuDiretorService,
  round2,
  round2OrNull,
  hojeBrtYmd,
  getDiaComercialBrtYmd,
  addDiasYmd,
  validarDataYmd,
  hashOperadorId,
  classificarGrupoVenda
};
