// Robô WhatsApp — PILOTO (farmácia BelaFarma)
// ---------------------------------------------------------------
// Este robô NÃO escreve respostas. Ele é só transporte:
//   - recebe mensagens de clientes no WhatsApp e as coloca em queue.jsonl
//   - lê respostas prontas em outbox.jsonl (escritas pelo Caju) e as envia
//   - guarda o histórico de cada conversa em history/<numero>.jsonl
//
// NUNCA envie mensagens que não tenham vindo de outbox.jsonl.
// Arquivos em ./auth/ são credenciais sensíveis: nunca os copie,
// imprima ou compartilhe.
//
// Uso:  node bot.js
//       PAIRING_NUMBER=55DDDNUMERO node bot.js   (código de 8 dígitos em vez do QR)
// Vincular por QR: escanear o QR com o WhatsApp do celular
//           (Aparelhos conectados > Conectar um aparelho).
// Vincular por código: digitar o código de 8 dígitos no celular, em
//           Aparelhos conectados > Conectar com número de telefone.

const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const pino = require('pino');
const { HttpsProxyAgent } = require('https-proxy-agent');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const BASE_DIR = __dirname;
const AUTH_DIR = path.join(BASE_DIR, 'auth');
const QUEUE_FILE = path.join(BASE_DIR, 'queue.jsonl');
const OUTBOX_FILE = path.join(BASE_DIR, 'outbox.jsonl');
const HISTORY_DIR = path.join(BASE_DIR, 'history');
const QR_FILE = path.join(BASE_DIR, 'qr.png');

const log = pino({ level: 'info' });

function ensureFiles() {
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  for (const f of [QUEUE_FILE, OUTBOX_FILE]) {
    if (!fs.existsSync(f)) fs.writeFileSync(f, '', 'utf8');
  }
}

function appendJsonl(file, obj) {
  fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function jidToNumber(jid) {
  return String(jid || '').replace('@s.whatsapp.net', '').replace('@lid', '');
}

function numberToJid(to) {
  const v = String(to || '').trim();
  if (v.includes('@')) return v;
  return v.replace(/\D/g, '') + '@s.whatsapp.net';
}

function historyFileFor(number) {
  return path.join(HISTORY_DIR, `${number}.jsonl`);
}

function extractText(msg) {
  // Desembrulha mensagens temporárias/viewOnce/deviceSent, que trazem o
  // conteúdo real dentro de .message aninhado (sem isso o texto some).
  let m = msg.message || {};
  for (let i = 0; i < 5; i++) {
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
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage && m.extendedTextMessage.text) {
    return m.extendedTextMessage.text;
  }
  if (m.imageMessage && m.imageMessage.caption) return m.imageMessage.caption;
  if (m.videoMessage && m.videoMessage.caption) return m.videoMessage.caption;
  // Sem texto: registra o tipo para o Caju decidir o que fazer.
  const keys = Object.keys(m).filter((k) => k !== 'senderKeyDistributionMessage');
  const tipo = keys[0] || 'desconhecido';
  return `[mensagem sem texto: ${tipo}]`;
}

async function printQr(qr) {
  try {
    const term = await QRCode.toString(qr, { type: 'terminal', small: true });
    console.log('\n===== ESCANEIE O QR CODE COM O WHATSAPP =====');
    console.log(term);
    console.log('Ou abra o arquivo qr.png neste diretório.');
    console.log('WhatsApp > Aparelhos conectados > Conectar um aparelho\n');
  } catch (e) {
    console.log('[QR] não foi possível exibir no terminal:', e.message);
  }
  try {
    await QRCode.toFile(QR_FILE, qr, { width: 400 });
    console.log('[QR] qr.png atualizado em', QR_FILE);
  } catch (e) {
    console.log('[QR] não foi possível salvar qr.png:', e.message);
  }
}

let sock = null;
let connected = false;

async function processOutbox() {
  if (!sock || !connected) return;
  let lines;
  try {
    lines = readJsonl(OUTBOX_FILE);
  } catch (e) {
    log.error({ err: e }, 'não foi possível ler outbox.jsonl');
    return;
  }
  let changed = false;
  for (const line of lines) {
    if (!line || line.status !== 'pronto') continue;
    if (!line.to || (!line.text && !line.imageUrl)) {
      log.warn({ line }, 'linha do outbox sem "to" e sem "text"/"imageUrl"; ignorada');
      continue;
    }
    // Foto de produto (catálogo NAPP): só URL https vinda da API da Belinha.
    let imageUrl = null;
    if (line.imageUrl) {
      try {
        const u = new URL(line.imageUrl);
        if (u.protocol === 'https:') imageUrl = u.toString();
      } catch (_) { /* URL inválida: cai para texto */ }
      if (!imageUrl) log.warn({ to: line.to }, 'imageUrl inválida ou não-https; enviando só texto');
    }
    const toJid = numberToJid(line.to);
    try {
      let fallbackTexto = false;
      if (imageUrl) {
        try {
          await sock.sendMessage(toJid, { image: { url: imageUrl }, caption: line.text || '' });
        } catch (e) {
          // Foto falhou (URL fora do ar etc.): cliente recebe ao menos o texto.
          log.error({ err: e, to: line.to }, 'falha ao enviar foto; fallback para texto');
          if (!line.text) throw e;
          await sock.sendMessage(toJid, { text: line.text });
          fallbackTexto = true;
        }
      } else {
        await sock.sendMessage(toJid, { text: line.text });
      }
      line.status = 'enviado';
      line.sent_at = new Date().toISOString();
      if (fallbackTexto) line.fallback = 'texto_sem_foto';
      changed = true;
      const num = jidToNumber(toJid);
      appendJsonl(historyFileFor(num), {
        direction: 'out',
        reply_to_id: line.reply_to_id || null,
        text: line.text || '',
        imageUrl: imageUrl || null,
        fallback: fallbackTexto ? 'texto_sem_foto' : null,
        timestamp: line.sent_at,
      });
      log.info({ to: num, reply_to_id: line.reply_to_id, foto: !!imageUrl && !fallbackTexto }, 'resposta enviada');
    } catch (e) {
      log.error({ err: e, to: line.to }, 'falha ao enviar resposta do outbox');
    }
  }
  if (changed) {
    // Reescrita atômica do outbox com os status atualizados.
    const tmp = OUTBOX_FILE + '.tmp';
    fs.writeFileSync(
      tmp,
      lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''),
      'utf8'
    );
    fs.renameSync(tmp, OUTBOX_FILE);
  }
}

async function start() {
  ensureFiles();
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  // Esta VM só alcança a internet via proxy (HTTP_PROXY/HTTPS_PROXY).
  // Conexões diretas falham; o agente de proxy é repassado ao WebSocket
  // do Baileys e às requisições de mídia.
  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || '';
  const proxyAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
  if (proxyAgent) {
    console.log('[boot] usando proxy configurado no ambiente para conectar ao WhatsApp.');
  } else {
    console.log('[boot] sem proxy no ambiente; conexão direta ao WhatsApp.');
  }

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['BelaFarma-Piloto', 'Chrome', '1.0'],
    agent: proxyAgent,
    fetchAgent: proxyAgent,
  });

  sock.ev.on('creds.update', saveCreds);

  // Vinculação por código de pareamento (sem QR): o usuário digita o
  // código de 8 dígitos no celular, em Aparelhos conectados >
  // "Conectar com número de telefone". Ativado com PAIRING_NUMBER
  // (só dígitos, com código do país e DDD).
  const pairingNumber = (process.env.PAIRING_NUMBER || '').replace(/\D/g, '');
  let pairingRequested = false;
  async function requestPairing() {
    if (!pairingNumber || state.creds.registered || pairingRequested) return;
    pairingRequested = true;
    try {
      const code = await sock.requestPairingCode(pairingNumber);
      const codePath = path.join(BASE_DIR, 'pairing-code.txt');
      fs.writeFileSync(codePath, String(code), 'utf8');
      console.log('\n===== CÓDIGO DE PAREAMENTO =====');
      console.log('Digite este código no WhatsApp do celular:');
      console.log('Aparelhos conectados > Conectar com número de telefone');
      console.log('Código:', code);
      console.log('Também salvo em pairing-code.txt\n');
    } catch (e) {
      pairingRequested = false;
      console.log('[pareamento] não foi possível gerar o código:', e.message);
    }
  }

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // O código de pareamento só pode ser pedido com o socket já
    // conectado (evento qr); pedir antes derruba com Connection Closed.
    if (qr && pairingNumber) {
      await requestPairing();
    }

    if (qr && !pairingNumber) {
      console.log('[conexão] novo QR gerado — escaneie para vincular o número.');
      await printQr(qr);
    }

    if (connection === 'open') {
      connected = true;
      console.log('[conexão] WhatsApp conectado. Robô em modo transporte (piloto).');
      console.log('[conexão] Aguardando mensagens de clientes...');
    }

    if (connection === 'close') {
      connected = false;
      const reason =
        lastDisconnect && lastDisconnect.error
          ? lastDisconnect.error.message || String(lastDisconnect.error)
          : 'desconhecido';
      const code =
        lastDisconnect &&
        lastDisconnect.error &&
        lastDisconnect.error.output &&
        lastDisconnect.error.output.statusCode;
      console.log(`[conexão] desconectado. Motivo: ${reason} (código: ${code || 'n/a'})`);
      if (code === DisconnectReason.loggedOut) {
        console.log(
          '[conexão] sessão encerrada (loggedOut). Apague ./auth/ e escaneie o QR novamente.'
        );
        process.exit(1);
      }
      // Queda comum (428, 515 restart required etc.): reconecta sozinho
      // em 5s com a mesma sessão, sem precisar parear de novo.
      console.log('[conexão] reconectando em 5 segundos...');
      setTimeout(() => {
        start().catch((e) => console.error('[conexão] falha ao reconectar:', e));
      }, 5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      try {
        const remoteJid = msg.key.remoteJid || '';
        console.log(`[debug] upsert type=${type} fromMe=${!!msg.key.fromMe} jid=${remoteJid.replace(/\d(?=\d{4})/g, '*')}`);
        // 'notify' é mensagem nova; 'append' pode trazer mensagem recente
        // sincronizada — aceita só se for dos últimos 10 minutos.
        if (type !== 'notify' && type !== 'append') continue;
        if (type === 'append') {
          const ts = Number(msg.messageTimestamp || 0) * 1000;
          if (!ts || Date.now() - ts > 10 * 60 * 1000) continue;
        }
        // Ignora mensagens enviadas pelo próprio robô/número vinculado.
        if (msg.key.fromMe) continue;
        // Ignora grupos, status, canais e mensagens de protocolo.
        if (remoteJid === 'status@broadcast') continue;
        if (remoteJid.endsWith('@g.us')) continue;
        if (remoteJid.endsWith('@newsletter')) continue;
        if (!remoteJid.endsWith('@s.whatsapp.net') && !remoteJid.endsWith('@lid')) continue;
        if (msg.message && msg.message.protocolMessage) continue;

        const id = msg.key.id;
        const from = remoteJid;
        const number = jidToNumber(from);
        const pushName = msg.pushName || null;
        const text = extractText(msg);
        const timestamp = msg.messageTimestamp
          ? new Date(Number(msg.messageTimestamp) * 1000).toISOString()
          : new Date().toISOString();

        // Evita duplicar a mesma mensagem na fila (reentrega).
        const existing = readJsonl(QUEUE_FILE);
        if (existing.some((e) => e.id === id)) {
          log.info({ id }, 'mensagem já estava na fila; ignorada');
          continue;
        }

        const entry = { id, from, pushName, text, timestamp, status: 'novo' };
        appendJsonl(QUEUE_FILE, entry);
        appendJsonl(historyFileFor(number), {
          direction: 'in',
          id,
          pushName,
          text,
          timestamp,
        });
        log.info({ from: number, pushName, text }, 'mensagem recebida -> fila');
        console.log(`[fila] nova mensagem de ${pushName || number}: ${text}`);
      } catch (e) {
        log.error({ err: e }, 'erro ao processar mensagem recebida');
      }
    }
  });

  // Verifica o outbox a cada 3 segundos (um único timer, mesmo após reconexões).
  if (!global.__outboxTimer) {
    global.__outboxTimer = setInterval(() => {
      processOutbox().catch((e) => log.error({ err: e }, 'erro no processamento do outbox'));
    }, 3000);
  }

  console.log('[boot] robô iniciado. Aguardando conexão com o WhatsApp...');
}

start().catch((e) => {
  console.error('[boot] falha ao iniciar o robô:', e);
  process.exit(1);
});
