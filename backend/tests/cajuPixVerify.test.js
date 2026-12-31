const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const createCajuReadonlyRouter = require('../caju-readonly-endpoints');

const VALID_TOKEN = 'caju_pix_verify_test_token_1234567890';
// JPEG mínimo válido (header FF D8 FF E0 + JFIF)
const FAKE_JPEG_1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01]).toString('base64');
const FAKE_JPEG_2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x00, 0x00, 0x02]).toString('base64');
const FAKE_JPEG_3 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x03, 0x00, 0x00, 0x03]).toString('base64');
const FAKE_JPEG_4 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x04, 0x00, 0x00, 0x04]).toString('base64');

function criarDbPixTeste() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE products (
      id TEXT PRIMARY KEY,
      code TEXT,
      barcode TEXT,
      name TEXT,
      sale_price REAL,
      promotional_price REAL,
      stock_quantity REAL,
      category TEXT
    );
    CREATE TABLE pix_confirmations (
      id TEXT PRIMARY KEY,
      phone TEXT,
      value REAL,
      senderName TEXT,
      pixDate TEXT,
      status TEXT,
      aiAnalysis TEXT,
      createdAt TEXT
    );
    CREATE TABLE daily_records (
      id TEXT PRIMARY KEY,
      date TEXT,
      expenses TEXT,
      nonRegistered TEXT,
      pixDiretoList TEXT,
      crediarioList TEXT,
      creditReceipts TEXT,
      sangrias TEXT,
      userName TEXT,
      lancado INTEGER DEFAULT 0
    );
    INSERT INTO products VALUES ('1', '1', '7891111111111', 'DIPIRONA 500MG', 10.0, 0, 5, 'Medicamento');
  `);
  return db;
}

function subirServidor(router) {
  return new Promise((resolve) => {
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use('/api/caju', router);
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function reqJson(baseUrl, path, { method = 'GET', body, token = VALID_TOKEN } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['X-Caju-Token'] = token;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  return { status: res.status, body: await res.json() };
}

test('Issue #55 — health lista /pix/verificar-comprovante e token invalido retorna 401', async () => {
  const db = criarDbPixTeste();
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    pixCallAI: async () => '{}'
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    const h = await reqJson(baseUrl, '/api/caju/health');
    assert.equal(h.status, 200);
    assert.ok(h.body.escritaEscopada.includes('POST /api/caju/pix/verificar-comprovante'));
    assert.ok(h.body.endpoints.includes('POST /api/caju/pix/verificar-comprovante'));

    const unauth = await reqJson(baseUrl, '/api/caju/pix/verificar-comprovante', {
      method: 'POST',
      token: '',
      body: { base64: FAKE_JPEG_1 }
    });
    assert.equal(unauth.status, 401);
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #55 — comprovante valido aprova, vincula ao pedido, garante idempotencia e rejeita divergencia/borrado/nao-imagem', async () => {
  const db = criarDbPixTeste();
  let iaCalls = 0;
  const router = createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    pixCallAI: async (_prompt, _sys, opts) => {
      iaCalls += 1;
      if (opts.imageData === FAKE_JPEG_1) {
        return JSON.stringify({
          isPix: true,
          isBelaFarma: true,
          isValidStatus: true,
          isTodayDate: true,
          value: 20.0,
          senderName: 'Cliente Teste',
          date: '31/12/2026',
          confidence: 0.96,
          reason: 'OK'
        });
      }
      if (opts.imageData === FAKE_JPEG_2) {
        return JSON.stringify({
          isPix: true,
          isBelaFarma: true,
          isValidStatus: true,
          isTodayDate: true,
          value: 15.0,
          senderName: 'Cliente Divergente',
          date: '31/12/2026',
          confidence: 0.95,
          reason: 'OK'
        });
      }
      if (opts.imageData === FAKE_JPEG_3) {
        return JSON.stringify({
          isPix: true,
          isBelaFarma: true,
          isValidStatus: true,
          isTodayDate: true,
          value: 20.0,
          senderName: '',
          date: '',
          confidence: 0.55,
          reason: 'Foto borrada e ilegivel'
        });
      }
      return JSON.stringify({
        isPix: false,
        isBelaFarma: false,
        isValidStatus: false,
        isTodayDate: false,
        value: 0,
        senderName: '',
        date: '',
        confidence: 0.99,
        reason: 'Imagem nao e comprovante Pix'
      });
    }
  });
  const { server, baseUrl } = await subirServidor(router);
  try {
    // Cria pedido via POST /api/caju/pedidos
    const ped = await reqJson(baseUrl, '/api/caju/pedidos', {
      method: 'POST',
      body: {
        pedidoExternoId: 'ext-pix-001',
        cliente: { nome: 'Maria Pix', telefone: '32999990000' },
        entrega: { tipo: 'entrega', endereco: 'Rua A, 10' },
        pagamento: { forma: 'pix' },
        itens: [{ ean: '7891111111111', nome: 'DIPIRONA 500MG', quantidade: 2, precoUnitario: 10.0 }]
      }
    });
    assert.equal(ped.status, 201);
    const pedidoId = ped.body.pedidoId;

    // 1. Comprovante válido do valor esperado -> aprovado e vinculado
    const ok = await reqJson(baseUrl, '/api/caju/pix/verificar-comprovante', {
      method: 'POST',
      body: {
        imageBase64: `data:image/jpeg;base64,${FAKE_JPEG_1}`,
        valorEsperado: 20.0,
        pedidoId
      }
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.aprovado, true);
    assert.equal(ok.body.status, 'aprovado');
    assert.equal(ok.body.valorDetectado, 20);
    assert.equal(ok.body.pedidoVinculadoId, pedidoId);
    assert.equal(ok.body.duplicado, false);
    assert.equal(iaCalls, 1);

    // Verifica que estoque NAO foi baixado e status do pedido continua 'novo'
    assert.equal(db.prepare('SELECT stock_quantity FROM products WHERE id = ?').get('1').stock_quantity, 5);
    const rowPed = db.prepare('SELECT status, pagamento_pix_status, pagamento_pix_valor FROM pedidos_atendimento WHERE id = ?').get(pedidoId);
    assert.equal(rowPed.status, 'novo');
    assert.equal(rowPed.pagamento_pix_status, 'aprovado');
    assert.equal(rowPed.pagamento_pix_valor, 20);

    // 2. Reenvio da mesma imagem -> idempotente (não chama IA 2x e não duplica daily_records)
    const dup = await reqJson(baseUrl, '/api/caju/pix/verificar-comprovante', {
      method: 'POST',
      body: { imageBase64: FAKE_JPEG_1, valorEsperado: 20.0, pedidoId }
    });
    assert.equal(dup.status, 200);
    assert.equal(dup.body.duplicado, true);
    assert.equal(dup.body.aprovado, true);
    assert.equal(iaCalls, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM pix_confirmations').get().total, 1);

    // 3. Valor divergente -> reprovado
    const div = await reqJson(baseUrl, '/api/caju/pix/verificar-comprovante', {
      method: 'POST',
      body: { imageBase64: FAKE_JPEG_2, valorEsperado: 20.0, pedidoExternoId: 'ext-pix-001' }
    });
    assert.equal(div.status, 200);
    assert.equal(div.body.aprovado, false);
    assert.equal(div.body.status, 'reprovado');
    assert.ok(div.body.motivo.includes('divergente'));

    // 4. Foto borrada (baixa confiança) -> inconclusivo (nunca vira aprovado)
    const inc = await reqJson(baseUrl, '/api/caju/pix/verificar-comprovante', {
      method: 'POST',
      body: { imageBase64: FAKE_JPEG_3, valorEsperado: 20.0 }
    });
    assert.equal(inc.status, 200);
    assert.equal(inc.body.aprovado, false);
    assert.equal(inc.body.status, 'inconclusivo');

    // 5. Não é comprovante Pix -> reprovado
    const naoPix = await reqJson(baseUrl, '/api/caju/pix/verificar-comprovante', {
      method: 'POST',
      body: { imageBase64: FAKE_JPEG_4, valorEsperado: 20.0 }
    });
    assert.equal(naoPix.status, 200);
    assert.equal(naoPix.body.aprovado, false);
    assert.equal(naoPix.body.status, 'reprovado');

    // 6. Arquivo que não é imagem -> 400
    const badMime = await reqJson(baseUrl, '/api/caju/pix/verificar-comprovante', {
      method: 'POST',
      body: { imageBase64: Buffer.from('texto-nao-imagem-123456').toString('base64') }
    });
    assert.equal(badMime.status, 400);

    // 7. Arquivo maior que 5MB -> 413
    const huge = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(5 * 1024 * 1024 + 10)
    ]).toString('base64');
    const tooBig = await reqJson(baseUrl, '/api/caju/pix/verificar-comprovante', {
      method: 'POST',
      body: { imageBase64: huge }
    });
    assert.equal(tooBig.status, 413);
  } finally {
    server.close();
    db.close();
  }
});
