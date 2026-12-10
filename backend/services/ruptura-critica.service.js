/**
 * ================================================================================
 * Belinha — Serviço de Ruptura Crítica de Estoque (Curva A/B) — Issue #14
 * ================================================================================
 *
 * Detecta produtos de alto giro com estoque zerado ou abaixo do estoque de
 * segurança, para reduzir perda de venda no balcão.
 *
 * Fontes reutilizadas (nada de tabela nova):
 *  - `compras_estoque_cache` (SQLite, backend/database.js): saldo, VMD
 *    ponderada (`vmd_ponderado`, pesos 0.50/0.30/0.20 sobre vendas de
 *    30/60/90 dias — backend/services/compras-estoque.service.js),
 *    curva ABC (`curva_abc`, calculada por receita acumulada 80/15/5 no
 *    recálculo global) e preço de venda vigente (`preco_venda_vigente`,
 *    com promoção vigente quando houver).
 *  - O estoque de segurança NÃO é o `est_minimo_calculado` (que cobre 30
 *    dias); aqui ele é definido como 7 dias de venda média diária
 *    (DIAS_ATENCAO), coerente com a severidade ATENCAO_7D.
 *
 * Regras:
 *  - Cobertura estimada (dias) = estoque_atual / venda_media_diaria.
 *  - Severidade:
 *      RUPTURA_TOTAL — estoque <= 0 (com venda média > 0);
 *      CRITICO_3D    — cobertura <= 3 dias;
 *      ATENCAO_7D    — cobertura <= 7 dias (estoque abaixo do segurança);
 *      SEM_GIRO      — venda média diária = 0 (sem perda estimada; fica
 *                      fora da lista crítica);
 *      OK            — cobertura > 7 dias (fora da lista crítica).
 *  - Perda diária estimada = venda_media_diaria * preco_venda.
 *  - Ordenação: maior perda diária estimada primeiro.
 *
 * O núcleo (cobertura, severidade, perda, ordenação) é puro e não toca em
 * banco: pode ser testado 100% offline. A função de consulta recebe o
 * handle `db` (better-sqlite3) como parâmetro — mesmo padrão de
 * backend/services/asymmetric-pricing.service.js.
 */

const DIAS_CRITICO = 3;
const DIAS_ATENCAO = 7;
const LIMITE_PADRAO = 100;
const LIMITE_MAXIMO = 500;

const SEVERIDADES = Object.freeze(['RUPTURA_TOTAL', 'CRITICO_3D', 'ATENCAO_7D']);
const CURVAS = Object.freeze(['A', 'B', 'C']);

/**
 * Normaliza um valor numérico: NaN, null, undefined ou infinito viram 0.
 */
function normalizarNumero(valor) {
  const n = Number(valor);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Normaliza a curva ABC para 'A', 'B' ou 'C' (qualquer outro valor vira 'C').
 */
function normalizarCurvaAbc(curvaAbc) {
  const curva = String(curvaAbc || 'C').toUpperCase().trim();
  return curva === 'A' || curva === 'B' ? curva : 'C';
}

/**
 * Cobertura estimada em dias: estoque_atual / venda_media_diaria.
 *  - estoque <= 0 (inclusive negativo) → 0 dias;
 *  - venda média 0 → Infinity (sem giro; não há como estimar esgotamento).
 */
function calcularCoberturaDias(estoqueAtual, vendaMediaDiaria) {
  const estoque = normalizarNumero(estoqueAtual);
  const vmd = normalizarNumero(vendaMediaDiaria);
  if (estoque <= 0) return 0;
  if (vmd <= 0) return Infinity;
  return estoque / vmd;
}

/**
 * Estoque de segurança em unidades: venda média diária × dias de cobertura.
 * Padrão: 7 dias (mesma janela da severidade ATENCAO_7D).
 */
function calcularEstoqueSeguranca(vendaMediaDiaria, diasSeguranca = DIAS_ATENCAO) {
  const vmd = normalizarNumero(vendaMediaDiaria);
  const dias = normalizarNumero(diasSeguranca);
  if (vmd <= 0 || dias <= 0) return 0;
  return vmd * dias;
}

/**
 * Classifica a severidade de ruptura de um produto.
 * @param {Object} args
 * @param {number} args.estoqueAtual
 * @param {number} args.vendaMediaDiaria
 * @param {number} [args.coberturaDias] — se omitido, é calculado.
 * @returns {'RUPTURA_TOTAL' | 'CRITICO_3D' | 'ATENCAO_7D' | 'SEM_GIRO' | 'OK'}
 */
function classificarSeveridade({ estoqueAtual, vendaMediaDiaria, coberturaDias }) {
  const estoque = normalizarNumero(estoqueAtual);
  const vmd = normalizarNumero(vendaMediaDiaria);
  if (vmd <= 0) return 'SEM_GIRO';
  if (estoque <= 0) return 'RUPTURA_TOTAL';
  const cobertura = coberturaDias !== undefined && coberturaDias !== null
    ? Number(coberturaDias)
    : calcularCoberturaDias(estoque, vmd);
  if (cobertura <= DIAS_CRITICO) return 'CRITICO_3D';
  if (cobertura <= DIAS_ATENCAO) return 'ATENCAO_7D';
  return 'OK';
}

/**
 * Valor estimado de perda diária: venda_media_diaria × preco_venda.
 * Valores negativos ou inválidos são tratados como 0.
 */
function calcularPerdaDiariaEstimada(vendaMediaDiaria, precoVenda) {
  const vmd = Math.max(0, normalizarNumero(vendaMediaDiaria));
  const preco = Math.max(0, normalizarNumero(precoVenda));
  return vmd * preco;
}

/**
 * Monta a linha de ruptura crítica a partir de uma linha do cache
 * (compras_estoque_cache). Retorna null quando o produto não é crítico
 * (sem giro ou cobertura acima de 7 dias).
 */
function montarItemRuptura(linha) {
  const produtoId = Number(linha.produto_id ?? linha.produtoId);
  const estoqueAtual = normalizarNumero(linha.saldo ?? linha.estoque_atual);
  const vendaMediaDiaria = normalizarNumero(linha.vmd_ponderado ?? linha.vmdPonderado);
  const precoVenda = normalizarNumero(
    linha.preco_venda_vigente ?? linha.precoVenda ?? linha.preco_normal ?? 0
  );

  const coberturaDias = calcularCoberturaDias(estoqueAtual, vendaMediaDiaria);
  const severidade = classificarSeveridade({
    estoqueAtual,
    vendaMediaDiaria,
    coberturaDias
  });
  if (severidade === 'SEM_GIRO' || severidade === 'OK') return null;

  const estoqueSeguranca = calcularEstoqueSeguranca(vendaMediaDiaria);
  const perdaDiariaEstimada = calcularPerdaDiariaEstimada(vendaMediaDiaria, precoVenda);

  return {
    produtoId,
    descricao: String(linha.descricao || '').trim(),
    ean: String(linha.ean || '').trim(),
    curvaAbc: normalizarCurvaAbc(linha.curva_abc ?? linha.curvaAbc),
    estoqueAtual,
    vendaMediaDiaria: Number(vendaMediaDiaria.toFixed(4)),
    coberturaDias: Number.isFinite(coberturaDias) ? Number(coberturaDias.toFixed(2)) : 0,
    estoqueSeguranca: Number(estoqueSeguranca.toFixed(2)),
    estoqueMinimoCalculado: normalizarNumero(
      linha.est_minimo_calculado ?? linha.estMinimoCalculado
    ),
    precoVenda: Number(precoVenda.toFixed(2)),
    perdaDiariaEstimada: Number(perdaDiariaEstimada.toFixed(2)),
    severidade
  };
}

/**
 * Ordena itens por perda diária estimada (maior primeiro). Desempate:
 * menor cobertura primeiro, depois descrição (A→Z) para estabilidade.
 */
function ordenarPorPerdaDiaria(itens) {
  return [...itens].sort((a, b) => {
    if (b.perdaDiariaEstimada !== a.perdaDiariaEstimada) {
      return b.perdaDiariaEstimada - a.perdaDiariaEstimada;
    }
    if (a.coberturaDias !== b.coberturaDias) {
      return a.coberturaDias - b.coberturaDias;
    }
    return String(a.descricao).localeCompare(String(b.descricao), 'pt-BR');
  });
}

/**
 * Normaliza os filtros da consulta.
 * @param {Object} filtros
 * @returns {{ curva: string, severidade: string, limit: number }}
 */
function normalizarFiltros(filtros = {}) {
  const curvaRaw = String(filtros.curva ?? 'A').toUpperCase().trim();
  const curva = curvaRaw === 'TODAS' ? 'TODAS' : normalizarCurvaAbc(curvaRaw);
  const severidadeRaw = String(filtros.severidade ?? 'TODAS').toUpperCase().trim();
  const severidade = severidadeRaw === 'TODAS' || SEVERIDADES.includes(severidadeRaw)
    ? severidadeRaw
    : 'TODAS';
  const limitRaw = Number(filtros.limit ?? LIMITE_PADRAO);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(1, Math.floor(limitRaw)), LIMITE_MAXIMO)
    : LIMITE_PADRAO;
  return { curva, severidade, limit };
}

/**
 * Lista produtos em ruptura crítica a partir de `compras_estoque_cache`.
 *
 * O SQL pré-filtra o que pode ser crítico (venda média > 0 e cobertura
 * <= 7 dias, ou seja, saldo <= vmd × 7 — o que inclui saldo <= 0); a
 * classificação, a perda estimada e a ordenação acontecem em JS, no
 * núcleo puro acima.
 *
 * @param {Object} db handle better-sqlite3 (ex.: require('../database'))
 * @param {Object} filtros { curva: 'A'|'B'|'C'|'TODAS', severidade: 'TODAS'|..., limit }
 * @returns {{ itens: Array, total: number, resumo: Object, filtros: Object, atualizadoEm: string|null }}
 */
function listarRupturaCritica(db, filtros = {}) {
  const { curva, severidade, limit } = normalizarFiltros(filtros);

  const where = ['vmd_ponderado > 0', 'saldo <= vmd_ponderado * ?'];
  const params = [DIAS_ATENCAO];
  if (curva !== 'TODAS') {
    where.push('curva_abc = ?');
    params.push(curva);
  }

  const linhas = db.prepare(`
    SELECT
      produto_id, descricao, ean, curva_abc, saldo, vmd_ponderado,
      est_minimo_calculado, preco_venda_vigente, preco_normal, atualizado_em
    FROM compras_estoque_cache
    WHERE ${where.join(' AND ')}
  `).all(...params);

  const itens = [];
  for (const linha of linhas) {
    const item = montarItemRuptura(linha);
    if (item) itens.push(item);
  }

  const ordenados = ordenarPorPerdaDiaria(itens);
  const filtrados = severidade === 'TODAS'
    ? ordenados
    : ordenados.filter((item) => item.severidade === severidade);

  const resumo = {
    rupturaTotal: 0,
    critico3d: 0,
    atencao7d: 0,
    perdaDiariaTotal: 0
  };
  for (const item of ordenados) {
    if (item.severidade === 'RUPTURA_TOTAL') resumo.rupturaTotal += 1;
    else if (item.severidade === 'CRITICO_3D') resumo.critico3d += 1;
    else if (item.severidade === 'ATENCAO_7D') resumo.atencao7d += 1;
    resumo.perdaDiariaTotal += item.perdaDiariaEstimada;
  }
  resumo.perdaDiariaTotal = Number(resumo.perdaDiariaTotal.toFixed(2));

  let atualizadoEm = null;
  try {
    const row = db.prepare(
      'SELECT MAX(atualizado_em) as atualizado_em FROM compras_estoque_cache'
    ).get();
    atualizadoEm = row ? row.atualizado_em : null;
  } catch (e) {
    atualizadoEm = null;
  }

  return {
    itens: filtrados.slice(0, limit),
    total: filtrados.length,
    resumo,
    filtros: { curva, severidade, limit },
    atualizadoEm
  };
}

module.exports = {
  DIAS_CRITICO,
  DIAS_ATENCAO,
  LIMITE_PADRAO,
  LIMITE_MAXIMO,
  SEVERIDADES,
  CURVAS,
  normalizarNumero,
  normalizarCurvaAbc,
  calcularCoberturaDias,
  calcularEstoqueSeguranca,
  classificarSeveridade,
  calcularPerdaDiariaEstimada,
  montarItemRuptura,
  ordenarPorPerdaDiaria,
  normalizarFiltros,
  listarRupturaCritica
};
