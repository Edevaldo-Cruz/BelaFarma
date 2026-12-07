const { queryDigifarma } = require('./digifarma.service');
const db = require('../database');

/**
 * Cache em memória simples para as consultas pesadas de estoque
 */
const cacheStorage = {
  resumo: { data: null, expireAt: 0 },
  categorias: { data: null, expireAt: 0 },
  produtos: new Map() // chave: string de params, valor: { data, expireAt }
};

function formatarDataFirebird(date) {
  const pad = (num) => String(num).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Limpa todo o cache em memória
 */
function limparCacheEstoque() {
  console.log('[Stock Cache] Limpando todo o cache em memória do estoque.');
  cacheStorage.resumo = { data: null, expireAt: 0 };
  cacheStorage.categorias = { data: null, expireAt: 0 };
  cacheStorage.produtos.clear();
  return true;
}

/**
 * Obtém o resumo consolidador do estoque (cards estatísticos)
 * @param {boolean} bypassCache 
 * @returns {Promise<Object>}
 */
async function obterResumoEstoque(bypassCache = false) {
  // 1. Tenta ler do cache SQLite local (instantâneo < 5ms)
  if (!bypassCache) {
    try {
      const row = db.prepare('SELECT * FROM digifarma_stock_summary_cache WHERE id = ?').get('current');
      if (row && row.total_ativos > 0) {
        return {
          totalAtivos: row.total_ativos,
          totalSaidasMes: row.total_saidas_mes,
          qtdParados: row.qtd_parados_90d,
          valorParado: row.valor_parado_90d
        };
      }
    } catch (e) {}
  }

  if (!bypassCache && cacheStorage.resumo.data && Date.now() < cacheStorage.resumo.expireAt) {
    return cacheStorage.resumo.data;
  }

  const sqlAtivos = `
    SELECT COUNT(*) as TOTAL_ATIVOS
    FROM PRODUTOS
    WHERE PROD_ATIVO = 'S' AND PROD_SALDO > 0
  `;
  
  const data30DiasAtras = new Date();
  data30DiasAtras.setDate(data30DiasAtras.getDate() - 30);
  data30DiasAtras.setHours(0, 0, 0, 0);
  const inicio30Dias = formatarDataFirebird(data30DiasAtras);

  const sqlSaidasMes = `
    SELECT COALESCE(SUM(iv.ITEMVEND_QUANT), 0) as TOTAL_SAIDAS
    FROM ITEM_VENDAS iv
    JOIN CAB_VENDAS v ON iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID
    WHERE v.CANCELADO <> 'S'
      AND v.VENDA_DATA_HORA >= ?
  `;

  const sqlParados = `
    SELECT 
      COUNT(*) as QTD_PARADA,
      COALESCE(SUM(p.PROD_SALDO * COALESCE(p.PROD_PRCOMPRA, p.VALOR_ULT_COMPRA, 0)), 0) as VALOR_PARADO
    FROM PRODUTOS p
    WHERE p.PROD_ATIVO = 'S'
      AND p.PROD_SALDO > 0
      AND NOT EXISTS (
        SELECT FIRST 1 1 
        FROM ITEM_VENDAS iv
        JOIN CAB_VENDAS v ON iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID
        WHERE iv.PRODUTO_ID = p.PRODUTO_ID 
          AND v.CANCELADO <> 'S'
          AND v.VENDA_DATA_HORA >= CAST('NOW' AS TIMESTAMP) - 90
      )
  `;

  // Executa as consultas de forma sequencial para evitar concorrência no Firebird
  const ativosResult = await queryDigifarma(sqlAtivos);
  const saidasResult = await queryDigifarma(sqlSaidasMes, [inicio30Dias]);
  const paradosResult = await queryDigifarma(sqlParados);

  const result = {
    totalAtivos: ativosResult[0].TOTAL_ATIVOS || 0,
    totalSaidasMes: saidasResult[0].TOTAL_SAIDAS || 0,
    qtdParados: paradosResult[0].QTD_PARADA || 0,
    valorParado: paradosResult[0].VALOR_PARADO || 0
  };

  // Salva no cache por 5 minutos
  cacheStorage.resumo = { data: result, expireAt: Date.now() + 300000 };

  return result;
}

/**
 * Lista produtos do estoque com paginação e filtros
 * @param {Object} params 
 * @returns {Promise<Object>}
 */
async function listarProdutosEstoque(params = {}) {
  const limit = parseInt(params.limit) || 50;
  const offset = parseInt(params.offset) || 0;
  const search = params.search ? params.search.toUpperCase().trim() : '';
  const daysWithoutSales = parseInt(params.daysWithoutSales);
  const stockStatus = params.stockStatus || 'positivo'; // 'todos', 'positivo', 'zerado'
  const categoryId = params.categoryId;
  const sort = params.sort || 'nome_asc';
  const sortKey = sort.split(':')[0]; // Trata modificadores como "tempo_sem_venda:1"
  const bypassCache = params.bypassCache === 'true' || params.bypassCache === true;

  // Se não for forçada atualização, verifica cache
  const cacheKey = JSON.stringify({ limit, offset, search, daysWithoutSales, stockStatus, categoryId, sortKey });
  if (!bypassCache) {
    const cachedItem = cacheStorage.produtos.get(cacheKey);
    if (cachedItem && Date.now() < cachedItem.expireAt) {
      console.log('[Stock Service] Devolvendo listagem de produtos do cache.');
      return cachedItem.data;
    }
  }

  let whereClause = `p.PROD_ATIVO = 'S'`;
  const sqlParams = [];

  // Filtro de Busca
  if (search) {
    whereClause += ` AND (p.PRODUTO LIKE ? OR p.COD_BARRAS = ?)`;
    sqlParams.push(`%${search}%`, search);
  }

  // Filtro por quantidade em estoque
  if (stockStatus === 'positivo') {
    whereClause += ` AND p.PROD_SALDO > 0`;
  } else if (stockStatus === 'zerado') {
    whereClause += ` AND p.PROD_SALDO <= 0`;
  }

  // Filtro de Categoria
  if (categoryId) {
    whereClause += ` AND p.CATEGORIA_ID = ?`;
    sqlParams.push(parseInt(categoryId));
  }

  // Filtro de giro / inatividade (positivo = sem venda, negativo = com venda)
  if (!isNaN(daysWithoutSales) && daysWithoutSales !== 0) {
    if (daysWithoutSales > 0) {
      whereClause += ` AND NOT EXISTS (
        SELECT FIRST 1 1 
        FROM ITEM_VENDAS iv2
        JOIN CAB_VENDAS v2 ON iv2.VENDA_NOTA_ID = v2.VENDA_NOTA_ID
        WHERE iv2.PRODUTO_ID = p.PRODUTO_ID 
          AND v2.CANCELADO <> 'S'
          AND v2.VENDA_DATA_HORA >= CAST('NOW' AS TIMESTAMP) - CAST(? AS INTEGER)
      )`;
      sqlParams.push(daysWithoutSales);
    } else {
      const days = Math.abs(daysWithoutSales);
      whereClause += ` AND EXISTS (
        SELECT FIRST 1 1 
        FROM ITEM_VENDAS iv2
        JOIN CAB_VENDAS v2 ON iv2.VENDA_NOTA_ID = v2.VENDA_NOTA_ID
        WHERE iv2.PRODUTO_ID = p.PRODUTO_ID 
          AND v2.CANCELADO <> 'S'
          AND v2.VENDA_DATA_HORA >= CAST('NOW' AS TIMESTAMP) - CAST(? AS INTEGER)
      )`;
      sqlParams.push(days);
    }
  }

  // Ordenação
  let orderBy = 'p.PRODUTO ASC';
  const needsUltimaVenda = sortKey === 'tempo_sem_venda';

  if (sortKey === 'tempo_sem_venda') {
    orderBy = '9 ASC NULLS FIRST, p.PRODUTO ASC';
  } else if (sortKey === 'saldo_desc') {
    orderBy = 'p.PROD_SALDO DESC, p.PRODUTO ASC';
  } else if (sortKey === 'saldo_asc') {
    orderBy = 'p.PROD_SALDO ASC, p.PRODUTO ASC';
  } else if (sortKey === 'preco_desc') {
    orderBy = 'p.PROD_PRVENDA DESC, p.PRODUTO ASC';
  } else if (sortKey === 'preco_asc') {
    orderBy = 'p.PROD_PRVENDA ASC, p.PRODUTO ASC';
  } else if (sortKey === 'nome_desc') {
    orderBy = 'p.PRODUTO DESC';
  }

  // 1. Query para total count (paginação)
  const sqlCount = `
    SELECT COUNT(*) as TOTAL_COUNT
    FROM PRODUTOS p
    WHERE ${whereClause}
  `;

  // 2. Query de dados paginados (Otimização Suprema: remove subquery pesada de ULTIMA_VENDA se não for ordenar por ela)
  const sqlData = `
    SELECT FIRST ${limit} SKIP ${offset}
      p.PRODUTO_ID,
      p.PRODUTO,
      p.APRESENTACAO,
      p.COD_BARRAS,
      p.PROD_SALDO,
      CASE 
        WHEN p.PROD_PRPROMOCAO > 0 
             AND (p.INICIO_PROMOCAO IS NULL OR p.INICIO_PROMOCAO <= CURRENT_DATE) 
             AND (p.TERMINO_PROMOCAO IS NULL OR p.TERMINO_PROMOCAO >= CURRENT_DATE)
        THEN p.PROD_PRPROMOCAO
        ELSE p.PROD_PRVENDA
      END as PROD_PRVENDA,
      COALESCE(p.PROD_PRCOMPRA, p.VALOR_ULT_COMPRA, 0) as PROD_PRCOMPRA,
      COALESCE(p.PROD_ESTMINIMO, 0) as PROD_ESTMINIMO,
      c.CATEGORIA as CATEGORIA_NOME
      ${needsUltimaVenda ? `, (
        SELECT FIRST 1 v.VENDA_DATA_HORA 
        FROM ITEM_VENDAS iv
        JOIN CAB_VENDAS v ON iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID
        WHERE iv.PRODUTO_ID = p.PRODUTO_ID 
          AND v.CANCELADO <> 'S'
        ORDER BY v.VENDA_DATA_HORA DESC
      ) as ULTIMA_VENDA` : ''}
    FROM PRODUTOS p
    LEFT JOIN CATEGORIA c ON p.CATEGORIA_ID = c.CATEGORIA_ID
    WHERE ${whereClause}
    ORDER BY ${orderBy}
  `;

  const [countResult, dataResult] = await Promise.all([
    queryDigifarma(sqlCount, sqlParams),
    queryDigifarma(sqlData, sqlParams)
  ]);

  const total = countResult[0].TOTAL_COUNT || 0;

  // Busca dados de estoque mínimo e curva do cache SQLite
  const productIds = dataResult.map(r => r.PRODUTO_ID);
  const cacheMap = {};
  if (productIds.length > 0) {
    try {
      const placeholders = productIds.map(() => '?').join(',');
      const cachedRows = db.prepare(`
        SELECT produto_id, est_minimo_calculado, est_minimo_digifarma, curva_abc 
        FROM compras_estoque_cache 
        WHERE produto_id IN (${placeholders})
      `).all(productIds);
      cachedRows.forEach(c => {
        cacheMap[c.produto_id] = c;
      });
    } catch (e) {}
  }

  const items = dataResult.map(r => {
    const cached = cacheMap[r.PRODUTO_ID];
    const estMin = cached?.est_minimo_calculado !== undefined 
      ? cached.est_minimo_calculado 
      : (r.PROD_ESTMINIMO || 0);
    const estMax = Math.ceil(estMin * 1.2);
    const saldo = r.PROD_SALDO || 0;
    const pedidoMinimo = Math.max(0, estMin - saldo);

    return {
      id: r.PRODUTO_ID,
      name: r.PRODUTO ? r.PRODUTO.trim() : 'Sem Nome',
      presentation: r.APRESENTACAO ? r.APRESENTACAO.trim() : '',
      barcode: r.COD_BARRAS ? r.COD_BARRAS.trim() : '',
      saldo: saldo,
      estMinimoCalculado: estMin,
      estMaximoCalculado: estMax,
      pedidoMinimo: pedidoMinimo,
      curvaAbc: cached?.curva_abc || 'C',
      priceVenda: r.PROD_PRVENDA || 0,
      priceCompra: r.PROD_PRCOMPRA || 0,
      categoryName: r.CATEGORIA_NOME ? r.CATEGORIA_NOME.trim() : 'Sem Categoria',
      // Retorna lastSale apenas se veio no select, caso contrário nulo para o frontend preencher via lazy load
      lastSale: needsUltimaVenda ? r.ULTIMA_VENDA : null,
      saidasMes: null // Preenchido inteiramente via lazy load no frontend
    };
  });

  const response = { total, items };

  // Cache da listagem por 2 minutos
  cacheStorage.produtos.set(cacheKey, { data: response, expireAt: Date.now() + 120000 });

  return response;
}

/**
 * Busca as informações de vendas (última venda e saídas do mês) para uma lista de produtos específicos
 * Método rápido que usa chaves primárias e agrupamento leve indexado.
 * @param {Array<number>} productIds 
 * @returns {Promise<Object>}
 */
async function obterInformacoesVendasProdutos(productIds) {
  if (!productIds || productIds.length === 0) return {};

  const placeholders = productIds.map(() => '?').join(', ');
  
  const data30DiasAtras = new Date();
  data30DiasAtras.setDate(data30DiasAtras.getDate() - 30);
  data30DiasAtras.setHours(0, 0, 0, 0);
  const inicio30Dias = formatarDataFirebird(data30DiasAtras);

  // Query 1: Saídas dos últimos 30 dias em lote
  const sqlSaidas = `
    SELECT 
      iv.PRODUTO_ID,
      SUM(iv.ITEMVEND_QUANT) as SAIDAS_MES
    FROM ITEM_VENDAS iv
    JOIN CAB_VENDAS v ON iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID
    WHERE v.CANCELADO <> 'S'
      AND iv.PRODUTO_ID IN (${placeholders})
      AND v.VENDA_DATA_HORA >= ?
    GROUP BY iv.PRODUTO_ID
  `;

  // Query 2: Última venda em lote
  const sqlUltimasVendas = `
    SELECT 
      iv.PRODUTO_ID,
      MAX(v.VENDA_DATA_HORA) as ULTIMA_VENDA
    FROM ITEM_VENDAS iv
    JOIN CAB_VENDAS v ON iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID
    WHERE v.CANCELADO <> 'S'
      AND iv.PRODUTO_ID IN (${placeholders})
    GROUP BY iv.PRODUTO_ID
  `;

  const [saidasResult, ultimasResult] = await Promise.all([
    queryDigifarma(sqlSaidas, [...productIds, inicio30Dias]),
    queryDigifarma(sqlUltimasVendas, productIds)
  ]);

  const result = {};
  
  // Inicializa o objeto de retorno
  productIds.forEach(id => {
    result[id] = { saidasMes: 0, lastSale: null };
  });

  if (saidasResult && saidasResult.length > 0) {
    saidasResult.forEach(row => {
      if (result[row.PRODUTO_ID]) {
        result[row.PRODUTO_ID].saidasMes = row.SAIDAS_MES || 0;
      }
    });
  }

  if (ultimasResult && ultimasResult.length > 0) {
    ultimasResult.forEach(row => {
      if (result[row.PRODUTO_ID]) {
        result[row.PRODUTO_ID].lastSale = row.ULTIMA_VENDA || null;
      }
    });
  }

  return result;
}

/**
 * Obtém a lista de categorias do Digifarma
 * @param {boolean} bypassCache 
 * @returns {Promise<Array>}
 */
async function obterCategorias(bypassCache = false) {
  if (!bypassCache && cacheStorage.categorias.data && Date.now() < cacheStorage.categorias.expireAt) {
    console.log('[Stock Service] Devolvendo categorias do cache.');
    return cacheStorage.categorias.data;
  }

  const sql = `
    SELECT CATEGORIA_ID, CATEGORIA 
    FROM CATEGORIA 
    WHERE CATEGORIA IS NOT NULL 
    ORDER BY CATEGORIA ASC
  `;
  const result = await queryDigifarma(sql);
  const data = result.map(r => ({
    id: r.CATEGORIA_ID,
    name: r.CATEGORIA ? r.CATEGORIA.trim() : ''
  }));

  // Salva no cache por 1 hora
  cacheStorage.categorias = { data, expireAt: Date.now() + 3600000 };

  return data;
}

async function obterProdutosParados90Dias(limit = 150, forceRefresh = false) {
  if (isNaN(limit) || limit <= 0) {
    limit = 150;
  }

  // Nova versão da chave invalida automaticamente o cache antigo de 7 dias
  const cacheKey = `produtos_parados_90_dias_v2_${limit}`;
  const now = new Date();
  const corte90d = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);

  if (db && !forceRefresh) {
    try {
      const cached = db.prepare('SELECT value, expires_at FROM ai_cache WHERE key = ?').get(cacheKey);
      if (cached && new Date(cached.expires_at) > now) {
        console.log(`[Stock Service] ⚡ Retornando produtos parados 90 dias v2 (limite ${limit}) via cache SQLite (15min)`);
        return JSON.parse(cached.value);
      }
    } catch (e) {
      console.warn('[Stock Service] Erro ao buscar cache de produtos parados:', e.message);
    }
  }

  console.log(`[Stock Service] 🔄 Consultando produtos parados > 90 dias AO VIVO no Digifarma (limite ${limit})...`);

  let results;
  let isSimulated = false;

  try {
    // 3 queries simples e sequenciais (muito mais rápidas e imunes a timeout no Firebird)
    const prodRows = await queryDigifarma(`
      SELECT
        p.PRODUTO_ID,
        p.PRODUTO,
        p.APRESENTACAO,
        p.COD_BARRAS,
        p.PROD_SALDO,
        p.PROD_PRVENDA,
        p.PROD_PRPROMOCAO,
        p.INICIO_PROMOCAO,
        p.TERMINO_PROMOCAO,
        COALESCE(p.PROD_PRCOMPRA, p.VALOR_ULT_COMPRA, 0) AS PROD_PRCOMPRA
      FROM PRODUTOS p
      WHERE p.PROD_ATIVO = 'S'
        AND p.PROD_SALDO > 0
    `, [], 40000);

    const vendasRows = await queryDigifarma(`
      SELECT
        iv.PRODUTO_ID,
        MAX(v.VENDA_DATA_HORA) AS ULTIMA_VENDA
      FROM ITEM_VENDAS iv
      JOIN CAB_VENDAS v ON iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID
      WHERE (v.CANCELADO IS NULL OR v.CANCELADO <> 'S')
      GROUP BY iv.PRODUTO_ID
    `, [], 40000);

    const comprasRows = await queryDigifarma(`
      SELECT
        i.PRODUTO_ID,
        MAX(c.DATA_EMISSAO) AS ULTIMA_COMPRA
      FROM ITEM_NOTAS i
      JOIN CAB_NOTAS c ON i.CAB_NOTA_ID = c.CAB_NOTA_ID
      WHERE c.ENTRADA_SAIDA = 'E'
        AND (c.CANCELAMENTO IS NULL OR c.CANCELAMENTO <> 'S')
      GROUP BY i.PRODUTO_ID
    `, [], 40000);

    const ultimaVendaMap = new Map();
    for (const v of (vendasRows || [])) {
      if (v.ULTIMA_VENDA) ultimaVendaMap.set(Number(v.PRODUTO_ID), new Date(v.ULTIMA_VENDA));
    }

    const ultimaCompraMap = new Map();
    for (const c of (comprasRows || [])) {
      if (c.ULTIMA_COMPRA) ultimaCompraMap.set(Number(c.PRODUTO_ID), new Date(c.ULTIMA_COMPRA));
    }

    const filtrados = [];
    for (const p of (prodRows || [])) {
      const pid = Number(p.PRODUTO_ID);
      const saldo = Number(p.PROD_SALDO || 0);
      if (saldo <= 0) continue;

      const ultVenda = ultimaVendaMap.get(pid) || null;
      const ultCompra = ultimaCompraMap.get(pid) || null;

      // 1. Se vendeu nos últimos 90 dias, NÃO está parado!
      if (ultVenda && ultVenda >= corte90d) continue;

      // 2. Se foi comprado nos últimos 90 dias (produto recém-chegado), NÃO está parado há > 90 dias!
      if (ultCompra && ultCompra >= corte90d) continue;

      // Preço efetivo de venda (respeitando promoção vigente)
      let precoVenda = Number(p.PROD_PRVENDA || 0);
      const prPromo = Number(p.PROD_PRPROMOCAO || 0);
      if (prPromo > 0) {
        const iniOk = !p.INICIO_PROMOCAO || new Date(p.INICIO_PROMOCAO) <= now;
        const fimOk = !p.TERMINO_PROMOCAO || new Date(p.TERMINO_PROMOCAO) >= now;
        if (iniOk && fimOk) precoVenda = prPromo;
      }

      // Referência de data para dias parado: última venda ou última compra
      const dataRefParado = ultVenda || ultCompra || null;

      filtrados.push({
        PRODUTO_ID: pid,
        PRODUTO: p.PRODUTO,
        APRESENTACAO: p.APRESENTACAO,
        COD_BARRAS: p.COD_BARRAS,
        PROD_SALDO: saldo,
        PROD_PRVENDA: precoVenda,
        PROD_PRCOMPRA: Number(p.PROD_PRCOMPRA || 0),
        ULTIMA_VENDA: ultVenda ? ultVenda.toISOString() : null,
        DATA_REF_PARADO: dataRefParado ? dataRefParado.toISOString() : null
      });
    }

    // Ordena pelo maior valor financeiro parado em estoque (saldo * preço de venda)
    filtrados.sort((a, b) => (b.PROD_SALDO * b.PROD_PRVENDA) - (a.PROD_SALDO * a.PROD_PRVENDA));
    results = filtrados.slice(0, limit);
  } catch (err) {
    console.error('[Stock Service] Erro ao consultar Digifarma para produtos parados:', err.message);
    
    // Tenta buscar no cache SQLite primeiro (mesmo expirado)
    if (db) {
      try {
        let cached = db.prepare('SELECT value FROM ai_cache WHERE key = ?').get(cacheKey);
        if (cached) {
          console.warn(`[Stock Service] ⚠️ Digifarma offline. Retornando cache para limite ${limit}.`);
          return JSON.parse(cached.value);
        }
        cached = db.prepare("SELECT value FROM ai_cache WHERE key LIKE 'produtos_parados_90_dias_v2%' ORDER BY expires_at DESC LIMIT 1").get();
        if (cached) {
          console.warn('[Stock Service] ⚠️ Digifarma offline. Retornando melhor cache alternativo de produtos parados.');
          return JSON.parse(cached.value);
        }
      } catch (e) {
        console.error('[Stock Service] Falha ao recuperar cache alternativo:', e.message);
      }
    }

    // Se não houver cache algum, e estiver em desenvolvimento, retorna dados simulados a partir da scraped_images
    const config = require('../config');
    if (!config.isProduction && db) {
      try {
        console.warn(`[Stock Service] ⚠️ Digifarma offline e sem cache. Gerando ${limit} produtos simulados a partir de scraped_images...`);
        const mockPhotos = db.prepare('SELECT ean, name, image_url, category FROM scraped_images LIMIT ?').all(limit);
        if (mockPhotos && mockPhotos.length > 0) {
          isSimulated = true;
          results = mockPhotos.map((p, idx) => ({
            PRODUTO_ID: idx + 10000,
            PRODUTO: p.name,
            APRESENTACAO: p.category || 'Medicamento',
            COD_BARRAS: p.ean,
            PROD_SALDO: Math.floor(Math.random() * 8) + 1,
            PROD_PRVENDA: parseFloat((Math.random() * 80 + 10).toFixed(2)),
            PROD_PRCOMPRA: parseFloat((Math.random() * 40 + 5).toFixed(2)),
            ULTIMA_VENDA: new Date(Date.now() - (90 + idx) * 24 * 60 * 60 * 1000).toISOString()
          }));
        }
      } catch (mockErr) {
        console.error('[Stock Service] Falha ao gerar dados simulados:', mockErr.message);
      }
    }

    // Se mesmo assim não temos dados (ex: produção offline sem cache), propaga o erro original
    if (!results) {
      throw err;
    }
  }
  
  if (!results) return [];

  const items = results.map(r => {
    const barcode = r.COD_BARRAS ? r.COD_BARRAS.trim() : '';
    const name = r.PRODUTO ? r.PRODUTO.trim() : '';
    
    // Busca a imagem do produto no banco local scraped_images
    let imageUrl = null;
    if (db) {
      try {
        if (barcode) {
          const photo = db.prepare('SELECT image_url FROM scraped_images WHERE ean = ?').get(barcode);
          if (photo) imageUrl = photo.image_url;
        }
        if (!imageUrl && name) {
          const photoName = db.prepare('SELECT image_url FROM scraped_images WHERE name LIKE ? LIMIT 1').get(`%${name}%`);
          if (photoName) imageUrl = photoName.image_url;
        }
      } catch (err) {
        console.error('[Stock Service] Erro ao buscar foto no scraped_images:', err.message);
      }
    }

    // Calcula os dias de inatividade
    let inactivityDays = null;
    let lastSaleFormatted = null;

    const refDateStr = r.ULTIMA_VENDA || r.DATA_REF_PARADO;
    if (refDateStr) {
      const refDate = new Date(refDateStr);
      const diffTime = Math.abs(now.getTime() - refDate.getTime());
      inactivityDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
      lastSaleFormatted = r.ULTIMA_VENDA ? new Date(r.ULTIMA_VENDA).toLocaleDateString('pt-BR') : null;
    }

    return {
      id: r.PRODUTO_ID,
      name,
      presentation: r.APRESENTACAO ? r.APRESENTACAO.trim() : '',
      barcode,
      saldo: r.PROD_SALDO || 0,
      priceVenda: r.PROD_PRVENDA || 0,
      priceCompra: r.PROD_PRCOMPRA || 0,
      imageUrl: r.image_url || imageUrl, // Se vier dos mockPhotos já terá o image_url mapeado
      lastSale: lastSaleFormatted,
      inactivityDays
    };
  });

  // Ordena para que os itens com imagem venham primeiro, mantendo a ordem de valor dentro de cada grupo
  const itemsWithImages = items.filter(item => item.imageUrl !== null);
  const itemsWithoutImages = items.filter(item => item.imageUrl === null);
  const sortedItems = [...itemsWithImages, ...itemsWithoutImages];

  // Salva no cache por 15 minutos (evita exibir dados velhos por dias no Dashboard)
  if (db && !isSimulated) {
    try {
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      db.prepare('INSERT OR REPLACE INTO ai_cache (key, value, expires_at) VALUES (?, ?, ?)')
        .run(cacheKey, JSON.stringify(sortedItems), expiresAt);
      console.log(`[Stock Service] ✅ Cache de produtos parados v2 (limite ${limit}) gravado no SQLite por 15 min.`);
    } catch (e) {
      console.error('[Stock Service] Falha ao salvar cache no SQLite:', e.message);
    }
  }

  return sortedItems;
}

module.exports = {
  obterResumoEstoque,
  listarProdutosEstoque,
  obterInformacoesVendasProdutos,
  obterCategorias,
  obterProdutosParados90Dias,
  limparCacheEstoque
};

