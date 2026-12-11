/**
 * tests/motores-integrados.test.js
 *
 * Issue #36 — Fase 6: Motores de faltas, oportunidades e equivalentes
 * totalmente integrados.
 *
 * Testes unitários 100% offline de
 * backend/services/motores-integrados.service.js:
 *  - anotação de duplicidade em lotes (em_transito / recem_chegado / livre);
 *  - cobertura por equivalentes (belaped_equivalencias);
 *  - janela padrão de 14 dias e janela customizada (7 dias, como a Vigia);
 *  - separação livres x cobertos (p/ auto-shortages, promo e Horácio);
 *  - motivo legível p/ UI e motivo_rejeicao;
 *  - degradação graciosa sem banco ou sem serviço (indisponivel/sem_ean).
 *
 * Como rodar só esta suíte:
 *   node --experimental-strip-types --test tests/motores-integrados.test.js
 *
 * Os testes de banco precisam do better-sqlite3 do backend; se ele não for
 * resolvido neste ambiente, esses testes são pulados com aviso (mesmo padrão
 * de tests/compras-duplicidade.test.js). Os testes puros rodam sempre.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const motores = require('../backend/services/motores-integrados.service.js');

const {
  JANELA_PADRAO_DIAS,
  normalizarEan,
  formatarDataBr,
  resumirEvidencia,
  motivoDuplicidade,
  verificarLote,
  anotarDuplicidadeEmItens,
  separarCobertos
} = motores;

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

function dataISO(diasAtras) {
  const d = new Date();
  d.setDate(d.getDate() - diasAtras);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dataHoraISO(diasAtras) {
  return `${dataISO(diasAtras)} 10:00:00`;
}

function criarBanco() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE belaped_pedidos (
      id TEXT PRIMARY KEY, distribuidora TEXT, status TEXT,
      created_at TEXT, updated_at TEXT, numero_pedido_portal TEXT, nf TEXT
    );
    CREATE TABLE belaped_pedidos_itens (
      id INTEGER PRIMARY KEY AUTOINCREMENT, pedido_id TEXT, ean TEXT,
      descricao TEXT, qtd_pedida REAL, qtd_faturada REAL
    );
    CREATE TABLE orders (
      id TEXT PRIMARY KEY, orderDate TEXT, distributor TEXT, status TEXT,
      invoiceNumber TEXT, receiptDate TEXT, items TEXT
    );
    CREATE TABLE belaped_produtos_regras (
      chave_regra TEXT PRIMARY KEY, ean TEXT, ja_pedido_ate TEXT
    );
    CREATE TABLE invoices (
      id TEXT PRIMARY KEY, invoice_number TEXT, supplier_name TEXT,
      issue_date TEXT
    );
    CREATE TABLE invoice_items (
      id TEXT PRIMARY KEY, invoice_id TEXT, product_code TEXT,
      barcode TEXT, quantity REAL
    );
    CREATE TABLE digifarma_products_cache (
      produto_id INTEGER PRIMARY KEY, codigo_barras TEXT
    );
    CREATE TABLE belaped_equivalencias (
      ean_original TEXT, ean_substituto TEXT, principio_ativo TEXT
    );
  `);
  return db;
}

function inserirPedidoBelaped(db, { id, ean, status, diasCriacao, distribuidora }) {
  db.prepare(
    `INSERT INTO belaped_pedidos (id, distribuidora, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(id, distribuidora || 'DPC', status, dataHoraISO(diasCriacao), dataHoraISO(diasCriacao));
  db.prepare(
    `INSERT INTO belaped_pedidos_itens (pedido_id, ean, descricao, qtd_pedida)
     VALUES (?, ?, ?, ?)`
  ).run(id, ean, 'Produto teste', 10);
}

function inserirNotaFiscal(db, { id, barcode, diasEmissao, numero }) {
  db.prepare(
    `INSERT INTO invoices (id, invoice_number, supplier_name, issue_date)
     VALUES (?, ?, ?, ?)`
  ).run(id, numero || '12345', 'Distribuidora Teste', dataISO(diasEmissao));
  db.prepare(
    `INSERT INTO invoice_items (id, invoice_id, product_code, barcode, quantity)
     VALUES (?, ?, ?, ?, ?)`
  ).run(`${id}-item`, id, 'COD1', barcode, 5);
}

describe('constantes e utilitários puros', () => {
  it('janela padrão é 14 dias, igual à Fase 4', () => {
    assert.equal(JANELA_PADRAO_DIAS, 14);
  });

  it('normalizarEan mantém só dígitos', () => {
    assert.equal(normalizarEan('789 1234-5678'), '78912345678');
    assert.equal(normalizarEan(''), '');
    assert.equal(normalizarEan(null), '');
  });

  it('formatarDataBr converte ISO para DD/MM/YYYY', () => {
    assert.equal(formatarDataBr('2026-12-10'), '10/12/2026');
    assert.equal(formatarDataBr('2026-12-10 10:00:00'), '10/12/2026');
    assert.equal(formatarDataBr(''), '');
    assert.equal(formatarDataBr(null), '');
  });

  it('resumirEvidencia keeps only safe fields', () => {
    const r = resumirEvidencia({ fonte: 'belaped_pedidos', status: 'em_transito', match_tipo: 'ean_exato', ean_encontrado: '789', distribuidora: 'DPC', data: '2026-12-10', quantidade: 10, numero_pedido: 'p1', numero_pedido_portal: '99', numero_nf: null, data_chegada: null, detalhe: 'x', segredo: 'nao-vazar' });
    assert.equal(r.fonte, 'belaped_pedidos');
    assert.equal(r.segredo, undefined);
    assert.equal(resumirEvidencia(null), null);
  });

  it('motivoDuplicidade descreve em_transito exato com distribuidora e data', () => {
    const m = motivoDuplicidade({ duplicidade_status: 'em_transito', duplicidade_match_tipo: 'ean_exato', duplicidade_distribuidora: 'DPC', duplicidade_data: '2026-12-10', duplicidade_numero_pedido_portal: '7788' });
    assert.equal(m, 'Já pedido na DPC em 10/12/2026 (pedido 7788) — a caminho');
  });

  it('motivoDuplicidade marca equivalente em_transito', () => {
    const m = motivoDuplicidade({ duplicidade_status: 'em_transito', duplicidade_match_tipo: 'equivalente', duplicidade_distribuidora: 'Oriente', duplicidade_data: '2026-12-09' });
    assert.match(m, /Equivalente já pedido na Oriente em 09\/12\/2026/);
  });

  it('motivoDuplicidade descreve recem_chegado com NF', () => {
    const m = motivoDuplicidade({ duplicidade_status: 'recem_chegado', duplicidade_match_tipo: 'ean_exato', duplicidade_numero_nf: '456', duplicidade_data_chegada: '2026-12-08' });
    assert.equal(m, 'Já chegou via NF 456 em 08/12/2026');
  });

  it('motivoDuplicidade retorna null quando livre/sem_ean/indisponivel', () => {
    assert.equal(motivoDuplicidade({ duplicidade_status: 'livre' }), null);
    assert.equal(motivoDuplicidade({ duplicidade_status: 'sem_ean' }), null);
    assert.equal(motivoDuplicidade({ duplicidade_status: 'indisponivel' }), null);
    assert.equal(motivoDuplicidade(null), null);
  });
});

describe('verificarLote sem banco', () => {
  it('sem db retorna indisponivel sem lançar exceção', () => {
    const r = verificarLote(null, [{ ean: '7891234567890' }]);
    assert.equal(r.indisponivel, true);
    assert.equal(r.porEan.size, 0);
    assert.equal(r.relatorio, null);
  });
});

describe('anotarDuplicidadeEmItens sem banco', () => {
  it('sem db anota indisponivel e não bloqueia', () => {
    const itens = [{ ean: '7891234567890', descricao: 'Produto A' }];
    const { resumo } = anotarDuplicidadeEmItens(null, itens);
    assert.equal(itens[0].duplicidade_status, 'indisponivel');
    assert.equal(itens[0].duplicidade_coberto, false);
    assert.equal(resumo.indisponivel, 1);
  });

  it('item sem EAN vira sem_ean', () => {
    const itens = [{ descricao: 'Sem código' }, { ean: '', descricao: 'Vazio' }];
    const { resumo } = anotarDuplicidadeEmItens(null, itens);
    assert.equal(itens[0].duplicidade_status, 'sem_ean');
    assert.equal(itens[1].duplicidade_status, 'sem_ean');
    assert.equal(resumo.sem_ean, 2);
  });
});

describe('anotarDuplicidadeEmItens com banco', () => {
  it('pula testes de banco quando better-sqlite3 não está disponível', (t) => {
    if (!Database) t.skip('better-sqlite3 não resolvido neste ambiente');
  });

  it('marca em_transito por pedido BelaPed exato e livre para os demais', () => {
    if (!Database) return;
    const db = criarBanco();
    inserirPedidoBelaped(db, { id: 'p1', ean: '7891111111111', status: 'EM_ANDAMENTO', diasCriacao: 3 });
    const itens = [
      { ean: '7891111111111', descricao: 'Pedido há 3 dias' },
      { ean: '7892222222222', descricao: 'Nunca pedido' }
    ];
    const { resumo } = anotarDuplicidadeEmItens(db, itens);
    assert.equal(itens[0].duplicidade_status, 'em_transito');
    assert.equal(itens[0].duplicidade_coberto, true);
    assert.equal(itens[0].duplicidade_match_tipo, 'ean_exato');
    assert.equal(itens[0].duplicidade_distribuidora, 'DPC');
    assert.match(itens[0].duplicidade_motivo || '', /Já pedido na DPC/);
    assert.equal(itens[1].duplicidade_status, 'livre');
    assert.equal(itens[1].duplicidade_coberto, false);
    assert.equal(resumo.em_transito, 1);
    assert.equal(resumo.livres, 1);
    assert.equal(resumo.total_verificados, 2);
    db.close();
  });

  it('marca recem_chegado por NF lançada no Belinha', () => {
    if (!Database) return;
    const db = criarBanco();
    inserirNotaFiscal(db, { id: 'nf1', barcode: '7893333333333', diasEmissao: 5, numero: '98765' });
    const itens = [{ ean: '7893333333333', descricao: 'Chegou via NF' }];
    anotarDuplicidadeEmItens(db, itens);
    assert.equal(itens[0].duplicidade_status, 'recem_chegado');
    assert.equal(itens[0].duplicidade_coberto, true);
    assert.equal(itens[0].duplicidade_numero_nf, '98765');
    assert.match(itens[0].duplicidade_motivo || '', /Já chegou via NF 98765/);
    db.close();
  });

  it('cobre por equivalente (belaped_equivalencias) com match_tipo equivalente', () => {
    if (!Database) return;
    const db = criarBanco();
    inserirPedidoBelaped(db, { id: 'p2', ean: '7894444444444', status: 'FATURADO', diasCriacao: 2 });
    db.prepare(`INSERT INTO belaped_equivalencias (ean_original, ean_substituto, principio_ativo) VALUES (?, ?, ?)`).run('7895555555555', '7894444444444', 'PARACETAMOL');
    const itens = [{ ean: '7895555555555', descricao: 'Equivalente do pedido' }];
    const { resumo } = anotarDuplicidadeEmItens(db, itens);
    assert.equal(itens[0].duplicidade_status, 'em_transito');
    assert.equal(itens[0].duplicidade_match_tipo, 'equivalente');
    assert.equal(itens[0].duplicidade_coberto, true);
    assert.equal(resumo.cobertos_por_equivalente, 1);
    db.close();
  });

  it('janela de 7 dias não cobre pedido de 10 dias atrás; a de 14 cobre', () => {
    if (!Database) return;
    const db = criarBanco();
    inserirPedidoBelaped(db, { id: 'p3', ean: '7896666666666', status: 'EM_ANDAMENTO', diasCriacao: 10 });
    const itens7 = [{ ean: '7896666666666', descricao: 'Pedido há 10 dias' }];
    anotarDuplicidadeEmItens(db, itens7, { janelaDias: 7 });
    assert.equal(itens7[0].duplicidade_status, 'livre');
    const itens14 = [{ ean: '7896666666666', descricao: 'Pedido há 10 dias' }];
    anotarDuplicidadeEmItens(db, itens14, { janelaDias: 14 });
    assert.equal(itens14[0].duplicidade_status, 'em_transito');
    db.close();
  });

  it('não remove campos existentes do item', () => {
    if (!Database) return;
    const db = criarBanco();
    const itens = [{ ean: '7897777777777', descricao: 'X', qtd_sugerida_7d: 12, saldo: 0, preco_1: 9.9 }];
    anotarDuplicidadeEmItens(db, itens);
    assert.equal(itens[0].qtd_sugerida_7d, 12);
    assert.equal(itens[0].saldo, 0);
    assert.equal(itens[0].preco_1, 9.9);
    db.close();
  });
});

describe('separarCobertos', () => {
  it('sem db devolve tudo como livre', () => {
    const { livres, cobertos } = separarCobertos(null, [{ ean: '7891' }, { ean: '7892' }]);
    assert.equal(livres.length, 2);
    assert.equal(cobertos.length, 0);
  });

  it('com banco separa em_transito/recem_chegado dos livres', () => {
    if (!Database) return;
    const db = criarBanco();
    inserirPedidoBelaped(db, { id: 'p4', ean: '7898888888888', status: 'EM_ANDAMENTO', diasCriacao: 1 });
    inserirNotaFiscal(db, { id: 'nf2', barcode: '7899999999999', diasEmissao: 2, numero: '111' });
    const itens = [
      { ean: '7898888888888', descricao: 'Em trânsito' },
      { ean: '7899999999999', descricao: 'Chegou' },
      { ean: '7890000000000', descricao: 'Livre' }
    ];
    const { livres, cobertos, resumo } = separarCobertos(db, itens);
    assert.equal(cobertos.length, 2);
    assert.equal(livres.length, 1);
    assert.equal(resumo.em_transito, 1);
    assert.equal(resumo.recem_chegados, 1);
    db.close();
  });
});
