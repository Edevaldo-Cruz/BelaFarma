/**
 * ================================================================================
 * Belinha — Margens ABC do motor assimétrico (Fase 3)
 * ================================================================================
 *
 * Serviço de validação, leitura e persistência das margens por curva ABC do
 * motor de precificação dinâmica assimétrica (Fase 2, Issue #6), e de consulta
 * ao estado de precificação por produto (product_pricing_state).
 *
 * As margens vivem em pricing_rules.margens_abc_json, no formato:
 *   { alvo: { A: 0.28, B: 0.35, C: 0.50 }, minima: { A: 0.22, B: 0.28, C: 0.40 } }
 * Valores em fração (0.28 = 28%). Padrões iguais aos do motor.
 *
 * Validação estrita (Fase 3, Issue #11) por curva:
 *   - 0 <= margem_minima < margem_alvo < 1
 *   - margem_alvo + taxas_variaveis < 1  (divisor alvo > 0)
 *   - margem_minima + taxas_variaveis < 1 (divisor mínimo > 0)
 * As taxas usadas na validação são as taxas variáveis padrão do motor (0.08),
 * as mesmas que calcularPrecoAssimetrico usa quando o produto não define outras.
 *
 * O núcleo de validação é puro (sem banco) e pode ser testado 100% offline.
 * A persistência recebe o handle `db` (better-sqlite3) como parâmetro.
 */

const {
  MARGEM_ALVO_PADRAO,
  MARGEM_MINIMA_PADRAO,
  TAXAS_VARIAVEIS_PADRAO,
  obterMargensAbc,
  garantirTabelasPrecificacaoAssimetrica
} = require('./asymmetric-pricing.service');

const CURVAS_ABC = ['A', 'B', 'C'];
const PREFIXO_ERRO = '[Margens ABC]';

/**
 * Normaliza um objeto de margens para o formato canônico
 * { alvo: { A, B, C }, minima: { A, B, C } } em fração.
 * Curvas ausentes ou inválidas herdam o padrão do motor. Não valida as
 * relações entre alvo/mínima/taxas — use validarMargensAbc para isso.
 */
function normalizarMargensAbc(margens) {
  const entrada = margens && typeof margens === 'object' ? margens : {};
  const alvo = {};
  const minima = {};
  for (const curva of CURVAS_ABC) {
    const alvoInformado = entrada.alvo ? Number(entrada.alvo[curva]) : NaN;
    const minimaInformada = entrada.minima ? Number(entrada.minima[curva]) : NaN;
    alvo[curva] = Number.isFinite(alvoInformado) ? alvoInformado : MARGEM_ALVO_PADRAO[curva];
    minima[curva] = Number.isFinite(minimaInformada) ? minimaInformada : MARGEM_MINIMA_PADRAO[curva];
  }
  return { alvo, minima };
}

/**
 * Valida as margens ABC. Retorna um array de mensagens de erro (vazio = válido).
 * Valores em fração (0.28 = 28%), o mesmo formato usado pelo motor e persistido
 * em pricing_rules.margens_abc_json.
 */
function validarMargensAbc(margens, taxasVariaveis) {
  const erros = [];
  const taxas = taxasVariaveis !== undefined && taxasVariaveis !== null
    ? Number(taxasVariaveis)
    : TAXAS_VARIAVEIS_PADRAO;

  if (!margens || typeof margens !== 'object' || Array.isArray(margens)) {
    return [`${PREFIXO_ERRO} informe as margens no formato { alvo: { A, B, C }, minima: { A, B, C } }.`];
  }
  if (!margens.alvo || typeof margens.alvo !== 'object') {
    erros.push(`${PREFIXO_ERRO} informe margem_alvo para as curvas A, B e C.`);
  }
  if (!margens.minima || typeof margens.minima !== 'object') {
    erros.push(`${PREFIXO_ERRO} informe margem_minima para as curvas A, B e C.`);
  }
  if (erros.length > 0) return erros;

  if (!Number.isFinite(taxas) || taxas < 0 || taxas >= 1) {
    erros.push(`${PREFIXO_ERRO} taxas variáveis inválidas: use um valor entre 0 e 1 (ex: 0.08 = 8%).`);
    return erros;
  }

  for (const curva of CURVAS_ABC) {
    const alvo = Number(margens.alvo[curva]);
    const minima = Number(margens.minima[curva]);
    if (!Number.isFinite(alvo)) {
      erros.push(`${PREFIXO_ERRO} curva ${curva}: margem_alvo inválida (informe um número entre 0 e 1).`);
      continue;
    }
    if (!Number.isFinite(minima)) {
      erros.push(`${PREFIXO_ERRO} curva ${curva}: margem_minima inválida (informe um número entre 0 e 1).`);
      continue;
    }
    if (alvo <= 0 || alvo >= 1) {
      erros.push(`${PREFIXO_ERRO} curva ${curva}: margem_alvo deve estar entre 0 e 1 (ex: 0.35 = 35%).`);
    }
    if (minima < 0 || minima >= 1) {
      erros.push(`${PREFIXO_ERRO} curva ${curva}: margem_minima deve estar entre 0 e 1 (ex: 0.28 = 28%).`);
    }
    if (Number.isFinite(alvo) && Number.isFinite(minima) && minima >= alvo) {
      erros.push(`${PREFIXO_ERRO} curva ${curva}: margem_minima (${(minima * 100).toFixed(1)}%) deve ser menor que margem_alvo (${(alvo * 100).toFixed(1)}%).`);
    }
    if (Number.isFinite(alvo) && alvo + taxas >= 1) {
      erros.push(`${PREFIXO_ERRO} curva ${curva}: margem_alvo + taxas variáveis >= 100% (divisor alvo inválido). Reduza a margem-alvo ou as taxas variáveis.`);
    }
    if (Number.isFinite(minima) && minima + taxas >= 1) {
      erros.push(`${PREFIXO_ERRO} curva ${curva}: margem_minima + taxas variáveis >= 100% (divisor mínimo inválido). Reduza a margem mínima ou as taxas variáveis.`);
    }
  }
  return erros;
}

/**
 * Valida e grava as margens ABC em pricing_rules (linha 'default').
 * Sem a linha 'default', cria a linha com os demais campos no padrão do seed
 * (sem apagar regras existentes). Retorna as margens normalizadas salvas.
 * Lança Error com a mensagem de validação quando inválido.
 */
function salvarMargensAbc(db, margens, taxasVariaveis) {
  const normalizadas = normalizarMargensAbc(margens);
  const erros = validarMargensAbc(normalizadas, taxasVariaveis);
  if (erros.length > 0) {
    throw new Error(erros.join(' '));
  }
  const timestamp = new Date().toISOString();
  db.prepare(`
    INSERT INTO pricing_rules (
      id, aliquota_impostos_pct, despesas_operacionais_pct, taxa_cartao_pct,
      margem_minima_absoluta_pct, max_variacao_alerta_pct, dias_analise_abc,
      matriz_margens_json, margens_abc_json, atualizado_em
    ) VALUES (
      'default', 4.0, 12.0, 2.5, 5.0, 20.0, 60,
      '{"referencia":{"A":14,"B":20,"C":25},"generico":{"A":42,"B":52,"C":62},"similar":{"A":45,"B":58,"C":68},"mips":{"A":25,"B":32,"C":42},"perfumaria":{"A":28,"B":38,"C":48},"outros":{"A":22,"B":30,"C":40}}',
      ?, ?
    )
    ON CONFLICT(id) DO UPDATE SET
      margens_abc_json = excluded.margens_abc_json,
      atualizado_em = excluded.atualizado_em
  `).run(JSON.stringify(normalizadas), timestamp);
  return normalizadas;
}

/**
 * Lista o estado de precificação (product_pricing_state) com filtros.
 * Filtros: { busca, curva, emQueda (boolean), minQuedas (number), page, limit }.
 * Retorna { items, total, page, limit, totalPages }. O histórico de compras
 * vem desserializado em `historico_compras`.
 */
function listarEstadosPrecificacao(db, filtros = {}) {
  garantirTabelasPrecificacaoAssimetrica(db);
  const page = Math.max(1, parseInt(filtros.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(filtros.limit, 10) || 50));
  const offset = (page - 1) * limit;

  const whereClauses = [];
  const params = [];

  const busca = (filtros.busca || '').trim();
  if (busca) {
    whereClauses.push('(nome LIKE ? OR produto_id LIKE ?)');
    const buscaLike = `%${busca}%`;
    params.push(buscaLike, buscaLike);
  }

  const curva = String(filtros.curva || 'ALL').toUpperCase().trim();
  if (curva === 'A' || curva === 'B' || curva === 'C') {
    whereClauses.push('curva_abc = ?');
    params.push(curva);
  }

  if (filtros.emQueda) {
    whereClauses.push('sequencia_quedas >= 1');
  } else if (filtros.minQuedas !== undefined && filtros.minQuedas !== null && filtros.minQuedas !== '') {
    const minQuedas = Math.max(0, parseInt(filtros.minQuedas, 10) || 0);
    whereClauses.push('sequencia_quedas >= ?');
    params.push(minQuedas);
  }

  const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const totalRow = db.prepare(
    `SELECT COUNT(1) as total FROM product_pricing_state ${whereSQL}`
  ).get(...params);
  const total = totalRow ? totalRow.total : 0;

  const rows = db.prepare(
    `SELECT * FROM product_pricing_state ${whereSQL}
     ORDER BY sequencia_quedas DESC, nome ASC
     LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);

  const items = rows.map((row) => {
    let historico = [];
    try {
      historico = JSON.parse(row.historico_compras_json || '[]');
      if (!Array.isArray(historico)) historico = [];
    } catch (err) {
      historico = [];
    }
    return {
      produto_id: row.produto_id,
      nome: row.nome,
      curva_abc: row.curva_abc,
      custo_reposicao: Number(row.custo_reposicao) || 0,
      custo_referencia_atual: Number(row.custo_referencia_atual) || 0,
      historico_compras: historico,
      sequencia_quedas: Number(row.sequencia_quedas) || 0,
      margem_alvo: row.margem_alvo !== null && row.margem_alvo !== undefined
        ? Number(row.margem_alvo)
        : null,
      margem_minima: row.margem_minima !== null && row.margem_minima !== undefined
        ? Number(row.margem_minima)
        : null,
      taxas_variaveis: Number(row.taxas_variaveis) || TAXAS_VARIAVEIS_PADRAO,
      teto_preco: Number(row.teto_preco) || 0,
      atualizado_em: row.atualizado_em
    };
  });

  return {
    items,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 1
  };
}

module.exports = {
  CURVAS_ABC,
  TAXAS_VARIAVEIS_PADRAO,
  normalizarMargensAbc,
  validarMargensAbc,
  obterMargensAbc,
  salvarMargensAbc,
  listarEstadosPrecificacao
};
