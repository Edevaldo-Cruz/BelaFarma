/**
 * nfce-contingency-endpoints.js
 * Monitoramento, autocorreção (Belinha) e tela de reenvio de NFC-es em contingência/rejeitadas no Digifarma.
 */

const express = require('express');
const { queryDigifarma } = require('./services/digifarma.service');
const erpDb = require('./database');
const { checkMirrorAvailability, sincronizarXmlsMesComDigifarma } = require('./services/digifarma-xml-mirror.service');

// Estado em memória da última varredura automática da Belinha
const belinhaNfceState = {
  lastRunAt: null,
  lastAutoFixedEans: 0,
  lastRequeuedNotes: 0,
  lastError: null,
  pendingContingencyCount: 0,
  pendingRejectedCount: 0,
};

function isValidGTIN(code) {
  if (!code) return true;
  const s = String(code).trim();
  if (s === '' || s.toUpperCase() === 'SEM GTIN') return true;
  if (!/^\d+$/.test(s)) return false;
  if (![8, 12, 13, 14].includes(s.length)) return false;
  const digits = s.split('').map(Number);
  const check = digits.pop();
  digits.reverse();
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    sum += digits[i] * (i % 2 === 0 ? 3 : 1);
  }
  const calc = (10 - (sum % 10)) % 10;
  return calc === check;
}

function classificarDiagnostico(nota, itens) {
  const erroStr = String(nota.ERRO || '');
  const itensComEanInvalido = itens.filter(it => !isValidGTIN(it.COD_BARRAS));
  const itensComNcmInvalido = itens.filter(it => !it.NCM || !/^\d{8}$/.test(String(it.NCM).trim()));

  if (itensComEanInvalido.length > 0) {
    return {
      code: 'GTIN_INVALIDO',
      label: 'GTIN / Cód. Barras inválido',
      severity: 'error',
      autoFixable: true,
      hint: `Produto(s) com código de barras inválido (${itensComEanInvalido.map(i => i.COD_BARRAS).join(', ')}). Limpe o EAN para enviar como SEM GTIN.`,
    };
  }
  if (itensComNcmInvalido.length > 0) {
    return {
      code: 'NCM_INVALIDO',
      label: 'NCM inválido ou ausente',
      severity: 'error',
      autoFixable: false,
      hint: 'Informe um NCM válido de 8 dígitos no cadastro do produto.',
    };
  }
  if (/duplicidade/i.test(erroStr)) {
    return {
      code: 'DUPLICIDADE',
      label: 'Duplicidade na SEFAZ',
      severity: 'warning',
      autoFixable: false,
      hint: 'Nota já recebida/autorizada na SEFAZ. Use "Recuperar XML" no Digifarma com "Consultar notas" marcado.',
    };
  }
  if (/\[391\]|cart[aã]o/i.test(erroStr)) {
    return {
      code: 'CARTAO_SEM_DADOS',
      label: 'Dados de cartão ausentes [391]',
      severity: 'error',
      autoFixable: false,
      hint: 'Rejeição 391: faltam bandeira/CNPJ da credenciadora/NSU na forma de pagamento.',
    };
  }
  if (/\[537\]|desconto/i.test(erroStr)) {
    return {
      code: 'DESCONTO_DIVERGENTE',
      label: 'Divergência de desconto [537]',
      severity: 'error',
      autoFixable: false,
      hint: 'Rejeição 537: total de desconto difere do somatório dos itens.',
    };
  }
  if (/inserido via ajuste/i.test(erroStr) || (!erroStr && nota.STATUS === 'T')) {
    return {
      code: 'AGUARDANDO_ENVIO',
      label: 'Pronta para envio',
      severity: 'info',
      autoFixable: true,
      hint: 'Itens válidos. Pronta para reenvio ao monitor de contingência do Digifarma.',
    };
  }
  return {
    code: 'OUTRO_ERRO',
    label: erroStr ? 'Erro SEFAZ' : 'Pendente',
    severity: 'warning',
    autoFixable: false,
    hint: erroStr || 'Verifique os detalhes da nota no Digifarma.',
  };
}

/**
 * Rotina automática da Belinha:
 * 1. Limpa COD_BARRAS não numéricos (ex: EXP...) em PRODUTOS no Digifarma.
 * 2. Atualiza contadores de notas em contingência (STATUS='T') e rejeitadas dos últimos 7 dias (STATUS='P').
 */
async function executarRotinaBelinhaNfce({ autoFixEans = true } = {}) {
  try {
    let fixedEans = 0;

    if (autoFixEans) {
      const invalidProds = await queryDigifarma(`
        SELECT PRODUTO_ID, COD_BARRAS
        FROM PRODUTOS
        WHERE COD_BARRAS IS NOT NULL AND TRIM(COD_BARRAS) <> ''
          AND (COD_BARRAS STARTING WITH 'EXP' OR COD_BARRAS SIMILAR TO '%[^0-9 ]%')
      `, [], 8000);

      if (invalidProds.length > 0) {
        await queryDigifarma(`
          UPDATE PRODUTOS
          SET COD_BARRAS = NULL
          WHERE COD_BARRAS IS NOT NULL AND TRIM(COD_BARRAS) <> ''
            AND (COD_BARRAS STARTING WITH 'EXP' OR COD_BARRAS SIMILAR TO '%[^0-9 ]%')
        `, [], 10000);
        fixedEans = invalidProds.length;
        console.log(`[Belinha NFC-e] ✅ ${fixedEans} produto(s) com COD_BARRAS não numérico corrigidos para NULL no Digifarma.`);
      }
    }

    const counts = await queryDigifarma(`
      SELECT
        SUM(CASE WHEN STATUS = 'T' THEN 1 ELSE 0 END) AS QTD_CONTINGENCIA,
        SUM(CASE WHEN STATUS = 'P' AND DATA_OPERACAO >= CURRENT_DATE - 7 THEN 1 ELSE 0 END) AS QTD_REJEITADAS_7D
      FROM NFCE
      WHERE STATUS IN ('T', 'P')
        AND DATA_OPERACAO >= CURRENT_DATE - 30
    `, [], 8000);

    const row = counts[0] || {};
    belinhaNfceState.lastRunAt = new Date().toISOString();
    belinhaNfceState.lastAutoFixedEans = fixedEans;
    belinhaNfceState.lastError = null;
    belinhaNfceState.pendingContingencyCount = Number(row.QTD_CONTINGENCIA || 0);
    belinhaNfceState.pendingRejectedCount = Number(row.QTD_REJEITADAS_7D || 0);

    // 3. Espelhamento de segurança dos XMLs autorizados do Belinha PDV para a pasta XMLNFCE do Digifarma (anti-duplicidade)
    try {
      const now = new Date();
      const mesAtual = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      sincronizarXmlsMesComDigifarma(erpDb, mesAtual);
      if (now.getDate() <= 5) {
        const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const mesAnt = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`;
        sincronizarXmlsMesComDigifarma(erpDb, mesAnt);
      }
    } catch (mirrorErr) {
      // Silencioso se a tabela sales ainda não existir ou pasta não estiver montada
    }

    return { ...belinhaNfceState };
  } catch (err) {
    belinhaNfceState.lastRunAt = new Date().toISOString();
    belinhaNfceState.lastError = err.message;
    console.warn('[Belinha NFC-e] ⚠️ Falha na varredura:', err.message);
    return { ...belinhaNfceState };
  }
}

function createNfceContingencyRouter() {
  const router = express.Router();

  // GET /api/nfce-contingency/summary -> leve, usado pelo sino de notificações discretas
  router.get('/summary', async (req, res) => {
    try {
      const counts = await queryDigifarma(`
        SELECT
          SUM(CASE WHEN STATUS = 'T' THEN 1 ELSE 0 END) AS QTD_CONTINGENCIA,
          SUM(CASE WHEN STATUS = 'P' AND DATA_OPERACAO >= CURRENT_DATE - 7 THEN 1 ELSE 0 END) AS QTD_REJEITADAS_7D
        FROM NFCE
        WHERE STATUS IN ('T', 'P')
          AND DATA_OPERACAO >= CURRENT_DATE - 30
      `, [], 5000);

      const invalidEanRows = await queryDigifarma(`
        SELECT COUNT(*) AS QTD_INVALID_EAN
        FROM PRODUTOS
        WHERE COD_BARRAS IS NOT NULL AND TRIM(COD_BARRAS) <> ''
          AND (COD_BARRAS STARTING WITH 'EXP' OR COD_BARRAS SIMILAR TO '%[^0-9 ]%')
      `, [], 5000);

      const cfgRows = await queryDigifarma(`
        SELECT FIRST 1 ENVIA_CTG_IP, ENVIA_CTG_DATA, AMBIENTE
        FROM CONFIG_NFCE
      `, [], 5000);

      const row = counts[0] || {};
      const contingencyCount = Number(row.QTD_CONTINGENCIA || 0);
      const rejected7dCount = Number(row.QTD_REJEITADAS_7D || 0);
      const invalidEanCount = Number((invalidEanRows[0] && invalidEanRows[0].QTD_INVALID_EAN) || 0);

      belinhaNfceState.pendingContingencyCount = contingencyCount;
      belinhaNfceState.pendingRejectedCount = rejected7dCount;

      res.json({
        online: true,
        contingencyCount,
        rejected7dCount,
        totalAttentionCount: contingencyCount,
        invalidEanCount,
        digifarmaMonitor: cfgRows[0] || null,
        xmlMirror: checkMirrorAvailability(),
        belinha: belinhaNfceState,
      });
    } catch (err) {
      res.status(200).json({
        online: false,
        contingencyCount: belinhaNfceState.pendingContingencyCount,
        rejected7dCount: belinhaNfceState.pendingRejectedCount,
        totalAttentionCount: belinhaNfceState.pendingContingencyCount,
        invalidEanCount: 0,
        error: err.message,
        belinha: belinhaNfceState,
      });
    }
  });

  // GET /api/nfce-contingency/list?status=T|P|ALL&days=7
  router.get('/list', async (req, res) => {
    try {
      const statusFilter = String(req.query.status || 'T').toUpperCase();
      const days = Math.min(Math.max(parseInt(req.query.days || '7', 10) || 7, 1), 60);

      let whereSql = `n.STATUS = 'T'`;
      if (statusFilter === 'P') {
        whereSql = `n.STATUS = 'P' AND n.DATA_OPERACAO >= CURRENT_DATE - ${days}`;
      } else if (statusFilter === 'ALL') {
        whereSql = `(n.STATUS = 'T' OR (n.STATUS = 'P' AND n.DATA_OPERACAO >= CURRENT_DATE - ${days}))`;
      } else if (statusFilter === 'A') {
        whereSql = `n.STATUS = 'A' AND n.DATA_AUTORIZACAO >= CURRENT_DATE - ${days}`;
      }

      const notas = await queryDigifarma(`
        SELECT FIRST 150
          n.NFCE_ID,
          n.NF_ID,
          n.VENDA_NOTA_ID,
          n.STATUS,
          n.CHAVE,
          n.RECIBO_ENVIO,
          n.PROTOCOLO_ENVIO,
          n.DATA_OPERACAO,
          n.DATA_NFCE_ENVIO,
          n.DATA_AUTORIZACAO,
          n.ERRO,
          n.TENT_ENVIO,
          c.VENDA_TOTAL_DEC AS VALOR_TOTAL,
          c.CPF_CUPOM,
          c.CANCELADO
        FROM NFCE n
        LEFT JOIN CAB_VENDAS c ON c.VENDA_NOTA_ID = n.VENDA_NOTA_ID
        WHERE ${whereSql}
        ORDER BY n.NF_ID DESC
      `, [], 10000);

      const vendaIds = [...new Set(notas.map(n => n.VENDA_NOTA_ID).filter(Boolean))];
      const itensByVenda = {};

      if (vendaIds.length > 0) {
        const itens = await queryDigifarma(`
          SELECT
            iv.ITEM_VENDA_ID,
            iv.VENDA_NOTA_ID,
            iv.PRODUTO_ID,
            iv.ITEMVEND_QUANT AS QUANTIDADE,
            iv.ITEMVEND_PRVENDA_DEC AS PRECO_VENDA,
            iv.CANCELADO,
            p.PRODUTO,
            p.COD_BARRAS,
            p.NCM,
            p.CEST
          FROM ITEM_VENDAS iv
          JOIN PRODUTOS p ON p.PRODUTO_ID = iv.PRODUTO_ID
          WHERE iv.VENDA_NOTA_ID IN (${vendaIds.join(',')})
            AND (iv.CANCELADO IS NULL OR iv.CANCELADO <> 'S')
          ORDER BY iv.VENDA_NOTA_ID, iv.ITEM_VENDA_ID
        `, [], 10000);

        for (const it of itens) {
          if (!itensByVenda[it.VENDA_NOTA_ID]) itensByVenda[it.VENDA_NOTA_ID] = [];
          itensByVenda[it.VENDA_NOTA_ID].push({
            itemVendaId: it.ITEM_VENDA_ID,
            produtoId: it.PRODUTO_ID,
            produto: (it.PRODUTO || '').trim(),
            codBarras: it.COD_BARRAS ? String(it.COD_BARRAS).trim() : '',
            ncm: it.NCM ? String(it.NCM).trim() : '',
            cest: it.CEST ? String(it.CEST).trim() : '',
            quantidade: Number(it.QUANTIDADE || 0),
            precoVenda: Number(it.PRECO_VENDA || 0),
            gtinValid: isValidGTIN(it.COD_BARRAS),
            ncmValid: Boolean(it.NCM && /^\d{8}$/.test(String(it.NCM).trim())),
          });
        }
      }

      const enriched = notas.map(n => {
        const rawItens = itensByVenda[n.VENDA_NOTA_ID] || [];
        const diagnostico = classificarDiagnostico(
          n,
          rawItens.map(i => ({ COD_BARRAS: i.codBarras, NCM: i.ncm }))
        );
        return {
          nfceId: n.NFCE_ID,
          nfId: n.NF_ID,
          vendaId: n.VENDA_NOTA_ID,
          status: n.STATUS,
          chave: n.CHAVE ? String(n.CHAVE).trim() : '',
          recibo: n.RECIBO_ENVIO ? String(n.RECIBO_ENVIO).trim() : '',
          protocolo: n.PROTOCOLO_ENVIO ? String(n.PROTOCOLO_ENVIO).trim() : '',
          dataOperacao: n.DATA_OPERACAO,
          dataEnvio: n.DATA_NFCE_ENVIO,
          dataAutorizacao: n.DATA_AUTORIZACAO,
          erro: n.ERRO ? String(n.ERRO).trim() : '',
          tentativas: Number(n.TENT_ENVIO || 0),
          valorTotal: Number(n.VALOR_TOTAL || 0),
          cpf: n.CPF_CUPOM ? String(n.CPF_CUPOM).trim() : '',
          cancelada: n.CANCELADO === 'S',
          diagnostico,
          itens: rawItens,
        };
      });

      const cfgRows = await queryDigifarma(`
        SELECT FIRST 1 ENVIA_CTG_IP, ENVIA_CTG_DATA, AMBIENTE
        FROM CONFIG_NFCE
      `, [], 5000);

      res.json({
        success: true,
        notas: enriched,
        digifarmaMonitor: cfgRows[0] || null,
        xmlMirror: checkMirrorAvailability(),
        belinha: belinhaNfceState,
      });
    } catch (err) {
      console.error('[NFC-e Contingency] Erro ao listar:', err.message);
      res.status(503).json({ success: false, error: err.message });
    }
  });

  // POST /api/nfce-contingency/sync-xmls -> espelha XMLs autorizados do Belinha ERP para a pasta XMLNFCE do Digifarma (anti-duplicidade)
  router.post('/sync-xmls', (req, res) => {
    try {
      const { competencia } = req.body || {};
      const result = sincronizarXmlsMesComDigifarma(erpDb, competencia || null);
      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST /api/nfce-contingency/fix-eans -> limpa todos os COD_BARRAS inválidos (EXP / letras) no Digifarma
  router.post('/fix-eans', async (req, res) => {
    try {
      const result = await executarRotinaBelinhaNfce({ autoFixEans: true });
      res.json({
        success: true,
        fixedCount: result.lastAutoFixedEans,
        belinha: result,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST /api/nfce-contingency/edit-product -> edita COD_BARRAS / NCM / CEST de um produto no Digifarma
  router.post('/edit-product', async (req, res) => {
    try {
      const { produtoId, codBarras, ncm, cest } = req.body || {};
      const pid = parseInt(produtoId, 10);
      if (!pid || Number.isNaN(pid)) {
        return res.status(400).json({ success: false, error: 'produtoId inválido.' });
      }

      const cleanEan = codBarras ? String(codBarras).trim() : '';
      if (cleanEan && !isValidGTIN(cleanEan)) {
        return res.status(400).json({
          success: false,
          error: 'Código de barras (GTIN) inválido. Informe 8, 12, 13 ou 14 dígitos válidos ou deixe em branco.',
        });
      }

      const cleanNcm = ncm ? String(ncm).replace(/\D/g, '') : '';
      if (cleanNcm && cleanNcm.length !== 8) {
        return res.status(400).json({ success: false, error: 'NCM deve conter exatamente 8 dígitos.' });
      }

      const cleanCest = cest ? String(cest).replace(/\D/g, '') : '';
      if (cleanCest && cleanCest.length !== 7) {
        return res.status(400).json({ success: false, error: 'CEST deve conter exatamente 7 dígitos (ou ficar vazio).' });
      }

      await queryDigifarma(`
        UPDATE PRODUTOS
        SET COD_BARRAS = ?,
            NCM = COALESCE(?, NCM),
            CEST = ?
        WHERE PRODUTO_ID = ?
      `, [
        cleanEan || null,
        cleanNcm || null,
        cleanCest || null,
        pid,
      ], 8000);

      res.json({ success: true, produtoId: pid });
    } catch (err) {
      console.error('[NFC-e Contingency] Erro ao editar produto:', err.message);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST /api/nfce-contingency/requeue -> limpa erro/tentativas e recoloca na fila de contingência do Digifarma
  router.post('/requeue', async (req, res) => {
    try {
      const { nfceIds, autoFixEans = true } = req.body || {};
      if (!Array.isArray(nfceIds) || nfceIds.length === 0) {
        return res.status(400).json({ success: false, error: 'Selecione ao menos uma nota.' });
      }

      const ids = nfceIds.map(id => parseInt(id, 10)).filter(n => !Number.isNaN(n) && n > 0);
      if (ids.length === 0) {
        return res.status(400).json({ success: false, error: 'IDs de NFC-e inválidos.' });
      }

      let fixedEans = 0;
      if (autoFixEans) {
        const resFix = await executarRotinaBelinhaNfce({ autoFixEans: true });
        fixedEans = resFix.lastAutoFixedEans || 0;
      }

      // Garante que apenas notas NÃO autorizadas (sem PROTOCOLO_ENVIO) sejam recolocadas em fila
      await queryDigifarma(`
        UPDATE NFCE
        SET STATUS = 'T',
            ERRO = '',
            TENT_ENVIO = 0,
            TENT_DATA = NULL
        WHERE NFCE_ID IN (${ids.join(',')})
          AND (PROTOCOLO_ENVIO IS NULL OR TRIM(PROTOCOLO_ENVIO) = '')
      `, [], 10000);

      belinhaNfceState.lastRequeuedNotes = ids.length;
      res.json({
        success: true,
        requeuedCount: ids.length,
        fixedEans,
        message: `${ids.length} nota(s) preparadas e recolocadas na fila de envio automático do Digifarma.`,
      });
    } catch (err) {
      console.error('[NFC-e Contingency] Erro ao reenfileirar:', err.message);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST /api/nfce-contingency/restore-key -> restaura CHAVE e RECIBO_ENVIO para facilitar "Recuperar XML" em caso de duplicidade
  router.post('/restore-key', async (req, res) => {
    try {
      const { nfceId, chave, recibo } = req.body || {};
      const id = parseInt(nfceId, 10);
      if (!id || Number.isNaN(id)) {
        return res.status(400).json({ success: false, error: 'nfceId inválido.' });
      }
      const cleanChave = chave ? String(chave).replace(/\D/g, '') : '';
      if (cleanChave && cleanChave.length !== 44) {
        return res.status(400).json({ success: false, error: 'A chave de acesso deve ter exatamente 44 dígitos.' });
      }
      const cleanRecibo = recibo ? String(recibo).replace(/\D/g, '') : '';

      await queryDigifarma(`
        UPDATE NFCE
        SET CHAVE = COALESCE(?, CHAVE),
            RECIBO_ENVIO = COALESCE(?, RECIBO_ENVIO)
        WHERE NFCE_ID = ?
          AND (PROTOCOLO_ENVIO IS NULL OR TRIM(PROTOCOLO_ENVIO) = '')
      `, [cleanChave || null, cleanRecibo || null, id], 8000);

      res.json({ success: true, nfceId: id });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  return router;
}

module.exports = {
  createNfceContingencyRouter,
  executarRotinaBelinhaNfce,
  belinhaNfceState,
};
