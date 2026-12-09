/**
 * backend/belaped-compra-segura.js
 * Helpers do P0 de checkout do BelaPed (item 2) — usados por belaped-endpoints.js.
 *
 * Responsabilidades:
 *  - Normalizar e validar os itens do carrinho no servidor (EAN, quantidade,
 *    preço unitário, prazo) e recalcular o total como Σ qtd × precoUnitario.
 *    O total enviado pelo cliente NUNCA é usado.
 *  - Idempotência da compra: chave do cliente ou derivada por SHA-256
 *    (distribuidora + itens ordenados + total recalculado + prazo), sem
 *    data/hora, para que o reenvio devolva o pedido existente sem rodar o
 *    robô de novo.
 *  - Trava em memória por distribuidora (checkoutEmAndamento): no máximo
 *    uma compra em andamento por distribuidora.
 *  - Persistência do pedido EM_ANDAMENTO (com itens) antes do robô e
 *    atualização para AGUARDANDO_CONFIRMACAO_MANUAL quando o robô não
 *    confirma a compra (nunca inventa número de pedido do portal).
 *
 * Não executa robôs, não acessa produção e não contém credenciais.
 */

const crypto = require('crypto');

/** Normaliza o nome da distribuidora para uso como chave (trava/idempotência). */
function normalizarDistribuidora(distribuidora) {
  return String(distribuidora || '').trim().toUpperCase();
}

/** EAN válido: 13 dígitos (EAN-13) ou 8 dígitos (EAN-8). Aceita com ou sem formatação. */
function validarEan(ean) {
  const digitos = String(ean == null ? '' : ean).replace(/\D/g, '');
  return /^(?:\d{8}|\d{13})$/.test(digitos) ? digitos : null;
}

/**
 * Normaliza um item do carrinho aceitando os mesmos aliases do item 1
 * (backend/belaped-checkout.js :: normalizarItemEsperado):
 *   ean:         ean | codigoEan | codigo | codBarras
 *   descricao:   descricao | nome | produto | titulo
 *   quantidade:  quantidade | qtd | qty
 *   preco:       preco | precoUnitario | valor | valorUnitario
 * Retorna o item normalizado ou { erro } quando inválido.
 */
function normalizarItem(raw) {
  if (!raw || typeof raw !== 'object') return { erro: 'Item inválido.' };
  const ean = validarEan(raw.ean ?? raw.codigoEan ?? raw.codigo ?? raw.codBarras);
  if (!ean) return { erro: 'EAN inválido (esperado EAN-8 ou EAN-13 com dígitos).' };
  const descricao = String(raw.descricao ?? raw.nome ?? raw.produto ?? raw.titulo ?? '').trim();
  if (!descricao) return { erro: `Descrição obrigatória (EAN ${ean}).` };
  const quantidade = Number(raw.quantidade ?? raw.qtd ?? raw.qty);
  if (!Number.isInteger(quantidade) || quantidade < 1 || quantidade > 10000) {
    return { erro: `Quantidade inválida para ${descricao} (EAN ${ean}): esperado inteiro entre 1 e 10000.` };
  }
  const precoUnitario = Number(raw.preco ?? raw.precoUnitario ?? raw.valor ?? raw.valorUnitario);
  if (!Number.isFinite(precoUnitario) || precoUnitario < 0) {
    return { erro: `Preço unitário inválido para ${descricao} (EAN ${ean}): esperado número >= 0.` };
  }
  return {
    ean,
    descricao,
    quantidade,
    precoUnitario: Number(precoUnitario.toFixed(2)),
    // Aliases mantidos para os consumidores existentes (checkout, lançamento):
    preco: Number(precoUnitario.toFixed(2)),
    valor: Number(precoUnitario.toFixed(2)),
    qtd: quantidade,
    total: Number((quantidade * precoUnitario).toFixed(2))
  };
}

/**
 * Normaliza e valida a lista de itens e recalcula o total no servidor.
 * Retorna { ok: true, itens, total } ou { ok: false, erro }.
 */
function normalizarItens(itensBrutos) {
  if (!Array.isArray(itensBrutos) || itensBrutos.length === 0) {
    return { ok: false, erro: 'Carrinho sem itens.' };
  }
  const itens = [];
  for (const raw of itensBrutos) {
    const item = normalizarItem(raw);
    if (item.erro) return { ok: false, erro: item.erro };
    itens.push(item);
  }
  const total = Number(itens.reduce((s, it) => s + it.quantidade * it.precoUnitario, 0).toFixed(2));
  return { ok: true, itens, total };
}

/**
 * Valida o prazo escolhido: precisa conter ao menos um dígito
 * (ex.: "28 DDL", "7/14/21"). Retorna o prazo normalizado ou { erro }.
 * Quando ausente, usa o padrão '28 DDL'.
 */
function validarPrazoEscolhido(prazoEscolhido) {
  const prazo = String(prazoEscolhido == null || prazoEscolhido === '' ? '28 DDL' : prazoEscolhido).trim();
  if (!/\d/.test(prazo)) return { ok: false, erro: 'prazoEscolhido inválido: esperado prazo com dígitos (ex.: "28 DDL").' };
  return { ok: true, prazo };
}

/**
 * Deriva a chave de idempotência por SHA-256 de:
 * distribuidora normalizada + EANs/quantidades/preços ordenados por EAN
 * + total recalculado + prazo. Sem data/hora: o mesmo pedido gera a
 * mesma chave em reenvios.
 */
function derivarIdempotencyKey({ distribuidora, itens, total, prazoEscolhido }) {
  const canonico = {
    distribuidora: normalizarDistribuidora(distribuidora),
    itens: [...itens]
      .map((it) => ({ ean: it.ean, qtd: it.quantidade, preco: Number(it.precoUnitario).toFixed(2) }))
      .sort((a, b) => (a.ean < b.ean ? -1 : a.ean > b.ean ? 1 : 0)),
    total: Number(total).toFixed(2),
    prazo: String(prazoEscolhido || '').trim()
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonico)).digest('hex');
}

// ─── Trava por distribuidora (em memória) ────────────────────────────────────
// Mapa: distribuidora normalizada -> pedidoId em andamento. Garante no máximo
// uma compra em andamento por distribuidora; liberada no finally do checkout.
const checkoutEmAndamento = new Map();

function adquirirTravaCheckout(distribuidora, pedidoId) {
  const chave = normalizarDistribuidora(distribuidora);
  if (checkoutEmAndamento.has(chave)) return { ok: false, pedidoIdEmAndamento: checkoutEmAndamento.get(chave) };
  checkoutEmAndamento.set(chave, pedidoId);
  return { ok: true };
}

function liberarTravaCheckout(distribuidora, pedidoId) {
  const chave = normalizarDistribuidora(distribuidora);
  // Só libera se a trava ainda for deste pedido (não derruba uma trava nova).
  if (checkoutEmAndamento.get(chave) === pedidoId) checkoutEmAndamento.delete(chave);
}

// ─── Persistência do pedido (belaped_pedidos) ────────────────────────────────

function buscarPedidoPorIdempotencyKey(db, idempotencyKey) {
  if (!idempotencyKey) return null;
  try {
    return db.prepare('SELECT * FROM belaped_pedidos WHERE idempotency_key = ?').get(String(idempotencyKey)) || null;
  } catch (e) {
    // Coluna ainda inexistente em bancos antigos sem a migração: trata como ausente.
    return null;
  }
}

/**
 * Insere o pedido como EM_ANDAMENTO com a chave de idempotência e os itens
 * normalizados, em transação. Lança o erro de UNIQUE para o chamador tratar
 * como replay (retornar o pedido existente) em caso de corrida.
 */
function inserirPedidoEmAndamento(db, { pedidoId, distribuidora, total, prazoEscolhido, idempotencyKey, itens }) {
  const qtdUnidades = itens.reduce((s, it) => s + it.quantidade, 0);
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO belaped_pedidos (
        id, distribuidora, status, total, qtd_itens, qtd_unidades,
        idempotency_key, prazo_escolhido, created_at, updated_at
      ) VALUES (?, ?, 'EM_ANDAMENTO', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(pedidoId, distribuidora, Number(total.toFixed(2)), itens.length, qtdUnidades, idempotencyKey, prazoEscolhido);
    const ins = db.prepare(`
      INSERT INTO belaped_pedidos_itens (pedido_id, ean, descricao, qtd_pedida, preco_cotado)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const it of itens) ins.run(pedidoId, it.ean, it.descricao, it.quantidade, it.precoUnitario);
  });
  tx();
}

/** Erro de violação de UNIQUE do SQLite (corrida de idempotência). */
function ehViolacaoUnique(err) {
  return !!err && (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(String(err.message || '')));
}

/**
 * Robô não confirmou a compra: marca o pedido como
 * AGUARDANDO_CONFIRMACAO_MANUAL, guardando o número do portal SÓ se o robô
 * o retornou (nunca inventado), o comprovante e o motivo. Não lança
 * orders/boletos — isso só acontece no caminho de sucesso.
 */
function atualizarPedidoAguardandoConfirmacao(db, { pedidoId, numeroPedido, comprovanteUrl, motivo }) {
  db.prepare(`
    UPDATE belaped_pedidos
    SET status = 'AGUARDANDO_CONFIRMACAO_MANUAL',
        numero_pedido_portal = COALESCE(?, numero_pedido_portal),
        comprovante_url = COALESCE(?, comprovante_url),
        observacoes = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    numeroPedido ? String(numeroPedido) : null,
    comprovanteUrl || null,
    motivo ? String(motivo).slice(0, 500) : 'Checkout não confirmado pelo robô; requer conferência manual no portal.',
    pedidoId
  );
}

module.exports = {
  normalizarDistribuidora,
  validarEan,
  normalizarItem,
  normalizarItens,
  validarPrazoEscolhido,
  derivarIdempotencyKey,
  checkoutEmAndamento,
  adquirirTravaCheckout,
  liberarTravaCheckout,
  buscarPedidoPorIdempotencyKey,
  inserirPedidoEmAndamento,
  ehViolacaoUnique,
  atualizarPedidoAguardandoConfirmacao
};
