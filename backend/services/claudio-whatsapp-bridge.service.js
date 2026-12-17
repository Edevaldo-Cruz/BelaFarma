/**
 * backend/services/claudio-whatsapp-bridge.service.js
 *
 * Ponte 24/7 entre o WhatsApp Secundário (Baileys no servidor 192.168.1.70)
 * e o Caju (que atua como cérebro do agente "Claudio"):
 * - Recebe mensagens (texto, ephemeral/viewOnce, legenda e áudio com transcrição automática)
 * - Preserva remoteJid exato (@s.whatsapp.net ou @lid) eliminando falhas de entrega
 * - Aplica trava de Whitelist em ENTRADA e SAÍDA (fail-closed: whitelistOnly=true por padrão)
 * - Expõe inbox/outbox persistidos em SQLite com idempotência por clientMessageId
 */

const crypto = require('crypto');
const { EventEmitter } = require('events');

const CONFIG_KEY = 'claudio_whatsapp_bridge_config';
const inboxEvents = new EventEmitter();
inboxEvents.setMaxListeners(50);

const DEFAULT_CONFIG = {
  enabled: true,
  whitelistOnly: true,
  whitelist: [], // lista de números (ex.: ["5532988634755"]) ou JIDs @lid autorizados
  transcribeAudio: true
};

function criarErro(statusCode, mensagem) {
  const err = new Error(mensagem);
  err.statusCode = statusCode;
  return err;
}

function onlyDigits(s) {
  return String(s || '').replace(/\D/g, '');
}

function maskPhone(s) {
  const str = String(s || '');
  return str.replace(/\d(?=\d{4})/g, '*');
}

/**
 * Gera variantes equivalentes de um telefone brasileiro (com/sem 55, com/sem 9º dígito)
 * para evitar falso negativo na whitelist.
 */
function phoneVariants(raw) {
  const trimmed = String(raw || '').trim();
  const out = new Set();
  if (!trimmed) return out;
  if (trimmed.includes('@lid')) {
    out.add(trimmed.toLowerCase());
  }
  const digits = onlyDigits(trimmed.split('@')[0]);
  if (!digits) return out;
  out.add(digits);

  let sem55 = digits;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
    sem55 = digits.slice(2);
    out.add(sem55);
  }
  if (sem55.length === 10 || sem55.length === 11) {
    out.add(`55${sem55}`);
    if (sem55.length === 11 && sem55[2] === '9') {
      const sem9 = `${sem55.slice(0, 2)}${sem55.slice(3)}`;
      out.add(sem9);
      out.add(`55${sem9}`);
    } else if (sem55.length === 10) {
      const com9 = `${sem55.slice(0, 2)}9${sem55.slice(2)}`;
      out.add(com9);
      out.add(`55${com9}`);
    }
  }
  return out;
}

function isWhitelisted(candidates = [], whitelist = []) {
  if (!Array.isArray(whitelist) || whitelist.length === 0) return false;
  const allowedSet = new Set();
  for (const w of whitelist) {
    for (const v of phoneVariants(w)) allowedSet.add(v);
  }
  for (const c of candidates) {
    if (!c) continue;
    for (const v of phoneVariants(c)) {
      if (allowedSet.has(v)) return true;
    }
  }
  return false;
}

/**
 * Desembrulha mensagens ephemeral/viewOnce/deviceSent/documentWithCaption recursivamente.
 */
function unwrapMessage(message) {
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

function extractPayloadInfo(msg) {
  const m = unwrapMessage(msg?.message);
  if (m.conversation) {
    return { tipo: 'texto', texto: String(m.conversation).trim(), hasAudio: false, hasImage: false };
  }
  if (m.extendedTextMessage?.text) {
    return { tipo: 'texto', texto: String(m.extendedTextMessage.text).trim(), hasAudio: false, hasImage: false };
  }
  if (m.audioMessage) {
    return {
      tipo: 'audio',
      texto: '',
      hasAudio: true,
      hasImage: false,
      mimetype: m.audioMessage.mimetype || 'audio/ogg; codecs=opus',
      seconds: Number(m.audioMessage.seconds || 0)
    };
  }
  if (m.imageMessage) {
    return {
      tipo: 'imagem',
      texto: String(m.imageMessage.caption || '').trim(),
      hasAudio: false,
      hasImage: true,
      mimetype: m.imageMessage.mimetype || 'image/jpeg'
    };
  }
  if (m.videoMessage) {
    return {
      tipo: 'video',
      texto: String(m.videoMessage.caption || '').trim(),
      hasAudio: false,
      hasImage: false
    };
  }
  if (m.documentMessage) {
    return {
      tipo: 'documento',
      texto: String(m.documentMessage.caption || m.documentMessage.fileName || '').trim(),
      hasAudio: false,
      hasImage: false
    };
  }
  const keys = Object.keys(m).filter(k => k !== 'senderKeyDistributionMessage' && k !== 'messageContextInfo');
  return {
    tipo: keys[0] || 'desconhecido',
    texto: '',
    hasAudio: false,
    hasImage: false
  };
}

/**
 * Transcreve buffer de áudio usando OpenAI Whisper (prioritário se OPENAI_API_KEY)
 * ou Gemini (fallback se GEMINI_API_KEY). Retorna { texto, provedor } ou { texto: null, erro }.
 */
async function defaultTranscribeAudio(buffer, mimetype = 'audio/ogg') {
  if (!buffer || buffer.length === 0) {
    return { texto: null, provedor: null, erro: 'Áudio vazio' };
  }

  const openaiKey = String(process.env.OPENAI_API_KEY || '').trim();
  if (openaiKey) {
    try {
      const cleanMime = String(mimetype || 'audio/ogg').split(';')[0].trim() || 'audio/ogg';
      const ext = cleanMime.includes('mp4') ? 'm4a' : cleanMime.includes('mpeg') ? 'mp3' : 'ogg';
      const form = new FormData();
      form.append('file', new Blob([buffer], { type: cleanMime }), `audio.${ext}`);
      form.append('model', 'whisper-1');
      form.append('language', 'pt');

      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${openaiKey}` },
        body: form
      });
      if (res.ok) {
        const json = await res.json();
        const texto = String(json?.text || '').trim();
        if (texto) return { texto, provedor: 'openai_whisper', erro: null };
      }
    } catch (err) {
      console.warn('[ClaudioBridge] Falha no Whisper OpenAI:', err.message);
    }
  }

  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (geminiKey) {
    try {
      const cleanMime = String(mimetype || 'audio/ogg').split(';')[0].trim() || 'audio/ogg';
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(geminiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: 'Transcreva fielmente este áudio em português do Brasil. Retorne apenas a transcrição, sem comentários.' },
                { inline_data: { mime_type: cleanMime, data: buffer.toString('base64') } }
              ]
            }]
          })
        }
      );
      if (res.ok) {
        const json = await res.json();
        const texto = String(json?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
        if (texto) return { texto, provedor: 'gemini_audio', erro: null };
      }
    } catch (err) {
      console.warn('[ClaudioBridge] Falha na transcrição Gemini:', err.message);
    }
  }

  return { texto: null, provedor: null, erro: 'Nenhum provedor de transcrição disponível' };
}

function ensureBridgeSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS claudio_whatsapp_inbox (
      id TEXT PRIMARY KEY,
      whatsapp_msg_id TEXT UNIQUE NOT NULL,
      remote_jid TEXT NOT NULL,
      sender_phone TEXT,
      push_name TEXT,
      tipo TEXT NOT NULL DEFAULT 'texto',
      texto TEXT NOT NULL DEFAULT '',
      audio_transcrito TEXT,
      transcricao_provedor TEXT,
      status TEXT NOT NULL DEFAULT 'novo',
      recebido_em TEXT NOT NULL,
      respondido_em TEXT
    );

    CREATE TABLE IF NOT EXISTS claudio_whatsapp_outbox (
      id TEXT PRIMARY KEY,
      client_message_id TEXT UNIQUE,
      reply_to_id TEXT,
      to_jid TEXT NOT NULL,
      to_phone TEXT,
      texto TEXT NOT NULL DEFAULT '',
      image_url TEXT,
      status TEXT NOT NULL DEFAULT 'enviado',
      fallback_texto INTEGER NOT NULL DEFAULT 0,
      whatsapp_msg_id TEXT,
      erro TEXT,
      enviado_em TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_claudio_wa_inbox_status ON claudio_whatsapp_inbox(status, recebido_em ASC);
    CREATE INDEX IF NOT EXISTS idx_claudio_wa_outbox_enviado ON claudio_whatsapp_outbox(enviado_em DESC);
  `);
}

function createClaudioWhatsappBridgeService(db, deps = {}) {
  const nowFn = deps.now || (() => new Date());
  const transcribeAudioFn = deps.transcribeAudio || defaultTranscribeAudio;
  const getBaileys = deps.getBaileys || (() => require('../baileys-secondary-service.js'));

  ensureBridgeSchema(db);

  function getConfig() {
    let cfg = { ...DEFAULT_CONFIG, whitelist: [] };
    if (!db) return cfg;
    try {
      const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(CONFIG_KEY);
      if (row?.value) {
        const parsed = JSON.parse(row.value);
        cfg = {
          enabled: parsed.enabled !== undefined ? Boolean(parsed.enabled) : DEFAULT_CONFIG.enabled,
          whitelistOnly: parsed.whitelistOnly !== undefined ? Boolean(parsed.whitelistOnly) : DEFAULT_CONFIG.whitelistOnly,
          whitelist: Array.isArray(parsed.whitelist) ? parsed.whitelist.map(x => String(x).trim()).filter(Boolean) : [],
          transcribeAudio: parsed.transcribeAudio !== undefined ? Boolean(parsed.transcribeAudio) : DEFAULT_CONFIG.transcribeAudio
        };
      }
    } catch (_) {}
    return cfg;
  }

  function saveConfig(partial = {}) {
    if (!db) throw criarErro(500, 'Banco de dados indisponível.');
    const atual = getConfig();
    const nextWhitelist = Array.isArray(partial.whitelist)
      ? Array.from(new Set(
          partial.whitelist
            .map(x => String(x || '').trim())
            .filter(x => x.includes('@lid') || onlyDigits(x).length >= 8)
            .slice(0, 100)
        ))
      : atual.whitelist;

    const next = {
      enabled: partial.enabled !== undefined ? Boolean(partial.enabled) : atual.enabled,
      whitelistOnly: partial.whitelistOnly !== undefined ? Boolean(partial.whitelistOnly) : atual.whitelistOnly,
      whitelist: nextWhitelist,
      transcribeAudio: partial.transcribeAudio !== undefined ? Boolean(partial.transcribeAudio) : atual.transcribeAudio
    };

    db.prepare(`
      INSERT INTO system_settings (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(CONFIG_KEY, JSON.stringify(next));

    return next;
  }

  /**
   * Chamado pelo baileys-secondary-service.js ao receber messages.upsert.
   * Retorna { captured: boolean, id?: string, reason?: string }.
   */
  async function handleIncomingMessage(msg, { type = 'notify', downloadMediaMessage = null } = {}) {
    const cfg = getConfig();
    if (!cfg.enabled) return { captured: false, reason: 'bridge_disabled' };

    if (type !== 'notify' && type !== 'append') {
      return { captured: false, reason: 'ignored_type' };
    }
    if (type === 'append') {
      const ts = Number(msg?.messageTimestamp || 0) * 1000;
      if (!ts || Date.now() - ts > 10 * 60 * 1000) {
        return { captured: false, reason: 'old_append' };
      }
    }
    if (!msg?.message || !msg?.key) return { captured: false, reason: 'empty_msg' };
    if (msg.key.fromMe) return { captured: false, reason: 'from_me' };

    const remoteJid = String(msg.key.remoteJid || '').trim();
    if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us') || remoteJid.endsWith('@newsletter')) {
      return { captured: false, reason: 'non_direct_chat' };
    }
    if (!remoteJid.endsWith('@s.whatsapp.net') && !remoteJid.endsWith('@lid')) {
      return { captured: false, reason: 'unsupported_jid' };
    }
    if (msg.message.protocolMessage) return { captured: false, reason: 'protocol_msg' };

    const altJid = String(msg.key.remoteJidAlt || msg.key.senderPn || '').trim();
    const senderPhone = onlyDigits((altJid || remoteJid).split('@')[0]) || null;

    if (cfg.whitelistOnly) {
      const ok = isWhitelisted([remoteJid, altJid, senderPhone], cfg.whitelist);
      if (!ok) {
        return { captured: false, reason: 'not_whitelisted' };
      }
    }

    const whatsappMsgId = String(msg.key.id || '').trim();
    if (!whatsappMsgId) return { captured: false, reason: 'no_msg_id' };

    // Deduplicação por whatsapp_msg_id
    const dup = db.prepare('SELECT id FROM claudio_whatsapp_inbox WHERE whatsapp_msg_id = ?').get(whatsappMsgId);
    if (dup) {
      return { captured: true, duplicate: true, id: dup.id };
    }

    const info = extractPayloadInfo(msg);
    let textoFinal = info.texto;
    let audioTranscrito = null;
    let transcricaoProvedor = null;

    if (info.hasAudio && cfg.transcribeAudio && typeof downloadMediaMessage === 'function') {
      try {
        const buffer = await downloadMediaMessage(msg, 'buffer', {});
        const tr = await transcribeAudioFn(buffer, info.mimetype);
        if (tr?.texto) {
          audioTranscrito = tr.texto;
          transcricaoProvedor = tr.provedor || 'ai';
          textoFinal = tr.texto;
        }
      } catch (err) {
        console.warn('[ClaudioBridge] Falha ao baixar/transcrever áudio:', err.message);
      }
    }

    if (!textoFinal) {
      if (info.hasAudio) textoFinal = '[áudio recebido sem transcrição]';
      else if (info.hasImage) textoFinal = '[imagem recebida sem legenda]';
      else textoFinal = `[mensagem sem texto: ${info.tipo}]`;
    }

    const id = `in_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const recebidoEm = msg.messageTimestamp
      ? new Date(Number(msg.messageTimestamp) * 1000).toISOString()
      : nowFn().toISOString();

    db.prepare(`
      INSERT INTO claudio_whatsapp_inbox (
        id, whatsapp_msg_id, remote_jid, sender_phone, push_name,
        tipo, texto, audio_transcrito, transcricao_provedor,
        status, recebido_em
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'novo', ?)
    `).run(
      id,
      whatsappMsgId,
      remoteJid,
      senderPhone,
      String(msg.pushName || '').trim().slice(0, 80) || null,
      info.tipo,
      textoFinal.slice(0, 4000),
      audioTranscrito ? audioTranscrito.slice(0, 4000) : null,
      transcricaoProvedor,
      recebidoEm
    );

    console.log(`[ClaudioBridge] 📥 Mensagem capturada (${info.tipo}) de ${maskPhone(senderPhone || remoteJid)} -> id=${id}`);
    inboxEvents.emit('new_message', { id });
    return { captured: true, duplicate: false, id };
  }

  function obterStatus() {
    const cfg = getConfig();
    let wa = { connected: false, connecting: false, hasQR: false, error: null };
    try {
      const b = getBaileys();
      if (b && typeof b.getStatus === 'function') {
        const s = b.getStatus();
        wa = {
          connected: Boolean(s.connected),
          connecting: Boolean(s.connecting),
          hasQR: Boolean(s.hasQR),
          error: s.error || null
        };
      }
    } catch (_) {}

    const counts = db ? db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'novo' THEN 1 ELSE 0 END) AS pendentes,
        COUNT(*) AS total
      FROM claudio_whatsapp_inbox
    `).get() : { pendentes: 0, total: 0 };

    return {
      geradoEm: nowFn().toISOString(),
      fonte: 'belinha_baileys_secondary_bridge',
      ponteAtiva: cfg.enabled,
      modoWhitelist: cfg.whitelistOnly,
      qtdWhitelist: cfg.whitelist.length,
      transcreverAudio: cfg.transcribeAudio,
      whatsappConectado: wa.connected,
      whatsappConectando: wa.connecting,
      whatsappErro: wa.error,
      mensagensPendentes: Number(counts?.pendentes || 0),
      totalRecebidas: Number(counts?.total || 0)
    };
  }

  function listarInbox({ status = 'novo', limit = 30 } = {}) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));
    const st = String(status || 'novo').trim().toLowerCase();

    let where = '1=1';
    const params = [];
    if (st === 'novo' || st === 'respondido') {
      where = 'status = ?';
      params.push(st);
    }

    const rows = db.prepare(`
      SELECT id, whatsapp_msg_id, remote_jid, sender_phone, push_name, tipo, texto,
             audio_transcrito, transcricao_provedor, status, recebido_em, respondido_em
      FROM claudio_whatsapp_inbox
      WHERE ${where}
      ORDER BY recebido_em ASC
      LIMIT ?
    `).all(...params, lim);

    return {
      geradoEm: nowFn().toISOString(),
      fonte: 'belinha_baileys_secondary_bridge',
      total: rows.length,
      mensagens: rows.map(r => ({
        id: r.id,
        whatsappMsgId: r.whatsapp_msg_id,
        replyJid: r.remote_jid,
        telefoneFinal: r.sender_phone ? String(r.sender_phone).slice(-4) : null,
        pushName: r.push_name,
        tipo: r.tipo,
        texto: r.texto,
        audioTranscrito: r.audio_transcrito,
        transcricaoProvedor: r.transcricao_provedor,
        status: r.status,
        recebidoEm: r.recebido_em,
        respondidoEm: r.respondido_em
      }))
    };
  }

  /**
   * POST /api/caju/whatsapp/outbox
   * Envia resposta pronta (texto e/ou imageUrl https) pelo Baileys Secundário.
   * Valida whitelist antes de enviar (fail-closed) e preserva @lid/@s.whatsapp.net.
   */
  async function enviarOutbox(body = {}) {
    if (!body || typeof body !== 'object') {
      throw criarErro(400, 'Corpo JSON obrigatório.');
    }

    const cfg = getConfig();
    if (!cfg.enabled) {
      throw criarErro(503, 'Ponte WhatsApp do Claudio está desativada nas Configurações da Belinha.');
    }

    const clientMessageId = body.clientMessageId ? String(body.clientMessageId).trim().slice(0, 120) : null;
    if (clientMessageId) {
      const dup = db.prepare(`
        SELECT id, status, whatsapp_msg_id, fallback_texto, enviado_em
        FROM claudio_whatsapp_outbox
        WHERE client_message_id = ?
        LIMIT 1
      `).get(clientMessageId);
      if (dup) {
        return {
          outboxId: dup.id,
          duplicado: true,
          sent: dup.status === 'enviado',
          whatsappMessageId: dup.whatsapp_msg_id || null,
          fallbackTexto: Boolean(dup.fallback_texto),
          enviadoEm: dup.enviado_em
        };
      }
    }

    const replyToId = body.replyToId ? String(body.replyToId).trim() : null;
    let inboxRow = null;
    if (replyToId) {
      inboxRow = db.prepare('SELECT * FROM claudio_whatsapp_inbox WHERE id = ?').get(replyToId);
    }

    const rawTo = String(body.replyJid || body.to || inboxRow?.remote_jid || '').trim();
    if (!rawTo) {
      throw criarErro(400, 'Informe "replyJid", "to" ou "replyToId" válido.');
    }

    let toJid = rawTo;
    if (!toJid.includes('@')) {
      const digits = onlyDigits(toJid);
      if (digits.length < 8) {
        throw criarErro(400, 'Destino "to" inválido.');
      }
      toJid = `${digits}@s.whatsapp.net`;
    }
    if (toJid.endsWith('@g.us') || toJid.endsWith('@newsletter') || toJid === 'status@broadcast') {
      throw criarErro(403, 'Envio para grupos, status ou canais é bloqueado na ponte do Claudio.');
    }

    const toPhone = inboxRow?.sender_phone || onlyDigits(toJid.split('@')[0]) || null;

    if (cfg.whitelistOnly) {
      const ok = isWhitelisted([toJid, rawTo, toPhone, inboxRow?.remote_jid], cfg.whitelist);
      if (!ok) {
        throw criarErro(403, 'Destino bloqueado pela trava de Whitelist do piloto.');
      }
    }

    const texto = String(body.text || body.texto || '').trim().slice(0, 4000);
    let imageUrl = null;
    if (body.imageUrl) {
      try {
        const u = new URL(String(body.imageUrl).trim());
        if (u.protocol !== 'https:') {
          throw criarErro(400, 'imageUrl deve usar protocolo https://.');
        }
        imageUrl = u.toString();
      } catch (e) {
        if (e.statusCode) throw e;
        throw criarErro(400, 'imageUrl inválida.');
      }
    }

    if (!texto && !imageUrl) {
      throw criarErro(400, 'Informe "text" e/ou "imageUrl".');
    }

    const baileys = getBaileys();
    if (!baileys || typeof baileys.sendDirectText !== 'function') {
      throw criarErro(503, 'Serviço Baileys Secundário indisponível.');
    }

    let sentRes = null;
    let fallbackTexto = false;
    if (imageUrl && typeof baileys.sendDirectImageUrl === 'function') {
      try {
        sentRes = await baileys.sendDirectImageUrl(toJid, imageUrl, texto);
      } catch (imgErr) {
        console.warn('[ClaudioBridge] Falha ao enviar imagem, aplicando fallback para texto:', imgErr.message);
        if (!texto) throw criarErro(502, `Falha ao enviar imagem no WhatsApp: ${imgErr.message}`);
        sentRes = await baileys.sendDirectText(toJid, texto);
        fallbackTexto = true;
      }
    } else {
      sentRes = await baileys.sendDirectText(toJid, texto);
    }

    const outboxId = `out_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const enviadoEm = nowFn().toISOString();
    const waMsgId = sentRes?.messageId || null;

    db.prepare(`
      INSERT INTO claudio_whatsapp_outbox (
        id, client_message_id, reply_to_id, to_jid, to_phone,
        texto, image_url, status, fallback_texto, whatsapp_msg_id, enviado_em
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'enviado', ?, ?, ?)
    `).run(
      outboxId,
      clientMessageId,
      replyToId,
      toJid,
      toPhone,
      texto,
      imageUrl,
      fallbackTexto ? 1 : 0,
      waMsgId,
      enviadoEm
    );

    if (replyToId) {
      db.prepare(`
        UPDATE claudio_whatsapp_inbox
        SET status = 'respondido', respondido_em = ?
        WHERE id = ?
      `).run(enviadoEm, replyToId);
    }

    console.log(`[ClaudioBridge] 📤 Resposta enviada para ${maskPhone(toPhone || toJid)} (outbox=${outboxId})`);

    return {
      outboxId,
      duplicado: false,
      sent: true,
      whatsappMessageId: waMsgId,
      fallbackTexto,
      enviadoEm
    };
  }

  /**
   * Visão administrativa (Belinha Settings) das últimas mensagens da ponte
   */
  function listarHistoricoAdmin(limit = 40) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 40));
    const inbox = db.prepare(`
      SELECT id, remote_jid, sender_phone, push_name, tipo, texto, audio_transcrito, status, recebido_em
      FROM claudio_whatsapp_inbox
      ORDER BY recebido_em DESC
      LIMIT ?
    `).all(lim);

    const outbox = db.prepare(`
      SELECT id, reply_to_id, to_jid, to_phone, texto, image_url, status, fallback_texto, enviado_em
      FROM claudio_whatsapp_outbox
      ORDER BY enviado_em DESC
      LIMIT ?
    `).all(lim);

    return { inbox, outbox };
  }

  /**
   * Suporte a long-polling (waitMs até 25000ms) para reduzir latência do Caju para < 1s.
   */
  async function aguardarNovasMensagens({ status = 'novo', limit = 30, waitMs = 0 } = {}) {
    const inicial = listarInbox({ status, limit });
    const wait = Math.max(0, Math.min(25000, Number(waitMs) || 0));
    if (inicial.total > 0 || wait === 0 || String(status || 'novo').toLowerCase() !== 'novo') {
      return inicial;
    }

    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        inboxEvents.off('new_message', onNew);
        resolve();
      };
      const onNew = () => done();
      const timer = setTimeout(done, wait);
      inboxEvents.on('new_message', onNew);
    });

    return listarInbox({ status, limit });
  }

  return {
    getConfig,
    saveConfig,
    handleIncomingMessage,
    obterStatus,
    listarInbox,
    aguardarNovasMensagens,
    enviarOutbox,
    listarHistoricoAdmin
  };
}

module.exports = {
  createClaudioWhatsappBridgeService,
  ensureBridgeSchema,
  phoneVariants,
  isWhitelisted,
  unwrapMessage,
  extractPayloadInfo
};
