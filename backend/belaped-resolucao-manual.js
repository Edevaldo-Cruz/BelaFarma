/**
 * backend/belaped-resolucao-manual.js
 * Resolução manual de pedidos BelaPed AGUARDANDO_CONFIRMACAO_MANUAL e
 * EM_ANDAMENTO travados (Issue #12, P1).
 *
 * Contexto (P0 checkout, PR #2): quando o robô não confirma a compra, o
 * pedido fica como AGUARDANDO_CONFIRMACAO_MANUAL sem lançar financeiro, e
 * pedidos em execução ficam como EM_ANDAMENTO. Este helper fecha o ciclo
 * operacional: o operador confere o pedido no portal da distribuidora e
 * informa o número REAL do pedido (nunca inventado) para lançar orders +
 * boletos com o MESMO pedidoId, ou cancela o pedido com motivo.
 *
 * Regras de segurança:
 *  - O número do pedido do portal é obrigatório e validado; nunca é
 *    inventado, gerado ou reaproveitado de outro pedido.
 *  - Idempotência: confirmar um pedido já FINALIZADO_PELO_ROBO ou
 *    FINALIZADO_PELO_USUARIO não duplica o lançamento financeiro; se a
 *    linha em `orders` já existir, o lançamento não é refeito.
 *  - O número do portal é único por distribuidora (índice
 *    idx_belaped_pedidos_numero_portal_unico): outro pedido com o mesmo
 *    número na mesma distribuidora é rejeitado (409).
 *  - Cancelar nunca lança financeiro e exige motivo obrigatório.
 *  - EM_ANDAMENTO só pode ser resolvido manualmente depois de travado
 *    (mais de 15 minutos sem atualização), para não disputar com um robô
 *    que ainda esteja executando a compra.
 *  - Não executa robôs, não acessa produção e não contém credenciais.
 *
 * Este módulo não importa o router nem o `db` global: recebe o `db`
 * (better-sqlite3) e, na confirmação, uma função `lancar` injetada pelo
 * chamador (em produção: lancarPedidoNaGuiaBelinha, de
 * backend/belaped-endpoints.js). Isso permite testar o fluxo inteiro
 * offline com SQLite `:memory:` e um stub de lançamento.
 */

const MINUTOS_TRAVADO_EM_ANDAMENTO = 15;
const STATUS_FINALIZADOS = ['FINALIZADO_PELO_ROBO', 'FINALIZADO_PELO_USUARIO'];
const STATUS_NAO_CANCELAVEIS = ['FINALIZADO_PELO_ROBO', 'FINALIZADO_PELO_USUARIO', 'FATURADO', 'RECEBIDO'];
const LIMITE_OBSERVACOES = 2000;
const LIMITE_NUMERO_PORTAL = 64;
const LIMITE_MOTIVO = 500;

/** Valida o número real do pedido no portal (obrigatório, sem inventar). */
function validarNumeroPedidoPortal(numero) {
  const n = String(numero == null ? '' : numero).trim();
  if (!n) return { ok: false, erro: 'Informe o número real do pedido no portal da distribuidora.' };
  if (n.length > LIMITE_NUMERO_PORTAL) {
    return { ok: false, erro: `Número do pedido inválido (máximo de ${LIMITE_NUMERO_PORTAL} caracteres).` };
  }
  if (/[\u0000-\u001F\u007F]/.test(n)) {
    return { ok: false, erro: 'Número do pedido inválido (caracteres de controle não permitidos).' };
  }
  return { ok: true, numero: n };
}

/** Valida o motivo do cancelamento manual (obrigatório). */
function validarMotivoCancelamento(motivo) {
  const m = String(motivo == null ? '' : motivo).trim();
  if (!m) return { ok: false, erro: 'Informe o motivo do cancelamento.' };
  if (m.length < 3) return { ok: false, erro: 'Motivo do cancelamento muito curto (mínimo de 3 caracteres).' };
  if (m.length > LIMITE_MOTIVO) {
    return { ok: false, erro: `Motivo do cancelamento inválido (máximo de ${LIMITE_MOTIVO} caracteres).` };
  }
  return { ok: true, motivo: m };
}

/** Converte created_at do SQLite ('YYYY-MM-DD HH:MM:SS', UTC) em Date. */
function parseDataCriacao(valor) {
  if (!valor) return null;
  const s = String(valor).trim().replace(' ', 'T');
  const comFuso = /([+-]\d{2}:?\d{2}|Z)$/.test(s) ? s : `${s}Z`;
  const d = new Date(comFuso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Idade do pedido em minutos (null quando created_at é inválido/ausente). */
function idadePedidoMinutos(pedido, agoraMs = Date.now()) {
  const d = parseDataCriacao(pedido && pedido.created_at);
  if (!d) return null;
  return (agoraMs - d.getTime()) / 60000;
}

/** EM_ANDAMENTO travado: em execução há mais de 15 minutos. */
function pedidoEmAndamentoTravado(pedido, agoraMs = Date.now()) {
  if (!pedido || pedido.status !== 'EM_ANDAMENTO') return false;
  const idade = idadePedidoMinutos(pedido, agoraMs);
  // Sem created_at confiável, não considerar travado: o robô pode ainda
  // estar executando e a resolução manual disputaria com ele.
  if (idade === null) return false;
  return idade > MINUTOS_TRAVADO_EM_ANDAMENTO;
}

/** Pode ser confirmado manualmente? AGUARDANDO ou EM_ANDAMENTO travado. */
function podeConfirmarManual(pedido, agoraMs = Date.now()) {
  if (!pedido) return { ok: false, erro: 'Pedido não encontrado.', codigo: 'PEDIDO_NAO_ENCONTRADO', statusHttp: 404 };
  if (STATUS_FINALIZADOS.includes(pedido.status)) {
    return { ok: false, erro: 'Pedido já finalizado.', codigo: 'PEDIDO_JA_FINALIZADO', statusHttp: 409 };
  }
  if (pedido.status === 'AGUARDANDO_CONFIRMACAO_MANUAL') return { ok: true };
  if (pedido.status === 'EM_ANDAMENTO') {
    if (pedidoEmAndamentoTravado(pedido, agoraMs)) return { ok: true };
    return {
      ok: false,
      erro: `Pedido em andamento há menos de ${MINUTOS_TRAVADO_EM_ANDAMENTO} minutos; aguarde o robô terminar ou o prazo de travamento antes de confirmar manualmente.`,
      codigo: 'PEDIDO_EM_ANDAMENTO_RECENTE',
      statusHttp: 409
    };
  }
  return {
    ok: false,
    erro: `Pedido com status ${pedido.status} não pode ser confirmado manualmente.`,
    codigo: 'STATUS_INVALIDO',
    statusHttp: 409
  };
}

/** Pode ser cancelado manualmente? Não se já finalizado/faturado/recebido. */
function podeCancelarManual(pedido) {
  if (!pedido) return { ok: false, erro: 'Pedido não encontrado.', codigo: 'PEDIDO_NAO_ENCONTRADO', statusHttp: 404 };
  if (pedido.status === 'CANCELADO') return { ok: true, jaCancelado: true };
  if (STATUS_NAO_CANCELAVEIS.includes(pedido.status)) {
    return {
      ok: false,
      erro: `Pedido com status ${pedido.status} não pode ser cancelado manualmente (já lançado/faturado).`,
      codigo: 'CANCELAMENTO_BLOQUEADO',
      statusHttp: 409
    };
  }
  return { ok: true };
}

/** Anexa um registro ao campo observacoes, preservando o histórico. */
function anexarObservacao(observacoes, texto) {
  const anterior = String(observacoes || '').trim();
  const combinado = anterior ? `${anterior}\n${texto}` : texto;
  // Mantém o trecho final (o mais recente) dentro do limite.
  return combinado.length > LIMITE_OBSERVACOES ? combinado.slice(-LIMITE_OBSERVACOES) : combinado;
}

/** Mapeia linhas de belaped_pedidos_itens para o formato do lançamento. */
function montarItensLancamento(linhas) {
  return (Array.isArray(linhas) ? linhas : [])
    .map((l) => ({
      ean: l.ean || null,
      descricao: l.descricao || '',
      quantidade: Number(l.qtd_pedida || l.quantidade || 0) || 0,
      precoUnitario: Number(l.preco_cotado || l.precoUnitario || 0) || 0
    }))
    .filter((it) => it.quantidade > 0);
}

function buscarPedido(db, pedidoId) {
  return db.prepare('SELECT * FROM belaped_pedidos WHERE id = ?').get(pedidoId) || null;
}

/**
 * Confirma manualmente um pedido: lança orders + boletos com o MESMO
 * pedidoId (via `lancar`) e marca FINALIZADO_PELO_USUARIO.
 * Idempotente: pedido já finalizado ou com lançamento existente em
 * `orders` não dispara novo lançamento.
 */
function confirmarPedidoManual(db, { pedidoId, numeroPedido, lancar, agoraMs = Date.now() }) {
  const validacao = validarNumeroPedidoPortal(numeroPedido);
  if (!validacao.ok) return { ok: false, erro: validacao.erro, codigo: 'NUMERO_INVALIDO', statusHttp: 400 };
  const numero = validacao.numero;

  const pedido = buscarPedido(db, pedidoId);
  if (!pedido) return { ok: false, erro: 'Pedido não encontrado.', codigo: 'PEDIDO_NAO_ENCONTRADO', statusHttp: 404 };

  // Idempotência: já finalizado não lança de novo (replay seguro).
  if (STATUS_FINALIZADOS.includes(pedido.status)) {
    return { ok: true, pedido, lancamento: null, jaFinalizado: true };
  }

  const liberado = podeConfirmarManual(pedido, agoraMs);
  if (!liberado.ok) return { ok: false, erro: liberado.erro, codigo: liberado.codigo, statusHttp: liberado.statusHttp };

  // O número do portal é único por distribuidora: rejeita reaproveitamento.
  const duplicado = db.prepare(
    'SELECT id FROM belaped_pedidos WHERE distribuidora = ? AND numero_pedido_portal = ? AND id <> ?'
  ).get(pedido.distribuidora, numero, pedidoId);
  if (duplicado) {
    return {
      ok: false,
      erro: `O número ${numero} já está associado a outro pedido da ${pedido.distribuidora}. Confira o número real no portal.`,
      codigo: 'NUMERO_PORTAL_DUPLICADO',
      statusHttp: 409
    };
  }

  const itens = montarItensLancamento(
    db.prepare('SELECT * FROM belaped_pedidos_itens WHERE pedido_id = ?').all(pedidoId)
  );

  // Retentativa após falha entre lançamento e resposta: se o financeiro já
  // existe em `orders`, não lança de novo — só finaliza o pedido.
  let lancamentoExistente = null;
  try {
    lancamentoExistente = db.prepare('SELECT id FROM orders WHERE id = ?').get(pedidoId) || null;
  } catch (e) {
    lancamentoExistente = null;
  }

  let lancamento = null;
  if (lancamentoExistente) {
    lancamento = { orderId: pedidoId, jaExistente: true };
  } else {
    if (typeof lancar !== 'function') {
      return { ok: false, erro: 'Função de lançamento financeiro não informada.', codigo: 'LANCAMENTO_INDISPONIVEL', statusHttp: 500 };
    }
    lancamento = lancar({
      distribuidora: pedido.distribuidora,
      valorTotal: pedido.total,
      prazoEscolhido: pedido.prazo_escolhido || '28 DDL',
      itens,
      numeroPedido: numero,
      pedidoId
    });
    if (!lancamento) {
      return {
        ok: false,
        erro: 'Não foi possível lançar o pedido financeiro (total inválido ou distribuidora ausente). Nada foi alterado.',
        codigo: 'LANCAMENTO_FALHOU',
        statusHttp: 422
      };
    }
  }

  // O lançamento (quando executado) marca FINALIZADO_PELO_ROBO; a
  // confirmação manual corrige para FINALIZADO_PELO_USUARIO e registra
  // quem/o quê foi confirmado, preservando as observações do lançamento.
  const pedidoAtual = buscarPedido(db, pedidoId) || pedido;
  const carimbo = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const obsManual = `Confirmado manualmente em ${carimbo} com nº do portal #${numero} (estava ${pedido.status}).`;
  db.prepare(`
    UPDATE belaped_pedidos
    SET status = 'FINALIZADO_PELO_USUARIO', numero_pedido_portal = ?, observacoes = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(numero, anexarObservacao(pedidoAtual.observacoes, obsManual), pedidoId);

  return { ok: true, pedido: buscarPedido(db, pedidoId), lancamento, jaFinalizado: false };
}

/**
 * Cancela manualmente um pedido, com motivo obrigatório registrado em
 * observacoes. Não lança financeiro.
 * Idempotente: cancelar um pedido já CANCELADO devolve o pedido sem erro.
 */
function cancelarPedidoManual(db, { pedidoId, motivo }) {
  const validacao = validarMotivoCancelamento(motivo);
  if (!validacao.ok) return { ok: false, erro: validacao.erro, codigo: 'MOTIVO_INVALIDO', statusHttp: 400 };

  const pedido = buscarPedido(db, pedidoId);
  if (!pedido) return { ok: false, erro: 'Pedido não encontrado.', codigo: 'PEDIDO_NAO_ENCONTRADO', statusHttp: 404 };

  const liberado = podeCancelarManual(pedido);
  if (!liberado.ok) return { ok: false, erro: liberado.erro, codigo: liberado.codigo, statusHttp: liberado.statusHttp };
  if (liberado.jaCancelado) return { ok: true, pedido, jaCancelado: true };

  const carimbo = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const obs = `Cancelado manualmente em ${carimbo}. Motivo: ${validacao.motivo}`;
  db.prepare(`
    UPDATE belaped_pedidos
    SET status = 'CANCELADO', observacoes = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(anexarObservacao(pedido.observacoes, obs), pedidoId);

  return { ok: true, pedido: buscarPedido(db, pedidoId), jaCancelado: false };
}

module.exports = {
  MINUTOS_TRAVADO_EM_ANDAMENTO,
  STATUS_FINALIZADOS,
  STATUS_NAO_CANCELAVEIS,
  validarNumeroPedidoPortal,
  validarMotivoCancelamento,
  parseDataCriacao,
  idadePedidoMinutos,
  pedidoEmAndamentoTravado,
  podeConfirmarManual,
  podeCancelarManual,
  anexarObservacao,
  montarItensLancamento,
  buscarPedido,
  confirmarPedidoManual,
  cancelarPedidoManual
};
