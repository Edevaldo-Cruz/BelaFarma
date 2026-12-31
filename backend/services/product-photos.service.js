/**
 * backend/services/product-photos.service.js
 *
 * Gestão de fotos próprias de produtos por EAN (Issue #53):
 * - Armazenamento fora do banco em backend/uploads/produtos/ (volume Docker persistente)
 * - Prioridade absoluta da foto própria da loja sobre fotos genéricas do NAPP (scraped_images)
 * - Detecção automática de foto genérica/compartilhada (imagemGenerica: true)
 * - Lista priorizada de produtos sem foto ou com foto genérica (Perfumaria + baixo giro primeiro)
 * - Reuso nos canais (atualiza scraped_images e compras_estoque_cache quando presentes)
 * - Zero escrita via /api/caju/*: upload e remoção são exclusivos de operador logado (/api/erp/products/photos/*)
 */

const fs = require('fs');
const path = require('path');

const MAX_PHOTO_BYTES = 6 * 1024 * 1024; // 6 MB
const DEFAULT_UPLOADS_DIR = path.join(__dirname, '..', 'uploads', 'produtos');

function normEan(ean) {
  return String(ean || '').replace(/\D/g, '');
}

function normTexto(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function classificarCategoriaProduto(nome) {
  const n = normTexto(nome);
  if (/\b(ESMAL|SHAMP|CONDIC|CREME|DESOD|SABON|FRALDA|ABSORV|LENC|TOALHA|ESCOVA|FIO DENTAL|PERF|COLONIA|PROTETOR SOLAR|HIDRAT|MAQUIAGEM|BATOM|BASE |GUANIDINA|TINTURA|COLORAC|MASCARA CAPILAR|GELATINA CAPILAR|OLEO CAPILAR)\b/.test(n)) {
    return 'PERFUMARIA';
  }
  return 'MEDICAMENTOS';
}

function detectImageExtension(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return { ext: 'webp', mime: 'image/webp' };
  return null;
}

function stripDataUrl(input) {
  const s = String(input || '').trim();
  const m = s.match(/^data:([^;]+);base64,([\s\S]+)$/i);
  if (m) return { mime: m[1].toLowerCase().trim(), base64: m[2].replace(/\s+/g, '') };
  return { mime: '', base64: s.replace(/\s+/g, '') };
}

function toAbsoluteUrl(relativeOrAbsolute, baseUrl = '') {
  const raw = String(relativeOrAbsolute || '').trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  const cleanRel = raw.startsWith('/') ? raw : `/${raw}`;
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  return cleanBase ? `${cleanBase}${cleanRel}` : cleanRel;
}

function ensureProductPhotosSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_own_photos (
      ean TEXT PRIMARY KEY,
      produto_id TEXT,
      product_name TEXT,
      filename TEXT NOT NULL,
      relative_url TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      uploaded_by TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_product_own_photos_prod_id ON product_own_photos(produto_id);
  `);
}

function tabelaExiste(db, nome) {
  if (!db) return false;
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nome));
  } catch {
    return false;
  }
}

function safeUnlink(uploadsDir, filename) {
  if (!filename) return;
  const base = path.basename(String(filename));
  if (!base || base !== String(filename) || base.includes('..')) return;
  const fullPath = path.join(uploadsDir, base);
  try {
    if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
  } catch (_) {}
}

function createProductPhotosService(db, deps = {}) {
  const uploadsDir = deps.uploadsDir || DEFAULT_UPLOADS_DIR;
  ensureProductPhotosSchema(db);

  function garantirDiretorio() {
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }
  }

  function saveOwnPhoto({
    ean,
    produtoId = null,
    productName = '',
    imageBase64,
    mimeType = '',
    uploadedBy = 'Operador'
  } = {}) {
    if (!db) {
      const err = new Error('Banco de dados indisponível.');
      err.statusCode = 500;
      throw err;
    }

    const cleanEan = normEan(ean);
    if (cleanEan.length < 8 || cleanEan.length > 14) {
      const err = new Error('EAN inválido (use 8 a 14 dígitos).');
      err.statusCode = 400;
      throw err;
    }

    if (!imageBase64 || typeof imageBase64 !== 'string') {
      const err = new Error('Arquivo de imagem (imageBase64) é obrigatório.');
      err.statusCode = 400;
      throw err;
    }

    const stripped = stripDataUrl(imageBase64);
    if (!stripped.base64 || !/^[A-Za-z0-9+/=]+$/.test(stripped.base64)) {
      const err = new Error('Conteúdo base64 inválido.');
      err.statusCode = 400;
      throw err;
    }

    const buffer = Buffer.from(stripped.base64, 'base64');
    if (buffer.length === 0) {
      const err = new Error('Imagem vazia.');
      err.statusCode = 400;
      throw err;
    }
    if (buffer.length > MAX_PHOTO_BYTES) {
      const err = new Error('Imagem excede o limite máximo de 6 MB.');
      err.statusCode = 413;
      throw err;
    }

    const detected = detectImageExtension(buffer);
    if (!detected) {
      const err = new Error('Formato não suportado. Envie uma imagem JPEG, PNG ou WEBP válida.');
      err.statusCode = 400;
      throw err;
    }
    const declaredMime = String(mimeType || stripped.mime || '').toLowerCase();
    if (declaredMime && !declaredMime.startsWith('image/')) {
      const err = new Error('Tipo de arquivo inválido: apenas imagens são aceitas.');
      err.statusCode = 400;
      throw err;
    }

    garantirDiretorio();
    ensureProductPhotosSchema(db);

    const prev = db.prepare('SELECT filename FROM product_own_photos WHERE ean = ?').get(cleanEan);
    const filename = `ean_${cleanEan}_${Date.now()}.${detected.ext}`;
    const fullPath = path.join(uploadsDir, filename);
    fs.writeFileSync(fullPath, buffer);

    if (prev && prev.filename && prev.filename !== filename) {
      safeUnlink(uploadsDir, prev.filename);
    }

    const relativeUrl = `/uploads/produtos/${filename}`;
    const nowIso = new Date().toISOString();
    const prodIdClean = produtoId ? String(produtoId).trim().slice(0, 40) : null;
    const prodNameClean = String(productName || '').trim().slice(0, 160);
    const userClean = String(uploadedBy || 'Operador').trim().slice(0, 80);

    db.prepare(`
      INSERT INTO product_own_photos (
        ean, produto_id, product_name, filename, relative_url, mime_type, size_bytes, uploaded_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ean) DO UPDATE SET
        produto_id = COALESCE(excluded.produto_id, product_own_photos.produto_id),
        product_name = CASE WHEN excluded.product_name <> '' THEN excluded.product_name ELSE product_own_photos.product_name END,
        filename = excluded.filename,
        relative_url = excluded.relative_url,
        mime_type = excluded.mime_type,
        size_bytes = excluded.size_bytes,
        uploaded_by = excluded.uploaded_by,
        updated_at = excluded.updated_at
    `).run(cleanEan, prodIdClean, prodNameClean, filename, relativeUrl, detected.mime, buffer.length, userClean, nowIso);

    // Reuso automático nos canais (compras_estoque_cache / Vitrine / NAPP export)
    try {
      if (tabelaExiste(db, 'compras_estoque_cache')) {
        db.prepare('UPDATE compras_estoque_cache SET imagem_url = ? WHERE ean = ?').run(relativeUrl, cleanEan);
      }
    } catch (_) {}

    return {
      ean: cleanEan,
      produtoId: prodIdClean,
      productName: prodNameClean,
      filename,
      relativeUrl,
      mimeType: detected.mime,
      sizeBytes: buffer.length,
      updatedAt: nowIso
    };
  }

  function removeOwnPhoto(ean) {
    if (!db) {
      const err = new Error('Banco de dados indisponível.');
      err.statusCode = 500;
      throw err;
    }
    const cleanEan = normEan(ean);
    if (cleanEan.length < 8 || cleanEan.length > 14) {
      const err = new Error('EAN inválido.');
      err.statusCode = 400;
      throw err;
    }
    ensureProductPhotosSchema(db);
    const existing = db.prepare('SELECT * FROM product_own_photos WHERE ean = ?').get(cleanEan);
    if (!existing) {
      const err = new Error('Nenhuma foto própria encontrada para este EAN.');
      err.statusCode = 404;
      throw err;
    }

    safeUnlink(uploadsDir, existing.filename);
    db.prepare('DELETE FROM product_own_photos WHERE ean = ?').run(cleanEan);

    try {
      if (tabelaExiste(db, 'compras_estoque_cache')) {
        db.prepare('UPDATE compras_estoque_cache SET imagem_url = NULL WHERE ean = ? AND imagem_url = ?')
          .run(cleanEan, existing.relative_url);
      }
    } catch (_) {}

    return { ean: cleanEan, removed: true };
  }

  function getOwnPhotoByEan(ean, { baseUrl = '' } = {}) {
    if (!db) return null;
    ensureProductPhotosSchema(db);
    const cleanEan = normEan(ean);
    if (!cleanEan) return null;
    const row = db.prepare('SELECT * FROM product_own_photos WHERE ean = ?').get(cleanEan);
    if (!row) return null;
    const filePath = path.join(uploadsDir, path.basename(row.filename));
    if (!fs.existsSync(filePath)) return null;
    return {
      ean: row.ean,
      produtoId: row.produto_id,
      productName: row.product_name,
      relativeUrl: row.relative_url,
      imagemUrl: toAbsoluteUrl(row.relative_url, baseUrl),
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      uploadedBy: row.uploaded_by,
      updatedAt: row.updated_at
    };
  }

  /**
   * Constrói um resolvedor rápido que:
   * 1) Prioriza sempre foto própria (product_own_photos com arquivo existente no disco) -> imagemGenerica: false, temFotoPropria: true
   * 2) Consulta NAPP (scraped_images) por EAN exato -> detecta URL compartilhada entre >=2 EANs -> imagemGenerica: true/false
   * 3) Fallback por palavras do nome -> imagemGenerica: true sempre (evita mandar foto da cor errada)
   */
  function createImageResolver({ baseUrl = '' } = {}) {
    const ownByEan = new Map();
    const ownByProdId = new Map();
    const nappByEan = new Map();
    const urlUsageCount = new Map();
    let stmtNome2 = null;
    let stmtNome1 = null;

    if (db) {
      ensureProductPhotosSchema(db);
      try {
        const ownRows = db.prepare('SELECT ean, produto_id, filename, relative_url FROM product_own_photos').all();
        for (const r of ownRows) {
          const filePath = path.join(uploadsDir, path.basename(r.filename || ''));
          if (!r.filename || !fs.existsSync(filePath)) continue;
          const e = normEan(r.ean);
          if (e.length >= 7) ownByEan.set(e, r.relative_url);
          if (r.produto_id) ownByProdId.set(String(r.produto_id).trim(), r.relative_url);
        }
      } catch (_) {}

      if (tabelaExiste(db, 'scraped_images')) {
        try {
          const rows = db.prepare(`
            SELECT ean, image_url
            FROM scraped_images
            WHERE image_url IS NOT NULL AND image_url <> ''
          `).all();
          const eansByUrl = new Map();
          for (const r of rows) {
            const url = String(r.image_url).trim();
            if (!url) continue;
            const e = normEan(r.ean);
            if (e.length >= 7 && !nappByEan.has(e)) {
              nappByEan.set(e, url);
            }
            if (!eansByUrl.has(url)) eansByUrl.set(url, new Set());
            if (e.length >= 7) {
              eansByUrl.get(url).add(e);
            }
          }
          for (const [url, set] of eansByUrl.entries()) {
            urlUsageCount.set(url, set.size);
          }

          stmtNome2 = db.prepare(`
            SELECT image_url FROM scraped_images
            WHERE name LIKE ? AND name LIKE ? AND image_url IS NOT NULL AND image_url <> ''
            LIMIT 1
          `);
          stmtNome1 = db.prepare(`
            SELECT image_url FROM scraped_images
            WHERE name LIKE ? AND image_url IS NOT NULL AND image_url <> ''
            LIMIT 1
          `);
        } catch (_) {}
      }
    }

    return function resolver(item) {
      const ean = normEan(item?.ean || item?.barcode);
      const prodId = item?.produtoId || item?.code ? String(item.produtoId || item.code).trim() : '';

      // 1. Foto própria fotografada na loja (sempre substitui genérica do NAPP)
      const ownRel = (ean && ownByEan.get(ean)) || (prodId && ownByProdId.get(prodId)) || null;
      if (ownRel) {
        return {
          imagemUrl: toAbsoluteUrl(ownRel, baseUrl),
          imagemGenerica: false,
          imagemOrigem: 'loja',
          temFotoPropria: true
        };
      }

      // 2. Foto NAPP por EAN exato — detecta URL compartilhada entre múltiplos EANs
      if (ean && nappByEan.has(ean)) {
        const nappUrl = nappByEan.get(ean);
        const isGeneric = (urlUsageCount.get(nappUrl) || 1) > 1;
        return {
          imagemUrl: toAbsoluteUrl(nappUrl, baseUrl),
          imagemGenerica: isGeneric,
          imagemOrigem: 'napp',
          temFotoPropria: false
        };
      }

      // 3. Fallback aproximado por nome (sempre marcado como genérica)
      if (stmtNome2 && stmtNome1) {
        const words = String(item?.nome || item?.name || '')
          .trim()
          .split(/\s+/)
          .filter(w => w.length >= 3)
          .slice(0, 2);
        try {
          let hit = null;
          if (words.length >= 2) {
            hit = stmtNome2.get(`%${words[0]}%`, `%${words[1]}%`);
          } else if (words.length === 1) {
            hit = stmtNome1.get(`%${words[0]}%`);
          }
          if (hit?.image_url) {
            return {
              imagemUrl: toAbsoluteUrl(String(hit.image_url).trim(), baseUrl),
              imagemGenerica: true,
              imagemOrigem: 'napp',
              temFotoPropria: false
            };
          }
        } catch (_) {}
      }

      return {
        imagemUrl: null,
        imagemGenerica: false,
        imagemOrigem: null,
        temFotoPropria: false
      };
    };
  }

  /**
   * Lista produtos para a tela de fotografia em lote (sem foto + genéricas primeiro),
   * priorizando perfumaria e baixo giro em estoque.
   */
  function listProductsForPhotoAudit({
    q = '',
    categoria = 'TODOS',
    filtro = 'pendentes', // 'pendentes' | 'sem_foto' | 'generica' | 'propria' | 'todos'
    apenasEmEstoque = true,
    incluirGenericas = true,
    limit = 60,
    baseUrl = ''
  } = {}) {
    if (!db) return { total: 0, resumo: { semFoto: 0, generica: 0, propria: 0 }, itens: [] };

    const lim = Math.max(1, Math.min(200, Number(limit) || 60));
    const catFiltro = String(categoria || 'TODOS').trim().toUpperCase();
    const qNorm = normTexto(q);
    const tokens = qNorm ? qNorm.split(' ').filter(Boolean) : [];
    const eanDigits = normEan(q);

    const resolver = createImageResolver({ baseUrl });
    let rows = [];

    if (tabelaExiste(db, 'products')) {
      try {
        const cols = new Set(db.prepare('PRAGMA table_info(products)').all().map(c => c.name));
        const hasVendas90 = cols.has('vendas_90d');
        const hasVendas30 = cols.has('vendas_30d');
        const hasActive = cols.has('is_active');
        rows = db.prepare(`
          SELECT
            code AS produto_id,
            barcode AS ean,
            name AS nome,
            stock_qty AS estoque,
            sale_price AS preco_venda,
            ${hasVendas90 ? 'COALESCE(vendas_90d, 0)' : (hasVendas30 ? 'COALESCE(vendas_30d, 0)' : '0')} AS vendas_90d
          FROM products
          ${hasActive ? 'WHERE COALESCE(is_active, 1) = 1' : ''}
        `).all();
      } catch (_) {}
    }

    if (rows.length === 0 && tabelaExiste(db, 'compras_estoque_cache')) {
      try {
        rows = db.prepare(`
          SELECT produto_id, ean, descricao AS nome, saldo AS estoque, preco_venda, COALESCE(vendas_90d, 0) AS vendas_90d
          FROM compras_estoque_cache
        `).all();
      } catch (_) {}
    }

    if (rows.length === 0 && tabelaExiste(db, 'digifarma_products_cache')) {
      try {
        rows = db.prepare(`
          SELECT produto_id, codigo_barras AS ean, descricao AS nome, estoque_atual AS estoque, preco_venda, 0 AS vendas_90d
          FROM digifarma_products_cache
        `).all();
      } catch (_) {}
    }

    let semFotoCount = 0;
    let genericaCount = 0;
    let propriaCount = 0;
    const candidatos = [];

    for (const r of rows) {
      const ean = normEan(r.ean);
      const nome = String(r.nome || '').trim();
      const estoque = Number(r.estoque || 0);
      if (apenasEmEstoque && estoque <= 0) continue;

      const cat = classificarCategoriaProduto(nome);
      if (catFiltro !== 'TODOS' && cat !== catFiltro) continue;

      if (tokens.length > 0) {
        const nomeNorm = normTexto(nome);
        const matchEan = eanDigits.length >= 6 && ean.includes(eanDigits);
        const matchNome = tokens.every(t => nomeNorm.includes(t) || ean.includes(t));
        if (!matchEan && !matchNome) continue;
      }

      const img = resolver({ ean, produtoId: r.produto_id, nome });
      let statusFoto = 'sem_foto';
      if (img.temFotoPropria) {
        statusFoto = 'propria';
        propriaCount += 1;
      } else if (img.imagemUrl && img.imagemGenerica) {
        statusFoto = 'generica';
        genericaCount += 1;
      } else if (img.imagemUrl) {
        statusFoto = 'napp_unica';
      } else {
        semFotoCount += 1;
      }

      const modo = String(filtro || 'pendentes').toLowerCase();
      let incluir = true;
      if (modo === 'sem_foto') incluir = statusFoto === 'sem_foto';
      else if (modo === 'generica') incluir = statusFoto === 'generica';
      else if (modo === 'propria') incluir = statusFoto === 'propria';
      else if (modo === 'pendentes') {
        incluir = statusFoto === 'sem_foto' || (incluirGenericas && statusFoto === 'generica');
      }

      if (!incluir) continue;

      candidatos.push({
        ean: ean || null,
        produtoId: r.produto_id ? String(r.produto_id) : null,
        nome,
        categoria: cat,
        estoque,
        precoVenda: Number(r.preco_venda || 0),
        vendas90d: Number(r.vendas_90d || 0),
        statusFoto,
        imagemUrl: img.imagemUrl,
        imagemGenerica: img.imagemGenerica,
        imagemOrigem: img.imagemOrigem,
        temFotoPropria: img.temFotoPropria
      });
    }

    // Prioriza perfumaria + esmaltes + baixo giro + maior estoque
    candidatos.sort((a, b) => {
      const aEsm = a.nome.toUpperCase().includes('ESMAL') ? 0 : 1;
      const bEsm = b.nome.toUpperCase().includes('ESMAL') ? 0 : 1;
      if (aEsm !== bEsm) return aEsm - bEsm;
      const aPerf = a.categoria === 'PERFUMARIA' ? 0 : 1;
      const bPerf = b.categoria === 'PERFUMARIA' ? 0 : 1;
      if (aPerf !== bPerf) return aPerf - bPerf;
      if (a.vendas90d !== b.vendas90d) return a.vendas90d - b.vendas90d;
      return b.estoque - a.estoque;
    });

    return {
      total: candidatos.length,
      resumo: {
        semFoto: semFotoCount,
        generica: genericaCount,
        propria: propriaCount
      },
      itens: candidatos.slice(0, lim)
    };
  }

  return {
    uploadsDir,
    ensureProductPhotosSchema: () => ensureProductPhotosSchema(db),
    saveOwnPhoto,
    removeOwnPhoto,
    getOwnPhotoByEan,
    createImageResolver,
    listProductsForPhotoAudit
  };
}

module.exports = {
  createProductPhotosService,
  ensureProductPhotosSchema,
  MAX_PHOTO_BYTES,
  normEan,
  toAbsoluteUrl
};
