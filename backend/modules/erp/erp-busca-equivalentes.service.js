/**
 * Belinha ERP - Busca principal do PDV com equivalentes (Issue #49)
 *
 * Motor 100% local (ZERO IA) sobre o SQLite da farmácia:
 *  - products (catálogo, estoque, preços, giro)
 *  - compras_grupos_equivalentes / compras_produtos_equivalentes
 *    (grupos de equivalência já minerados: grupo_id <-> produto_id/ean)
 *  - product_posologies (active_ingredient / brand_synonyms)
 *  - medication_brand_aliases (cache local marca -> princípio ativo,
 *    populado apenas pelo fallback manual de IA, uma única vez por termo)
 *
 * A IA NUNCA é chamada pela busca local. Ela só entra em
 * descobrirPrincipioAtivoComIA(), acionada explicitamente pelo operador
 * (botão "Descobrir princípio ativo (IA)") quando a busca local não
 * encontra princípio ativo/equivalentes; o resultado é salvo no cache
 * local para nunca repetir a chamada para o mesmo termo.
 *
 * O banco real só é aberto sob demanda (deps.db injetável em testes),
 * seguindo o padrão de erp-products.service.js.
 */

const crypto = require('crypto');
const { enrichProduct } = require('./erp-products.service');

function resolveDb(deps = {}) {
  return deps.db || require('./erp-database').db;
}

// ---------------------------------------------------------------------------
// Normalização e similaridade (fuzzy local)
// ---------------------------------------------------------------------------

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    const cur = [i];
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1)
      );
    }
    prev = cur;
  }
  return prev[t.length];
}

function bigramDice(a, b) {
  const s = String(a || '').replace(/\s+/g, '');
  const t = String(b || '').replace(/\s+/g, '');
  if (!s || !t) return 0;
  if (s === t) return 1;
  if (s.length < 2 || t.length < 2) return s === t ? 1 : 0;
  const bigrams = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const bg = s.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < t.length - 1; i++) {
    const bg = t.slice(i, i + 2);
    const count = bigrams.get(bg) || 0;
    if (count > 0) {
      hits++;
      bigrams.set(bg, count - 1);
    }
  }
  return (2 * hits) / (s.length - 1 + t.length - 1);
}

/** Similaridade 0..1 entre dois tokens já normalizados. */
function tokenSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length >= 3 && b.startsWith(a)) return 0.92;
  if (b.length >= 3 && a.startsWith(b)) return 0.9;
  if (a.length >= 4 && b.includes(a)) return 0.88;
  if (b.length >= 4 && a.includes(b)) return 0.86;
  const levSim = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  return Math.max(levSim, bigramDice(a, b));
}

/**
 * Pontua a correspondência da consulta (normalizada) com um texto candidato
 * (nome do produto, princípio ativo, sinônimos...). 0..1.
 * Tolerante a erro de digitação: "NOGALVINA" x "NOVALGINA" ~= 0.78.
 */
function matchScore(queryNorm, candidateText) {
  const q = normalizeText(queryNorm);
  const c = normalizeText(candidateText);
  if (!q || !c) return 0;
  if (c === q) return 1;
  if (c.startsWith(q)) return 0.97;
  if (q.length >= 3 && c.includes(q)) return 0.94;

  const qTokens = q.split(' ').filter(Boolean);
  const cTokens = c.split(' ').filter(Boolean);
  if (!qTokens.length || !cTokens.length) return 0;

  // Cada token da consulta procura seu melhor par no candidato.
  let sum = 0;
  for (const qt of qTokens) {
    let best = 0;
    for (const ct of cTokens) {
      // Poda barata: tokens muito diferentes em tamanho não são o mesmo termo.
      if (Math.abs(qt.length - ct.length) > Math.max(3, Math.ceil(qt.length * 0.6))) continue;
      const sim = tokenSimilarity(qt, ct);
      if (sim > best) best = sim;
      if (best === 1) break;
    }
    sum += best;
  }
  const tokenScore = sum / qTokens.length;
  // Consulta de um token só também pode casar com o texto inteiro colado
  // (ex.: "dipirona500" ou nome composto sem espaço).
  const wholeScore = qTokens.length === 1 ? tokenSimilarity(q, c.replace(/\s+/g, '')) : 0;
  return Math.max(tokenScore, wholeScore);
}

const FUZZY_THRESHOLD = 0.62;

// ---------------------------------------------------------------------------
// Classificação Referência / Genérico / Similar / Outro
// ---------------------------------------------------------------------------

// Categorias do Digifarma (mesmas de compras-equivalentes.service.js).
const CATEGORIA_REFERENCIA = 1;
const CATEGORIA_SIMILAR = 2;
const CATEGORIA_PERFUMARIA = 5;
const CATEGORIA_GENERICO = 7;

// Marcas de referência mais comuns no balcão -> princípio ativo (DCB).
// Subconjunto local e determinístico (sem IA); os grupos de equivalência e
// as posologias continuam sendo a fonte principal de expansão.
const MARCAS_REFERENCIA = {
  NOVALGINA: 'DIPIRONA',
  ANADOR: 'DIPIRONA',
  TYLENOL: 'PARACETAMOL',
  ADVIL: 'IBUPROFENO',
  ALIVIUM: 'IBUPROFENO',
  BUSCOPAN: 'ESCOPOLAMINA',
  LUFTAL: 'SIMETICONA',
  PLASIL: 'METOCLOPRAMIDA',
  DRAMIN: 'DIMENIDRINATO',
  VONAU: 'ONDANSETRONA',
  ALLEGRA: 'FEXOFENADINA',
  CLARITIN: 'LORATADINA',
  DESALEX: 'DESLORATADINA',
  ZITROMAX: 'AZITROMICINA',
  LOSEC: 'OMEPRAZOL',
  NEXIUM: 'ESOMEPRAZOL',
  PANTOCAL: 'PANTOPRAZOL',
  GLIFAGE: 'METFORMINA',
  FORXIGA: 'DAPAGLIFLOZINA',
  JARDIANCE: 'EMPAGLIFLOZINA',
  CRESTOR: 'ROSUVASTATINA',
  LIPITOR: 'ATORVASTATINA',
  ARADOIS: 'LOSARTANA',
  COZAAR: 'LOSARTANA',
  DIOVAN: 'VALSARTANA',
  SELOZOK: 'METOPROLOL',
  PLAVIX: 'CLOPIDOGREL',
  ELIQUIS: 'APIXABANA',
  XARELTO: 'RIVAROXABANA',
  DAFLON: 'DIOSMINA + HESPERIDINA',
  RIVOTRIL: 'CLONAZEPAM',
  FRONTAL: 'ALPRAZOLAM',
  LEXOTAN: 'BROMAZEPAM',
  VALIUM: 'DIAZEPAM',
  STILNOX: 'ZOLPIDEM',
  PROZAC: 'FLUOXETINA',
  ZOLOFT: 'SERTRALINA',
  LEXAPRO: 'ESCITALOPRAM',
  LYRICA: 'PREGABALINA',
  NEURONTIN: 'GABAPENTINA',
  AEROLIN: 'SALBUTAMOL',
  FLORATIL: 'SACCHAROMYCES BOULARDII',
  CATAFLAM: 'DICLOFENACO POTASSICO',
  VOLTAREN: 'DICLOFENACO SODICO',
  NIMESULIDA: null // DCB, não marca: tratado pela regra do nome = princípio
};
delete MARCAS_REFERENCIA.NIMESULIDA;

const MED_CLASS_LABELS = {
  REFERENCIA: 'Referência',
  GENERICO: 'Genérico',
  SIMILAR: 'Similar',
  OUTRO: 'Outro'
};

/**
 * Classifica o produto em REFERENCIA | GENERICO | SIMILAR | OUTRO.
 * Prioridade: categoria do Digifarma (category_id) quando conhecida;
 * senão heurística consistente sobre o nome (GEN/GENERICO, nome = DCB,
 * marca de referência conhecida, demais medicamentos do grupo = similar).
 */
function classifyMedClass(product, principioAtivo = '') {
  const categoryId = Number(product?.category_id);
  if (categoryId === CATEGORIA_REFERENCIA) return 'REFERENCIA';
  if (categoryId === CATEGORIA_SIMILAR) return 'SIMILAR';
  if (categoryId === CATEGORIA_GENERICO) return 'GENERICO';
  if (categoryId === CATEGORIA_PERFUMARIA) return 'OUTRO';

  const nameNorm = normalizeText(product?.name || product?.descricao || '');
  if (!nameNorm) return 'OUTRO';
  if (/\b(GEN|GENE|GENERI|GENERICO)\b/.test(nameNorm) || /\[G\]|\(G\b/.test(String(product?.name || ''))) {
    return 'GENERICO';
  }
  const firstToken = nameNorm.split(' ')[0];
  if (MARCAS_REFERENCIA[firstToken]) return 'REFERENCIA';

  const principioNorm = normalizeText(principioAtivo);
  if (principioNorm) {
    const principioTokens = principioNorm.split(' ').filter(t => t.length >= 3 && t !== '+');
    // Genérico é vendido pelo nome da DCB: o nome começa pelo princípio ativo.
    if (principioTokens.length && nameNorm.startsWith(principioTokens.join(' '))) {
      return 'GENERICO';
    }
    if (principioTokens.length && principioTokens.every(t => nameNorm.includes(t))) {
      return 'GENERICO';
    }
    // Tem princípio ativo conhecido e marca própria: similar.
    return 'SIMILAR';
  }
  return 'OUTRO';
}

// ---------------------------------------------------------------------------
// Infra de schema (degrada graciosamente se uma tabela ainda não existe)
// ---------------------------------------------------------------------------

function tableExists(db, table) {
  try {
    return Boolean(db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
    ).get(table));
  } catch (_) {
    return false;
  }
}

function tableColumns(db, table) {
  try {
    return db.pragma(`table_info(${table})`).map(c => c.name);
  } catch (_) {
    return [];
  }
}

function ensureAliasTable(db) {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS medication_brand_aliases (
      alias_normalized TEXT PRIMARY KEY,
      alias_original TEXT NOT NULL,
      principio_ativo TEXT NOT NULL,
      principio_normalized TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'AI',
      ai_model TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    )
  `).run();
}

function principioTokens(principioNorm) {
  return String(principioNorm || '')
    .split(' ')
    .filter(t => t.length >= 3 && t !== '+');
}

/** O texto normalizado contém todos os tokens significativos do princípio? */
function containsPrincipio(textNorm, principioNorm) {
  const tokens = principioTokens(principioNorm);
  if (!tokens.length || !textNorm) return false;
  return tokens.every(t => textNorm.includes(t));
}

// ---------------------------------------------------------------------------
// Busca local com equivalentes (zero IA)
// ---------------------------------------------------------------------------

function loadProducts(db) {
  const cols = tableColumns(db, 'products');
  const pick = (col, fallback) => (cols.includes(col) ? `p.${col}` : fallback);
  const hasCache = tableExists(db, 'compras_estoque_cache');
  const vendas30d = hasCache && cols.includes('vendas_30d')
    ? 'COALESCE(c.vendas_30d, p.vendas_30d, 0)'
    : pick('vendas_30d', '0');
  const join = hasCache
    ? "LEFT JOIN compras_estoque_cache c ON (c.ean = p.barcode AND c.ean IS NOT NULL AND c.ean != '')"
    : '';
  return db.prepare(`
    SELECT
      p.code,
      ${pick('barcode', "''")} AS barcode,
      p.name,
      ${pick('presentation', "''")} AS presentation,
      ${pick('category_id', 'NULL')} AS category_id,
      ${pick('sale_price', '0')} AS sale_price,
      ${pick('promo_price', '0')} AS promo_price,
      ${pick('crediario_price', '0')} AS crediario_price,
      ${pick('promo_vista', "'N'")} AS promo_vista,
      ${pick('promo_convenio', "'N'")} AS promo_convenio,
      ${pick('cost_price', '0')} AS cost_price,
      ${pick('stock_qty', '0')} AS stock_qty,
      ${pick('curve', "'C'")} AS curve,
      ${vendas30d} AS vendas_30d,
      ${pick('vendas_10m', '0')} AS vendas_10m,
      ${pick('psicotropico', "'N'")} AS psicotropico,
      ${pick('antimicrobiano', "'N'")} AS antimicrobiano,
      ${pick('recipe_type', 'NULL')} AS recipe_type,
      ${pick('registro_ms', "''")} AS registro_ms
    FROM products p
    ${join}
    WHERE ${cols.includes('is_active') ? 'p.is_active = 1 AND' : ''} p.code NOT LIKE '%.0'
  `).all();
}

// Grupos/posologias mudam raramente: cache curto por conexão para a barra
// de busca (autocomplete) não reler milhares de linhas a cada tecla.
// Produtos/estoque são sempre lidos frescos.
const equivalenceCache = new WeakMap();
const EQUIVALENCE_CACHE_TTL_MS = 60 * 1000;

function loadEquivalenceData(db) {
  const cached = equivalenceCache.get(db);
  if (cached && Date.now() - cached.at < EQUIVALENCE_CACHE_TTL_MS) return cached;
  const data = { at: Date.now(), ...loadGroups(db), posologies: loadPosologies(db) };
  equivalenceCache.set(db, data);
  return data;
}

function loadGroups(db) {
  if (!tableExists(db, 'compras_grupos_equivalentes')) return { groups: [], members: [] };
  const groups = db.prepare(`
    SELECT id, nome_grupo, principio_ativo, dosagem, forma_farmaceutica
    FROM compras_grupos_equivalentes
  `).all();
  const members = tableExists(db, 'compras_produtos_equivalentes')
    ? db.prepare(`
        SELECT grupo_id, produto_id, ean, descricao, laboratorio
        FROM compras_produtos_equivalentes
      `).all()
    : [];
  return { groups, members };
}

function loadPosologies(db) {
  if (!tableExists(db, 'product_posologies')) return [];
  const cols = tableColumns(db, 'product_posologies');
  const pick = (col) => (cols.includes(col) ? col : `'' AS ${col}`);
  return db.prepare(`
    SELECT product_code, ${pick('barcode')}, product_name,
           ${pick('active_ingredient')}, ${pick('brand_synonyms')}
    FROM product_posologies
    WHERE ${cols.includes('is_medication') ? 'is_medication = 1 AND' : ''}
          TRIM(COALESCE(active_ingredient, '')) != ''
  `).all();
}

function loadAliases(db) {
  ensureAliasTable(db);
  return db.prepare(`
    SELECT alias_normalized, alias_original, principio_ativo, principio_normalized, source
    FROM medication_brand_aliases
  `).all();
}

/**
 * Busca principal do PDV: direta + fuzzy + expansão de equivalentes, tudo
 * no SQLite local. Nunca chama IA (ai_used é sempre false aqui).
 *
 * @returns {{query, principio_ativo, principio_source, can_discover_ai,
 *            ai_used: false, total, counts, data: Array}}
 */
function buscarComEquivalentes({ query = '', limit = 60 } = {}, deps = {}) {
  const db = resolveDb(deps);
  const rawQuery = String(query || '').replace(/[\r\n\t\x00-\x1F\x7F]/g, '').trim();
  const queryNorm = normalizeText(rawQuery);
  const maxLimit = Math.min(120, Math.max(1, parseInt(limit, 10) || 60));
  const empty = {
    query: rawQuery,
    principio_ativo: null,
    principio_source: null,
    can_discover_ai: false,
    ai_used: false,
    total: 0,
    counts: { total: 0, em_estoque: 0, referencia: 0, generico: 0, similar: 0, outro: 0 },
    data: []
  };
  if (!queryNorm) return empty;

  const products = loadProducts(db);
  const { groups, members, posologies } = loadEquivalenceData(db);
  const aliases = loadAliases(db);

  const byCode = new Map();
  const byBarcode = new Map();
  for (const p of products) {
    const code = String(p.code || '').trim().replace(/\.0+$/, '');
    p._code = code;
    p._nameNorm = normalizeText(`${p.name || ''} ${p.presentation || ''}`);
    byCode.set(code, p);
    const barcode = String(p.barcode || '').trim();
    if (barcode) byBarcode.set(barcode, p);
  }

  // --- Sementes: correspondência direta (código/EAN exato ou nome fuzzy) ---
  const isNumeric = /^\d+$/.test(rawQuery.replace(/\s+/g, ''));
  const directScore = new Map(); // code -> score
  for (const p of products) {
    let score = 0;
    if (isNumeric) {
      const digits = rawQuery.replace(/\s+/g, '');
      if (p._code === digits || String(p.barcode || '').trim() === digits) score = 1;
      else if (digits.length >= 4 && (p._code.startsWith(digits) || String(p.barcode || '').startsWith(digits))) score = 0.9;
    } else {
      score = matchScore(queryNorm, p._nameNorm);
    }
    if (score >= FUZZY_THRESHOLD) directScore.set(p._code, score);
  }

  // --- Princípio ativo: votos ponderados das fontes locais ---
  const principioVotes = new Map(); // principioNorm -> {score, display, source}
  const vote = (principioDisplay, score, source) => {
    const norm = normalizeText(principioDisplay);
    if (!norm || norm === 'OUTROS' || score <= 0) return;
    const current = principioVotes.get(norm);
    if (!current || score > current.score) {
      principioVotes.set(norm, { score, display: String(principioDisplay).trim(), source });
    } else if (score === current.score && source !== 'marca-local') {
      current.source = source;
    }
  };

  // Grupos cujo nome/princípio casa com a consulta, ou que contêm uma semente.
  const membersByGroup = new Map();
  const groupsByProduct = new Map(); // code -> [grupo]
  const groupById = new Map(groups.map(g => [String(g.id), g]));
  for (const m of members) {
    const gid = String(m.grupo_id);
    if (!membersByGroup.has(gid)) membersByGroup.set(gid, []);
    membersByGroup.get(gid).push(m);
    const memberProduct = byCode.get(String(m.produto_id)) ||
      (m.ean ? byBarcode.get(String(m.ean).trim()) : null);
    if (memberProduct) {
      if (!groupsByProduct.has(memberProduct._code)) groupsByProduct.set(memberProduct._code, []);
      const group = groupById.get(gid);
      if (group) groupsByProduct.get(memberProduct._code).push(group);
    }
  }

  const matchedGroupIds = new Set();
  for (const g of groups) {
    const score = Math.max(
      matchScore(queryNorm, g.principio_ativo),
      matchScore(queryNorm, g.nome_grupo)
    );
    if (score >= FUZZY_THRESHOLD) {
      matchedGroupIds.add(String(g.id));
      vote(g.principio_ativo, score, 'grupo-equivalentes');
    }
  }
  for (const code of directScore.keys()) {
    for (const g of groupsByProduct.get(code) || []) {
      matchedGroupIds.add(String(g.id));
      vote(g.principio_ativo, directScore.get(code), 'grupo-equivalentes');
    }
  }

  // Posologias: princípio/sinônimos casando com a consulta ou da semente.
  const posologyByCode = new Map();
  for (const pos of posologies) {
    const code = String(pos.product_code || '').trim().replace(/\.0+$/, '');
    if (code) posologyByCode.set(code, pos);
    const score = Math.max(
      matchScore(queryNorm, pos.active_ingredient),
      matchScore(queryNorm, pos.brand_synonyms),
      matchScore(queryNorm, pos.product_name)
    );
    if (score >= FUZZY_THRESHOLD) vote(pos.active_ingredient, score, 'posologia');
  }
  for (const code of directScore.keys()) {
    const pos = posologyByCode.get(code);
    if (pos) vote(pos.active_ingredient, directScore.get(code), 'posologia');
  }

  // Cache local de aliases (marca -> princípio), populado só via IA manual.
  for (const alias of aliases) {
    const score = matchScore(queryNorm, alias.alias_normalized);
    if (score >= 0.85) vote(alias.principio_ativo, score, 'alias-cache');
  }

  // Semente direta de medicamento: marca conhecida no nome ou busca pela
  // própria DCB (ex.: "paracetamol" -> genérico + TYLENOL) também resolve
  // o princípio localmente, mesmo sem grupo/posologia cadastrados.
  if (!isNumeric) {
    for (const code of directScore.keys()) {
      const seed = byCode.get(code);
      if (!seed) continue;
      const firstToken = seed._nameNorm.split(' ')[0];
      if (MARCAS_REFERENCIA[firstToken]) {
        vote(MARCAS_REFERENCIA[firstToken], directScore.get(code), 'marca-local');
      }
      const categoryId = Number(seed.category_id);
      const isMedicationCategory = [CATEGORIA_REFERENCIA, CATEGORIA_SIMILAR, CATEGORIA_GENERICO].includes(categoryId);
      if (isMedicationCategory && queryNorm.length >= 4 && seed._nameNorm.startsWith(queryNorm)) {
        vote(rawQuery, directScore.get(code), 'direto');
      }
    }
  }

  // Marca de referência conhecida (mapa local determinístico).
  if (!isNumeric) {
    for (const [marca, principio] of Object.entries(MARCAS_REFERENCIA)) {
      const score = matchScore(queryNorm, marca);
      if (score >= 0.72) vote(principio, score, 'marca-local');
    }
  }

  let principioNorm = null;
  let principioDisplay = null;
  let principioSource = null;
  for (const [norm, v] of principioVotes.entries()) {
    if (!principioNorm || v.score > principioVotes.get(principioNorm).score) {
      principioNorm = norm;
      principioDisplay = v.display;
      principioSource = v.source;
    }
  }

  // --- Expansão de equivalentes (sem IA) ---
  const equivalentCodes = new Set();
  const groupInfoByCode = new Map();
  const addEquivalent = (product, group) => {
    if (!product) return;
    equivalentCodes.add(product._code);
    if (group && !groupInfoByCode.has(product._code)) {
      groupInfoByCode.set(product._code, {
        grupo_id: String(group.id),
        nome_grupo: group.nome_grupo,
        dosagem: group.dosagem || null,
        forma_farmaceutica: group.forma_farmaceutica || null
      });
    }
  };

  // Todos os membros dos grupos casados e dos grupos do princípio vencedor.
  for (const g of groups) {
    const isMatched = matchedGroupIds.has(String(g.id));
    const samePrincipio = principioNorm && containsPrincipio(normalizeText(g.principio_ativo), principioNorm);
    if (!isMatched && !samePrincipio) continue;
    for (const m of membersByGroup.get(String(g.id)) || []) {
      const memberProduct = byCode.get(String(m.produto_id)) ||
        (m.ean ? byBarcode.get(String(m.ean).trim()) : null);
      addEquivalent(memberProduct, g);
    }
  }

  if (principioNorm) {
    const brandsOfPrincipio = Object.entries(MARCAS_REFERENCIA)
      .filter(([, principio]) => normalizeText(principio) === principioNorm)
      .map(([marca]) => marca);
    for (const p of products) {
      if (containsPrincipio(p._nameNorm, principioNorm)) {
        addEquivalent(p, null);
        continue;
      }
      const firstToken = p._nameNorm.split(' ')[0];
      if (brandsOfPrincipio.includes(firstToken)) {
        addEquivalent(p, null);
        continue;
      }
      const pos = posologyByCode.get(p._code);
      if (pos && containsPrincipio(normalizeText(pos.active_ingredient), principioNorm)) {
        addEquivalent(p, null);
      }
    }
  }

  // --- Monta, classifica e ordena: estoque primeiro, depois
  //     correspondência, giro (vendas_30d) e saldo. ---
  const resultCodes = new Set([...directScore.keys(), ...equivalentCodes]);
  const items = [];
  for (const code of resultCodes) {
    const p = byCode.get(code);
    if (!p) continue;
    const isDirect = directScore.has(code);
    const isEquivalent = equivalentCodes.has(code);
    const pos = posologyByCode.get(code);
    const itemPrincipio = (pos && pos.active_ingredient) ||
      (groupInfoByCode.has(code) ? principioDisplay : null) ||
      (isEquivalent ? principioDisplay : null);
    const medClass = classifyMedClass(p, itemPrincipio || principioDisplay || '');
    const { _code, _nameNorm, ...clean } = p;
    items.push({
      ...clean,
      code: _code,
      med_class: medClass,
      med_class_label: MED_CLASS_LABELS[medClass],
      generic: medClass === 'GENERICO',
      principio_ativo: itemPrincipio || null,
      match_type: isDirect && isEquivalent ? 'direto+equivalente' : isDirect ? 'direto' : 'equivalente',
      match_score: Math.round((directScore.get(code) || 0) * 100) / 100,
      ...(groupInfoByCode.get(code) || {})
    });
  }

  items.sort((a, b) => {
    // Bipagem/código exato sempre no topo, mesmo sem estoque.
    if (isNumeric) {
      const exactA = a.match_score === 1 ? 0 : 1;
      const exactB = b.match_score === 1 ? 0 : 1;
      if (exactA !== exactB) return exactA - exactB;
    }
    const stockA = Number(a.stock_qty) > 0 ? 0 : 1;
    const stockB = Number(b.stock_qty) > 0 ? 0 : 1;
    if (stockA !== stockB) return stockA - stockB;
    if (b.match_score !== a.match_score) return b.match_score - a.match_score;
    const giro = (Number(b.vendas_30d) || 0) - (Number(a.vendas_30d) || 0);
    if (giro !== 0) return giro;
    const saldo = (Number(b.stock_qty) || 0) - (Number(a.stock_qty) || 0);
    if (saldo !== 0) return saldo;
    return String(a.name).localeCompare(String(b.name), 'pt-BR');
  });

  const counts = {
    total: items.length,
    em_estoque: items.filter(i => Number(i.stock_qty) > 0).length,
    referencia: items.filter(i => i.med_class === 'REFERENCIA').length,
    generico: items.filter(i => i.med_class === 'GENERICO').length,
    similar: items.filter(i => i.med_class === 'SIMILAR').length,
    outro: items.filter(i => i.med_class === 'OUTRO').length
  };

  // Reaplica campos de enriquecimento úteis ao PDV (controlado/receita)
  // sem sobrescrever a classificação da busca.
  const enrichedData = items.slice(0, maxLimit).map(item => {
    let extra = {};
    try {
      const enriched = enrichProduct(item, { db });
      extra = {
        is_controlado: enriched.is_controlado,
        recipe_type: enriched.recipe_type,
        recipe_label: enriched.recipe_label,
        tiered_rules: enriched.tiered_rules
      };
    } catch (_) { /* enriquecimento é opcional para a busca */ }
    return { ...item, ...extra };
  });

  return {
    query: rawQuery,
    principio_ativo: principioDisplay,
    principio_source: principioSource,
    // Botão manual de IA só quando o local não resolveu princípio/equivalentes.
    can_discover_ai: !isNumeric && queryNorm.length >= 3 &&
      (items.length === 0 || (!principioNorm && equivalentCodes.size === 0)),
    ai_used: false,
    total: items.length,
    counts,
    data: enrichedData
  };
}

// ---------------------------------------------------------------------------
// Fallback manual de IA (botão explícito) + cache local permanente
// ---------------------------------------------------------------------------

async function defaultAiCaller(prompt, systemPrompt) {
  // Mesmo mecanismo já usado pelo Guia Farmacêutico (posology.service.js):
  // OpenAI -> Gemini via backend/services/ai.service.js, chaves do ambiente.
  const hasOpenAI = Boolean(process.env.OPENAI_API_KEY && !process.env.OPENAI_API_KEY.includes('placeholder'));
  const hasGemini = Boolean(process.env.GEMINI_API_KEY);
  if (!hasOpenAI && !hasGemini) {
    const err = new Error('Nenhum provedor de IA (OpenAI/Gemini) configurado no servidor.');
    err.code = 'AI_UNAVAILABLE';
    throw err;
  }
  const { callAI } = require('../../services/ai.service');
  let lastError = null;
  if (hasOpenAI) {
    try {
      const text = await callAI(prompt, systemPrompt, { provider: 'openai', temperature: 0.1, jsonMode: true, maxTokens: 200 });
      return { text, model: process.env.GPT_MODEL && process.env.GPT_MODEL !== 'gpt-3.5-turbo' ? process.env.GPT_MODEL : 'gpt-4o-mini' };
    } catch (err) {
      lastError = err;
    }
  }
  if (hasGemini) {
    const text = await callAI(prompt, systemPrompt, { provider: 'gemini', temperature: 0.1, jsonMode: true, maxTokens: 200 });
    return { text, model: process.env.GEMINI_MODEL || 'gemini-flash' };
  }
  throw lastError || new Error('Nenhum provedor de IA disponível no momento.');
}

function parseAiJson(rawText) {
  const text = String(rawText || '').trim();
  try {
    return JSON.parse(text);
  } catch (_) {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) return JSON.parse(fenced[1].trim());
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('Não foi possível interpretar a resposta da IA.');
  }
}

/**
 * Descobre o princípio ativo de um termo que a busca local não resolveu.
 * - Se o local já resolve (princípio/equivalentes), NÃO chama IA.
 * - Se já existe alias em cache, NÃO chama IA.
 * - Senão chama a IA UMA vez, salva o mapeamento em
 *   medication_brand_aliases e roda a busca local pelo princípio ativo.
 */
async function descobrirPrincipioAtivoComIA({ query = '', limit = 60 } = {}, deps = {}) {
  const db = resolveDb(deps);
  const rawQuery = String(query || '').trim();
  if (normalizeText(rawQuery).length < 3) {
    const err = new Error('Informe um termo com pelo menos 3 letras para descobrir o princípio ativo.');
    err.code = 'INVALID_QUERY';
    throw err;
  }

  const local = buscarComEquivalentes({ query: rawQuery, limit }, { db });
  if (!local.can_discover_ai) {
    return { ...local, ai_used: false, ai_source: local.principio_source };
  }

  ensureAliasTable(db);
  const aliasNorm = normalizeText(rawQuery);
  const cached = db.prepare(
    'SELECT * FROM medication_brand_aliases WHERE alias_normalized = ?'
  ).get(aliasNorm);
  if (cached) {
    const result = buscarComEquivalentes({ query: cached.principio_ativo, limit }, { db });
    return { ...result, query: rawQuery, ai_used: false, ai_source: 'alias-cache', discovered_principio_ativo: cached.principio_ativo };
  }

  const aiCaller = deps.aiCaller || defaultAiCaller;
  const systemPrompt = [
    'Você é um farmacêutico brasileiro especialista em medicamentos registrados na ANVISA.',
    'Dado o nome comercial (possivelmente com erro de digitação) de um medicamento, identifique o princípio ativo (DCB).',
    'Responda ESTRITAMENTE em JSON válido: {"marca_corrigida": "...", "principio_ativo": "..."}',
    'Se não for um medicamento conhecido, retorne {"marca_corrigida": "", "principio_ativo": ""}.'
  ].join('\n');
  const { text, model } = await aiCaller(`Medicamento buscado no balcão: "${rawQuery}"`, systemPrompt);
  const parsed = parseAiJson(text);
  const principio = String(parsed.principio_ativo || '').trim();
  if (!principio) {
    const err = new Error(`A IA não identificou um princípio ativo para "${rawQuery}".`);
    err.code = 'AI_NOT_FOUND';
    throw err;
  }

  db.prepare(`
    INSERT INTO medication_brand_aliases
      (alias_normalized, alias_original, principio_ativo, principio_normalized, source, ai_model, updated_at)
    VALUES (?, ?, ?, ?, 'AI', ?, datetime('now', 'localtime'))
    ON CONFLICT(alias_normalized) DO UPDATE SET
      principio_ativo = excluded.principio_ativo,
      principio_normalized = excluded.principio_normalized,
      ai_model = excluded.ai_model,
      updated_at = datetime('now', 'localtime')
  `).run(aliasNorm, rawQuery, principio, normalizeText(principio), model || '');

  const result = buscarComEquivalentes({ query: principio, limit }, { db });
  return {
    ...result,
    query: rawQuery,
    principio_ativo: result.principio_ativo || principio,
    principio_source: result.principio_source || 'ia-manual',
    ai_used: true,
    ai_source: 'ia-manual',
    discovered_principio_ativo: principio,
    marca_corrigida: String(parsed.marca_corrigida || '').trim() || null
  };
}

// ---------------------------------------------------------------------------
// Marcar falta em 1 clique (anti-duplicidade no mesmo dia)
// ---------------------------------------------------------------------------

/**
 * Grava uma falta em `shortages` (mesmos campos do POST /api/shortages)
 * sem duplicar falta aberta igual no mesmo dia.
 */
function marcarFalta({ productName, type = 'Medicamento', notes = null, userName = 'PDV', now = null } = {}, deps = {}) {
  const db = resolveDb(deps);
  const name = String(productName || '').trim();
  if (!name) {
    const err = new Error('Informe o produto/termo da falta.');
    err.code = 'INVALID_QUERY';
    throw err;
  }
  const createdAtDate = now ? new Date(now) : new Date();
  const createdAt = createdAtDate.toISOString();
  // "Mesmo dia" no fuso da farmácia, não em UTC.
  const dayKey = (date) => new Intl.DateTimeFormat('fr-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date);
  const today = dayKey(createdAtDate);
  const nameNorm = normalizeText(name);

  const open = db.prepare(`
    SELECT * FROM shortages WHERE purchased = 0 AND ordered = 0
  `).all();
  const duplicate = open.find(row => {
    if (normalizeText(row.productName) !== nameNorm) return false;
    const rowDate = new Date(row.createdAt);
    return !Number.isNaN(rowDate.getTime()) && dayKey(rowDate) === today;
  });
  if (duplicate) {
    return { created: false, duplicate: true, shortage: duplicate };
  }

  const shortage = {
    id: `pdv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    productName: name.toUpperCase(),
    type: String(type || 'Medicamento'),
    clientInquiry: 1,
    notes: notes ? String(notes) : 'Falta marcada na busca do PDV (F1)',
    createdAt,
    userName: String(userName || 'PDV'),
    purchased: 0,
    ordered: 0
  };
  db.prepare(`
    INSERT INTO shortages (id, productName, type, clientInquiry, notes, createdAt, userName, purchased, ordered)
    VALUES (@id, @productName, @type, @clientInquiry, @notes, @createdAt, @userName, @purchased, @ordered)
  `).run(shortage);
  return { created: true, duplicate: false, shortage };
}

module.exports = {
  normalizeText,
  levenshtein,
  bigramDice,
  matchScore,
  classifyMedClass,
  MED_CLASS_LABELS,
  MARCAS_REFERENCIA,
  ensureAliasTable,
  buscarComEquivalentes,
  descobrirPrincipioAtivoComIA,
  marcarFalta
};
