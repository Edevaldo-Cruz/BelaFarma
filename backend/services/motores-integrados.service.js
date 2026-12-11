/**
 * backend/services/motores-integrados.service.js
 *
 * Fase 6 do plano fiscal/precificação — Motores de faltas, oportunidades e
 * equivalentes totalmente integrados. Issue #36.
 *
 * Camada única de integração entre os motores de compra e o serviço
 * unificado anti-duplicidade da Fase 4
 * (`backend/services/compras-duplicidade.service.js`):
 *  - Triagem de Faltas,
 *  - BelaPed Faltas 7d / Decisão,
 *  - Vigia de Promoções (promo-watcher),
 *  - Mineração / Oportunidades,
 *  - Horácio (tempo real e consolidação de corte),
 *  - Faltas automáticas (auto-shortages).
 *
 * Todos passam a enxergar, com a mesma regra, o que já foi pedido, o que
 * já chegou via NF e a cobertura por equivalentes, na janela padrão de
 * 14 dias (mesma da Fase 4), por EAN exato OU por EAN de equivalente.
 *
 * Fontes (as mesmas da Fase 4, só leitura; o Digifarma é lido só com
 * SELECT na verificação completa): `belaped_pedidos` + itens, `orders`
 * (legado), `belaped_produtos_regras.ja_pedido_ate`, `invoices` +
 * `invoice_items` e, na verificação completa, `CAB_NOTAS` / `ITEM_NOTAS`.
 *
 * O módulo é 100% offline no núcleo síncrono (SQLite). As funções nunca
 * lançam exceção por falta de tabela/coluna ou por serviço indisponível:
 * fonte/serviço indisponível vira `duplicidade_status = 'indisponivel'` e
 * a verificação segue — o motor que chamou decide como tratar (em geral,
 * segue como se o item estivesse livre, sem bloquear a compra).
 *
 * Nada aqui toca em `backend/belaped-robot-*.js`, nunca escreve em
 * `CAB_NOTAS` / `ITEM_NOTAS` e nunca roda robôs contra portais reais.
 */

'use strict';

/** Janela padrão de anti-duplicidade (dias) — mesmo valor da Fase 4. */
const JANELA_PADRAO_DIAS = 14;

let duplicidadeService = null;
let duplicidadeTentado = false;

function carregarDuplicidadeService() {
  if (duplicidadeTentado) return duplicidadeService;
  duplicidadeTentado = true;
  try {
    duplicidadeService = require('./compras-duplicidade.service');
  } catch (e) {
    duplicidadeService = null;
  }
  return duplicidadeService;
}

/** Normaliza um EAN para só dígitos. Retorna '' quando não há dígitos. */
function normalizarEan(ean) {
  return String(ean || '').replace(/\D/g, '');
}

/** Formata 'YYYY-MM-DD' (ou datetime) como 'DD/MM/YYYY'. Devolve '' sem data. */
function formatarDataBr(valor) {
  if (!valor) return '';
  const s = String(valor).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(valor);
  if (Number.isNaN(d.getTime())) return s;
  const dia = String(d.getDate()).padStart(2, '0');
  const mes = String(d.getMonth() + 1).padStart(2, '0');
  return `${dia}/${mes}/${d.getFullYear()}`;
}

/** Resumo compacto e seguro de uma evidência (só campos para API/UI). */
function resumirEvidencia(ev) {
  if (!ev) return null;
  return {
    fonte: ev.fonte || null,
    status: ev.status || null,
    match_tipo: ev.match_tipo || null,
    ean_encontrado: ev.ean_encontrado || null,
    distribuidora: ev.distribuidora || null,
    data: ev.data || null,
    quantidade: ev.quantidade != null ? Number(ev.quantidade) || 0 : null,
    numero_pedido: ev.numero_pedido || null,
    numero_pedido_portal: ev.numero_pedido_portal || null,
    numero_nf: ev.numero_nf || null,
    data_chegada: ev.data_chegada || null,
    detalhe: ev.detalhe || null
  };
}

/**
 * Texto legível (pt-BR) do motivo de cobertura de um item já anotado
 * (ou do item de relatório da Fase 4). Retorna null quando livre/sem EAN.
 * Usado na UI, em `motivo_rejeicao` de promoções e em alertas de WhatsApp.
 */
function motivoDuplicidade(item) {
  if (!item) return null;
  const status = item.duplicidade_status || item.status;
  if (!status || status === 'livre' || status === 'sem_ean' || status === 'indisponivel') return null;
  const matchTipo = item.duplicidade_match_tipo || item.match_tipo || null;
  const distribuidora = item.duplicidade_distribuidora || item.distribuidora || null;
  const data = formatarDataBr(item.duplicidade_data || item.data);
  const numeroPedido = item.duplicidade_numero_pedido_portal || item.duplicidade_numero_pedido || item.numero_pedido_portal || item.numero_pedido || null;
  const numeroNf = item.duplicidade_numero_nf || item.numero_nf || null;
  const dataChegada = formatarDataBr(item.duplicidade_data_chegada || item.data_chegada);
  const equivalente = matchTipo === 'equivalente';
  const onde = distribuidora ? ` na ${distribuidora}` : '';
  const quando = data ? ` em ${data}` : '';
  const pedido = numeroPedido ? ` (pedido ${numeroPedido})` : '';
  if (status === 'em_transito') {
    if (matchTipo === 'regra_ja_pedido') return `Marcado como já pedido${quando}`;
    return equivalente
      ? `Equivalente já pedido${onde}${quando}${pedido} — a caminho`
      : `Já pedido${onde}${quando}${pedido} — a caminho`;
  }
  if (status === 'recem_chegado') {
    const nf = numeroNf ? ` via NF ${numeroNf}` : '';
    const chegada = dataChegada || data;
    return equivalente
      ? `Equivalente já chegou${nf}${chegada ? ` em ${chegada}` : ''}`
      : `Já chegou${nf}${chegada ? ` em ${chegada}` : ''}`;
  }
  return null;
}

/**
 * Verifica um lote de itens com o serviço da Fase 4 (janela padrão 14 dias).
 * `itens`: [{ ean, descricao, quantidade }].
 * `opcoes`: { janelaDias, eansForcados: string[], hoje }.
 * Retorna { porEan: Map<ean, itemRelatorio>, relatorio, indisponivel }.
 * `porEan` vazio + `indisponivel: true` quando o serviço ou o banco não
 * está disponível — o chamador segue sem bloquear.
 */
function verificarLote(db, itens, opcoes) {
  const opts = opcoes || {};
  const svc = carregarDuplicidadeService();
  if (!svc || !db) return { porEan: new Map(), relatorio: null, indisponivel: true };
  let relatorio = null;
  try {
    relatorio = svc.verificarDuplicidadeCarrinho(db, itens || [], {
      janelaDias: opts.janelaDias != null ? opts.janelaDias : JANELA_PADRAO_DIAS,
      eansForcados: opts.eansForcados || [],
      hoje: opts.hoje
    });
  } catch (e) {
    return { porEan: new Map(), relatorio: null, indisponivel: true };
  }
  const porEan = new Map();
  for (const it of relatorio.itens || []) {
    porEan.set(normalizarEan(it.ean), it);
  }
  return { porEan, relatorio, indisponivel: false };
}

/**
 * Anota a situação de duplicidade em cada item de uma lista, sem remover
 * nenhum campo existente (só acrescenta `duplicidade_*`).
 * Itens sem EAN recebem `duplicidade_status = 'sem_ean'`.
 * Retorna { itens, resumo } com contagens por status.
 * `opcoes`: { janelaDias, eansForcados, hoje }.
 */
function anotarDuplicidadeEmItens(db, itens, opcoes) {
  const lista = Array.isArray(itens) ? itens : [];
  const resumo = {
    janela_dias: (opcoes && opcoes.janelaDias != null) ? Number(opcoes.janelaDias) : JANELA_PADRAO_DIAS,
    total_verificados: 0,
    em_transito: 0,
    recem_chegados: 0,
    livres: 0,
    sem_ean: 0,
    indisponivel: 0,
    cobertos_por_equivalente: 0
  };

  const entradas = [];
  for (const it of lista) {
    const ean = normalizarEan(it && (it.ean || it.codigo_barras || it.barcode));
    if (!ean) {
      it.duplicidade_status = 'sem_ean';
      it.duplicidade_match_tipo = null;
      it.duplicidade_coberto = false;
      it.duplicidade_motivo = null;
      resumo.sem_ean += 1;
      continue;
    }
    entradas.push({ ean, descricao: String((it && (it.descricao || it.produto || it.produtoNome || it.produto_nome)) || ''), quantidade: Number((it && (it.quantidade || it.qtd || it.qtd_sugerida_7d || it.sug)) || 0) || 0 });
  }

  const { porEan, indisponivel } = verificarLote(db, entradas, opcoes);
  for (const it of lista) {
    if (it.duplicidade_status === 'sem_ean') continue;
    const ean = normalizarEan(it && (it.ean || it.codigo_barras || it.barcode));
    resumo.total_verificados += 1;
    if (indisponivel) {
      it.duplicidade_status = 'indisponivel';
      it.duplicidade_match_tipo = null;
      it.duplicidade_coberto = false;
      it.duplicidade_motivo = null;
      resumo.indisponivel += 1;
      continue;
    }
    const rel = porEan.get(ean);
    if (!rel) {
      it.duplicidade_status = 'livre';
      it.duplicidade_match_tipo = null;
      it.duplicidade_coberto = false;
      it.duplicidade_motivo = null;
      resumo.livres += 1;
      continue;
    }
    const principal = (rel.evidencias && rel.evidencias[0]) || null;
    it.duplicidade_status = rel.status || 'livre';
    it.duplicidade_match_tipo = rel.match_tipo || null;
    it.duplicidade_distribuidora = rel.distribuidora || (principal && principal.distribuidora) || null;
    it.duplicidade_data = rel.data || (principal && principal.data) || null;
    it.duplicidade_quantidade = rel.quantidade_encontrada != null ? rel.quantidade_encontrada : (principal ? principal.quantidade : null);
    it.duplicidade_numero_pedido = rel.numero_pedido || (principal && principal.numero_pedido) || null;
    it.duplicidade_numero_pedido_portal = rel.numero_pedido_portal || (principal && principal.numero_pedido_portal) || null;
    it.duplicidade_numero_nf = rel.numero_nf || (principal && principal.numero_nf) || null;
    it.duplicidade_data_chegada = rel.data_chegada || (principal && principal.data_chegada) || null;
    it.duplicidade_evidencias = (rel.evidencias || []).map(resumirEvidencia).filter(Boolean);
    it.duplicidade_coberto = Boolean(rel.duplicado);
    it.duplicidade_motivo = motivoDuplicidade(it);
    if (rel.status === 'em_transito') resumo.em_transito += 1;
    else if (rel.status === 'recem_chegado') resumo.recem_chegados += 1;
    else resumo.livres += 1;
    if (rel.match_tipo === 'equivalente' && rel.duplicado) resumo.cobertos_por_equivalente += 1;
  }

  return { itens: lista, resumo };
}

/**
 * Separa os itens já cobertos (em trânsito ou recém-chegados) dos livres.
 * Cada item sai anotado (mesmos campos de `anotarDuplicidadeEmItens`).
 * Retorna { livres, cobertos, resumo }.
 * `opcoes`: { janelaDias, eansForcados, hoje }.
 */
function separarCobertos(db, itens, opcoes) {
  const { itens: anotados, resumo } = anotarDuplicidadeEmItens(db, itens, opcoes);
  const livres = [];
  const cobertos = [];
  for (const it of anotados) {
    if (it.duplicidade_coberto) cobertos.push(it);
    else livres.push(it);
  }
  return { livres, cobertos, resumo };
}

module.exports = {
  JANELA_PADRAO_DIAS,
  normalizarEan,
  formatarDataBr,
  resumirEvidencia,
  motivoDuplicidade,
  verificarLote,
  anotarDuplicidadeEmItens,
  separarCobertos
};
