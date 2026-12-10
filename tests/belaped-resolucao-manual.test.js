/**
 * tests/belaped-resolucao-manual.test.js
 *
 * Issue #12 (P1) — Fluxo de resolução manual de pedidos BelaPed
 * AGUARDANDO_CONFIRMACAO_MANUAL e EM_ANDAMENTO travados.
 * Testes unitários isolados, 100% offline.
 *
 * Como rodar só esta suíte:
 *   node --experimental-strip-types --test tests/belaped-resolucao-manual.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * A validação pura (número do portal, motivo, travamento, elegibilidade)
 * não toca em banco e roda sempre. Os testes de persistência precisam do
 * better-sqlite3 do backend; se ele não for resolvido neste ambiente,
 * esses testes são pulados com aviso (mesmo padrão de
 * tests/asymmetric-pricing.test.js).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const resolucao = require('../backend/belaped-resolucao-manual.js');

const {
  MINUTOS_TRAVADO_EM_ANDAMENTO,
  validarNumeroPedidoPortal,
  validarMotivoCancelamento,
  idadePedidoMinutos,
  pedidoEmAndamentoTravado,
  podeConfirmarManual,
  podeCancelarManual,
  anexarObservacao,
  montarItensLancamento,
  confirmarPedidoManual,
  cancelarPedidoManual
} = resolucao;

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

/** Cria um pedido em :memory: no formato do checkout P0. */
function semearPedido(db, sobreposicao = {}) {
  const agora = new Date();
  const base = {
    id: 'pedido-teste-1',
    distribuidora: 'Profarma',
    status: 'AGUARDANDO_CONFIRMACAO_MANUAL',
    total: 350.0,
    qtd_itens: 2,
    qtd_unidades: 5,
    prazo_escolhido: '28 DDL',
    numero_pedido_portal: null,
    comprovante_url: null,
    observacoes: 'Checkout não confirmado pelo robô.',
    created_at: agora.toISOString().slice(0, 19).replace('T', ' '),
    updated_at: agora.toISOString().slice(0, 19).replace('T', ' ')
  };
  const p = { ...base, ...sobreposicao };
  db.prepare(`
    INSERT INTO belaped_pedidos (id, distribuidora, status, total, qtd_itens, qtd_unidades, prazo_escolhido, numero_pedido_portal, comprovante_url, observacoes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(p.id, p.distribuidora, p.status, p.total, p.qtd_itens, p.qtd_unidades, p.prazo_escolhido, p.numero_pedido_portal, p.comprovante_url, p.observacoes, p.created_at, p.updated_at);
  return p;
}

function semearItens(db, pedidoId) {
  const ins = db.prepare(`
    INSERT INTO belaped_pedidos_itens (pedido_id, ean, descricao, qtd_pedida, preco_cotado)
    VALUES (?, ?, ?, ?, ?)
  `);
  ins.run(pedidoId, '7891234567890', 'Dipirona 500mg/ml 20ml', 3, 50.0);
  ins.run(pedidoId, '7890987654321', 'Paracetamol 750mg 20cp', 2, 100.0);
}

function criarDbTeste() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE belaped_pedidos (
      id TEXT PRIMARY KEY, distribuidora TEXT NOT NULL, status TEXT NOT NULL,
      total REAL DEFAULT 0, qtd_itens INTEGER DEFAULT 0, qtd_unidades INTEGER DEFAULT 0,
      prazo_previsto TEXT, nf TEXT, observacoes TEXT, criado_por TEXT,
      numero_pedido_portal TEXT, comprovante_url TEXT, prazo_escolhido TEXT,
      idempotency_key TEXT UNIQUE, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE belaped_pedidos_itens (
      id INTEGER PRIMARY KEY AUTOINCREMENT, pedido_id TEXT NOT NULL, ean TEXT,
      descricao TEXT, qtd_pedida REAL DEFAULT 0, preco_cotado REAL DEFAULT 0,
      qtd_faturada REAL, preco_cobrado REAL
    );
    CREATE TABLE orders (id TEXT PRIMARY KEY);
    CREATE UNIQUE INDEX idx_belaped_pedidos_numero_portal_unico
      ON belaped_pedidos(distribuidora, numero_pedido_portal) WHERE numero_pedido_portal IS NOT NULL;
  `);
  return db;
}

/** Stub de lancarPedidoNaGuiaBelinha: registra a chamada, não toca no banco. */
function criarLancarStub() {
  const chamadas = [];
  const lancar = (args) => {
    chamadas.push(args);
    return { orderId: args.pedidoId, installments: [], arrivalForecast: '2026-12-12' };
  };
  return { lancar, chamadas };
}

function haMinutosAtras(minutos) {
  return new Date(Date.now() - minutos * 60000).toISOString().slice(0, 19).replace('T', ' ');
}

describe('validação do número real do pedido do portal', () => {
  it('aceita número com espaços nas bordas (normaliza com trim)', () => {
    const r = validarNumeroPedidoPortal('  987654  ');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.numero, '987654');
  });

  it('rejeita número ausente, vazio ou só com espaços', () => {
    for (const invalido of [null, undefined, '', '   ']) {
      assert.strictEqual(validarNumeroPedidoPortal(invalido).ok, false);
    }
  });

  it('rejeita número acima do limite de caracteres', () => {
    assert.strictEqual(validarNumeroPedidoPortal('1'.repeat(65)).ok, false);
  });
});

describe('validação do motivo do cancelamento', () => {
  it('aceita motivo válido e normaliza com trim', () => {
    const r = validarMotivoCancelamento('  Pedido duplicado no portal  ');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.motivo, 'Pedido duplicado no portal');
  });

  it('rejeita motivo ausente, vazio ou com menos de 3 caracteres', () => {
    for (const invalido of [null, undefined, '', '  ', 'ok']) {
      assert.strictEqual(validarMotivoCancelamento(invalido).ok, false);
    }
  });
});

describe('travamento de EM_ANDAMENTO (> 15 min)', () => {
  it('EM_ANDAMENTO com 20 min é travado; com 5 min não é', () => {
    assert.strictEqual(MINUTOS_TRAVADO_EM_ANDAMENTO, 15);
    assert.strictEqual(
      pedidoEmAndamentoTravado({ status: 'EM_ANDAMENTO', created_at: haMinutosAtras(20) }),
      true
    );
    assert.strictEqual(
      pedidoEmAndamentoTravado({ status: 'EM_ANDAMENTO', created_at: haMinutosAtras(5) }),
      false
    );
  });

  it('idade em minutos é calculada a partir de created_at (UTC do SQLite)', () => {
    const idade = idadePedidoMinutos({ created_at: haMinutosAtras(20) });
    assert.ok(idade !== null && idade >= 19 && idade <= 21);
    assert.strictEqual(idadePedidoMinutos({ created_at: null }), null);
    assert.strictEqual(idadePedidoMinutos({ created_at: 'data-invalida' }), null);
  });

  it('status diferente de EM_ANDAMENTO nunca é travado', () => {
    assert.strictEqual(
      pedidoEmAndamentoTravado({ status: 'AGUARDANDO_CONFIRMACAO_MANUAL', created_at: haMinutosAtras(99) }),
      false
    );
  });
});

describe('elegibilidade para confirmar/cancelar (pura)', () => {
  it('AGUARDANDO_CONFIRMACAO_MANUAL pode confirmar; EM_ANDAMENTO travado também', () => {
    assert.strictEqual(podeConfirmarManual({ status: 'AGUARDANDO_CONFIRMACAO_MANUAL' }).ok, true);
    assert.strictEqual(
      podeConfirmarManual({ status: 'EM_ANDAMENTO', created_at: haMinutosAtras(30) }).ok,
      true
    );
  });

  it('EM_ANDAMENTO recente não pode confirmar (409)', () => {
    const r = podeConfirmarManual({ status: 'EM_ANDAMENTO', created_at: haMinutosAtras(5) });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.codigo, 'PEDIDO_EM_ANDAMENTO_RECENTE');
    assert.strictEqual(r.statusHttp, 409);
  });

  it('status finalizado, cancelado ou carrinho não pode confirmar (409)', () => {
    for (const status of ['FINALIZADO_PELO_ROBO', 'FINALIZADO_PELO_USUARIO', 'CANCELADO', 'CARRINHO_GERADO', 'FATURADO']) {
      const r = podeConfirmarManual({ status });
      assert.strictEqual(r.ok, false, status);
      assert.strictEqual(r.statusHttp, 409, status);
    }
    assert.strictEqual(podeConfirmarManual(null).statusHttp, 404);
  });

  it('pedido finalizado/faturado/recebido não pode cancelar; demais podem', () => {
    for (const status of ['FINALIZADO_PELO_ROBO', 'FINALIZADO_PELO_USUARIO', 'FATURADO', 'RECEBIDO']) {
      const r = podeCancelarManual({ status });
      assert.strictEqual(r.ok, false, status);
      assert.strictEqual(r.codigo, 'CANCELAMENTO_BLOQUEADO', status);
    }
    for (const status of ['AGUARDANDO_CONFIRMACAO_MANUAL', 'EM_ANDAMENTO', 'CARRINHO_GERADO', 'ERRO_COMPRA']) {
      assert.strictEqual(podeCancelarManual({ status }).ok, true, status);
    }
    assert.strictEqual(podeCancelarManual({ status: 'CANCELADO' }).jaCancelado, true);
  });
});

describe('observações e itens do lançamento (puro)', () => {
  it('anexarObservacao preserva o histórico anterior', () => {
    assert.strictEqual(anexarObservacao('origem', 'novo'), 'origem\nnovo');
    assert.strictEqual(anexarObservacao(null, 'novo'), 'novo');
    assert.ok(anexarObservacao('x'.repeat(3000), 'novo').length <= 2000);
  });

  it('montarItensLancamento mapeia qtd_pedida/preco_cotado e descarta qtd zero', () => {
    const itens = montarItensLancamento([
      { ean: '7891234567890', descricao: 'Dipirona', qtd_pedida: 3, preco_cotado: 50 },
      { ean: null, descricao: 'Sem EAN', qtd_pedida: 0, preco_cotado: 10 },
      { ean: '7890987654321', descricao: 'Paracetamol', qtd_pedida: 2, preco_cotado: 100 }
    ]);
    assert.deepStrictEqual(itens, [
      { ean: '7891234567890', descricao: 'Dipirona', quantidade: 3, precoUnitario: 50 },
      { ean: '7890987654321', descricao: 'Paracetamol', quantidade: 2, precoUnitario: 100 }
    ]);
  });
});

describe('persistência em SQLite (DB in-memory)', () => {
  it('sem better-sqlite3, estes testes são pulados', (t) => {
    if (!Database) t.skip('better-sqlite3 não resolvido neste ambiente (procure em backend/node_modules).');
  });

  it('confirmação manual lança com o mesmo pedidoId e marca FINALIZADO_PELO_USUARIO', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      semearPedido(db);
      semearItens(db, 'pedido-teste-1');
      const { lancar, chamadas } = criarLancarStub();
      const r = confirmarPedidoManual(db, { pedidoId: 'pedido-teste-1', numeroPedido: '987654', lancar });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.jaFinalizado, false);
      assert.strictEqual(chamadas.length, 1);
      assert.strictEqual(chamadas[0].pedidoId, 'pedido-teste-1');
      assert.strictEqual(chamadas[0].numeroPedido, '987654');
      assert.strictEqual(chamadas[0].distribuidora, 'Profarma');
      assert.strictEqual(chamadas[0].valorTotal, 350);
      assert.strictEqual(chamadas[0].itens.length, 2);
      const pedido = db.prepare('SELECT * FROM belaped_pedidos WHERE id = ?').get('pedido-teste-1');
      assert.strictEqual(pedido.status, 'FINALIZADO_PELO_USUARIO');
      assert.strictEqual(pedido.numero_pedido_portal, '987654');
      assert.match(pedido.observacoes, /Confirmado manualmente.*#987654/);
    } finally {
      db.close();
    }
  });

  it('confirmação manual é idempotente: replay não lança de novo', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      semearPedido(db);
      semearItens(db, 'pedido-teste-1');
      const { lancar, chamadas } = criarLancarStub();
      const r1 = confirmarPedidoManual(db, { pedidoId: 'pedido-teste-1', numeroPedido: '987654', lancar });
      assert.strictEqual(r1.ok, true);
      const r2 = confirmarPedidoManual(db, { pedidoId: 'pedido-teste-1', numeroPedido: '987654', lancar });
      assert.strictEqual(r2.ok, true);
      assert.strictEqual(r2.jaFinalizado, true);
      assert.strictEqual(chamadas.length, 1, 'o lançamento só pode acontecer uma vez');
    } finally {
      db.close();
    }
  });

  it('rejeita confirmação sem número do portal e não altera o pedido', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      semearPedido(db);
      const { lancar, chamadas } = criarLancarStub();
      for (const numero of ['', '   ', null]) {
        const r = confirmarPedidoManual(db, { pedidoId: 'pedido-teste-1', numeroPedido: numero, lancar });
        assert.strictEqual(r.ok, false, JSON.stringify(numero));
        assert.strictEqual(r.statusHttp, 400, JSON.stringify(numero));
        assert.strictEqual(r.codigo, 'NUMERO_INVALIDO', JSON.stringify(numero));
      }
      assert.strictEqual(chamadas.length, 0);
      const pedido = db.prepare('SELECT * FROM belaped_pedidos WHERE id = ?').get('pedido-teste-1');
      assert.strictEqual(pedido.status, 'AGUARDANDO_CONFIRMACAO_MANUAL');
    } finally {
      db.close();
    }
  });

  it('EM_ANDAMENTO travado confirma; EM_ANDAMENTO recente é rejeitado', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      semearPedido(db, { id: 'pedido-travado', status: 'EM_ANDAMENTO', created_at: haMinutosAtras(30) });
      semearPedido(db, { id: 'pedido-recente', status: 'EM_ANDAMENTO', created_at: haMinutosAtras(5) });
      const { lancar, chamadas } = criarLancarStub();
      const rTravado = confirmarPedidoManual(db, { pedidoId: 'pedido-travado', numeroPedido: '111', lancar });
      assert.strictEqual(rTravado.ok, true);
      const rRecente = confirmarPedidoManual(db, { pedidoId: 'pedido-recente', numeroPedido: '222', lancar });
      assert.strictEqual(rRecente.ok, false);
      assert.strictEqual(rRecente.codigo, 'PEDIDO_EM_ANDAMENTO_RECENTE');
      assert.strictEqual(chamadas.length, 1);
    } finally {
      db.close();
    }
  });

  it('rejeita número do portal já usado por outro pedido da mesma distribuidora', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      semearPedido(db, { id: 'pedido-a', numero_pedido_portal: '555' });
      semearPedido(db, { id: 'pedido-b', status: 'AGUARDANDO_CONFIRMACAO_MANUAL' });
      const { lancar, chamadas } = criarLancarStub();
      const r = confirmarPedidoManual(db, { pedidoId: 'pedido-b', numeroPedido: '555', lancar });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.codigo, 'NUMERO_PORTAL_DUPLICADO');
      assert.strictEqual(r.statusHttp, 409);
      assert.strictEqual(chamadas.length, 0);
    } finally {
      db.close();
    }
  });

  it('não relança quando o financeiro já existe em orders (retentativa)', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      semearPedido(db);
      db.prepare('INSERT INTO orders (id) VALUES (?)').run('pedido-teste-1');
      const { lancar, chamadas } = criarLancarStub();
      const r = confirmarPedidoManual(db, { pedidoId: 'pedido-teste-1', numeroPedido: '987654', lancar });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(chamadas.length, 0);
      assert.strictEqual(r.lancamento.jaExistente, true);
      const pedido = db.prepare('SELECT * FROM belaped_pedidos WHERE id = ?').get('pedido-teste-1');
      assert.strictEqual(pedido.status, 'FINALIZADO_PELO_USUARIO');
    } finally {
      db.close();
    }
  });

  it('falha do lançamento não altera o pedido (422)', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      semearPedido(db);
      const r = confirmarPedidoManual(db, {
        pedidoId: 'pedido-teste-1',
        numeroPedido: '987654',
        lancar: () => null
      });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.codigo, 'LANCAMENTO_FALHOU');
      assert.strictEqual(r.statusHttp, 422);
      const pedido = db.prepare('SELECT * FROM belaped_pedidos WHERE id = ?').get('pedido-teste-1');
      assert.strictEqual(pedido.status, 'AGUARDANDO_CONFIRMACAO_MANUAL');
    } finally {
      db.close();
    }
  });

  it('cancelamento manual marca CANCELADO com motivo e não lança financeiro', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      semearPedido(db);
      const { lancar, chamadas } = criarLancarStub();
      const r = cancelarPedidoManual(db, { pedidoId: 'pedido-teste-1', motivo: 'Pedido duplicado no portal' });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.jaCancelado, false);
      assert.strictEqual(chamadas.length, 0);
      const pedido = db.prepare('SELECT * FROM belaped_pedidos WHERE id = ?').get('pedido-teste-1');
      assert.strictEqual(pedido.status, 'CANCELADO');
      assert.match(pedido.observacoes, /Cancelado manualmente.*Pedido duplicado no portal/);
      assert.match(pedido.observacoes, /Checkout não confirmado pelo robô/);
    } finally {
      db.close();
    }
  });

  it('cancelamento sem motivo é rejeitado e não altera o pedido', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      semearPedido(db);
      for (const motivo of ['', '  ', 'ok', null]) {
        const r = cancelarPedidoManual(db, { pedidoId: 'pedido-teste-1', motivo });
        assert.strictEqual(r.ok, false, JSON.stringify(motivo));
        assert.strictEqual(r.statusHttp, 400, JSON.stringify(motivo));
      }
      const pedido = db.prepare('SELECT * FROM belaped_pedidos WHERE id = ?').get('pedido-teste-1');
      assert.strictEqual(pedido.status, 'AGUARDANDO_CONFIRMACAO_MANUAL');
    } finally {
      db.close();
    }
  });

  it('cancelamento é idempotente e pedido finalizado não pode cancelar', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      semearPedido(db);
      const r1 = cancelarPedidoManual(db, { pedidoId: 'pedido-teste-1', motivo: 'Duplicado' });
      assert.strictEqual(r1.ok, true);
      const r2 = cancelarPedidoManual(db, { pedidoId: 'pedido-teste-1', motivo: 'Duplicado' });
      assert.strictEqual(r2.ok, true);
      assert.strictEqual(r2.jaCancelado, true);

      semearPedido(db, { id: 'pedido-finalizado', status: 'FINALIZADO_PELO_ROBO', numero_pedido_portal: '777' });
      const r3 = cancelarPedidoManual(db, { pedidoId: 'pedido-finalizado', motivo: 'Tentar cancelar' });
      assert.strictEqual(r3.ok, false);
      assert.strictEqual(r3.codigo, 'CANCELAMENTO_BLOQUEADO');
      assert.strictEqual(r3.statusHttp, 409);
    } finally {
      db.close();
    }
  });

  it('pedido inexistente retorna 404 nos dois fluxos', { skip: !Database }, () => {
    const db = criarDbTeste();
    try {
      const { lancar } = criarLancarStub();
      const r1 = confirmarPedidoManual(db, { pedidoId: 'inexistente', numeroPedido: '123', lancar });
      assert.strictEqual(r1.ok, false);
      assert.strictEqual(r1.statusHttp, 404);
      const r2 = cancelarPedidoManual(db, { pedidoId: 'inexistente', motivo: 'Teste' });
      assert.strictEqual(r2.ok, false);
      assert.strictEqual(r2.statusHttp, 404);
    } finally {
      db.close();
    }
  });
});
