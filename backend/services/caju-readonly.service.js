const { queryDigifarma: defaultQueryDigifarma } = require('./digifarma.service');
const economiaComprasService = require('./economia-compras.service');
const { createProductPhotosService } = require('./product-photos.service');

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos

function norm(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s.,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normEan(e) {
  return String(e || '').replace(/\D/g, '');
}

function classificarCategoriaProduto(nomeNorm) {
  if (/\b(ABS|ABSORV|FRALDA|FR GERI|FR INF|PROTETOR DIAR|ALWAYS|INTIMUS|SYM|CAREFREE|MILI|PAMPERS|HUGGIES|PERSONAL|BIGFRAL|TENA|PLENITUD|COTIDIAN|BABYSEC|POM POM|ISABABY|OB )/.test(nomeNorm)
    && !/LENC|TOALHA|SABON|SHAMP|CREME|POMADA|TALCO|COLONIA/.test(nomeNorm)) {
    return 'FRALDAS';
  }
  if (/\b(SHAMP|CONDIC|CREME|TINT|COLORAC|ESMAL|ACETONA|REMOVED|DESOD|SABON|PERF|COLONIA|GELATINA|GUANIDINA|RELAX|TOALHA UMED|LENC|ESCOVA|FIO DENTAL|ENXAG|APARELHO|LAMINA|CORTADOR|TALCO|HIDRAT|MASCARA CAP|OLEO CAP|PROTETOR SOLAR|MAQUIAGEM|BATOM|BASE )/.test(nomeNorm)) {
    return 'PERFUMARIA';
  }
  return 'MEDICAMENTOS';
}

function stripSecretsFromRow(row) {
  if (!row || typeof row !== 'object') return row;
  const clean = {};
  for (const [k, v] of Object.entries(row)) {
    if (/senha|pass|token|secret|key|cookie|auth|credencial|usuario|login|email/i.test(k)) continue;
    clean[k] = v;
  }
  return clean;
}

function createCajuReadonlyService(db, deps = {}) {
  const queryDigifarma = deps.queryDigifarma || defaultQueryDigifarma;
  const calcularEconomiaRetroativa = deps.calcularEconomiaRetroativa || economiaComprasService.calcularEconomiaRetroativa;
  const productPhotosService = deps.productPhotosService || createProductPhotosService(db, {
    uploadsDir: deps.productPhotosDir
  });

  let digiCache = { ts: 0, data: null };

  function limparCache() {
    digiCache = { ts: 0, data: null };
  }

  /**
   * Carrega fotografia somente leitura do Digifarma de forma SEQUENCIAL (evita Query Timeout no Firebird)
   */
  async function carregarSnapshotDigifarma(force = false) {
    if (!force && digiCache.data && (Date.now() - digiCache.ts) < CACHE_TTL_MS) {
      return digiCache.data;
    }

    // 1. Produtos ativos
    const produtos = await queryDigifarma(`
      SELECT PRODUTO_ID, COD_BARRAS, PRODUTO, APRESENTACAO, PROD_SALDO, PROD_PRCOMPRA, VALOR_ULT_COMPRA, PROD_PRVENDA, PROD_ATIVO
      FROM PRODUTOS
      WHERE PROD_ATIVO = 'S'
    `, [], 45000);

    // 2. Vendas dos últimos 90 dias
    const vendas90 = await queryDigifarma(`
      SELECT iv.PRODUTO_ID, SUM(iv.ITEMVEND_QUANT) AS QTD_90D
      FROM ITEM_VENDAS iv
      JOIN CAB_VENDAS v ON v.VENDA_NOTA_ID = iv.VENDA_NOTA_ID
      WHERE v.VENDA_DATA_HORA >= CURRENT_DATE - 90
        AND (v.CANCELADO IS NULL OR v.CANCELADO <> 'S')
      GROUP BY iv.PRODUTO_ID
    `, [], 60000);
    const vendasMap = new Map();
    for (const r of vendas90 || []) {
      vendasMap.set(r.PRODUTO_ID, Number(r.QTD_90D || 0));
    }

    // 3. Últimas compras (180d) + entradas recentes (14d)
    const compras = await queryDigifarma(`
      SELECT i.PRODUTO_ID, c.DATA_EMISSAO, i.ITEM_NOTAS_QUANT, i.ITEM_NOTAS_PRCOMPRA, f.FORNECEDOR
      FROM ITEM_NOTAS i
      JOIN CAB_NOTAS c ON c.CAB_NOTA_ID = i.CAB_NOTA_ID
      LEFT JOIN FORNECEDORES f ON f.FORNECEDOR_ID = c.FORNECEDOR_ID
      WHERE c.ENTRADA_SAIDA = 'E'
        AND (c.CANCELAMENTO IS NULL OR c.CANCELAMENTO <> 'S')
        AND c.DATA_EMISSAO >= CURRENT_DATE - 180
        AND i.ITEM_NOTAS_QUANT > 0
      ORDER BY c.DATA_EMISSAO DESC
    `, [], 60000);

    const ultCompraMap = new Map();
    const entrou14dSet = new Set();
    const limite14d = Date.now() - 14 * 86400000;

    for (const r of compras || []) {
      const dt = r.DATA_EMISSAO ? new Date(r.DATA_EMISSAO) : null;
      const dtIso = dt && !Number.isNaN(dt.getTime()) ? dt.toISOString().slice(0, 10) : '';
      const precoUnit = Number(r.ITEM_NOTAS_PRCOMPRA || 0);
      if (!ultCompraMap.has(r.PRODUTO_ID) && precoUnit > 0) {
        ultCompraMap.set(r.PRODUTO_ID, {
          data: dtIso,
          precoUnit: Number(precoUnit.toFixed(2)),
          qtd: Number(r.ITEM_NOTAS_QUANT || 0),
          fornecedor: String(r.FORNECEDOR || '').trim()
        });
      }
      if (dt && !Number.isNaN(dt.getTime()) && dt.getTime() >= limite14d) {
        entrou14dSet.add(r.PRODUTO_ID);
      }
    }

    const itens = (produtos || []).map(p => {
      const ean = normEan(p.COD_BARRAS);
      const nome = `${String(p.PRODUTO || '').trim()} ${String(p.APRESENTACAO || '').trim()}`.trim();
      const nomeNorm = norm(nome);
      const qtd90d = vendasMap.get(p.PRODUTO_ID) || 0;
      const precoVenda = Number(p.PROD_PRVENDA || 0);
      const uc = ultCompraMap.get(p.PRODUTO_ID) || null;
      const custoFallback = Number(p.PROD_PRCOMPRA || p.VALOR_ULT_COMPRA || 0);
      return {
        produtoId: p.PRODUTO_ID,
        ean,
        nome,
        nomeNorm,
        categoria: classificarCategoriaProduto(nomeNorm),
        estoque: Number(p.PROD_SALDO || 0),
        precoVenda: Number(precoVenda.toFixed(2)),
        vendas90d: qtd90d,
        faturamento90d: Number((qtd90d * precoVenda).toFixed(2)),
        ultimaCompra: uc || (custoFallback > 0 ? { data: '', precoUnit: Number(custoFallback.toFixed(2)), qtd: 0, fornecedor: '' } : null),
        entrouNf14d: entrou14dSet.has(p.PRODUTO_ID)
      };
    });

    const porEan = new Map();
    for (const it of itens) {
      if (it.ean.length >= 8 && !porEan.has(it.ean)) {
        porEan.set(it.ean, it);
      }
    }

    const snapshot = {
      geradoEm: new Date().toISOString(),
      totalProdutos: itens.length,
      itens,
      porEan
    };
    digiCache = { ts: Date.now(), data: snapshot };
    return snapshot;
  }

  /**
   * Lê mapas de anti-duplicidade, regras, cotações recentes e faltas manuais do SQLite (somente SELECT)
   */
  function lerContextoSqlite(diasPedidos = 14) {
    const regrasPorEan = new Map();
    const pedidosPorEan = new Map();
    const cotacoesPorEan = new Map();
    const faltasBalcao = [];

    if (!db) {
      return { regrasPorEan, pedidosPorEan, cotacoesPorEan, faltasBalcao };
    }

    // 1. Regras de produtos (ja_pedido_ate, nao_cotar, nao_carrinho, adiar_ate)
    try {
      const regras = db.prepare(`
        SELECT chave_regra, ean, produto_id, descricao, nao_cotar, nao_carrinho, motivo_justificativa, adiar_ate, ja_pedido_ate
        FROM belaped_produtos_regras
      `).all();
      for (const r of regras) {
        const e = normEan(r.ean);
        if (e.length >= 8) regrasPorEan.set(e, r);
      }
    } catch (_) {}

    // 2. Pedidos recentes no BelaPed (últimos N dias, não cancelados)
    try {
      const janela = `-${Math.max(1, Math.min(60, Number(diasPedidos) || 14))} days`;
      const rows = db.prepare(`
        SELECT pi.ean, pi.descricao, pi.qtd_pedida, pi.preco_cotado,
               p.id AS pedido_id, p.distribuidora, p.status, p.created_at
        FROM belaped_pedidos_itens pi
        JOIN belaped_pedidos p ON p.id = pi.pedido_id
        WHERE p.created_at >= datetime('now', ?)
          AND COALESCE(p.status, '') NOT LIKE '%CANCEL%'
        ORDER BY p.created_at DESC
      `).all(janela);
      for (const r of rows) {
        const e = normEan(r.ean);
        if (e.length < 8) continue;
        if (!pedidosPorEan.has(e)) pedidosPorEan.set(e, []);
        pedidosPorEan.get(e).push({
          pedidoId: r.pedido_id,
          distribuidora: r.distribuidora,
          status: r.status,
          data: String(r.created_at || '').slice(0, 10),
          qtd: Number(r.qtd_pedida || 0),
          precoCotado: Number(r.preco_cotado || 0)
        });
      }
    } catch (_) {}

    // 3. Últimas cotações reais gravadas por EAN
    try {
      const cots = db.prepare(`
        SELECT ean, fornecedor, preco, disponivel, descricao, updated_at
        FROM belaped_cotacoes_reais
        WHERE disponivel = 1 AND preco > 0
      `).all();
      for (const c of cots) {
        const e = normEan(c.ean);
        if (e.length < 8) continue;
        if (!cotacoesPorEan.has(e)) cotacoesPorEan.set(e, []);
        cotacoesPorEan.get(e).push({
          fornecedor: c.fornecedor,
          preco: Number(c.preco),
          updatedAt: c.updated_at
        });
      }
    } catch (_) {}

    // 4. Faltas manuais registradas no balcão (shortages)
    try {
      const sh = db.prepare(`
        SELECT * FROM shortages
        WHERE COALESCE(status, 'pending') NOT IN ('resolved', 'cancelled', 'purchased', 'comprado', 'cancelado')
        ORDER BY id DESC
        LIMIT 100
      `).all();
      for (const s of sh) {
        faltasBalcao.push(stripSecretsFromRow(s));
      }
    } catch (_) {}

    return { regrasPorEan, pedidosPorEan, cotacoesPorEan, faltasBalcao };
  }

  function enriquecerItem(item, ctx) {
    const regra = ctx.regrasPorEan.get(item.ean) || null;
    const pedidos14d = ctx.pedidosPorEan.get(item.ean) || [];
    const cotacoesRecentes = (ctx.cotacoesPorEan.get(item.ean) || [])
      .slice()
      .sort((a, b) => a.preco - b.preco);

    const hojeIso = new Date().toISOString().slice(0, 10);
    const jaPedidoVigente = Boolean(regra?.ja_pedido_ate && String(regra.ja_pedido_ate).slice(0, 10) >= hojeIso);
    const adiadoVigente = Boolean(regra?.adiar_ate && String(regra.adiar_ate).slice(0, 10) >= hojeIso);

    return {
      ean: item.ean,
      produtoId: item.produtoId,
      nome: item.nome,
      categoria: item.categoria,
      estoque: item.estoque,
      precoVenda: item.precoVenda,
      vendas90d: item.vendas90d,
      faturamento90d: item.faturamento90d,
      ultimaCompra: item.ultimaCompra,
      antiDuplicidade: {
        bloqueadoDuplicidade: item.entrouNf14d || jaPedidoVigente || pedidos14d.length > 0,
        entrouNf14d: item.entrouNf14d,
        jaPedidoAte: regra?.ja_pedido_ate || null,
        jaPedidoVigente,
        naoCotar: Boolean(regra?.nao_cotar),
        naoCarrinho: Boolean(regra?.nao_carrinho),
        adiadoAte: adiadoVigente ? regra.adiar_ate : null,
        motivoRegra: regra?.motivo_justificativa || '',
        pedidosRecentes14d: pedidos14d
      },
      ultimasCotacoesPortais: cotacoesRecentes
    };
  }

  /**
   * 1) Consulta contexto completo de produtos por EANs ou termo de busca
   */
  async function consultarProdutosContexto({ q = '', eans = [], limit = 50, force = false, baseUrl = '' } = {}) {
    const snap = await carregarSnapshotDigifarma(force);
    const ctx = lerContextoSqlite(14);
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));

    const eanList = (Array.isArray(eans) ? eans : String(eans || '').split(','))
      .map(normEan)
      .filter(e => e.length >= 8);

    let matches = [];
    if (eanList.length > 0) {
      const vistos = new Set();
      for (const e of eanList) {
        if (vistos.has(e)) continue;
        vistos.add(e);
        const found = snap.porEan.get(e);
        if (found) matches.push(found);
      }
    } else if (String(q || '').trim()) {
      const tokens = norm(q).split(' ').filter(Boolean);
      matches = snap.itens
        .filter(it => tokens.every(t => it.nomeNorm.includes(t) || it.ean.includes(t)))
        .sort((a, b) => (b.vendas90d - a.vendas90d) || (b.faturamento90d - a.faturamento90d) || (a.estoque - b.estoque))
        .slice(0, lim);
    }

    const resolverImagem = productPhotosService.createImageResolver({ baseUrl });

    return {
      geradoEm: snap.geradoEm,
      totalEncontrados: matches.length,
      itens: matches.map(m => {
        const img = resolverImagem(m);
        return {
          ...enriquecerItem(m, ctx),
          temImagem: Boolean(img.imagemUrl),
          imagemUrl: img.imagemUrl || null,
          imagemGenerica: Boolean(img.imagemGenerica),
          imagemOrigem: img.imagemOrigem || null,
          temFotoPropria: Boolean(img.temFotoPropria)
        };
      })
    };
  }

  function classificarNivelGiro(vendas90d) {
    const v = Number(vendas90d || 0);
    if (v <= 0) return 'SEM_GIRO_90D';
    if (v <= 3) return 'BAIXO_GIRO';
    if (v <= 15) return 'GIRO_MEDIO';
    return 'ALTO_GIRO';
  }

  /**
   * Busca URL de imagem do catálogo Napp (tabela scraped_images, somente leitura).
   * Tenta primeiro por EAN exato; se não achar, tenta pelas 2 primeiras palavras relevantes do nome.
   */
  function criarResolvedorImagemNapp() {
    const porEan = new Map();
    let stmtNome2 = null;
    let stmtNome1 = null;

    if (db) {
      try {
        const rows = db.prepare(`
          SELECT ean, image_url
          FROM scraped_images
          WHERE image_url IS NOT NULL AND image_url != ''
        `).all();
        for (const r of rows) {
          const e = normEan(r.ean);
          if (e.length >= 7 && !porEan.has(e)) {
            porEan.set(e, String(r.image_url).trim());
          }
        }
        stmtNome2 = db.prepare(`
          SELECT image_url FROM scraped_images
          WHERE name LIKE ? AND name LIKE ? AND image_url IS NOT NULL AND image_url != ''
          LIMIT 1
        `);
        stmtNome1 = db.prepare(`
          SELECT image_url FROM scraped_images
          WHERE name LIKE ? AND image_url IS NOT NULL AND image_url != ''
          LIMIT 1
        `);
      } catch (_) {}
    }

    return function resolverImagem(item) {
      if (!db) return null;
      const ean = normEan(item?.ean);
      if (ean && porEan.has(ean)) {
        return porEan.get(ean);
      }
      if (!stmtNome2 || !stmtNome1) return null;
      const words = String(item?.nome || '')
        .trim()
        .split(/\s+/)
        .filter(w => w.length >= 3)
        .slice(0, 2);
      try {
        if (words.length >= 2) {
          const r = stmtNome2.get(`%${words[0]}%`, `%${words[1]}%`);
          if (r?.image_url) return String(r.image_url).trim();
        } else if (words.length === 1) {
          const r = stmtNome1.get(`%${words[0]}%`);
          if (r?.image_url) return String(r.image_url).trim();
        }
      } catch (_) {}
      return null;
    };
  }

  /**
   * 1B) Consulta produtos para atendimento comercial (WhatsApp),
   *     filtrando estoque disponível e priorizando itens de menor giro.
   *     Anexa imagem do catálogo Napp (scraped_images) quando disponível.
   *     Retorna apenas campos seguros para o cliente (sem custo/fornecedor/cotações).
   */
  async function consultarProdutosAtendimento({
    q = '',
    eans = [],
    categoria = 'TODOS',
    apenasEmEstoque = true,
    apenasComImagem = false,
    apenasFotoPropria = false,
    priorizarBaixoGiro = true,
    maxVendas90d = null,
    minEstoque = 1,
    limit = 30,
    force = false,
    baseUrl = ''
  } = {}) {
    const snap = await carregarSnapshotDigifarma(force);
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));
    const catFiltro = String(categoria || 'TODOS').trim().toUpperCase();
    const minEst = Number.isFinite(Number(minEstoque)) ? Number(minEstoque) : 1;
    const maxVendas = (maxVendas90d !== null && maxVendas90d !== undefined && maxVendas90d !== '' && Number.isFinite(Number(maxVendas90d)))
      ? Number(maxVendas90d)
      : null;

    const eanList = (Array.isArray(eans) ? eans : String(eans || '').split(','))
      .map(normEan)
      .filter(e => e.length >= 8);

    let candidatos = snap.itens;

    if (eanList.length > 0) {
      const eanSet = new Set(eanList);
      candidatos = candidatos.filter(it => eanSet.has(it.ean));
    } else if (String(q || '').trim()) {
      const tokens = norm(q).split(' ').filter(Boolean);
      candidatos = candidatos.filter(it => tokens.every(t => it.nomeNorm.includes(t) || it.ean.includes(t)));
    }

    candidatos = candidatos.filter(it => {
      if (apenasEmEstoque && it.estoque < Math.max(1, minEst)) return false;
      if (!apenasEmEstoque && minEst > 0 && it.estoque < minEst) return false;
      if (catFiltro !== 'TODOS' && it.categoria !== catFiltro) return false;
      if (maxVendas !== null && it.vendas90d > maxVendas) return false;
      if (it.precoVenda <= 0) return false;
      return true;
    });

    candidatos = candidatos.slice().sort((a, b) => {
      if (priorizarBaixoGiro) {
        return (a.vendas90d - b.vendas90d) || (b.estoque - a.estoque) || (b.precoVenda - a.precoVenda);
      }
      return (b.vendas90d - a.vendas90d) || (b.estoque - a.estoque);
    });

    const resolverImagem = productPhotosService.createImageResolver({ baseUrl });
    const selecionados = [];
    let totalComImagem = 0;

    for (const it of candidatos) {
      const img = resolverImagem(it);
      const imagemUrl = img.imagemUrl;
      if (imagemUrl) totalComImagem += 1;
      if (apenasComImagem && !imagemUrl) continue;
      if (apenasFotoPropria && (!imagemUrl || img.imagemGenerica)) continue;
      if (selecionados.length < lim) {
        const nivelGiro = classificarNivelGiro(it.vendas90d);
        selecionados.push({
          ean: it.ean,
          produtoId: it.produtoId,
          nome: it.nome,
          categoria: it.categoria,
          estoque: it.estoque,
          precoVenda: it.precoVenda,
          vendas90d: it.vendas90d,
          nivelGiro,
          sugerirPrioritario: it.estoque > 0 && it.vendas90d <= 3,
          temImagem: Boolean(imagemUrl),
          imagemUrl: imagemUrl || null,
          imagemGenerica: Boolean(img.imagemGenerica),
          imagemOrigem: img.imagemOrigem || null,
          temFotoPropria: Boolean(img.temFotoPropria)
        });
      } else if (!apenasComImagem && !apenasFotoPropria) {
        break;
      }
    }

    return {
      geradoEm: snap.geradoEm,
      totalEncontrados: apenasComImagem ? totalComImagem : candidatos.length,
      totalRetornados: selecionados.length,
      priorizarBaixoGiro: Boolean(priorizarBaixoGiro),
      apenasComImagem: Boolean(apenasComImagem),
      apenasFotoPropria: Boolean(apenasFotoPropria),
      itens: selecionados
    };
  }

  /**
   * 2) Lista faltas reais importantes do Digifarma (zero duplicidade) + faltas manuais do balcão
   */
  async function listarFaltasImportantes({
    limit = 40,
    minVendas90d = 4,
    maxEstoque = 0,
    categoria = 'TODOS',
    force = false
  } = {}) {
    const snap = await carregarSnapshotDigifarma(force);
    const ctx = lerContextoSqlite(14);
    const lim = Math.max(1, Math.min(150, Number(limit) || 40));
    const minV = Math.max(0, Number(minVendas90d) || 0);
    const maxE = Number.isFinite(Number(maxEstoque)) ? Number(maxEstoque) : 0;
    const catAlvo = norm(categoria || 'TODOS');

    const filtrados = [];
    for (const it of snap.itens) {
      if (it.ean.length < 8) continue;
      if (it.estoque > maxE) continue;
      if (it.vendas90d < minV) continue;
      if (/SACOLA|SERVICO|TAXA|ENTREGA|RECARGA|XEROX/.test(it.nomeNorm)) continue;
      if (catAlvo !== 'TODOS' && it.categoria !== catAlvo) continue;

      const enr = enriquecerItem(it, ctx);
      if (enr.antiDuplicidade.bloqueadoDuplicidade || enr.antiDuplicidade.naoCotar || enr.antiDuplicidade.adiadoAte) {
        continue;
      }
      filtrados.push(enr);
    }

    filtrados.sort((a, b) => (b.vendas90d - a.vendas90d) || (b.faturamento90d - a.faturamento90d));

    return {
      geradoEm: snap.geradoEm,
      filtros: { limit: lim, minVendas90d: minV, maxEstoque: maxE, categoria: catAlvo },
      totalDisponiveis: filtrados.length,
      faltasDigifarma: filtrados.slice(0, lim),
      faltasBalcao: ctx.faltasBalcao
    };
  }

  /**
   * 3) Pedidos recentes (BelaPed + orders) + NFs de entrada recentes do Digifarma
   */
  async function listarPedidosRecentes({ dias = 14 } = {}) {
    const d = Math.max(1, Math.min(60, Number(dias) || 14));
    const janelaSql = `-${d} days`;

    let belapedPedidos = [];
    let pedidosBelinha = [];

    if (db) {
      try {
        const peds = db.prepare(`
          SELECT id, distribuidora, status, total, qtd_itens, qtd_unidades, prazo_previsto, nf, observacoes, numero_pedido_portal, created_at
          FROM belaped_pedidos
          WHERE created_at >= datetime('now', ?)
          ORDER BY created_at DESC
        `).all(janelaSql);

        const stmtItens = db.prepare(`
          SELECT ean, descricao, qtd_pedida, preco_cotado, qtd_faturada
          FROM belaped_pedidos_itens
          WHERE pedido_id = ?
        `);

        belapedPedidos = peds.map(p => ({
          ...p,
          itens: stmtItens.all(p.id)
        }));
      } catch (_) {}

      try {
        pedidosBelinha = db.prepare(`
          SELECT id, orderDate, distributor, seller, totalValue, arrivalForecast, status, invoiceNumber, paymentMethod, notes
          FROM orders
          WHERE orderDate >= date('now', ?)
          ORDER BY orderDate DESC
        `).all(janelaSql);
      } catch (_) {}
    }

    let nfsDigifarma = [];
    const agoraIso = new Date().toISOString();
    const dataCorteNf = (() => {
      const brtHoje = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Sao_Paulo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(new Date());
      const [y, m, dia] = brtHoje.split('-').map(Number);
      const dt = new Date(Date.UTC(y, m - 1, dia - d));
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
    })();
    let fonteNfs = 'digifarma_cab_notas';
    try {
      const nfs = await queryDigifarma(`
        SELECT c.CAB_NOTA_ID, c.DATA_EMISSAO, c.NOTA_FISCAL, c.VALOR_TOTAL, f.FORNECEDOR
        FROM CAB_NOTAS c
        LEFT JOIN FORNECEDORES f ON c.FORNECEDOR_ID = f.FORNECEDOR_ID
        WHERE c.ENTRADA_SAIDA = 'E'
          AND (c.CANCELAMENTO IS NULL OR c.CANCELAMENTO <> 'S')
          AND c.DATA_EMISSAO >= CAST(? AS DATE)
        ORDER BY c.DATA_EMISSAO DESC
      `, [dataCorteNf], 35000);

      nfsDigifarma = (nfs || []).map(n => ({
        notaId: n.CAB_NOTA_ID,
        notaFiscal: String(n.NOTA_FISCAL || '').trim(),
        dataEmissao: n.DATA_EMISSAO ? new Date(n.DATA_EMISSAO).toISOString().slice(0, 10) : '',
        valorTotal: Number(Number(n.VALOR_TOTAL || 0).toFixed(2)),
        fornecedor: String(n.FORNECEDOR || '').trim()
      }));
    } catch (err) {
      fonteNfs = 'digifarma_indisponivel';
      nfsDigifarma = { erro: err.message };
    }

    return {
      geradoEm: agoraIso,
      fonte: `belaped_sqlite+${fonteNfs}`,
      dias: d,
      belapedPedidos,
      pedidosBelinha,
      nfsDigifarma
    };
  }

  /**
   * 4) Portais ativos, pedidos mínimos, regras comerciais e equivalências (ZERO credenciais)
   */
  function obterPortaisERegras() {
    let portais = [];
    let regrasProdutos = [];
    let equivalencias = [];

    if (db) {
      try {
        portais = db.prepare('SELECT * FROM belaped_portais').all().map(stripSecretsFromRow);
      } catch (_) {}
      try {
        regrasProdutos = db.prepare(`
          SELECT chave_regra, ean, produto_id, descricao, nao_cotar, nao_carrinho, motivo_justificativa, adiar_ate, ja_pedido_ate, atualizado_em
          FROM belaped_produtos_regras
          ORDER BY atualizado_em DESC
          LIMIT 500
        `).all();
      } catch (_) {}
      try {
        equivalencias = db.prepare('SELECT * FROM belaped_equivalencias LIMIT 300').all().map(stripSecretsFromRow);
      } catch (_) {}
    }

    return {
      regrasComerciais: {
        sotonBloqueada: true,
        dpcCarrinhoPausado: true,
        dpcCarrinhoPausaMotivo: 'Pausa de carrinho na DPC desde 19/12/2026 (atrasos > 15 dias). Cotar apenas para referência.',
        cotacaoAutomaticaDesativada: true,
        fluxoDiretoCotacaoECarrinho: true,
        portaisAtivosCotacao: ['ORIENTE', 'DISTRIMED', 'MG_MEDICAMENTOS', 'DIVIMED', 'PROFARMA', 'DPC'],
        portaisAtivosCarrinho: ['ORIENTE', 'DISTRIMED', 'MG_MEDICAMENTOS', 'DIVIMED', 'PROFARMA'],
        proibidoSemConfirmacao: ['limparCarrinho', 'finalizarPedido', 'removerOuReduzirLinhaCarrinho'],
        minimosPortais: {
          ORIENTE: 450,
          MG_MEDICAMENTOS: 300,
          DIVIMED: 300,
          DPC_SEM_ST: 300,
          DISTRIMED_POR_CATEGORIA: {
            FARMA: 150,
            DEDICADA_PERFUMARIA: 150,
            FRALDAS: 150
          }
        },
        distrimedMinimosPorCategoria: {
          FARMA: 150,
          DEDICADA_PERFUMARIA: 150,
          FRALDAS: 150
        },
        dpcMinimoSemSt: 300
      },
      portais,
      regrasProdutos,
      equivalencias
    };
  }

  /**
   * 5) Economia Real Retroativa por NF do Digifarma (somente leitura)
   */
  async function obterEconomiaRetroativa({ dias = 90, distribuidora = 'TODAS' } = {}) {
    const fim = new Date().toISOString().slice(0, 10);
    const ini = new Date(Date.now() - Math.max(7, Math.min(365, Number(dias) || 90)) * 86400000).toISOString().slice(0, 10);
    return calcularEconomiaRetroativa({
      dataInicio: ini,
      dataFim: fim,
      distribuidora: String(distribuidora || 'TODAS'),
      limiteItens: 200
    });
  }

  return {
    limparCache,
    carregarSnapshotDigifarma,
    consultarProdutosContexto,
    consultarProdutosAtendimento,
    listarFaltasImportantes,
    listarPedidosRecentes,
    obterPortaisERegras,
    obterEconomiaRetroativa
  };
}

module.exports = {
  createCajuReadonlyService,
  classificarCategoriaProduto,
  stripSecretsFromRow
};
