/**
 * tests/pdv-busca-equivalentes.test.js
 *
 * Issue #49 — busca principal do PDV com equivalentes (Referência, Genérico
 * e Similar), tolerância a erro de digitação, zero IA na busca local,
 * fallback de IA somente manual com cache, e marcar falta em 1 clique
 * sem duplicar falta aberta igual no mesmo dia.
 *
 * 100% offline: SQLite em memória com fixtures. Nenhum banco real,
 * nenhuma chamada de IA real (aiCaller mockado e contado).
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const backendRequire = createRequire(new URL('../backend/package.json', import.meta.url));
const Database = backendRequire('better-sqlite3');

const {
  normalizeText,
  matchScore,
  classifyMedClass,
  buscarComEquivalentes,
  descobrirPrincipioAtivoComIA,
  marcarFalta
} = require('../backend/modules/erp/erp-busca-equivalentes.service.js');

function criarDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE products (
      code TEXT PRIMARY KEY, barcode TEXT, name TEXT NOT NULL, presentation TEXT,
      category_id INTEGER, sale_price REAL DEFAULT 0, promo_price REAL DEFAULT 0,
      crediario_price REAL DEFAULT 0, promo_vista TEXT DEFAULT 'N',
      promo_convenio TEXT DEFAULT 'N', cost_price REAL DEFAULT 0,
      stock_qty REAL DEFAULT 0, curve TEXT DEFAULT 'C',
      vendas_30d REAL DEFAULT 0, vendas_10m REAL DEFAULT 0,
      psicotropico TEXT DEFAULT 'N', antimicrobiano TEXT DEFAULT 'N',
      recipe_type TEXT, registro_ms TEXT DEFAULT '', is_active INTEGER DEFAULT 1
    );
    CREATE TABLE compras_grupos_equivalentes (
      id TEXT PRIMARY KEY, nome_grupo TEXT NOT NULL, principio_ativo TEXT NOT NULL,
      dosagem TEXT, forma_farmaceutica TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE compras_produtos_equivalentes (
      id TEXT PRIMARY KEY, grupo_id TEXT NOT NULL, produto_id INTEGER NOT NULL,
      ean TEXT, descricao TEXT NOT NULL, laboratorio TEXT, created_at TEXT,
      UNIQUE(grupo_id, produto_id)
    );
    CREATE TABLE product_posologies (
      product_code TEXT PRIMARY KEY, barcode TEXT DEFAULT '', product_name TEXT NOT NULL,
      is_medication INTEGER DEFAULT 1, active_ingredient TEXT DEFAULT '',
      brand_synonyms TEXT DEFAULT ''
    );
    CREATE TABLE shortages (
      id TEXT PRIMARY KEY, productName TEXT NOT NULL, type TEXT NOT NULL,
      clientInquiry INTEGER NOT NULL, notes TEXT, createdAt TEXT NOT NULL,
      userName TEXT NOT NULL, purchased INTEGER DEFAULT 0, ordered INTEGER DEFAULT 0,
      saldo REAL DEFAULT 0, valorUltimaCompra REAL DEFAULT 0, history TEXT
    );
  `);

  const insertProduct = db.prepare(`
    INSERT INTO products (code, barcode, name, category_id, sale_price, promo_price, stock_qty, vendas_30d)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // Dipirona: referência sem estoque, genérico com estoque e giro alto,
  // similar (marca própria, só entra pelo grupo) com estoque e giro baixo.
  insertProduct.run('101', '7890000000101', 'NOVALGINA 500MG C/20 CPR', 1, 18.9, 15.9, 0, 90);
  insertProduct.run('102', '7890000000102', 'DIPIRONA 500MG C/20 CPR EMS GEN', 7, 9.9, 0, 42, 120);
  insertProduct.run('103', '7890000000103', 'MAXALGINA 500MG C/20 CPR', 2, 12.5, 0, 7, 10);
  insertProduct.run('104', '7890000000104', 'DIPIRONA 500MG/ML GOTAS 20ML NEO QUIMICA', 7, 8.5, 0, 0, 55);
  // Outro princípio: não pode vazar para a busca de dipirona.
  insertProduct.run('201', '7890000000201', 'PARACETAMOL 750MG C/16 CPR', 7, 11.0, 0, 30, 80);
  insertProduct.run('202', '7890000000202', 'TYLENOL 750MG C/16 CPR', 1, 21.0, 19.9, 12, 60);
  // Perfumaria: busca direta continua funcionando, sem princípio ativo.
  insertProduct.run('301', '7890000000301', 'SHAMPOO ANTICASPA 200ML', 5, 25.0, 0, 15, 20);

  db.prepare(`
    INSERT INTO compras_grupos_equivalentes (id, nome_grupo, principio_ativo, dosagem, forma_farmaceutica)
    VALUES ('g-dipirona-500', 'DIPIRONA 500MG COMPRIMIDO', 'DIPIRONA', '500MG', 'COMPRIMIDO')
  `).run();
  const insertMember = db.prepare(`
    INSERT INTO compras_produtos_equivalentes (id, grupo_id, produto_id, ean, descricao)
    VALUES (?, 'g-dipirona-500', ?, ?, ?)
  `);
  insertMember.run('m1', 101, '7890000000101', 'NOVALGINA 500MG C/20 CPR');
  insertMember.run('m2', 102, '7890000000102', 'DIPIRONA 500MG C/20 CPR EMS GEN');
  insertMember.run('m3', 103, '7890000000103', 'MAXALGINA 500MG C/20 CPR');

  db.prepare(`
    INSERT INTO product_posologies (product_code, barcode, product_name, active_ingredient, brand_synonyms)
    VALUES ('104', '7890000000104', 'DIPIRONA GOTAS', 'Dipirona monoidratada', 'Novalgina, Anador')
  `).run();

  return db;
}

describe('Issue #49 — normalização, fuzzy e classificação', () => {
  it('normaliza acentos, caixa e espaços', () => {
    assert.equal(normalizeText('  Dipirôna   Sódica '), 'DIPIRONA SODICA');
    assert.equal(normalizeText('Ácido Acetilsalicílico'), 'ACIDO ACETILSALICILICO');
  });

  it('fuzzy: "nogalvina" casa com NOVALGINA e não com PARACETAMOL', () => {
    assert.ok(matchScore('NOGALVINA', 'NOVALGINA 500MG C/20 CPR') >= 0.62);
    assert.ok(matchScore('NOGALVINA', 'PARACETAMOL 750MG') < 0.62);
    assert.equal(matchScore('DIPIRONA', 'DIPIRONA 500MG'), 0.97);
  });

  it('classifica por categoria do Digifarma (1/2/7/5)', () => {
    assert.equal(classifyMedClass({ name: 'X', category_id: 1 }), 'REFERENCIA');
    assert.equal(classifyMedClass({ name: 'X', category_id: 2 }), 'SIMILAR');
    assert.equal(classifyMedClass({ name: 'X', category_id: 7 }), 'GENERICO');
    assert.equal(classifyMedClass({ name: 'X', category_id: 5 }), 'OUTRO');
  });

  it('classifica por heurística quando a categoria é desconhecida', () => {
    assert.equal(classifyMedClass({ name: 'DIPIRONA 500MG GEN', category_id: 6 }, 'DIPIRONA'), 'GENERICO');
    assert.equal(classifyMedClass({ name: 'DIPIRONA 500MG EMS', category_id: null }, 'DIPIRONA'), 'GENERICO');
    assert.equal(classifyMedClass({ name: 'NOVALGINA 500MG', category_id: 6 }, 'DIPIRONA'), 'REFERENCIA');
    assert.equal(classifyMedClass({ name: 'MAXALGINA 500MG', category_id: 6 }, 'DIPIRONA'), 'SIMILAR');
    assert.equal(classifyMedClass({ name: 'SHAMPOO 200ML', category_id: 6 }, ''), 'OUTRO');
  });
});

describe('Issue #49 — busca local com equivalentes (zero IA)', () => {
  let db;
  beforeEach(() => { db = criarDb(); });

  it('"nogalvina" encontra NOVALGINA/DIPIRONA localmente, sem IA, estoque primeiro', () => {
    const r = buscarComEquivalentes({ query: 'nogalvina' }, { db });
    assert.equal(r.ai_used, false);
    assert.equal(r.can_discover_ai, false);
    assert.equal(normalizeText(r.principio_ativo), 'DIPIRONA');

    const codes = r.data.map(p => p.code);
    assert.ok(codes.includes('101'), 'referência NOVALGINA na lista');
    assert.ok(codes.includes('102'), 'genérico DIPIRONA na lista');
    assert.ok(codes.includes('103'), 'similar MAXALGINA entra pelo grupo');
    assert.ok(codes.includes('104'), 'gotas entram pela posologia/princípio');
    assert.ok(!codes.includes('201'), 'paracetamol não vaza');

    const byCode = Object.fromEntries(r.data.map(p => [p.code, p]));
    assert.equal(byCode['101'].med_class, 'REFERENCIA');
    assert.equal(byCode['102'].med_class, 'GENERICO');
    assert.equal(byCode['103'].med_class, 'SIMILAR');

    // Estoque > 0 sempre antes de sem estoque.
    const stocks = r.data.map(p => Number(p.stock_qty) > 0);
    assert.deepEqual(stocks, [...stocks].sort((a, b) => Number(b) - Number(a)));
    assert.equal(r.data[0].code, '102', 'genérico com estoque e maior giro no topo');
    assert.equal(r.counts.em_estoque, 2);
  });

  it('busca por princípio ativo com acento/caixa expande equivalentes', () => {
    const r = buscarComEquivalentes({ query: 'dipirôna' }, { db });
    assert.equal(normalizeText(r.principio_ativo), 'DIPIRONA');
    assert.ok(r.data.some(p => p.code === '101' && p.med_class === 'REFERENCIA'));
    assert.ok(r.data.some(p => p.code === '102' && p.med_class === 'GENERICO'));
    assert.equal(r.ai_used, false);
  });

  it('ordenação: estoque primeiro, depois correspondência e giro', () => {
    const r = buscarComEquivalentes({ query: 'paracetamol' }, { db });
    assert.deepEqual(r.data.map(p => p.code), ['201', '202']);
    assert.equal(r.data[1].med_class, 'REFERENCIA');
  });

  it('bipagem/código exato continua ágil e direto', () => {
    const r = buscarComEquivalentes({ query: '7890000000102' }, { db });
    assert.equal(r.data[0].code, '102');
    assert.equal(r.data[0].match_score, 1);
    assert.equal(r.can_discover_ai, false);
  });

  it('perfumaria: busca direta sem princípio e sem botão de IA desnecessário', () => {
    const r = buscarComEquivalentes({ query: 'shampoo' }, { db });
    assert.deepEqual(r.data.map(p => p.code), ['301']);
    assert.equal(r.data[0].med_class, 'OUTRO');
    assert.equal(r.principio_ativo, null);
  });

  it('termo desconhecido: nada local, botão de IA liberado (mas nada automático)', () => {
    const r = buscarComEquivalentes({ query: 'xyzmedicamento' }, { db });
    assert.equal(r.data.length, 0);
    assert.equal(r.can_discover_ai, true);
    assert.equal(r.ai_used, false);
  });
});

describe('Issue #49 — fallback de IA somente manual, com cache', () => {
  let db;
  beforeEach(() => { db = criarDb(); });

  it('não chama IA quando a busca local já resolve o princípio', async () => {
    let calls = 0;
    const aiCaller = async () => { calls++; throw new Error('IA não deveria ser chamada'); };
    const r = await descobrirPrincipioAtivoComIA({ query: 'nogalvina' }, { db, aiCaller });
    assert.equal(calls, 0);
    assert.equal(r.ai_used, false);
    assert.equal(normalizeText(r.principio_ativo), 'DIPIRONA');
  });

  it('chama IA uma única vez, salva alias em cache e nunca repete', async () => {
    let calls = 0;
    const aiCaller = async () => {
      calls++;
      return { text: '{"marca_corrigida":"Dorflexina","principio_ativo":"Dipirona"}', model: 'mock' };
    };
    const r1 = await descobrirPrincipioAtivoComIA({ query: 'dorflexina' }, { db, aiCaller });
    assert.equal(calls, 1);
    assert.equal(r1.ai_used, true);
    assert.equal(normalizeText(r1.discovered_principio_ativo), 'DIPIRONA');
    assert.ok(r1.data.some(p => p.code === '102'), 'busca local pelo princípio descoberto');

    const alias = db.prepare('SELECT * FROM medication_brand_aliases WHERE alias_normalized = ?').get('DORFLEXINA');
    assert.ok(alias, 'alias salvo no cache local');
    assert.equal(alias.source, 'AI');

    const r2 = await descobrirPrincipioAtivoComIA({ query: 'dorflexina' }, { db, aiCaller });
    assert.equal(calls, 1, 'segunda vez vem do cache, sem IA');
    assert.equal(r2.ai_used, false);

    // E a busca local comum também passa a resolver pelo cache, sem IA.
    const r3 = buscarComEquivalentes({ query: 'dorflexina' }, { db });
    assert.equal(normalizeText(r3.principio_ativo), 'DIPIRONA');
    assert.equal(r3.ai_used, false);
  });

  it('sem provedor de IA: erro claro, sem inventar credencial', async () => {
    const aiCaller = async () => {
      const err = new Error('Nenhum provedor de IA (OpenAI/Gemini) configurado no servidor.');
      err.code = 'AI_UNAVAILABLE';
      throw err;
    };
    await assert.rejects(
      descobrirPrincipioAtivoComIA({ query: 'dorflexina' }, { db, aiCaller }),
      /Nenhum provedor de IA/
    );
  });
});

describe('Issue #49 — marcar falta em 1 clique (anti-duplicidade)', () => {
  let db;
  beforeEach(() => { db = criarDb(); });

  it('grava em shortages com os campos do POST /api/shortages', () => {
    const r = marcarFalta(
      { productName: 'NOVALGINA 500MG C/20 CPR', userName: 'Caixa 1', now: '2026-12-16T12:00:00.000Z' },
      { db }
    );
    assert.equal(r.created, true);
    assert.equal(r.duplicate, false);
    const row = db.prepare('SELECT * FROM shortages WHERE id = ?').get(r.shortage.id);
    assert.equal(row.productName, 'NOVALGINA 500MG C/20 CPR');
    assert.equal(row.type, 'Medicamento');
    assert.equal(row.clientInquiry, 1);
    assert.equal(row.userName, 'Caixa 1');
    assert.equal(row.purchased, 0);
    assert.equal(row.ordered, 0);
    assert.equal(row.createdAt, '2026-12-16T12:00:00.000Z');
  });

  it('não duplica falta aberta igual no mesmo dia (acentos/caixa ignorados)', () => {
    marcarFalta({ productName: 'nogalvina', now: '2026-12-16T12:00:00.000Z' }, { db });
    const r = marcarFalta({ productName: 'NOGALVINA', now: '2026-12-16T18:30:00.000Z' }, { db });
    assert.equal(r.created, false);
    assert.equal(r.duplicate, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shortages').get().n, 1);
  });

  it('permite nova falta em outro dia ou após compra/pedido', () => {
    marcarFalta({ productName: 'NOVALGINA', now: '2026-12-15T12:00:00.000Z' }, { db });
    const outroDia = marcarFalta({ productName: 'NOVALGINA', now: '2026-12-16T12:00:00.000Z' }, { db });
    assert.equal(outroDia.created, true);

    db.prepare("UPDATE shortages SET purchased = 1 WHERE substr(createdAt, 1, 10) = '2026-12-16'").run();
    const aposCompra = marcarFalta({ productName: 'NOVALGINA', now: '2026-12-16T19:00:00.000Z' }, { db });
    assert.equal(aposCompra.created, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shortages').get().n, 3);
  });

  it('rejeita termo vazio', () => {
    assert.throws(() => marcarFalta({ productName: '  ' }, { db }), /Informe o produto/);
  });
});
