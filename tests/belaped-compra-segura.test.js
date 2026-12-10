/**
 * tests/belaped-compra-segura.test.js
 *
 * Issue #8 — Regressão P0 checkout BelaPed: backend/belaped-compra-segura.js.
 * Testes unitários isolados, 100% offline (sem rede, sem portais reais, sem DB real).
 *
 * Como rodar só esta suíte:
 *   npm run test:regressao
 *   node --experimental-strip-types --test tests/belaped-compra-segura.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * Cobertura:
 *  - normalização/validação de EAN e itens (aliases, limites, erros);
 *  - recálculo de total no servidor (o total do cliente nunca é usado);
 *  - idempotência SHA-256 independente da ordem dos itens;
 *  - trava em memória por distribuidora;
 *  - persistência EM_ANDAMENTO -> AGUARDANDO_CONFIRMACAO_MANUAL e violação UNIQUE.
 *
 * Os testes de persistência precisam do better-sqlite3 do backend; se ele não
 * for resolvido neste ambiente, esses testes são pulados com aviso (mesmo
 * padrão de tests/asymmetric-pricing.test.js).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const compraSegura = require('../backend/belaped-compra-segura.js');

const {
  normalizarDistribuidora,
  validarEan,
  normalizarItem,
  normalizarItens,
  validarPrazoEscolhido,
  derivarIdempotencyKey,
  adquirirTravaCheckout,
  liberarTravaCheckout,
  buscarPedidoPorIdempotencyKey,
  inserirPedidoEmAndamento,
  ehViolacaoUnique,
  atualizarPedidoAguardandoConfirmacao
} = compraSegura;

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

/** Itens normalizados de exemplo: 2x R$ 10,00 + 1x R$ 5,50 = R$ 25,50. */
function itensExemplo() {
  const r = normalizarItens([
    { ean: '7891234567890', descricao: 'Dipirona 500mg', quantidade: 2, preco: 10.0 },
    { ean: '7890000000001', descricao: 'Paracetamol 750mg', quantidade: 1, preco: 5.5 }
  ]);
  assert.strictEqual(r.ok, true);
  return r.itens;
}

describe('validarEan — EAN-8 e EAN-13, com ou sem formatação', () => {
  it('aceita EAN-13 com 13 dígitos', () => {
    assert.strictEqual(validarEan('7891234567890'), '7891234567890');
  });

  it('aceita EAN-8 com 8 dígitos', () => {
    assert.strictEqual(validarEan('12345678'), '12345678');
  });

  it('remove formatação (espaços, traços) antes de validar', () => {
    assert.strictEqual(validarEan('7891 2345 6789-0'), '7891234567890');
    assert.strictEqual(validarEan('789.123.456.789-0'), '7891234567890');
  });

  it('aceita número como entrada', () => {
    assert.strictEqual(validarEan(7891234567890), '7891234567890');
  });

  it('rejeita EAN com 12, 14 ou outro tamanho', () => {
    assert.strictEqual(validarEan('789123456789'), null);
    assert.strictEqual(validarEan('78912345678901'), null);
    assert.strictEqual(validarEan('1234567'), null);
  });

  it('rejeita letras, vazio, null e undefined', () => {
    assert.strictEqual(validarEan('78912345678AB'), null);
    assert.strictEqual(validarEan(''), null);
    assert.strictEqual(validarEan(null), null);
    assert.strictEqual(validarEan(undefined), null);
  });
});

describe('normalizarDistribuidora — chave de trava/idempotência', () => {
  it('remove espaços e deixa em maiúsculas', () => {
    assert.strictEqual(normalizarDistribuidora('  profarma '), 'PROFARMA');
    assert.strictEqual(normalizarDistribuidora('dPc'), 'DPC');
  });

  it('vazio/null vira string vazia', () => {
    assert.strictEqual(normalizarDistribuidora(''), '');
    assert.strictEqual(normalizarDistribuidora(null), '');
  });
});

describe('normalizarItem — aliases, limites e erros', () => {
  it('normaliza item completo e calcula o total da linha', () => {
    const item = normalizarItem({ ean: '7891234567890', descricao: 'Dipirona', quantidade: 3, preco: 10 });
    assert.strictEqual(item.ean, '7891234567890');
    assert.strictEqual(item.descricao, 'Dipirona');
    assert.strictEqual(item.quantidade, 3);
    assert.strictEqual(item.precoUnitario, 10);
    assert.strictEqual(item.total, 30);
    assert.strictEqual(item.qtd, 3);
  });

  it('aceita os aliases (codigoEan, qtd, valorUnitario, etc.)', () => {
    const item = normalizarItem({ codigoEan: '7891234567890', nome: 'Dipirona', qtd: 2, valorUnitario: 7.5 });
    assert.strictEqual(item.ean, '7891234567890');
    assert.strictEqual(item.descricao, 'Dipirona');
    assert.strictEqual(item.quantidade, 2);
    assert.strictEqual(item.precoUnitario, 7.5);

    const item2 = normalizarItem({ codBarras: '12345678', titulo: 'Item B', qty: 1, valor: 3.25 });
    assert.strictEqual(item2.ean, '12345678');
    assert.strictEqual(item2.descricao, 'Item B');
    assert.strictEqual(item2.precoUnitario, 3.25);
  });

  it('arredonda o preço unitário para 2 casas', () => {
    assert.strictEqual(normalizarItem({ ean: '12345678', descricao: 'X', quantidade: 1, preco: 10.999 }).precoUnitario, 11);
    assert.strictEqual(normalizarItem({ ean: '12345678', descricao: 'X', quantidade: 1, preco: 10.125 }).precoUnitario, 10.13);
  });

  it('aceita preço zero (item bonificado)', () => {
    assert.strictEqual(normalizarItem({ ean: '12345678', descricao: 'Brinde', quantidade: 1, preco: 0 }).precoUnitario, 0);
  });

  it('rejeita EAN inválido', () => {
    assert.match(normalizarItem({ ean: '123', descricao: 'X', quantidade: 1, preco: 1 }).erro, /EAN inválido/);
  });

  it('rejeita item sem descrição', () => {
    assert.match(normalizarItem({ ean: '12345678', quantidade: 1, preco: 1 }).erro, /Descrição obrigatória/);
  });

  it('rejeita quantidade 0, acima de 10000 e não inteira', () => {
    assert.match(normalizarItem({ ean: '12345678', descricao: 'X', quantidade: 0, preco: 1 }).erro, /Quantidade inválida/);
    assert.match(normalizarItem({ ean: '12345678', descricao: 'X', quantidade: 10001, preco: 1 }).erro, /Quantidade inválida/);
    assert.match(normalizarItem({ ean: '12345678', descricao: 'X', quantidade: 1.5, preco: 1 }).erro, /Quantidade inválida/);
  });

  it('rejeita preço negativo ou ausente', () => {
    assert.match(normalizarItem({ ean: '12345678', descricao: 'X', quantidade: 1, preco: -1 }).erro, /Preço unitário inválido/);
    assert.match(normalizarItem({ ean: '12345678', descricao: 'X', quantidade: 1 }).erro, /Preço unitário inválido/);
  });

  it('rejeita item que não é objeto', () => {
    assert.ok(normalizarItem(null).erro);
    assert.ok(normalizarItem('texto').erro);
  });
});

describe('normalizarItens — recálculo de total no servidor', () => {
  it('recalcula o total como soma de qtd x preço unitário', () => {
    const r = normalizarItens([
      { ean: '7891234567890', descricao: 'A', quantidade: 2, preco: 10 },
      { ean: '7890000000001', descricao: 'B', quantidade: 1, preco: 5.5 }
    ]);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.total, 25.5);
    assert.strictEqual(r.itens.length, 2);
  });

  it('o total do cliente nunca é usado: campo extra valorTotal é ignorado', () => {
    const r = normalizarItens([
      { ean: '7891234567890', descricao: 'A', quantidade: 2, preco: 10, valorTotal: 9999.99 }
    ]);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.total, 20);
  });

  it('rejeita carrinho vazio, null ou sem array', () => {
    assert.strictEqual(normalizarItens([]).ok, false);
    assert.strictEqual(normalizarItens(null).ok, false);
    assert.strictEqual(normalizarItens('nada').ok, false);
    assert.match(normalizarItens([]).erro, /Carrinho sem itens/);
  });

  it('rejeita quando qualquer item é inválido', () => {
    const r = normalizarItens([
      { ean: '7891234567890', descricao: 'A', quantidade: 1, preco: 1 },
      { ean: '123', descricao: 'B', quantidade: 1, preco: 1 }
    ]);
    assert.strictEqual(r.ok, false);
    assert.match(r.erro, /EAN inválido/);
  });
});

describe('validarPrazoEscolhido — prazo precisa de dígitos (aqui)', () => {
  it('aceita prazo com dígitos', () => {
    assert.deepStrictEqual(validarPrazoEscolhido('28 DDL'), { ok: true, prazo: '28 DDL' });
    assert.deepStrictEqual(validarPrazoEscolhido('7/14/21'), { ok: true, prazo: '7/14/21' });
  });

  it('ausente ou vazio usa o padrão 28 DDL', () => {
    assert.deepStrictEqual(validarPrazoEscolhido(''), { ok: true, prazo: '28 DDL' });
    assert.deepStrictEqual(validarPrazoEscolhido(null), { ok: true, prazo: '28 DDL' });
    assert.deepStrictEqual(validarPrazoEscolhido(undefined), { ok: true, prazo: '28 DDL' });
  });

  it('rejeita prazo sem dígitos: prazo textual é validado no checkout, não aqui', () => {
    assert.strictEqual(validarPrazoEscolhido('à vista').ok, false);
    assert.strictEqual(validarPrazoEscolhido('pix').ok, false);
  });
});

describe('derivarIdempotencyKey — SHA-256 sem data/hora', () => {
  const base = { distribuidora: 'Profarma', itens: itensExemplo(), total: 25.5, prazoEscolhido: '28 DDL' };

  it('é determinística: mesma entrada gera a mesma chave', () => {
    assert.strictEqual(derivarIdempotencyKey(base), derivarIdempotencyKey(base));
  });

  it('é independente da ordem dos itens', () => {
    const invertida = { ...base, itens: [...base.itens].reverse() };
    assert.strictEqual(derivarIdempotencyKey(base), derivarIdempotencyKey(invertida));
  });

  it('muda quando muda total, prazo ou distribuidora', () => {
    assert.notStrictEqual(derivarIdempotencyKey(base), derivarIdempotencyKey({ ...base, total: 25.51 }));
    assert.notStrictEqual(derivarIdempotencyKey(base), derivarIdempotencyKey({ ...base, prazoEscolhido: '7 DDL' }));
    assert.notStrictEqual(derivarIdempotencyKey(base), derivarIdempotencyKey({ ...base, distribuidora: 'DPC' }));
  });

  it('distribuidora é normalizada (caixa não muda a chave)', () => {
    assert.strictEqual(
      derivarIdempotencyKey(base),
      derivarIdempotencyKey({ ...base, distribuidora: '  profarma ' })
    );
  });

  it('formato: 64 caracteres hexadecimais', () => {
    assert.match(derivarIdempotencyKey(base), /^[0-9a-f]{64}$/);
  });
});

describe('trava em memória por distribuidora', () => {
  it('primeira aquisição passa; segunda na mesma distribuidora é negada', () => {
    const dist = 'TRAVA-TESTE-1';
    try {
      assert.deepStrictEqual(adquirirTravaCheckout(dist, 'pedido-1'), { ok: true });
      const segunda = adquirirTravaCheckout(dist, 'pedido-2');
      assert.strictEqual(segunda.ok, false);
      assert.strictEqual(segunda.pedidoIdEmAndamento, 'pedido-1');
    } finally {
      liberarTravaCheckout(dist, 'pedido-1');
    }
  });

  it('distribuidoras diferentes não se bloqueiam', () => {
    try {
      assert.deepStrictEqual(adquirirTravaCheckout('TRAVA-TESTE-2A', 'pedido-1'), { ok: true });
      assert.deepStrictEqual(adquirirTravaCheckout('TRAVA-TESTE-2B', 'pedido-2'), { ok: true });
    } finally {
      liberarTravaCheckout('TRAVA-TESTE-2A', 'pedido-1');
      liberarTravaCheckout('TRAVA-TESTE-2B', 'pedido-2');
    }
  });

  it('a trava é por nome normalizado (caixa/espaço não criam outra trava)', () => {
    try {
      assert.deepStrictEqual(adquirirTravaCheckout('Trava-Teste-3', 'pedido-1'), { ok: true });
      assert.strictEqual(adquirirTravaCheckout('  TRAVA-TESTE-3 ', 'pedido-2').ok, false);
    } finally {
      liberarTravaCheckout('trava-teste-3', 'pedido-1');
    }
  });

  it('liberar com pedidoId errado não derruba a trava; com o certo, libera', () => {
    const dist = 'TRAVA-TESTE-4';
    adquirirTravaCheckout(dist, 'pedido-1');
    liberarTravaCheckout(dist, 'pedido-outro');
    assert.strictEqual(adquirirTravaCheckout(dist, 'pedido-2').ok, false);
    liberarTravaCheckout(dist, 'pedido-1');
    assert.deepStrictEqual(adquirirTravaCheckout(dist, 'pedido-2'), { ok: true });
    liberarTravaCheckout(dist, 'pedido-2');
  });
});

describe('buscarPedidoPorIdempotencyKey — sem DB real', () => {
  it('chave vazia retorna null sem tocar no banco', () => {
    assert.strictEqual(buscarPedidoPorIdempotencyKey({}, null), null);
    assert.strictEqual(buscarPedidoPorIdempotencyKey({}, ''), null);
  });

  it('banco sem a coluna (banco antigo) retorna null em vez de lançar', () => {
    const dbQueLanca = { prepare() { throw new Error('no such column: idempotency_key'); } };
    assert.strictEqual(buscarPedidoPorIdempotencyKey(dbQueLanca, 'abc123'), null);
  });
});

describe('ehViolacaoUnique — detecção de corrida de idempotência', () => {
  it('reconhece erro de UNIQUE por código e por mensagem', () => {
    assert.strictEqual(ehViolacaoUnique({ code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'x' }), true);
    assert.strictEqual(ehViolacaoUnique({ message: 'UNIQUE constraint failed: belaped_pedidos.idempotency_key' }), true);
  });

  it('não confunde outros erros com violação UNIQUE', () => {
    assert.strictEqual(ehViolacaoUnique({ code: 'SQLITE_ERROR', message: 'no such table' }), false);
    assert.strictEqual(ehViolacaoUnique(null), false);
    assert.strictEqual(ehViolacaoUnique(new Error('outro erro')), false);
  });
});

describe('persistência em SQLite (DB in-memory)', () => {
  it('sem better-sqlite3, estes testes são pulados', (t) => {
    if (!Database) t.skip('better-sqlite3 não resolvido neste ambiente (procure em backend/node_modules).');
  });

  function criarBanco() {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE belaped_pedidos (
        id TEXT PRIMARY KEY, distribuidora TEXT, status TEXT, total REAL,
        qtd_itens INTEGER, qtd_unidades INTEGER, idempotency_key TEXT UNIQUE,
        prazo_escolhido TEXT, numero_pedido_portal TEXT, comprovante_url TEXT,
        observacoes TEXT, created_at TEXT, updated_at TEXT
      );
      CREATE TABLE belaped_pedidos_itens (
        pedido_id TEXT, ean TEXT, descricao TEXT, qtd_pedida INTEGER, preco_cotado REAL
      );
    `);
    return db;
  }

  it('inserir EM_ANDAMENTO persiste pedido + itens; buscar devolve o pedido', { skip: !Database }, () => {
    const db = criarBanco();
    try {
      const itens = itensExemplo();
      const chave = derivarIdempotencyKey({ distribuidora: 'Profarma', itens, total: 25.5, prazoEscolhido: '28 DDL' });
      inserirPedidoEmAndamento(db, {
        pedidoId: 'teste-pedido-1', distribuidora: 'Profarma', total: 25.5,
        prazoEscolhido: '28 DDL', idempotencyKey: chave, itens
      });

      const pedido = buscarPedidoPorIdempotencyKey(db, chave);
      assert.ok(pedido);
      assert.strictEqual(pedido.id, 'teste-pedido-1');
      assert.strictEqual(pedido.status, 'EM_ANDAMENTO');
      assert.strictEqual(pedido.total, 25.5);
      assert.strictEqual(pedido.qtd_itens, 2);
      assert.strictEqual(pedido.qtd_unidades, 3);
      assert.strictEqual(pedido.prazo_escolhido, '28 DDL');

      const itensDb = db.prepare('SELECT * FROM belaped_pedidos_itens WHERE pedido_id = ?').all('teste-pedido-1');
      assert.strictEqual(itensDb.length, 2);
      assert.deepStrictEqual(
        itensDb.map((r) => [r.ean, r.qtd_pedida, r.preco_cotado]).sort(),
        [['7890000000001', 1, 5.5], ['7891234567890', 2, 10]]
      );
    } finally {
      db.close();
    }
  });

  it('atualizar para AGUARDANDO_CONFIRMACAO_MANUAL nunca inventa número do portal', { skip: !Database }, () => {
    const db = criarBanco();
    try {
      const itens = itensExemplo();
      const chave = derivarIdempotencyKey({ distribuidora: 'DPC', itens, total: 25.5, prazoEscolhido: '28 DDL' });
      inserirPedidoEmAndamento(db, {
        pedidoId: 'teste-pedido-2', distribuidora: 'DPC', total: 25.5,
        prazoEscolhido: '28 DDL', idempotencyKey: chave, itens
      });

      // Robô não confirmou e não retornou número: o número fica NULL.
      atualizarPedidoAguardandoConfirmacao(db, {
        pedidoId: 'teste-pedido-2', numeroPedido: null, comprovanteUrl: null, motivo: 'confirmacao-incompleta: numero-pedido-nao-detectado'
      });
      let pedido = db.prepare('SELECT * FROM belaped_pedidos WHERE id = ?').get('teste-pedido-2');
      assert.strictEqual(pedido.status, 'AGUARDANDO_CONFIRMACAO_MANUAL');
      assert.strictEqual(pedido.numero_pedido_portal, null);
      assert.match(pedido.observacoes, /confirmacao-incompleta/);

      // Quando o robô retorna um número real, ele é guardado.
      atualizarPedidoAguardandoConfirmacao(db, {
        pedidoId: 'teste-pedido-2', numeroPedido: '987654', comprovanteUrl: null, motivo: 'conferência manual'
      });
      pedido = db.prepare('SELECT * FROM belaped_pedidos WHERE id = ?').get('teste-pedido-2');
      assert.strictEqual(pedido.numero_pedido_portal, '987654');
    } finally {
      db.close();
    }
  });

  it('motivo maior que 500 caracteres é truncado', { skip: !Database }, () => {
    const db = criarBanco();
    try {
      const itens = itensExemplo();
      const chave = derivarIdempotencyKey({ distribuidora: 'DPC', itens, total: 25.5, prazoEscolhido: '28 DDL' });
      inserirPedidoEmAndamento(db, {
        pedidoId: 'teste-pedido-3', distribuidora: 'DPC', total: 25.5,
        prazoEscolhido: '28 DDL', idempotencyKey: chave, itens
      });
      atualizarPedidoAguardandoConfirmacao(db, {
        pedidoId: 'teste-pedido-3', numeroPedido: null, comprovanteUrl: null, motivo: 'x'.repeat(800)
      });
      const pedido = db.prepare('SELECT * FROM belaped_pedidos WHERE id = ?').get('teste-pedido-3');
      assert.strictEqual(pedido.observacoes.length, 500);
    } finally {
      db.close();
    }
  });

  it('segunda inserção com a mesma chave viola UNIQUE (replay, não duplicata)', { skip: !Database }, () => {
    const db = criarBanco();
    try {
      const itens = itensExemplo();
      const chave = derivarIdempotencyKey({ distribuidora: 'Profarma', itens, total: 25.5, prazoEscolhido: '28 DDL' });
      inserirPedidoEmAndamento(db, {
        pedidoId: 'teste-pedido-4', distribuidora: 'Profarma', total: 25.5,
        prazoEscolhido: '28 DDL', idempotencyKey: chave, itens
      });

      let erro = null;
      try {
        inserirPedidoEmAndamento(db, {
          pedidoId: 'teste-pedido-5', distribuidora: 'Profarma', total: 25.5,
          prazoEscolhido: '28 DDL', idempotencyKey: chave, itens
        });
      } catch (e) {
        erro = e;
      }
      assert.ok(erro, 'a segunda inserção deveria lançar erro de UNIQUE');
      assert.strictEqual(ehViolacaoUnique(erro), true);

      // O pedido original continua sendo o devolvido pelo replay.
      const pedido = buscarPedidoPorIdempotencyKey(db, chave);
      assert.strictEqual(pedido.id, 'teste-pedido-4');
      assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM belaped_pedidos').get().n, 1);
    } finally {
      db.close();
    }
  });
});
