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

test('Sandbox real do Claudio (Caju) — fila pendentes, leitura de foto, POST responder sem WhatsApp e retorno automatico apos 👎 + opiniao', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE products (
      id TEXT PRIMARY KEY, code TEXT, barcode TEXT, name TEXT,
      sale_price REAL, promotional_price REAL, stock_quantity REAL
    );
  `);
  const tmpMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-sandbox-media-'));
  let currentNow = new Date('2026-12-18T11:00:00-03:00');

  const trainingSvc = createClaudioTrainingService(db, {
    mediaDir: tmpMediaDir,
    now: () => currentNow
  });

  const ingest = await trainingSvc.ingestBaileysMessages([
    {
      key: { id: 'sb1', remoteJid: '5532988887777@s.whatsapp.net', fromMe: false },
      messageTimestamp: Math.floor((currentNow.getTime() - 60000) / 1000),
      message: {
        imageMessage: { mimetype: 'image/jpeg', caption: 'Tem 5 caixas desse? Meu CPF 123.456.789-00' }
      }
    },
    {
      key: { id: 'sb2', remoteJid: '5532988887777@s.whatsapp.net', fromMe: true },
      messageTimestamp: Math.floor((currentNow.getTime() - 30000) / 1000),
      message: { conversation: 'Resposta antiga da farmacia que deve ser ignorada' }
    }
  ], {
    days: 90,
    downloadMediaMessage: async () => Buffer.from('fake-jpeg-sandbox')
  });
  assert.equal(ingest.conversationsTouched, 1);
  assert.equal(ingest.mediaSaved, 1);

  const app = express();
  app.use(express.json());
  app.use('/api/caju', createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    trainingService: trainingSvc,
    now: () => currentNow
  }));

  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}/api/caju`;

    // 1) Auth fail-closed
    const unauthPend = await fetch(`${base}/treinamento/pendentes`);
    assert.equal(unauthPend.status, 401);

    // 2) Método não permitido em POST escopado
    const delResp = await fetch(`${base}/treinamento/responder`, {
      method: 'DELETE',
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(delResp.status, 405);

    // 3) Lista fila de pendentes sem PII e com mediaUrl tokenizada
    const pendRes = await fetch(`${base}/treinamento/pendentes?limit=10`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(pendRes.status, 200);
    const pendBody = await pendRes.json();
    assert.equal(pendBody.sucesso, true);
    assert.equal(pendBody.modo, 'SANDBOX_SEM_ENVIO_WHATSAPP');
    assert.equal(pendBody.whatsappRealEnviado, false);
    assert.equal(pendBody.pendentes.length, 1);
    const item = pendBody.pendentes[0];
    assert.equal(item.precisaRefazer, false);
    assert.ok(!JSON.stringify(item).includes('5532988887777'));
    assert.ok(!JSON.stringify(item).includes('123.456.789-00'));
    assert.ok(!JSON.stringify(item).includes('Resposta antiga da farmacia'));
    assert.ok(item.messages[0].mediaUrl.startsWith('/api/caju/treinamento/media/img_'));

    // 4) Download de mídia protegido por token Caju
    const unauthMedia = await fetch(`http://127.0.0.1:${port}${item.messages[0].mediaUrl}`);
    assert.equal(unauthMedia.status, 401);
    const okMedia = await fetch(`http://127.0.0.1:${port}${item.messages[0].mediaUrl}`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    });
    assert.equal(okMedia.status, 200);

    // 5) Caju responde no Sandbox (ZERO envio de WhatsApp real)
    const postRes = await fetch(`${base}/treinamento/responder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Caju-Token': VALID_TOKEN },
      body: JSON.stringify({
        conversationId: item.conversationId,
        turnos: [
          { cliente: item.messages[0].text, claudio: 'Vi a foto aqui! Conferindo nosso estoque antes de separar.' }
        ],
        acoesRecomendadas: ['chamar humano para confirmar foto'],
        observacaoClaudio: 'Cliente enviou foto e pediu 5 unidades.'
      })
    });
    assert.equal(postRes.status, 200);
    const postBody = await postRes.json();
    assert.equal(postBody.sucesso, true);
    assert.equal(postBody.simulationModel, 'claudio-caju');
    assert.equal(postBody.whatsappRealEnviado, false);

    // Confirma filtro claudio_real no painel
    const listaClaudio = trainingSvc.listarConversas({ filter: 'claudio_real' });
    assert.equal(listaClaudio.stats.respondidasClaudio, 1);
    assert.equal(listaClaudio.conversations.length, 1);
    assert.equal(listaClaudio.conversations[0].respondidoPeloClaudio, true);

    // Fila de pendentes fica vazia após responder
    const pendDepois = await (await fetch(`${base}/treinamento/pendentes`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).json();
    assert.equal(pendDepois.pendentes.length, 0);

    // 6) Gestor marca 👎 Negativo + Opinião (avança relógio) -> conversa volta para fila com precisaRefazer: true
    currentNow = new Date('2026-12-18T11:05:00-03:00');
    trainingSvc.avaliarConversa(item.conversationId, {
      rating: 'negative',
      opinion: 'Faltou travar estoque para no máximo 2 caixas.',
      operador: 'Edevaldo'
    });

    const pendRefazer = await (await fetch(`${base}/treinamento/pendentes`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).json();
    assert.equal(pendRefazer.pendentes.length, 1);
    assert.equal(pendRefazer.pendentes[0].precisaRefazer, true);
    assert.equal(pendRefazer.pendentes[0].opiniaoAnteriorGestor, 'Faltou travar estoque para no máximo 2 caixas.');
    assert.equal(pendRefazer.resumoFila.aguardandoRefazer, 1);

    // 7) Claudio refaz seguindo a opinião -> sai da fila novamente
    currentNow = new Date('2026-12-18T11:08:00-03:00');
    const redoRes = await fetch(`${base}/treinamento/responder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Caju-Token': VALID_TOKEN },
      body: JSON.stringify({
        conversationId: item.conversationId,
        resposta: 'Temos apenas 2 caixas disponíveis no estoque agora! Posso separar essas 2 para você?'
      })
    });
    assert.equal(redoRes.status, 200);

    const pendFinal = await (await fetch(`${base}/treinamento/pendentes`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).json();
    assert.equal(pendFinal.pendentes.length, 0);
    assert.equal(pendFinal.resumoFila.respondidasClaudio, 1);
    assert.equal(pendFinal.resumoFila.aguardandoRefazer, 0);
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmpMediaDir, { recursive: true, force: true });
  }
});

test('IA local do Raspberry Pi (Ollama) — preenche lacunas em paralelo sem bloquear Claudio e nunca sobrescreve resposta/avaliação', async () => {
  const db = new Database(':memory:');
  const tmpMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-pi-ctx-'));
  let contextCalls = 0;

  const trainingSvc = createClaudioTrainingService(db, {
    mediaDir: tmpMediaDir,
    now: () => FIXED_NOW,
    callContextAI: async () => {
      contextCalls += 1;
      return {
        model: 'ollama:qwen2.5-coder:3b',
        text: JSON.stringify({
          resumoSolicitacao: 'Cliente pediu cotação de 10 caixas de ácido mefenâmico para entrega em Bicas.',
          intencaoPrincipal: 'pedido_entrega',
          lacunasDetectadas: ['Farmácia perguntou o endereço completo antes da confirmação do cliente.'],
          conversaReconstruida: [
            { papel: 'cliente', texto: 'tem acido mefanamico?' },
            { papel: 'lacuna_inferida', texto: 'Farmácia informou valor e perguntou se seria entrega ou retirada.' },
            { papel: 'cliente', texto: 'sim é para entrega na Rua A 327' }
          ]
        })
      };
    }
  });

  const nowSec = Math.floor(FIXED_NOW.getTime() / 1000);
  await trainingSvc.ingestBaileysMessages([
    {
      key: { id: 'pi1_1', remoteJid: '5532988001111@s.whatsapp.net', fromMe: false },
      messageTimestamp: nowSec - 120,
      message: { conversation: 'tem acido mefanamico?' }
    },
    {
      key: { id: 'pi1_2', remoteJid: '5532988001111@s.whatsapp.net', fromMe: false },
      messageTimestamp: nowSec - 60,
      message: { conversation: 'sim é para entrega na Rua A 327' }
    },
    {
      key: { id: 'pi2_1', remoteJid: '5532988002222@s.whatsapp.net', fromMe: false },
      messageTimestamp: nowSec - 30,
      message: { conversation: 'ola tem gelatina capilar skala?' }
    }
  ], { days: 90 });

  const app = express();
  app.use(express.json());
  app.use('/api/caju', createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    trainingService: trainingSvc,
    now: () => FIXED_NOW
  }));

  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}/api/caju`;

    // 1) Conversas já aparecem em pendentes imediatamente com contextoMontadoPi: null (Claudio não fica travado)
    const pendInicial = await (await fetch(`${base}/treinamento/pendentes?limit=10`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).json();
    assert.equal(pendInicial.pendentes.length, 2);
    assert.equal(pendInicial.resumoFila.comContextoPi, 0);
    const convA = pendInicial.pendentes.find(p => p.messages[0].text.includes('acido'));
    const convB = pendInicial.pendentes.find(p => p.messages[0].text.includes('gelatina'));
    assert.equal(convA.contextoMontadoPi, null);
    assert.equal(convB.contextoMontadoPi, null);

    // 2) Claudio já responde convA antes mesmo da IA do Pi rodar, e gestor aprova 👍
    const respRes = await fetch(`${base}/treinamento/responder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Caju-Token': VALID_TOKEN },
      body: JSON.stringify({
        conversationId: convA.conversationId,
        resposta: 'Temos sim! Conferindo nosso estoque agora para separar.'
      })
    });
    assert.equal(respRes.status, 200);
    trainingSvc.avaliarConversa(convA.conversationId, {
      rating: 'positive',
      opinion: 'Atendimento ótimo!',
      operador: 'Edevaldo'
    });

    // 3) Monta contexto individual com force:true em convA -> grava contextPi e NÃO sobrescreve resposta/avaliação do Claudio
    const detComPi = await trainingSvc.montarContextoConversa(convA.conversationId, { force: true });
    assert.equal(detComPi.contextModel, 'ollama:qwen2.5-coder:3b');
    assert.equal(detComPi.contextPi.intencaoPrincipal, 'pedido_entrega');
    assert.equal(detComPi.contextPi.lacunasDetectadas.length, 1);
    assert.equal(detComPi.contextPi.conversaReconstruida.length, 3);
    assert.equal(detComPi.simulationModel, 'claudio-caju');
    assert.equal(detComPi.simulation.turnos[0].claudio, 'Temos sim! Conferindo nosso estoque agora para separar.');
    assert.equal(detComPi.rating, 'positive');
    assert.equal(detComPi.opinion, 'Atendimento ótimo!');

    // 4) montarContextoLote(5) processa apenas convB (convA já tem contexto) e expõe contextoMontadoPi em /treinamento/pendentes
    const lote1 = await trainingSvc.montarContextoLote(5);
    assert.equal(lote1.processadas, 1);
    assert.equal(lote1.sucesso, 1);
    assert.equal(contextCalls, 2);

    const pendPosPi = await (await fetch(`${base}/treinamento/pendentes?limit=10`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).json();
    assert.equal(pendPosPi.pendentes.length, 1);
    assert.equal(pendPosPi.resumoFila.comContextoPi, 2);
    assert.equal(pendPosPi.pendentes[0].conversationId, convB.conversationId);
    assert.equal(pendPosPi.pendentes[0].contextoMontadoPi.model, 'ollama:qwen2.5-coder:3b');
    assert.equal(pendPosPi.pendentes[0].contextoMontadoPi.lacunasDetectadas.length, 1);

    // 5) Idempotência do lote: segunda chamada não reprocessa nenhuma
    const lote2 = await trainingSvc.montarContextoLote(5);
    assert.equal(lote2.processadas, 0);
    assert.equal(contextCalls, 2);

    const lista = trainingSvc.listarConversas({ filter: 'todas' });
    assert.equal(lista.stats.contextoPiMontado, 2);
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmpMediaDir, { recursive: true, force: true });
  }
});
