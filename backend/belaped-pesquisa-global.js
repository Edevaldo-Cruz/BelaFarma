/**
 * backend/belaped-pesquisa-global.js
 *
 * Issue #31 — Fase 5: Guias por Distribuidora, Busca Global "Já foi pedido?"
 * & Triagem de Faltas.
 *
 * Lógica testável (100% offline) da busca global por produto, separada do
 * router para poder ser coberta por testes unitários sem subir o servidor:
 *
 *  - Princípio ativo: o `compras_estoque_cache` NÃO tem coluna de princípio
 *    ativo. O princípio ativo vive em `belaped_equivalencias.principio_ativo`
 *    (e pode ser derivado da descrição pelo serviço de equivalentes). A busca
 *    por princípio ativo resolve os EANs vinculados a ele e depois busca os
 *    produtos no cache por esses EANs — nenhum dado é inventado.
 *  - Equivalentes: usa o serviço existente
 *    `backend/services/compras-equivalentes.service.js`
 *    (`buscarGrupoPorProduto` + `avaliarCoberturaEquivalente`). Qualquer falha
 *    do serviço devolve "sem grupo", nunca derruba a pesquisa.
 *  - Duplicidade (Fase 4 — Issue #37, implementada): o serviço
 *    anti-duplicidade (`backend/services/compras-duplicidade.service.js` +
 *    `POST /api/belaped/verificar-duplicidade-carrinho`, janela de 14 dias)
 *    existe. A pesquisa continua usando `ja_pedido_ate` (rápido, local) e
 *    expõe este gancho documentado apontando para o serviço real.
 *  - Pedidos em aberto (guias por distribuidora): status que ainda não
 *    chegaram a um estado final. Usado para o badge de "em aberto" por
 *    distribuidora na aba de pedidos.
 */

'use strict';

let comprasEquivalentesService = null;
try {
  comprasEquivalentesService = require('./services/compras-equivalentes.service');
} catch (e) {
  comprasEquivalentesService = null;
}

/** Janela de duplicidade da Fase 4 (dias) — mesmo valor do plano. */
const JANELA_DUPLICIDADE_DIAS = 14;

/** Status finais de pedido: não contam como "em aberto" no guia. */
const STATUS_FINAIS_PEDIDO = ['FATURADO', 'RECEBIDO', 'CANCELADO'];

/**
 * Gancho da duplicidade (Fase 4 — Issue #37, implementada). O serviço
 * anti-duplicidade existe; a pesquisa usa `ja_pedido_ate` por ser rápido e
 * local, e este gancho aponta para a verificação completa.
 */
function montarGanchoDuplicidade() {
  return {
    verificada: true,
    servico: 'compras-duplicidade.service.js',
    motivo:
      'Serviço anti-duplicidade da Fase 4 implementado — verificação completa em POST /api/belaped/verificar-duplicidade-carrinho (janela de 14 dias).',
    janela_dias: JANELA_DUPLICIDADE_DIAS,
    endpoint: '/api/belaped/verificar-duplicidade-carrinho'
  };
}

/** Um pedido está "em aberto" quando seu status não é final. */
function pedidoEmAberto(status) {
  return !STATUS_FINAIS_PEDIDO.includes(String(status || '').toUpperCase());
}

/**
 * Conta pedidos em aberto por distribuidora.
 * `pedidos` é uma lista de { distribuidora, status }.
 * Retorna { [distribuidora]: quantidade } (só distribuidoras com > 0).
 */
function contarAbertosPorDistribuidora(pedidos) {
  const contagem = {};
  for (const p of pedidos || []) {
    if (!p || !pedidoEmAberto(p.status)) continue;
    const dist = String(p.distribuidora || 'Sem distribuidora');
    contagem[dist] = (contagem[dist] || 0) + 1;
  }
  return contagem;
}

/**
 * Resolve os EANs vinculados a um princípio ativo em `belaped_equivalencias`
 * (colunas ean_original / ean_substituto). Busca por trecho, sem acento
 * exato: o termo é comparado com LIKE sobre o princípio ativo gravado.
 * Retorna EANs únicos (strings) ou [] quando não há nada / a tabela não existe.
 */
function coletarEansPorPrincipioAtivo(db, termo) {
  const t = String(termo || '').trim();
  if (!db || !t) return [];
  try {
    const linhas = db
      .prepare(
        `SELECT ean_original, ean_substituto FROM belaped_equivalencias
         WHERE principio_ativo IS NOT NULL AND principio_ativo LIKE ?`
      )
      .all(`%${t}%`);
    const eans = new Set();
    for (const l of linhas || []) {
      if (l.ean_original) eans.add(String(l.ean_original));
      if (l.ean_substituto) eans.add(String(l.ean_substituto));
    }
    return [...eans];
  } catch (e) {
    return [];
  }
}

/**
 * Busca o princípio ativo registrado para um EAN em `belaped_equivalencias`.
 * Retorna a string ou null.
 */
function buscarPrincipioAtivoPorEan(db, ean) {
  const e = String(ean || '').trim();
  if (!db || !e) return null;
  try {
    const linha = db
      .prepare(
        `SELECT principio_ativo FROM belaped_equivalencias
         WHERE (ean_original = ? OR ean_substituto = ?) AND principio_ativo IS NOT NULL
         ORDER BY data_vinculo DESC LIMIT 1`
      )
      .get(e, e);
    return linha && linha.principio_ativo ? String(linha.principio_ativo) : null;
  } catch (err) {
    return null;
  }
}

/**
 * Deriva o princípio ativo da descrição do produto usando o serviço de
 * equivalentes (extrairAtributosProduto). Retorna a string ou null quando o
 * serviço não reconhece um princípio na descrição.
 */
function extrairPrincipioAtivo(descricao) {
  try {
    if (!comprasEquivalentesService || typeof comprasEquivalentesService.extrairAtributosProduto !== 'function') {
      return null;
    }
    const attr = comprasEquivalentesService.extrairAtributosProduto(String(descricao || ''));
    if (!attr || !attr.principio || attr.principio === 'OUTROS') return null;
    return String(attr.principio);
  } catch (e) {
    return null;
  }
}

/**
 * Busca o grupo de equivalentes de um produto e avalia a cobertura de
 * estoque do grupo. `produto` é { produto_id, ean, descricao, saldo }.
 * Nunca lança exceção: qualquer falha devolve { tem_grupo: false }.
 * Quando há grupo, devolve o resumo normalizado para a resposta da pesquisa.
 */
function buscarEquivalentesDoProduto(db, produto) {
  const semGrupo = { tem_grupo: false, coberto_por_equivalente: false, equivalentes_com_estoque: [] };
  if (!db || !produto) return semGrupo;
  try {
    if (!comprasEquivalentesService || typeof comprasEquivalentesService.buscarGrupoPorProduto !== 'function') {
      return semGrupo;
    }
    const grupo = comprasEquivalentesService.buscarGrupoPorProduto(
      produto.produto_id,
      produto.ean,
      produto.descricao,
      db
    );
    if (!grupo) return semGrupo;

    let cobertura = null;
    if (typeof comprasEquivalentesService.avaliarCoberturaEquivalente === 'function') {
      cobertura = comprasEquivalentesService.avaliarCoberturaEquivalente(
        produto,
        { limiteMinimoSaldoGrupo: 0 },
        db
      );
    }

    const membros = (grupo.produtos || []).map((p) => ({
      produto_id: p.produto_id,
      ean: p.ean,
      descricao: p.descricao,
      laboratorio: p.laboratorio || null,
      saldo: Number(p.saldo || 0)
    }));
    const comEstoque = membros.filter((m) => m.saldo > 0 && m.produto_id !== produto.produto_id);

    return {
      tem_grupo: true,
      grupo_id: grupo.grupoId,
      nome_grupo: grupo.nomeGrupo || null,
      principio_ativo: grupo.principioAtivo || null,
      saldo_total_grupo: Number(grupo.saldoTotal || 0),
      dias_duracao_estoque: grupo.diasDuracaoEstoque ?? null,
      em_ruptura: Boolean(grupo.emRuptura),
      coberto_por_equivalente: Boolean(cobertura && cobertura.coberto),
      saldo_coberto: cobertura ? Number(cobertura.saldoGrupo || 0) : 0,
      equivalentes_com_estoque: comEstoque,
      quantidade_produtos: membros.length
    };
  } catch (e) {
    return semGrupo;
  }
}

module.exports = {
  JANELA_DUPLICIDADE_DIAS,
  STATUS_FINAIS_PEDIDO,
  montarGanchoDuplicidade,
  pedidoEmAberto,
  contarAbertosPorDistribuidora,
  coletarEansPorPrincipioAtivo,
  buscarPrincipioAtivoPorEan,
  extrairPrincipioAtivo,
  buscarEquivalentesDoProduto
};
