const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const createCajuReadonlyRouter = require('../caju-readonly-endpoints');
const {
  createClaudioWhatsappBridgeService,
  isWhitelisted,
  unwrapMessage
} = require('../services/claudio-whatsapp-bridge.service');

const VALID_TOKEN = 'caju_bridge_test_token_1234567890abcd';
const FIXED_NOW = new Date('2026-12-17T10:00:00-03:00');

function criarMockBaileys() {
  const sent = [];
  return {
    sent,
    getStatus: () => ({ connected: true, connecting: false, hasQR: false, error: null }),
    sendDirectText: async (jid, text) => {
      sent.push({ kind: 'text', jid, text });
      return { success: true, jid, messageId: `wa_txt_${sent.length}` };
    },
    sendDirectImageUrl: async (jid, imageUrl, caption) => {
      if (imageUrl.includes('broken')) throw new Error('404 image not found');
      sent.push({ kind: 'image', jid, imageUrl, caption });
      return { success: true, jid, messageId: `wa_img_${sent.length}` };
    }
  };
}

function subirServidorBridge(db, bridge) {
  return new Promise((resolve) => {
    const app = express();
    app.use(express.json());
    app.use('/api/caju', createCajuReadonlyRouter(db, {
      getToken: () => VALID_TOKEN,
      whatsappBridge: bridge,
      now: () => FIXED_NOW
    }));
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function reqJson(baseUrl, path, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  return { status: res.status, body: await res.json() };
}

test('Claudio Bridge — whitelist normaliza 55 e 9o digito e suporta @lid', () => {
  assert.equal(isWhitelisted(['5532988634755@s.whatsapp.net'], ['32988634755']), true);
  assert.equal(isWhitelisted(['553288634755@s.whatsapp.net'], ['5532988634755']), true);
  assert.equal(isWhitelisted(['123456789012345@lid'], ['123456789012345@lid']), true);
  assert.equal(isWhitelisted(['5532999990000@s.whatsapp.net'], ['5532988634755']), false);

  const unwrapped = unwrapMessage({
    ephemeralMessage: { message: { viewOnceMessageV2: { message: { conversation: 'Oi' } } } }
  });
  assert.equal(unwrapped.conversation, 'Oi');
});

test('Claudio Bridge — fail-closed whitelist na entrada, captura @lid, transcreve audio e responde com idempotencia', async () => {
  const db = new Database(':memory:');
  const mockBaileys = criarMockBaileys();
  const bridge = createClaudioWhatsappBridgeService(db, {
    getBaileys: () => mockBaileys,
    transcribeAudio: async () => ({ texto: 'Vocês têm dipirona 1 grama?', provedor: 'openai_whisper', erro: null }),
    now: () => FIXED_NOW
  });
  const { server, baseUrl } = await subirServidorBridge(db, bridge);

  try {
    // 1. Por padrão whitelistOnly=true e whitelist=[] -> bloqueia qualquer remetente
    const blocked = await bridge.handleIncomingMessage({
      key: { id: 'm0', remoteJid: '5532988634755@s.whatsapp.net', fromMe: false },
      message: { conversation: 'Oi' }
    });
    assert.equal(blocked.captured, false);
    assert.equal(blocked.reason, 'not_whitelisted');

    // 2. Cadastra número de teste na whitelist
    bridge.saveConfig({ enabled: true, whitelistOnly: true, whitelist: ['5532988634755'], transcribeAudio: true });

    // 3. Mensagem recebida via @lid com remoteJidAlt contendo o número autorizado (ephemeral + áudio!)
    const capAudio = await bridge.handleIncomingMessage({
      key: {
        id: 'm1_lid_audio',
        remoteJid: '998877665544332@lid',
        remoteJidAlt: '5532988634755@s.whatsapp.net',
        fromMe: false
      },
      pushName: 'Edevaldo Teste',
      message: {
        ephemeralMessage: {
          message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 4 } }
        }
      }
    }, {
      type: 'notify',
      downloadMediaMessage: async () => Buffer.from('fake-ogg-bytes')
    });
    assert.equal(capAudio.captured, true);

    // 4. Caju consulta GET /api/caju/whatsapp/inbox e vê texto transcrito + replyJid @lid exato!
    const inboxRes = await reqJson(baseUrl, '/api/caju/whatsapp/inbox?status=novo', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(inboxRes.status, 200);
    assert.equal(inboxRes.body.total, 1);
    const msgIn = inboxRes.body.mensagens[0];
    assert.equal(msgIn.replyJid, '998877665544332@lid');
    assert.equal(msgIn.texto, 'Vocês têm dipirona 1 grama?');
    assert.equal(msgIn.audioTranscrito, 'Vocês têm dipirona 1 grama?');
    assert.equal(msgIn.transcricaoProvedor, 'openai_whisper');

    // 5. Tentativa de envio para número FORA da whitelist -> 403 bloqueado!
    const outBlocked = await reqJson(baseUrl, '/api/caju/whatsapp/outbox', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: { to: '5532911112222', text: 'Oi estranho' }
    });
    assert.equal(outBlocked.status, 403);
    assert.equal(mockBaileys.sent.length, 0);

    // 6. Caju responde usando replyToId (que resolve o @lid exato!) + imagem quebrada -> fallback para texto!
    const outOk = await reqJson(baseUrl, '/api/caju/whatsapp/outbox', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {
        clientMessageId: 'resp-001',
        replyToId: msgIn.id,
        replyJid: msgIn.replyJid,
        text: 'Temos Dipirona 1g por R$ 10,90!',
        imageUrl: 'https://cdn.exemplo.com/broken.jpg'
      }
    });
    assert.equal(outOk.status, 201);
    assert.equal(outOk.body.sent, true);
    assert.equal(outOk.body.fallbackTexto, true);
    assert.equal(mockBaileys.sent.length, 1);
    assert.equal(mockBaileys.sent[0].jid, '998877665544332@lid');

    // 7. Reenvio com mesmo clientMessageId -> idempotente, não duplica envio!
    const outDup = await reqJson(baseUrl, '/api/caju/whatsapp/outbox', {
      method: 'POST',
      headers: { 'X-Caju-Token': VALID_TOKEN },
      body: {
        clientMessageId: 'resp-001',
        replyToId: msgIn.id,
        text: 'Temos Dipirona 1g por R$ 10,90!'
      }
    });
    assert.equal(outDup.status, 200);
    assert.equal(outDup.body.duplicado, true);
    assert.equal(mockBaileys.sent.length, 1);

    // 8. Inbox pendente agora deve ser 0
    const statusRes = await reqJson(baseUrl, '/api/caju/whatsapp/status', {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.mensagensPendentes, 0);
    assert.equal(statusRes.body.whatsappConectado, true);
  } finally {
    server.close();
    db.close();
  }
});
