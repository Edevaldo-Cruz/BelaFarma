const { callAI } = require('./ai.service');
const { notifyAdmin } = require('./whatsapp.service');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');

const MAX_RECEIPT_BYTES = 5 * 1024 * 1024; // 5 MB

function stripDataUrlPrefix(base64Input) {
  const s = String(base64Input || '').trim();
  const match = s.match(/^data:([^;]+);base64,([\s\S]+)$/i);
  if (match) {
    return { mimeType: match[1].toLowerCase().trim(), base64: match[2].replace(/\s+/g, '') };
  }
  return { mimeType: '', base64: s.replace(/\s+/g, '') };
}

function detectImageMimeFromBuffer(buf) {
  if (!buf || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return 'image/webp';
  return null;
}

function validateImageBuffer(base64Input, mimeTypeInput = '') {
  if (!base64Input || typeof base64Input !== 'string') {
    const err = new Error('Imagem do comprovante (base64) é obrigatória.');
    err.statusCode = 400;
    throw err;
  }
  const stripped = stripDataUrlPrefix(base64Input);
  if (!stripped.base64 || !/^[A-Za-z0-9+/=]+$/.test(stripped.base64)) {
    const err = new Error('Base64 da imagem inválido.');
    err.statusCode = 400;
    throw err;
  }
  const buffer = Buffer.from(stripped.base64, 'base64');
  if (buffer.length === 0) {
    const err = new Error('Imagem vazia.');
    err.statusCode = 400;
    throw err;
  }
  if (buffer.length > MAX_RECEIPT_BYTES) {
    const err = new Error('Imagem excede o limite máximo de 5 MB.');
    err.statusCode = 413;
    throw err;
  }
  const detectedMime = detectImageMimeFromBuffer(buffer);
  if (!detectedMime) {
    const err = new Error('Arquivo inválido: envie uma imagem JPEG, PNG ou WEBP válida.');
    err.statusCode = 400;
    throw err;
  }
  const declaredMime = String(mimeTypeInput || stripped.mimeType || '').toLowerCase().trim();
  if (declaredMime && !declaredMime.startsWith('image/')) {
    const err = new Error('mimeType inválido: apenas imagens são permitidas.');
    err.statusCode = 400;
    throw err;
  }
  return {
    buffer,
    cleanBase64: stripped.base64,
    mimeType: detectedMime,
    imageHash: crypto.createHash('sha256').update(buffer).digest('hex')
  };
}

/**
 * Serviço para Monitoramento Automático de Comprovantes de PIX
 */
class PixBotService {
  constructor(db, deps = {}) {
    this.db = db;
    this.callAI = deps.callAI || callAI;
    this.notifyAdmin = deps.notifyAdmin || notifyAdmin;
    this.now = deps.now || (() => new Date());
    this.evolutionApiUrl = process.env.EVOLUTION_API_URL || 'http://192.168.1.70:8080';
    this.evolutionApiKey = process.env.EVOLUTION_API_KEY || 'BelafarmaSul2026';
    this.instanceName = process.env.EVOLUTION_INSTANCE_NAME || 'BelaFarma2';
    this.ensureVerificationSchema();
  }

  ensureVerificationSchema() {
    if (!this.db) return;
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS pix_caju_verificacoes (
          id TEXT PRIMARY KEY,
          image_hash TEXT UNIQUE NOT NULL,
          pedido_id TEXT,
          pedido_externo_id TEXT,
          status TEXT NOT NULL,
          aprovado INTEGER NOT NULL DEFAULT 0,
          valor_detectado REAL,
          valor_esperado REAL,
          pagador TEXT,
          motivo TEXT,
          data_comprovante TEXT,
          confianca REAL,
          criado_em TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_pix_caju_verif_pedido ON pix_caju_verificacoes(pedido_id);
      `);
    } catch (_) {}
  }

  async analyzeReceiptWithAI(base64Image, mimeType = 'image/jpeg') {
    const todayDateStr = new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    }).format(this.now());

    const prompt = `
        Você é um Auditor Financeiro Antifraude rigoroso da farmácia "Bela Farma Sul Ltda".
        Analise esta imagem e verifique se é um comprovante PIX 100% VÁLIDO E SEGURO.
        
        DADOS OFICIAIS DA FARMÁCIA (destinatário esperado):
        - Nome: "BELA FARMA SUL LTDA" ou "Bela Farma Sul Ltda" ou "Bela Farma"
        - CPF/CNPJ: pode aparecer parcialmente mascarado (ex: ***.785.780-**140 ou 47.378.578/****-**)
        - Chave PIX: pode ser email (belafarmasul@gmail.com), CPF ou CNPJ mascarado
        - Instituição: Mercado Pago ou qualquer banco
        - DICA VISUAL: O Mercado Pago costuma exibir valores redondos SEM CENTAVOS (ex: "R$ 19") e usa uma fonte limpa e espaçada. Isso NÃO é sinal de falsificação.

        CRITÉRIOS DE SEGURANÇA OBRIGATÓRIOS (Recuse se algum falhar):
        1. DESTINATÁRIO (campo "Para" no comprovante): O nome deve corresponder à farmácia conforme dados acima. CPF/CNPJ e chave PIX podem estar parcialmente ocultos — isso é NORMAL nos comprovantes brasileiros. RECUSE apenas se o nome do destinatário for claramente outra pessoa ou empresa.
        2. REMETENTE (campo "De" no comprovante): Pode ser qualquer pessoa física (CPF) ou jurídica (CNPJ), com documento parcial ou totalmente mascarado. NUNCA recuse por causa do remetente.
        3. STATUS CONCLUÍDO: A transferência DEVE ser efetivada (Sucesso, Realizada, Concluída). RECUSE IMEDIATAMENTE se houver as palavras "Agendamento", "Aguardando", "Em processamento" ou "Agendado para".
        4. DATA E HORA: A data da transação NÃO PODE SER ANTIGA. Hoje é: ${todayDateStr}. Valide se o comprovante é de HOJE.
        5. INTEGRIDADE VISUAL: Busque por indícios de falsificação grosseira (fontes misturadas, linhas tortas). O design minimalista do Mercado Pago (com logos azuis e layout limpo) é legítimo e deve ser aceito.

        Responda EXATAMENTE no formato JSON abaixo (sem \`\`\`json ou texto extra):
        {
          "isPix": boolean,
          "isBelaFarma": boolean,
          "isValidStatus": boolean,
          "isTodayDate": boolean,
          "value": 15.50,
          "senderName": string,
          "date": string,
          "confidence": number,
          "reason": "Se aprovado, escreva APENAS 'OK'. Se recusado, explique o motivo."
        }
      `;

    const aiResponse = await this.callAI(prompt, 'Você é um auditor financeiro rigoroso antifraude da Bela Farma.', {
      imageData: base64Image,
      mimeType: mimeType || 'image/jpeg',
      temperature: 0.0,
      isPriority: true,
      bypassLimit: true
    });

    if (typeof aiResponse !== 'string' || !aiResponse.trim()) {
      return { ok: false, error: 'Resposta vazia da análise de imagem.' };
    }

    let cleanJson = aiResponse.replace(/```json/gi, '').replace(/```/g, '').trim();
    const jsonMatch = cleanJson.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      cleanJson = jsonMatch[0];
    }

    let result;
    try {
      result = JSON.parse(cleanJson);
    } catch (_) {
      return { ok: false, error: 'Não foi possível interpretar o comprovante automaticamente.' };
    }

    if (typeof result.value === 'string') {
      result.value = parseFloat(result.value.replace(/[^\d.,]/g, '').replace(',', '.'));
    }
    if (!Number.isFinite(Number(result.value)) || Number(result.value) < 0) {
      result.value = 0;
    } else {
      result.value = Math.round((Number(result.value) + Number.EPSILON) * 100) / 100;
    }
    result.confidence = Number.isFinite(Number(result.confidence)) ? Number(result.confidence) : 0;

    return { ok: true, result };
  }

  /**
   * Issue #55: Verificação de comprovante Pix exposta via POST /api/caju/pix/verificar-comprovante.
   * Reutiliza o mesmo motor de auditoria IA (analyzeReceiptWithAI) e confirmação (confirmPix).
   * Inconclusivo nunca vira aprovado; idempotente pelo hash SHA-256 da imagem; não loga PII/base64.
   */
  async verifyReceiptForApi({
    base64,
    mimeType = '',
    expectedValue = null,
    pedidoId = null,
    pedidoExternoId = null,
    phone = '',
    claudioService = null
  } = {}) {
    this.ensureVerificationSchema();
    const validated = validateImageBuffer(base64, mimeType);
    const valEsperado = expectedValue !== null && expectedValue !== undefined && expectedValue !== ''
      ? Number(expectedValue)
      : null;
    if (valEsperado !== null && (!Number.isFinite(valEsperado) || valEsperado < 0)) {
      const err = new Error('Campo "valorEsperado" inválido.');
      err.statusCode = 400;
      throw err;
    }

    // Idempotência: mesmo comprovante reenviado não chama IA 2x nem duplica lançamento
    const existente = this.db
      ? this.db.prepare('SELECT * FROM pix_caju_verificacoes WHERE image_hash = ? LIMIT 1').get(validated.imageHash)
      : null;

    if (existente) {
      let pedidoVinculadoId = existente.pedido_id || null;
      if (claudioService && (pedidoId || pedidoExternoId) && !existente.pedido_id) {
        const vinc = claudioService.vincularVerificacaoPix({
          pedidoId,
          pedidoExternoId,
          status: existente.status,
          valorDetectado: existente.valor_detectado,
          pagador: existente.pagador,
          motivo: existente.motivo,
          verificacaoId: existente.id
        });
        if (vinc?.pedidoId) {
          pedidoVinculadoId = vinc.pedidoId;
          this.db.prepare('UPDATE pix_caju_verificacoes SET pedido_id = ?, pedido_externo_id = COALESCE(?, pedido_externo_id) WHERE id = ?')
            .run(vinc.pedidoId, pedidoExternoId || null, existente.id);
        }
      }
      return {
        aprovado: Boolean(existente.aprovado),
        status: existente.status,
        valorDetectado: existente.valor_detectado !== null ? Number(existente.valor_detectado) : null,
        pagador: existente.pagador || null,
        motivo: existente.motivo || null,
        verificacaoId: existente.id,
        duplicado: true,
        pedidoVinculadoId
      };
    }

    const verificacaoId = `pixv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const agora = this.now().toISOString();

    let status = 'inconclusivo';
    let aprovado = false;
    let valorDetectado = null;
    let pagador = null;
    let motivo = 'Não foi possível concluir a leitura do comprovante. Conferência humana necessária.';
    let dataComprovante = null;
    let confianca = 0;

    let analise;
    try {
      analise = await this.analyzeReceiptWithAI(validated.cleanBase64, validated.mimeType);
    } catch (_) {
      analise = { ok: false, error: 'Falha temporária ao analisar comprovante. Conferência humana necessária.' };
    }

    if (!analise || !analise.ok) {
      status = 'inconclusivo';
      aprovado = false;
      motivo = (analise && analise.error) || motivo;
    } else {
      const r = analise.result;
      valorDetectado = Number.isFinite(Number(r.value)) && Number(r.value) > 0 ? Number(r.value) : null;
      pagador = r.senderName ? String(r.senderName).trim().slice(0, 120) : null;
      dataComprovante = r.date ? String(r.date).trim().slice(0, 40) : null;
      confianca = Number(r.confidence || 0);

      if (r.isPix === false) {
        status = 'reprovado';
        aprovado = false;
        motivo = r.reason && r.reason !== 'OK'
          ? String(r.reason).slice(0, 300)
          : 'A imagem enviada não parece ser um comprovante Pix.';
      } else if (confianca < 0.75) {
        status = 'inconclusivo';
        aprovado = false;
        motivo = r.reason && r.reason !== 'OK'
          ? String(r.reason).slice(0, 300)
          : 'Comprovante ilegível ou com baixa confiança na leitura. Conferência humana necessária.';
      } else if (!r.isBelaFarma || !r.isValidStatus || !r.isTodayDate || confianca <= 0.85) {
        status = 'reprovado';
        aprovado = false;
        motivo = r.reason && r.reason !== 'OK'
          ? String(r.reason).slice(0, 300)
          : 'Comprovante não atende aos critérios de segurança (destinatário, status ou data).';
      } else if (valEsperado !== null && valEsperado > 0 && (valorDetectado === null || Math.abs(valorDetectado - valEsperado) > 0.05)) {
        status = 'reprovado';
        aprovado = false;
        motivo = `Valor divergente: detectado R$ ${(valorDetectado || 0).toFixed(2)}, esperado R$ ${valEsperado.toFixed(2)}.`;
      } else {
        status = 'aprovado';
        aprovado = true;
        motivo = 'OK';
        // Lança confirmação sem baixar estoque nem emitir NFC-e (operador finaliza no PDV)
        await this.confirmPix(r, phone ? String(phone).slice(0, 30) : 'claudio', verificacaoId);
      }
    }

    let pedidoVinculadoId = null;
    if (claudioService && (pedidoId || pedidoExternoId)) {
      const vinc = claudioService.vincularVerificacaoPix({
        pedidoId,
        pedidoExternoId,
        status,
        valorDetectado,
        pagador,
        motivo,
        verificacaoId
      });
      if (vinc?.pedidoId) {
        pedidoVinculadoId = vinc.pedidoId;
      }
    }

    if (this.db) {
      this.db.prepare(`
        INSERT INTO pix_caju_verificacoes (
          id, image_hash, pedido_id, pedido_externo_id, status, aprovado,
          valor_detectado, valor_esperado, pagador, motivo, data_comprovante, confianca, criado_em
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        verificacaoId,
        validated.imageHash,
        pedidoVinculadoId || (pedidoId ? String(pedidoId).trim() : null),
        pedidoExternoId ? String(pedidoExternoId).trim() : null,
        status,
        aprovado ? 1 : 0,
        valorDetectado,
        valEsperado,
        pagador,
        motivo,
        dataComprovante,
        confianca,
        agora
      );
    }

    return {
      aprovado,
      status,
      valorDetectado,
      pagador,
      motivo,
      verificacaoId,
      duplicado: false,
      pedidoVinculadoId
    };
  }

  /**
   * Processa uma mensagem recebida do webhook
   */
  async processMessage(payload) {
    const event = payload?.event;
    const data = payload?.data;

    if (!event || event.toLowerCase() !== 'messages.upsert' || !data || data.key?.fromMe) return;

    console.log(`[PixBot] 📥 Webhook recebido - Evento: "${event}", fromMe: ${data?.key?.fromMe}, temImagem: ${!!(data?.message?.imageMessage)}`);
    console.log(`[PixBot] 🔍 messageType:`, data?.messageType || 'N/A');

    const message = data.message;
    const remoteJid = data.key.remoteJid || '';

    // Ignorar explicitamente se for mensagem de grupo ou transmissão (evita desperdício de tokens)
    if (remoteJid.endsWith('@g.us') || remoteJid.endsWith('@broadcast') || remoteJid.includes('@g.us') || remoteJid.includes('@broadcast')) {
      console.log(`[PixBot] ℹ️ Ignorando mensagem recebida de grupo ou transmissão: ${remoteJid}`);
      return;
    }

    const phone = remoteJid.split('@')[0];
    const messageType = data.messageType || '';

    // Verifica se é uma imagem (vários formatos possíveis do WhatsApp / Evolution API)
    const isImage = !!(
      message?.imageMessage || 
      messageType === 'imageMessage' ||
      messageType === 'documentWithCaptionMessage' ||
      messageType === 'documentMessage' ||
      message?.documentWithCaptionMessage ||
      message?.extendedTextMessage?.contextInfo?.quotedMessage?.imageMessage ||
      // Formato alternativo da Evolution API v2
      (data.messageType && data.messageType.toLowerCase().includes('image')) ||
      // Verifica se o objeto message tem uma chave que termine em 'Message' e contenha mimeType de imagem
      Object.keys(message || {}).some(key => key.endsWith('Message') && message[key]?.mimetype?.startsWith('image/'))
    );
    
    console.log(`[PixBot] 🔍 isImage=${isImage}, messageType='${messageType}', messageKeys=[${Object.keys(message || {}).join(', ')}]`);
    
    if (isImage) {
      console.log(`[PixBot] 📸 Foto recebida de ${phone} via ${payload.instance} (tipo: ${messageType}). Analisando se é um PIX...`);
      return this.handleImageMessage(data, phone, payload.instance);
    }
  }

  /**
   * Baixa a imagem e envia para análise da IA
   */
  async handleImageMessage(messageData, phone, instanceName) {
    try {
      const messageKey = messageData.key;
      
      let base64 = null;
      let mimeType = 'image/jpeg';
      
      // 1. Tentar pegar o base64 diretamente do payload (se o webhook estiver com base64: true)
      if (messageData.message) {
        if (messageData.message.base64) {
          base64 = messageData.message.base64;
        } else if (messageData.message.imageMessage?.base64) {
          base64 = messageData.message.imageMessage.base64;
        }
        
        if (messageData.message.imageMessage?.mimetype) {
          mimeType = messageData.message.imageMessage.mimetype;
        }
      }

      // 2. Se não veio no payload, tentar buscar via Evolution API
      if (!base64) {
        console.log(`[PixBot] Base64 não encontrado no payload do webhook, buscando da API da Evolution...`);
        const media = await this.getBase64FromEvolution(messageKey, messageData.message, instanceName);
        if (!media || !media.base64) {
          console.error('[PixBot] ❌ Não foi possível obter o base64 da imagem.');
          return;
        }
        base64 = media.base64;
        mimeType = media.mimeType || mimeType;
      }

      const todayDateStr = new Intl.DateTimeFormat('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
      }).format(new Date());
      const prompt = `
        Você é um Auditor Financeiro Antifraude rigoroso da farmácia "Bela Farma Sul Ltda".
        Analise esta imagem e verifique se é um comprovante PIX 100% VÁLIDO E SEGURO.
        
        DADOS OFICIAIS DA FARMÁCIA (destinatário esperado):
        - Nome: "BELA FARMA SUL LTDA" ou "Bela Farma Sul Ltda" ou "Bela Farma"
        - CPF/CNPJ: pode aparecer parcialmente mascarado (ex: ***.785.780-**140 ou 47.378.578/****-**)
        - Chave PIX: pode ser email (belafarmasul@gmail.com), CPF ou CNPJ mascarado
        - Instituição: Mercado Pago ou qualquer banco
        - DICA VISUAL: O Mercado Pago costuma exibir valores redondos SEM CENTAVOS (ex: "R$ 19") e usa uma fonte limpa e espaçada. Isso NÃO é sinal de falsificação.

        CRITÉRIOS DE SEGURANÇA OBRIGATÓRIOS (Recuse se algum falhar):
        1. DESTINATÁRIO (campo "Para" no comprovante): O nome deve corresponder à farmácia conforme dados acima. CPF/CNPJ e chave PIX podem estar parcialmente ocultos — isso é NORMAL nos comprovantes brasileiros. RECUSE apenas se o nome do destinatário for claramente outra pessoa ou empresa.
        2. REMETENTE (campo "De" no comprovante): Pode ser qualquer pessoa física (CPF) ou jurídica (CNPJ), com documento parcial ou totalmente mascarado. NUNCA recuse por causa do remetente.
        3. STATUS CONCLUÍDO: A transferência DEVE ser efetivada (Sucesso, Realizada, Concluída). RECUSE IMEDIATAMENTE se houver as palavras "Agendamento", "Aguardando", "Em processamento" ou "Agendado para".
        4. DATA E HORA: A data da transação NÃO PODE SER ANTIGA. Hoje é: ${todayDateStr}. Valide se o comprovante é de HOJE.
        5. INTEGRIDADE VISUAL: Busque por indícios de falsificação grosseira (fontes misturadas, linhas tortas). O design minimalista do Mercado Pago (com logos azuis e layout limpo) é legítimo e deve ser aceito.

        Responda EXATAMENTE no formato JSON abaixo (sem \`\`\`json ou texto extra):
        {
          "isPix": boolean,
          "isBelaFarma": boolean,
          "isValidStatus": boolean,
          "isTodayDate": boolean,
          "value": 15.50, // use APENAS números e ponto para decimais, sem R$ e sem aspas
          "senderName": string,
          "date": string (data extraída da imagem),
          "confidence": number (0 a 1),
          "reason": "Se aprovado, escreva APENAS 'OK'. Se recusado, explique o motivo."
        }
      `;

      const aiResponse = await callAI(prompt, "Você é um auditor financeiro rigoroso antifraude da Bela Farma.", {
        imageData: base64,
        mimeType: mimeType,
        temperature: 0.0, // 0.0 para ser estritamente analítico e sem alucinações
        isPriority: true,
        bypassLimit: true
      });

      // Limpar resposta da IA (extrair apenas o bloco JSON caso haja texto extra do Gemini)
      let cleanJson = aiResponse.replace(/```json/gi, '').replace(/```/g, '').trim();
      const jsonMatch = cleanJson.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        cleanJson = jsonMatch[0];
      }
      
      let result;
      try {
        result = JSON.parse(cleanJson);
      } catch (parseError) {
        console.error(`[PixBot] ❌ Erro no JSON.parse. Resposta bruta da IA: ${aiResponse}`);
        return;
      }

      // Sanitizar o valor (remover R$, corrigir vírgulas)
      if (typeof result.value === 'string') {
         result.value = parseFloat(result.value.replace(/[^\d.,]/g, '').replace(',', '.'));
      }
      if (isNaN(result.value) || !result.value) result.value = 0;

      console.log(`[PixBot] 🤖 Auditoria IA para ${phone}:`, result);

      if (!result.isPix) {
        console.log(`[PixBot] ℹ️ A imagem recebida de ${phone} não é um comprovante PIX (ex: receita médica). Ignorando silenciosamente.`);
        return;
      }

      const aprovado = result.isBelaFarma && 
                       result.isValidStatus && 
                       result.isTodayDate && 
                       result.confidence > 0.85;

      if (aprovado) {
        await this.confirmPix(result, phone, messageKey.id);
      } else {
        console.log(`[PixBot] 🚫 PIX RECUSADO PELA SEGURANÇA: ${result.reason}`);
        
        // Registrar a recusa como uma tarefa para que os caixas fiquem cientes da tentativa suspeita
        await this.logRejectedPix(result, phone);
      }

    } catch (err) {
      console.error('[PixBot] 💥 Erro ao processar imagem:', err.message);
    }
  }

  /**
   * (NOVO) Processa uma imagem vinda diretamente do Baileys nativo.
   * Não precisa de webhook ou da Evolution API.
   */
  async processBaileysImage(base64Image, mimeType, phone, messageId) {
    try {
      if (!phone || phone === 'status' || phone.includes('broadcast') || phone.endsWith('@g.us')) {
        console.log(`[PixBot] ℹ️ Ignorando imagem com remetente inválido ou status: ${phone}`);
        return false;
      }

      console.log(`[PixBot] 📸 Imagem interceptada do Baileys para o número ${phone}. Iniciando auditoria...`);
      
      const todayDateStr = new Intl.DateTimeFormat('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        day: '2-digit', month: '2-digit', year: 'numeric'
      }).format(new Date());

      const prompt = `
        Você é um Auditor Financeiro Antifraude rigoroso da farmácia "Bela Farma Sul Ltda".
        Analise esta imagem e verifique se é um comprovante PIX 100% VÁLIDO E SEGURO.
        
        DADOS OFICIAIS DA FARMÁCIA (destinatário esperado):
        - Nome: "BELA FARMA SUL LTDA" ou "Bela Farma Sul Ltda" ou "Bela Farma"
        - CPF/CNPJ: pode aparecer parcialmente mascarado (ex: ***.785.780-**140 ou 47.378.578/****-**)
        - Chave PIX: pode ser email (belafarmasul@gmail.com), CPF ou CNPJ mascarado
        - Instituição: Mercado Pago ou qualquer banco
        - DICA VISUAL: O Mercado Pago costuma exibir valores redondos SEM CENTAVOS (ex: "R$ 19") e usa uma fonte limpa e espaçada. Isso NÃO é sinal de falsificação.

        CRITÉRIOS DE SEGURANÇA OBRIGATÓRIOS (Recuse se algum falhar):
        1. DESTINATÁRIO (campo "Para" no comprovante): O nome deve corresponder à farmácia conforme dados acima. CPF/CNPJ e chave PIX podem estar parcialmente ocultos — isso é NORMAL nos comprovantes brasileiros. RECUSE apenas se o nome do destinatário for claramente outra pessoa ou empresa.
        2. REMETENTE (campo "De" no comprovante): Pode ser qualquer pessoa física (CPF) ou jurídica (CNPJ), com documento parcial ou totalmente mascarado. NUNCA recuse por causa do remetente.
        3. STATUS CONCLUÍDO: A transferência DEVE ser efetivada (Sucesso, Realizada, Concluída). RECUSE IMEDIATAMENTE se houver as palavras "Agendamento", "Aguardando", "Em processamento" ou "Agendado para".
        4. DATA E HORA: A data da transação NÃO PODE SER ANTIGA. Hoje é: ${todayDateStr}. Valide se o comprovante é de HOJE.
        5. INTEGRIDADE VISUAL: Busque por indícios de falsificação grosseira (fontes misturadas, linhas tortas). O design minimalista do Mercado Pago (com logos azuis e layout limpo) é legítimo e deve ser aceito.

        Responda EXATAMENTE no formato JSON abaixo (sem \`\`\`json ou texto extra):
        {
          "isPix": boolean,
          "isBelaFarma": boolean,
          "isValidStatus": boolean,
          "isTodayDate": boolean,
          "value": 15.50, // use APENAS números e ponto para decimais, sem R$ e sem aspas
          "senderName": string,
          "date": string (data extraída da imagem),
          "confidence": number (0 a 1),
          "reason": "Se aprovado, escreva APENAS 'OK'. Se recusado, explique o motivo."
        }
      `;

      const aiResponse = await callAI(prompt, "Você é um auditor financeiro rigoroso antifraude da Bela Farma.", {
        imageData: base64Image,
        mimeType: mimeType || 'image/jpeg',
        temperature: 0.0,
        isPriority: true,
        bypassLimit: true
      });

      let cleanJson = aiResponse.replace(/```json/gi, '').replace(/```/g, '').trim();
      const jsonMatch = cleanJson.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        cleanJson = jsonMatch[0];
      }
      
      let result;
      try {
        result = JSON.parse(cleanJson);
      } catch (parseError) {
        console.error(`[PixBot-Baileys] ❌ Erro no JSON.parse. Resposta bruta da IA: ${aiResponse}`);
        return false;
      }

      if (typeof result.value === 'string') {
         result.value = parseFloat(result.value.replace(/[^\d.,]/g, '').replace(',', '.'));
      }
      if (isNaN(result.value) || !result.value) result.value = 0;

      console.log(`[PixBot-Baileys] 🤖 Auditoria IA para ${phone}:`, result);

      if (!result.isPix) {
        console.log(`[PixBot-Baileys] ℹ️ Imagem de ${phone} não é um comprovante PIX. Retornando false para fallback.`);
        return false;
      }

      const aprovado = result.isBelaFarma && result.isValidStatus && result.isTodayDate && result.confidence > 0.85;

      if (aprovado) {
        await this.confirmPix(result, phone, messageId);
      } else {
        console.log(`[PixBot-Baileys] 🚫 PIX RECUSADO PELA SEGURANÇA: ${result.reason}`);
        await this.logRejectedPix(result, phone);
      }
      return true;
    } catch (err) {
      console.error('[PixBot-Baileys] 💥 Erro ao processar imagem:', err.message);
      return false;
    }
  }

  /**
   * Cria uma tarefa de alerta quando um PIX for recusado por fraude ou inconsistência

   */
  async logRejectedPix(result, phone) {
    const now = new Date().toISOString();
    const id = `fraud_${Date.now()}`;
    
    try {
      this.db.prepare(`
        INSERT INTO tasks (
          id, title, description, assignedUser, creator, priority, status, dueDate, creationDate, color
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        `⚠️ ALERTA DE FRAUDE: PIX Recusado`,
        `Motivo: ${result.reason}\nRemetente: ${result.senderName || 'Desconhecido'}\nValor: R$ ${result.value || 0}\nData na imagem: ${result.date || 'Desconhecida'}\nWhatsApp: ${phone}`,
        'all_users',
        'Segurança PixBot',
        'Alta',
        'A Fazer',
        now,
        now,
        '#ef4444' // Vermelho para indicar alerta de fraude
      );
      console.log(`[PixBot] 🚨 Alerta de fraude registrado nas tarefas.`);

      // Notifica os administradores via WhatsApp
      const alertMessage = `🚨 *ALERTA DE FRAUDE NO PIX* 🚨\n\n` +
                           `Uma tentativa de pagamento suspeita foi bloqueada pelo robô:\n\n` +
                           `📱 *WhatsApp Origem:* ${phone}\n` +
                           `👤 *Remetente do Pix:* ${result.senderName || 'Desconhecido'}\n` +
                           `💰 *Valor Tentado:* R$ ${Number(result.value || 0).toFixed(2)}\n\n` +
                           `🛑 *MOTIVO DO BLOQUEIO:*\n${result.reason}\n\n` +
                           `_Verifique o painel de tarefas do sistema._`;
      
      notifyAdmin(alertMessage).catch(err => console.error('[PixBot] Falha ao notificar admins:', err));

    } catch (err) {
      console.error('[PixBot] Erro ao registrar alerta de fraude:', err.message);
    }
  }

  /**
   * Obtém a mídia em base64 da Evolution API
   */
  async getBase64FromEvolution(messageKey, message, instanceName) {
    try {
      const targetInstance = instanceName || this.instanceName;
      const url = `${this.evolutionApiUrl}/chat/getBase64FromMediaMessage/${targetInstance}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': this.evolutionApiKey
        },
        body: JSON.stringify({
          message: {
            key: messageKey,
            message: message
          },
          convertToMp4: false
        })
      });

      if (!response.ok) {
        const err = await response.text();
        throw new Error(`Evolution API Error: ${err}`);
      }

      const data = await response.json();
      return {
        base64: data.base64 || data.data?.base64,
        mimeType: data.mimetype || data.data?.mimetype || 'image/jpeg'
      };
    } catch (err) {
      console.error('[PixBot] Erro ao baixar mídia:', err.message);
      return null;
    }
  }

  /**
   * Registra a confirmação do PIX e faz o lançamento financeiro
   * Comportamento intencional: sem mensagens, sem tarefas, sem notificações para PIX válido.
   * Admins são notificados APENAS em casos de fraude (ver logRejectedPix).
   */
  async confirmPix(pixData, phone, messageId) {
    const now = new Date().toISOString();
    const today = new Intl.DateTimeFormat('fr-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
    const id = messageId ? `pix_${messageId}` : `pix_${Date.now()}`;

    try {
      // 1. Salvar no histórico de confirmações PIX
      this.db.prepare(`
        INSERT OR REPLACE INTO pix_confirmations (id, phone, value, senderName, pixDate, status, aiAnalysis, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, phone, pixData.value, pixData.senderName, pixData.date, 'Confirmado', pixData.reason, now);

      console.log(`[PixBot] ✅ PIX de R$ ${pixData.value} (${pixData.senderName}) confirmado. Realizando lançamento financeiro...`);

      // 2. Lançamento no Pix Direto (registro diário / fechamento)
      this.recordPixDirect(pixData.value, pixData.senderName, today, id);

    } catch (err) {
      console.error('[PixBot] Erro ao salvar confirmação:', err.message);
    }
  }

  /**
   * Realiza o lançamento financeiro na tabela daily_records
   */
  recordPixDirect(value, senderName, date, entryId) {
    try {
      // Buscar registro não fechado do dia (aceita formato YYYY-MM-DD ou ISO)
      let record = this.db.prepare('SELECT * FROM daily_records WHERE date LIKE ? AND lancado = 0 LIMIT 1').get(`${date}%`);
      
      const newEntry = {
        id: entryId || Date.now().toString(),
        desc: senderName || 'Cliente WhatsApp',
        val: parseFloat(value)
      };

      if (!record) {
        // Criar novo registro para hoje se não existir
        const id = `daily_${Date.now()}`;
        this.db.prepare(`
          INSERT INTO daily_records (id, date, expenses, nonRegistered, pixDiretoList, crediarioList, creditReceipts, sangrias, userName, lancado)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        `).run(
          id, 
          date, 
          JSON.stringify([]), 
          JSON.stringify([]), 
          JSON.stringify([newEntry]), 
          JSON.stringify([]), 
          JSON.stringify([]), 
          JSON.stringify([]), 
          'Robô de PIX'
        );
        console.log(`[PixBot] ✨ Novo registro diário criado para ${date} com PIX de R$ ${value}`);
      } else {
        // Atualizar lista existente
        let pixList = [];
        try {
          pixList = JSON.parse(record.pixDiretoList || '[]');
        } catch (e) { pixList = []; }
        
        // Evitar duplicata exata no mesmo registro
        const jaExiste = pixList.some(p => p.id === newEntry.id || (p.desc === newEntry.desc && Math.abs(p.val - newEntry.val) < 0.01));
        if (jaExiste) {
          console.log(`[PixBot] ℹ️ Entrada de PIX já existente no registro diário: ${newEntry.desc} - R$ ${newEntry.val}`);
          return;
        }

        pixList.push(newEntry);

        this.db.prepare('UPDATE daily_records SET pixDiretoList = ? WHERE id = ?')
          .run(JSON.stringify(pixList), record.id);
        
        console.log(`[PixBot] 📈 PIX de R$ ${value} adicionado ao registro diário de ${date}`);
      }
    } catch (err) {
      console.error('[PixBot] Erro ao realizar lançamento financeiro:', err.message);
    }
  }
}

module.exports = PixBotService;
