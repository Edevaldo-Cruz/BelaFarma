/**
 * tests/belaped-pesquisa-global.test.js
 *
 * Issue #31 — Fase 5: Guias por Distribuidora, Busca Global "Já foi pedido?"
 * & Triagem de Faltas.
 *
 * Testes unitários 100% offline de backend/belaped-pesquisa-global.js:
 *  - busca por princípio ativo (via belaped_equivalencias — o cache NÃO tem
 *    essa coluna, então o princípio é resolvido para EANs e depois buscado
 *    no cache);
 *  - já-pedido (pedido em aberto por distribuidora, usado no badge do guia);
 *  - equivalentes (grupo + cobertura de estoque via serviço existente);
 *  - gancho da duplicidade (Fase 4 ainda não implementada).
 *
 * Como rodar só esta suíte:
 *   node --experimental-strip-types --test tests/belaped-pesquisa-global.test.js
 *
 * Os testes de banco precisam do better-sqlite3 do backend; se ele não for
 * resolvido neste ambiente, esses testes são pulados com aviso (mesmo padrão
 * de tests/belaped-resolucao-manual.test.js). Os testes puros rodam sempre.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pesquisaGlobal = require('../backend/belaped-pesquisa-global.js');

const {
  JANELA_DUPLICIDADE_DIAS,
  montarGanchoDuplicidade,
  pedidoEmAberto,
  contarAbertosPorDistribuidora,
  coletarEansPorPrincipioAtivo,
  buscarPrincipioAtivoPorEan,
  extrairPrincipioAtivo,
  buscarEquivalentesDoProduto
} = pesquisaGlobal;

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

// O serviço de equivalentes exige better-sqlite3 no carregamento (via
// backend/database.js); sem ele neste ambiente, a extração de princípio
// ativo fica indisponível e esses testes são pulados (mesmo padrão do banco).
let equivalentesService = null;
try {
  equivalentesService = require('../backend/services/compras-equivalentes.service');
} catch (errServico) {
  equivalentesService = null;
}

describe('gancho da duplicidade (Fase 4)', () => {
  it('expõe o gancho documentado: não verificado, janela de 14 dias', () => {
    const gancho = montarGanchoDuplicidade();
    assert.equal(gancho.verificada, false);
    assert.equal(gancho.janela_dias, 14);
    assert.equal(gancho.janela_dias, JANELA_DUPLICIDADE_DIAS);
    assert.match(gancho.servico, /compras-duplicidade\.service\.js/);
    assert.match(gancho.motivo, /Fase 4/);
  });
});

describe('pedido em aberto (badge do guia por distribuidora)', () => {
  it('EM_ANDAMENTO, AGUARDANDO_CONFIRMACAO_MANUAL e CARRINHO_GERADO estão em aberto', () => {
    assert.equal(pedidoEmAberto('EM_ANDAMENTO'), true);
    assert.equal(pedidoEmAberto('AGUARDANDO_CONFIRMACAO_MANUAL'), true);
    assert.equal(pedidoEmAberto('CARRINHO_GERADO'), true);
    assert.equal(pedidoEmAberto('FINALIZADO_PELO_USUARIO'), true);
    assert.equal(pedidoEmAberto('ERRO_COMPRA'), true);
  });

  it('FATURADO, RECEBIDO e CANCELADO são finais (não contam no badge)', () => {
    assert.equal(pedidoEmAberto('FATURADO'), false);
    assert.equal(pedidoEmAberto('RECEBIDO'), false);
    assert.equal(pedidoEmAberto('CANCELADO'), false);
    assert.equal(pedidoEmAberto('recebido'), false);
  });

  it('conta abertos por distribuidora, ignorando os finais', () => {
    const contagem = contarAbertosPorDistribuidora([
      { distribuidora: 'Profarma', status: 'EM_ANDAMENTO' },
      { distribuidora: 'Profarma', status: 'AGUARDANDO_CONFIRMACAO_MANUAL' },
      { distribuidora: 'Profarma', status: 'RECEBIDO' },
      { distribuidora: 'Panpharma', status: 'CANCELADO' },
      { distribuidora: 'Panpharma', status: 'FINALIZADO_PELO_ROBO' }
    ]);
    assert.deepEqual(contagem, { Profarma: 2, Panpharma: 1 });
  });

  it('lista vazia devolve contagem vazia', () => {
    assert.deepEqual(contarAbertosPorDistribuidora([]), {});
    assert.deepEqual(contarAbertosPorDistribuidora(null), {});
  });
});

describe('princípio ativo derivado da descrição (puro)', () => {
  it('extrai DIPIRONA da descrição', { skip: !equivalentesService }, () => {
    const principio = extrairPrincipioAtivo('DIPIRONA SODICA 500MG/ML GOTAS 20ML');
    assert.ok(typeof principio === 'string' && principio.length > 0);
    assert.match(principio.toUpperCase(), /DIPIRONA/);
  });

  it('extrai PARACETAMOL da descrição', { skip: !equivalentesService }, () => {
    const principio = extrairPrincipioAtivo('PARACETAMOL 750MG COMPRIMIDOS 20 COMP');
    assert.ok(typeof principio === 'string' && principio.length > 0);
    assert.match(principio.toUpperCase(), /PARACETAMOL/);
  });

  it('descrição sem princípio reconhecível devolve null', () => {
    assert.equal(extrairPrincipioAtivo(''), null);
    assert.equal(extrairPrincipioAtivo(null), null);
  });
});

/** Semeia o mínimo necessário em :memory: para os testes de banco. */
function semearBancoDb(db) {
  db.exec(`
    CREATE TABLE compras_estoque_cache (
      produto_id INTEGER PRIMARY KEY,
      descricao TEXT NOT NULL,
      apresentacao TEXT,
      ean TEXT,
      curva_abc TEXT DEFAULT 'C',
      saldo REAL DEFAULT 0,
      est_minimo_calculado REAL DEFAULT 0,
      est_minimo_digifarma REAL DEFAULT 0,
      custo_unitario REAL DEFAULT 0,
      ultima_compra_valor REAL DEFAULT 0,
      vmd_ponderado REAL DEFAULT 0,
      categoria_id INTEGER DEFAULT 0
    );
    CREATE TABLE belaped_equivalencias (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ean_original TEXT NOT NULL,
      ean_substituto TEXT NOT NULL,
      descricao_original TEXT,
      descricao_substituto TEXT,
      laboratorio TEXT,
      principio_ativo TEXT,
      origem_portal TEXT,
      data_vinculo TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(ean_original, ean_substituto)
    );
    CREATE TABLE compras_grupos_equivalentes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome_grupo TEXT,
      principio_ativo TEXT,
      dosagem TEXT,
      unidades_embalagem INTEGER,
      forma_farmaceutica TEXT,
      chave_canonica TEXT,
      origem TEXT DEFAULT 'auto',
      est_minimo_grupo REAL DEFAULT 0
    );
    CREATE TABLE compras_produtos_equivalentes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grupo_id INTEGER,
      produto_id INTEGER,
      ean TEXT,
      descricao TEXT,
      laboratorio TEXT,
      manual_override INTEGER DEFAULT 0
    );
  `);
  db.prepare(
    `INSERT INTO compras_estoque_cache
     (produto_id, descricao, apresentacao, ean, curva_abc, saldo, vmd_ponderado, categoria_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(1, 'DIPIRONA SODICA 500MG/ML GOTAS 20ML', 'GOTAS 20ML', '7891234567890', 'A', 0, 2, 0);
  db.prepare(
    `INSERT INTO compras_estoque_cache
     (produto_id, descricao, apresentacao, ean, curva_abc, saldo, vmd_ponderado, categoria_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(2, 'DIPIRONA SODICA 500MG COMPRIMIDOS 20 COMP', 'COMP 20', '7891234567891', 'A', 12, 2, 0);
  db.prepare(
    `INSERT INTO compras_estoque_cache
     (produto_id, descricao, apresentacao, ean, curva_abc, saldo, vmd_ponderado, categoria_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(3, 'PARACETAMOL 750MG COMPRIMIDOS 20 COMP', 'COMP 20', '7891234567892', 'B', 5, 1, 0);
  db.prepare(
    `INSERT INTO belaped_equivalencias
     (ean_original, ean_substituto, descricao_original, descricao_substituto, principio_ativo)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    '7891234567890',
    '7891234567891',
    'DIPIRONA SODICA 500MG/ML GOTAS 20ML',
    'DIPIRONA SODICA 500MG COMPRIMIDOS 20 COMP',
    'DIPIRONA SODICA'
  );
  db.prepare(
    `INSERT INTO compras_grupos_equivalentes
     (nome_grupo, principio_ativo, dosagem, unidades_embalagem, forma_farmaceutica, chave_canonica, origem)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('DIPIRONA SODICA 500MG', 'DIPIRONA SODICA', '500MG', 20, 'COMPRIMIDO', 'dipirona-500mg', 'teste');
  db.prepare(
    `INSERT INTO compras_produtos_equivalentes
     (grupo_id, produto_id, ean, descricao, laboratorio)
     VALUES (?, ?, ?, ?, ?)`
  ).run(1, 1, '7891234567890', 'DIPIRONA SODICA 500MG/ML GOTAS 20ML', 'EMS');
  db.prepare(
    `INSERT INTO compras_produtos_equivalentes
     (grupo_id, produto_id, ean, descricao, laboratorio)
     VALUES (?, ?, ?, ?, ?)`
  ).run(1, 2, '7891234567891', 'DIPIRONA SODICA 500MG COMPRIMIDOS 20 COMP', 'EMS');
  return db;
}

describe('princípio ativo via belaped_equivalencias (banco)', () => {
  it('resolve EANs pelo princípio ativo', { skip: !Database }, () => {
    const db = semearBancoDb(new Database(':memory:'));
    const eans = coletarEansPorPrincipioAtivo(db, 'DIPIRONA');
    assert.ok(eans.includes('7891234567890'));
    assert.ok(eans.includes('7891234567891'));
    assert.deepEqual(coletarEansPorPrincipioAtivo(db, 'IBUPROFENO'), []);
    assert.deepEqual(coletarEansPorPrincipioAtivo(db, ''), []);
    db.close();
  });

  it('busca o princípio ativo registrado para um EAN', { skip: !Database }, () => {
    const db = semearBancoDb(new Database(':memory:'));
    assert.equal(buscarPrincipioAtivoPorEan(db, '7891234567890'), 'DIPIRONA SODICA');
    assert.equal(buscarPrincipioAtivoPorEan(db, '7891234567891'), 'DIPIRONA SODICA');
    assert.equal(buscarPrincipioAtivoPorEan(db, '7891234567892'), null);
    db.close();
  });

  it('sem o banco, as funções devolvem vazio sem lançar exceção', () => {
    assert.deepEqual(coletarEansPorPrincipioAtivo(null, 'DIPIRONA'), []);
    assert.equal(buscarPrincipioAtivoPorEan(null, '7891234567890'), null);
  });

  it('lógica de EANs por princípio ativo com banco simulado (sem better-sqlite3)', () => {
    // Emula o mínimo da API better-sqlite3 para as duas consultas usadas.
    const equivalencias = [
      { ean_original: '7891234567890', ean_substituto: '7891234567891', principio_ativo: 'DIPIRONA SODICA' },
      { ean_original: '7891234567892', ean_substituto: '7891234567892', principio_ativo: 'PARACETAMOL' }
    ];
    const dbFalso = {
      prepare(sql) {
        if (sql.includes('principio_ativo LIKE')) {
          return {
            all: (like) => {
              const termo = String(like).replace(/%/g, '').toUpperCase();
              return equivalencias.filter((l) =>
                String(l.principio_ativo || '').toUpperCase().includes(termo)
              );
            }
          };
        }
        return {
          get: (ean) =>
            equivalencias.find((l) => l.ean_original === ean || l.ean_substituto === ean) || null
        };
      }
    };
    assert.deepEqual(coletarEansPorPrincipioAtivo(dbFalso, 'DIPIRONA').sort(), [
      '7891234567890',
      '7891234567891'
    ]);
    assert.deepEqual(coletarEansPorPrincipioAtivo(dbFalso, 'PARACETAMOL'), ['7891234567892']);
    assert.deepEqual(coletarEansPorPrincipioAtivo(dbFalso, 'IBUPROFENO'), []);
    assert.equal(buscarPrincipioAtivoPorEan(dbFalso, '7891234567891'), 'DIPIRONA SODICA');
    assert.equal(buscarPrincipioAtivoPorEan(dbFalso, '0000000000000'), null);
  });
});

describe('equivalentes do produto (banco)', () => {
  it('encontra o grupo e lista o equivalente com estoque', { skip: !Database }, () => {
    const db = semearBancoDb(new Database(':memory:'));
    const eq = buscarEquivalentesDoProduto(db, {
      produto_id: 1,
      ean: '7891234567890',
      descricao: 'DIPIRONA SODICA 500MG/ML GOTAS 20ML',
      saldo: 0
    });
    assert.equal(eq.tem_grupo, true);
    assert.equal(eq.quantidade_produtos, 2);
    assert.equal(eq.saldo_total_grupo, 12);
    assert.equal(eq.equivalentes_com_estoque.length, 1);
    assert.equal(eq.equivalentes_com_estoque[0].ean, '7891234567891');
    assert.equal(eq.equivalentes_com_estoque[0].saldo, 12);
    db.close();
  });

  it('produto sem grupo devolve tem_grupo false sem lançar exceção', { skip: !Database }, () => {
    const db = semearBancoDb(new Database(':memory:'));
    const eq = buscarEquivalentesDoProduto(db, {
      produto_id: 3,
      ean: '7891234567892',
      descricao: 'PARACETAMOL 750MG COMPRIMIDOS 20 COMP',
      saldo: 5
    });
    assert.equal(eq.tem_grupo, false);
    assert.deepEqual(eq.equivalentes_com_estoque, []);
    db.close();
  });

  it('sem banco ou sem produto, devolve sem grupo sem lançar exceção', () => {
    assert.deepEqual(buscarEquivalentesDoProduto(null, { produto_id: 1 }).tem_grupo, false);
    assert.deepEqual(buscarEquivalentesDoProduto(null, null).tem_grupo, false);
  });
});
