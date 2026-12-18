/**
 * backend/services/claudio-training.service.js
 *
 * Laboratório de Treinamento do Claudio com conversas reais dos últimos 90 dias
 * do WhatsApp Principal (SOMENTE falas e fotos dos clientes — ignora respostas fromMe):
 * - Anonimiza nome e telefone (Cliente #XXXX) antes de salvar/enviar para IA ou Caju
 * - Salva fotos dos clientes em pasta privada (acesso exclusivo Admin)
 * - Filtra conversas triviais ("ok", "obrigado" isolados)
 * - Simula atendimento ideal turno a turno com IA (sob demanda ou lotes de 10),
 *   preenchendo lacunas, lendo fotos (vision) e consultando catálogo real local
 * - Permite avaliação 👍 Positivo / 👎 Negativo + Opinião + Re-simulação com a opinião
 * - Consolida aprendizados e expõe resumo sem PII em GET /api/caju/treinamento
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MEDIA_DIR = process.platform === 'win32'
  ? path.join(__dirname, '..', 'data', 'claudio-training-media')
  : path.join('/usr/src/app/data', 'claudio-training-media');

const SESSION_GAP_MS = 4 * 60 * 60 * 1000; // 4 horas separam conversas distintas do mesmo cliente
const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

const TRIVIAL_REGEX = /^(ok|okay|blz|beleza|obrigad[oa]|obg|valeu|vlw|brigad[oa]|t[aá]|ta bom|tudo bem|bom dia|boa tarde|boa noite|oi|ol[aá]|sim|n[aã]o|joia|show|perfeito|certo|am[eé]m|deus aben[cç]oe|👍+|🙏+|😊+|❤️+|👏+)\W*$/i;

function criarErro(statusCode, mensagem) {
  const err = new Error(mensagem);
  err.statusCode = statusCode;
  return err;
}

function hashAnonClient(phoneOrJid) {
  const clean = String(phoneOrJid || '').replace(/@.*$/, '').replace(/\D/g, '') || String(phoneOrJid || 'anon');
  const h = crypto.createHash('sha256').update(`belafarma_train:${clean}`).digest('hex').slice(0, 6).toUpperCase();
  return `Cliente #${h}`;
}

function unwrapBaileysMessage(message) {
  let m = message || {};
  for (let i = 0; i < 6; i++) {
    const inner =
      (m.ephemeralMessage && m.ephemeralMessage.message) ||
      (m.viewOnceMessage && m.viewOnceMessage.message) ||
      (m.viewOnceMessageV2 && m.viewOnceMessageV2.message) ||
      (m.viewOnceMessageV2Extension && m.viewOnceMessageV2Extension.message) ||
      (m.deviceSentMessage && m.deviceSentMessage.message) ||
      (m.documentWithCaptionMessage && m.documentWithCaptionMessage.message) ||
      null;
    if (!inner) break;
    m = inner;
  }
  return m;
}

function maskPiiInText(text) {
  let s = String(text || '');
  // Mascara CPF (000.000.000-00 ou 11 dígitos) e telefones longos
  s = s.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '[CPF]');
  s = s.replace(/\b(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?9?\d{4}[-\s]?\d{4}\b/g, '[TELEFONE]');
  return s.trim();
}

function isTrivialConversation(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return true;
  if (messages.some(m => m.has_media || m.media_path)) return false;
  const meaningful = messages.filter(m => {
    const txt = String(m.text || '').trim();
    if (!txt || txt.startsWith('[mensagem sem texto')) return false;
    if (txt.length <= 3) return false;
    return !TRIVIAL_REGEX.test(txt);
  });
  return meaningful.length === 0;
}

function ensureTrainingSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS claudio_training_conversations (
      id TEXT PRIMARY KEY,
      client_hash TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      has_media INTEGER NOT NULL DEFAULT 0,
      preview TEXT NOT NULL DEFAULT '',
      simulated_json TEXT,
      simulated_at TEXT,
      simulation_model TEXT,
      context_json TEXT,
      context_model TEXT,
      context_generated_at TEXT,
      rating TEXT,
      opinion TEXT,
      evaluated_at TEXT,
      evaluated_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS claudio_training_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      whatsapp_msg_id TEXT UNIQUE NOT NULL,
      client_hash TEXT NOT NULL,
      msg_type TEXT NOT NULL DEFAULT 'texto',
      text TEXT NOT NULL DEFAULT '',
      media_filename TEXT,
      media_mimetype TEXT,
      timestamp_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES claudio_training_conversations(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS claudio_training_rules (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      source_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_claudio_train_conv_rating ON claudio_training_conversations(rating, ended_at DESC);
    CREATE INDEX IF NOT EXISTS idx_claudio_train_msg_conv ON claudio_training_messages(conversation_id, timestamp_ms ASC);
  `);

  const existingCols = new Set(
    db.prepare('PRAGMA table_info(claudio_training_conversations)').all().map(c => c.name)
  );
  for (const col of ['context_json', 'context_model', 'context_generated_at']) {
    if (!existingCols.has(col)) {
      db.exec(`ALTER TABLE claudio_training_conversations ADD COLUMN ${col} TEXT`);
    }
  }
}

function loadPromptClaudio() {
  const candidates = [
    path.join(__dirname, '..', '..', 'claudio-robo-whatsapp', 'PROMPT-CLAUDIO.md'),
    path.join(process.cwd(), 'claudio-robo-whatsapp', 'PROMPT-CLAUDIO.md')
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        return fs.readFileSync(p, 'utf8').slice(0, 12000);
      }
    } catch (_) {}
  }
  return 'Você é um atendente de farmácia simpático, direto e consultivo da Bela Farma Sul. Nunca invente preço ou estoque. Trave pedidos acima do estoque disponível.';
}

function buscarProdutosContextoLocal(db, textos = []) {
  if (!db) return [];
  const joined = textos.join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ');
  const stop = new Set(['VOCES', 'VOCE', 'TEM', 'ESTA', 'PARA', 'QUERO', 'PRECO', 'VALOR', 'ENTREGA', 'RETIRAR', 'BOM', 'DIA', 'BOA', 'TARDE', 'NOITE', 'OBRIGADO', 'OBRIGADA', 'FAVOR', 'POR', 'COM', 'SEM', 'UMA', 'UM', 'DELAS', 'FOTO', 'PIX', 'CARTAO', 'DINHEIRO']);
  const tokens = Array.from(new Set(joined.split(/\s+/).filter(w => w.length >= 4 && !stop.has(w)))).slice(0, 6);
  if (tokens.length === 0) return [];

  const found = [];
  const seen = new Set();
  for (const tok of tokens) {
    try {
      const rows = db.prepare(`
        SELECT code, barcode, name, sale_price, promotional_price, stock_quantity
        FROM products
        WHERE UPPER(name) LIKE ?
        ORDER BY COALESCE(stock_quantity, 0) DESC
        LIMIT 5
      `).all(`%${tok}%`);
      for (const r of rows) {
        const key = String(r.barcode || r.code || r.name);
        if (seen.has(key)) continue;
        seen.add(key);
        const preco = Number(r.promotional_price || 0) > 0 ? Number(r.promotional_price) : Number(r.sale_price || 0);
        found.push({
          nome: r.name,
          ean: r.barcode || '',
          preco: Number(preco.toFixed(2)),
          estoque: Number(r.stock_quantity || 0)
        });
        if (found.length >= 15) return found;
      }
    } catch (_) {}
  }
  return found;
}

/**
 * Chama OpenAI (gpt-4o-mini com suporte a visão) ou Gemini (gemini-2.0-flash) para simular o atendimento.
 */
async function defaultCallSimulationAI({ systemPrompt, userPrompt, imageParts = [] }) {
  const openaiKey = String(process.env.OPENAI_API_KEY || '').trim();
  if (openaiKey) {
    const content = [{ type: 'text', text: userPrompt }];
    for (const img of imageParts.slice(0, 3)) {
      content.push({
        type: 'image_url',
        image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
      });
    }
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${openaiKey}`
      },
      body: JSON.stringify({
        model: process.env.GPT_MODEL || 'gpt-4o-mini',
        temperature: 0.3,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content }
        ]
      })
    });
    if (res.ok) {
      const json = await res.json();
      const raw = json?.choices?.[0]?.message?.content || '';
      return { text: raw, model: process.env.GPT_MODEL || 'gpt-4o-mini' };
    }
  }

  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (geminiKey) {
    const parts = [{ text: `${systemPrompt}\n\n${userPrompt}` }];
    for (const img of imageParts.slice(0, 3)) {
      parts.push({ inline_data: { mime_type: img.mimeType, data: img.base64 } });
    }
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.3 }
        })
      }
    );
    if (res.ok) {
      const json = await res.json();
      const raw = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      return { text: raw, model: 'gemini-2.0-flash' };
    }
  }

  try {
    return await callPiOllama({ systemPrompt, userPrompt, imageParts });
  } catch (_) {}

  throw criarErro(503, 'Nenhum provedor de IA configurado (defina OPENAI_API_KEY ou GEMINI_API_KEY no .env ou inicie o Ollama no Raspberry Pi).');
}

/**
 * Chama o Ollama local do Raspberry Pi (qwen2.5-coder:3b por padrão + moondream opcional para fotos).
 */
async function callPiOllama({ systemPrompt, userPrompt, imageParts = [] }) {
  const baseUrl = String(process.env.OLLAMA_BASE_URL || 'http://192.168.1.70:11434').replace(/\/+$/, '');
  const model = String(process.env.OLLAMA_MODEL || 'qwen2.5-coder:3b').trim();
  const visionModel = String(process.env.OLLAMA_VISION_MODEL || 'moondream:latest').trim();

  let promptComVisao = userPrompt;
  if (Array.isArray(imageParts) && imageParts.length > 0 && visionModel) {
    try {
      const controllerVis = new AbortController();
      const timerVis = setTimeout(() => controllerVis.abort(), 45000);
      try {
        const resVis = await fetch(`${baseUrl}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controllerVis.signal,
          body: JSON.stringify({
            model: visionModel,
            prompt: 'Descreva em português de forma objetiva qual medicamento, produto farmacêutico ou receita aparece nesta imagem (nome, dosagem ou embalagem visível).',
            images: [imageParts[0].base64],
            stream: false,
            options: { temperature: 0.1, num_predict: 200 }
          })
        });
        if (resVis.ok) {
          const dataVis = await resVis.json();
          const desc = String(dataVis?.response || '').trim();
          if (desc) {
            promptComVisao += `\n\n[Descrição visual da foto pelo modelo local (${visionModel}): ${desc}]`;
          }
        }
      } finally {
        clearTimeout(timerVis);
      }
    } catch (_) {
      // Falha opcional de visão nunca impede a reconstrução do texto
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  try {
    const res = await fetch(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        prompt: `${systemPrompt}\n\n${promptComVisao}`,
        stream: false,
        format: 'json',
        options: {
          temperature: 0.2,
          num_predict: 900
        }
      })
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama retornou HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    const data = await res.json();
    const raw = String(data?.response || '').trim();
    if (!raw) throw new Error('Ollama retornou resposta vazia.');
    return { text: raw, model: `ollama:${model}` };
  } finally {
    clearTimeout(timer);
  }
}

async function defaultCallContextAI(params) {
  try {
    return await callPiOllama(params);
  } catch (ollamaErr) {
    try {
      return await defaultCallSimulationAI(params);
    } catch (_) {
      throw criarErro(503, `IA local do Raspberry Pi indisponível (${ollamaErr.message}) e nenhum provedor de backup respondeu.`);
    }
  }
}

function createClaudioTrainingService(db, deps = {}) {
  const mediaDir = deps.mediaDir || MEDIA_DIR;
  const callAI = deps.callAI || defaultCallSimulationAI;
  const callContextAI = deps.callContextAI || defaultCallContextAI;
  const nowFn = deps.now || (() => new Date());
  let piContextRunning = false;

  ensureTrainingSchema(db);
  try {
    if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });
  } catch (_) {}

  /**
   * Encontra ou cria uma conversa de treinamento para (clientHash, timestampMs)
   * agrupando mensagens com intervalo de até 4h.
   */
  function findOrCreateConversation(clientHash, timestampMs) {
    const tsIso = new Date(timestampMs).toISOString();
    const existing = db.prepare(`
      SELECT id, started_at, ended_at
      FROM claudio_training_conversations
      WHERE client_hash = ?
      ORDER BY ended_at DESC
      LIMIT 5
    `).all(clientHash);

    for (const c of existing) {
      const startMs = new Date(c.started_at).getTime();
      const endMs = new Date(c.ended_at).getTime();
      if (timestampMs >= startMs - SESSION_GAP_MS && timestampMs <= endMs + SESSION_GAP_MS) {
        return c.id;
      }
    }

    const id = `trn_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const nowIso = nowFn().toISOString();
    db.prepare(`
      INSERT INTO claudio_training_conversations (
        id, client_hash, started_at, ended_at, message_count, has_media, preview, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 0, 0, '', ?, ?)
    `).run(id, clientHash, tsIso, tsIso, nowIso, nowIso);
    return id;
  }

  function recomputeConversationStats(conversationId) {
    const msgs = db.prepare(`
      SELECT text, msg_type, media_filename, timestamp_ms
      FROM claudio_training_messages
      WHERE conversation_id = ?
      ORDER BY timestamp_ms ASC
    `).all(conversationId);

    if (msgs.length === 0) {
      db.prepare('DELETE FROM claudio_training_conversations WHERE id = ?').run(conversationId);
      return;
    }

    const hasMedia = msgs.some(m => Boolean(m.media_filename) || m.msg_type === 'imagem') ? 1 : 0;
    const startedAt = new Date(msgs[0].timestamp_ms).toISOString();
    const endedAt = new Date(msgs[msgs.length - 1].timestamp_ms).toISOString();
    const firstUseful = msgs.find(m => m.text && !m.text.startsWith('['))?.text || msgs[0].text || '[Foto enviada]';
    const preview = firstUseful.slice(0, 140);

    db.prepare(`
      UPDATE claudio_training_conversations
      SET started_at = ?, ended_at = ?, message_count = ?, has_media = ?, preview = ?, updated_at = ?
      WHERE id = ?
    `).run(startedAt, endedAt, msgs.length, hasMedia, preview, nowFn().toISOString(), conversationId);
  }

  /**
   * Ingestão de mensagens vindas do Baileys (messaging-history.set ou messages.upsert).
   * Ignora 100% de fromMe === true, grupos/status, e filtra últimos 90 dias.
   */
  async function ingestBaileysMessages(messages = [], { sock = null, downloadMediaMessage = null, days = 90 } = {}) {
    if (!db || !Array.isArray(messages) || messages.length === 0) {
      return { ingested: 0, mediaSaved: 0, conversationsTouched: 0 };
    }

    const cutoffMs = nowFn().getTime() - (Math.max(1, Number(days) || 90) * 24 * 60 * 60 * 1000);
    // Ordena cronologicamente para agrupar sessões corretamente
    const sorted = messages.slice().sort((a, b) => Number(a?.messageTimestamp || 0) - Number(b?.messageTimestamp || 0));

    let ingested = 0;
    let mediaSaved = 0;
    const touchedConvs = new Set();

    for (const msg of sorted) {
      try {
        if (!msg?.message || !msg?.key?.remoteJid) continue;
        // REGRA CENTRAL: IGNORAR 100% DAS RESPOSTAS DA FARMÁCIA (fromMe)
        if (msg.key.fromMe) continue;

        const remoteJid = String(msg.key.remoteJid);
        if (remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us') || remoteJid.endsWith('@newsletter') || remoteJid.endsWith('@broadcast')) {
          continue;
        }

        const tsRaw = Number(msg.messageTimestamp || 0);
        const timestampMs = tsRaw > 0 ? (tsRaw > 1e12 ? tsRaw : tsRaw * 1000) : nowFn().getTime();
        if (timestampMs < cutoffMs) continue;

        const waId = String(msg.key.id || '').trim();
        if (!waId) continue;

        const dup = db.prepare('SELECT id FROM claudio_training_messages WHERE whatsapp_msg_id = ?').get(waId);
        if (dup) continue;

        const content = unwrapBaileysMessage(msg.message);
        if (content.protocolMessage) continue;

        let msgType = 'texto';
        let text = '';
        let isImage = false;
        let mediaMime = null;

        if (content.conversation) {
          text = content.conversation;
        } else if (content.extendedTextMessage?.text) {
          text = content.extendedTextMessage.text;
        } else if (content.imageMessage) {
          msgType = 'imagem';
          isImage = true;
          mediaMime = content.imageMessage.mimetype || 'image/jpeg';
          text = content.imageMessage.caption || '[Foto enviada pelo cliente]';
        } else if (content.audioMessage) {
          msgType = 'audio';
          text = '[Áudio enviado pelo cliente]';
        } else if (content.documentMessage) {
          msgType = 'documento';
          text = content.documentMessage.caption || content.documentMessage.fileName || '[Documento enviado]';
          if (String(content.documentMessage.mimetype || '').startsWith('image/')) {
            isImage = true;
            mediaMime = content.documentMessage.mimetype;
          }
        } else {
          continue; // ignora reações/stickers/etc.
        }

        const cleanText = maskPiiInText(text);
        if (!cleanText && !isImage) continue;

        let mediaFilename = null;
        if (isImage && typeof downloadMediaMessage === 'function') {
          try {
            const buffer = await downloadMediaMessage(
              msg,
              'buffer',
              {},
              sock ? { logger: sock.logger, reuploadRequest: sock.updateMediaMessage } : undefined
            );
            if (buffer && buffer.length > 0 && buffer.length <= 8 * 1024 * 1024) {
              const ext = String(mediaMime || '').includes('png') ? 'png' : String(mediaMime || '').includes('webp') ? 'webp' : 'jpg';
              mediaFilename = `img_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
              fs.writeFileSync(path.join(mediaDir, mediaFilename), buffer);
              mediaSaved++;
            }
          } catch (_) {
            // Mídia muito antiga pode já ter expirado nos servidores do WhatsApp — segue com o texto/marcação
          }
        }

        const clientHash = hashAnonClient(msg.key.remoteJidAlt || remoteJid);
        const convId = findOrCreateConversation(clientHash, timestampMs);

        db.prepare(`
          INSERT INTO claudio_training_messages (
            id, conversation_id, whatsapp_msg_id, client_hash, msg_type, text,
            media_filename, media_mimetype, timestamp_ms, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          `tm_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
          convId,
          waId,
          clientHash,
          msgType,
          cleanText.slice(0, 2000),
          mediaFilename,
          mediaMime,
          timestampMs,
          nowFn().toISOString()
        );

        touchedConvs.add(convId);
        ingested++;
      } catch (_) {}
    }

    for (const cid of touchedConvs) {
      recomputeConversationStats(cid);
    }

    // Remove conversas triviais recém-criadas (ex.: só "ok" ou "obrigado")
    for (const cid of touchedConvs) {
      const msgs = db.prepare('SELECT text, media_filename FROM claudio_training_messages WHERE conversation_id = ?').all(cid);
      if (isTrivialConversation(msgs.map(m => ({ text: m.text, has_media: Boolean(m.media_filename) })))) {
        db.prepare('DELETE FROM claudio_training_conversations WHERE id = ?').run(cid);
        touchedConvs.delete(cid);
      }
    }

    return { ingested, mediaSaved, conversationsTouched: touchedConvs.size };
  }

  /**
   * Importa mensagens já existentes na tabela whatsapp_messages dos últimos 90 dias (fromMe = 0).
   */
  async function importarExistentesSqlite(days = 90) {
    if (!db) return { ingested: 0, conversationsTouched: 0 };
    const cutoffMs = nowFn().getTime() - (Math.max(1, Number(days) || 90) * 24 * 60 * 60 * 1000);
    let rows = [];
    try {
      rows = db.prepare(`
        SELECT id, phone, messageText, timestamp
        FROM whatsapp_messages
        WHERE COALESCE(fromMe, 0) = 0
          AND timestamp >= ?
        ORDER BY timestamp ASC
        LIMIT 5000
      `).all(cutoffMs);
    } catch (_) {
      return { ingested: 0, conversationsTouched: 0 };
    }

    const fakeBaileysMsgs = rows.map(r => ({
      key: { id: String(r.id), remoteJid: `${r.phone}@s.whatsapp.net`, fromMe: false },
      messageTimestamp: Math.floor(Number(r.timestamp || Date.now()) / 1000),
      message: { conversation: String(r.messageText || '') }
    }));

    return ingestBaileysMessages(fakeBaileysMsgs, { days });
  }

  function listarConversas({ filter = 'todas', limit = 60 } = {}) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 60));
    let where = '1=1';
    if (filter === 'pendentes') where = 'rating IS NULL';
    else if (filter === 'positivas') where = "rating = 'positive'";
    else if (filter === 'negativas') where = "rating = 'negative'";
    else if (filter === 'com_foto') where = 'has_media = 1';
    else if (filter === 'simuladas') where = 'simulated_json IS NOT NULL';
    else if (filter === 'claudio_real') where = "simulation_model = 'claudio-caju'";
    else if (filter === 'aguardando_claudio') {
      where = "(simulation_model IS NULL OR simulation_model <> 'claudio-caju') OR (rating = 'negative' AND (simulated_at IS NULL OR evaluated_at > simulated_at))";
    }

    const rows = db.prepare(`
      SELECT *
      FROM claudio_training_conversations
      WHERE ${where}
      ORDER BY ended_at DESC
      LIMIT ?
    `).all(lim);

    const stats = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN rating IS NULL THEN 1 ELSE 0 END) AS pendentes,
        SUM(CASE WHEN rating = 'positive' THEN 1 ELSE 0 END) AS positivas,
        SUM(CASE WHEN rating = 'negative' THEN 1 ELSE 0 END) AS negativas,
        SUM(CASE WHEN has_media = 1 THEN 1 ELSE 0 END) AS comFoto,
        SUM(CASE WHEN simulated_json IS NOT NULL THEN 1 ELSE 0 END) AS simuladas,
        SUM(CASE WHEN simulation_model = 'claudio-caju' THEN 1 ELSE 0 END) AS respondidasClaudio,
        SUM(CASE WHEN context_json IS NOT NULL THEN 1 ELSE 0 END) AS contextoPiMontado
      FROM claudio_training_conversations
    `).get();

    return {
      stats: {
        total: Number(stats?.total || 0),
        pendentes: Number(stats?.pendentes || 0),
        positivas: Number(stats?.positivas || 0),
        negativas: Number(stats?.negativas || 0),
        comFoto: Number(stats?.comFoto || 0),
        simuladas: Number(stats?.simuladas || 0),
        respondidasClaudio: Number(stats?.respondidasClaudio || 0),
        contextoPiMontado: Number(stats?.contextoPiMontado || 0)
      },
      conversations: rows.map(r => ({
        id: r.id,
        clientHash: r.client_hash,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        messageCount: r.message_count,
        hasMedia: Boolean(r.has_media),
        preview: r.preview,
        simulated: Boolean(r.simulated_json),
        simulatedAt: r.simulated_at,
        simulationModel: r.simulation_model || null,
        respondidoPeloClaudio: r.simulation_model === 'claudio-caju',
        contextoPiMontado: Boolean(r.context_json),
        contextModel: r.context_model || null,
        rating: r.rating || null,
        opinion: r.opinion || '',
        evaluatedAt: r.evaluated_at
      }))
    };
  }

  function obterConversaDetalhe(id) {
    const conv = db.prepare('SELECT * FROM claudio_training_conversations WHERE id = ?').get(String(id || '').trim());
    if (!conv) return null;

    const msgs = db.prepare(`
      SELECT id, msg_type, text, media_filename, media_mimetype, timestamp_ms
      FROM claudio_training_messages
      WHERE conversation_id = ?
      ORDER BY timestamp_ms ASC
    `).all(conv.id);

    let simulation = null;
    try {
      if (conv.simulated_json) simulation = JSON.parse(conv.simulated_json);
    } catch (_) {}

    let contextPi = null;
    try {
      if (conv.context_json) contextPi = JSON.parse(conv.context_json);
    } catch (_) {}

    return {
      id: conv.id,
      clientHash: conv.client_hash,
      startedAt: conv.started_at,
      endedAt: conv.ended_at,
      messageCount: conv.message_count,
      hasMedia: Boolean(conv.has_media),
      preview: conv.preview,
      rating: conv.rating || null,
      opinion: conv.opinion || '',
      evaluatedAt: conv.evaluated_at,
      evaluatedBy: conv.evaluated_by,
      simulatedAt: conv.simulated_at,
      simulationModel: conv.simulation_model,
      simulation,
      contextPi,
      contextModel: conv.context_model || null,
      contextGeneratedAt: conv.context_generated_at || null,
      messages: msgs.map(m => ({
        id: m.id,
        type: m.msg_type,
        text: m.text,
        mediaUrl: m.media_filename ? `/api/claudio-training/media/${encodeURIComponent(m.media_filename)}` : null,
        timestamp: new Date(m.timestamp_ms).toISOString()
      }))
    };
  }

  /**
   * Simula a conversa usando apenas as falas/fotos do cliente + PROMPT-CLAUDIO + catálogo real,
   * preenchendo eventuais lacunas deixadas pela remoção das respostas originais.
   */
  async function simularConversa(id, { feedbackAdicional = '' } = {}) {
    const detail = obterConversaDetalhe(id);
    if (!detail) throw criarErro(404, 'Conversa de treinamento não encontrada.');

    const promptClaudio = loadPromptClaudio();
    const catalogo = buscarProdutosContextoLocal(db, detail.messages.map(m => m.text));

    // Carrega até 3 fotos em base64 para visão
    const imageParts = [];
    const rawMsgs = db.prepare(`
      SELECT media_filename, media_mimetype
      FROM claudio_training_messages
      WHERE conversation_id = ? AND media_filename IS NOT NULL
      ORDER BY timestamp_ms ASC
      LIMIT 3
    `).all(detail.id);
    for (const rm of rawMsgs) {
      const full = path.join(mediaDir, path.basename(rm.media_filename));
      if (fs.existsSync(full)) {
        try {
          imageParts.push({
            mimeType: rm.media_mimetype || 'image/jpeg',
            base64: fs.readFileSync(full).toString('base64')
          });
        } catch (_) {}
      }
    }

    const falasCliente = detail.messages
      .map((m, idx) => `${idx + 1}. [${m.type}] ${m.text}${m.mediaUrl ? ' (contém foto anexada)' : ''}`)
      .join('\n');

    const regrasAnteriores = db.prepare(`
      SELECT opinion, rating
      FROM claudio_training_conversations
      WHERE rating IS NOT NULL AND opinion IS NOT NULL AND TRIM(opinion) <> ''
      ORDER BY evaluated_at DESC
      LIMIT 8
    `).all();

    const systemPrompt = [
      'Você é um simulador de treinamento do agente de WhatsApp da farmácia Bela Farma Sul.',
      'Regras oficiais do agente (PROMPT-CLAUDIO):',
      promptClaudio,
      '',
      'Responda ESTRITAMENTE em JSON válido com este formato:',
      '{',
      '  "lacunasDetectadas": ["descrição curta se alguma fala do cliente dependia de pergunta anterior omitida"],',
      '  "turnos": [',
      '    { "cliente": "fala do cliente", "claudio": "melhor resposta do agente seguindo todas as regras (trava de estoque, emojis variados, direto)" }',
      '  ],',
      '  "acoesRecomendadas": ["ex.: consultar estoque", "lançar falta", "chamar humano para foto", "fechar pedido"]',
      '}'
    ].join('\n');

    const userPrompt = [
      `Conversa real anonimizada (${detail.clientHash}) — SOMENTE falas do cliente (respostas originais da farmácia foram removidas de propósito):`,
      falasCliente,
      '',
      `Catálogo real encontrado na Belinha para referência (NUNCA invente preço/estoque fora disso; se não aparecer, trate como falta ou confirmar com equipe):`,
      catalogo.length > 0 ? JSON.stringify(catalogo) : 'Nenhum item localizado automaticamente no cadastro.',
      regrasAnteriores.length > 0
        ? `\nOpiniões recentes do gestor (Edevaldo) para você respeitar:\n${regrasAnteriores.map(r => `- [${r.rating}] ${r.opinion}`).join('\n')}`
        : '',
      feedbackAdicional
        ? `\nCORREÇÃO ESPECÍFICA DO GESTOR PARA ESTA RE-SIMULAÇÃO (OBRIGATÓRIO APLICAR): ${feedbackAdicional}`
        : ''
    ].join('\n');

    const { text, model } = await callAI({ systemPrompt, userPrompt, imageParts });
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      const m = String(text || '').match(/\{[\s\S]*\}/);
      if (m) parsed = JSON.parse(m[0]);
    }
    if (!parsed || !Array.isArray(parsed.turnos)) {
      throw criarErro(502, 'A IA retornou uma resposta fora do formato esperado.');
    }

    const agora = nowFn().toISOString();
    db.prepare(`
      UPDATE claudio_training_conversations
      SET simulated_json = ?, simulated_at = ?, simulation_model = ?, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(parsed), agora, model || 'ai', agora, detail.id);

    return obterConversaDetalhe(detail.id);
  }

  async function simularLote(limit = 10) {
    const lim = Math.max(1, Math.min(20, Number(limit) || 10));
    const pendentes = db.prepare(`
      SELECT id
      FROM claudio_training_conversations
      WHERE simulated_json IS NULL
      ORDER BY has_media DESC, ended_at DESC
      LIMIT ?
    `).all(lim);

    const results = [];
    for (const row of pendentes) {
      try {
        await simularConversa(row.id);
        results.push({ id: row.id, ok: true });
      } catch (err) {
        results.push({ id: row.id, ok: false, error: err.message });
      }
    }
    return {
      processadas: results.length,
      sucesso: results.filter(r => r.ok).length,
      falhas: results.filter(r => !r.ok).length,
      resultados: results
    };
  }

  async function montarContextoConversa(id, { force = false } = {}) {
    const detail = obterConversaDetalhe(id);
    if (!detail) throw criarErro(404, 'Conversa de treinamento não encontrada.');
    if (!force && detail.contextPi) {
      return detail;
    }

    const imageParts = [];
    const rawMsgs = db.prepare(`
      SELECT media_filename, media_mimetype
      FROM claudio_training_messages
      WHERE conversation_id = ? AND media_filename IS NOT NULL
      ORDER BY timestamp_ms ASC
      LIMIT 1
    `).all(detail.id);
    for (const rm of rawMsgs) {
      const full = path.join(mediaDir, path.basename(rm.media_filename));
      if (fs.existsSync(full)) {
        try {
          imageParts.push({
            mimeType: rm.media_mimetype || 'image/jpeg',
            base64: fs.readFileSync(full).toString('base64')
          });
        } catch (_) {}
      }
    }

    const falasCliente = detail.messages
      .map((m, idx) => `${idx + 1}. [${m.type}] ${m.text}${m.mediaUrl ? ' (contém foto anexada)' : ''}`)
      .join('\n');

    const systemPrompt = [
      'Você analisa conversas incompletas do WhatsApp de uma farmácia onde APENAS as falas do cliente foram capturadas (as respostas antigas da farmácia foram omitidas de propósito).',
      'Sua tarefa é reconstruir o provável diálogo preenchendo as lacunas implícitas (sem inventar preço ou quantidade em estoque).',
      'Responda ESTRITAMENTE em JSON válido com este formato:',
      '{',
      '  "resumoSolicitacao": "resumo curto em 1 frase do que o cliente quer",',
      '  "intencaoPrincipal": "cotacao_preco | pedido_entrega | retirada | duvida_produto | foto_receita | outro",',
      '  "lacunasDetectadas": ["ex.: Farmácia provavelmente perguntou se seria entrega ou retirada antes do cliente passar o endereço"],',
      '  "conversaReconstruida": [',
      '    { "papel": "cliente", "texto": "fala do cliente" },',
      '    { "papel": "lacuna_inferida", "texto": "[Pergunta/resposta provável que faltava entre as falas]" }',
      '  ]',
      '}'
    ].join('\n');

    const userPrompt = [
      `Conversa anonimizada (${detail.clientHash}) — SOMENTE falas do cliente:`,
      falasCliente
    ].join('\n');

    const { text, model } = await callContextAI({ systemPrompt, userPrompt, imageParts });
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      const m = String(text || '').match(/\{[\s\S]*\}/);
      if (m) {
        try {
          parsed = JSON.parse(m[0]);
        } catch (_) {}
      }
    }
    if (!parsed || typeof parsed !== 'object') {
      throw criarErro(502, 'A IA local retornou um formato inválido ao montar a conversa.');
    }

    const lacunasDetectadas = Array.isArray(parsed.lacunasDetectadas)
      ? parsed.lacunasDetectadas.map(x => String(x || '').trim()).filter(Boolean)
      : [];

    let conversaReconstruida = Array.isArray(parsed.conversaReconstruida)
      ? parsed.conversaReconstruida
          .map(item => ({
            papel: item?.papel === 'lacuna_inferida' ? 'lacuna_inferida' : 'cliente',
            texto: String(item?.texto || '').trim()
          }))
          .filter(item => item.texto)
      : [];

    if (conversaReconstruida.length === 0) {
      conversaReconstruida = detail.messages
        .map(m => ({ papel: 'cliente', texto: m.text || '[Foto enviada]' }));
      for (const lac of lacunasDetectadas) {
        conversaReconstruida.push({ papel: 'lacuna_inferida', texto: lac });
      }
    }

    const allowedIntents = new Set(['cotacao_preco', 'pedido_entrega', 'retirada', 'duvida_produto', 'foto_receita', 'outro']);
    const rawIntent = String(parsed.intencaoPrincipal || '').trim();
    const intencaoPrincipal = allowedIntents.has(rawIntent) ? rawIntent : 'outro';

    const contextObj = {
      resumoSolicitacao: String(parsed.resumoSolicitacao || detail.preview || '').trim() || 'Solicitação do cliente capturada via WhatsApp.',
      intencaoPrincipal,
      lacunasDetectadas,
      conversaReconstruida
    };

    const agora = nowFn().toISOString();
    // Atualiza APENAS colunas de contexto do Pi — NUNCA sobrescreve simulated_json, simulation_model, rating ou opinion
    db.prepare(`
      UPDATE claudio_training_conversations
      SET context_json = ?, context_model = ?, context_generated_at = ?, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(contextObj), model || 'ollama:local', agora, agora, detail.id);

    return obterConversaDetalhe(detail.id);
  }

  async function montarContextoLote(limit = 5, { silentIfBusy = false } = {}) {
    if (piContextRunning) {
      if (silentIfBusy) {
        return { processadas: 0, sucesso: 0, falhas: 0, busy: true, resultados: [] };
      }
      throw criarErro(409, 'Já existe uma montagem de contexto pela IA do Raspberry Pi em andamento.');
    }

    piContextRunning = true;
    try {
      const lim = Math.max(1, Math.min(15, Number(limit) || 5));
      const pendentes = db.prepare(`
        SELECT id
        FROM claudio_training_conversations
        WHERE context_json IS NULL
        ORDER BY message_count DESC, has_media DESC, ended_at DESC
        LIMIT ?
      `).all(lim);

      const results = [];
      for (const row of pendentes) {
        try {
          await montarContextoConversa(row.id);
          results.push({ id: row.id, ok: true });
        } catch (err) {
          results.push({ id: row.id, ok: false, error: err.message });
        }
      }
      return {
        processadas: results.length,
        sucesso: results.filter(r => r.ok).length,
        falhas: results.filter(r => !r.ok).length,
        resultados: results
      };
    } finally {
      piContextRunning = false;
    }
  }

  function avaliarConversa(id, { rating, opinion = '', operador = 'Admin' } = {}) {
    const conv = db.prepare('SELECT id FROM claudio_training_conversations WHERE id = ?').get(String(id || '').trim());
    if (!conv) throw criarErro(404, 'Conversa não encontrada.');

    const r = String(rating || '').trim().toLowerCase();
    if (r !== 'positive' && r !== 'negative') {
      throw criarErro(400, 'Avaliação inválida. Use "positive" ou "negative".');
    }

    const op = String(opinion || '').trim().slice(0, 1500);
    const agora = nowFn().toISOString();

    db.prepare(`
      UPDATE claudio_training_conversations
      SET rating = ?, opinion = ?, evaluated_at = ?, evaluated_by = ?, updated_at = ?
      WHERE id = ?
    `).run(r, op, agora, String(operador || 'Admin').slice(0, 80), agora, conv.id);

    return obterConversaDetalhe(conv.id);
  }

  function consolidarRegras() {
    const avaliadas = db.prepare(`
      SELECT id, client_hash, rating, opinion, preview, simulated_json, evaluated_at
      FROM claudio_training_conversations
      WHERE rating IS NOT NULL
      ORDER BY evaluated_at DESC
      LIMIT 100
    `).all();

    const positivas = avaliadas.filter(a => a.rating === 'positive');
    const negativas = avaliadas.filter(a => a.rating === 'negative');

    const linhas = [
      `# Regras Consolidadas de Treinamento do Claudio (${nowFn().toISOString().slice(0, 10)})`,
      `Total avaliadas: ${avaliadas.length} (${positivas.length} positivas 👍 | ${negativas.length} negativas 👎)`,
      '',
      '## Correções obrigatórias (a partir das avaliações negativas 👎):',
      ...(negativas.filter(n => n.opinion).map(n => `- ${n.opinion}`) || []),
      negativas.filter(n => n.opinion).length === 0 ? '- Nenhuma correção negativa registrada ainda.' : '',
      '',
      '## Boas práticas confirmadas (a partir das avaliações positivas 👍):',
      ...(positivas.filter(p => p.opinion).map(p => `- ${p.opinion}`) || []),
      positivas.filter(p => p.opinion).length === 0 ? '- Padrões aprovados disponíveis nos exemplos positivos.' : ''
    ].filter(Boolean);

    const content = linhas.join('\n');
    const ruleId = `rule_${Date.now()}`;
    db.prepare(`
      INSERT INTO claudio_training_rules (id, title, content, source_count, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(ruleId, 'Consolidação de Avaliações', content, avaliadas.length, nowFn().toISOString());

    return {
      ruleId,
      sourceCount: avaliadas.length,
      positivas: positivas.length,
      negativas: negativas.length,
      markdown: content
    };
  }

  /**
   * GET /api/caju/treinamento (somente leitura, ZERO PII — usado pelo Caju para aprender!)
   */
  function obterResumoTreinamentoCaju() {
    const { stats } = listarConversas({ filter: 'todas', limit: 1 });
    const positivas = db.prepare(`
      SELECT id, client_hash, preview, opinion, simulated_json, evaluated_at
      FROM claudio_training_conversations
      WHERE rating = 'positive'
      ORDER BY evaluated_at DESC
      LIMIT 20
    `).all().map(r => {
      let turnos = [];
      try { turnos = JSON.parse(r.simulated_json || '{}').turnos || []; } catch (_) {}
      return {
        id: r.id,
        clienteAnonimo: r.client_hash,
        resumo: r.preview,
        opiniaoGestor: r.opinion || null,
        turnos: turnos.slice(0, 6),
        avaliadoEm: r.evaluated_at
      };
    });

    const negativas = db.prepare(`
      SELECT id, client_hash, preview, opinion, evaluated_at
      FROM claudio_training_conversations
      WHERE rating = 'negative'
      ORDER BY evaluated_at DESC
      LIMIT 30
    `).all().map(r => ({
      id: r.id,
      clienteAnonimo: r.client_hash,
      resumo: r.preview,
      correcaoObrigatoria: r.opinion || null,
      avaliadoEm: r.evaluated_at
    }));

    const ultimaRegra = db.prepare(`
      SELECT id, content, source_count, created_at
      FROM claudio_training_rules
      ORDER BY created_at DESC
      LIMIT 1
    `).get();

    return {
      geradoEm: nowFn().toISOString(),
      fonte: 'claudio_training_lab_sqlite',
      estatisticas: stats,
      regrasConsolidadas: ultimaRegra ? {
        id: ultimaRegra.id,
        markdown: ultimaRegra.content,
        baseAvaliacoes: ultimaRegra.source_count,
        geradoEm: ultimaRegra.created_at
      } : null,
      exemplosAprovados: positivas,
      correcoesReprovadas: negativas
    };
  }

  function listarPendentesParaClaudio({ limit = 10, incluirRefazer = true } = {}) {
    const lim = Math.max(1, Math.min(30, Number(limit) || 10));
    const whereClause = incluirRefazer
      ? "(simulation_model IS NULL OR simulation_model <> 'claudio-caju') OR (rating = 'negative' AND (simulated_at IS NULL OR evaluated_at > simulated_at))"
      : "(simulation_model IS NULL OR simulation_model <> 'claudio-caju')";

    const rows = db.prepare(`
      SELECT *
      FROM claudio_training_conversations
      WHERE ${whereClause}
      ORDER BY
        CASE WHEN rating = 'negative' AND (simulated_at IS NULL OR evaluated_at > simulated_at) THEN 0 ELSE 1 END ASC,
        has_media DESC,
        ended_at DESC
      LIMIT ?
    `).all(lim);

    const resumoFila = db.prepare(`
      SELECT
        COUNT(*) AS totalConversas,
        SUM(CASE WHEN simulation_model = 'claudio-caju' THEN 1 ELSE 0 END) AS respondidasClaudio,
        SUM(CASE WHEN (simulation_model IS NULL OR simulation_model <> 'claudio-caju') THEN 1 ELSE 0 END) AS aguardandoPrimeiraResposta,
        SUM(CASE WHEN rating = 'negative' AND (simulated_at IS NULL OR evaluated_at > simulated_at) THEN 1 ELSE 0 END) AS aguardandoRefazer,
        SUM(CASE WHEN context_json IS NOT NULL THEN 1 ELSE 0 END) AS comContextoPi
      FROM claudio_training_conversations
    `).get();

    const stmtMsgs = db.prepare(`
      SELECT id, msg_type, text, media_filename, media_mimetype, timestamp_ms
      FROM claudio_training_messages
      WHERE conversation_id = ?
      ORDER BY timestamp_ms ASC
    `);

    const pendentes = rows.map(r => {
      const msgs = stmtMsgs.all(r.id);
      const precisaRefazer = r.rating === 'negative' && (!r.simulated_at || (r.evaluated_at && r.evaluated_at > r.simulated_at));
      let parsedContext = null;
      try {
        if (r.context_json) parsedContext = JSON.parse(r.context_json);
      } catch (_) {}
      return {
        conversationId: r.id,
        clientHash: r.client_hash,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        messageCount: r.message_count,
        hasMedia: Boolean(r.has_media),
        preview: r.preview,
        precisaRefazer,
        opiniaoAnteriorGestor: precisaRefazer ? (r.opinion || '') : null,
        contextoMontadoPi: parsedContext ? {
          ...parsedContext,
          model: r.context_model || null,
          generatedAt: r.context_generated_at || null
        } : null,
        messages: msgs.map(m => ({
          id: m.id,
          type: m.msg_type,
          text: m.text,
          mediaUrl: m.media_filename ? `/api/caju/treinamento/media/${encodeURIComponent(m.media_filename)}` : null,
          mediaMimetype: m.media_mimetype || null,
          timestamp: new Date(m.timestamp_ms).toISOString()
        }))
      };
    });

    return {
      modo: 'SANDBOX_SEM_ENVIO_WHATSAPP',
      whatsappRealEnviado: false,
      resumoFila: {
        totalConversas: Number(resumoFila?.totalConversas || 0),
        respondidasClaudio: Number(resumoFila?.respondidasClaudio || 0),
        aguardandoPrimeiraResposta: Number(resumoFila?.aguardandoPrimeiraResposta || 0),
        aguardandoRefazer: Number(resumoFila?.aguardandoRefazer || 0),
        comContextoPi: Number(resumoFila?.comContextoPi || 0)
      },
      pendentes
    };
  }

  function registrarRespostaClaudioSandbox(payload = {}) {
    const convId = String(payload.conversationId || payload.id || '').trim();
    if (!convId) {
      throw criarErro(400, 'conversationId é obrigatório.');
    }

    const conv = db.prepare('SELECT * FROM claudio_training_conversations WHERE id = ?').get(convId);
    if (!conv) {
      throw criarErro(404, 'Conversa de treinamento não encontrada.');
    }

    let turnos = [];
    if (Array.isArray(payload.turnos) && payload.turnos.length > 0) {
      turnos = payload.turnos
        .map(t => ({
          cliente: String(t?.cliente || '').trim(),
          claudio: String(t?.claudio || t?.resposta || '').trim()
        }))
        .filter(t => t.claudio);
    } else if (typeof payload.resposta === 'string' && payload.resposta.trim()) {
      const msgs = db.prepare(`
        SELECT text
        FROM claudio_training_messages
        WHERE conversation_id = ?
        ORDER BY timestamp_ms ASC
      `).all(convId);
      const falaResumo = msgs.map(m => String(m.text || '').trim()).filter(Boolean).join(' / ') || '[Foto enviada pelo cliente]';
      turnos = [{
        cliente: falaResumo,
        claudio: payload.resposta.trim()
      }];
    }

    if (turnos.length === 0) {
      throw criarErro(400, 'Envie "turnos" (array com cliente/claudio) ou "resposta" (texto do Claudio).');
    }

    const simulationObj = {
      modo: 'SANDBOX_SEM_ENVIO_WHATSAPP',
      lacunasDetectadas: Array.isArray(payload.lacunasDetectadas)
        ? payload.lacunasDetectadas.map(x => String(x || '').trim()).filter(Boolean)
        : [],
      turnos,
      acoesRecomendadas: Array.isArray(payload.acoesRecomendadas)
        ? payload.acoesRecomendadas.map(x => String(x || '').trim()).filter(Boolean)
        : []
    };
    const obs = String(payload.observacaoClaudio || '').trim();
    if (obs) simulationObj.observacaoClaudio = obs;

    const agora = nowFn().toISOString();
    db.prepare(`
      UPDATE claudio_training_conversations
      SET simulated_json = ?, simulated_at = ?, simulation_model = 'claudio-caju', updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(simulationObj), agora, agora, convId);

    return {
      conversationId: convId,
      clientHash: conv.client_hash,
      simulationModel: 'claudio-caju',
      simulatedAt: agora,
      modo: 'SANDBOX_SEM_ENVIO_WHATSAPP',
      whatsappRealEnviado: false,
      conversa: obterConversaDetalhe(convId)
    };
  }

  function resolveSafeMediaPath(filename) {
    const clean = path.basename(String(filename || ''));
    if (!clean || clean.includes('..') || !/^img_[a-zA-Z0-9_]+\.(jpg|jpeg|png|webp)$/.test(clean)) {
      return null;
    }
    const full = path.join(mediaDir, clean);
    return fs.existsSync(full) ? full : null;
  }

  return {
    ingestBaileysMessages,
    importarExistentesSqlite,
    listarConversas,
    obterConversaDetalhe,
    simularConversa,
    simularLote,
    montarContextoConversa,
    montarContextoLote,
    avaliarConversa,
    consolidarRegras,
    obterResumoTreinamentoCaju,
    listarPendentesParaClaudio,
    registrarRespostaClaudioSandbox,
    resolveSafeMediaPath
  };
}

module.exports = {
  createClaudioTrainingService,
  ensureTrainingSchema,
  hashAnonClient,
  maskPiiInText,
  isTrivialConversation
};
