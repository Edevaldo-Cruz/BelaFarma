/**
 * tests/pricing-margins.test.js
 *
 * Fase 3 — UI e API de Gestão da Precificação Assimétrica (Issue #11).
 * Testes unitários isolados, 100% offline.
 *
 * Como rodar só esta suíte:
 *   npm run test:fase3
 *   node --experimental-strip-types --test tests/pricing-margins.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * A validação pura (validarMargensAbc / normalizarMargensAbc) não toca em banco
 * e roda sempre. Os testes de persistência precisam do better-sqlite3 do
 * backend; se ele não for resolvido neste ambiente, esses testes são pulados
 * com aviso (mesmo padrão da suíte da Fase 2).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import margins from '../backend/services/pricing-margins.service.js';
import pricing from '../backend/services/asymmetric-pricing.service.js';

const require = createRequire(import.meta.url);

const {
  normalizarMargensAbc,
  validarMargensAbc,
  obterMargensAbc,
  salvarMargensAbc,
  listarEstadosPrecificacao
} = margins;
const { garantirTabelasPrecificacaoAssimetrica, salvarEstadoProduto } = pricing;

let Database = null;
try {
  Database = require('../backend/node_modules/better-sqlite3');
} catch (errBackend) {
  try {
    Database = require('better-sqlite3');
  } catch (errRoot) {
    Database = null;
  }
}

const MARGENS_PADRAO = {
  alvo: { A: 0.28, B: 0.35, C: 0.5 },
  minima: { A: 0.22, B: 0.28, C: 0.4 }
};

function criarBancoMemoria() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE pricing_rules (
      id TEXT PRIMARY KEY,
      aliquota_impostos_pct REAL NOT NULL DEFAULT 4.0,
      despesas_operacionais_pct REAL NOT NULL DEFAULT 12.0,
      taxa_cartao_pct REAL NOT NULL DEFAULT 2.5,
      margem_minima_absoluta_pct REAL NOT NULL DEFAULT 5.0,
      max_variacao_alerta_pct REAL NOT NULL DEFAULT 20.0,
      dias_analise_abc INTEGER NOT NULL DEFAULT 60,
      matriz_margens_json TEXT NOT NULL,
      margens_abc_json TEXT,
      atualizado_em TEXT NOT NULL
    );
  `);
  garantirTabelasPrecificacaoAssimetrica(db);
  return db;
}

function semearRegras(db, margensAbcJson) {
  db.prepare(`
    INSERT INTO pricing_rules (
      id, aliquota_impostos_pct, despesas_operacionais_pct, taxa_cartao_pct,
      margem_minima_absoluta_pct, max_variacao_alerta_pct, dias_analise_abc,
      matriz_margens_json, margens_abc_json, atualizado_em
    ) VALUES ('default', 4.0, 12.0, 2.5, 5.0, 20.0, 60, '{}', ?, '2026-12-10T00:00:00Z')
  `).run(margensAbcJson === undefined ? null : margensAbcJson);
}

describe('validarMargensAbc — validação estrita (pura, sem banco)', () => {
  it('aceita as margens padrão', () => {
    assert.deepStrictEqual(validarMargensAbc(MARGENS_PADRAO), []);
  });

  it('aceita margens válidas alteradas', () => {
    const margens = {
      alvo: { A: 0.3, B: 0.4, C: 0.55 },
      minima: { A: 0.25, B: 0.3, C: 0.45 }
    };
    assert.deepStrictEqual(validarMargensAbc(margens), []);
  });

  it('rejeita margem_minima >= margem_alvo em qualquer curva', () => {
    const igual = {
      alvo: { A: 0.28, B: 0.35, C: 0.5 },
      minima: { A: 0.28, B: 0.28, C: 0.4 }
    };
    const erros = validarMargensAbc(igual);
    assert.ok(erros.length >= 1, 'esperava ao menos 1 erro');
    assert.ok(erros.some((e) => e.includes('curva A')), `erro deve citar a curva A: ${erros.join(' | ')}`);

    const maior = {
      alvo: { A: 0.28, B: 0.35, C: 0.5 },
      minima: { A: 0.22, B: 0.4, C: 0.4 }
    };
    assert.ok(validarMargensAbc(maior).some((e) => e.includes('curva B')));
  });

  it('rejeita margem_alvo + taxas >= 1 (divisor alvo inválido)', () => {
    const margens = {
      alvo: { A: 0.28, B: 0.35, C: 0.95 },
      minima: { A: 0.22, B: 0.28, C: 0.4 }
    };
    const erros = validarMargensAbc(margens);
    assert.ok(erros.some((e) => e.includes('curva C') && e.includes('alvo')));
  });

  it('rejeita margem_minima + taxas >= 1 (divisor mínimo inválido)', () => {
    const margens = {
      alvo: { A: 0.28, B: 0.35, C: 0.94 },
      minima: { A: 0.22, B: 0.28, C: 0.93 }
    };
    const erros = validarMargensAbc(margens);
    assert.ok(erros.some((e) => e.includes('curva C') && e.includes('mínima')));
  });

  it('rejeita valores fora de [0, 1) e não numéricos', () => {
    const fora = {
      alvo: { A: 1.2, B: 0.35, C: 0.5 },
      minima: { A: -0.1, B: 0.28, C: 0.4 }
    };
    const erros = validarMargensAbc(fora);
    assert.ok(erros.some((e) => e.includes('curva A')));

    const nan = {
      alvo: { A: 0.28, B: 0.35, C: 0.5 },
      minima: { A: 0.22, B: NaN, C: 0.4 }
    };
    assert.ok(validarMargensAbc(nan).some((e) => e.includes('curva B')));
  });

  it('rejeita objeto sem alvo/minima', () => {
    assert.ok(validarMargensAbc({}).length >= 1);
    assert.ok(validarMargensAbc(null).length >= 1);
    assert.ok(validarMargensAbc('abc').length >= 1);
  });

  it('borda exata: alvo + taxas = 1 é inválido, logo abaixo é válido', () => {
    // taxas padrão 0.08: alvo 0.92 -> 1.00 (inválido); alvo 0.91 -> 0.99 (válido).
    const invalida = {
      alvo: { A: 0.92, B: 0.35, C: 0.5 },
      minima: { A: 0.22, B: 0.28, C: 0.4 }
    };
    assert.ok(validarMargensAbc(invalida).some((e) => e.includes('curva A')));
    const valida = {
      alvo: { A: 0.91, B: 0.35, C: 0.5 },
      minima: { A: 0.22, B: 0.28, C: 0.4 }
    };
    assert.deepStrictEqual(validarMargensAbc(valida), []);
  });
});

describe('normalizarMargensAbc — curvas ausentes herdam o padrão', () => {
  it('completa curvas ausentes com o padrão do motor', () => {
    const normalizadas = normalizarMargensAbc({ alvo: { B: 0.4 }, minima: {} });
    assert.strictEqual(normalizadas.alvo.A, 0.28);
    assert.strictEqual(normalizadas.alvo.B, 0.4);
    assert.strictEqual(normalizadas.alvo.C, 0.5);
    assert.strictEqual(normalizadas.minima.A, 0.22);
    assert.strictEqual(normalizadas.minima.B, 0.28);
    assert.strictEqual(normalizadas.minima.C, 0.4);
  });

  it('entrada vazia vira o padrão completo', () => {
    assert.deepStrictEqual(normalizarMargensAbc({}), MARGENS_PADRAO);
    assert.deepStrictEqual(normalizarMargensAbc(null), MARGENS_PADRAO);
  });
});

describe('salvarMargensAbc / obterMargensAbc — persistência em :memory:', () => {
  it('salva e lê de volta as margens (round-trip)', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    semearRegras(db);
    const salvas = salvarMargensAbc(db, {
      alvo: { A: 0.3, B: 0.4, C: 0.55 },
      minima: { A: 0.25, B: 0.3, C: 0.45 }
    });
    assert.deepStrictEqual(salvas.alvo, { A: 0.3, B: 0.4, C: 0.55 });
    assert.deepStrictEqual(obterMargensAbc(db), salvas);
    db.close();
  });

  it('não apaga as demais regras ao salvar as margens', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    semearRegras(db);
    db.prepare('UPDATE pricing_rules SET aliquota_impostos_pct = 7.5 WHERE id = ?').run('default');
    salvarMargensAbc(db, MARGENS_PADRAO);
    const row = db.prepare('SELECT * FROM pricing_rules WHERE id = ?').get('default');
    assert.strictEqual(row.aliquota_impostos_pct, 7.5);
    assert.strictEqual(row.despesas_operacionais_pct, 12.0);
    assert.deepStrictEqual(JSON.parse(row.margens_abc_json), MARGENS_PADRAO);
    db.close();
  });

  it('cria a linha default quando ela não existe', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    const salvas = salvarMargensAbc(db, MARGENS_PADRAO);
    assert.deepStrictEqual(obterMargensAbc(db), salvas);
    const row = db.prepare('SELECT COUNT(1) AS total FROM pricing_rules WHERE id = ?').get('default');
    assert.strictEqual(row.total, 1);
    db.close();
  });

  it('validação inválida lança e não altera o banco', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    semearRegras(db, JSON.stringify(MARGENS_PADRAO));
    assert.throws(
      () => salvarMargensAbc(db, {
        alvo: { A: 0.2, B: 0.35, C: 0.5 },
        minima: { A: 0.22, B: 0.28, C: 0.4 }
      }),
      /curva A/
    );
    assert.deepStrictEqual(obterMargensAbc(db), MARGENS_PADRAO);
    db.close();
  });

  it('JSON inválido ou coluna vazia no banco devolve o padrão', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    semearRegras(db, '{json invalido');
    assert.deepStrictEqual(obterMargensAbc(db), MARGENS_PADRAO);
    const db2 = criarBancoMemoria();
    semearRegras(db2);
    assert.deepStrictEqual(obterMargensAbc(db2), MARGENS_PADRAO);
    db.close();
    db2.close();
  });
});

describe('listarEstadosPrecificacao — filtros do estado por produto', () => {
  function semearEstados(db) {
    const base = {
      custo_reposicao: 10,
      custo_referencia_atual: 10,
      historico_compras: [],
      margem_alvo: null,
      margem_minima: null,
      taxas_variaveis: 0.08,
      teto_preco: 0
    };
    salvarEstadoProduto(db, { ...base, produto_id: 'P001', nome: 'Dipirona 500mg', curva_abc: 'A', sequencia_quedas: 0 });
    salvarEstadoProduto(db, { ...base, produto_id: 'P002', nome: 'Paracetamol 750mg', curva_abc: 'B', sequencia_quedas: 1 });
    salvarEstadoProduto(db, { ...base, produto_id: 'P003', nome: 'Amoxicilina 500mg', curva_abc: 'B', sequencia_quedas: 2 });
    salvarEstadoProduto(db, { ...base, produto_id: 'P004', nome: 'Omeprazol 20mg', curva_abc: 'C', sequencia_quedas: 0 });
  }

  it('lista tudo sem filtro, ordenado por quedas', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    semearEstados(db);
    const resultado = listarEstadosPrecificacao(db, {});
    assert.strictEqual(resultado.total, 4);
    assert.strictEqual(resultado.items.length, 4);
    // Maior sequência de quedas primeiro.
    assert.strictEqual(resultado.items[0].produto_id, 'P003');
    assert.strictEqual(resultado.items[0].sequencia_quedas, 2);
    db.close();
  });

  it('filtro emQueda retorna só produtos em queda consecutiva', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    semearEstados(db);
    const resultado = listarEstadosPrecificacao(db, { emQueda: true });
    assert.strictEqual(resultado.total, 2);
    assert.deepStrictEqual(
      resultado.items.map((i) => i.produto_id).sort(),
      ['P002', 'P003']
    );
    db.close();
  });

  it('filtro minQuedas=2 retorna só a segunda queda em diante', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    semearEstados(db);
    const resultado = listarEstadosPrecificacao(db, { minQuedas: 2 });
    assert.strictEqual(resultado.total, 1);
    assert.strictEqual(resultado.items[0].produto_id, 'P003');
    db.close();
  });

  it('filtro busca por nome e por código', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    semearEstados(db);
    assert.strictEqual(listarEstadosPrecificacao(db, { busca: 'dipirona' }).total, 1);
    assert.strictEqual(listarEstadosPrecificacao(db, { busca: 'P004' }).total, 1);
    assert.strictEqual(listarEstadosPrecificacao(db, { busca: 'inexistente' }).total, 0);
    db.close();
  });

  it('filtro curva ABC', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    semearEstados(db);
    assert.strictEqual(listarEstadosPrecificacao(db, { curva: 'B' }).total, 2);
    assert.strictEqual(listarEstadosPrecificacao(db, { curva: 'A' }).total, 1);
    db.close();
  });

  it('paginação: page/limit e totalPages', function () {
    if (!Database) { this.skip('better-sqlite3 não disponível neste ambiente'); return; }
    const db = criarBancoMemoria();
    semearEstados(db);
    const pagina1 = listarEstadosPrecificacao(db, { page: 1, limit: 3 });
    assert.strictEqual(pagina1.items.length, 3);
    assert.strictEqual(pagina1.totalPages, 2);
    const pagina2 = listarEstadosPrecificacao(db, { page: 2, limit: 3 });
    assert.strictEqual(pagina2.items.length, 1);
    assert.strictEqual(pagina2.total, 4);
    db.close();
  });
});
