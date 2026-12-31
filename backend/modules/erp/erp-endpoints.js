/**
 * Belinha ERP - Express Endpoints
 * Rotas da API REST do ERP Nativo Independente
 */

const express = require('express');
const router = express.Router();

const multer = require('multer');
const uploadXml = multer({ limits: { fileSize: 15 * 1024 * 1024 } }); // 15MB

const {
  buscarProdutos,
  buscarProdutosPaginados,
  obterMetricasEstoque,
  obterProdutoPorCodigo,
  cadastrarProduto,
  atualizarPrecoEEstoque,
  vincularCodigoBarrasProduto
} = require('./erp-products.service');

const {
  registrarVenda,
  cancelarVenda,
  cancelarItemVenda,
  registrarMovimentacaoCaixa,
  listarMovimentacoesCaixa,
  criarPreVenda,
  listarPreVendas,
  obterPreVenda,
  cancelarPreVenda,
  consumirPreVenda,
  consultarStatusCrediarioCliente
} = require('./erp-pos.service');

const {
  listarVendas,
  obterVendaDetalhada,
  obterResumoCaixaDoDia,
  obterBairrosMaisPedidos,
  obterRelatorioAnaliticoEntregas,
  atualizarEntregaVenda
} = require('./erp-sales.service');

const {
  executarMigracaoErp,
  getMigrationHistory
} = require('./erp-migration.service');

const {
  processarPreviewNfe,
  confirmarImportacaoNfe,
  listarNotasEntrada,
  obterNotaDetalhada,
  sincronizarComprasDigifarma,
  reenviarXmlNfeEntradaAoDigifarma,
  obterResumoXmlMirrorEntradaMes,
  sincronizarXmlsNfeEntradaMes
} = require('./erp-nfe-inbound.service');

const {
  obterConfiguracoesFiscais,
  salvarConfiguracoesFiscais,
  emitirCupomFiscal,
  obterDanfeNfce,
  cancelarCupomFiscal,
  listarCuponsEmitidos,
  consultarStatusSefaz
} = require('./erp-fiscal.service');

const {
  sincronizarVendaDigifarma,
  atualizarNfceAutorizadaDigifarma,
  sincronizarMovimentacaoCaixaDigifarma
} = require('./erp-digifarma-sales-sync.service');

const {
  calcularRbt12EAliquotas,
  processarApuracaoFiscal,
  quickFixProdutoFiscal,
  gerarSpedFiscalEfd,
  exportarRelatorioContabilCsv,
  auditarFechamentoFiscal,
  gerarPacoteContabilZip
} = require('./fiscal-accounting.service');

const { gerarArquivoSintegra } = require('./sintegra.service');

const {
  cadastrarProdutoExpresso,
  listarTarefasSaneamento,
  obterResumoTarefasSaneamento,
  atualizarTarefaSaneamento,
  excluirTarefaSaneamento,
  sanearProdutoECadastrarDigifarma,
  sincronizarPrecosEscalonadosDigifarma,
  obterPrecosEscalonados,
  calcularDescontoEscalonado,
  NCMS_PROVISORIOS
} = require('./erp-express-product.service');

const {
  listarPromocoesComuns,
  salvarPromocaoComum,
  removerPromocaoComum,
  listarPromocoesEscalonadas,
  salvarPromocaoEscalonada,
  removerPromocaoEscalonada
} = require('./erp-promotions.service');

// Busca principal do PDV com equivalentes (Issue #49): motor local zero IA,
// fallback de IA apenas manual (botão) e marcar falta anti-duplicidade.
const {
  buscarComEquivalentes,
  descobrirPrincipioAtivoComIA,
  marcarFalta
} = require('./erp-busca-equivalentes.service');
const { db: erpDb } = require('./erp-database');
const { createCajuClaudioService } = require('../../services/caju-claudio.service');
const { createProductPhotosService } = require('../../services/product-photos.service');
const claudioPedidosService = createCajuClaudioService(erpDb);
const productPhotosService = createProductPhotosService(erpDb);

const { createCaderninhoRouter } = require('./caderninho.service');
const { createRejectedProductsRouter } = require('./rejected-products.service');
const { createPosologyRouter } = require('./posology.service');
const { createSymptomTriageRouter } = require('./symptom-triage.service');

// Ruptura crítica de estoque (Issue #14): lê o cache SQLite
// compras_estoque_cache (backend/database.js) — nunca o Firebird.
const { listarRupturaCritica } = require('../../services/ruptura-critica.service');

// ==========================================

// 1. ROTAS DE PRODUTOS & ESTOQUE
// ==========================================
router.get('/products/stats', (req, res) => {
  try {
    const stats = obterMetricasEstoque();
    res.json({ success: true, data: stats });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/products/catalog', (req, res) => {
  try {
    const { q, page, limit, stockFilter, curve } = req.query;
    const resultado = buscarProdutosPaginados({
      query: q,
      page: parseInt(page, 10) || 1,
      limit: parseInt(limit, 10) || 50,
      stockFilter: stockFilter || 'all',
      curve: curve || 'all'
    });
    res.json({ success: true, ...resultado });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/products', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { limit, onlyWithStock } = req.query;
    const q = req.query.q || req.query.query || '';
    const prods = await buscarProdutos({
      query: q,
      limit: parseInt(limit, 10) || 40,
      onlyWithStock: onlyWithStock === 'true'
    });
    res.json({ success: true, count: prods.length, data: prods });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/products/sync-digifarma', async (req, res) => {
  try {
    const resultado = await executarMigracaoErp({ forceCacheOnly: false });
    // Limpeza e higienização profunda de códigos obsoletos legados
    try {
      const { db } = require('./erp-database');
      db.prepare("DELETE FROM products WHERE code LIKE '%.0'").run();
      db.prepare("UPDATE digifarma_products_cache SET produto_id = SUBSTR(produto_id, 1, INSTR(produto_id, '.0') - 1) WHERE produto_id LIKE '%.0'").run();
      db.prepare("UPDATE pricing_suggestions SET produto_id = SUBSTR(produto_id, 1, INSTR(produto_id, '.0') - 1) WHERE produto_id LIKE '%.0'").run();
      db.prepare("UPDATE tiered_pricing SET product_code = SUBSTR(product_code, 1, INSTR(product_code, '.0') - 1) WHERE product_code LIKE '%.0'").run();
    } catch (eClean) {}
    res.json({ success: true, ...resultado });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Ruptura crítica de estoque (Issue #14) — Curva A/B
// GET /api/erp/estoque/ruptura-critica?curva=A&severidade=TODAS&limit=100
// Lê o cache SQLite compras_estoque_cache (VMD ponderada + curva ABC +
// preço de venda vigente); não consulta o Firebird.
router.get('/estoque/ruptura-critica', (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const db = require('../../database');
    const resultado = listarRupturaCritica(db, {
      curva: req.query.curva,
      severidade: req.query.severidade,
      limit: req.query.limit
    });
    res.json({ success: true, ...resultado });
  } catch (err) {
    console.error('[Ruptura Crítica API] Erro ao listar ruptura crítica:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Busca principal do PDV (F1/barra) com equivalentes Referência/Genérico/
// Similar, tolerância a erro de digitação e ZERO IA (Issue #49).
// GET /api/erp/products/search-equivalents?q=nogalvina&limit=60
router.get('/products/search-equivalents', (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const resultado = buscarComEquivalentes({
      query: req.query.q || req.query.query || '',
      limit: parseInt(req.query.limit, 10) || 60
    });
    res.json({ success: true, count: resultado.data.length, ...resultado });
  } catch (err) {
    console.error('[PDV Busca Equivalentes] Erro na busca local:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Fallback de IA SOMENTE manual (botão "Descobrir princípio ativo (IA)"):
// se o local ou o cache de aliases resolver, nenhuma chamada de IA é feita.
// POST /api/erp/products/search-equivalents/discover-ai { q, limit }
router.post('/products/search-equivalents/discover-ai', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const resultado = await descobrirPrincipioAtivoComIA({
      query: req.body?.q || req.body?.query || '',
      limit: parseInt(req.body?.limit, 10) || 60
    });
    res.json({ success: true, count: resultado.data.length, ...resultado });
  } catch (err) {
    const status = err.code === 'INVALID_QUERY' ? 400
      : err.code === 'AI_UNAVAILABLE' ? 503
      : err.code === 'AI_NOT_FOUND' ? 404
      : 500;
    if (status === 500) console.error('[PDV Busca Equivalentes] Erro no fallback de IA:', err);
    res.status(status).json({ success: false, error: err.message, ai_available: err.code !== 'AI_UNAVAILABLE' });
  }
});

// Marcar falta em 1 clique a partir da busca do PDV, sem duplicar falta
// aberta igual no mesmo dia (grava em shortages, mesmos campos do
// POST /api/shortages). POST /api/erp/shortages/mark
router.post('/shortages/mark', (req, res) => {
  try {
    const resultado = marcarFalta({
      productName: req.body?.productName || req.body?.term || '',
      type: req.body?.type || 'Medicamento',
      notes: req.body?.notes || null,
      userName: req.body?.userName || 'PDV'
    });
    res.status(resultado.created ? 201 : 200).json({ success: true, ...resultado });
  } catch (err) {
    const status = err.code === 'INVALID_QUERY' ? 400 : 500;
    if (status === 500) console.error('[PDV Busca Equivalentes] Erro ao marcar falta:', err);
    res.status(status).json({ success: false, error: err.message });
  }
});

// =========================================================================
// RECEBEDOR DE PEDIDOS DO CLAUDIO (WHATSAPP) NO PDV (Issue #52)
// =========================================================================
router.get('/pedidos-atendimento', (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const dados = claudioPedidosService.listarPedidosAtendimento({
      status: req.query.status || 'ativos',
      limit: req.query.limit || 50
    });
    res.json({ success: true, ...dados });
  } catch (err) {
    console.error('[PDV Pedidos Claudio] Erro ao listar pedidos:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/pedidos-atendimento/:id', (req, res) => {
  try {
    const pedido = claudioPedidosService.obterPedidoAtendimento(req.params.id);
    if (!pedido) {
      return res.status(404).json({ success: false, error: 'Pedido não encontrado.' });
    }
    res.json({ success: true, pedido });
  } catch (err) {
    console.error('[PDV Pedidos Claudio] Erro ao obter pedido:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.patch('/pedidos-atendimento/:id/status', (req, res) => {
  try {
    const pedido = claudioPedidosService.atualizarStatusPedido(req.params.id, {
      status: req.body?.status,
      operador: req.body?.operador || req.user?.name || 'Operador PDV',
      motivo: req.body?.motivo || ''
    });
    res.json({ success: true, pedido });
  } catch (err) {
    const status = err.statusCode || 500;
    if (status >= 500) console.error('[PDV Pedidos Claudio] Erro ao atualizar status:', err.message);
    res.status(status).json({ success: false, error: err.message });
  }
});

// Chamados de intervenção humana (Claudio -> Equipe PDV)
router.get('/claudio-chamados', (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const dados = claudioPedidosService.listarChamadosHumanos({
      status: req.query.status || 'abertos',
      limit: req.query.limit || 40
    });
    res.json({ success: true, ...dados });
  } catch (err) {
    console.error('[PDV Chamados Claudio] Erro ao listar chamados:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.patch('/claudio-chamados/:id/status', (req, res) => {
  try {
    const chamado = claudioPedidosService.atualizarStatusChamadoHumano(req.params.id, {
      status: req.body?.status,
      operador: req.body?.operador || req.user?.name || 'Operador PDV',
      observacao: req.body?.observacao || ''
    });
    res.json({ success: true, chamado });
  } catch (err) {
    const status = err.statusCode || 500;
    if (status >= 500) console.error('[PDV Chamados Claudio] Erro ao atualizar chamado:', err.message);
    res.status(status).json({ success: false, error: err.message });
  }
});

// =========================================================================
// FOTOS PRÓPRIAS DE PRODUTOS POR EAN (Issue #53 — somente operador logado)
// =========================================================================
router.get('/products/photos/missing', (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const baseUrl = String(process.env.PUBLIC_BASE_URL || process.env.BELAFARMA_PUBLIC_URL || `${req.protocol}://${req.get('host') || ''}`).replace(/\/+$/, '');
    const dados = productPhotosService.listProductsForPhotoAudit({
      q: req.query.q || '',
      categoria: req.query.categoria || 'TODOS',
      filtro: req.query.filtro || 'pendentes',
      apenasEmEstoque: String(req.query.apenasEmEstoque ?? 'true').toLowerCase() !== 'false',
      incluirGenericas: String(req.query.incluirGenericas ?? 'true').toLowerCase() !== 'false',
      limit: Number(req.query.limit) || 60,
      baseUrl
    });
    res.json({ success: true, ...dados });
  } catch (err) {
    console.error('[ProductPhotos] Erro ao listar pendentes:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/products/photos/by-ean/:ean', (req, res) => {
  try {
    const baseUrl = String(process.env.PUBLIC_BASE_URL || process.env.BELAFARMA_PUBLIC_URL || `${req.protocol}://${req.get('host') || ''}`).replace(/\/+$/, '');
    const foto = productPhotosService.getOwnPhotoByEan(req.params.ean, { baseUrl });
    res.json({ success: true, photo: foto });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/products/photos/upload', (req, res) => {
  try {
    const body = req.body || {};
    const saved = productPhotosService.saveOwnPhoto({
      ean: body.ean,
      produtoId: body.produtoId || null,
      productName: body.productName || '',
      imageBase64: body.imageBase64 || body.base64 || '',
      mimeType: body.mimeType || '',
      uploadedBy: (req.user && req.user.name) || body.uploadedBy || 'Operador'
    });
    const baseUrl = String(process.env.PUBLIC_BASE_URL || process.env.BELAFARMA_PUBLIC_URL || `${req.protocol}://${req.get('host') || ''}`).replace(/\/+$/, '');
    res.status(201).json({
      success: true,
      photo: {
        ...saved,
        imagemUrl: `${baseUrl}${saved.relativeUrl}`
      }
    });
  } catch (err) {
    const status = err.statusCode || 500;
    if (status >= 500) console.error('[ProductPhotos] Erro no upload:', err.message);
    res.status(status).json({ success: false, error: err.message });
  }
});

router.delete('/products/photos/:ean', (req, res) => {
  try {
    const result = productPhotosService.removeOwnPhoto(req.params.ean);
    res.json({ success: true, ...result });
  } catch (err) {
    const status = err.statusCode || 500;
    if (status >= 500) console.error('[ProductPhotos] Erro ao remover foto:', err.message);
    res.status(status).json({ success: false, error: err.message });
  }
});

router.get('/products/:code', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const prod = await obterProdutoPorCodigo(req.params.code);
    if (!prod) {
      return res.status(404).json({ success: false, error: 'Produto não encontrado.' });
    }
    res.json({ success: true, data: prod });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/products/link-barcode', async (req, res) => {
  try {
    const { product_code, new_barcode } = req.body;
    if (!product_code || !new_barcode) {
      return res.status(400).json({ success: false, error: 'Código do produto e novo código de barras são obrigatórios.' });
    }
    const updated = await vincularCodigoBarrasProduto(product_code, new_barcode);
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/products', async (req, res) => {
  try {
    const novo = await cadastrarProduto(req.body);
    res.status(201).json({ success: true, data: novo });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.patch('/products/:code', async (req, res) => {
  try {
    const updated = await atualizarPrecoEEstoque(req.params.code, req.body || {});
    res.json({ success: true, data: updated });
  } catch (err) {
    const status = /não encontrado/i.test(err.message || '') ? 404 : 400;
    res.status(status).json({ success: false, error: err.message });
  }
});

// ==========================================
// 2. ROTAS DE FRENTE DE CAIXA (PDV)
// ==========================================

/**
 * Identificação Rápida de Vendedor por Chave de Acesso (< 2ms)
 * Permite identificar o vendedor sem travar o caixa.
 */
router.post('/pos/identify-seller', (req, res) => {
  try {
    const security = require('../../security');
    const { db } = require('./erp-database');

    const rateCheck = security.checkLoginRateLimit(req);
    if (!rateCheck.allowed) {
      return res.status(429).json({
        success: false,
        error: `Muitas tentativas incorretas. Aguarde ${Math.ceil(rateCheck.retryAfterSec / 60)} minuto(s) e tente novamente.`
      });
    }

    const { accessKey } = req.body || {};
    if (!accessKey) {
      return res.status(400).json({ success: false, error: 'Chave de acesso não informada.' });
    }

    const keyStr = String(accessKey).trim();
    const MASTER_KEY = process.env.MASTER_ACCESS_KEY || 'belafarma2024';

    let seller = null;

    // 1. Testa Chave Master
    if (security.verifyAccessKey(keyStr, MASTER_KEY)) {
      seller = {
        id: 'master-admin',
        name: 'Administrador Bela',
        role: 'Administrador',
        jobRole: 'Gerente'
      };
    } else {
      // 2. Procura nos usuários cadastrados no banco
      const allUsers = db.prepare('SELECT id, name, role, jobRole, accessKey, accessKeyHash FROM users').all();
      const matchedUser = allUsers.find(u => security.verifyAccessKey(keyStr, u.accessKey, u.accessKeyHash));

      if (matchedUser) {
        seller = {
          id: matchedUser.id,
          name: matchedUser.name,
          role: matchedUser.role,
          jobRole: matchedUser.jobRole || 'Vendedor'
        };
      }
    }

    if (seller) {
      security.clearLoginFailures(req);
      const token = security.signToken(seller);
      security.setAuthCookie(req, res, token);
      return res.json({ success: true, seller, token });
    }

    security.recordLoginFailure(req);
    return res.status(401).json({ success: false, error: 'Chave de acesso não encontrada ou incorreta.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/pos/checkout', async (req, res) => {
  try {
    const userName = req.headers['x-user-name'] || req.body.user_name || req.body.seller_name || 'Caixa';
    const resultado = registrarVenda({
      ...req.body,
      user_name: userName
    });

    const { emit_nfce, customer_cpf, customer_name, force_contingency, contingency } = req.body;
    let danfe = null;
    let fiscalResult = null;

    if (emit_nfce) {
      try {
        const isOfflineForced = Boolean(force_contingency || contingency);
        danfe = await emitirCupomFiscal(resultado.sale_id, {
          customer_cpf,
          customer_name,
          contingency: isOfflineForced,
          contingency_reason: isOfflineForced ? 'Operação em Contingência Offline (Sem Internet no Terminal)' : undefined
        });
        if (danfe && danfe.non_fiscal) {
          fiscalResult = { success: true, non_fiscal: true };
          console.log(`[Belinha PDV] ℹ️ Venda ${resultado.sale_id} concluída como Cupom Não Fiscal (itens sem cadastro fiscal)`);
        } else if (danfe) {
          fiscalResult = {
            success: true,
            chave: danfe.access_key || danfe.chave_acesso,
            nfe_number: danfe.nfe_number,
            serie: danfe.nfe_series,
            protocolo: danfe.protocol_number,
            url_qrcode: danfe.qr_code_url,
            status: danfe.fiscal_status
          };
          console.log(`[Belinha PDV] ✅ NFC-e #${danfe.nfe_number} emitida com sucesso (${danfe.fiscal_status}) para venda ${resultado.sale_id}`);
        }
      } catch (fiscalErr) {
        console.warn(`[Belinha PDV] ⚠️ Falha ao emitir NFC-e para venda ${resultado.sale_id}:`, fiscalErr.message);
        fiscalResult = {
          success: false,
          error: fiscalErr.message,
          error_message: fiscalErr.message
        };
        // Grava status ERRO e motivo no banco para rastreio e reenvio na tela de vendas
        try {
          const { db } = require('./erp-database');
          db.prepare(`
            UPDATE sales 
            SET fiscal_status = 'ERRO',
                contingency_reason = ?,
                customer_cpf = COALESCE(?, customer_cpf),
                customer_name = COALESCE(?, customer_name)
            WHERE id = ?
          `).run(fiscalErr.message.substring(0, 255), customer_cpf || null, customer_name || null, resultado.sale_id);
        } catch (dbErr) {}
      }
    }

    const isCrediarioCheckout = Array.isArray(resultado.payments) && resultado.payments.some(p =>
      String(p.payment_method || '').toUpperCase().includes('CREDIARIO')
    );

    if (isCrediarioCheckout) {
      const syncPromise = sincronizarVendaDigifarma(resultado, fiscalResult).catch(syncErr => {
        console.log(`[Belinha PDV] ℹ️ Digifarma crediario sync: ${syncErr.message}`);
        return { success: false, fichario_synced: false, error: syncErr.message };
      });

      const digifarmaSyncResult = await Promise.race([
        syncPromise,
        new Promise(resolve => setTimeout(() => resolve({ pending: true }), 4500))
      ]);

      return res.status(201).json({
        ...resultado,
        fiscal: fiscalResult || (emit_nfce ? { status: 'ERRO' } : null),
        danfe: danfe || null,
        digifarma: digifarmaSyncResult
      });
    }

    // Retorna a resposta ao PDV com danfe completo pronto para impressão térmica com QR Code
    res.status(201).json({
      ...resultado,
      fiscal: fiscalResult || (emit_nfce ? { status: 'ERRO' } : null),
      danfe: danfe || null
    });

    // Sincronização com o Digifarma em segundo plano (com os dados fiscais emitidos)
    setImmediate(async () => {
      try {
        await sincronizarVendaDigifarma(resultado, fiscalResult);
      } catch (syncErr) {
        console.log(`[Belinha PDV] ℹ️ Digifarma background sync: ${syncErr.message}`);
      }
    });
  } catch (err) {
    console.error('[Belinha PDV /pos/checkout ERROR]:', err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// Reprocessar todas as vendas pendentes para o Digifarma
router.post('/pos/digifarma/sync-pending', async (req, res) => {
  try {
    const { reprocessarVendasPendentesDigifarma } = require('./erp-digifarma-sales-sync.service');
    const result = await reprocessarVendasPendentesDigifarma();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Reprocessar uma venda específica para o Digifarma
router.post('/pos/digifarma/sync/:saleId', async (req, res) => {
  try {
    const { db } = require('./erp-database');
    const { sincronizarVendaDigifarma } = require('./erp-digifarma-sales-sync.service');
    const s = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.saleId);
    if (!s) {
      return res.status(404).json({ success: false, error: 'Venda não encontrada' });
    }
    const items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(s.id);
    const payments = db.prepare('SELECT * FROM sale_payments WHERE sale_id = ?').all(s.id);

    const fiscalInfo = s.fiscal_status === 'AUTORIZADA' ? {
      success: true,
      chave: s.access_key,
      nfe_number: s.nfe_number,
      serie: s.nfe_series || 1,
      protocolo: s.protocol_number,
      url_qrcode: s.qr_code_url
    } : null;

    let lpCred = null;
    try {
      lpCred = db.prepare('SELECT card_id, buyer_name, due_date FROM crediario_local_purchases WHERE sale_id = ? LIMIT 1').get(s.id);
    } catch (_) {}

    const syncResult = await sincronizarVendaDigifarma({
      sale_id: s.id,
      sale_date: s.sale_date,
      items,
      payments,
      total_items_value: s.total_items_value,
      discount_value: s.discount_value,
      total_value: s.total_value,
      user_name: s.user_name || s.seller_name || 'Caixa',
      customer_id: s.customer_id || null,
      customer_name: s.customer_name || null,
      customer_cpf: s.customer_cpf || null,
      card_id: lpCred?.card_id || null,
      buyer_name: lpCred?.buyer_name || '',
      due_date: lpCred?.due_date || null
    }, fiscalInfo);

    res.json(syncResult);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/pos/cancel/:id', async (req, res) => {
  try {
    const userName = req.headers['x-user-name'] || req.body.user_name || 'Admin';
    const resultado = await cancelarVenda(req.params.id, {
      user_name: userName,
      reason: req.body.reason || 'Cancelamento solicitado no caixa'
    });
    res.json(resultado);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Excluir / Estornar individualmente um item de venda já realizada (Padrão Digifarma)
router.post('/pos/sales/:saleId/items/:itemId/cancel', async (req, res) => {
  try {
    const userName = req.headers['x-user-name'] || req.body.user_name || 'Caixa';
    const resultado = await cancelarItemVenda(req.params.saleId, req.params.itemId, {
      user_name: userName,
      reason: req.body.reason || 'Devolução/Exclusão de item no caixa'
    });
    res.json(resultado);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/sales/:saleId/items/:itemId/cancel', async (req, res) => {
  try {
    const userName = req.headers['x-user-name'] || req.body.user_name || 'Caixa';
    const resultado = await cancelarItemVenda(req.params.saleId, req.params.itemId, {
      user_name: userName,
      reason: req.body.reason || 'Devolução/Exclusão de item no caixa'
    });
    res.json(resultado);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Atualizar status de entrega (Entrega vs Venda Local, bairro e canal) de uma venda
const handleUpdateSaleDelivery = (req, res) => {
  try {
    const resultado = atualizarEntregaVenda(req.params.saleId, {
      is_delivery: req.body?.is_delivery,
      delivery_neighborhood: req.body?.delivery_neighborhood,
      delivery_channel: req.body?.delivery_channel
    });
    res.json(resultado);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
};

router.patch('/sales/:saleId/delivery', handleUpdateSaleDelivery);
router.patch('/pos/sales/:saleId/delivery', handleUpdateSaleDelivery);

// Movimentações de Caixa (Sangria e Suprimento)
router.post('/pos/cash-movement', async (req, res) => {
  try {
    const { movement_type, amount, reason, user_name } = req.body;
    const mov = registrarMovimentacaoCaixa({
      movement_type,
      amount,
      reason,
      user_name: user_name || req.headers['x-user-name'] || 'Caixa'
    });

    // Dispara sincronização em segundo plano com o CAIXA do Digifarma
    sincronizarMovimentacaoCaixaDigifarma(mov).then(syncRes => {
      const { db } = require('./erp-database');
      if (syncRes && syncRes.success) {
        db.prepare(`
          UPDATE cash_movements 
          SET digifarma_sync_status = 'SINCRONIZADO',
              digifarma_caixa_id = ?
          WHERE id = ?
        `).run(syncRes.caixa_id, mov.id);
      } else {
        db.prepare(`
          UPDATE cash_movements 
          SET digifarma_sync_status = 'FALHA',
              digifarma_sync_error = ?
          WHERE id = ?
        `).run(syncRes?.error || 'Erro desconhecido', mov.id);
      }
    }).catch(err => {
      console.warn('[PDV Movimentação] ⚠️ Falha na sincronização assíncrona com Digifarma:', err.message);
    });

    res.json(mov);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/pos/cash-movements', (req, res) => {
  try {
    const { date } = req.query;
    const resultado = listarMovimentacoesCaixa(date);
    res.json({ success: true, data: resultado });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Consulta de Crediário e Limite do Cliente
router.get('/pos/customer-credit/:term', (req, res) => {
  try {
    const info = consultarStatusCrediarioCliente(req.params.term);
    if (!info) {
      return res.status(404).json({ success: false, error: 'Cliente não encontrado no cadastro de crediário.' });
    }
    res.json({ success: true, data: info });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Pré-Vendas e Orçamentos (Balcão / WhatsApp)
router.post('/pos/pre-sales', (req, res) => {
  try {
    const resultado = criarPreVenda(req.body);
    res.json(resultado);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/pos/pre-sales', (req, res) => {
  try {
    const { status, limit } = req.query;
    const lista = listarPreVendas({ status, limit: parseInt(limit, 10) || 30 });
    res.json({ success: true, data: lista });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/pos/pre-sales/:id', (req, res) => {
  try {
    const ps = obterPreVenda(req.params.id);
    if (!ps) {
      return res.status(404).json({ success: false, error: 'Pré-venda não encontrada.' });
    }
    res.json({ success: true, data: ps });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/pos/pre-sales/:id/consume', (req, res) => {
  try {
    const { sale_id } = req.body;
    const resultado = consumirPreVenda(req.params.id, sale_id);
    res.json(resultado);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/pos/pre-sales/:id', (req, res) => {
  try {
    const resultado = cancelarPreVenda(req.params.id);
    res.json(resultado);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/pos/pre-sales/:id/cancel', (req, res) => {
  try {
    const resultado = cancelarPreVenda(req.params.id);
    res.json(resultado);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Caderninho do Balcão (anotações rápidas por nome; só entra na venda ao pagar)
router.use(
  '/pos/caderninho',
  createCaderninhoRouter(null, {
    emitirCupomFiscalFn: emitirCupomFiscal,
    sincronizarVendaDigifarmaFn: sincronizarVendaDigifarma
  })
);

// Produtos Recusados no PDV (análise de preço fora de mercado / concorrência)
router.use('/pos/rejected-products', createRejectedProductsRouter());

// ==========================================
// CADASTRO EXPRESSO & SANEAMENTO FISCAL (PDV)
// ==========================================
router.post('/pos/quick-product', async (req, res) => {
  try {
    const userName = req.headers['x-user-name'] || req.body.user_name || 'Caixa';
    const prod = await cadastrarProdutoExpresso({
      ...req.body,
      user_name: userName
    });
    res.status(201).json({ success: true, product: prod });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==========================================
// PRODUTOS EXPRESSOS (BIPADOS NO PDV) & SANEAMENTO
// ==========================================
router.get('/sanitization/tasks', (req, res) => {
  try {
    const { status, q, limit } = req.query;
    const tasks = listarTarefasSaneamento({
      status: status || 'TODOS',
      query: q || '',
      limit: parseInt(limit, 10) || 200
    });
    res.json({ success: true, tasks });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/sanitization/tasks/summary', (req, res) => {
  try {
    const summary = obterResumoTarefasSaneamento();
    res.json({ success: true, summary });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/sanitization/tasks', async (req, res) => {
  try {
    const userName = req.headers['x-user-name'] || req.body.user_name || 'Caixa';
    const result = await cadastrarProdutoExpresso({
      ...req.body,
      user_name: userName
    });
    res.json({ success: true, product: result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/sanitization/tasks/:id', (req, res) => {
  try {
    const updated = atualizarTarefaSaneamento(parseInt(req.params.id, 10), req.body);
    res.json({ success: true, task: updated });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/sanitization/tasks/:id', (req, res) => {
  try {
    const result = excluirTarefaSaneamento(parseInt(req.params.id, 10));
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/sanitization/tasks/:id/resolve', async (req, res) => {
  try {
    const userName = req.headers['x-user-name'] || req.body.user_name || 'Gerente';
    const result = await sanearProdutoECadastrarDigifarma(parseInt(req.params.id, 10), {
      ...req.body,
      user_name: userName
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==========================================
// PREÇOS ESCALONADOS (DESCONTO_ESCALONADO) & PROMOÇÕES
// ==========================================
router.get('/pos/tiered-pricing', (req, res) => {
  try {
    const rules = obterPrecosEscalonados();
    res.json({ success: true, rules });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/pos/sync-tiered-pricing', async (req, res) => {
  try {
    const result = await sincronizarPrecosEscalonadosDigifarma();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// --- Gestão Centralizada de Promoções com Validade ---

// Promoções Comuns (Preço De / Por)
router.get('/promotions/common', (req, res) => {
  try {
    const apenasAtivas = req.query.ativas === 'true' || req.query.ativas === '1';
    const busca = req.query.q || '';
    const items = listarPromocoesComuns({ apenasAtivas, busca });
    res.json({ success: true, count: items.length, items });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/promotions/common', async (req, res) => {
  try {
    const result = await salvarPromocaoComum(req.body);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/promotions/common/:code', async (req, res) => {
  try {
    const result = await removerPromocaoComum(req.params.code);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Promoções Escalonadas (Leve X por R$ Y)
router.get('/promotions/tiered', (req, res) => {
  try {
    const apenasAtivas = req.query.ativas === 'true' || req.query.ativas === '1';
    const busca = req.query.q || '';
    const items = listarPromocoesEscalonadas({ apenasAtivas, busca });
    res.json({ success: true, count: items.length, items });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function statusErroPromocaoEscalonada(err) {
  const message = err && err.message ? err.message : '';
  if (/não encontrad/i.test(message)) return 404;
  if (/já existe outra promoção/i.test(message)) return 409;
  return 400;
}

router.get('/promotions/tiered/:id', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const item = listarPromocoesEscalonadas().find(rule => rule.id === id);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Regra escalonada não encontrada.' });
    }
    res.json({ success: true, item });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/promotions/tiered', async (req, res) => {
  try {
    const result = await salvarPromocaoEscalonada(req.body || {});
    res.status(result.created ? 201 : 200).json(result);
  } catch (err) {
    res.status(statusErroPromocaoEscalonada(err)).json({ success: false, error: err.message });
  }
});

// Update explícito (o POST com id continua aceito por compatibilidade).
router.put('/promotions/tiered/:id', async (req, res) => {
  try {
    const result = await salvarPromocaoEscalonada({
      ...(req.body || {}),
      id: parseInt(req.params.id, 10)
    });
    res.json(result);
  } catch (err) {
    res.status(statusErroPromocaoEscalonada(err)).json({ success: false, error: err.message });
  }
});

router.delete('/promotions/tiered/:id', async (req, res) => {
  try {
    const result = await removerPromocaoEscalonada(parseInt(req.params.id, 10));
    res.json(result);
  } catch (err) {
    res.status(statusErroPromocaoEscalonada(err)).json({ success: false, error: err.message });
  }
});

// ==========================================
// 3. ROTAS DE VENDAS & FECHAMENTO DIÁRIO
// ==========================================
router.get('/sales/delivery-neighborhoods', (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 8;
    const data = obterBairrosMaisPedidos(limit);
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/sales/delivery-analytics', (req, res) => {
  try {
    const { dataInicio, dataFim } = req.query;
    const data = obterRelatorioAnaliticoEntregas({ dataInicio, dataFim });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/sales', (req, res) => {
  try {
    const { dataInicio, dataFim, status, paymentMethod, deliveryType, limit, offset } = req.query;
    const vendas = listarVendas({
      dataInicio,
      dataFim,
      status,
      paymentMethod,
      deliveryType: deliveryType || 'TODOS',
      limit: parseInt(limit, 10) || 150,
      offset: parseInt(offset, 10) || 0
    });

    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const todayLocal = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const dateRef = dataInicio || dataFim || todayLocal;
    const resumo = obterResumoCaixaDoDia(dateRef);

    res.json({
      success: true,
      count: vendas.length,
      data: vendas,
      resumo
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/sales/summary/day', (req, res) => {
  try {
    const { date } = req.query;
    const resumo = obterResumoCaixaDoDia(date);
    res.json({ success: true, data: resumo });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/sales/:id', (req, res) => {
  try {
    const venda = obterVendaDetalhada(req.params.id);
    if (!venda) {
      return res.status(404).json({ success: false, error: 'Venda não encontrada.' });
    }
    res.json({ success: true, data: venda });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/sales/:id/receipt-data', async (req, res) => {
  try {
    const QRCode = require('qrcode');
    const venda = obterVendaDetalhada(req.params.id);
    if (!venda) {
      return res.status(404).json({ success: false, error: 'Venda não encontrada.' });
    }

    // Se a venda possui QR Code fiscal oficial da NFC-e (SEFAZ), usa a URL oficial
    let qrPayload = venda.qr_code_url;
    if (!qrPayload) {
      // Padrão Digifarma: QR Code de conferência e autenticidade da notinha
      qrPayload = `https://chatbot-jtsj.onrender.com/cupom/${venda.id}?data=${encodeURIComponent(venda.sale_date)}&total=${venda.total_value}&cnpj=33614820000101`;
    }

    let qrCodeBase64 = '';
    try {
      qrCodeBase64 = await QRCode.toDataURL(qrPayload, {
        width: 150,
        margin: 1,
        color: { dark: '#000000', light: '#ffffff' }
      });
    } catch (eQr) {
      console.warn('[Receipt Data] Falha ao gerar QR Code base64:', eQr.message);
    }

    res.json({
      success: true,
      data: {
        ...venda,
        qr_code_base64: qrCodeBase64,
        qr_code_url: qrPayload
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// 4. ROTAS DE MIGRAÇÃO DO DIGIFARMA
// ==========================================
router.post('/migration/run', async (req, res) => {
  try {
    const { forceCacheOnly, resetTables } = req.body || {};
    const resultado = await executarMigracaoErp({
      forceCacheOnly: Boolean(forceCacheOnly),
      resetTables: Boolean(resetTables)
    });
    res.json(resultado);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/migration/history', (req, res) => {
  try {
    const historico = getMigrationHistory();
    res.json({ success: true, data: historico });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// 5. ROTAS DE NOTAS FISCAIS (ENTRADA / XML)
// ==========================================
router.post('/invoices/preview-xml', uploadXml.single('xmlFile'), async (req, res) => {
  try {
    let xmlContent = '';
    if (req.file && req.file.buffer) {
      xmlContent = req.file.buffer.toString('utf-8');
    } else if (req.body && req.body.xml) {
      xmlContent = req.body.xml;
    } else if (req.body && req.body.xmlString) {
      xmlContent = req.body.xmlString;
    } else {
      return res.status(400).json({ success: false, error: 'Envie um arquivo .xml ou o texto da NF-e no campo xml ou xmlString.' });
    }

    const preview = await processarPreviewNfe(xmlContent);
    res.json({ success: true, data: preview, ...preview });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/invoices/confirm-import', async (req, res) => {
  try {
    const userName = req.headers['x-user-name'] || req.body.created_by || 'Almoxarifado';
    const result = await confirmarImportacaoNfe({
      ...req.body,
      created_by: userName
    });
    res.status(201).json({ success: true, data: result, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/invoices', (req, res) => {
  try {
    const { limit, offset, search } = req.query;
    const notas = listarNotasEntrada({
      limit: parseInt(limit, 10) || 50,
      offset: parseInt(offset, 10) || 0,
      search
    });
    res.json({ success: true, count: notas.length, data: notas });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Resumo mensal do espelhamento de XMLs de NF-e de entrada no Digifarma
// (somente leitura). Deve ficar ANTES de GET /invoices/:id para não ser
// capturada como :id = 'xml-mirror-resumo'.
router.get('/invoices/xml-mirror-resumo', (req, res) => {
  try {
    const resumo = obterResumoXmlMirrorEntradaMes(req.query.competencia || null);
    res.json({ success: true, data: resumo, ...resumo });
  } catch (err) {
    if (err.message && err.message.startsWith('Competência inválida')) {
      return res.status(400).json({ success: false, error: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// Sincroniza em lote os XMLs de NF-e de entrada de uma competência com a
// pasta de NF-e de entrada do Digifarma. Nunca grava em CAB_NOTAS /
// ITEM_NOTAS no Firebird — só copia os arquivos XML que ainda faltam.
router.post('/invoices/sincronizar-xml-digifarma', (req, res) => {
  try {
    const { competencia } = req.body || {};
    const resultado = sincronizarXmlsNfeEntradaMes(competencia || null);
    res.json({ success: resultado.success, data: resultado, ...resultado });
  } catch (err) {
    console.error('[Inbound API] Erro ao sincronizar XMLs com o Digifarma:', err);
    if (err.message && err.message.startsWith('Competência inválida')) {
      return res.status(400).json({ success: false, error: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/invoices/:id', (req, res) => {
  try {
    const nota = obterNotaDetalhada(req.params.id);
    if (!nota) {
      return res.status(404).json({ success: false, error: 'Nota fiscal não encontrada.' });
    }
    res.json({ success: true, data: nota });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Reenvia o XML original da NF-e de entrada para a pasta de NF-e de entrada
// do Digifarma (espelhamento). Usado pelo botão "Reenviar XML ao Digifarma"
// da tela de Entrada de Notas Fiscais. Nunca grava em CAB_NOTAS / ITEM_NOTAS
// no Firebird — só copia o arquivo XML. O reenvio nunca aborta por falha de
// compartilhamento: o status/erro fica registrado na nota e é devolvido aqui.
router.post('/invoices/:id/reenviar-xml-digifarma', async (req, res) => {
  try {
    const resultado = await reenviarXmlNfeEntradaAoDigifarma(req.params.id);
    res.json({ success: resultado.success, data: resultado, ...resultado });
  } catch (err) {
    console.error('[Inbound API] Erro ao reenviar XML ao Digifarma:', err);
    if (err.message === 'Nota fiscal não encontrada.') {
      return res.status(404).json({ success: false, error: err.message });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// 6. ROTAS FISCAIS (EMISSÃO DE CUPOM FISCAL NFC-e)
// ==========================================

// Obtém configurações fiscais da farmácia
router.get('/fiscal/settings', (req, res) => {
  try {
    const config = obterConfiguracoesFiscais();
    res.json({ success: true, data: config });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Atualiza configurações fiscais e Certificado Digital A1
router.post('/fiscal/settings', (req, res) => {
  try {
    const config = salvarConfiguracoesFiscais(req.body);
    res.json({ success: true, data: config });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Consulta status operacional do WebService da SEFAZ-MG
router.get('/fiscal/status-sefaz', async (req, res) => {
  try {
    const status = await consultarStatusSefaz();
    res.json(status);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Emite ou retransmite cupom fiscal (NFC-e Modelo 65) para uma venda
router.post('/fiscal/emit/:saleId', async (req, res) => {
  try {
    const { customer_cpf, customer_name, contingency, contingency_reason, force_retransmit } = req.body;
    const danfe = await emitirCupomFiscal(req.params.saleId, {
      customer_cpf,
      customer_name,
      contingency,
      contingency_reason,
      force_retransmit: Boolean(force_retransmit)
    });

    // Se autorizou e a venda foi originada com Digifarma, atualiza Digifarma para evitar reenvio duplicado
    try {
      const { atualizarNfceAutorizadaDigifarma } = require('./erp-digifarma-sales-sync.service');
      const { db } = require('./erp-database');
      const saleRow = db.prepare('SELECT digifarma_venda_nota_id FROM sales WHERE id = ?').get(req.params.saleId);
      if (saleRow && saleRow.digifarma_venda_nota_id) {
        await atualizarNfceAutorizadaDigifarma(saleRow.digifarma_venda_nota_id, {
          chave: danfe.access_key || danfe.chave_acesso,
          nfe_number: danfe.nfe_number,
          serie: danfe.nfe_series,
          protocolo: danfe.protocol_number
        });
      }
    } catch (syncErr) {
      console.warn('[Belinha Fiscal] ⚠️ Aviso ao atualizar status fiscal no Digifarma após reenvio:', syncErr.message);
    }

    res.json(danfe);
  } catch (err) {
    // Registra o erro na venda para exibição e tentativas futuras
    try {
      const { db } = require('./erp-database');
      db.prepare(`
        UPDATE sales
        SET fiscal_status = 'ERRO',
            contingency_reason = ?
        WHERE id = ?
      `).run(err.message.substring(0, 255), req.params.saleId);
    } catch (dbErr) {}

    res.status(400).json({ success: false, error: err.message });
  }
});

// Reenvio em lote de notas fiscais pendentes ou com erro no período
router.post('/fiscal/retransmit-batch', async (req, res) => {
  try {
    const { sale_ids = [], dataInicio, dataFim } = req.body;
    const { db } = require('./erp-database');

    let idsToProcess = [];
    if (Array.isArray(sale_ids) && sale_ids.length > 0) {
      idsToProcess = sale_ids;
    } else if (dataInicio) {
      const end = dataFim || dataInicio;
      const rows = db.prepare(`
        SELECT id FROM sales 
        WHERE sale_date BETWEEN ? AND ? 
          AND status = 'CONCLUIDA'
          AND (fiscal_status IS NULL OR fiscal_status IN ('NAO_EMITIDO', 'ERRO', 'CONTINGENCIA'))
        ORDER BY sale_date ASC, sale_time ASC
      `).all(dataInicio, end);
      idsToProcess = rows.map(r => r.id);
    }

    if (idsToProcess.length === 0) {
      return res.json({ success: true, count: 0, processed: 0, sucessos: 0, falhas: 0, resultados: [] });
    }

    const resultados = [];
    let sucessos = 0;
    let falhas = 0;

    for (const sId of idsToProcess) {
      try {
        const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(sId);
        if (!sale || sale.status === 'CANCELADA') continue;

        const danfe = await emitirCupomFiscal(sId, {
          customer_cpf: sale.customer_cpf,
          customer_name: sale.customer_name,
          force_retransmit: true
        });

        // Atualiza Digifarma se necessário
        if (sale.digifarma_venda_nota_id) {
          try {
            const { atualizarNfceAutorizadaDigifarma } = require('./erp-digifarma-sales-sync.service');
            await atualizarNfceAutorizadaDigifarma(sale.digifarma_venda_nota_id, {
              chave: danfe.access_key || danfe.chave_acesso,
              nfe_number: danfe.nfe_number,
              serie: danfe.nfe_series,
              protocolo: danfe.protocol_number
            });
          } catch (e) {}
        }

        sucessos++;
        resultados.push({ sale_id: sId, success: true, nfe_number: danfe.nfe_number });
      } catch (err) {
        falhas++;
        try {
          db.prepare(`UPDATE sales SET fiscal_status = 'ERRO', contingency_reason = ? WHERE id = ?`).run(err.message.substring(0, 255), sId);
        } catch (e) {}
        resultados.push({ sale_id: sId, success: false, error: err.message });
      }
    }

    res.json({
      success: true,
      total: idsToProcess.length,
      sucessos,
      falhas,
      resultados
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Obtém os dados completos do DANFE NFC-e com QR Code para impressão térmica
router.get('/fiscal/danfe/:saleId', async (req, res) => {
  try {
    const danfe = await obterDanfeNfce(req.params.saleId);
    res.json(danfe);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Cancela NFC-e emitida
router.post('/fiscal/cancel/:saleId', async (req, res) => {
  try {
    const { motivo } = req.body;
    const resultado = await cancelarCupomFiscal(req.params.saleId, motivo);
    res.json(resultado);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Lista cupons fiscais emitidos
router.get('/fiscal/cupons', (req, res) => {
  try {
    const { limit, offset, search, status } = req.query;
    const cupons = listarCuponsEmitidos({
      limit: parseInt(limit, 10) || 50,
      offset: parseInt(offset, 10) || 0,
      search,
      status
    });
    res.json({ success: true, count: cupons.length, data: cupons });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// 5.1. ROTAS CONTÁBEIS, APURAÇÃO DO SIMPLES (PGDAS-D) & SPED FISCAL
// ==========================================

// Consulta ou processa a apuração fiscal do Simples Nacional para uma competência/período
router.get('/fiscal/apuracao', async (req, res) => {
  try {
    const { competencia, aliquotaManual, dataInicial, dataFinal } = req.query;
    const now = new Date();
    const comp = competencia || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    
    const aliq = aliquotaManual ? parseFloat(aliquotaManual) : null;
    const resultado = await processarApuracaoFiscal(comp, {
      aliquotaManual: aliq,
      dataInicial,
      dataFinal
    });

    res.json({ success: true, ...resultado });
  } catch (err) {
    console.error('[Fiscal API] Erro na apuração fiscal:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Força o reprocessamento da apuração fiscal
router.post('/fiscal/apuracao/processar', async (req, res) => {
  try {
    const { competencia, aliquotaManual, dataInicial, dataFinal } = req.body;
    const now = new Date();
    const comp = competencia || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    const aliq = aliquotaManual ? parseFloat(aliquotaManual) : null;
    const resultado = await processarApuracaoFiscal(comp, {
      aliquotaManual: aliq,
      dataInicial,
      dataFinal
    });

    res.json({ success: true, ...resultado });
  } catch (err) {
    console.error('[Fiscal API] Erro ao processar apuração fiscal:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Download do arquivo oficial SPED Fiscal EFD ICMS/IPI (.TXT)
router.get('/fiscal/sped-txt', (req, res) => {
  try {
    const { competencia } = req.query;
    if (!competencia) {
      return res.status(400).json({ success: false, error: 'Parâmetro competencia (YYYY-MM) obrigatório.' });
    }

    const conteudoSped = gerarSpedFiscalEfd(competencia);
    const filename = `SPED_EFD_${competencia.replace('-', '_')}.txt`;

    res.setHeader('Content-Type', 'text/plain; charset=iso-8859-1');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(conteudoSped);
  } catch (err) {
    console.error('[Fiscal API] Erro ao gerar SPED Fiscal:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Download do arquivo oficial SINTEGRA (.TXT - Convênio ICMS 57/95)
router.get('/fiscal/sintegra-txt', (req, res) => {
  try {
    const { competencia } = req.query;
    if (!competencia) {
      return res.status(400).json({ success: false, error: 'Parâmetro competencia (YYYY-MM) obrigatório.' });
    }

    const conteudoSintegra = gerarArquivoSintegra(competencia);
    const filename = `SINTEGRA_${competencia.replace('-', '_')}.txt`;

    res.setHeader('Content-Type', 'text/plain; charset=iso-8859-1');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(conteudoSintegra);
  } catch (err) {
    console.error('[Fiscal API] Erro ao gerar SINTEGRA:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Download do Relatório Analítico Consolidado em CSV para a Contabilidade
router.get('/fiscal/relatorio-csv', (req, res) => {
  try {
    const { competencia } = req.query;
    if (!competencia) {
      return res.status(400).json({ success: false, error: 'Parâmetro competencia (YYYY-MM) obrigatório.' });
    }

    const conteudoCsv = exportarRelatorioContabilCsv(competencia);
    const filename = `RELATORIO_SIMPLES_${competencia.replace('-', '_')}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(conteudoCsv);
  } catch (err) {
    console.error('[Fiscal API] Erro ao exportar CSV contábil:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Auditoria Prévia de Fechamento Fiscal Mensal
router.get('/fiscal/audit/:competencia', (req, res) => {
  try {
    const { competencia } = req.params;
    const resultado = auditarFechamentoFiscal(competencia);
    res.json({ success: true, data: resultado });
  } catch (err) {
    console.error('[Fiscal API] Erro na auditoria fiscal:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Download do Pacote Contábil Completo (.ZIP)
router.get('/fiscal/package-zip/:competencia', (req, res) => {
  try {
    const { competencia } = req.params;
    const zipBuffer = gerarPacoteContabilZip(competencia);
    const filename = `PACOTE_CONTABIL_${competencia.replace('-', '_')}.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(zipBuffer);
  } catch (err) {
    console.error('[Fiscal API] Erro ao gerar pacote contábil ZIP:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Sincronização de Compras / Entradas do Digifarma
router.post('/inbound/sync-digifarma', async (req, res) => {
  try {
    const { competencia, dias } = req.body || {};
    const resultado = await sincronizarComprasDigifarma({ competencia, dias });
    res.json(resultado);
  } catch (err) {
    console.error('[Inbound API] Erro na sincronização com Digifarma:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Quick-Fix: Correção rápida de dados fiscais (NCM, CEST, CST) de produto com pendência
router.post('/fiscal/quick-fix', (req, res) => {
  try {
    const { productCode, ncm, cest, tributacao_monofasica, cst_pis, cst_cofins, aliquota_st } = req.body;
    if (!productCode) {
      return res.status(400).json({ success: false, error: 'Código do produto obrigatório.' });
    }

    const resultado = quickFixProdutoFiscal(productCode, {
      ncm,
      cest,
      tributacao_monofasica,
      cst_pis,
      cst_cofins,
      aliquota_st
    });

    res.json(resultado);
  } catch (err) {
    console.error('[Fiscal API] Erro no Quick-Fix de produto:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Configurações Fiscais e Dados do Contador (para SPED / SINTEGRA)
router.get('/fiscal/settings', (req, res) => {
  try {
    initErpDatabase();
    const config = db.prepare('SELECT * FROM fiscal_settings WHERE id = ?').get('primary') || {};
    // Não expõe certificado pfx ou senha completa
    const safeConfig = { ...config, certificate_password: config.certificate_password ? '********' : '' };
    res.json({ success: true, settings: safeConfig });
  } catch (err) {
    console.error('[Fiscal API] Erro ao buscar configurações fiscais:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/fiscal/settings', (req, res) => {
  try {
    initErpDatabase();
    const {
      cnpj, razao_social, nome_fantasia, inscricao_estadual,
      logradouro, numero, bairro, municipio, cod_municipio_ibge, uf, cep,
      contador_nome, contador_cpf, contador_crc, contador_cnpj,
      contador_cep, contador_endereco, contador_numero, contador_bairro,
      contador_telefone, contador_email
    } = req.body;

    db.prepare(`
      UPDATE fiscal_settings SET
        cnpj = COALESCE(?, cnpj),
        razao_social = COALESCE(?, razao_social),
        nome_fantasia = COALESCE(?, nome_fantasia),
        inscricao_estadual = COALESCE(?, inscricao_estadual),
        logradouro = COALESCE(?, logradouro),
        numero = COALESCE(?, numero),
        bairro = COALESCE(?, bairro),
        municipio = COALESCE(?, municipio),
        cod_municipio_ibge = COALESCE(?, cod_municipio_ibge),
        uf = COALESCE(?, uf),
        cep = COALESCE(?, cep),
        contador_nome = COALESCE(?, contador_nome),
        contador_cpf = COALESCE(?, contador_cpf),
        contador_crc = COALESCE(?, contador_crc),
        contador_cnpj = COALESCE(?, contador_cnpj),
        contador_cep = COALESCE(?, contador_cep),
        contador_endereco = COALESCE(?, contador_endereco),
        contador_numero = COALESCE(?, contador_numero),
        contador_bairro = COALESCE(?, contador_bairro),
        contador_telefone = COALESCE(?, contador_telefone),
        contador_email = COALESCE(?, contador_email),
        updated_at = datetime('now', 'localtime')
      WHERE id = 'primary'
    `).run(
      cnpj, razao_social, nome_fantasia, inscricao_estadual,
      logradouro, numero, bairro, municipio, cod_municipio_ibge, uf, cep,
      contador_nome, contador_cpf, contador_crc, contador_cnpj,
      contador_cep, contador_endereco, contador_numero, contador_bairro,
      contador_telefone, contador_email
    );

    const updated = db.prepare('SELECT * FROM fiscal_settings WHERE id = ?').get('primary');
    res.json({ success: true, settings: updated });
  } catch (err) {
    console.error('[Fiscal API] Erro ao salvar configurações fiscais:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// 6. ROTAS DE MEDICAMENTOS CONTROLADOS & SNGPC
// ==========================================
router.use('/controlled', require('./controlled-medications-endpoints'));

// ==========================================
// 7. ROTAS DE POSOLOGIA DE MEDICAMENTOS (PDV + IA)
// ==========================================
router.use('/posology', createPosologyRouter());

// ==========================================
// 8. ROTAS DE TRIAGEM CLÍNICA & RECOMENDAÇÃO POR SINTOMAS (PDV)
// ==========================================
router.use('/triage', createSymptomTriageRouter());

module.exports = router;


