/**
 * tests/compras-duplicidade.test.js
 *
 * Issue #37 — Fase 4: Serviço unificado anti-duplicidade.
 *
 * Testes unitários 100% offline de
 * backend/services/compras-duplicidade.service.js:
 *  - janela de 14 dias (dentro/fora, borda de 14 dias, janela customizada);
 *  - EAN exato e equivalentes (belaped_equivalencias);
 *  - em_transito / recem_chegado / livre em belaped_pedidos, orders,
 *    belaped_produtos_regras e invoices;
 *  - eansForcados e filtrarItensDuplicados;
 *  - verificação completa com queryDigifarma injetada (fake) e degradação
 *    quando o Digifarma está indisponível.
 *
 * Como rodar só esta suíte:
 *   node --experimental-strip-types --test tests/compras-duplicidade.test.js
 *
 * Os testes de banco precisam do better-sqlite3 do backend; se ele não for
 * resolvido neste ambiente, esses testes são pulados com aviso (mesmo padrão
 * de tests/belaped-pesquisa-global.test.js). Os testes puros rodam sempre.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const duplicidade = require('../backend/services/compras-duplicidade.service.js');

const {
  JANELA_PADRAO_DIAS,
  normalizarEan,
  verificarDuplicidadeCarrinho,
  verificarDuplicidadeCarrinhoCompleto,
  filtrarItensDuplicados
} = duplicidade;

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

function inserirPedidoBelaped(db, { id, ean, status, diasCriacao, diasAtualizacao, distribuidora, qtd }) {
  db.prepare(
    `INSERT INTO belaped_pedidos (id, distribuidora, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    id,
    distribuidora || 'DPC',
    status,
    dataHoraISO(diasCriacao),
    dataHoraISO(diasAtualizacao != null ? diasAtualizacao : diasCriacao)
  );
  db.prepare(
    `INSERT INTO belaped_pedidos_itens (pedido_id, ean, descricao, qtd_pedida)
     VALUES (?, ?, ?, ?)`
  ).run(id, ean, 'Produto teste', qtd || 10);
}

describe('normalizarEan', () => {
  it('mantém só dígitos', () => {
    assert.equal(normalizarEan('789 1234-5678'), '78912345678');
    assert.equal(normalizarEan(''), '');
    assert.equal(normalizarEan(null), '');
  });
});

describe('janela de 14 dias', () => {
  it('JANELA_PADRAO_DIAS é 14', () => {
    assert.equal(JANELA_PADRAO_DIAS, 14);
  });

  it('pedido de 5 dias atrás é duplicata; de 20 dias atrás é livre', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    inserirPedidoBelaped(db, { id: 'p1', ean: '111', status: 'CARRINHO_GERADO', diasCriacao: 5 });
    inserirPedidoBelaped(db, { id: 'p2', ean: '222', status: 'CARRINHO_GERADO', diasCriacao: 20 });
    const rel = verificarDuplicidadeCarrinho(db, [
      { ean: '111', descricao: 'A', quantidade: 5 },
      { ean: '222', descricao: 'B', quantidade: 5 }
    ]);
    assert.equal(rel.janela_dias, 14);
    assert.equal(rel.itens.find((i) => i.ean === '111').status, 'em_transito');
    assert.equal(rel.itens.find((i) => i.ean === '222').status, 'livre');
    assert.equal(rel.tem_duplicados, true);
    assert.equal(rel.total_pendentes, 1);
    db.close();
  });

  it('borda: pedido de exatamente 14 dias atrás conta; de 15 dias não', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    inserirPedidoBelaped(db, { id: 'p1', ean: '111', status: 'EM_ANDAMENTO', diasCriacao: 14 });
    inserirPedidoBelaped(db, { id: 'p2', ean: '222', status: 'EM_ANDAMENTO', diasCriacao: 15 });
    const rel = verificarDuplicidadeCarrinho(db, [{ ean: '111' }, { ean: '222' }]);
    assert.equal(rel.itens.find((i) => i.ean === '111').status, 'em_transito');
    assert.equal(rel.itens.find((i) => i.ean === '222').status, 'livre');
    db.close();
  });

  it('janela customizada de 7 dias ignora pedido de 10 dias atrás', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    inserirPedidoBelaped(db, { id: 'p1', ean: '111', status: 'CARRINHO_GERADO', diasCriacao: 10 });
    const rel = verificarDuplicidadeCarrinho(db, [{ ean: '111' }], { janelaDias: 7 });
    assert.equal(rel.itens[0].status, 'livre');
    assert.equal(rel.janela_dias, 7);
    db.close();
  });
});

describe('classificação por fonte', () => {
  it('CANCELADO e ERRO_COMPRA são ignorados', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    inserirPedidoBelaped(db, { id: 'p1', ean: '111', status: 'CANCELADO', diasCriacao: 2 });
    inserirPedidoBelaped(db, { id: 'p2', ean: '222', status: 'ERRO_COMPRA', diasCriacao: 2 });
    const rel = verificarDuplicidadeCarrinho(db, [{ ean: '111' }, { ean: '222' }]);
    assert.equal(rel.itens[0].status, 'livre');
    assert.equal(rel.itens[1].status, 'livre');
    assert.equal(rel.tem_duplicados, false);
    db.close();
  });

  it('RECEBIDO vira recem_chegado pela data de atualização', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    // Pedido criado há 20 dias, recebido (atualizado) há 2 dias: chegou.
    inserirPedidoBelaped(db, { id: 'p1', ean: '111', status: 'RECEBIDO', diasCriacao: 20, diasAtualizacao: 2 });
    const rel = verificarDuplicidadeCarrinho(db, [{ ean: '111' }]);
    assert.equal(rel.itens[0].status, 'recem_chegado');
    assert.equal(rel.itens[0].data_chegada, dataISO(2));
    db.close();
  });

  it('regra ja_pedido_ate vigente é em_transito; vencida é livre', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    db.prepare(`INSERT INTO belaped_produtos_regras (chave_regra, ean, ja_pedido_ate) VALUES (?, ?, ?)`)
      .run('r1', '111', dataISO(-5));
    db.prepare(`INSERT INTO belaped_produtos_regras (chave_regra, ean, ja_pedido_ate) VALUES (?, ?, ?)`)
      .run('r2', '222', dataISO(1));
    const rel = verificarDuplicidadeCarrinho(db, [{ ean: '111' }, { ean: '222' }]);
    assert.equal(rel.itens[0].status, 'em_transito');
    assert.equal(rel.itens[0].match_tipo, 'regra_ja_pedido');
    assert.equal(rel.itens[1].status, 'livre');
    db.close();
  });

  it('NF lançada no Belinha vira recem_chegado (barcode direto)', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    db.prepare(`INSERT INTO invoices (id, invoice_number, supplier_name, issue_date) VALUES (?, ?, ?, ?)`)
      .run('inv1', '12345', 'DPC', dataISO(3));
    db.prepare(`INSERT INTO invoice_items (id, invoice_id, product_code, barcode, quantity) VALUES (?, ?, ?, ?, ?)`)
      .run('ii1', 'inv1', '999', '111', 20);
    const rel = verificarDuplicidadeCarrinho(db, [{ ean: '111' }]);
    assert.equal(rel.itens[0].status, 'recem_chegado');
    assert.equal(rel.itens[0].numero_nf, '12345');
    assert.equal(rel.itens[0].distribuidora, 'DPC');
    db.close();
  });

  it('NF sem barcode mapeia product_code pelo cache do Digifarma', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    db.prepare(`INSERT INTO digifarma_products_cache (produto_id, codigo_barras) VALUES (?, ?)`)
      .run(777, '111');
    db.prepare(`INSERT INTO invoices (id, invoice_number, supplier_name, issue_date) VALUES (?, ?, ?, ?)`)
      .run('inv1', '999', 'PROFARMA', dataISO(1));
    db.prepare(`INSERT INTO invoice_items (id, invoice_id, product_code, barcode, quantity) VALUES (?, ?, ?, ?, ?)`)
      .run('ii1', 'inv1', '777', '', 5);
    const rel = verificarDuplicidadeCarrinho(db, [{ ean: '111' }]);
    assert.equal(rel.itens[0].status, 'recem_chegado');
    db.close();
  });

  it('orders legado: Pendente é em_transito; Recebido é recem_chegado', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    db.prepare(`INSERT INTO orders (id, orderDate, distributor, status, items) VALUES (?, ?, ?, ?, ?)`)
      .run('o1', dataISO(4), 'SOTON', 'Pendente', JSON.stringify([{ ean: '111', quantidade: 8 }]));
    db.prepare(`INSERT INTO orders (id, orderDate, distributor, status, receiptDate, items) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('o2', dataISO(9), 'DPC', 'Recebido', dataISO(2), JSON.stringify([{ ean: '222', quantidade: 3 }]));
    const rel = verificarDuplicidadeCarrinho(db, [{ ean: '111' }, { ean: '222' }]);
    assert.equal(rel.itens[0].status, 'em_transito');
    assert.equal(rel.itens[1].status, 'recem_chegado');
    db.close();
  });
});

describe('equivalentes', () => {
  it('EAN equivalente vinculado em belaped_equivalencias é duplicata', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    db.prepare(`INSERT INTO belaped_equivalencias (ean_original, ean_substituto, principio_ativo) VALUES (?, ?, ?)`)
      .run('111', '999', 'PARACETAMOL');
    inserirPedidoBelaped(db, { id: 'p1', ean: '999', status: 'FATURADO', diasCriacao: 3 });
    const rel = verificarDuplicidadeCarrinho(db, [{ ean: '111', descricao: 'Paracetamol 500mg' }]);
    assert.equal(rel.itens[0].status, 'em_transito');
    assert.equal(rel.itens[0].match_tipo, 'equivalente');
    assert.equal(rel.itens[0].evidencias[0].ean_encontrado, '999');
    db.close();
  });
});

describe('eansForcados e filtro', () => {
  it('forçado sai dos pendentes mas fica registrado; filtro remove só os não forçados', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    inserirPedidoBelaped(db, { id: 'p1', ean: '111', status: 'CARRINHO_GERADO', diasCriacao: 2 });
    inserirPedidoBelaped(db, { id: 'p2', ean: '222', status: 'CARRINHO_GERADO', diasCriacao: 2 });
    const itens = [
      { ean: '111', descricao: 'A', quantidade: 5 },
      { ean: '222', descricao: 'B', quantidade: 5 },
      { ean: '333', descricao: 'C', quantidade: 5 }
    ];
    const rel = verificarDuplicidadeCarrinho(db, itens, { eansForcados: ['111'] });
    assert.equal(rel.total_duplicados, 2);
    assert.equal(rel.total_pendentes, 1);
    assert.equal(rel.tem_duplicados, true);
    assert.equal(rel.itens.find((i) => i.ean === '111').forcado, true);
    assert.equal(rel.itens.find((i) => i.ean === '222').forcado, false);
    const filtrado = filtrarItensDuplicados(itens, rel);
    assert.deepEqual(filtrado.itens.map((i) => i.ean), ['111', '333']);
    assert.deepEqual(filtrado.removidos.map((i) => i.ean), ['222']);
    db.close();
  });

  it('itens sem EAN passam livres e não quebram a verificação', () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    const rel = verificarDuplicidadeCarrinho(db, [{ ean: '', descricao: 'Sem EAN' }, { descricao: 'Outro' }]);
    assert.equal(rel.total_itens, 0);
    assert.equal(rel.tem_duplicados, false);
    db.close();
  });
});

describe('verificação completa (Digifarma)', () => {
  it('chegada no CAB_NOTAS vira recem_chegado com fonte ok', async () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    const fakeQueryDigifarma = async () => [
      { CAB_NOTA_ID: 1, NOTA_FISCAL: '777', DATA_EMISSAO: `${dataISO(2)} 00:00:00`, FORNECEDOR: 'DPC', COD_BARRAS: '111', ITEM_NOTAS_QUANT: 12 }
    ];
    const rel = await verificarDuplicidadeCarrinhoCompleto(db, [{ ean: '111' }], {}, fakeQueryDigifarma);
    assert.equal(rel.itens[0].status, 'recem_chegado');
    assert.equal(rel.itens[0].numero_nf, '777');
    assert.equal(rel.fontes.digifarma, 'ok');
    db.close();
  });

  it('Digifarma fora do ar degrada: relatório sai com fonte indisponivel', async () => {
    if (!Database) {
      console.warn('[skip] better-sqlite3 indisponível');
      return;
    }
    const db = criarBanco();
    inserirPedidoBelaped(db, { id: 'p1', ean: '111', status: 'CARRINHO_GERADO', diasCriacao: 2 });
    const fakeQueryDigifarma = async () => {
      throw new Error('Timeout de 15000ms excedido');
    };
    const rel = await verificarDuplicidadeCarrinhoCompleto(db, [{ ean: '111' }], {}, fakeQueryDigifarma);
    assert.equal(rel.itens[0].status, 'em_transito');
    assert.equal(rel.fontes.digifarma, 'indisponivel');
    db.close();
  });
});
