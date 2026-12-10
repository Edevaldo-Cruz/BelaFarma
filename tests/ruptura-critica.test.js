/**
 * tests/ruptura-critica.test.js
 *
 * Issue #14 — Ruptura Crítica de Estoque (Curva A/B):
 * backend/services/ruptura-critica.service.js
 * (cobertura em dias, severidade, perda diária estimada, curva ABC,
 * ordenação por perda e consulta ao cache compras_estoque_cache).
 * Testes unitários isolados, 100% offline (SQLite :memory:).
 *
 * Como rodar só esta suíte:
 *   node --experimental-strip-types --test tests/ruptura-critica.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * Cobertura:
 *  - cálculo de cobertura (dias) a partir de estoque e venda média diária;
 *  - classificação de severidade (RUPTURA_TOTAL, CRITICO_3D, ATENCAO_7D,
 *    SEM_GIRO, OK) e limites de 3 e 7 dias;
 *  - perda diária estimada (venda média × preço de venda);
 *  - ordenação por perda diária estimada (maior primeiro);
 *  - casos de borda: venda média 0 (fora da lista), estoque negativo
 *    (ruptura total, cobertura 0), estoque zerado, preço zerado;
 *  - consulta: filtros por curva e severidade, limite e resumo por
 *    severidade, com banco SQLite :memory:.
 *
 * Os testes de consulta precisam do better-sqlite3 do backend; se ele não
 * for resolvido neste ambiente, são pulados com aviso (mesmo padrão de
 * tests/asymmetric-pricing.test.js e
 * tests/digifarma-xml-mirror-resumo.test.js).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const ruptura = require('../backend/services/ruptura-critica.service.js');

const {
  calcularCoberturaDias,
  calcularEstoqueSeguranca,
  classificarSeveridade,
  calcularPerdaDiariaEstimada,
  montarItemRuptura,
  ordenarPorPerdaDiaria,
  normalizarFiltros,
  listarRupturaCritica
} = ruptura;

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

function assertQuaseIgual(real, esperado, tolerancia = 0.001) {
  assert.ok(
    Math.abs(real - esperado) <= tolerancia,
    `esperado ${esperado} (±${tolerancia}), obtido ${real}`
  );
}

describe('calcularCoberturaDias — estoque / venda média diária', () => {
  it('estoque 10 e VMD 2 → 5 dias', () => {
    assertQuaseIgual(calcularCoberturaDias(10, 2), 5);
  });

  it('estoque 1 e VMD 3 → 1/3 de dia', () => {
    assertQuaseIgual(calcularCoberturaDias(1, 3), 1 / 3);
  });

  it('estoque zerado → 0 dias, mesmo com giro', () => {
    assert.equal(calcularCoberturaDias(0, 2), 0);
  });

  it('estoque negativo → 0 dias (borda: saldo negativo)', () => {
    assert.equal(calcularCoberturaDias(-4, 2), 0);
  });

  it('venda média 0 → Infinity (sem giro, sem previsão de esgotamento)', () => {
    assert.equal(calcularCoberturaDias(10, 0), Infinity);
  });

  it('venda média 0 e estoque 0 → 0 dias', () => {
    assert.equal(calcularCoberturaDias(0, 0), 0);
  });
});

describe('calcularEstoqueSeguranca — VMD × 7 dias (padrão)', () => {
  it('VMD 2 → segurança 14 unidades', () => {
    assertQuaseIgual(calcularEstoqueSeguranca(2), 14);
  });

  it('VMD 0 → segurança 0', () => {
    assert.equal(calcularEstoqueSeguranca(0), 0);
  });

  it('respeita janela customizada (ex.: 3 dias)', () => {
    assertQuaseIgual(calcularEstoqueSeguranca(2, 3), 6);
  });
});

describe('classificarSeveridade — limites de 3 e 7 dias', () => {
  it('estoque zerado com giro → RUPTURA_TOTAL', () => {
    assert.equal(classificarSeveridade({ estoqueAtual: 0, vendaMediaDiaria: 2 }), 'RUPTURA_TOTAL');
  });

  it('estoque negativo com giro → RUPTURA_TOTAL', () => {
    assert.equal(classificarSeveridade({ estoqueAtual: -3, vendaMediaDiaria: 2 }), 'RUPTURA_TOTAL');
  });

  it('cobertura de 3 dias → CRITICO_3D (limite incluído)', () => {
    assert.equal(classificarSeveridade({ estoqueAtual: 6, vendaMediaDiaria: 2 }), 'CRITICO_3D');
  });

  it('cobertura de 1 dia → CRITICO_3D', () => {
    assert.equal(classificarSeveridade({ estoqueAtual: 1, vendaMediaDiaria: 2 }), 'CRITICO_3D');
  });

  it('cobertura de 7 dias → ATENCAO_7D (limite incluído)', () => {
    assert.equal(classificarSeveridade({ estoqueAtual: 14, vendaMediaDiaria: 2 }), 'ATENCAO_7D');
  });

  it('cobertura de 5 dias → ATENCAO_7D', () => {
    assert.equal(classificarSeveridade({ estoqueAtual: 10, vendaMediaDiaria: 2 }), 'ATENCAO_7D');
  });

  it('cobertura acima de 7 dias → OK', () => {
    assert.equal(classificarSeveridade({ estoqueAtual: 20, vendaMediaDiaria: 2 }), 'OK');
  });

  it('venda média 0 → SEM_GIRO, mesmo com estoque zerado', () => {
    assert.equal(classificarSeveridade({ estoqueAtual: 0, vendaMediaDiaria: 0 }), 'SEM_GIRO');
    assert.equal(classificarSeveridade({ estoqueAtual: 10, vendaMediaDiaria: 0 }), 'SEM_GIRO');
  });
});

describe('calcularPerdaDiariaEstimada — VMD × preço de venda', () => {
  it('VMD 2 × R$ 10,00 → R$ 20,00/dia', () => {
    assertQuaseIgual(calcularPerdaDiariaEstimada(2, 10), 20);
  });

  it('preço zerado → perda zerada', () => {
    assert.equal(calcularPerdaDiariaEstimada(2, 0), 0);
  });

  it('venda média 0 → perda zerada', () => {
    assert.equal(calcularPerdaDiariaEstimada(0, 10), 0);
  });

  it('valores negativos viram 0 (borda)', () => {
    assert.equal(calcularPerdaDiariaEstimada(-2, 10), 0);
    assert.equal(calcularPerdaDiariaEstimada(2, -10), 0);
  });
});

describe('montarItemRuptura — linha do cache → item crítico ou null', () => {
  it('produto crítico monta com todos os campos calculados', () => {
    const item = montarItemRuptura({
      produto_id: 1,
      descricao: 'Dipirona 500mg',
      ean: '7891234567890',
      curva_abc: 'A',
      saldo: 2,
      vmd_ponderado: 2,
      est_minimo_calculado: 60,
      preco_venda_vigente: 10
    });
    assert.equal(item.produtoId, 1);
    assert.equal(item.severidade, 'CRITICO_3D');
    assertQuaseIgual(item.coberturaDias, 1);
    assertQuaseIgual(item.estoqueSeguranca, 14);
    assertQuaseIgual(item.perdaDiariaEstimada, 20);
    assert.equal(item.curvaAbc, 'A');
  });

  it('produto sem giro (VMD 0) retorna null — fora da lista crítica', () => {
    assert.equal(montarItemRuptura({
      produto_id: 2, descricao: 'Parado', curva_abc: 'A',
      saldo: 0, vmd_ponderado: 0, preco_venda_vigente: 10
    }), null);
  });

  it('produto com cobertura acima de 7 dias retorna null', () => {
    assert.equal(montarItemRuptura({
      produto_id: 3, descricao: 'Tranquilo', curva_abc: 'A',
      saldo: 100, vmd_ponderado: 2, preco_venda_vigente: 10
    }), null);
  });

  it('estoque negativo vira RUPTURA_TOTAL com cobertura 0', () => {
    const item = montarItemRuptura({
      produto_id: 4, descricao: 'Negativo', curva_abc: 'B',
      saldo: -2, vmd_ponderado: 1, preco_venda_vigente: 5
    });
    assert.equal(item.severidade, 'RUPTURA_TOTAL');
    assert.equal(item.coberturaDias, 0);
    assertQuaseIgual(item.perdaDiariaEstimada, 5);
  });

  it('curva inválida normaliza para C', () => {
    const item = montarItemRuptura({
      produto_id: 5, descricao: 'Sem curva', curva_abc: 'X',
      saldo: 0, vmd_ponderado: 1, preco_venda_vigente: 5
    });
    assert.equal(item.curvaAbc, 'C');
  });
});

describe('ordenarPorPerdaDiaria — maior perda primeiro', () => {
  it('ordena por perda desc e desempata por menor cobertura', () => {
    const itens = ordenarPorPerdaDiaria([
      { descricao: 'B', perdaDiariaEstimada: 10, coberturaDias: 5 },
      { descricao: 'A', perdaDiariaEstimada: 30, coberturaDias: 0 },
      { descricao: 'C', perdaDiariaEstimada: 10, coberturaDias: 1 }
    ]);
    assert.deepEqual(itens.map((i) => i.descricao), ['A', 'C', 'B']);
  });
});

describe('normalizarFiltros — padrões e limites', () => {
  it('sem filtros: curva A, severidade TODAS, limit 100', () => {
    assert.deepEqual(normalizarFiltros({}), { curva: 'A', severidade: 'TODAS', limit: 100 });
  });

  it('limit é travado entre 1 e 500', () => {
    assert.equal(normalizarFiltros({ limit: 0 }).limit, 1);
    assert.equal(normalizarFiltros({ limit: 9999 }).limit, 500);
    assert.equal(normalizarFiltros({ limit: 'abc' }).limit, 100);
  });

  it('severidade inválida vira TODAS; curva inválida vira C', () => {
    assert.equal(normalizarFiltros({ severidade: 'X' }).severidade, 'TODAS');
    assert.equal(normalizarFiltros({ curva: 'X' }).curva, 'C');
  });
});

describe('listarRupturaCritica — consulta ao cache (SQLite :memory:)', () => {
  function criarBancoComCache() {
    if (!Database) {
      console.warn('[ruptura-critica.test] better-sqlite3 não resolvido — pulando testes de consulta.');
      return null;
    }
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE compras_estoque_cache (
        produto_id INTEGER PRIMARY KEY,
        descricao TEXT NOT NULL,
        ean TEXT,
        curva_abc TEXT DEFAULT 'C',
        saldo REAL DEFAULT 0,
        est_minimo_calculado REAL DEFAULT 0,
        vmd_ponderado REAL DEFAULT 0,
        preco_venda_vigente REAL DEFAULT 0,
        preco_normal REAL DEFAULT 0,
        atualizado_em TEXT NOT NULL
      );
    `);
    const inserir = db.prepare(`
      INSERT INTO compras_estoque_cache
        (produto_id, descricao, ean, curva_abc, saldo, est_minimo_calculado,
         vmd_ponderado, preco_venda_vigente, atualizado_em)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-12-10 07:00:00')
    `);
    // 1: Curva A, ruptura total, perda/dia 20 (VMD 2 × R$ 10)
    inserir.run(1, 'Dipirona 500mg', '111', 'A', 0, 60, 2, 10);
    // 2: Curva A, crítico 3d, perda/dia 90 (VMD 3 × R$ 30) — maior perda
    inserir.run(2, 'Omeprazol 20mg', '222', 'A', 3, 90, 3, 30);
    // 3: Curva A, atenção 7d, perda/dia 5 (VMD 1 × R$ 5)
    inserir.run(3, 'Losartana 50mg', '333', 'A', 7, 30, 1, 5);
    // 4: Curva B, ruptura total, perda/dia 40 (VMD 4 × R$ 10)
    inserir.run(4, 'Amoxicilina 500mg', '444', 'B', 0, 120, 4, 10);
    // 5: Curva A, sem giro (VMD 0) — fora da lista
    inserir.run(5, 'Parado sem giro', '555', 'A', 0, 30, 0, 10);
    // 6: Curva A, cobertura 10 dias — fora da lista
    inserir.run(6, 'Estoque tranquilo', '666', 'A', 20, 60, 2, 10);
    // 7: Curva A, estoque negativo — ruptura total, perda/dia 12
    inserir.run(7, 'Saldo negativo', '777', 'A', -2, 30, 2, 6);
    return db;
  }

  it('curva A padrão: só itens críticos A, ordenados por perda desc', () => {
    const db = criarBancoComCache();
    if (!db) return;
    const resultado = listarRupturaCritica(db, {});
    assert.deepEqual(
      resultado.itens.map((i) => i.produtoId),
      [2, 1, 7, 3]
    );
    assert.equal(resultado.total, 4);
    assert.deepEqual(resultado.resumo, {
      rupturaTotal: 2,
      critico3d: 1,
      atencao7d: 1,
      perdaDiariaTotal: 127
    });
    assert.equal(resultado.atualizadoEm, '2026-12-10 07:00:00');
  });

  it('filtro por curva B traz só o produto B', () => {
    const db = criarBancoComCache();
    if (!db) return;
    const resultado = listarRupturaCritica(db, { curva: 'B' });
    assert.deepEqual(resultado.itens.map((i) => i.produtoId), [4]);
    assert.equal(resultado.resumo.rupturaTotal, 1);
  });

  it('curva TODAS inclui A e B, mantendo a ordem por perda', () => {
    const db = criarBancoComCache();
    if (!db) return;
    const resultado = listarRupturaCritica(db, { curva: 'TODAS' });
    assert.deepEqual(
      resultado.itens.map((i) => i.produtoId),
      [2, 4, 1, 7, 3]
    );
    assert.equal(resultado.total, 5);
  });

  it('filtro por severidade RUPTURA_TOTAL', () => {
    const db = criarBancoComCache();
    if (!db) return;
    const resultado = listarRupturaCritica(db, { severidade: 'RUPTURA_TOTAL' });
    assert.deepEqual(resultado.itens.map((i) => i.produtoId), [1, 7]);
    // O resumo continua sobre todos os críticos da curva (antes do filtro)
    assert.equal(resultado.resumo.rupturaTotal, 2);
  });

  it('limit corta a lista após a ordenação (total segue sendo o de críticos)', () => {
    const db = criarBancoComCache();
    if (!db) return;
    const resultado = listarRupturaCritica(db, { limit: 2 });
    assert.deepEqual(resultado.itens.map((i) => i.produtoId), [2, 1]);
    assert.equal(resultado.itens.length, 2);
    assert.equal(resultado.total, 4);
  });

  it('cache vazio → lista vazia e resumo zerado', () => {
    if (!Database) {
      console.warn('[ruptura-critica.test] better-sqlite3 não resolvido — pulando teste.');
      return;
    }
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE compras_estoque_cache (
        produto_id INTEGER PRIMARY KEY,
        descricao TEXT NOT NULL,
        ean TEXT,
        curva_abc TEXT DEFAULT 'C',
        saldo REAL DEFAULT 0,
        est_minimo_calculado REAL DEFAULT 0,
        vmd_ponderado REAL DEFAULT 0,
        preco_venda_vigente REAL DEFAULT 0,
        preco_normal REAL DEFAULT 0,
        atualizado_em TEXT NOT NULL
      );
    `);
    const resultado = listarRupturaCritica(db, {});
    assert.deepEqual(resultado.itens, []);
    assert.equal(resultado.total, 0);
    assert.deepEqual(resultado.resumo, {
      rupturaTotal: 0,
      critico3d: 0,
      atencao7d: 0,
      perdaDiariaTotal: 0
    });
  });
});
