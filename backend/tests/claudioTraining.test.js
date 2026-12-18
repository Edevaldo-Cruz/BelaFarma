const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const baileysPrincipal = require('../baileys-service');
const createCajuReadonlyRouter = require('../caju-readonly-endpoints');
const {
  createClaudioTrainingService,
  hashAnonClient,
  maskPiiInText,
  isTrivialConversation
} = require('../services/claudio-training.service');

const VALID_TOKEN = 'caju_training_test_token_1234567890abcd';
const FIXED_NOW = new Date('2026-12-18T11:00:00-03:00');

test('Seguranca Critica — WhatsApp Principal nasce em MODO SOMENTE LEITURA (bloqueia 100% de envios)', async () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT);');

  // Fail-closed por padrão (sem nada no banco)
  assert.equal(baileysPrincipal.isPrincipalReadOnly(db), true);

  // Todas as funções de envio devem recusar imediatamente com erro de SOMENTE LEITURA
  await assert.rejects(
    () => baileysPrincipal.sendText('5532988634755', 'teste'),
    /MODO SOMENTE LEITURA/
  );
  await assert.rejects(
    () => baileysPrincipal.sendTextToGroup('Grupo Teste', 'teste'),
    /MODO SOMENTE LEITURA/
  );
  await assert.rejects(
    () => baileysPrincipal.sendImageToGroup('Grupo Teste', 'foto.jpg', 'legenda'),
    /MODO SOMENTE LEITURA/
  );
  await assert.rejects(
    () => baileysPrincipal.sendStatus('foto.jpg', 'legenda'),
    /MODO SOMENTE LEITURA/
  );
  await assert.rejects(
    () => baileysPrincipal.sendDocument('5532988634755', Buffer.from('pdf'), 'doc.pdf'),
    /MODO SOMENTE LEITURA/
  );

  // Mesmo se admin alterar para false e depois voltar para true, respeita o banco
  assert.equal(baileysPrincipal.setPrincipalReadOnly(db, false), false);
  assert.equal(baileysPrincipal.isPrincipalReadOnly(db), false);
  assert.equal(baileysPrincipal.setPrincipalReadOnly(db, true), true);
  assert.equal(baileysPrincipal.isPrincipalReadOnly(db), true);

  db.close();
});

test('Treinamento Claudio 90d — ignora fromMe, anonimiza PII, baixa foto privada, simula IA, avalia 👍/👎 e expoe GET /api/caju/treinamento sem PII', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE products (
      id TEXT PRIMARY KEY, code TEXT, barcode TEXT, name TEXT,
      sale_price REAL, promotional_price REAL, stock_quantity REAL
    );
  `);
  db.prepare(`
    INSERT INTO products (id, code, barcode, name, sale_price, promotional_price, stock_quantity)
    VALUES ('p1', '100', '7891112223334', 'DIPIRONA 1G C/10 MEDLEY', 12.90, 0, 5)
  `).run();

  const tmpMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-train-media-'));

  const trainingSvc = createClaudioTrainingService(db, {
    mediaDir: tmpMediaDir,
    now: () => FIXED_NOW,
    callAI: async ({ userPrompt }) => ({
      model: 'mock-ai',
      text: JSON.stringify({
        lacunasDetectadas: ['Cliente confirmou entrega sem a pergunta anterior da farmácia'],
        turnos: [
          { cliente: 'Oi, tem dipirona 1g?', claudio: 'Temos sim! Dipirona 1g c/10 da Medley por R$ 12,90. Quer que eu separe?' }
        ],
        acoesRecomendadas: ['consultar estoque', 'confirmar entrega']
      })
    })
  });

  const nowSec = Math.floor(FIXED_NOW.getTime() / 1000);
  const old100DaysSec = nowSec - (100 * 86400);

  const ingest = await trainingSvc.ingestBaileysMessages([
    // 1. Mensagem da farmácia (fromMe: true) -> DEVE SER IGNORADA
    {
      key: { id: 'm_from_me', remoteJid: '5532999991111@s.whatsapp.net', fromMe: true },
      messageTimestamp: nowSec - 300,
      message: { conversation: 'Minha resposta antiga que deve ser ignorada' }
    },
    // 2. Mensagem antiga > 90 dias -> DEVE SER IGNORADA
    {
      key: { id: 'm_old', remoteJid: '5532999991111@s.whatsapp.net', fromMe: false },
      messageTimestamp: old100DaysSec,
      message: { conversation: 'Mensagem de 100 dias atrás' }
    },
    // 3. Mensagem trivial isolada de outro cliente -> DEVE SER DESCARTADA
    {
      key: { id: 'm_trivial', remoteJid: '5532988882222@s.whatsapp.net', fromMe: false },
      messageTimestamp: nowSec - 200,
      message: { conversation: 'Obrigado!' }
    },
    // 4. Fala real do cliente com CPF/telefone -> DEVE SER INGERIDA E MASCARADA
    {
      key: { id: 'm_cli_1', remoteJid: '5532999991111@s.whatsapp.net', fromMe: false },
      messageTimestamp: nowSec - 180,
      message: { conversation: 'Oi, tem dipirona 1g? Meu CPF é 123.456.789-00 e tel 32 99999-1111' }
    },
    // 5. Foto enviada pelo mesmo cliente -> DEVE SER BAIXADA EM PASTA PRIVADA
    {
      key: { id: 'm_cli_2', remoteJid: '5532999991111@s.whatsapp.net', fromMe: false },
      messageTimestamp: nowSec - 120,
      message: { imageMessage: { mimetype: 'image/jpeg', caption: 'Olha a caixa' } }
    }
  ], {
    days: 90,
    downloadMediaMessage: async () => Buffer.from('fake-jpeg-bytes')
  });

  assert.equal(ingest.ingested, 3); // m_trivial + m_cli_1 + m_cli_2 (depois m_trivial é podada)
  assert.equal(ingest.mediaSaved, 1);
  assert.equal(ingest.conversationsTouched, 1);

  const lista = trainingSvc.listarConversas({ filter: 'todas' });
  assert.equal(lista.stats.total, 1);
  assert.equal(lista.stats.comFoto, 1);
  const convId = lista.conversations[0].id;

  const det = trainingSvc.obterConversaDetalhe(convId);
  assert.equal(det.messages.length, 2);
  assert.ok(!JSON.stringify(det).includes('Minha resposta antiga'));
  assert.ok(!JSON.stringify(det).includes('123.456.789-00'));
  assert.ok(!JSON.stringify(det).includes('99999-1111'));
  assert.ok(det.messages[1].mediaUrl.startsWith('/api/claudio-training/media/img_'));

  // Simular com IA
  const sim = await trainingSvc.simularConversa(convId);
  assert.equal(sim.simulation.turnos.length, 1);
  assert.equal(sim.simulation.lacunasDetectadas.length, 1);

  // Avaliar negativo com opinião e consolidar regras
  trainingSvc.avaliarConversa(convId, {
    rating: 'negative',
    opinion: 'Oferecer sempre o genérico mais em conta primeiro.',
    operador: 'Edevaldo'
  });
  const regras = trainingSvc.consolidarRegras();
  assert.equal(regras.negativas, 1);
  assert.ok(regras.markdown.includes('Oferecer sempre o genérico mais em conta primeiro.'));

  // Conferir endpoint GET /api/caju/treinamento (somente leitura, zero PII)
  const app = express();
  app.use('/api/caju', createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    trainingService: trainingSvc,
    now: () => FIXED_NOW
  }));
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/caju/treinamento`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.sucesso, true);
    assert.equal(body.correcoesReprovadas.length, 1);
    assert.ok(body.regrasConsolidadas.markdown.includes('Oferecer sempre o genérico'));
    assert.ok(!JSON.stringify(body).includes('5532999991111'));
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmpMediaDir, { recursive: true, force: true });
  }
});

test('Helpers de anonimização e filtro trivial', () => {
  assert.match(hashAnonClient('5532988634755@s.whatsapp.net'), /^Cliente #[A-F0-9]{6}$/);
  assert.equal(maskPiiInText('CPF 111.222.333-44'), 'CPF [CPF]');
  assert.equal(isTrivialConversation([{ text: 'Obrigado!' }]), true);
  assert.equal(isTrivialConversation([{ text: 'Tem dipirona 1g?' }]), false);
});
