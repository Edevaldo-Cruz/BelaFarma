/**
 * portal-orders-sync.service.js
 * Serviço orquestrador de sincronização automática (cron 21h30 Seg–Sáb) e manual
 * de pedidos recentes dos 12 portais distribuidores para o banco local (Belinha).
 *
 * Regras importantes:
 *  - Deduplicação em 2 níveis (1º número/NF exato; 2º distribuidora + data ±2d + valor ±5%).
 *  - Atualiza Orders, BelaPed Pedidos/Itens e dá baixa em Shortages (ordered = 1).
 *  - NÃO cria boletos automaticamente (preserva controle manual no financeiro).
 */

const path = require('path');

const TIMEOUT_PORTAL_MS = 75000;
const MAX_CONCORRENCIA_BROWSER = 2;

const PORTAIS_SYNC_PEDIDOS = [
  {
    id: 'distrimed',
    nome: 'DISTRIMED',
    transporte: 'browser',
    aliases: ['DISTRIMED'],
    createRobot: () => {
      const { DistrimedRobot } = require('../belaped-robot-distrimed');
      return new DistrimedRobot();
    }
  },
  {
    id: 'oriente',
    nome: 'ORIENTE FARMA',
    transporte: 'browser',
    aliases: ['ORIENTE', 'ORIENTE FARMA'],
    createRobot: () => {
      const { OrienteRobot } = require('../belaped-robot-oriente');
      return new OrienteRobot({ headless: true, somentePedidos: true });
    }
  },
  {
    id: 'mgmedicamentos',
    nome: 'MG MEDICAMENTOS',
    transporte: 'http',
    aliases: ['MG MEDICAMENTOS', 'MG MED'],
    createRobot: () => {
      const MgRobot = require('../belaped-robot-mgmedicamentos');
      return new MgRobot();
    }
  },
  {
    id: 'orgafarma',
    nome: 'ORGAFARMA',
    transporte: 'http',
    aliases: ['ORGAFARMA', 'GRUPO ORGAFARMA'],
    createRobot: () => {
      const OrgRobot = require('../belaped-robot-orgafarma');
      return new OrgRobot();
    }
  },
  {
    id: 'profarma',
    nome: 'PROFARMA',
    transporte: 'browser',
    aliases: ['PROFARMA'],
    createRobot: () => {
      const { ProfarmaRobot } = require('../belaped-robot-profarma');
      return new ProfarmaRobot();
    }
  },
  {
    id: 'divimed',
    nome: 'DIVIMED',
    transporte: 'browser',
    aliases: ['DIVIMED'],
    createRobot: () => {
      const { DivimedRobot } = require('../belaped-robot-divimed');
      return new DivimedRobot();
    }
  },
  {
    id: 'dpc',
    nome: 'DPC DISTRIBUIDORA',
    transporte: 'browser',
    aliases: ['DPC', 'DPC DISTRIBUIDORA'],
    createRobot: () => {
      const { DpcRobot } = require('../belaped-robot-dpc');
      return new DpcRobot();
    }
  },
  {
    id: 'soton',
    nome: 'SOTON FARMA',
    transporte: 'browser',
    aliases: ['SOTON', 'SOTON FARMA'],
    createRobot: () => {
      const { SotonRobot } = require('../belaped-robot-soton');
      return new SotonRobot();
    }
  },
  {
    id: 'martins',
    nome: 'MARTINS ATACADO',
    transporte: 'browser',
    aliases: ['MARTINS', 'MARTINS ATACADO'],
    createRobot: () => {
      const { MartinsRobot } = require('../belaped-robot-martins');
      return new MartinsRobot({ headless: true });
    }
  },
  {
    id: 'panpharma',
    nome: 'PANPHARMA',
    transporte: 'http',
    aliases: ['PANPHARMA'],
    skipIniciar: true,
    createRobot: () => {
      const { PanpharmaRobot } = require('../belaped-robot-panpharma');
      return new PanpharmaRobot();
    }
  },
  {
    id: 'farmix',
    nome: 'FARMIX',
    transporte: 'http',
    aliases: ['FARMIX'],
    skipIniciar: true,
    createRobot: () => {
      const FarmixRobot = require('../belaped-robot-farmix');
      return new FarmixRobot();
    }
  },
  {
    id: 'hympar',
    nome: 'HYMPARHUB',
    transporte: 'browser',
    aliases: ['HYMPAR', 'HYMPARHUB'],
    skipIniciar: true,
    createRobot: () => {
      const HymparRobot = require('../belaped-robot-hympar');
      return new HymparRobot();
    }
  }
];

const NOMES_MESES = [
  'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
];

function comTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout (${Math.round(ms / 1000)}s) em ${label}`)), ms);
    Promise.resolve(promise)
      .then((v) => { clearTimeout(timer); resolve(v); })
      .catch((e) => { clearTimeout(timer); reject(e); });
  });
}

function calcularPrevisaoEntrega(dataPedidoIso) {
  const base = new Date(`${dataPedidoIso}T12:00:00Z`);
  if (Number.isNaN(base.getTime())) {
    const fallback = new Date(Date.now() + 2 * 86400000);
    return fallback.toISOString().slice(0, 10);
  }
  let uteis = 0;
  while (uteis < 2) {
    base.setUTCDate(base.getUTCDate() + 1);
    const dow = base.getUTCDay();
    if (dow !== 0 && dow !== 6) uteis++;
  }
  return base.toISOString().slice(0, 10);
}

function normalizarTextoStrict(txt) {
  return String(txt || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOPWORDS_MATCH = new Set([
  'DE', 'DA', 'DO', 'COM', 'C', 'MG', 'ML', 'MCG', 'G', 'GR', 'CPR', 'COMP', 'CPS', 'CAPS',
  'REV', 'GEN', 'SIM', 'ENV', 'CX', 'FR', 'AMP', 'SOL', 'XPE', 'GTS', 'GOTAS', 'UN', 'UNID',
  'EMS', 'GMD', 'GERMED', 'LEGRAND', 'MEDLEY', 'CIMED', 'PRATI', 'TEUTO', 'EURO', 'EUROFARMA',
  'NEO', 'QUIM', 'QUIMICA', 'NOVA', 'NATULAB', 'VITAMEDIC', 'GLOBO', 'SANDOZ', 'MULTILAB'
]);

function extrairTokensChave(descricao) {
  return normalizarTextoStrict(descricao)
    .split(' ')
    .filter(t => t.length >= 3 && !STOPWORDS_MATCH.has(t));
}

function createPortalOrdersSyncService(db) {
  // Garante tabela de log por portal
  db.exec(`
    CREATE TABLE IF NOT EXISTS portal_orders_sync_log (
      portal_id TEXT PRIMARY KEY,
      portal_nome TEXT NOT NULL,
      transporte TEXT NOT NULL,
      ultimo_inicio TEXT,
      ultimo_fim TEXT,
      status TEXT NOT NULL DEFAULT 'nunca',
      pedidos_encontrados INTEGER DEFAULT 0,
      pedidos_novos INTEGER DEFAULT 0,
      pedidos_atualizados INTEGER DEFAULT 0,
      faltas_baixadas INTEGER DEFAULT 0,
      mensagem TEXT DEFAULT '',
      origem TEXT DEFAULT ''
    )
  `);

  const stmtSeedLog = db.prepare(`
    INSERT OR IGNORE INTO portal_orders_sync_log (portal_id, portal_nome, transporte, status, mensagem)
    VALUES (?, ?, ?, 'nunca', 'Aguardando primeira sincronização')
  `);
  for (const p of PORTAIS_SYNC_PEDIDOS) {
    stmtSeedLog.run(p.id, p.nome, p.transporte);
  }

  let emAndamento = false;
  let inicioExecucaoAtual = null;
  let ultimaExecucaoFim = null;
  const portaisRodando = new Set();

  function atualizarLogPortal(portalId, patch) {
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(patch)) {
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    if (sets.length === 0) return;
    vals.push(portalId);
    db.prepare(`UPDATE portal_orders_sync_log SET ${sets.join(', ')} WHERE portal_id = ?`).run(...vals);
  }

  function enriquecerEansItens(itens) {
    if (!Array.isArray(itens) || itens.length === 0) return [];
    const stmtCot = db.prepare(`
      SELECT ean FROM belaped_cotacoes_reais
      WHERE UPPER(TRIM(descricao)) = ? AND ean IS NOT NULL AND TRIM(ean) <> ''
      ORDER BY id DESC LIMIT 1
    `);
    const stmtEst = db.prepare(`
      SELECT ean FROM compras_estoque_cache
      WHERE UPPER(TRIM(descricao)) = ? AND ean IS NOT NULL AND TRIM(ean) <> ''
      LIMIT 1
    `);

    return itens.map((it) => {
      let ean = String(it.ean || it.codigoBarras || '').replace(/\D/g, '');
      if (!ean && it.descricao) {
        const descKey = String(it.descricao).trim().toUpperCase();
        const rCot = stmtCot.get(descKey);
        if (rCot?.ean) ean = String(rCot.ean).replace(/\D/g, '');
        if (!ean) {
          const rEst = stmtEst.get(descKey);
          if (rEst?.ean) ean = String(rEst.ean).replace(/\D/g, '');
        }
      }
      return { ...it, ean, codigoBarras: ean };
    });
  }

  function formatarObservacaoPortal(portalCfg, ped, antigoNotes = '') {
    const nr = ped.numeroPedido;
    const partes = [
      `Portal ${portalCfg.nome}`,
      ped.segmento || null,
      `#${nr}`,
      ped.notaFiscal ? `NF ${ped.notaFiscal}` : null,
      ped.canal ? `Canal: ${ped.canal}` : null,
      ped.statusPortal ? `Status: ${ped.statusPortal}` : null,
      ped.prazoPagamento ? `Prazo: ${ped.prazoPagamento}` : null,
      Array.isArray(ped.itens) && ped.itens.length > 0 ? `${ped.itens.length} itens` : null
    ].filter(Boolean);
    const bloco = `[${partes.join(' • ')}]`;

    const baseLimpa = String(antigoNotes || '')
      .replace(/\[Portal [^\]]+\]/g, '')
      .replace(/null/gi, '')
      .trim();
    return baseLimpa ? `${baseLimpa} ${bloco}` : bloco;
  }

  function darBaixaFaltasEAvulsos(itens) {
    if (!Array.isArray(itens) || itens.length === 0) return 0;

    const abertas = db.prepare(`
      SELECT id, productName FROM shortages
      WHERE COALESCE(ordered, 0) = 0 AND COALESCE(purchased, 0) = 0
    `).all();

    const stmtMarcar = db.prepare(`UPDATE shortages SET ordered = 1 WHERE id = ?`);
    const stmtDelAvulso = db.prepare(`DELETE FROM belaped_itens_avulsos WHERE TRIM(ean) = ?`);

    const baixados = new Set();
    for (const it of itens) {
      const ean = String(it.ean || '').replace(/\D/g, '');
      if (ean.length >= 8) {
        stmtDelAvulso.run(ean);
      }

      const tokensItem = extrairTokensChave(it.descricao);
      for (const sh of abertas) {
        if (baixados.has(sh.id)) continue;
        const nomeSh = String(sh.productName || '');

        // Match 1: EAN exato embutido na descrição/notes da falta
        if (ean.length >= 8 && nomeSh.includes(ean)) {
          stmtMarcar.run(sh.id);
          baixados.add(sh.id);
          continue;
        }

        // Match 2: correspondência estrita por tokens-chave (>= 2 tokens iguais, e todos os tokens da falta presentes)
        const tokensSh = extrairTokensChave(nomeSh);
        if (tokensSh.length >= 2 && tokensItem.length >= 2) {
          const setItem = new Set(tokensItem);
          const todosPresentes = tokensSh.every(t => setItem.has(t));
          const comNumero = tokensSh.some(t => /\d/.test(t));
          if (todosPresentes && comNumero) {
            stmtMarcar.run(sh.id);
            baixados.add(sh.id);
          }
        }
      }
    }
    return baixados.size;
  }

  function upsertPedidosDoPortal(portalCfg, pedidos) {
    const placeholdersAlias = portalCfg.aliases.map(() => '?').join(',');
    const aliasesUpper = portalCfg.aliases.map(a => a.toUpperCase());

    const stmtNivel1 = db.prepare(`
      SELECT * FROM orders
      WHERE UPPER(TRIM(distributor)) IN (${placeholdersAlias})
        AND (
          UPPER(TRIM(COALESCE(invoiceNumber, ''))) = UPPER(?)
          OR (? <> '' AND UPPER(TRIM(COALESCE(invoiceNumber, ''))) = UPPER(?))
          OR UPPER(COALESCE(notes, '')) LIKE ?
        )
      ORDER BY orderDate DESC
      LIMIT 1
    `);

    const stmtNivel2 = db.prepare(`
      SELECT * FROM orders
      WHERE UPPER(TRIM(distributor)) IN (${placeholdersAlias})
        AND ABS(julianday(orderDate) - julianday(?)) <= 2
        AND totalValue > 0
        AND ? > 0
        AND (ABS(totalValue - ?) / MAX(?, 1)) <= 0.05
      ORDER BY ABS(totalValue - ?) ASC
      LIMIT 1
    `);

    const stmtInsertOrder = db.prepare(`
      INSERT INTO orders (id, orderDate, distributor, seller, totalValue, arrivalForecast, status, paymentMonth, invoiceNumber, paymentMethod, receiptDate, notes, installments, items, isFogueteAmarelo, boletoPath)
      VALUES (@id, @orderDate, @distributor, @seller, @totalValue, @arrivalForecast, @status, @paymentMonth, @invoiceNumber, @paymentMethod, @receiptDate, @notes, @installments, @items, @isFogueteAmarelo, @boletoPath)
    `);

    const stmtUpdateOrder = db.prepare(`
      UPDATE orders
      SET totalValue = @totalValue,
          status = @status,
          invoiceNumber = @invoiceNumber,
          receiptDate = @receiptDate,
          notes = @notes,
          items = @items
      WHERE id = @id
    `);

    const stmtBelaCheck = db.prepare(`SELECT id FROM belaped_pedidos WHERE id = ? OR UPPER(TRIM(COALESCE(numero_pedido_portal, ''))) = UPPER(?) LIMIT 1`);
    const stmtInsertBelaPed = db.prepare(`
      INSERT INTO belaped_pedidos (id, distribuidora, status, total, qtd_itens, qtd_unidades, prazo_previsto, nf, observacoes, criado_por, created_at, updated_at, numero_pedido_portal, prazo_escolhido)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), ?, ?)
    `);
    const stmtUpdateBelaPed = db.prepare(`
      UPDATE belaped_pedidos
      SET status = ?, total = ?, qtd_itens = ?, qtd_unidades = ?, nf = ?, observacoes = ?, updated_at = datetime('now'), numero_pedido_portal = COALESCE(numero_pedido_portal, ?), prazo_escolhido = COALESCE(prazo_escolhido, ?)
      WHERE id = ?
    `);
    const stmtDelBelaItens = db.prepare(`DELETE FROM belaped_pedidos_itens WHERE pedido_id = ?`);
    const stmtInsBelaItem = db.prepare(`
      INSERT INTO belaped_pedidos_itens (pedido_id, ean, descricao, qtd_pedida, preco_cotado, qtd_faturada, preco_cobrado)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    let novos = 0;
    let atualizados = 0;
    let faltasBaixadas = 0;

    db.transaction(() => {
      for (const ped of pedidos) {
        const numero = String(ped.numeroPedido || '').trim();
        if (!numero) continue;

        const nf = ped.notaFiscal ? String(ped.notaFiscal).trim() : '';
        const itensEnriq = enriquecerEansItens(ped.itens || []);
        const total = Number(Number(ped.valorTotal || 0).toFixed(2));
        const dataPed = ped.dataPedido || new Date().toISOString().slice(0, 10);
        const arrivalForecast = calcularPrevisaoEntrega(dataPed);

        // Nível 1: número exato ou NF exata ou #numero nas notas
        let existente = stmtNivel1.get(
          ...aliasesUpper,
          numero,
          nf,
          nf,
          `%#${numero.toUpperCase()}%`
        );

        // Nível 2: mesma distribuidora + data (±2d) + valor (±5%)
        if (!existente && total > 0) {
          existente = stmtNivel2.get(
            ...aliasesUpper,
            dataPed,
            total,
            total,
            total,
            total
          );
        }

        const totalUnidades = itensEnriq.reduce((s, it) => s + (Number(it.quantidade || 1) || 1), 0);
        const statusBela = ped.statusBelinha === 'Entregue'
          ? 'RECEBIDO'
          : (ped.statusBelinha === 'Cancelado' ? 'CANCELADO' : 'FINALIZADO_PELO_USUARIO');

        if (existente) {
          // Nunca regride um pedido já entregue manualmente
          let statusFinal = existente.status;
          if (ped.statusBelinha === 'Entregue' || (ped.statusBelinha === 'Cancelado' && existente.status !== 'Entregue')) {
            statusFinal = ped.statusBelinha;
          }
          const receiptDate = statusFinal === 'Entregue'
            ? (existente.receiptDate || ped.dataEntrega || dataPed)
            : existente.receiptDate;
          const invoiceFinal = nf || existente.invoiceNumber || numero;
          const totalFinal = total > 0 ? total : Number(existente.totalValue || 0);
          let itemsJsonFinal = existente.items;
          if (itensEnriq.length > 0) {
            itemsJsonFinal = JSON.stringify(itensEnriq);
          }
          const notesFinal = formatarObservacaoPortal(portalCfg, ped, existente.notes);

          stmtUpdateOrder.run({
            id: existente.id,
            totalValue: totalFinal,
            status: statusFinal,
            invoiceNumber: invoiceFinal,
            receiptDate,
            notes: notesFinal,
            items: itemsJsonFinal
          });

          const belaRow = stmtBelaCheck.get(existente.id, numero);
          if (belaRow) {
            stmtUpdateBelaPed.run(
              statusBela,
              totalFinal,
              itensEnriq.length || 0,
              totalUnidades,
              nf || null,
              notesFinal,
              numero,
              ped.prazoPagamento || null,
              belaRow.id
            );
            if (itensEnriq.length > 0) {
              stmtDelBelaItens.run(belaRow.id);
              for (const it of itensEnriq) {
                stmtInsBelaItem.run(belaRow.id, it.ean || null, it.descricao, it.quantidade, it.precoUnitario, it.quantidadeAtendida, it.precoUnitario);
              }
            }
          }

          if (statusFinal !== 'Cancelado' && itensEnriq.length > 0) {
            faltasBaixadas += darBaixaFaltasEAvulsos(itensEnriq);
          }
          atualizados++;
        } else {
          // Novo pedido (SEM criar boletos!)
          const orderId = `sync_${portalCfg.id}_${numero.replace(/[^a-zA-Z0-9]/g, '')}_${Date.now()}`;
          const dtMes = new Date(`${dataPed}T12:00:00Z`);
          const paymentMonth = NOMES_MESES[Number.isNaN(dtMes.getTime()) ? new Date().getUTCMonth() : dtMes.getUTCMonth()] || 'Novembro';
          const notesFinal = formatarObservacaoPortal(portalCfg, ped, '');
          const receiptDate = ped.statusBelinha === 'Entregue' ? (ped.dataEntrega || dataPed) : null;

          stmtInsertOrder.run({
            id: orderId,
            orderDate: dataPed,
            distributor: portalCfg.nome,
            seller: ped.vendedor || `Portal ${portalCfg.nome}`,
            totalValue: total,
            arrivalForecast,
            status: ped.statusBelinha || 'Pendente',
            paymentMonth,
            invoiceNumber: nf || numero,
            paymentMethod: 'Boleto',
            receiptDate,
            notes: notesFinal,
            installments: '[]',
            items: JSON.stringify(itensEnriq),
            isFogueteAmarelo: 0,
            boletoPath: null
          });

          stmtInsertBelaPed.run(
            orderId,
            portalCfg.nome,
            statusBela,
            total,
            itensEnriq.length,
            totalUnidades,
            arrivalForecast,
            nf || numero,
            notesFinal,
            `Sync ${portalCfg.nome}`,
            numero,
            ped.prazoPagamento || null
          );

          for (const it of itensEnriq) {
            stmtInsBelaItem.run(orderId, it.ean || null, it.descricao, it.quantidade, it.precoUnitario, it.quantidadeAtendida, it.precoUnitario);
          }

          if (ped.statusBelinha !== 'Cancelado' && itensEnriq.length > 0) {
            faltasBaixadas += darBaixaFaltasEAvulsos(itensEnriq);
          }
          novos++;
        }
      }
    })();

    return { novos, atualizados, faltasBaixadas };
  }

  async function executarPortal(portalCfg, dias = 15, origem = 'manual') {
    if (portaisRodando.has(portalCfg.id)) {
      return { portalId: portalCfg.id, status: 'rodando', ignorado: true };
    }

    portaisRodando.add(portalCfg.id);
    const inicioIso = new Date().toISOString();
    atualizarLogPortal(portalCfg.id, {
      ultimo_inicio: inicioIso,
      status: 'rodando',
      mensagem: 'Consultando pedidos no portal...',
      origem
    });

    let robot = null;
    try {
      robot = portalCfg.createRobot();

      const resultado = await comTimeout((async () => {
        if (!portalCfg.skipIniciar && typeof robot.iniciar === 'function') {
          const initRes = await robot.iniciar();
          if (initRes && initRes.sucesso === false) {
            return {
              sucesso: false,
              requer2FA: Boolean(initRes.requer2FA),
              offlineLocal: Boolean(initRes.offlineLocal),
              erro: initRes.erro || 'Falha de autenticação',
              pedidos: []
            };
          }
        }
        return await robot.listarPedidosRecentes(dias);
      })(), TIMEOUT_PORTAL_MS, portalCfg.nome);

      const fimIso = new Date().toISOString();

      if (!resultado || !resultado.sucesso) {
        const st = resultado?.requer2FA ? '2fa' : (resultado?.offlineLocal ? 'offline' : 'erro');
        const msg = resultado?.erro || 'Falha desconhecida ao consultar pedidos';
        atualizarLogPortal(portalCfg.id, {
          ultimo_fim: fimIso,
          status: st,
          mensagem: msg,
          origem
        });
        return { portalId: portalCfg.id, nome: portalCfg.nome, status: st, erro: msg };
      }

      const pedidos = Array.isArray(resultado.pedidos) ? resultado.pedidos : [];
      const { novos, atualizados, faltasBaixadas } = upsertPedidosDoPortal(portalCfg, pedidos);

      const msgOk = pedidos.length === 0
        ? `Nenhum pedido nos últimos ${dias} dias`
        : `${pedidos.length} pedido(s) verificado(s): ${novos} novo(s), ${atualizados} atualizado(s)`;

      atualizarLogPortal(portalCfg.id, {
        ultimo_fim: fimIso,
        status: 'ok',
        pedidos_encontrados: pedidos.length,
        pedidos_novos: novos,
        pedidos_atualizados: atualizados,
        faltas_baixadas: faltasBaixadas,
        mensagem: msgOk,
        origem
      });

      return {
        portalId: portalCfg.id,
        nome: portalCfg.nome,
        status: 'ok',
        encontrados: pedidos.length,
        novos,
        atualizados,
        faltasBaixadas
      };
    } catch (err) {
      const fimIso = new Date().toISOString();
      const msg = err.message || 'Erro inesperado';
      const is2fa = /2fa|captcha|código|verificação|login/i.test(msg);
      const st = is2fa ? '2fa' : 'erro';
      atualizarLogPortal(portalCfg.id, {
        ultimo_fim: fimIso,
        status: st,
        mensagem: msg,
        origem
      });
      return { portalId: portalCfg.id, nome: portalCfg.nome, status: st, erro: msg };
    } finally {
      if (robot && typeof robot.fechar === 'function') {
        await robot.fechar().catch(() => {});
      }
      portaisRodando.delete(portalCfg.id);
    }
  }

  async function sincronizar({ portalIds = null, dias = 15, origem = 'manual' } = {}) {
    if (emAndamento && (!Array.isArray(portalIds) || portalIds.length === 0)) {
      return { alreadyRunning: true, ...obterStatus() };
    }

    const alvo = Array.isArray(portalIds) && portalIds.length > 0
      ? PORTAIS_SYNC_PEDIDOS.filter(p => portalIds.includes(p.id))
      : PORTAIS_SYNC_PEDIDOS;

    if (alvo.length === 0) {
      return { success: false, erro: 'Nenhum portal válido informado.' };
    }

    const ehBatchCompleto = !Array.isArray(portalIds) || portalIds.length > 1;
    if (ehBatchCompleto) {
      emAndamento = true;
      inicioExecucaoAtual = new Date().toISOString();
    }

    try {
      const httpPortals = alvo.filter(p => p.transporte === 'http');
      const browserPortals = alvo.filter(p => p.transporte === 'browser');

      const httpPromise = Promise.all(httpPortals.map(p => executarPortal(p, dias, origem)));

      let idx = 0;
      const browserResults = [];
      const workers = Array.from({ length: Math.min(MAX_CONCORRENCIA_BROWSER, Math.max(browserPortals.length, 1)) }, async () => {
        while (idx < browserPortals.length) {
          const cur = idx++;
          const res = await executarPortal(browserPortals[cur], dias, origem);
          browserResults.push(res);
        }
      });

      const [httpResults] = await Promise.all([httpPromise, Promise.all(workers)]);
      const resultados = [...httpResults, ...browserResults];

      return {
        success: true,
        origem,
        dias,
        resultados,
        resumo: {
          totalPortais: resultados.length,
          ok: resultados.filter(r => r.status === 'ok').length,
          atencao: resultados.filter(r => r.status === '2fa' || r.status === 'erro' || r.status === 'offline').length,
          novos: resultados.reduce((s, r) => s + (r.novos || 0), 0),
          atualizados: resultados.reduce((s, r) => s + (r.atualizados || 0), 0),
          faltasBaixadas: resultados.reduce((s, r) => s + (r.faltasBaixadas || 0), 0)
        }
      };
    } finally {
      if (ehBatchCompleto) {
        emAndamento = false;
        ultimaExecucaoFim = new Date().toISOString();
      }
    }
  }

  function obterStatus() {
    const portais = db.prepare(`
      SELECT * FROM portal_orders_sync_log ORDER BY portal_nome ASC
    `).all();

    // Preserva a ordem configurada em PORTAIS_SYNC_PEDIDOS
    const ordemMap = new Map(PORTAIS_SYNC_PEDIDOS.map((p, idx) => [p.id, idx]));
    portais.sort((a, b) => (ordemMap.get(a.portal_id) ?? 99) - (ordemMap.get(b.portal_id) ?? 99));

    const rodandoAgora = portais.some(p => p.status === 'rodando') || portaisRodando.size > 0;
    const totalOk = portais.filter(p => p.status === 'ok').length;
    const totalAtencao = portais.filter(p => p.status === '2fa' || p.status === 'erro' || p.status === 'offline').length;
    const totalNovos = portais.reduce((s, p) => s + (p.pedidos_novos || 0), 0);
    const totalAtualizados = portais.reduce((s, p) => s + (p.pedidos_atualizados || 0), 0);
    const ultimaSincronizacao = portais
      .map(p => p.ultimo_fim)
      .filter(Boolean)
      .sort()
      .pop() || ultimaExecucaoFim;

    return {
      emAndamento: emAndamento || rodandoAgora,
      inicioExecucaoAtual,
      ultimaSincronizacao,
      resumo: {
        totalPortais: portais.length,
        ok: totalOk,
        atencao: totalAtencao,
        novos: totalNovos,
        atualizados: totalAtualizados
      },
      portais
    };
  }

  return {
    PORTAIS_SYNC_PEDIDOS,
    sincronizar,
    obterStatus
  };
}

module.exports = {
  PORTAIS_SYNC_PEDIDOS,
  createPortalOrdersSyncService
};
