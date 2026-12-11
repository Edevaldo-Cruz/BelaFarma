/**
 * backend/services/compras-duplicidade.service.js
 *
 * Fase 4 do plano fiscal/precificação — Serviço unificado anti-duplicidade.
 * Issue #37.
 *
 * Verifica se os itens de um carrinho já foram pedidos ou já chegaram nos
 * últimos N dias (janela padrão de 14 dias), por EAN exato OU por EAN de um
 * produto equivalente, antes de o comprador mandar montar o carrinho no
 * portal da distribuidora.
 *
 * Fontes consultadas (nenhuma escrita; o Digifarma é lido só com SELECT):
 *  1. `belaped_pedidos` + `belaped_pedidos_itens` (pedidos BelaPed);
 *  2. `orders` (pedidos legados do Belinha, itens em JSON);
 *  3. `belaped_produtos_regras.ja_pedido_ate` (marcação manual "já pedido");
 *  4. `invoices` + `invoice_items` (NFs já lançadas no Belinha);
 *  5. `CAB_NOTAS` / `ITEM_NOTAS` no Firebird do Digifarma — SÓ na verificação
 *     completa (assíncrona), com timeout e degradação graciosa quando o
 *     Digifarma está fora do ar. Nunca escreve em CAB_NOTAS / ITEM_NOTAS.
 *
 * Classificação por item:
 *  - `em_transito`: existe pedido na janela que ainda não chegou (pedido
 *    BelaPed com status em aberto/faturado, pedido legado pendente ou regra
 *    `ja_pedido_ate` vigente);
 *  - `recem_chegado`: existe chegada na janela (NF lançada no Belinha, NF
 *    no Digifarma ou pedido BelaPed com status RECEBIDO);
 *  - `livre`: nada encontrado na janela.
 * Quando há evidência dos dois tipos, prevalece `em_transito` (o pedido em
 * aberto é o sinal mais forte de que comprar de novo é duplicar).
 *
 * `eansForcados`: EANs que o comprador confirmou mesmo assim na modal de
 * alerta. Itens forçados saem de `duplicados_pendentes` (não bloqueiam), mas
 * continuam listados em `duplicados` com `forcado: true` para auditoria.
 *
 * O serviço é 100% offline no núcleo síncrono (SQLite); só a verificação
 * completa toca a rede (Digifarma). As funções nunca lançam exceção por falta
 * de tabela/coluna: fonte indisponível vira `fontes.<nome> = 'indisponivel'`
 * e a verificação segue com as demais fontes.
 */

'use strict';

/** Janela padrão de anti-duplicidade (dias) — mesmo valor do plano. */
const JANELA_PADRAO_DIAS = 14;

/** Status de `belaped_pedidos` que significam "pedido feito, ainda não chegou". */
const STATUS_EM_TRANSITO_BELAPED = [
  'RASCUNHO',
  'CARRINHO_GERADO',
  'EM_ANDAMENTO',
  'FINALIZADO_PELO_ROBO',
  'FINALIZADO_PELO_USUARIO',
  'AGUARDANDO_CONFIRMACAO_MANUAL',
  'FATURADO'
];

/** Status de `belaped_pedidos` que significam "já chegou". */
const STATUS_RECEBIDO_BELAPED = ['RECEBIDO'];

/** Status de `belaped_pedidos` ignorados (não contam como duplicata). */
const STATUS_IGNORADOS_BELAPED = ['CANCELADO', 'ERRO_COMPRA'];

let comprasEquivalentesService = null;
let equivalentesServiceTentado = false;

function carregarEquivalentesService() {
  if (equivalentesServiceTentado) return comprasEquivalentesService;
  equivalentesServiceTentado = true;
  try {
    comprasEquivalentesService = require('./compras-equivalentes.service');
  } catch (e) {
    comprasEquivalentesService = null;
  }
  return comprasEquivalentesService;
}

/** Normaliza um EAN para só dígitos. Retorna '' quando não há dígitos. */
function normalizarEan(ean) {
  return String(ean || '').replace(/\D/g, '');
}

/** Data local de hoje no formato YYYY-MM-DD (mesmo padrão do promo-watcher). */
function hojeISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Início da janela (YYYY-MM-DD) para N dias atrás, em data local. */
function inicioJanelaISO(janelaDias) {
  const d = new Date();
  d.setDate(d.getDate() - Math.max(0, Number(janelaDias) || JANELA_PADRAO_DIAS));
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dataISOouNull(valor) {
  if (!valor) return null;
  const s = String(valor).trim();
  if (!s) return null;
  // SQLite devolve 'YYYY-MM-DD HH:MM:SS' ou 'YYYY-MM-DD'; Firebird devolve Date.
  if (s.length >= 10 && /^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(valor);
  if (Number.isNaN(d.getTime())) return s;
  return d.toISOString().slice(0, 10);
}

/**
 * Resolve todos os EANs equivalentes a um EAN (incluindo ele mesmo):
 *  1. `belaped_equivalencias` (ean_original <-> ean_substituto), e
 *  2. grupo de equivalentes do serviço existente (`buscarGrupoPorProduto`).
 * Nunca lança exceção: qualquer falha devolve só o EAN de entrada.
 */
function resolverEansEquivalentes(db, ean, descricao) {
  const base = normalizarEan(ean);
  const eans = new Set();
  if (base) eans.add(base);
  if (!db || !base) return eans;
  try {
    const linhas = db
      .prepare(
        `SELECT ean_original, ean_substituto FROM belaped_equivalencias
         WHERE ean_original = ? OR ean_substituto = ?`
      )
      .all(base, base);
    for (const l of linhas || []) {
      const a = normalizarEan(l.ean_original);
      const b = normalizarEan(l.ean_substituto);
      if (a) eans.add(a);
      if (b) eans.add(b);
    }
  } catch (e) {
    // Tabela ausente: segue só com o EAN de entrada.
  }
  try {
    const svc = carregarEquivalentesService();
    if (svc && typeof svc.buscarGrupoPorProduto === 'function') {
      const grupo = svc.buscarGrupoPorProduto(null, base, descricao || '', db);
      const membros = (grupo && grupo.produtos) || [];
      for (const p of membros) {
        const e = normalizarEan(p && p.ean);
        if (e) eans.add(e);
      }
    }
  } catch (e) {
    // Serviço de equivalentes indisponível: segue com o que já foi resolvido.
  }
  return eans;
}

function montarEvidencia(campos) {
  return {
    fonte: campos.fonte,
    status: campos.status,
    match_tipo: campos.match_tipo,
    ean_encontrado: campos.ean_encontrado || null,
    distribuidora: campos.distribuidora || null,
    data: campos.data || null,
    quantidade: campos.quantidade != null ? Number(campos.quantidade) || 0 : null,
    numero_pedido: campos.numero_pedido || null,
    numero_pedido_portal: campos.numero_pedido_portal || null,
    numero_nf: campos.numero_nf || null,
    data_chegada: campos.data_chegada || null,
    detalhe: campos.detalhe || null
  };
}

/**
 * Evidências em `belaped_pedidos` + `belaped_pedidos_itens` na janela.
 * `eans` é o Set de EANs (entrada + equivalentes) já normalizados.
 */
function buscarEmBelapedPedidos(db, eans, inicioJanela) {
  const evidencias = [];
  if (!db || eans.size === 0) return evidencias;
  const lista = [...eans];
  const marcadores = lista.map(() => '?').join(',');
  let linhas = [];
  try {
    linhas = db
      .prepare(
        `SELECT pi.ean AS ean_item, p.id AS pedido_id, p.distribuidora, p.status,
                p.created_at, p.updated_at, p.numero_pedido_portal, p.nf,
                pi.qtd_pedida, pi.qtd_faturada
         FROM belaped_pedidos_itens pi
         JOIN belaped_pedidos p ON p.id = pi.pedido_id
         WHERE pi.ean IN (${marcadores})
           AND (date(p.created_at) >= date(?)
             OR (p.status = 'RECEBIDO' AND date(p.updated_at) >= date(?)))`
      )
      .all(...lista, inicioJanela, inicioJanela);
  } catch (e) {
    return evidencias;
  }
  for (const r of linhas || []) {
    const status = String(r.status || '').toUpperCase();
    if (STATUS_IGNORADOS_BELAPED.includes(status)) continue;
    const eanEncontrado = normalizarEan(r.ean_item);
    if (STATUS_RECEBIDO_BELAPED.includes(status)) {
      evidencias.push(
        montarEvidencia({
          fonte: 'belaped_pedidos',
          status: 'recem_chegado',
          match_tipo: 'ean_exato',
          ean_encontrado: eanEncontrado,
          distribuidora: r.distribuidora,
          data: dataISOouNull(r.updated_at || r.created_at),
          quantidade: r.qtd_faturada != null ? r.qtd_faturada : r.qtd_pedida,
          numero_pedido: r.pedido_id,
          numero_pedido_portal: r.numero_pedido_portal,
          numero_nf: r.nf,
          data_chegada: dataISOouNull(r.updated_at || r.created_at),
          detalhe: 'Pedido BelaPed recebido'
        })
      );
    } else if (STATUS_EM_TRANSITO_BELAPED.includes(status)) {
      evidencias.push(
        montarEvidencia({
          fonte: 'belaped_pedidos',
          status: 'em_transito',
          match_tipo: 'ean_exato',
          ean_encontrado: eanEncontrado,
          distribuidora: r.distribuidora,
          data: dataISOouNull(r.created_at),
          quantidade: r.qtd_pedida,
          numero_pedido: r.pedido_id,
          numero_pedido_portal: r.numero_pedido_portal,
          numero_nf: r.nf,
          detalhe: `Pedido BelaPed ${status}`
        })
      );
    }
  }
  return evidencias;
}

/** Extrai EANs de `orders.items` (JSON) de forma tolerante ao formato. */
function extrairEansDeItemsJson(raw) {
  const eans = [];
  if (!raw) return eans;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return eans;
    }
  }
  const empurrar = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    const e = normalizarEan(obj.ean || obj.codigo_barras || obj.barcode || obj.codigoBarras);
    if (e) eans.push({ ean: e, quantidade: Number(obj.quantidade ?? obj.qtd ?? obj.qty) || 0 });
  };
  if (Array.isArray(parsed)) {
    for (const it of parsed) empurrar(it);
  } else if (parsed && typeof parsed === 'object') {
    // Formato { produtos: [...], qtds: [...] } — casa por posição.
    if (Array.isArray(parsed.produtos)) {
      parsed.produtos.forEach((it, idx) => {
        if (typeof it === 'object') {
          empurrar(it);
        } else {
          const e = normalizarEan(it);
          if (e) {
            const qtds = Array.isArray(parsed.qtds) ? parsed.qtds : [];
            eans.push({ ean: e, quantidade: Number(qtds[idx]) || 0 });
          }
        }
      });
    }
  }
  return eans;
}

/** Evidências em `orders` (pedidos legados) na janela. */
function buscarEmOrders(db, eans, inicioJanela) {
  const evidencias = [];
  if (!db || eans.size === 0) return evidencias;
  let linhas = [];
  try {
    linhas = db
      .prepare(
        `SELECT id, orderDate, distributor, status, invoiceNumber, receiptDate, items
         FROM orders
         WHERE date(orderDate) >= date(?)
            OR (receiptDate IS NOT NULL AND date(receiptDate) >= date(?))`
      )
      .all(inicioJanela, inicioJanela);
  } catch (e) {
    return evidencias;
  }
  for (const r of linhas || []) {
    const status = String(r.status || '').toUpperCase();
    if (status.includes('CANCEL')) continue;
    const itens = extrairEansDeItemsJson(r.items);
    for (const it of itens) {
      if (!eans.has(it.ean)) continue;
      const recebido = status.includes('RECEB') || !!r.receiptDate;
      evidencias.push(
        montarEvidencia({
          fonte: 'orders',
          status: recebido ? 'recem_chegado' : 'em_transito',
          match_tipo: 'ean_exato',
          ean_encontrado: it.ean,
          distribuidora: r.distributor,
          data: dataISOouNull(recebido ? r.receiptDate || r.orderDate : r.orderDate),
          quantidade: it.quantidade,
          numero_pedido: r.id,
          numero_nf: r.invoiceNumber,
          data_chegada: recebido ? dataISOouNull(r.receiptDate || r.orderDate) : null,
          detalhe: recebido ? 'Pedido legado recebido' : `Pedido legado ${r.status || ''}`.trim()
        })
      );
    }
  }
  return evidencias;
}

/** Evidências em `belaped_produtos_regras.ja_pedido_ate` vigente. */
function buscarEmRegras(db, eans, hoje) {
  const evidencias = [];
  if (!db || eans.size === 0) return evidencias;
  const lista = [...eans];
  const marcadores = lista.map(() => '?').join(',');
  let linhas = [];
  try {
    linhas = db
      .prepare(
        `SELECT ean, ja_pedido_ate FROM belaped_produtos_regras
         WHERE ean IN (${marcadores}) AND ja_pedido_ate IS NOT NULL AND ja_pedido_ate >= ?`
      )
      .all(...lista, hoje);
  } catch (e) {
    return evidencias;
  }
  for (const r of linhas || []) {
    evidencias.push(
      montarEvidencia({
        fonte: 'regras',
        status: 'em_transito',
        match_tipo: 'regra_ja_pedido',
        ean_encontrado: normalizarEan(r.ean),
        distribuidora: null,
        data: dataISOouNull(r.ja_pedido_ate),
        quantidade: null,
        detalhe: `Marcado como já pedido até ${dataISOouNull(r.ja_pedido_ate) || r.ja_pedido_ate}`
      })
    );
  }
  return evidencias;
}

/**
 * Evidências em `invoices` + `invoice_items` (NFs lançadas) na janela.
 * `invoice_items.barcode` é o EAN direto; quando ausente, `product_code`
 * (PRODUTO_ID do Digifarma) é mapeado via `digifarma_products_cache`.
 */
function buscarEmInvoices(db, eans, inicioJanela) {
  const evidencias = [];
  if (!db || eans.size === 0) return evidencias;
  let linhas = [];
  try {
    linhas = db
      .prepare(
        `SELECT i.invoice_number, i.supplier_name, i.issue_date,
                ii.product_code, ii.barcode, ii.quantity
         FROM invoice_items ii
         JOIN invoices i ON i.id = ii.invoice_id
         WHERE date(i.issue_date) >= date(?)`
      )
      .all(inicioJanela);
  } catch (e) {
    // Coluna `barcode` pode não existir em bancos antigos: tenta sem ela.
    try {
      linhas = db
        .prepare(
          `SELECT i.invoice_number, i.supplier_name, i.issue_date,
                  ii.product_code, ii.quantity
           FROM invoice_items ii
           JOIN invoices i ON i.id = ii.invoice_id
           WHERE date(i.issue_date) >= date(?)`
        )
        .all(inicioJanela);
    } catch (e2) {
      return evidencias;
    }
  }
  // Mapa PRODUTO_ID -> EAN para os product_codes encontrados.
  const mapaProdutoEan = new Map();
  try {
    const codigos = [...new Set((linhas || []).map((r) => String(r.product_code || '').trim()).filter(Boolean))];
    if (codigos.length > 0) {
      const marcadores = codigos.map(() => '?').join(',');
      const cache = db
        .prepare(
          `SELECT produto_id, codigo_barras FROM digifarma_products_cache
           WHERE produto_id IN (${marcadores})`
        )
        .all(...codigos);
      for (const c of cache || []) {
        const e = normalizarEan(c.codigo_barras);
        if (e) mapaProdutoEan.set(String(c.produto_id), e);
      }
    }
  } catch (e) {
    // Sem cache: segue só com o barcode direto.
  }
  for (const r of linhas || []) {
    const eanDireto = normalizarEan(r.barcode);
    const eanMapeado = eanDireto || mapaProdutoEan.get(String(r.product_code || '').trim()) || '';
    if (!eanMapeado || !eans.has(eanMapeado)) continue;
    evidencias.push(
      montarEvidencia({
        fonte: 'invoices',
        status: 'recem_chegado',
        match_tipo: 'ean_exato',
        ean_encontrado: eanMapeado,
        distribuidora: r.supplier_name,
        data: dataISOouNull(r.issue_date),
        quantidade: r.quantity,
        numero_nf: r.invoice_number,
        data_chegada: dataISOouNull(r.issue_date),
        detalhe: `NF ${r.invoice_number || ''} lançada no Belinha`.trim()
      })
    );
  }
  return evidencias;
}

/**
 * Evidências em `CAB_NOTAS` / `ITEM_NOTAS` no Firebird do Digifarma
 * (SOMENTE LEITURA — nenhum INSERT/UPDATE aqui, nem em nenhum outro lugar
 * deste serviço). `queryDigifarma` é injetável para testes offline.
 */
async function buscarEmDigifarmaCabNotas(queryDigifarma, eans, inicioJanela, timeoutMs) {
  const evidencias = [];
  if (!queryDigifarma || eans.size === 0) return evidencias;
  const sql = `
    SELECT i.CAB_NOTA_ID, c.NOTA_FISCAL, c.DATA_EMISSAO, f.FORNECEDOR,
           p.COD_BARRAS, i.ITEM_NOTAS_QUANT
    FROM ITEM_NOTAS i
    JOIN PRODUTOS p ON i.PRODUTO_ID = p.PRODUTO_ID
    JOIN CAB_NOTAS c ON c.CAB_NOTA_ID = i.CAB_NOTA_ID
    LEFT JOIN FORNECEDORES f ON c.FORNECEDOR_ID = f.FORNECEDOR_ID
    WHERE c.DATA_EMISSAO >= ?
    ORDER BY c.DATA_EMISSAO DESC
  `;
  const inicio = `${inicioJanela} 00:00:00`;
  let linhas = [];
  try {
    linhas = await queryDigifarma(sql, [inicio], timeoutMs || 15000);
  } catch (e) {
    const erro = new Error(`Digifarma indisponível: ${e.message || e}`);
    erro.codigo = 'DIGIFARMA_INDISPONIVEL';
    throw erro;
  }
  for (const r of linhas || []) {
    const ean = normalizarEan(r.COD_BARRAS);
    if (!ean || !eans.has(ean)) continue;
    evidencias.push(
      montarEvidencia({
        fonte: 'digifarma_cab_notas',
        status: 'recem_chegado',
        match_tipo: 'ean_exato',
        ean_encontrado: ean,
        distribuidora: r.FORNECEDOR,
        data: dataISOouNull(r.DATA_EMISSAO),
        quantidade: r.ITEM_NOTAS_QUANT,
        numero_nf: r.NOTA_FISCAL,
        data_chegada: dataISOouNull(r.DATA_EMISSAO),
        detalhe: `NF ${r.NOTA_FISCAL || ''} no Digifarma`.trim()
      })
    );
  }
  return evidencias;
}

function classificarPorEvidencias(evidencias) {
  if (!evidencias || evidencias.length === 0) return 'livre';
  if (evidencias.some((e) => e.status === 'em_transito')) return 'em_transito';
  return 'recem_chegado';
}

function escolherMatchTipo(evidencias) {
  if (!evidencias || evidencias.length === 0) return null;
  const prioridade = { ean_exato: 0, equivalente: 1, regra_ja_pedido: 2 };
  const ordenadas = [...evidencias].sort(
    (a, b) => (prioridade[a.match_tipo] ?? 9) - (prioridade[b.match_tipo] ?? 9)
  );
  return ordenadas[0].match_tipo;
}

/**
 * Núcleo síncrono (só SQLite): verifica os itens do carrinho.
 * `itens`: [{ ean, descricao, quantidade }].
 * `opcoes`: { janelaDias, eansForcados: string[], hoje }.
 * Retorna o relatório completo (nunca lança exceção por fonte ausente).
 */
function verificarDuplicidadeCarrinho(db, itens, opcoes) {
  const opts = opcoes || {};
  const janelaDias = Math.max(1, Number(opts.janelaDias) || JANELA_PADRAO_DIAS);
  const hoje = opts.hoje || hojeISO();
  const inicioJanela = inicioJanelaISO(janelaDias);
  const forcados = new Set((opts.eansForcados || []).map((e) => normalizarEan(e)).filter(Boolean));

  const entradas = [];
  const vistos = new Set();
  for (const it of itens || []) {
    const ean = normalizarEan(it && it.ean);
    if (!ean || vistos.has(ean)) continue;
    vistos.add(ean);
    entradas.push({
      ean,
      descricao: String((it && it.descricao) || ''),
      quantidade: Number((it && (it.quantidade ?? it.qtd)) || 0) || 0
    });
  }

  const fontes = {
    belaped_pedidos: 'ok',
    orders: 'ok',
    regras: 'ok',
    invoices: 'ok',
    digifarma: 'nao_consultado'
  };
  const itensRelatorio = [];
  const duplicados = [];

  for (const entrada of entradas) {
    const eansEq = resolverEansEquivalentes(db, entrada.ean, entrada.descricao);
    let evidencias = [];
    try {
      evidencias = evidencias.concat(buscarEmBelapedPedidos(db, eansEq, inicioJanela));
    } catch (e) {
      fontes.belaped_pedidos = 'indisponivel';
    }
    try {
      evidencias = evidencias.concat(buscarEmOrders(db, eansEq, inicioJanela));
    } catch (e) {
      fontes.orders = 'indisponivel';
    }
    try {
      evidencias = evidencias.concat(buscarEmRegras(db, eansEq, hoje));
    } catch (e) {
      fontes.regras = 'indisponivel';
    }
    try {
      evidencias = evidencias.concat(buscarEmInvoices(db, eansEq, inicioJanela));
    } catch (e) {
      fontes.invoices = 'indisponivel';
    }

    // Ajusta o match_tipo: evidência cujo EAN é o próprio EAN consultado é
    // exata; cujo EAN é só equivalente, marca como equivalente.
    for (const ev of evidencias) {
      if (ev.match_tipo === 'ean_exato' && ev.ean_encontrado && ev.ean_encontrado !== entrada.ean) {
        ev.match_tipo = 'equivalente';
      }
    }

    const status = classificarPorEvidencias(evidencias);
    const duplicado = status !== 'livre';
    const forcado = forcados.has(entrada.ean);
    const principal = evidencias[0] || null;
    const itemRelatorio = {
      ean: entrada.ean,
      descricao: entrada.descricao,
      quantidade: entrada.quantidade,
      status,
      duplicado,
      forcado,
      match_tipo: escolherMatchTipo(evidencias),
      distribuidora: principal ? principal.distribuidora : null,
      data: principal ? principal.data : null,
      quantidade_encontrada: principal ? principal.quantidade : null,
      numero_pedido: principal ? principal.numero_pedido : null,
      numero_pedido_portal: principal ? principal.numero_pedido_portal : null,
      numero_nf: principal ? principal.numero_nf : null,
      data_chegada: principal ? principal.data_chegada : null,
      evidencias
    };
    itensRelatorio.push(itemRelatorio);
    if (duplicado) duplicados.push(itemRelatorio);
  }

  const duplicadosPendentes = duplicados.filter((d) => !d.forcado);
  return {
    verificado_em: new Date().toISOString(),
    janela_dias: janelaDias,
    janela_inicio: inicioJanela,
    total_itens: itensRelatorio.length,
    total_duplicados: duplicados.length,
    total_pendentes: duplicadosPendentes.length,
    tem_duplicados: duplicadosPendentes.length > 0,
    requer_confirmacao: duplicadosPendentes.length > 0,
    itens: itensRelatorio,
    duplicados,
    duplicados_pendentes: duplicadosPendentes,
    livres: itensRelatorio.filter((i) => !i.duplicado).map((i) => i.ean),
    fontes
  };
}

/**
 * Verificação completa (assíncrona): núcleo SQLite + leitura de
 * `CAB_NOTAS` / `ITEM_NOTAS` no Digifarma. Se o Digifarma falhar, o relatório
 * sai mesmo assim com `fontes.digifarma = 'indisponivel'`.
 * `queryDigifarma` é injetável (testes offline); sem ele, tenta carregar
 * `./digifarma.service` e, se não conseguir, degrada sem a fonte.
 */
async function verificarDuplicidadeCarrinhoCompleto(db, itens, opcoes, queryDigifarma) {
  const relatorio = verificarDuplicidadeCarrinho(db, itens, opcoes);
  const opts = opcoes || {};
  const janelaDias = relatorio.janela_dias;
  const inicioJanela = relatorio.janela_inicio;
  let fn = queryDigifarma || null;
  if (!fn) {
    try {
      fn = require('./digifarma.service').queryDigifarma;
    } catch (e) {
      fn = null;
    }
  }
  if (!fn) {
    relatorio.fontes.digifarma = 'indisponivel';
    return relatorio;
  }
  // Re-resolve os EANs (entrada + equivalentes) de cada item e busca as
  // chegadas no Digifarma, mesclando com as evidências já encontradas.
  const porEan = new Map(relatorio.itens.map((i) => [i.ean, i]));
  for (const item of relatorio.itens) {
    const eansEq = resolverEansEquivalentes(db, item.ean, item.descricao);
    let evidenciasDigifarma = [];
    try {
      evidenciasDigifarma = await buscarEmDigifarmaCabNotas(fn, eansEq, inicioJanela, opts.timeoutDigifarmaMs);
      relatorio.fontes.digifarma = 'ok';
    } catch (e) {
      relatorio.fontes.digifarma = 'indisponivel';
      break;
    }
    if (evidenciasDigifarma.length === 0) continue;
    for (const ev of evidenciasDigifarma) {
      if (ev.ean_encontrado && ev.ean_encontrado !== item.ean) ev.match_tipo = 'equivalente';
    }
    const alvo = porEan.get(item.ean);
    alvo.evidencias = [...alvo.evidencias, ...evidenciasDigifarma];
    alvo.status = classificarPorEvidencias(alvo.evidencias);
    alvo.duplicado = alvo.status !== 'livre';
    alvo.match_tipo = escolherMatchTipo(alvo.evidencias);
    const principal = alvo.evidencias[0] || null;
    alvo.distribuidora = principal ? principal.distribuidora : alvo.distribuidora;
    alvo.data = principal ? principal.data : alvo.data;
    alvo.quantidade_encontrada = principal ? principal.quantidade : alvo.quantidade_encontrada;
    alvo.numero_nf = principal ? principal.numero_nf : alvo.numero_nf;
    alvo.data_chegada = principal ? principal.data_chegada : alvo.data_chegada;
  }
  relatorio.duplicados = relatorio.itens.filter((i) => i.duplicado);
  relatorio.duplicados_pendentes = relatorio.duplicados.filter((d) => !d.forcado);
  relatorio.total_duplicados = relatorio.duplicados.length;
  relatorio.total_pendentes = relatorio.duplicados_pendentes.length;
  relatorio.tem_duplicados = relatorio.duplicados_pendentes.length > 0;
  relatorio.requer_confirmacao = relatorio.duplicados_pendentes.length > 0;
  return relatorio;
}

/**
 * Filtra os itens do carrinho removendo os duplicados NÃO forçados.
 * Retorna { itens, removidos } — `removidos` são os itens do relatório
 * marcados como duplicados e sem `forcado`.
 */
function filtrarItensDuplicados(itens, relatorio) {
  const pendentes = new Set((relatorio && relatorio.duplicados_pendentes ? relatorio.duplicados_pendentes : []).map((d) => normalizarEan(d.ean)));
  const mantidos = [];
  const removidos = [];
  for (const it of itens || []) {
    const ean = normalizarEan(it && it.ean);
    if (ean && pendentes.has(ean)) {
      removidos.push(it);
    } else {
      mantidos.push(it);
    }
  }
  return { itens: mantidos, removidos };
}

module.exports = {
  JANELA_PADRAO_DIAS,
  STATUS_EM_TRANSITO_BELAPED,
  STATUS_RECEBIDO_BELAPED,
  normalizarEan,
  hojeISO,
  inicioJanelaISO,
  resolverEansEquivalentes,
  buscarEmBelapedPedidos,
  buscarEmOrders,
  buscarEmRegras,
  buscarEmInvoices,
  buscarEmDigifarmaCabNotas,
  classificarPorEvidencias,
  verificarDuplicidadeCarrinho,
  verificarDuplicidadeCarrinhoCompleto,
  filtrarItensDuplicados
};
