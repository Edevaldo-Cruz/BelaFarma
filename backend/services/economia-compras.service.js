/**
 * economia-compras.service.js
 * Motor de Auditoria Retroativa de Economia Real nas Compras (Notas Fiscais de Entrada - Digifarma).
 *
 * Para cada item de cada NF de entrada no período solicitado, compara o preço unitário pago
 * com a compra imediatamente anterior daquele mesmo PRODUTO_ID, filtrando distorções evidentes
 * de embalagem (ex.: caixa vs unidade ou cadastro antigo R$ 0,05).
 */

const { queryDigifarma } = require('./digifarma.service');

const cacheResultados = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos

function round2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function toIsoDate(d) {
  if (!d) return null;
  if (d instanceof Date) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  const s = String(d).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function subtrairDias(isoDate, dias) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() - dias);
  return toIsoDate(dt);
}

function getHojeIso() {
  return toIsoDate(new Date());
}

/**
 * Executa a análise retroativa completa a partir de CAB_NOTAS + ITEM_NOTAS no Digifarma
 */
async function calcularEconomiaRetroativa({
  dataInicio,
  dataFim,
  distribuidora = 'TODAS',
  tipo = 'TODOS',
  busca = '',
  forcar = false,
  limiteItens = 300
} = {}) {
  const fimIso = toIsoDate(dataFim) || getHojeIso();
  const inicioIso = toIsoDate(dataInicio) || subtrairDias(fimIso, 90);
  const inicioHistoricoIso = subtrairDias(inicioIso, 365); // Janela de 1 ano antes para achar compra anterior

  const cacheKey = `${inicioIso}|${fimIso}`;
  let base = null;

  if (!forcar && cacheResultados.has(cacheKey)) {
    const entry = cacheResultados.get(cacheKey);
    if (Date.now() - entry.ts < CACHE_TTL_MS) {
      base = entry.data;
    }
  }

  if (!base) {
    const sql = `
      SELECT
        c.CAB_NOTA_ID,
        c.DATA_EMISSAO,
        c.NOTA_FISCAL,
        f.FORNECEDOR,
        i.PRODUTO_ID,
        p.COD_BARRAS,
        p.PRODUTO,
        p.APRESENTACAO,
        i.ITEM_NOTAS_QUANT,
        i.ITEM_NOTAS_PRCOMPRA
      FROM ITEM_NOTAS i
      JOIN CAB_NOTAS c ON i.CAB_NOTA_ID = c.CAB_NOTA_ID
      LEFT JOIN FORNECEDORES f ON c.FORNECEDOR_ID = f.FORNECEDOR_ID
      LEFT JOIN PRODUTOS p ON i.PRODUTO_ID = p.PRODUTO_ID
      WHERE c.ENTRADA_SAIDA = 'E'
        AND c.CANCELAMENTO = 'N'
        AND c.DATA_EMISSAO >= ?
        AND c.DATA_EMISSAO <= ?
        AND i.ITEM_NOTAS_QUANT > 0
        AND i.ITEM_NOTAS_PRCOMPRA > 0
      ORDER BY i.PRODUTO_ID ASC, c.DATA_EMISSAO ASC, c.CAB_NOTA_ID ASC
    `;

    const rows = await queryDigifarma(sql, [inicioHistoricoIso, `${fimIso} 23:59:59`], 60000);

    const ultimoPorProduto = new Map();
    const itensComparados = [];
    let qtdExpurgadosEmbalagem = 0;
    let qtdSemHistoricoAnterior = 0;

    for (const r of (rows || [])) {
      const prodId = Number(r.PRODUTO_ID);
      const dataIso = toIsoDate(r.DATA_EMISSAO);
      const preco = Number(r.ITEM_NOTAS_PRCOMPRA || 0);
      const qtd = Number(r.ITEM_NOTAS_QUANT || 0);
      if (!prodId || !dataIso || preco <= 0.30 || qtd <= 0) continue;

      const forn = String(r.FORNECEDOR || 'FORNECEDOR NÃO INFORMADO').trim();
      const nf = String(r.NOTA_FISCAL || '').trim();
      const prev = ultimoPorProduto.get(prodId) || null;

      if (dataIso >= inicioIso && dataIso <= fimIso) {
        if (!prev) {
          qtdSemHistoricoAnterior++;
        } else {
          // Evita comparar com outro item da mesma NF
          const mesmaNota = prev.cabNotaId === Number(r.CAB_NOTA_ID);
          if (!mesmaNota) {
            const ratio = preco / prev.preco;
            // Descarta mudança evidente de embalagem (ex.: caixa fechada vs unidade)
            if (ratio < 0.28 || ratio > 3.2) {
              qtdExpurgadosEmbalagem++;
            } else {
              const subtotalAtual = round2(preco * qtd);
              const subtotalAnterior = round2(prev.preco * qtd);
              // economiaPositiva > 0 significa ECONOMIZOU; < 0 significa PAGOU MAIS CARO (reajuste)
              const economiaLote = round2(subtotalAnterior - subtotalAtual);
              const diffUnit = round2(preco - prev.preco);
              const pctVar = round2(((preco - prev.preco) / prev.preco) * 100);
              const status = economiaLote > 0.01 ? 'ECONOMIA' : (economiaLote < -0.01 ? 'REAJUSTE' : 'IGUAL');

              itensComparados.push({
                cabNotaId: Number(r.CAB_NOTA_ID),
                dataEmissao: dataIso,
                mesRef: dataIso.slice(0, 7),
                notaFiscal: nf,
                fornecedor: forn,
                produtoId: prodId,
                ean: String(r.COD_BARRAS || '').trim(),
                descricao: `${String(r.PRODUTO || '').trim()} ${String(r.APRESENTACAO || '').trim()}`.trim() || `Produto #${prodId}`,
                qtd,
                precoPago: round2(preco),
                subtotalPago: subtotalAtual,
                precoAnterior: round2(prev.preco),
                subtotalAnterior,
                dataAnterior: prev.dataIso,
                fornecedorAnterior: prev.fornecedor,
                notaAnterior: prev.nf,
                diffUnit,
                economiaLote,
                pctVar,
                status
              });
            }
          }
        }
      }

      // Atualiza a referência de última compra válida do produto
      if (!prev || prev.cabNotaId !== Number(r.CAB_NOTA_ID)) {
        ultimoPorProduto.set(prodId, {
          cabNotaId: Number(r.CAB_NOTA_ID),
          dataIso,
          preco,
          fornecedor: forn,
          nf
        });
      }
    }

    base = {
      inicioIso,
      fimIso,
      qtdExpurgadosEmbalagem,
      qtdSemHistoricoAnterior,
      itensComparados
    };

    cacheResultados.set(cacheKey, { ts: Date.now(), data: base });
  }

  // Aplica filtros dinâmicos (distribuidora, tipo, busca) sem reconsultar o Firebird
  const fornFiltro = String(distribuidora || 'TODAS').trim().toUpperCase();
  const tipoFiltro = String(tipo || 'TODOS').trim().toUpperCase();
  const termo = String(busca || '').trim().toUpperCase();

  // Lista de distribuidoras disponíveis no período (antes do filtro de fornecedor)
  const distSet = new Set();
  for (const it of base.itensComparados) distSet.add(it.fornecedor);
  const distribuidorasDisponiveis = Array.from(distSet).sort((a, b) => a.localeCompare(b));

  const filtrados = base.itensComparados.filter((it) => {
    if (fornFiltro !== 'TODAS' && it.fornecedor.toUpperCase() !== fornFiltro) return false;
    if (tipoFiltro === 'ECONOMIA' && it.status !== 'ECONOMIA') return false;
    if (tipoFiltro === 'REAJUSTE' && it.status !== 'REAJUSTE') return false;
    if (termo) {
      const hay = `${it.descricao} ${it.ean} ${it.notaFiscal} ${it.fornecedor}`.toUpperCase();
      if (!hay.includes(termo)) return false;
    }
    return true;
  });

  // Agregações: Resumo Geral, Evolução Mensal e Ranking por Distribuidora
  let totalComprado = 0;
  let totalSeFosseAnterior = 0;
  let economiaBruta = 0;
  let reajustesBrutos = 0;
  let qtdMaisBaratos = 0;
  let qtdIguais = 0;
  let qtdMaisCaros = 0;

  const porMes = new Map();
  const porDist = new Map();

  for (const it of filtrados) {
    totalComprado += it.subtotalPago;
    totalSeFosseAnterior += it.subtotalAnterior;
    if (it.economiaLote > 0.01) {
      economiaBruta += it.economiaLote;
      qtdMaisBaratos++;
    } else if (it.economiaLote < -0.01) {
      reajustesBrutos += Math.abs(it.economiaLote);
      qtdMaisCaros++;
    } else {
      qtdIguais++;
    }

    // Mês
    if (!porMes.has(it.mesRef)) {
      porMes.set(it.mesRef, { mes: it.mesRef, comprado: 0, economiaBruta: 0, reajustes: 0, saldoLiquido: 0, qtdItens: 0 });
    }
    const m = porMes.get(it.mesRef);
    m.comprado += it.subtotalPago;
    if (it.economiaLote > 0) m.economiaBruta += it.economiaLote;
    else if (it.economiaLote < 0) m.reajustes += Math.abs(it.economiaLote);
    m.saldoLiquido += it.economiaLote;
    m.qtdItens++;

    // Distribuidora
    if (!porDist.has(it.fornecedor)) {
      porDist.set(it.fornecedor, { fornecedor: it.fornecedor, comprado: 0, economiaBruta: 0, reajustes: 0, saldoLiquido: 0, qtdItens: 0, qtdEconomias: 0, qtdReajustes: 0 });
    }
    const d = porDist.get(it.fornecedor);
    d.comprado += it.subtotalPago;
    if (it.economiaLote > 0.01) { d.economiaBruta += it.economiaLote; d.qtdEconomias++; }
    else if (it.economiaLote < -0.01) { d.reajustes += Math.abs(it.economiaLote); d.qtdReajustes++; }
    d.saldoLiquido += it.economiaLote;
    d.qtdItens++;
  }

  const saldoLiquido = round2(totalSeFosseAnterior - totalComprado);
  const saldoPct = totalSeFosseAnterior > 0 ? round2((saldoLiquido / totalSeFosseAnterior) * 100) : 0;

  const evolucaoMensal = Array.from(porMes.values())
    .sort((a, b) => a.mes.localeCompare(b.mes))
    .map(m => ({
      mes: m.mes,
      comprado: round2(m.comprado),
      economiaBruta: round2(m.economiaBruta),
      reajustes: round2(m.reajustes),
      saldoLiquido: round2(m.saldoLiquido),
      qtdItens: m.qtdItens
    }));

  const rankingDistribuidoras = Array.from(porDist.values())
    .map(d => ({
      ...d,
      comprado: round2(d.comprado),
      economiaBruta: round2(d.economiaBruta),
      reajustes: round2(d.reajustes),
      saldoLiquido: round2(d.saldoLiquido),
      pctSaldo: d.comprado > 0 ? round2((d.saldoLiquido / (d.comprado + d.saldoLiquido)) * 100) : 0
    }))
    .sort((a, b) => b.saldoLiquido - a.saldoLiquido);

  // Ordena itens detalhados por maior impacto absoluto (mais economizados primeiro, ou data mais recente)
  const itensOrdenados = [...filtrados].sort((a, b) =>
    Math.abs(b.economiaLote) - Math.abs(a.economiaLote) || b.dataEmissao.localeCompare(a.dataEmissao)
  );

  return {
    periodo: { dataInicio: base.inicioIso, dataFim: base.fimIso },
    resumo: {
      totalComprado: round2(totalComprado),
      totalSeFosseAnterior: round2(totalSeFosseAnterior),
      economiaBruta: round2(economiaBruta),
      reajustesBrutos: round2(reajustesBrutos),
      saldoLiquido,
      saldoPct,
      totalItensComparados: filtrados.length,
      qtdMaisBaratos,
      qtdIguais,
      qtdMaisCaros,
      qtdExpurgadosEmbalagem: base.qtdExpurgadosEmbalagem,
      qtdSemHistoricoAnterior: base.qtdSemHistoricoAnterior
    },
    evolucaoMensal,
    rankingDistribuidoras,
    distribuidorasDisponiveis,
    itens: itensOrdenados.slice(0, Math.min(1000, Math.max(50, Number(limiteItens) || 300))),
    totalItensFiltrados: filtrados.length
  };
}

module.exports = {
  calcularEconomiaRetroativa
};
