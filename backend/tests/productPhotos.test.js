const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const { createProductPhotosService } = require('../services/product-photos.service');
const createCajuReadonlyRouter = require('../caju-readonly-endpoints');

const VALID_TOKEN = 'caju_photos_test_token_1234567890abcd';
const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01]).toString('base64');
const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]).toString('base64');

function criarDbFotos() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE products (
      code TEXT,
      barcode TEXT,
      name TEXT,
      stock_qty REAL,
      sale_price REAL,
      vendas_90d REAL DEFAULT 0,
      is_active INTEGER DEFAULT 1
    );
    CREATE TABLE scraped_images (
      ean TEXT,
      name TEXT,
      image_url TEXT
    );
    CREATE TABLE compras_estoque_cache (
      ean TEXT,
      produto_id TEXT,
      descricao TEXT,
      saldo REAL,
      preco_venda REAL,
      vendas_90d REAL DEFAULT 0,
      imagem_url TEXT
    );
    INSERT INTO products VALUES
      ('1', '7896111992449', 'ESMALTE IMPALA TERRA MOLHADA', 2, 7.50, 0, 1),
      ('2', '7896111992456', 'ESMALTE IMPALA INOCENSE', 3, 7.50, 0, 1),
      ('3', '7896111999999', 'ESMALTE SEM FOTO', 4, 8.00, 0, 1),
      ('4', '7896111888888', 'ESMALTE FOTO UNICA NAPP', 1, 9.00, 0, 1);

    -- Mesma URL compartilhada entre 2 EANs -> imagemGenerica: true
    INSERT INTO scraped_images VALUES
      ('7896111992449', 'ESMALTE IMPALA TERRA MOLHADA', 'https://napp.example/shared-impala.jpg'),
      ('7896111992456', 'ESMALTE IMPALA INOCENSE', 'https://napp.example/shared-impala.jpg'),
      ('7896111888888', 'ESMALTE FOTO UNICA NAPP', 'https://napp.example/unica-888.jpg');

    INSERT INTO compras_estoque_cache VALUES
      ('7896111992449', '1', 'ESMALTE IMPALA TERRA MOLHADA', 2, 7.50, 0, NULL);
  `);
  return db;
}

test('Issue #53 — detecta foto generica compartilhada, prioriza foto propria, troca/remove e expoe na API /api/caju', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'belafarma-photos-'));
  const db = criarDbFotos();
  const photosService = createProductPhotosService(db, { uploadsDir: tmpDir });

  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    productPhotosService: photosService,
    queryDigifarma: async (sql) => {
      if (String(sql).toUpperCase().includes('FROM PRODUTOS')) {
        return [
          { PRODUTO_ID: 1, COD_BARRAS: '7896111992449', PRODUTO: 'ESMALTE IMPALA TERRA MOLHADA', PROD_SALDO: 2, PROD_PRVENDA: 7.50, PROD_PRCOMPRA: 3, VALOR_ULT_COMPRA: 3, PROD_ATIVO: 'S' },
          { PRODUTO_ID: 2, COD_BARRAS: '7896111992456', PRODUTO: 'ESMALTE IMPALA INOCENSE', PROD_SALDO: 3, PROD_PRVENDA: 7.50, PROD_PRCOMPRA: 3, VALOR_ULT_COMPRA: 3, PROD_ATIVO: 'S' },
          { PRODUTO_ID: 3, COD_BARRAS: '7896111999999', PRODUTO: 'ESMALTE SEM FOTO', PROD_SALDO: 4, PROD_PRVENDA: 8.00, PROD_PRCOMPRA: 3, VALOR_ULT_COMPRA: 3, PROD_ATIVO: 'S' },
          { PRODUTO_ID: 4, COD_BARRAS: '7896111888888', PRODUTO: 'ESMALTE FOTO UNICA NAPP', PROD_SALDO: 1, PROD_PRVENDA: 9.00, PROD_PRCOMPRA: 3, VALOR_ULT_COMPRA: 3, PROD_ATIVO: 'S' }
        ];
      }
      return [];
    }
  });

  const app = express();
  app.use('/api/caju', router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Antes de enviar foto própria:
    //    - 2449 e 2456 têm URL compartilhada -> imagemGenerica: true
    //    - 9999 sem foto -> imagemUrl: null
    //    - 8888 URL única NAPP -> imagemGenerica: false
    const res1 = await fetch(`${baseUrl}/api/caju/produtos-atendimento?q=esmalte&apenasEmEstoque=true`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    const p1 = body1.itens.find(i => i.ean === '7896111992449');
    const p3 = body1.itens.find(i => i.ean === '7896111999999');
    const p4 = body1.itens.find(i => i.ean === '7896111888888');
    assert.equal(p1.imagemGenerica, true);
    assert.equal(p1.temFotoPropria, false);
    assert.equal(p3.imagemUrl, null);
    assert.equal(p3.temImagem, false);
    assert.equal(p4.imagemGenerica, false);

    // 2. Lista de pendentes inclui sem foto + genéricas (3 itens)
    const audit1 = photosService.listProductsForPhotoAudit({ baseUrl });
    assert.equal(audit1.total, 3);
    assert.equal(audit1.resumo.semFoto, 1);
    assert.equal(audit1.resumo.generica, 2);

    // 3. Upload de foto própria substitui a genérica do NAPP e atualiza compras_estoque_cache
    const saved = photosService.saveOwnPhoto({
      ean: '7896111992449',
      produtoId: '1',
      productName: 'ESMALTE IMPALA TERRA MOLHADA',
      imageBase64: `data:image/jpeg;base64,${FAKE_JPEG}`,
      uploadedBy: 'Ana'
    });
    assert.ok(fs.existsSync(path.join(tmpDir, saved.filename)));
    assert.ok(saved.filename.startsWith('ean_7896111992449_'));
    assert.equal(
      db.prepare('SELECT imagem_url FROM compras_estoque_cache WHERE ean = ?').get('7896111992449').imagem_url,
      saved.relativeUrl
    );

    // API /api/caju/produtos-atendimento e /produtos-contexto agora retornam URL absoluta própria
    const res2 = await fetch(`${baseUrl}/api/caju/produtos-atendimento?eans=7896111992449`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    const body2 = await res2.json();
    assert.equal(body2.itens[0].imagemGenerica, false);
    assert.equal(body2.itens[0].temFotoPropria, true);
    assert.equal(body2.itens[0].imagemOrigem, 'loja');
    assert.equal(body2.itens[0].imagemUrl, `${baseUrl}${saved.relativeUrl}`);

    const ctxRes = await fetch(`${baseUrl}/api/caju/produtos-contexto?eans=7896111992449`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    const ctxBody = await ctxRes.json();
    assert.equal(ctxBody.itens[0].temFotoPropria, true);
    assert.equal(ctxBody.itens[0].imagemUrl, `${baseUrl}${saved.relativeUrl}`);

    // 4. Trocar foto apaga arquivo anterior e salva novo
    const saved2 = photosService.saveOwnPhoto({
      ean: '7896111992449',
      imageBase64: FAKE_PNG,
      uploadedBy: 'Ana'
    });
    assert.ok(!fs.existsSync(path.join(tmpDir, saved.filename)));
    assert.ok(fs.existsSync(path.join(tmpDir, saved2.filename)));
    assert.ok(saved2.filename.endsWith('.png'));

    // 5. Arquivo inválido e > 6MB são recusados
    assert.throws(() => photosService.saveOwnPhoto({
      ean: '7896111992449',
      imageBase64: Buffer.from('not-an-image-payload').toString('base64')
    }), (err) => err.statusCode === 400);

    const big = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(6 * 1024 * 1024 + 5)
    ]).toString('base64');
    assert.throws(() => photosService.saveOwnPhoto({
      ean: '7896111992449',
      imageBase64: big
    }), (err) => err.statusCode === 413);

    // 6. Remover foto própria apaga do disco e volta ao estado anterior
    const rem = photosService.removeOwnPhoto('7896111992449');
    assert.equal(rem.removed, true);
    assert.ok(!fs.existsSync(path.join(tmpDir, saved2.filename)));
    assert.equal(photosService.getOwnPhotoByEan('7896111992449'), null);

    // 7. Nenhuma escrita de foto via /api/caju/* (405)
    const blocked = await fetch(`${baseUrl}/api/caju/products/photos/upload`, {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(blocked.status, 405);
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
