/**
 * ================================================================================
 * Belinha — Motor de Precificação Dinâmica Assimétrica (Fase 2)
 * ================================================================================
 *
 * Regras (plano consolidado 09/12/2026, Issue #6):
 *
 * 1. Preservação de margem em altas de custo (repasse imediato) e repasse
 *    controlado/assimétrico em quedas relevantes, com registro em histórico.
 * 2. Arredondamento comercial para cima nos centavos aceitos (.00, .25, .50, .90).
 * 3. Margens configuráveis por curva ABC (padrão: A 28%/22%, B 35%/28%, C 50%/40%).
 *
 * Decisão do motor, a partir da variação do custo de reposição em relação ao
 * custo de referência atual — variacao = (custo_reposicao - custo_ref) / custo_ref:
 *   - Alta > +3%: repasse imediato, novo_custo_ref = custo_reposicao, sequencia_quedas = 0.
 *   - Queda > 8%: incrementa sequencia_quedas. Na PRIMEIRA queda consecutiva o
 *     preço é mantido (novo_custo_ref = custo_ref, 100% da queda fica na margem).
 *     Na SEGUNDA queda consecutiva (ou mais) repassa-se só 50%:
 *     novo_custo_ref = custo_ref + 0.50 * (custo_reposicao - custo_ref).
 *   - Banda neutra de -8% a +3%: preço mantido; se variacao >= 0, sequencia_quedas = 0.
 *
 * Preço bruto (fórmula do divisor):
 *   divisor_alvo   = 1 - (margem_alvo + taxas_variaveis)
 *   preco_bruto_sugerido = novo_custo_ref / divisor_alvo
 *   divisor_minimo = 1 - (margem_minima + taxas_variaveis)
 *   preco_bruto_piso     = custo_reposicao / divisor_minimo
 *   (divisores <= 0 geram erro claro: margem + taxas >= 100%)
 *
 * Travas:
 *   preco_sugerido = arredondar_preco_cima(preco_bruto_sugerido)
 *   preco_piso     = arredondar_preco_cima(preco_bruto_piso)
 *   preco_final    = Math.max(preco_sugerido, preco_piso)
 *   Se teto_preco definido e preco_final > teto_preco, limita ao teto (ou ao maior
 *   degrau .00/.25/.50/.90 <= teto, se respeitar_degrau_no_teto) e alerta
 *   "Margem comprimida pelo teto de mercado/PMC".
 *
 * Persistência (SQLite, mesmo banco do ERP — nunca no Digifarma Firebird):
 *   - product_pricing_state: estado por produto (custo de referência, sequência de
 *     quedas, histórico das últimas 5 compras, margens e teto).
 *   - product_price_cost_history: histórico de alterações de preço/custo (tabela já
 *     existente no ERP; aqui só garantida com CREATE TABLE IF NOT EXISTS).
 *
 * O núcleo (calcularPrecoAssimetrico / arredondarPrecoCima) é puro e não toca em
 * banco: pode ser testado 100% offline. As funções de persistência recebem o
 * handle `db` (better-sqlite3) como parâmetro.
 */

const MARGEM_ALVO_PADRAO = Object.freeze({ A: 0.28, B: 0.35, C: 0.5 });
const MARGEM_MINIMA_PADRAO = Object.freeze({ A: 0.22, B: 0.28, C: 0.4 });
const TAXAS_VARIAVEIS_PADRAO = 0.08;
const LIMITE_ALTA = 0.03; // +3%
const LIMITE_QUEDA = 0.08; // -8% (queda > 8%)
const MAX_HISTORICO_COMPRAS = 5;

/**
 * Normaliza a curva ABC para 'A', 'B' ou 'C' (qualquer outro valor vira 'C').
 */
function normalizarCurvaAbc(curvaAbc) {
  const curva = String(curvaAbc || 'C').toUpperCase().trim();
  return curva === 'A' || curva === 'B' ? curva : 'C';
}

/**
 * Arredonda o valor para cima até o próximo centavo aceito (.00, .25, .50, .90).
 * Regra exata do plano: converter com Math.ceil(Number((valor * 100).toFixed(4))).
 * Centavos 0 -> .00 | 1-25 -> .25 | 26-50 -> .50 | 51-90 -> .90 | 91-99 -> próximo inteiro .00.
 * Ex: 10.00 -> 10.00 | 10.01 -> 10.25 | 10.26 -> 10.50 | 10.51 -> 10.90 | 10.91 -> 11.00.
 */
function arredondarPrecoCima(valor) {
  const numero = Number(valor);
  if (!Number.isFinite(numero) || numero <= 0) return 0;
  const totalCentavos = Math.ceil(Number((numero * 100).toFixed(4)));
  const parteInteira = Math.floor(totalCentavos / 100);
  const centavos = totalCentavos % 100;
  if (centavos === 0) return totalCentavos / 100;
  if (centavos <= 25) return (parteInteira * 100 + 25) / 100;
  if (centavos <= 50) return (parteInteira * 100 + 50) / 100;
  if (centavos <= 90) return (parteInteira * 100 + 90) / 100;
  return parteInteira + 1;
}

/**
 * Maior degrau comercial (.00, .25, .50, .90) menor ou igual ao teto.
 * Usado quando respeitar_degrau_no_teto está ativo.
 */
function maiorDegrauAte(teto) {
  const numero = Number(teto);
  if (!Number.isFinite(numero) || numero <= 0) return 0;
  const totalCentavos = Math.floor(Number((numero * 100).toFixed(4)));
  const parteInteira = Math.floor(totalCentavos / 100);
  const centavos = totalCentavos % 100;
  let degrau = 0;
  if (centavos >= 90) degrau = 90;
  else if (centavos >= 50) degrau = 50;
  else if (centavos >= 25) degrau = 25;
  return (parteInteira * 100 + degrau) / 100;
}

/**
 * Média móvel ponderada por quantidade do histórico de compras.
 * Sem histórico, retorna o próprio custo de reposição informado.
 */
function custoMedioPonderado(historicoCompras, custoReposicao) {
  const historico = Array.isArray(historicoCompras) ? historicoCompras : [];
  let somaQuantidade = 0;
  let somaPonderada = 0;
  for (const entrada of historico) {
    const quantidade = Number(entrada.quantidade) || 0;
    const custo = Number(entrada.custo_unitario_liquido) || 0;
    if (quantidade > 0 && custo > 0) {
      somaQuantidade += quantidade;
      somaPonderada += quantidade * custo;
    }
  }
  if (somaQuantidade <= 0) return Number(custoReposicao) || 0;
  return somaPonderada / somaQuantidade;
}

/**
 * Núcleo do motor assimétrico (puro, sem acesso a banco).
 *
 * @param {Object} params
 * @param {number} params.custoReposicao Custo unitário líquido da reposição
 *   (produto + tributos não recuperáveis + frete − bonificações). Obrigatório > 0.
 * @param {number} [params.custoReferenciaAtual] Custo que determinou o preço atual.
 *   0 ou ausente = produto novo (referência inicial = custo de reposição).
 * @param {number} [params.sequenciaQuedas=0] Quedas consecutivas > 8% já acumuladas.
 * @param {string} [params.curvaAbc='C'] Curva ABC do produto ('A' | 'B' | 'C').
 * @param {number} [params.margemAlvo] Sobrescreve a margem-alvo padrão da curva.
 * @param {number} [params.margemMinima] Sobrescreve a margem mínima padrão da curva.
 * @param {number} [params.taxasVariaveis=0.08] Taxas variáveis (fração, ex: 0.08 = 8%).
 * @param {number} [params.tetoPreco=0] Teto de preço (PMC/CMED ou concorrente). 0 = sem teto.
 * @param {boolean} [params.respeitarDegrauNoTeto=false] Se true, o teto usa o maior
 *   degrau .00/.25/.50/.90 <= teto; se false, limita ao valor exato do teto.
 * @param {Array} [params.historicoCompras=[]] Últimas compras
 *   [{ data, quantidade, custo_unitario_liquido }] para a média ponderada.
 * @returns {Object} { preco_final, preco_bruto, novo_custo_ref, sequencia_quedas,
 *   custo_medio_ponderado, margem_real_final, motivo_decisao, alertas, decisao }
 *   decisao: 'NOVO_PRODUTO' | 'ALTA' | 'QUEDA_PRIMEIRA' | 'QUEDA_REPETIDA' | 'NEUTRA'.
 */
function calcularPrecoAssimetrico(params = {}) {
  const custoReposicao = Number(params.custoReposicao);
  if (!Number.isFinite(custoReposicao) || custoReposicao <= 0) {
    throw new Error(
      '[Precificação assimétrica] custoReposicao inválido: informe um custo unitário líquido maior que zero.'
    );
  }

  const curva = normalizarCurvaAbc(params.curvaAbc);
  const margemAlvo = params.margemAlvo !== undefined && params.margemAlvo !== null
    ? Number(params.margemAlvo)
    : MARGEM_ALVO_PADRAO[curva];
  const margemMinima = params.margemMinima !== undefined && params.margemMinima !== null
    ? Number(params.margemMinima)
    : MARGEM_MINIMA_PADRAO[curva];
  const taxasVariaveis = params.taxasVariaveis !== undefined && params.taxasVariaveis !== null
    ? Number(params.taxasVariaveis)
    : TAXAS_VARIAVEIS_PADRAO;
  const tetoPreco = Number(params.tetoPreco) || 0;
  const respeitarDegrauNoTeto = Boolean(params.respeitarDegrauNoTeto);
  const sequenciaAnterior = Math.max(0, parseInt(params.sequenciaQuedas, 10) || 0);

  if (!Number.isFinite(margemAlvo) || margemAlvo < 0 || margemAlvo >= 1) {
    throw new Error('[Precificação assimétrica] margemAlvo inválida: use um valor entre 0 e 1 (ex: 0.35 = 35%).');
  }
  if (!Number.isFinite(margemMinima) || margemMinima < 0 || margemMinima >= 1) {
    throw new Error('[Precificação assimétrica] margemMinima inválida: use um valor entre 0 e 1 (ex: 0.28 = 28%).');
  }
  if (!Number.isFinite(taxasVariaveis) || taxasVariaveis < 0 || taxasVariaveis >= 1) {
    throw new Error('[Precificação assimétrica] taxasVariaveis inválidas: use um valor entre 0 e 1 (ex: 0.08 = 8%).');
  }

  const custoReferencia = Number(params.custoReferenciaAtual) > 0
    ? Number(params.custoReferenciaAtual)
    : custoReposicao;
  const produtoNovo = !(Number(params.custoReferenciaAtual) > 0);
  // Arredonda a variação para 10 casas para as bordas exatas (+3% e -8%) não
  // virarem falso positivo por erro de ponto flutuante (ex: 10,30/10 = 0,03000000000000007).
  const variacao = Number(((custoReposicao - custoReferencia) / custoReferencia).toFixed(10));

  let novoCustoRef = custoReferencia;
  let sequenciaQuedas = sequenciaAnterior;
  let decisao = 'NEUTRA';
  let motivoDecisao = 'Variação dentro da banda neutra (-8% a +3%): preço mantido.';

  if (produtoNovo) {
    novoCustoRef = custoReposicao;
    sequenciaQuedas = 0;
    decisao = 'NOVO_PRODUTO';
    motivoDecisao = 'Produto novo: custo de referência inicial igual ao custo de reposição.';
  } else if (variacao > LIMITE_ALTA) {
    novoCustoRef = custoReposicao;
    sequenciaQuedas = 0;
    decisao = 'ALTA';
    motivoDecisao = 'Alta > 3%: repasse imediato pelo custo de reposição.';
  } else if (variacao < -LIMITE_QUEDA) {
    sequenciaQuedas = sequenciaAnterior + 1;
    if (sequenciaQuedas === 1) {
      novoCustoRef = custoReferencia;
      decisao = 'QUEDA_PRIMEIRA';
      motivoDecisao = 'Primeira queda > 8%: preço mantido, margem retém 100% da queda.';
    } else {
      novoCustoRef = custoReferencia + 0.5 * (custoReposicao - custoReferencia);
      decisao = 'QUEDA_REPETIDA';
      motivoDecisao = 'Segunda queda consecutiva > 8%: repasse de 50% da queda.';
    }
  } else {
    novoCustoRef = custoReferencia;
    if (variacao >= 0) sequenciaQuedas = 0;
    decisao = 'NEUTRA';
    motivoDecisao = 'Variação dentro da banda neutra (-8% a +3%): preço mantido.';
  }

  const divisorAlvo = 1 - (margemAlvo + taxasVariaveis);
  const divisorMinimo = 1 - (margemMinima + taxasVariaveis);
  if (divisorAlvo <= 0) {
    throw new Error(
      '[Precificação assimétrica] margem alvo + taxas variáveis >= 100%: divisor alvo inválido. ' +
      'Reduza a margem-alvo ou as taxas variáveis.'
    );
  }
  if (divisorMinimo <= 0) {
    throw new Error(
      '[Precificação assimétrica] margem mínima + taxas variáveis >= 100%: divisor mínimo inválido. ' +
      'Reduza a margem mínima ou as taxas variáveis.'
    );
  }

  const precoBrutoSugerido = novoCustoRef / divisorAlvo;
  const precoBrutoPiso = custoReposicao / divisorMinimo;

  const precoSugerido = arredondarPrecoCima(precoBrutoSugerido);
  const precoPiso = arredondarPrecoCima(precoBrutoPiso);
  let precoFinal = Math.max(precoSugerido, precoPiso);

  const alertas = [];
  if (precoPiso > precoSugerido) {
    alertas.push('Preço ajustado para o piso de margem mínima.');
  }

  if (tetoPreco > 0 && precoFinal > tetoPreco) {
    precoFinal = respeitarDegrauNoTeto ? maiorDegrauAte(tetoPreco) : tetoPreco;
    alertas.push('Margem comprimida pelo teto de mercado/PMC.');
    if (precoFinal < precoPiso) {
      alertas.push('Preço final abaixo do piso de margem mínima por causa do teto.');
    }
  }

  const margemRealFinal = precoFinal > 0
    ? ((precoFinal * (1 - taxasVariaveis)) - custoReposicao) / precoFinal
    : 0;

  return {
    preco_final: precoFinal,
    preco_bruto: precoBrutoSugerido,
    novo_custo_ref: novoCustoRef,
    sequencia_quedas: sequenciaQuedas,
    custo_medio_ponderado: custoMedioPonderado(params.historicoCompras, custoReposicao),
    margem_real_final: margemRealFinal,
    motivo_decisao: motivoDecisao,
    alertas,
    decisao
  };
}

// ---------------------------------------------------------------------------
// Persistência (SQLite)
// ---------------------------------------------------------------------------

/**
 * Garante as tabelas do motor assimétrico no banco informado.
 * product_price_cost_history já existe no ERP; aqui só é garantida
 * (CREATE TABLE IF NOT EXISTS com o mesmo schema).
 */
function garantirTabelasPrecificacaoAssimetrica(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_pricing_state (
      produto_id TEXT PRIMARY KEY,
      nome TEXT,
      curva_abc TEXT NOT NULL DEFAULT 'C',
      custo_reposicao REAL NOT NULL DEFAULT 0,
      custo_referencia_atual REAL NOT NULL DEFAULT 0,
      historico_compras_json TEXT NOT NULL DEFAULT '[]',
      sequencia_quedas INTEGER NOT NULL DEFAULT 0,
      margem_alvo REAL,
      margem_minima REAL,
      taxas_variaveis REAL NOT NULL DEFAULT 0.08,
      teto_preco REAL NOT NULL DEFAULT 0,
      atualizado_em TEXT
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_price_cost_history (
      id TEXT PRIMARY KEY,
      product_code TEXT NOT NULL,
      barcode TEXT,
      product_name TEXT NOT NULL,
      cost_price_before REAL NOT NULL DEFAULT 0,
      cost_price_new REAL NOT NULL DEFAULT 0,
      cost_variation_pct REAL NOT NULL DEFAULT 0,
      sale_price_before REAL NOT NULL DEFAULT 0,
      sale_price_new REAL NOT NULL DEFAULT 0,
      trigger_type TEXT NOT NULL DEFAULT 'MANUAL',
      invoice_id TEXT,
      applied_to_digifarma INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_pricing_state_curva
      ON product_pricing_state (curva_abc);
  `);
}

/**
 * Lê as margens ABC configuradas em pricing_rules (coluna margens_abc_json).
 * Sem a coluna, sem a linha 'default' ou com JSON inválido, usa o padrão.
 * Retorna { alvo: { A, B, C }, minima: { A, B, C } }.
 */
function obterMargensAbc(db) {
  const padrao = {
    alvo: { ...MARGEM_ALVO_PADRAO },
    minima: { ...MARGEM_MINIMA_PADRAO }
  };
  try {
    const row = db.prepare(
      'SELECT margens_abc_json FROM pricing_rules WHERE id = ?'
    ).get('default');
    if (!row || !row.margens_abc_json) return padrao;
    const configurado = JSON.parse(row.margens_abc_json);
    for (const curva of ['A', 'B', 'C']) {
      if (configurado.alvo && Number.isFinite(Number(configurado.alvo[curva]))) {
        padrao.alvo[curva] = Number(configurado.alvo[curva]);
      }
      if (configurado.minima && Number.isFinite(Number(configurado.minima[curva]))) {
        padrao.minima[curva] = Number(configurado.minima[curva]);
      }
    }
  } catch (err) {
    // pricing_rules ausente ou sem a coluna: usa o padrão.
  }
  return padrao;
}

/**
 * Carrega o estado de precificação de um produto. Retorna null se não existir.
 * O histórico de compras vem desserializado em `historico_compras`.
 */
function carregarEstadoProduto(db, produtoId) {
  garantirTabelasPrecificacaoAssimetrica(db);
  const row = db.prepare(
    'SELECT * FROM product_pricing_state WHERE produto_id = ?'
  ).get(String(produtoId));
  if (!row) return null;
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
    margem_minima: row.margem_minima !== undefined && row.margem_minima !== null
      ? Number(row.margem_minima)
      : null,
    taxas_variaveis: Number(row.taxas_variaveis) || TAXAS_VARIAVEIS_PADRAO,
    teto_preco: Number(row.teto_preco) || 0,
    atualizado_em: row.atualizado_em
  };
}

/**
 * Grava (INSERT OR REPLACE) o estado de precificação de um produto.
 */
function salvarEstadoProduto(db, estado) {
  garantirTabelasPrecificacaoAssimetrica(db);
  db.prepare(`
    INSERT OR REPLACE INTO product_pricing_state (
      produto_id, nome, curva_abc, custo_reposicao, custo_referencia_atual,
      historico_compras_json, sequencia_quedas, margem_alvo, margem_minima,
      taxas_variaveis, teto_preco, atualizado_em
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
  `).run(
    String(estado.produto_id),
    estado.nome || null,
    normalizarCurvaAbc(estado.curva_abc),
    Number(estado.custo_reposicao) || 0,
    Number(estado.custo_referencia_atual) || 0,
    JSON.stringify(Array.isArray(estado.historico_compras) ? estado.historico_compras.slice(-MAX_HISTORICO_COMPRAS) : []),
    Number(estado.sequencia_quedas) || 0,
    estado.margem_alvo !== undefined && estado.margem_alvo !== null ? Number(estado.margem_alvo) : null,
    estado.margem_minima !== undefined && estado.margem_minima !== null ? Number(estado.margem_minima) : null,
    Number(estado.taxas_variaveis) || TAXAS_VARIAVEIS_PADRAO,
    Number(estado.teto_preco) || 0
  );
}

/**
 * Aplica o motor ao estado carregado (ou a um estado novo) e persiste o resultado.
 * Não registra compra no histórico — use processarNovaCompra quando houver compra.
 */
function aplicarMotorAoEstado(db, estado, opcoes = {}) {
  const margens = obterMargensAbc(db);
  const curva = normalizarCurvaAbc(estado.curva_abc);
  const resultado = calcularPrecoAssimetrico({
    custoReposicao: estado.custo_reposicao,
    // Produto sem estado anterior: referência 0 para o motor decidir NOVO_PRODUTO.
    custoReferenciaAtual: opcoes.produtoNovo ? 0 : estado.custo_referencia_atual,
    sequenciaQuedas: estado.sequencia_quedas,
    curvaAbc: curva,
    margemAlvo: opcoes.margemAlvo !== undefined && opcoes.margemAlvo !== null
      ? opcoes.margemAlvo
      : (estado.margem_alvo !== null && estado.margem_alvo !== undefined ? estado.margem_alvo : margens.alvo[curva]),
    margemMinima: opcoes.margemMinima !== undefined && opcoes.margemMinima !== null
      ? opcoes.margemMinima
      : (estado.margem_minima !== null && estado.margem_minima !== undefined ? estado.margem_minima : margens.minima[curva]),
    taxasVariaveis: opcoes.taxasVariaveis !== undefined && opcoes.taxasVariaveis !== null
      ? opcoes.taxasVariaveis
      : estado.taxas_variaveis,
    tetoPreco: opcoes.tetoPreco !== undefined && opcoes.tetoPreco !== null
      ? opcoes.tetoPreco
      : estado.teto_preco,
    respeitarDegrauNoTeto: Boolean(opcoes.respeitarDegrauNoTeto),
    historicoCompras: estado.historico_compras
  });

  const novoEstado = {
    ...estado,
    curva_abc: curva,
    custo_referencia_atual: resultado.novo_custo_ref,
    sequencia_quedas: resultado.sequencia_quedas
  };
  salvarEstadoProduto(db, novoEstado);
  return { ...resultado, estado: novoEstado };
}

/**
 * Reavalia o preço de um produto com o custo atual, sem registrar compra.
 * Usado pelo motor de precificação em lote (pricing-engine.service.js).
 * Cria o estado na primeira avaliação (referência inicial = custo atual).
 */
function avaliarPreco(db, opcoes = {}) {
  garantirTabelasPrecificacaoAssimetrica(db);
  const produtoId = String(opcoes.produtoId);
  const custoReposicao = Number(opcoes.custoReposicao);
  if (!Number.isFinite(custoReposicao) || custoReposicao <= 0) {
    throw new Error('[Precificação assimétrica] avaliarPreco: custoReposicao inválido.');
  }
  let estado = carregarEstadoProduto(db, produtoId);
  const produtoNovo = !estado;
  if (!estado) {
    estado = {
      produto_id: produtoId,
      nome: opcoes.nome || null,
      curva_abc: normalizarCurvaAbc(opcoes.curvaAbc),
      custo_reposicao: custoReposicao,
      custo_referencia_atual: custoReposicao,
      historico_compras: [],
      sequencia_quedas: 0,
      margem_alvo: null,
      margem_minima: null,
      taxas_variaveis: opcoes.taxasVariaveis !== undefined && opcoes.taxasVariaveis !== null
        ? Number(opcoes.taxasVariaveis)
        : TAXAS_VARIAVEIS_PADRAO,
      teto_preco: Number(opcoes.tetoPreco) || 0
    };
  } else {
    estado.nome = opcoes.nome || estado.nome;
    estado.curva_abc = normalizarCurvaAbc(opcoes.curvaAbc || estado.curva_abc);
    estado.custo_reposicao = custoReposicao;
    if (opcoes.taxasVariaveis !== undefined && opcoes.taxasVariaveis !== null) {
      estado.taxas_variaveis = Number(opcoes.taxasVariaveis);
    }
    if (opcoes.tetoPreco !== undefined && opcoes.tetoPreco !== null) {
      estado.teto_preco = Number(opcoes.tetoPreco);
    }
  }
  return aplicarMotorAoEstado(db, estado, { ...opcoes, produtoNovo });
}

/**
 * Processa uma compra nova: registra no histórico (últimas 5), atualiza o custo
 * de reposição, aplica o motor assimétrico e persiste o estado.
 * Usado na confirmação da importação de NF-e de entrada.
 * NÃO grava em product_price_cost_history (a confirmação da NF-e já registra o
 * evento de repasse lá quando o preço é aplicado).
 */
function processarNovaCompra(db, opcoes = {}) {
  garantirTabelasPrecificacaoAssimetrica(db);
  const produtoId = String(opcoes.produtoId);
  const custoUnitarioLiquido = Number(opcoes.custoUnitarioLiquido);
  if (!Number.isFinite(custoUnitarioLiquido) || custoUnitarioLiquido <= 0) {
    throw new Error('[Precificação assimétrica] processarNovaCompra: custoUnitarioLiquido inválido.');
  }
  let estado = carregarEstadoProduto(db, produtoId);
  const produtoNovo = !estado;
  if (!estado) {
    estado = {
      produto_id: produtoId,
      nome: opcoes.nome || null,
      curva_abc: normalizarCurvaAbc(opcoes.curvaAbc),
      custo_reposicao: custoUnitarioLiquido,
      custo_referencia_atual: custoUnitarioLiquido,
      historico_compras: [],
      sequencia_quedas: 0,
      margem_alvo: null,
      margem_minima: null,
      taxas_variaveis: opcoes.taxasVariaveis !== undefined && opcoes.taxasVariaveis !== null
        ? Number(opcoes.taxasVariaveis)
        : TAXAS_VARIAVEIS_PADRAO,
      teto_preco: Number(opcoes.tetoPreco) || 0
    };
  } else {
    estado.nome = opcoes.nome || estado.nome;
    estado.curva_abc = normalizarCurvaAbc(opcoes.curvaAbc || estado.curva_abc);
    if (opcoes.taxasVariaveis !== undefined && opcoes.taxasVariaveis !== null) {
      estado.taxas_variaveis = Number(opcoes.taxasVariaveis);
    }
    if (opcoes.tetoPreco !== undefined && opcoes.tetoPreco !== null) {
      estado.teto_preco = Number(opcoes.tetoPreco);
    }
  }

  const historico = Array.isArray(estado.historico_compras) ? [...estado.historico_compras] : [];
  historico.push({
    data: opcoes.data || new Date().toISOString().slice(0, 10),
    quantidade: Number(opcoes.quantidade) || 0,
    custo_unitario_liquido: custoUnitarioLiquido
  });
  estado.historico_compras = historico.slice(-MAX_HISTORICO_COMPRAS);
  estado.custo_reposicao = custoUnitarioLiquido;

  return aplicarMotorAoEstado(db, estado, { ...opcoes, produtoNovo });
}

module.exports = {
  MARGEM_ALVO_PADRAO,
  MARGEM_MINIMA_PADRAO,
  TAXAS_VARIAVEIS_PADRAO,
  LIMITE_ALTA,
  LIMITE_QUEDA,
  MAX_HISTORICO_COMPRAS,
  normalizarCurvaAbc,
  arredondarPrecoCima,
  maiorDegrauAte,
  custoMedioPonderado,
  calcularPrecoAssimetrico,
  garantirTabelasPrecificacaoAssimetrica,
  obterMargensAbc,
  carregarEstadoProduto,
  salvarEstadoProduto,
  avaliarPreco,
  processarNovaCompra
};
