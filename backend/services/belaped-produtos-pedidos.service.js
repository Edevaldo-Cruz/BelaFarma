/**
 * backend/services/belaped-produtos-pedidos.service.js
 * Busca unificada de "Produtos Pedidos" no BelaPed:
 *  - Cruza Pedidos BelaPed (belaped_pedidos + belaped_pedidos_itens),
 *    Carrinhos abertos (RASCUNHO / CARRINHO_GERADO) e NFs recebidas
 *    (invoices + invoice_items).
 *  - Aceita busca por nome, EAN ou princípio ativo (quando disponível no catálogo).
 *  - Enriquece cada resultado com estoque atual na farmácia, alerta de corte
 *    (qtd_faturada < qtd_pedida), flag "JÁ PEDIDO / EM TRÂNSITO" e comparativo
 *    1º vs 2º lugar na última cotação (belaped_cotacoes_reais).
 */

const STATUS_CARRINHO = new Set(['RASCUNHO', 'CARRINHO_GERADO']);
const STATUS_EM_TRANSITO = new Set([
  'EM_ANDAMENTO',
  'FINALIZADO_PELO_ROBO',
  'FINALIZADO_PELO_USUARIO',
  'AGUARDANDO_CONFIRMACAO_MANUAL',
  'FATURADO'
]);
const STATUS_RECEBIDO = new Set(['RECEBIDO', 'NF_RECEBIDA']);

function normalizarTexto(texto) {
  return String(texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function apenasDigitos(texto) {
  return String(texto || '').replace(/\D/g, '');
}

function tabelaExiste(db, nomeTabela) {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(nomeTabela);
    return Boolean(row);
  } catch (_) {
    return false;
  }
}

function colunasTabela(db, nomeTabela) {
  try {
    if (!tabelaExiste(db, nomeTabela)) return new Set();
    return new Set(db.pragma(`table_info(${nomeTabela})`).map((c) => c.name));
  } catch (_) {
    return new Set();
  }
}

function normalizarDias(dias) {
  if (dias === 'all' || dias === 'tudo' || dias === 'TODAS' || dias === 'ALL') return null;
  const n = Number(dias);
  if (!Number.isFinite(n) || n <= 0) return 30;
  return Math.min(Math.max(Math.round(n), 1), 3650);
}

function calcularDataCorteIso(dias, agoraMs = Date.now()) {
  if (dias == null) return null;
  const dt = new Date(agoraMs - dias * 24 * 60 * 60 * 1000);
  return dt.toISOString().slice(0, 10);
}

function extrairDataOrdenacao(valor) {
  if (!valor) return 0;
  const str = String(valor).trim();
  const iso = str.length === 10 ? `${str}T12:00:00Z` : str.replace(' ', 'T');
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? 0 : ts;
}

/**
 * Busca EANs no catálogo cujo princípio ativo (ou descrição/apresentação)
 * case com o termo pesquisado — permite digitar "tadalafila" e encontrar
 * também marcas comerciais vinculadas ao princípio ativo.
 */
function coletarEansPorPrincipioAtivo(db, termoNorm) {
  const eans = new Set();
  if (!termoNorm || termoNorm.length < 3) return eans;

  // 1. Tabela products (se existir com principio_ativo / active_ingredient)
  const prodCols = colunasTabela(db, 'products');
  if (prodCols.size > 0) {
    const paCol = prodCols.has('principio_ativo')
      ? 'principio_ativo'
      : prodCols.has('active_ingredient')
      ? 'active_ingredient'
      : prodCols.has('substancia')
      ? 'substancia'
      : null;
    const eanCol = prodCols.has('barcode')
      ? 'barcode'
      : prodCols.has('ean')
      ? 'ean'
      : null;

    if (paCol && eanCol) {
      try {
        const rows = db
          .prepare(`SELECT ${eanCol} as ean, ${paCol} as pa FROM products WHERE ${paCol} IS NOT NULL AND ${eanCol} IS NOT NULL`)
          .all();
        for (const r of rows) {
          if (normalizarTexto(r.pa).includes(termoNorm)) {
            const d = apenasDigitos(r.ean);
            if (d) eans.add(d);
          }
        }
      } catch (_) {}
    }
  }

  // 2. Tabela belaped_equivalencias (se existir)
  const eqCols = colunasTabela(db, 'belaped_equivalencias');
  if (eqCols.size > 0) {
    const paCol = eqCols.has('principio_ativo')
      ? 'principio_ativo'
      : eqCols.has('grupo')
      ? 'grupo'
      : null;
    const eanCol = eqCols.has('ean') ? 'ean' : null;
    if (paCol && eanCol) {
      try {
        const rows = db
          .prepare(`SELECT ${eanCol} as ean, ${paCol} as pa FROM belaped_equivalencias WHERE ${paCol} IS NOT NULL AND ${eanCol} IS NOT NULL`)
          .all();
        for (const r of rows) {
          if (normalizarTexto(r.pa).includes(termoNorm)) {
            const d = apenasDigitos(r.ean);
            if (d) eans.add(d);
          }
        }
      } catch (_) {}
    }
  }

  return eans;
}

/**
 * Mapa de estoque atual por EAN consultando compras_estoque_cache,
 * digifarma_products_cache e products (nesta ordem de prioridade).
 */
function carregarMapaEstoque(db, eansList) {
  const mapa = new Map();
  if (!eansList.length) return mapa;
  const placeholders = eansList.map(() => '?').join(',');

  if (tabelaExiste(db, 'compras_estoque_cache')) {
    try {
      const rows = db
        .prepare(`SELECT ean, saldo FROM compras_estoque_cache WHERE ean IN (${placeholders})`)
        .all(...eansList);
      for (const r of rows) {
        const d = apenasDigitos(r.ean);
        if (d && r.saldo != null) mapa.set(d, Number(r.saldo));
      }
    } catch (_) {}
  }

  const faltantes1 = eansList.filter((e) => !mapa.has(e));
  if (faltantes1.length > 0 && tabelaExiste(db, 'digifarma_products_cache')) {
    try {
      const ph = faltantes1.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT codigo_barras as ean, estoque_atual FROM digifarma_products_cache WHERE codigo_barras IN (${ph})`)
        .all(...faltantes1);
      for (const r of rows) {
        const d = apenasDigitos(r.ean);
        if (d && r.estoque_atual != null) mapa.set(d, Number(r.estoque_atual));
      }
    } catch (_) {}
  }

  const faltantes2 = eansList.filter((e) => !mapa.has(e));
  if (faltantes2.length > 0 && tabelaExiste(db, 'products')) {
    const prodCols = colunasTabela(db, 'products');
    const eanCol = prodCols.has('barcode') ? 'barcode' : prodCols.has('ean') ? 'ean' : null;
    const qtyCol = prodCols.has('stock_qty') ? 'stock_qty' : prodCols.has('estoque') ? 'estoque' : null;
    if (eanCol && qtyCol) {
      try {
        const ph = faltantes2.map(() => '?').join(',');
        const rows = db
          .prepare(`SELECT ${eanCol} as ean, ${qtyCol} as qty FROM products WHERE ${eanCol} IN (${ph})`)
          .all(...faltantes2);
        for (const r of rows) {
          const d = apenasDigitos(r.ean);
          if (d && r.qty != null) mapa.set(d, Number(r.qty));
        }
      } catch (_) {}
    }
  }

  return mapa;
}

/**
 * Carrega o comparativo 1º vs 2º lugar na última cotação real (belaped_cotacoes_reais)
 * para os EANs encontrados.
 */
function carregarMapaCotacoes(db, eansList) {
  const mapa = new Map();
  if (!eansList.length || !tabelaExiste(db, 'belaped_cotacoes_reais')) return mapa;

  try {
    const placeholders = eansList.map(() => '?').join(',');
    const rows = db
      .prepare(`
        SELECT ean, fornecedor, preco, updated_at
        FROM belaped_cotacoes_reais
        WHERE ean IN (${placeholders})
          AND (disponivel = 1 OR disponivel IS NULL)
          AND preco IS NOT NULL
          AND preco > 0
        ORDER BY ean ASC, preco ASC
      `)
      .all(...eansList);

    const porEan = new Map();
    for (const r of rows) {
      const d = apenasDigitos(r.ean);
      if (!d) continue;
      if (!porEan.has(d)) porEan.set(d, []);
      porEan.get(d).push({
        fornecedor: String(r.fornecedor || '').trim(),
        preco: Number(Number(r.preco).toFixed(2)),
        updated_at: r.updated_at || null
      });
    }

    for (const [ean, lista] of porEan.entries()) {
      const primeiro = lista[0] || null;
      const segundo = lista[1] || null;
      let economiaUnit = null;
      let economiaPct = null;
      if (primeiro && segundo && segundo.preco > 0) {
        economiaUnit = Number((segundo.preco - primeiro.preco).toFixed(2));
        economiaPct = Number((((segundo.preco - primeiro.preco) / segundo.preco) * 100).toFixed(1));
      }
      mapa.set(ean, {
        primeiro,
        segundo,
        total_cotados: lista.length,
        economia_unit: economiaUnit,
        economia_pct: economiaPct
      });
    }
  } catch (_) {}

  return mapa;
}

function itemCasaComBusca(item, termoNorm, termoDigitos, eansPrincipioAtivo) {
  if (!termoNorm && !termoDigitos) return true;
  const eanLimpo = apenasDigitos(item.ean);
  if (termoDigitos && termoDigitos.length >= 4 && eanLimpo.includes(termoDigitos)) {
    return true;
  }
  if (eanLimpo && eansPrincipioAtivo.has(eanLimpo)) {
    return true;
  }
  if (!termoNorm) return false;
  const textoBusca = normalizarTexto(
    `${item.descricao || ''} ${item.distribuidora || ''} ${item.nf || ''} ${item.numero_pedido_portal || ''}`
  );
  // Todos os tokens digitados precisam existir (ex.: "tadalafila 20mg")
  const tokens = termoNorm.split(' ').filter(Boolean);
  return tokens.every((tk) => textoBusca.includes(tk));
}

/**
 * Consulta unificada de produtos pedidos (Pedidos BelaPed + Carrinhos + NFs recebidas).
 */
function buscarProdutosPedidos(db, filtros = {}) {
  const queryBruta = String(filtros.q || '').trim();
  const termoNorm = normalizarTexto(queryBruta);
  const termoDigitos = apenasDigitos(queryBruta);
  const dias = normalizarDias(filtros.dias ?? 30);
  const statusFiltro = String(filtros.status || 'todos').toLowerCase() === 'abertos' ? 'abertos' : 'todos';
  const distFiltroNorm = normalizarTexto(filtros.distribuidora || '');
  const limit = Math.min(Math.max(Number(filtros.limit) || 100, 1), 300);
  const dataCorteIso = calcularDataCorteIso(dias, filtros.agoraMs || Date.now());

  const eansPrincipioAtivo = coletarEansPorPrincipioAtivo(db, termoNorm);
  const resultadosBrutos = [];

  // 1. Pedidos e Carrinhos do BelaPed (belaped_pedidos + belaped_pedidos_itens)
  if (tabelaExiste(db, 'belaped_pedidos') && tabelaExiste(db, 'belaped_pedidos_itens')) {
    const pedCols = colunasTabela(db, 'belaped_pedidos');
    const itemCols = colunasTabela(db, 'belaped_pedidos_itens');

    const selNumPortal = pedCols.has('numero_pedido_portal') ? 'p.numero_pedido_portal' : 'NULL as numero_pedido_portal';
    const selComprovante = pedCols.has('comprovante_url') ? 'p.comprovante_url' : 'NULL as comprovante_url';
    const selPrazoEsc = pedCols.has('prazo_escolhido') ? 'p.prazo_escolhido' : 'NULL as prazo_escolhido';
    const selPrecoCobrado = itemCols.has('preco_cobrado') ? 'i.preco_cobrado' : 'NULL as preco_cobrado';
    const selQtdFaturada = itemCols.has('qtd_faturada') ? 'i.qtd_faturada' : 'NULL as qtd_faturada';

    let where = '1=1';
    const params = [];
    if (dataCorteIso) {
      where += " AND substr(COALESCE(p.created_at, ''), 1, 10) >= ?";
      params.push(dataCorteIso);
    }

    const rows = db
      .prepare(`
        SELECT
          p.id as pedido_id,
          p.distribuidora,
          p.status,
          p.prazo_previsto,
          p.nf,
          p.observacoes,
          p.created_at,
          ${selNumPortal},
          ${selComprovante},
          ${selPrazoEsc},
          i.id as item_id,
          i.ean,
          i.descricao,
          i.qtd_pedida,
          i.preco_cotado,
          ${selQtdFaturada},
          ${selPrecoCobrado}
        FROM belaped_pedidos p
        JOIN belaped_pedidos_itens i ON i.pedido_id = p.id
        WHERE ${where}
        ORDER BY p.created_at DESC, i.id DESC
      `)
      .all(...params);

    for (const r of rows) {
      const status = String(r.status || 'CARRINHO_GERADO').toUpperCase();
      const isCarrinho = STATUS_CARRINHO.has(status);
      const emTransito = STATUS_EM_TRANSITO.has(status);
      const qtdPedida = Number(r.qtd_pedida) || 0;
      const qtdFaturada = r.qtd_faturada != null ? Number(r.qtd_faturada) : null;
      const precoUnit = Number(r.preco_cobrado != null ? r.preco_cobrado : r.preco_cotado) || 0;
      const teveCorte = qtdFaturada != null && qtdFaturada < qtdPedida;

      resultadosBrutos.push({
        uid: `bp-${r.pedido_id}-${r.item_id}`,
        origem: isCarrinho ? 'CARRINHO' : 'PEDIDO_BELAPED',
        pedido_id: r.pedido_id,
        ean: apenasDigitos(r.ean) || String(r.ean || '').trim(),
        descricao: String(r.descricao || '').trim(),
        distribuidora: String(r.distribuidora || '').trim(),
        status,
        em_transito: emTransito,
        em_carrinho: isCarrinho,
        data_pedido: r.created_at || null,
        prazo_previsto: r.prazo_previsto || null,
        prazo_escolhido: r.prazo_escolhido || null,
        numero_pedido_portal: r.numero_pedido_portal || null,
        nf: r.nf || null,
        comprovante_url: r.comprovante_url || null,
        qtd_pedida: qtdPedida,
        qtd_faturada: qtdFaturada,
        teve_corte: teveCorte,
        qtd_cortada: teveCorte ? Number((qtdPedida - qtdFaturada).toFixed(2)) : 0,
        preco_unitario: Number(precoUnit.toFixed(2)),
        total_item: Number((precoUnit * (qtdFaturada != null ? qtdFaturada : qtdPedida)).toFixed(2)),
        observacoes: r.observacoes || null
      });
    }
  }

  // 2. NFs de entrada já recebidas (invoices + invoice_items)
  if (tabelaExiste(db, 'invoices') && tabelaExiste(db, 'invoice_items')) {
    const itemCols = colunasTabela(db, 'invoice_items');
    const eanCol = itemCols.has('barcode') ? 'ii.barcode' : 'NULL as barcode';
    const unitCostCol = itemCols.has('unit_cost') ? 'ii.unit_cost' : '0 as unit_cost';
    const totalCostCol = itemCols.has('total_cost') ? 'ii.total_cost' : '0 as total_cost';

    let where = "(inv.status IS NULL OR inv.status != 'Cancelada')";
    const params = [];
    if (dataCorteIso) {
      where += " AND substr(COALESCE(inv.issue_date, inv.created_at, ''), 1, 10) >= ?";
      params.push(dataCorteIso);
    }

    const rows = db
      .prepare(`
        SELECT
          inv.id as invoice_id,
          inv.invoice_number,
          inv.supplier_name,
          inv.issue_date,
          inv.created_at,
          ii.id as item_id,
          ${eanCol} as ean,
          ii.product_name as descricao,
          ii.quantity as qtd,
          ${unitCostCol} as preco_unit,
          ${totalCostCol} as total_item
        FROM invoices inv
        JOIN invoice_items ii ON ii.invoice_id = inv.id
        WHERE ${where}
        ORDER BY COALESCE(inv.issue_date, inv.created_at) DESC
      `)
      .all(...params);

    for (const r of rows) {
      const qtd = Number(r.qtd) || 0;
      const precoUnit = Number(r.preco_unit) || 0;
      const totalItem = Number(r.total_item) || Number((qtd * precoUnit).toFixed(2));
      resultadosBrutos.push({
        uid: `nf-${r.invoice_id}-${r.item_id}`,
        origem: 'NF_RECEBIDA',
        pedido_id: null,
        invoice_id: r.invoice_id,
        ean: apenasDigitos(r.ean) || String(r.ean || '').trim(),
        descricao: String(r.descricao || '').trim(),
        distribuidora: String(r.supplier_name || '').trim(),
        status: 'NF_RECEBIDA',
        em_transito: false,
        em_carrinho: false,
        data_pedido: r.issue_date || r.created_at || null,
        prazo_previsto: null,
        prazo_escolhido: null,
        numero_pedido_portal: null,
        nf: r.invoice_number ? String(r.invoice_number) : null,
        comprovante_url: null,
        qtd_pedida: qtd,
        qtd_faturada: qtd,
        teve_corte: false,
        qtd_cortada: 0,
        preco_unitario: Number(precoUnit.toFixed(2)),
        total_item: Number(totalItem.toFixed(2)),
        observacoes: null
      });
    }
  }

  // Conjunto de EANs que têm pedido ativo (em trânsito ou carrinho) no recorte
  const eansComPedidoAtivo = new Set();
  for (const it of resultadosBrutos) {
    if (it.ean && (it.em_transito || it.em_carrinho)) {
      eansComPedidoAtivo.add(it.ean);
    }
  }

  // Filtragem por busca, status e distribuidora
  const filtrados = resultadosBrutos.filter((it) => {
    if (statusFiltro === 'abertos' && !it.em_transito && !it.em_carrinho) return false;
    if (distFiltroNorm && !normalizarTexto(it.distribuidora).includes(distFiltroNorm)) return false;
    return itemCasaComBusca(it, termoNorm, termoDigitos, eansPrincipioAtivo);
  });

  // Ordenação: mais recente primeiro
  filtrados.sort((a, b) => extrairDataOrdenacao(b.data_pedido) - extrairDataOrdenacao(a.data_pedido));

  const resumo = {
    total_encontrados: filtrados.length,
    em_transito: filtrados.filter((i) => i.em_transito).length,
    em_carrinho: filtrados.filter((i) => i.em_carrinho).length,
    recebidos: filtrados.filter((i) => STATUS_RECEBIDO.has(i.status)).length,
    com_corte: filtrados.filter((i) => i.teve_corte).length,
    cancelados: filtrados.filter((i) => i.status === 'CANCELADO' || i.status === 'ERRO_COMPRA').length
  };

  const pagina = filtrados.slice(0, limit);
  const eansUnicos = [...new Set(pagina.map((i) => apenasDigitos(i.ean)).filter(Boolean))];
  const mapaEstoque = carregarMapaEstoque(db, eansUnicos);
  const mapaCotacoes = carregarMapaCotacoes(db, eansUnicos);

  const itens = pagina.map((it) => {
    const eanDig = apenasDigitos(it.ean);
    return {
      ...it,
      estoque_atual: eanDig && mapaEstoque.has(eanDig) ? mapaEstoque.get(eanDig) : null,
      ja_pedido_em_transito: Boolean(eanDig && eansComPedidoAtivo.has(eanDig)),
      cotacao_comparativo: eanDig && mapaCotacoes.has(eanDig) ? mapaCotacoes.get(eanDig) : null
    };
  });

  return {
    success: true,
    query: queryBruta,
    filtros: {
      dias: dias === null ? 'all' : dias,
      status: statusFiltro,
      distribuidora: filtros.distribuidora || '',
      limit
    },
    resumo,
    itens
  };
}

module.exports = {
  buscarProdutosPedidos,
  normalizarTexto,
  normalizarDias
};
