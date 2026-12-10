/**
 * ================================================================================
 * Belinha — Trava Regulatória de Farmácia para o iFood Direto (Fase 3)
 * ================================================================================
 *
 * Issue #23 — iFood Direto (Fase 3): Trava Regulatória de Farmácia, Regra de
 * Preço iFood e Delta Sync.
 *
 * Este serviço é PURO: não toca em banco nem em rede. Recebe um produto
 * (cadastro/cache) e decide se ele pode ser ofertado no iFood.
 *
 * Regra FAIL-CLOSED: na dúvida, bloqueia. Um medicamento controlado,
 * antimicrobiano com retenção de receita ou sem EAN/preço válido NUNCA chega
 * ao catálogo do iFood por engano — o bloqueio é o padrão, a liberação é a
 * exceção explícita.
 *
 * Bloqueios (nesta ordem de checagem):
 *   1. EAN inválido — exige EAN-8 ou EAN-13 válido (dígito verificador GS1).
 *   2. Preço inválido — preço de venda vigente <= 0 ou ausente.
 *   3. Flags cadastrais — controlado / Portaria 344 / psicotrópico /
 *      entorpecente / tarja preta / antimicrobiano / retenção de receita.
 *   4. Lista auditável de palavras-chave/grupos — aplicada sobre descrição,
 *      apresentação, grupo e categoria do produto. A lista é versionada aqui
 *      para poder ser revisada em PR; o cadastro (Fase 1) pode complementar
 *      com flags, mas nunca afrouxa esta lista.
 *
 * O que NÃO é bloqueado por este filtro (decisão documentada, conforme a
 * Issue #23): tarja vermelha SEM retenção de receita (ex.: anti-hipertensivos
 * de uso contínuo) e produtos isentos de prescrição (MIP). A flag
 * `exige_receita` sozinha também não bloqueia — só `retencao_receita`.
 *
 * Limitação conhecida (Fase 1 ainda não está na main): o cache
 * `compras_estoque_cache` não tem colunas de tarja/flags, então, até o
 * cadastro da Fase 1 existir, a checagem por palavras-chave sobre
 * descrição/apresentação é o mecanismo principal. Produtos sem descrição
 * e sem flags passam pela lista sem bater em nada — a trava por flags passa
 * a valer integralmente quando a Fase 1 popular o cadastro.
 *
 * Antimicrobianos tópicos isentos (ex.: neomicina, bacitracina, polimixina
 * em pomadas) ficam FORA da lista de propósito: são isentos de retenção no
 * Brasil. Se o cadastro marcá-los como antimicrobiano, a flag bloqueia.
 */
'use strict';

// Lista auditável — medicamentos controlados (Portaria 344/Anvisa), tarja
// preta, psicotrópicos e entorpecentes. Textos normalizados (minúsculos,
// sem acento) para comparar com a descrição normalizada do produto.
const PALAVRAS_CHAVE_CONTROLADOS = Object.freeze([
  // Benzodiazepínicos e hipnóticos
  'clonazepam', 'diazepam', 'alprazolam', 'lorazepam', 'midazolam',
  'bromazepam', 'nitrazepam', 'flunitrazepam', 'zolpidem', 'zopiclona',
  'eszopiclona', 'rivotril', 'lexotan', 'frontal', 'valium', 'dalmadorm',
  'halcion', 'stilnox', 'patsy', 'dormire',
  // Opioides / entorpecentes
  'tramadol', 'codeina', 'morfina', 'oxicodona', 'oximorfona', 'fentanil',
  'fentanyl', 'metadona', 'petidina', 'buprenorfina', 'nalbufina',
  'hidromorfona', 'tapentadol', 'oximorfona',
  // Estimulantes / anorexígenos
  'metilfenidato', 'ritalina', 'concerta', 'anfetamina', 'lisdexanfetamina',
  'vyvanse', 'sibutramina', 'femproporex', 'anfepramona', 'mazindol',
  // Antidepressivos, antipsicóticos e estabilizadores (lista C1)
  'fluoxetina', 'sertralina', 'paroxetina', 'citalopram', 'escitalopram',
  'venlafaxina', 'duloxetina', 'amitriptilina', 'nortriptilina', 'imipramina',
  'clomipramina', 'mirtazapina', 'bupropiona', 'trazodona', 'quetiapina',
  'olanzapina', 'risperidona', 'haloperidol', 'clorpromazina', 'litio',
  'carbonato de litio', 'carbamazepina', 'acido valproico', 'valproato',
  'lamotrigina', 'topiramato', 'fenitoina', 'fenobarbital', 'gardenal',
  'pregabalina', 'gabapentina', 'lacosamida', 'levetiracetam',
  // Outros controlados
  'misoprostol', 'cytotec', 'cannabis', 'canabidiol', 'tetrahidrocanabinol',
  // Grupos / tarjas (texto livre do cadastro)
  'psicotropico', 'entorpecente', 'tarja preta', 'controlado',
  'portaria 344', 'lista c1', 'lista b1', 'lista a1', 'lista a2',
  'lista a3', 'lista b2'
]);

// Lista auditável — antimicrobianos sistêmicos com retenção de receita.
// (Tópicos isentos — neomicina, bacitracina, polimixina — ficam fora.)
const PALAVRAS_CHAVE_ANTIMICROBIANOS = Object.freeze([
  'amoxicilina', 'ampicilina', 'azitromicina', 'claritromicina',
  'eritromicina', 'ciprofloxacino', 'levofloxacino', 'norfloxacino',
  'ofloxacino', 'moxifloxacino', 'cefalexina', 'cefazolina', 'ceftriaxona',
  'cefuroxima', 'doxiciclina', 'tetraciclina', 'minociclina',
  'clindamicina', 'metronidazol', 'sulfametoxazol', 'trimetoprima',
  'bactrim', 'vancomicina', 'gentamicina', 'amicacina', 'tobramicina',
  'penicilina', 'benzilpenicilina', 'oxacilina', 'meropenem', 'imipenem',
  'linezolida', 'nitrofurantoina', 'fosfomicina', 'cloranfenicol',
  'rifampicina', 'isoniazida', 'etambutol', 'pirazinamida',
  'antimicrobiano', 'antibiotico'
]);

const MOTIVOS_BLOQUEIO = Object.freeze({
  EAN_INVALIDO: 'EAN_INVALIDO',
  PRECO_INVALIDO: 'PRECO_INVALIDO',
  MEDICAMENTO_CONTROLADO: 'MEDICAMENTO_CONTROLADO',
  TARJA_PRETA: 'TARJA_PRETA',
  ANTIMICROBIANO_RETENCAO_RECEITA: 'ANTIMICROBIANO_RETENCAO_RECEITA',
  RETENCAO_DE_RECEITA: 'RETENCAO_DE_RECEITA'
});

/**
 * Normaliza texto para comparação: minúsculas, sem acento, espaços simples.
 */
function normalizarTexto(valor) {
  return String(valor || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Dígito verificador GS1 do EAN (módulo 10). Recebe os dígitos SEM o
 * verificador e devolve o dígito esperado.
 */
function digitoVerificadorEan(eanSemDigito) {
  const digitos = String(eanSemDigito).split('').reverse();
  let soma = 0;
  for (let i = 0; i < digitos.length; i++) {
    const d = Number(digitos[i]);
    if (!Number.isFinite(d)) return -1;
    soma += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (soma % 10)) % 10;
}

/**
 * EAN-8 ou EAN-13 válido (só dígitos, tamanho certo, dígito verificador GS1).
 * Aceita espaços/hífens ao redor, que são removidos antes da checagem.
 */
function validarEan(ean) {
  if (typeof ean !== 'string' && typeof ean !== 'number') return false;
  const limpo = String(ean).replace(/[\s-]/g, '');
  if (!/^\d+$/.test(limpo)) return false;
  if (limpo.length !== 8 && limpo.length !== 13) return false;
  return digitoVerificadorEan(limpo.slice(0, -1)) === Number(limpo[limpo.length - 1]);
}

/**
 * Verdadeiro quando o valor representa "sim" (boolean, 1, '1', 'sim', 'true').
 */
function eVerdadeiro(valor) {
  if (valor === true || valor === 1) return true;
  if (typeof valor === 'string') {
    const normalizado = normalizarTexto(valor);
    return normalizado === '1' || normalizado === 'sim' || normalizado === 'true' || normalizado === 's';
  }
  return false;
}

/**
 * Procura a primeira palavra-chave da lista presente no texto normalizado.
 * Devolve a palavra encontrada ou null.
 */
function encontrarPalavraChave(textoNormalizado, lista) {
  for (const palavra of lista) {
    if (textoNormalizado.includes(palavra)) return palavra;
  }
  return null;
}

/**
 * Avalia se um produto pode ser ofertado no iFood.
 *
 * Entrada (produto): objeto com pelo menos
 *   - ean: string (EAN-8 ou EAN-13)
 *   - descricao / nome / apresentacao / grupo / categoria: texto livre
 *   - preco_venda_vigente | preco_venda | preco: número
 *   - flags opcionais do cadastro: controlado, portaria344, psicotropico,
 *     entorpecente, tarja ('PRETA' | 'VERMELHA' | ...), antimicrobiano,
 *     retencao_receita, exige_receita
 *
 * Saída: { elegivel: boolean, motivo_bloqueio: string | null }
 * `motivo_bloqueio` usa os códigos de MOTIVOS_BLOQUEIO (auditável em log).
 */
function avaliarElegibilidadeIfood(produto) {
  const item = produto || {};

  // 1. EAN válido (EAN-8 ou EAN-13 com dígito verificador GS1).
  if (!validarEan(item.ean)) {
    return { elegivel: false, motivo_bloqueio: MOTIVOS_BLOQUEIO.EAN_INVALIDO };
  }

  // 2. Preço de venda vigente > 0.
  const preco = Number(
    item.preco_venda_vigente ?? item.preco_venda ?? item.preco
  );
  if (!Number.isFinite(preco) || preco <= 0) {
    return { elegivel: false, motivo_bloqueio: MOTIVOS_BLOQUEIO.PRECO_INVALIDO };
  }

  // 3. Flags cadastrais (quando o cadastro as informa, elas mandam).
  if (
    eVerdadeiro(item.controlado) ||
    eVerdadeiro(item.portaria344) ||
    eVerdadeiro(item.psicotropico) ||
    eVerdadeiro(item.entorpecente)
  ) {
    return { elegivel: false, motivo_bloqueio: MOTIVOS_BLOQUEIO.MEDICAMENTO_CONTROLADO };
  }
  if (normalizarTexto(item.tarja) === 'preta') {
    return { elegivel: false, motivo_bloqueio: MOTIVOS_BLOQUEIO.TARJA_PRETA };
  }
  if (eVerdadeiro(item.antimicrobiano)) {
    return { elegivel: false, motivo_bloqueio: MOTIVOS_BLOQUEIO.ANTIMICROBIANO_RETENCAO_RECEITA };
  }
  if (eVerdadeiro(item.retencao_receita)) {
    return { elegivel: false, motivo_bloqueio: MOTIVOS_BLOQUEIO.RETENCAO_DE_RECEITA };
  }

  // 4. Lista auditável de palavras-chave sobre o texto do produto.
  const texto = normalizarTexto(
    [item.descricao, item.nome, item.apresentacao, item.grupo, item.categoria]
      .filter(Boolean)
      .join(' ')
  );
  if (texto) {
    if (encontrarPalavraChave(texto, PALAVRAS_CHAVE_CONTROLADOS)) {
      return { elegivel: false, motivo_bloqueio: MOTIVOS_BLOQUEIO.MEDICAMENTO_CONTROLADO };
    }
    if (encontrarPalavraChave(texto, PALAVRAS_CHAVE_ANTIMICROBIANOS)) {
      return { elegivel: false, motivo_bloqueio: MOTIVOS_BLOQUEIO.ANTIMICROBIANO_RETENCAO_RECEITA };
    }
  }

  return { elegivel: true, motivo_bloqueio: null };
}

/**
 * Separa uma lista de produtos em elegíveis e bloqueados (com motivo).
 * Não altera a lista de entrada.
 */
function filtrarProdutosElegiveis(produtos) {
  const elegiveis = [];
  const bloqueados = [];
  for (const produto of produtos || []) {
    const avaliacao = avaliarElegibilidadeIfood(produto);
    if (avaliacao.elegivel) {
      elegiveis.push(produto);
    } else {
      bloqueados.push({ produto, motivo_bloqueio: avaliacao.motivo_bloqueio });
    }
  }
  return { elegiveis, bloqueados };
}

module.exports = {
  PALAVRAS_CHAVE_CONTROLADOS,
  PALAVRAS_CHAVE_ANTIMICROBIANOS,
  MOTIVOS_BLOQUEIO,
  normalizarTexto,
  digitoVerificadorEan,
  validarEan,
  avaliarElegibilidadeIfood,
  filtrarProdutosElegiveis
};
