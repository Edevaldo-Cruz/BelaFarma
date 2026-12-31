const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { createCajuReadonlyService } = require('./services/caju-readonly.service');
const { createCajuDiretorService } = require('./services/caju-diretor.service');
const { createCajuClaudioService } = require('./services/caju-claudio.service');
const { createClaudioWhatsappBridgeService } = require('./services/claudio-whatsapp-bridge.service');
const { createClaudioTrainingService } = require('./services/claudio-training.service');
const { createCajuBelapedService } = require('./services/caju-belaped.service');
const { buscarProdutosPedidos } = require('./services/belaped-produtos-pedidos.service');
const { createBelaPromocoesService } = require('./services/bela-promocoes.service');
const PixBotService = require('./services/pix-bot.service');
const fs = require('fs');

// Únicas rotas POST permitidas (escrita estritamente escopada — Issues #50, #52, #55, #62, #63, Ponte WhatsApp, Chamado Humano e Sandbox 90d)
const ALLOWED_SCOPED_POST_PATHS = new Set([
  '/faltas-registrar',
  '/pedidos',
  '/whatsapp/outbox',
  '/atendimento/chamar-humano',
  '/treinamento/responder',
  '/belaped/cotar',
  '/belaped/carrinho/adicionar',
  '/belaped/carrinhos/consultar',
  '/promocoes-fornecedores/rodada',
  '/pix/verificar-comprovante'
]);

/**
 * Comparação em tempo constante para evitar timing attacks
 */
function tokensIguais(recebido, esperado) {
  const a = Buffer.from(String(recebido || ''), 'utf8');
  const b = Buffer.from(String(esperado || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Middleware dedicado somente leitura para o agente auxiliar (Caju).
 * Fail-closed: se CAJU_READONLY_TOKEN não estiver configurado (>= 24 chars), recusa com 503.
 * Bloqueia qualquer método diferente de GET (405).
 */
function criarMiddlewareAuthCaju(getToken = () => process.env.CAJU_READONLY_TOKEN) {
  return (req, res, next) => {
    const reqPath = String(req.path || '').replace(/\/+$/, '') || '/';
    const isReadMethod = req.method === 'GET' || req.method === 'HEAD';
    const isScopedWrite = req.method === 'POST' && ALLOWED_SCOPED_POST_PATHS.has(reqPath);

    if (!isReadMethod && !isScopedWrite) {
      return res.status(405).json({
        sucesso: false,
        erro: 'Método não permitido. Esta API aceita GET/HEAD e apenas as rotas POST escopadas (sem limparCarrinho/finalizarPedido).'
      });
    }

    const tokenConfigurado = String(getToken() || '').trim();
    if (tokenConfigurado.length < 24) {
      return res.status(503).json({
        sucesso: false,
        erro: 'API somente leitura do Caju não configurada (defina CAJU_READONLY_TOKEN com pelo menos 24 caracteres no .env).'
      });
    }

    const headerCustom = req.headers['x-caju-token'];
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const tokenRecebido = String(headerCustom || bearer || '').trim();

    if (!tokensIguais(tokenRecebido, tokenConfigurado)) {
      return res.status(401).json({
        sucesso: false,
        erro: 'Token de acesso somente leitura inválido ou ausente.'
      });
    }

    return next();
  };
}

function createCajuReadonlyRouter(db, deps = {}) {
  const router = express.Router();
  const service = deps.service || createCajuReadonlyService(db, deps);
  const diretorService = deps.diretorService || createCajuDiretorService(db, deps);
  const claudioService = deps.claudioService || createCajuClaudioService(db, deps);
  const whatsappBridge = deps.whatsappBridge || createClaudioWhatsappBridgeService(db, deps);
  const trainingService = deps.trainingService || createClaudioTrainingService(db, deps);
  const belapedService = deps.belapedService || createCajuBelapedService(db, deps);
  const belaPromocoesService = deps.belaPromocoesService || createBelaPromocoesService(db, deps);
  const pixBotService = deps.pixBotService || new PixBotService(db, {
    callAI: deps.pixCallAI,
    now: deps.now
  });
  const authMiddleware = criarMiddlewareAuthCaju(deps.getToken);

  // Rate limit leve em memória para verificação de comprovante Pix (máx 20 req / 60s)
  const pixRateHits = [];
  const PIX_RATE_LIMIT = 20;
  const PIX_RATE_WINDOW_MS = 60 * 1000;
  function checkPixRateLimit() {
    const nowMs = Date.now();
    while (pixRateHits.length > 0 && nowMs - pixRateHits[0] > PIX_RATE_WINDOW_MS) {
      pixRateHits.shift();
    }
    if (pixRateHits.length >= PIX_RATE_LIMIT) return false;
    pixRateHits.push(nowMs);
    return true;
  }

  router.use(authMiddleware);

  // 1) Health check e catálogo de rotas
  router.get('/health', (req, res) => {
    res.json({
      sucesso: true,
      modo: 'READ_ONLY',
      escritaEscopada: [
        'POST /api/caju/faltas-registrar',
        'POST /api/caju/pedidos',
        'POST /api/caju/whatsapp/outbox',
        'POST /api/caju/atendimento/chamar-humano',
        'POST /api/caju/treinamento/responder',
        'POST /api/caju/belaped/cotar',
        'POST /api/caju/belaped/carrinho/adicionar',
        'POST /api/caju/belaped/carrinhos/consultar',
        'POST /api/caju/promocoes-fornecedores/rodada',
        'POST /api/caju/pix/verificar-comprovante'
      ],
      regrasBelaped: {
        sotonBloqueada: true,
        dpcCarrinhoPausado: true,
        limparCarrinhoProibido: true,
        finalizarPedidoProibido: true
      },
      timestamp: new Date().toISOString(),
      geradoEm: new Date().toISOString(),
      fonte: 'belafarma_api_caju',
      endpoints: [
        'GET /api/caju/health',
        'GET /api/caju/produtos-contexto?q=<termo>&eans=<ean1,ean2>&limit=50&force=false',
        'GET /api/caju/produtos-atendimento?q=<termo>&categoria=TODOS&apenasEmEstoque=true&apenasComImagem=false&priorizarBaixoGiro=true&maxVendas90d=&minEstoque=1&limit=30',
        'GET /api/caju/produtos-pedidos?q=<termo>&dias=30&status=TODOS&distribuidora=&limit=50',
        'GET /api/caju/faltas-importantes?limit=40&minVendas90d=4&maxEstoque=0&categoria=TODOS',
        'GET /api/caju/pedidos-recentes?dias=14',
        'GET /api/caju/portais-regras',
        'GET /api/caju/economia-retroativa?dias=90&distribuidora=TODAS',
        'GET /api/caju/fechamento?data=YYYY-MM-DD',
        'GET /api/caju/fechamentos?dias=7',
        'GET /api/caju/vendas-resumo?dataInicio=YYYY-MM-DD&dataFim=YYYY-MM-DD',
        'GET /api/caju/crediario-resumo',
        'GET /api/caju/estoque-resumo',
        'GET /api/caju/whatsapp/status',
        'GET /api/caju/whatsapp/inbox?status=novo&limit=30',
        'GET /api/caju/treinamento',
        'GET /api/caju/treinamento/pendentes?limit=10&incluirRefazer=true',
        'GET /api/caju/treinamento/media/:filename',
        'POST /api/caju/treinamento/responder',
        'POST /api/caju/belaped/cotar',
        'POST /api/caju/belaped/carrinho/adicionar',
        'POST /api/caju/belaped/carrinhos/consultar',
        'POST /api/caju/promocoes-fornecedores/rodada',
        'POST /api/caju/pix/verificar-comprovante',
        'GET /api/caju/belaped/jobs?limit=20',
        'GET /api/caju/belaped/jobs/:jobId',
        'POST /api/caju/whatsapp/outbox',
        'POST /api/caju/atendimento/chamar-humano',
        'POST /api/caju/faltas-registrar',
        'POST /api/caju/pedidos'
      ]
    });
  });

  // 2) Contexto completo de produtos (Digifarma + anti-duplicidade + última compra + cotações)
  router.get('/produtos-contexto', async (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      const eans = String(req.query.eans || '').trim();
      const limit = Number(req.query.limit) || 50;
      const force = String(req.query.force || '').toLowerCase() === 'true';

      if (!q && !eans) {
        return res.status(400).json({
          sucesso: false,
          erro: 'Informe ao menos ?q=<termo> ou ?eans=<ean1,ean2>.'
        });
      }

      const baseUrl = String(process.env.PUBLIC_BASE_URL || process.env.BELAFARMA_PUBLIC_URL || `${req.protocol}://${req.get('host') || ''}`).replace(/\/+$/, '');
      const dados = await service.consultarProdutosContexto({ q, eans, limit, force, baseUrl });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuReadOnly] Erro em /produtos-contexto:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  // 2B) Produtos para atendimento/vendas no WhatsApp (foco em estoque disponível e menor giro)
  router.get('/produtos-atendimento', async (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      const eans = String(req.query.eans || '').trim();
      const categoria = String(req.query.categoria || 'TODOS').trim();
      const apenasEmEstoque = String(req.query.apenasEmEstoque ?? 'true').toLowerCase() !== 'false';
      const apenasComImagem = String(req.query.apenasComImagem || '').toLowerCase() === 'true';
      const apenasFotoPropria = String(req.query.apenasFotoPropria || '').toLowerCase() === 'true';
      const priorizarBaixoGiro = String(req.query.priorizarBaixoGiro ?? 'true').toLowerCase() !== 'false';
      const maxVendas90d = req.query.maxVendas90d !== undefined && req.query.maxVendas90d !== ''
        ? Number(req.query.maxVendas90d)
        : null;
      const minEstoque = req.query.minEstoque !== undefined && req.query.minEstoque !== ''
        ? Number(req.query.minEstoque)
        : 1;
      const limit = Number(req.query.limit) || 30;
      const force = String(req.query.force || '').toLowerCase() === 'true';
      const baseUrl = String(process.env.PUBLIC_BASE_URL || process.env.BELAFARMA_PUBLIC_URL || `${req.protocol}://${req.get('host') || ''}`).replace(/\/+$/, '');

      const dados = await service.consultarProdutosAtendimento({
        q,
        eans,
        categoria,
        apenasEmEstoque,
        apenasComImagem,
        apenasFotoPropria,
        priorizarBaixoGiro,
        maxVendas90d,
        minEstoque,
        limit,
        force,
        baseUrl
      });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuReadOnly] Erro em /produtos-atendimento:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  // 3) Faltas importantes (Digifarma zero-duplicidade + faltas manuais do balcão)
  router.get('/faltas-importantes', async (req, res) => {
    try {
      const dados = await service.listarFaltasImportantes({
        limit: req.query.limit,
        minVendas90d: req.query.minVendas90d,
        maxEstoque: req.query.maxEstoque,
        categoria: req.query.categoria,
        force: String(req.query.force || '').toLowerCase() === 'true'
      });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuReadOnly] Erro em /faltas-importantes:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  // 4) Pedidos recentes (BelaPed + orders) + NFs de entrada recentes do Digifarma
  router.get('/pedidos-recentes', async (req, res) => {
    try {
      const dados = await service.listarPedidosRecentes({ dias: req.query.dias });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuReadOnly] Erro em /pedidos-recentes:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  // 5) Portais, pedidos mínimos, regras comerciais e equivalências (sem credenciais)
  router.get('/portais-regras', (req, res) => {
    try {
      const dados = service.obterPortaisERegras();
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuReadOnly] Erro em /portais-regras:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  // 6) Economia Real Retroativa por NF (Digifarma)
  router.get('/economia-retroativa', async (req, res) => {
    try {
      const dados = await service.obterEconomiaRetroativa({
        dias: req.query.dias,
        distribuidora: req.query.distribuidora
      });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuReadOnly] Erro em /economia-retroativa:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  // 7) Fechamento de caixa de um dia específico (padrão: ontem em BRT)
  router.get('/fechamento', async (req, res) => {
    try {
      const dados = await diretorService.obterFechamento({ data: req.query.data });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuReadOnly] Erro em /fechamento:', err.message);
      return res.status(status).json({ sucesso: false, erro: err.message });
    }
  });

  // 8) Lista de fechamentos de caixa dos últimos N dias (mais recente primeiro)
  router.get('/fechamentos', async (req, res) => {
    try {
      const dados = await diretorService.listarFechamentos({ dias: req.query.dias });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuReadOnly] Erro em /fechamentos:', err.message);
      return res.status(status).json({ sucesso: false, erro: err.message });
    }
  });

  // 9) Resumo de vendas por período
  router.get('/vendas-resumo', async (req, res) => {
    try {
      const dados = await diretorService.obterVendasResumo({
        dataInicio: req.query.dataInicio,
        dataFim: req.query.dataFim
      });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuReadOnly] Erro em /vendas-resumo:', err.message);
      return res.status(status).json({ sucesso: false, erro: err.message });
    }
  });

  // 10) Resumo agregado do crediário (zero dados pessoais)
  router.get('/crediario-resumo', (req, res) => {
    try {
      const dados = diretorService.obterCrediarioResumo();
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuReadOnly] Erro em /crediario-resumo:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  // 11) Resumo agregado do estoque
  router.get('/estoque-resumo', async (req, res) => {
    try {
      const dados = await diretorService.obterEstoqueResumo();
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuReadOnly] Erro em /estoque-resumo:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  // 12) Escrita escopada (Issue #50): Claudio registra produto em falta (cadastrado ou não cadastrado)
  router.post('/faltas-registrar', (req, res) => {
    try {
      const dados = claudioService.registrarFaltaClaudio(req.body || {});
      return res.status(dados.deduplicado ? 200 : 201).json({ sucesso: true, ...dados });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuClaudio] Erro em POST /faltas-registrar:', err.message);
      return res.status(status).json({ sucesso: false, erro: err.message });
    }
  });

  // 13) Escrita escopada (Issue #52): Claudio envia pedido fechado no WhatsApp para fila do PDV
  router.post('/pedidos', (req, res) => {
    try {
      const dados = claudioService.receberPedidoClaudio(req.body || {});
      return res.status(dados.duplicado ? 200 : 201).json({ sucesso: true, ...dados });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuClaudio] Erro em POST /pedidos:', err.message);
      return res.status(status).json({ sucesso: false, erro: err.message });
    }
  });

  // 14) Ponte WhatsApp 24/7 (Belinha <-> Caju): status, inbox e outbox com whitelist
  router.get('/whatsapp/status', (req, res) => {
    try {
      const dados = whatsappBridge.obterStatus();
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[ClaudioBridge] Erro em GET /whatsapp/status:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  router.get('/whatsapp/inbox', async (req, res) => {
    try {
      const dados = await whatsappBridge.aguardarNovasMensagens({
        status: req.query.status || 'novo',
        limit: req.query.limit || 30,
        waitMs: req.query.waitMs || 0
      });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[ClaudioBridge] Erro em GET /whatsapp/inbox:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  router.post('/whatsapp/outbox', async (req, res) => {
    try {
      const dados = await whatsappBridge.enviarOutbox(req.body || {});
      return res.status(dados.duplicado ? 200 : 201).json({ sucesso: true, ...dados });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[ClaudioBridge] Erro em POST /whatsapp/outbox:', err.message);
      return res.status(status).json({ sucesso: false, erro: err.message });
    }
  });

  // 15) Sinal de intervenção humana no PDV (foto de produto, farmacêutico, Pix, receita, etc.)
  router.post('/atendimento/chamar-humano', (req, res) => {
    try {
      const dados = claudioService.criarChamadoHumano(req.body || {});
      return res.status(dados.duplicado ? 200 : 201).json({ sucesso: true, ...dados });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuClaudio] Erro em POST /atendimento/chamar-humano:', err.message);
      return res.status(status).json({ sucesso: false, erro: err.message });
    }
  });

  // 16) Laboratório de Treinamento do Claudio (Sandbox 90d, ZERO PII, zero envio WhatsApp)
  router.get('/treinamento', (req, res) => {
    try {
      const dados = trainingService.obterResumoTreinamentoCaju();
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuTraining] Erro em GET /treinamento:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  router.get('/treinamento/pendentes', (req, res) => {
    try {
      const incluirRefazer = req.query.incluirRefazer === undefined
        ? true
        : String(req.query.incluirRefazer).toLowerCase() !== 'false';
      const dados = trainingService.listarPendentesParaClaudio({
        limit: req.query.limit || 10,
        incluirRefazer
      });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuTraining] Erro em GET /treinamento/pendentes:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  router.get('/treinamento/media/:filename', (req, res) => {
    try {
      const fullPath = trainingService.resolveSafeMediaPath(req.params.filename);
      if (!fullPath) {
        return res.status(404).json({ sucesso: false, erro: 'Mídia não encontrada.' });
      }
      return res.sendFile(path.resolve(fullPath));
    } catch (err) {
      console.error('[CajuTraining] Erro em GET /treinamento/media:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  router.post('/treinamento/responder', (req, res) => {
    try {
      const dados = trainingService.registrarRespostaClaudioSandbox(req.body || {});
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuTraining] Erro em POST /treinamento/responder:', err.message);
      return res.status(status).json({ sucesso: false, erro: err.message });
    }
  });

  // 17) Issue #62 — Busca unificada de produtos pedidos (pedidos, carrinhos e NFs)
  router.get('/produtos-pedidos', (req, res) => {
    try {
      const dados = buscarProdutosPedidos(db, {
        q: req.query.q || '',
        dias: req.query.dias ?? 30,
        status: req.query.status || 'TODOS',
        distribuidora: req.query.distribuidora || '',
        limit: Number(req.query.limit) || 50
      });
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuBelaped] Erro em GET /produtos-pedidos:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  // 18) Issue #62 — Orquestração assíncrona dos 6 robôs BelaPed (cotar, consultar carrinhos e adicionar SEM limpar/finalizar)
  router.post('/belaped/cotar', (req, res) => {
    try {
      const job = belapedService.iniciarCotacao(req.body || {});
      return res.status(202).json({ sucesso: true, ...job });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuBelaped] Erro em POST /belaped/cotar:', err.message);
      return res.status(status).json({
        sucesso: false,
        erro: err.message,
        ...(err.detalhes ? { detalhes: err.detalhes } : {})
      });
    }
  });

  router.post('/belaped/carrinho/adicionar', (req, res) => {
    try {
      const job = belapedService.iniciarAdicaoCarrinho(req.body || {});
      return res.status(202).json({ sucesso: true, ...job });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuBelaped] Erro em POST /belaped/carrinho/adicionar:', err.message);
      return res.status(status).json({
        sucesso: false,
        erro: err.message,
        ...(err.detalhes ? { detalhes: err.detalhes } : {})
      });
    }
  });

  router.post('/belaped/carrinhos/consultar', (req, res) => {
    try {
      const job = belapedService.iniciarConsultaCarrinhos(req.body || {});
      return res.status(202).json({ sucesso: true, ...job });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuBelaped] Erro em POST /belaped/carrinhos/consultar:', err.message);
      return res.status(status).json({
        sucesso: false,
        erro: err.message,
        ...(err.detalhes ? { detalhes: err.detalhes } : {})
      });
    }
  });

  router.get('/belaped/jobs', (req, res) => {
    try {
      const dados = belapedService.listarJobs(req.query.limit || 20);
      return res.json({ sucesso: true, ...dados });
    } catch (err) {
      console.error('[CajuBelaped] Erro em GET /belaped/jobs:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  router.get('/belaped/jobs/:jobId', (req, res) => {
    try {
      const job = belapedService.obterJob(req.params.jobId);
      if (!job) {
        return res.status(404).json({ sucesso: false, erro: 'Job BelaPed não encontrado.' });
      }
      return res.json({ sucesso: true, ...job });
    } catch (err) {
      console.error('[CajuBelaped] Erro em GET /belaped/jobs/:jobId:', err.message);
      return res.status(500).json({ sucesso: false, erro: err.message });
    }
  });

  // 19) Issue #63 — Recebimento idempotente de rodadas de promoções de fornecedores (Bela -> Belinha)
  router.post('/promocoes-fornecedores/rodada', (req, res) => {
    try {
      const dados = belaPromocoesService.registrarRodada(req.body || {});
      return res.status(dados.duplicada ? 200 : 201).json({ sucesso: true, ...dados });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[BelaPromocoes] Erro em POST /promocoes-fornecedores/rodada:', err.message);
      return res.status(status).json({ sucesso: false, erro: err.message });
    }
  });

  // 20) Issue #55 — Conferência de comprovante Pix via motor pix-bot (sem logar base64/PII)
  router.post('/pix/verificar-comprovante', async (req, res) => {
    try {
      if (!checkPixRateLimit()) {
        return res.status(429).json({
          sucesso: false,
          erro: 'Muitas verificações em curto espaço de tempo. Aguarde um minuto e tente novamente.'
        });
      }

      const body = req.body || {};
      let base64 = body.imageBase64 || body.base64 || '';
      let mimeType = body.mimeType || '';

      if (!base64 && body.mediaFilename) {
        const safePath = trainingService.resolveSafeMediaPath(String(body.mediaFilename));
        if (!safePath || !fs.existsSync(safePath)) {
          return res.status(404).json({ sucesso: false, erro: 'Mídia referenciada não encontrada.' });
        }
        const buf = fs.readFileSync(safePath);
        base64 = buf.toString('base64');
      }

      const resultado = await pixBotService.verifyReceiptForApi({
        base64,
        mimeType,
        expectedValue: body.valorEsperado ?? body.expectedValue ?? null,
        pedidoId: body.pedidoId || null,
        pedidoExternoId: body.pedidoExternoId || null,
        phone: body.telefone || body.phone || '',
        claudioService
      });

      return res.status(200).json({ sucesso: true, ...resultado });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('[CajuPix] Erro em POST /pix/verificar-comprovante:', err.message);
      return res.status(status).json({ sucesso: false, erro: err.message });
    }
  });

  return router;
}

module.exports = createCajuReadonlyRouter;
module.exports.criarMiddlewareAuthCaju = criarMiddlewareAuthCaju;
