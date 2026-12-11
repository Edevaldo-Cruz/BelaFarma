/**
 * promo-watcher.service.js
 * Vigia de Promoções & Banners Multi-Portal da BelaFarma.
 *
 * Fluxo em 2 etapas (anti-"metade do dobro"):
 *  1. Captura banners/ofertas/feirões nos 7 portais ativos (em lotes de 2 para poupar RAM).
 *  2. Etapa 1 (Digifarma + Anti-Duplicidade 7 dias):
 *     - Grupo 1 (FALTA): saldo <= 0 ou cobertura < 15d com preço <= última compra.
 *     - Grupo 2 (OPORTUNIDADE): alto giro (V90 >= 4) com preço >= 10% abaixo da última compra.
 *  3. Etapa 2 (Prova Real Multi-Portal nos ~35 finalistas):
 *     - Cota finalistas em MG Med + Oriente + Distrimed (pulando o portal da promo).
 *     - Só aprova se vencer ou empatar em até +2% do menor concorrente de hoje.
 *  4. Anti-spam + Alertas:
 *     - Dispara alerta na Belinha (WhatsApp do Edevaldo) e no topo do PDV/BelaFarma
 *       somente quando houver >= 3 itens aprovados OU economia estimada >= R$ 30,00,
 *       sem repetir o mesmo banner no mesmo dia.
 */

const crypto = require('crypto');
const { queryDigifarma } = require('./digifarma.service');
const messageSender = require('./message-sender.service');
// Issue #36 (Fase 6): motores integrados — a Vigia passa a enxergar pedidos,
// chegadas via NF e equivalentes (serviço unificado da Fase 4).
const motoresIntegradosService = require('./motores-integrados.service');

const PORTAIS_CONFIG = [
  { id: 'profarma', nome: 'Profarma', minimo: 300, loader: () => require('../belaped-robot-profarma').ProfarmaRobot, opts: { headless: true } },
  { id: 'dpc', nome: 'DPC', minimo: 300, loader: () => require('../belaped-robot-dpc').DpcRobot, opts: { headless: true } },
  { id: 'oriente', nome: 'Oriente', minimo: 300, loader: () => require('../belaped-robot-oriente').OrienteRobot, opts: { headless: true } },
  { id: 'distrimed', nome: 'Distrimed', minimo: 300, loader: () => require('../belaped-robot-distrimed').DistrimedRobot, opts: { headless: true } },
  { id: 'divimed', nome: 'Divimed', minimo: 400, loader: () => require('../belaped-robot-divimed').DivimedRobot, opts: { headless: true } },
  { id: 'mgmed', nome: 'MG Med', minimo: 200, loader: () => require('../belaped-robot-mgmedicamentos'), opts: {} },
  { id: 'orgafarma', nome: 'Orgafarma', minimo: 300, loader: () => require('../belaped-robot-orgafarma'), opts: {} }
];

const estadoExecucao = {
  emAndamento: false,
  iniciadoEm: null,
  finalizadoEm: null,
  portalAtual: null,
  progresso: '',
  ultimoResumo: null,
  ultimoErro: null
};

function ensurePromoWatcherSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS belaped_promo_campanhas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash_campanha TEXT UNIQUE NOT NULL,
      portal TEXT NOT NULL,
      portal_id TEXT NOT NULL,
      titulo TEXT NOT NULL,
      banner_url TEXT,
      status TEXT NOT NULL DEFAULT 'NOVA',
      total_itens_capturados INTEGER DEFAULT 0,
      total_itens_aprovados INTEGER DEFAULT 0,
      qtd_faltas INTEGER DEFAULT 0,
      qtd_oportunidades INTEGER DEFAULT 0,
      valor_total_sugerido REAL DEFAULT 0,
      economia_estimada REAL DEFAULT 0,
      pedido_minimo_portal REAL DEFAULT 300,
      atinge_minimo INTEGER DEFAULT 0,
      alertado_belinha_em TEXT,
      dispensado_em TEXT,
      criado_em TEXT DEFAULT (datetime('now', 'localtime')),
      atualizado_em TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS belaped_promo_itens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campanha_id INTEGER NOT NULL,
      ean TEXT NOT NULL,
      produto_id INTEGER,
      descricao TEXT NOT NULL,
      laboratorio TEXT,
      grupo TEXT NOT NULL DEFAULT 'FALTA',
      saldo_atual REAL DEFAULT 0,
      v30 REAL DEFAULT 0,
      v90 REAL DEFAULT 0,
      preco_promo REAL NOT NULL,
      ult_compra REAL,
      diff_ult_pct REAL,
      melhor_concorrente_portal TEXT,
      melhor_concorrente_preco REAL,
      economia_unitaria REAL DEFAULT 0,
      qtd_sugerida INTEGER DEFAULT 2,
      subtotal REAL DEFAULT 0,
      aprovado INTEGER DEFAULT 1,
      motivo_rejeicao TEXT,
      enviado_carrinho INTEGER DEFAULT 0,
      FOREIGN KEY (campanha_id) REFERENCES belaped_promo_campanhas(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_promo_campanhas_status ON belaped_promo_campanhas(status, criado_em);
    CREATE INDEX IF NOT EXISTS idx_promo_itens_campanha ON belaped_promo_itens(campanha_id, aprovado);
  `);
}

function getHojeIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function gerarHashCampanha(portalId, titulo, dataIso) {
  const base = `${portalId}|${dataIso}|${String(titulo || '').toUpperCase().replace(/\s+/g, ' ').trim().slice(0, 80)}`;
  return crypto.createHash('sha1').update(base).digest('hex');
}

function coletarEansBloqueados(db) {
  const bloqueados = new Set();
  const hoje = getHojeIso();

  try {
    const regras = db.prepare(`SELECT ean FROM belaped_produtos_regras WHERE ja_pedido_ate >= ? AND ean IS NOT NULL`).all(hoje);
    for (const r of regras) {
      const e = String(r.ean || '').replace(/\D/g, '');
      if (e) bloqueados.add(e);
    }
  } catch (_) {}

  try {
    const itensPed = db.prepare(`
      SELECT DISTINCT pi.ean
      FROM belaped_pedidos_itens pi
      JOIN belaped_pedidos p ON p.id = pi.pedido_id
      WHERE p.created_at >= datetime('now', 'localtime', '-7 days')
        AND p.status NOT IN ('CANCELADO', 'ERRO')
        AND pi.ean IS NOT NULL
    `).all();
    for (const r of itensPed) {
      const e = String(r.ean || '').replace(/\D/g, '');
      if (e) bloqueados.add(e);
    }
  } catch (_) {}

  return bloqueados;
}

async function carregarCatalogoDigifarma() {
  const vendasRows = await queryDigifarma(`
    SELECT iv.PRODUTO_ID,
      SUM(CASE WHEN cv.VENDA_DATA_HORA >= CURRENT_DATE - 30 THEN iv.ITEMVEND_QUANT ELSE 0 END) AS V30,
      SUM(CASE WHEN cv.VENDA_DATA_HORA >= CURRENT_DATE - 90 THEN iv.ITEMVEND_QUANT ELSE 0 END) AS V90
    FROM ITEM_VENDAS iv
    JOIN CAB_VENDAS cv ON cv.VENDA_NOTA_ID = iv.VENDA_NOTA_ID
    WHERE (cv.CANCELADO IS NULL OR cv.CANCELADO <> 'S')
      AND cv.VENDA_DATA_HORA >= CURRENT_DATE - 90
    GROUP BY iv.PRODUTO_ID
  `, [], 45000);

  const prodRows = await queryDigifarma(`
    SELECT PRODUTO_ID, COD_BARRAS, PRODUTO, APRESENTACAO, PROD_SALDO, VALOR_ULT_COMPRA, PROD_PRVENDA
    FROM PRODUTOS
    WHERE PROD_ATIVO = 'S'
  `, [], 45000);

  const vMap = new Map(vendasRows.map(v => [Number(v.PRODUTO_ID), { v30: Number(v.V30 || 0), v90: Number(v.V90 || 0) }]));
  const byEan = new Map();

  for (const p of prodRows) {
    const ean = String(p.COD_BARRAS || '').replace(/\D/g, '');
    if (!ean || ean.length < 8) continue;
    const v = vMap.get(Number(p.PRODUTO_ID)) || { v30: 0, v90: 0 };
    byEan.set(ean, {
      produto_id: Number(p.PRODUTO_ID),
      ean,
      descricao: `${String(p.PRODUTO || '').trim()} ${String(p.APRESENTACAO || '').trim()}`.trim(),
      saldo: Number(p.PROD_SALDO || 0),
      ultCompra: Number(p.VALOR_ULT_COMPRA || 0),
      prVenda: Number(p.PROD_PRVENDA || 0),
      v30: v.v30,
      v90: v.v90
    });
  }

  return byEan;
}

/**
 * Etapa 1: Filtra itens capturados de um banner contra Digifarma + anti-duplicidade
 * Fase 6 (Issue #36): quando `db` é informado, a verificação usa o serviço
 * unificado da Fase 4 (janela de 7 dias, como o bloqueio anterior) — além do
 * EAN exato em `belaped_pedidos`/regras, cobre equivalentes, pedidos legados
 * e chegadas via NF. Itens bloqueados NÃO somem em silêncio: voltam em
 * `bloqueados` com o motivo, para serem salvos como rejeitados e exibidos
 * na UI. Sem `db`, mantém o comportamento legado (só o Set `bloqueados`).
 * Retorna { finalistas, bloqueados }.
 */
function triarItensCampanha(itensBrutos, catalogoDigi, bloqueados, db) {
  const finalistas = [];
  const bloqueadosDetalhe = [];
  const vistos = new Set();

  // Fase 6: verificação em lote (uma chamada) dos EANs capturados.
  let mapaDuplicidade = null;
  if (db) {
    try {
      const candidatos = [];
      const vistosCand = new Set();
      for (const raw of (itensBrutos || [])) {
        const eanCand = String(raw.ean || '').replace(/\D/g, '');
        const precoCand = Number(raw.preco || 0);
        if (!eanCand || eanCand.length < 8 || precoCand <= 0 || vistosCand.has(eanCand)) continue;
        vistosCand.add(eanCand);
        candidatos.push({ ean: eanCand, descricao: String(raw.descricao || '') });
      }
      const verif = motoresIntegradosService.verificarLote(db, candidatos, { janelaDias: 7 });
      mapaDuplicidade = verif.porEan;
    } catch (e) {
      mapaDuplicidade = null;
    }
  }

  for (const raw of (itensBrutos || [])) {
    const ean = String(raw.ean || '').replace(/\D/g, '');
    const precoPromo = Number(raw.preco || 0);
    if (!ean || ean.length < 8 || precoPromo <= 0 || vistos.has(ean)) continue;
    vistos.add(ean);

    if (bloqueados.has(ean)) continue;

    const dg = catalogoDigi.get(ean) || catalogoDigi.get(ean.replace(/^0+/, ''));
    if (!dg || dg.v90 < 1) continue;

    const ult = dg.ultCompra > 0.4 ? dg.ultCompra : null;
    if (!ult) continue;

    // Descarta divergência evidente de embalagem (caixa vs unidade)
    const ratio = precoPromo / ult;
    if (ratio < 0.30 || ratio > 2.5) continue;

    const diffUltPct = Number((((precoPromo - ult) / ult) * 100).toFixed(1));
    const giroDiario = Math.max(dg.v30 / 30, dg.v90 / 90);
    const coberturaDias = giroDiario > 0 ? dg.saldo / giroDiario : 999;

    const ehFaltaOuBaixo = (dg.saldo <= 0 || coberturaDias < 15) && precoPromo <= ult * 1.005;
    const ehOportunidadeGiro = !ehFaltaOuBaixo && dg.v90 >= 4 && precoPromo <= ult * 0.90;

    if (!ehFaltaOuBaixo && !ehOportunidadeGiro) continue;

    const grupo = ehFaltaOuBaixo ? 'FALTA' : 'OPORTUNIDADE';
    const mediaMensal = Math.max(dg.v30, Math.ceil(dg.v90 / 3));
    const qtdSugerida = Math.max(2, Math.min(12, Math.ceil(mediaMensal * (grupo === 'OPORTUNIDADE' ? 1.2 : 1.0))));
    const economiaUnit = Math.max(0, Number((ult - precoPromo).toFixed(2)));

    // Fase 6: já pedido / já chegou (incluindo por equivalente) não vira
    // finalista — vira item rejeitado com motivo, visível na UI.
    const dup = mapaDuplicidade ? mapaDuplicidade.get(ean) : null;
    if (dup && dup.duplicado) {
      const anotado = {
        ean,
        produto_id: dg.produto_id,
        descricao: raw.descricao || dg.descricao,
        laboratorio: raw.laboratorio || '',
        grupo,
        saldo_atual: dg.saldo,
        v30: dg.v30,
        v90: dg.v90,
        preco_promo: Number(precoPromo.toFixed(2)),
        ult_compra: Number(ult.toFixed(2)),
        diff_ult_pct: diffUltPct,
        economia_unitaria: economiaUnit,
        qtd_sugerida: qtdSugerida,
        subtotal: Number((precoPromo * qtdSugerida).toFixed(2))
      };
      const motivo = motoresIntegradosService.motivoDuplicidade({
        duplicidade_status: dup.status,
        duplicidade_match_tipo: dup.match_tipo,
        duplicidade_distribuidora: dup.distribuidora,
        duplicidade_data: dup.data,
        duplicidade_numero_pedido_portal: dup.numero_pedido_portal,
        duplicidade_numero_pedido: dup.numero_pedido,
        duplicidade_numero_nf: dup.numero_nf,
        duplicidade_data_chegada: dup.data_chegada
      });
      bloqueadosDetalhe.push({ ...anotado, motivo_rejeicao: motivo || 'Já pedido ou já recebido nos últimos 7 dias.' });
      continue;
    }

    finalistas.push({
      ean,
      produto_id: dg.produto_id,
      descricao: raw.descricao || dg.descricao,
      laboratorio: raw.laboratorio || '',
      grupo,
      saldo_atual: dg.saldo,
      v30: dg.v30,
      v90: dg.v90,
      preco_promo: Number(precoPromo.toFixed(2)),
      ult_compra: Number(ult.toFixed(2)),
      diff_ult_pct: diffUltPct,
      economia_unitaria: economiaUnit,
      qtd_sugerida: qtdSugerida,
      subtotal: Number((precoPromo * qtdSugerida).toFixed(2))
    });
  }

  // Prioriza Faltas + maior economia total
  finalistas.sort((a, b) => {
    if (a.grupo !== b.grupo) return a.grupo === 'FALTA' ? -1 : 1;
    return (b.economia_unitaria * b.qtd_sugerida) - (a.economia_unitaria * a.qtd_sugerida);
  });

  return { finalistas: finalistas.slice(0, 35), bloqueados: bloqueadosDetalhe.slice(0, 35) };
}

/**
 * Etapa 2: Prova real multi-portal apenas para os finalistas (anti-"metade do dobro")
 */
async function validarFinalistasMultiPortal(portalOrigemId, finalistas) {
  if (!finalistas || finalistas.length === 0) return [];

  const referencias = PORTAIS_CONFIG.filter(
    p => ['mgmed', 'oriente', 'distrimed'].includes(p.id) && p.id !== portalOrigemId
  );

  const ofertasPorEan = new Map();
  for (const f of finalistas) ofertasPorEan.set(f.ean, []);

  await Promise.allSettled(
    referencias.map(async (ref) => {
      const Cls = ref.loader();
      const robot = new Cls(ref.opts);
      try {
        await robot.iniciar();
        for (const f of finalistas) {
          const c = await robot.cotarEAN(f.ean, '', { cotarPorEssencia: false }).catch(() => null);
          if (c && c.disponivel && Number(c.preco) > 0) {
            ofertasPorEan.get(f.ean).push({ portal: ref.nome, preco: Number(c.preco) });
          }
        }
      } catch (e) {
        console.warn(`[PromoWatcher] Aviso prova real (${ref.nome}):`, e.message);
      } finally {
        await Promise.resolve(robot.fechar?.()).catch(() => {});
      }
    })
  );

  return finalistas.map((f) => {
    const conc = (ofertasPorEan.get(f.ean) || []).sort((a, b) => a.preco - b.preco);
    const melhorConc = conc[0] || null;
    // Aprova se não houver concorrente mais barato OU se empatar em até +2%
    const aprovado = !melhorConc || f.preco_promo <= melhorConc.preco * 1.02;
    const motivoRejeicao = aprovado
      ? null
      : `${melhorConc.portal} tem mais barato hoje (R$ ${melhorConc.preco.toFixed(2)})`;

    // Economia real considera o melhor entre última compra e concorrente
    const refPreco = melhorConc ? Math.min(f.ult_compra, melhorConc.preco) : f.ult_compra;
    const ecoRealUnit = Math.max(0, Number((refPreco - f.preco_promo).toFixed(2)));

    return {
      ...f,
      melhor_concorrente_portal: melhorConc ? melhorConc.portal : null,
      melhor_concorrente_preco: melhorConc ? Number(melhorConc.preco.toFixed(2)) : null,
      economia_unitaria: ecoRealUnit,
      aprovado: aprovado ? 1 : 0,
      motivo_rejeicao: motivoRejeicao
    };
  });
}

async function enviarAlertaBelinha(campanha, itensAprovados) {
  const destino = (process.env.EDEVALDO_WHATSAPP || process.env.ADMIN_WHATSAPP || '+5532988634755')
    .split(',')[0]
    .trim();

  const faltas = itensAprovados.filter(i => i.grupo === 'FALTA');
  const oport = itensAprovados.filter(i => i.grupo === 'OPORTUNIDADE');
  const top = itensAprovados.slice(0, 8);

  const linhas = [
    `🔥 *RADAR DE PROMOÇÕES BELAFARMA*`,
    `📦 *${campanha.portal}* — ${campanha.titulo}`,
    ``,
    `✅ *${campanha.total_itens_aprovados} itens validados* (prova real contra concorrentes + zero duplicidade 7d):`,
    `• 🔴 Faltas / Estoque baixo: *${faltas.length}*`,
    `• 🟢 Oportunidades alto giro (≥10% off): *${oport.length}*`,
    `• 💰 Total sugerido: *R$ ${campanha.valor_total_sugerido.toFixed(2).replace('.', ',')}* ${campanha.atinge_minimo ? '✅ (bate o mínimo!)' : `⚠️ (mínimo R$ ${campanha.pedido_minimo_portal.toFixed(0)})`}`,
    `• 📉 Economia real estimada: *R$ ${campanha.economia_estimada.toFixed(2).replace('.', ',')}*`,
    ``,
    `*Destaques:*`
  ];

  for (const it of top) {
    const tag = it.grupo === 'FALTA' ? '🔴' : '🟢';
    const concStr = it.melhor_concorrente_preco
      ? ` | 2º: ${it.melhor_concorrente_portal} R$${it.melhor_concorrente_preco.toFixed(2)}`
      : '';
    linhas.push(`${tag} *${it.descricao.slice(0, 38)}* — ${it.qtd_sugerida}x R$${it.preco_promo.toFixed(2)} (Últ. R$${it.ult_compra.toFixed(2)} / ${it.diff_ult_pct}%${concStr})`);
  }

  linhas.push(``);
  linhas.push(`👉 Abra o *BelaPed → Radar de Promoções* (ou clique no alerta do PDV) para enviar ao carrinho em 1 clique.`);
  linhas.push(`💬 Ou responda aqui: *montar promo #${campanha.id}*`);

  try {
    await messageSender.sendMessage(destino, linhas.join('\n'));
    return true;
  } catch (err) {
    console.error('[PromoWatcher] Falha ao enviar alerta na Belinha:', err.message);
    return false;
  }
}

/**
 * Executa varredura completa (ou de portais específicos) de banners e promoções
 */
async function executarVarreduraPromocoes(db, opts = {}) {
  ensurePromoWatcherSchema(db);

  if (estadoExecucao.emAndamento) {
    return { iniciado: false, motivo: 'Varredura já está em andamento.', estado: estadoExecucao };
  }

  const portaisFiltro = Array.isArray(opts.portais) && opts.portais.length > 0
    ? opts.portais.map(p => String(p).toLowerCase())
    : PORTAIS_CONFIG.map(p => p.id);

  const alvos = PORTAIS_CONFIG.filter(p => portaisFiltro.includes(p.id));
  const hoje = getHojeIso();

  estadoExecucao.emAndamento = true;
  estadoExecucao.iniciadoEm = new Date().toISOString();
  estadoExecucao.finalizadoEm = null;
  estadoExecucao.ultimoErro = null;
  estadoExecucao.progresso = 'Carregando Digifarma e bloqueio anti-duplicidade...';

  const resumo = { data: hoje, portaisAnalisados: [], campanhasSalvas: 0, alertasEmitidos: 0, bloqueadosDuplicidade: 0, erros: [] };

  try {
    const [catalogoDigi, bloqueados] = await Promise.all([
      carregarCatalogoDigifarma(),
      Promise.resolve(coletarEansBloqueados(db))
    ]);

    console.log(`[PromoWatcher] Iniciando varredura em ${alvos.length} portais (${catalogoDigi.size} produtos Digifarma, ${bloqueados.size} EANs bloqueados 7d).`);

    // Processa em lotes de 2 portais para proteger RAM do servidor 192.168.1.70
    for (let i = 0; i < alvos.length; i += 2) {
      const lote = alvos.slice(i, i + 2);
      estadoExecucao.portalAtual = lote.map(p => p.nome).join(' + ');
      estadoExecucao.progresso = `Varrendo banners em ${estadoExecucao.portalAtual}...`;

      const capturas = await Promise.allSettled(
        lote.map(async (portalCfg) => {
          const Cls = portalCfg.loader();
          const robot = new Cls(portalCfg.opts);
          try {
            await robot.iniciar();
            if (typeof robot.capturarPromocoesBanners !== 'function') {
              return { portalCfg, campanhas: [] };
            }
            const campanhas = await robot.capturarPromocoesBanners();
            return { portalCfg, campanhas: Array.isArray(campanhas) ? campanhas : [] };
          } finally {
            await Promise.resolve(robot.fechar?.()).catch(() => {});
          }
        })
      );

      for (const cap of capturas) {
        if (cap.status !== 'fulfilled') {
          resumo.erros.push(cap.reason?.message || 'Erro desconhecido');
          continue;
        }
        const { portalCfg, campanhas } = cap.value;
        resumo.portaisAnalisados.push({ portal: portalCfg.nome, campanhasEncontradas: campanhas.length });

        for (const camp of campanhas) {
          const titulo = String(camp.titulo || `Ofertas ${portalCfg.nome}`).trim();
          const itensBrutos = Array.isArray(camp.itens) ? camp.itens : [];
          if (itensBrutos.length === 0) continue;

          const hash = gerarHashCampanha(portalCfg.id, titulo, hoje);
          const jaExiste = db.prepare(`SELECT id, alertado_belinha_em FROM belaped_promo_campanhas WHERE hash_campanha = ?`).get(hash);
          if (jaExiste && !opts.forcarReanalise) {
            continue;
          }

          estadoExecucao.progresso = `Triando ${itensBrutos.length} itens de "${titulo}" (${portalCfg.nome})...`;
          // Fase 6 (Issue #36): a triagem devolve finalistas + bloqueados por
          // duplicidade (já pedido / já chegou / equivalente, 7 dias).
          const triagem = triarItensCampanha(itensBrutos, catalogoDigi, bloqueados, db);
          const finalistas = triagem.finalistas;
          const bloqueadosDuplicidade = triagem.bloqueados || [];
          resumo.bloqueadosDuplicidade += bloqueadosDuplicidade.length;
          if (finalistas.length === 0) continue;

          estadoExecucao.progresso = `Prova real multi-portal para ${finalistas.length} finalistas (${portalCfg.nome})...`;
          const validados = await validarFinalistasMultiPortal(portalCfg.id, finalistas);
          // Fase 6: bloqueados por duplicidade são salvos como rejeitados
          // (aprovado = 0, motivo visível na UI) junto aos validados.
          const validadosComBloqueados = [
            ...validados,
            ...bloqueadosDuplicidade.map(b => ({
              ...b,
              melhor_concorrente_portal: null,
              melhor_concorrente_preco: null,
              aprovado: 0,
              motivo_rejeicao: b.motivo_rejeicao
            }))
          ];
          const aprovados = validados.filter(v => v.aprovado === 1);

          const qtdFaltas = aprovados.filter(v => v.grupo === 'FALTA').length;
          const qtdOport = aprovados.filter(v => v.grupo === 'OPORTUNIDADE').length;
          const valorTotal = Number(aprovados.reduce((s, x) => s + x.subtotal, 0).toFixed(2));
          const economiaTotal = Number(aprovados.reduce((s, x) => s + (x.economia_unitaria * x.qtd_sugerida), 0).toFixed(2));
          const atingeMinimo = valorTotal >= portalCfg.minimo ? 1 : 0;

          // Gatilho anti-spam: só salva/alerta se >= 3 itens aprovados OU economia >= R$ 30
          const relevante = aprovados.length >= 3 || economiaTotal >= 30;
          if (!relevante) continue;

          let campanhaId;
          if (jaExiste) {
            campanhaId = jaExiste.id;
            db.prepare(`DELETE FROM belaped_promo_itens WHERE campanha_id = ?`).run(campanhaId);
            db.prepare(`
              UPDATE belaped_promo_campanhas
              SET total_itens_capturados = ?, total_itens_aprovados = ?, qtd_faltas = ?, qtd_oportunidades = ?,
                  valor_total_sugerido = ?, economia_estimada = ?, atinge_minimo = ?, atualizado_em = datetime('now', 'localtime')
              WHERE id = ?
            `).run(itensBrutos.length, aprovados.length, qtdFaltas, qtdOport, valorTotal, economiaTotal, atingeMinimo, campanhaId);
          } else {
            const ins = db.prepare(`
              INSERT INTO belaped_promo_campanhas (
                hash_campanha, portal, portal_id, titulo, banner_url, status,
                total_itens_capturados, total_itens_aprovados, qtd_faltas, qtd_oportunidades,
                valor_total_sugerido, economia_estimada, pedido_minimo_portal, atinge_minimo
              ) VALUES (?, ?, ?, ?, ?, 'NOVA', ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              hash, portalCfg.nome, portalCfg.id, titulo, camp.bannerUrl || null,
              itensBrutos.length, aprovados.length, qtdFaltas, qtdOport,
              valorTotal, economiaTotal, portalCfg.minimo, atingeMinimo
            );
            campanhaId = ins.lastInsertRowid;
          }

          const stmtItem = db.prepare(`
            INSERT INTO belaped_promo_itens (
              campanha_id, ean, produto_id, descricao, laboratorio, grupo,
              saldo_atual, v30, v90, preco_promo, ult_compra, diff_ult_pct,
              melhor_concorrente_portal, melhor_concorrente_preco, economia_unitaria,
              qtd_sugerida, subtotal, aprovado, motivo_rejeicao
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);

          const insertMany = db.transaction((rows) => {
            for (const x of rows) {
              stmtItem.run(
                campanhaId, x.ean, x.produto_id, x.descricao, x.laboratorio, x.grupo,
                x.saldo_atual, x.v30, x.v90, x.preco_promo, x.ult_compra, x.diff_ult_pct,
                x.melhor_concorrente_portal, x.melhor_concorrente_preco, x.economia_unitaria,
                x.qtd_sugerida, x.subtotal, x.aprovado, x.motivo_rejeicao
              );
            }
          });
          insertMany(validadosComBloqueados);
          resumo.campanhasSalvas++;

          // Dispara alerta na Belinha se ainda não alertado hoje
          if (!jaExiste?.alertado_belinha_em) {
            const campObj = db.prepare(`SELECT * FROM belaped_promo_campanhas WHERE id = ?`).get(campanhaId);
            const okWa = await enviarAlertaBelinha(campObj, aprovados);
            if (okWa) {
              db.prepare(`UPDATE belaped_promo_campanhas SET status = 'ALERTADA', alertado_belinha_em = datetime('now', 'localtime') WHERE id = ?`).run(campanhaId);
              resumo.alertasEmitidos++;
            }
          }
        }
      }
    }

    estadoExecucao.ultimoResumo = resumo;
    estadoExecucao.progresso = 'Concluído';
    return { iniciado: true, sucesso: true, resumo };
  } catch (err) {
    console.error('[PromoWatcher] Erro fatal na varredura:', err);
    estadoExecucao.ultimoErro = err.message;
    return { iniciado: true, sucesso: false, erro: err.message, resumo };
  } finally {
    estadoExecucao.emAndamento = false;
    estadoExecucao.portalAtual = null;
    estadoExecucao.finalizadoEm = new Date().toISOString();
  }
}

/**
 * Envia os itens selecionados de uma campanha para o carrinho do portal (SEM limpar o carrinho existente!)
 * `opcoes.forcarEans`: EANs que o usuário confirmou mesmo assim (vão ao carrinho apesar da duplicidade).
 */
async function enviarCampanhaParaCarrinho(db, campanhaId, itensCustom = null, opcoes = {}) {
  ensurePromoWatcherSchema(db);
  const campanha = db.prepare(`SELECT * FROM belaped_promo_campanhas WHERE id = ?`).get(campanhaId);
  if (!campanha) throw new Error(`Campanha #${campanhaId} não encontrada.`);

  const portalCfg = PORTAIS_CONFIG.find(p => p.id === campanha.portal_id);
  if (!portalCfg) throw new Error(`Portal "${campanha.portal_id}" não suportado.`);

  let itens = [];
  if (Array.isArray(itensCustom) && itensCustom.length > 0) {
    itens = itensCustom.map(x => ({
      id: x.id,
      ean: String(x.ean || '').replace(/\D/g, ''),
      qtd: Math.max(1, parseInt(x.qtd || x.qtd_sugerida || 1, 10)),
      descricao: x.descricao || ''
    })).filter(x => x.ean);
  } else {
    const rows = db.prepare(`SELECT * FROM belaped_promo_itens WHERE campanha_id = ? AND aprovado = 1 AND enviado_carrinho = 0`).all(campanhaId);
    itens = rows.map(r => ({ id: r.id, ean: r.ean, qtd: r.qtd_sugerida, descricao: r.descricao }));
  }

  if (itens.length === 0) {
    return { sucesso: false, erro: 'Nenhum item selecionado para envio ao carrinho.' };
  }

  // Fase 6 (Issue #36): re-verifica a duplicidade na hora de enviar — o item
  // pode ter sido pedido (ou chegado via NF) depois da varredura. Itens
  // cobertos não vão ao carrinho, salvo EAN forçado em opcoes.forcarEans.
  const forcarEans = new Set((opcoes.forcarEans || []).map(e => String(e).replace(/\D/g, '')).filter(Boolean));
  let bloqueadosDuplicidade = [];
  try {
    const { porEan } = motoresIntegradosService.verificarLote(
      db,
      itens.map(x => ({ ean: x.ean, descricao: x.descricao, quantidade: x.qtd })),
      { janelaDias: 14, eansForcados: [...forcarEans] }
    );
    const permitidos = [];
    for (const it of itens) {
      const eanNorm = String(it.ean).replace(/\D/g, '');
      const rel = porEan.get(eanNorm);
      if (rel && rel.duplicado && !forcarEans.has(eanNorm)) {
        const motivo = motoresIntegradosService.motivoDuplicidade({
          duplicidade_status: rel.status,
          duplicidade_match_tipo: rel.match_tipo,
          duplicidade_distribuidora: rel.distribuidora,
          duplicidade_data: rel.data,
          duplicidade_numero_pedido_portal: rel.numero_pedido_portal,
          duplicidade_numero_pedido: rel.numero_pedido,
          duplicidade_numero_nf: rel.numero_nf,
          duplicidade_data_chegada: rel.data_chegada
        });
        bloqueadosDuplicidade.push({ ...it, sucesso: false, bloqueadoDuplicidade: true, motivo: motivo || 'Já pedido ou já recebido.' });
      } else {
        permitidos.push(it);
      }
    }
    itens = permitidos;
  } catch (eFase6) {
    console.warn('[PromoWatcher] Aviso Fase 6 (enviar-carrinho): re-verificação indisponível, seguindo sem bloqueio:', eFase6.message);
  }

  if (itens.length === 0) {
    return { sucesso: false, erro: 'Todos os itens selecionados já foram pedidos ou já chegaram — nada enviado ao carrinho.', bloqueadosDuplicidade, detalhes: bloqueadosDuplicidade };
  }

  const Cls = portalCfg.loader();
  const robot = new Cls(portalCfg.opts);
  const detalhes = [];
  let okCount = 0;
  let falhasCount = 0;

  try {
    await robot.iniciar();
    for (const it of itens) {
      try {
        const ret = await robot.adicionarAoCarrinho(it.ean, it.qtd, it.descricao);
        const ok = Boolean(ret && ret.sucesso);
        if (ok) {
          okCount++;
          if (it.id) {
            db.prepare(`UPDATE belaped_promo_itens SET enviado_carrinho = 1, qtd_sugerida = ? WHERE id = ?`).run(it.qtd, it.id);
          }
        } else {
          falhasCount++;
        }
        detalhes.push({ ...it, sucesso: ok, motivo: ret?.motivo || ret?.erro || '' });
      } catch (e) {
        falhasCount++;
        detalhes.push({ ...it, sucesso: false, motivo: e.message });
      }
      await new Promise(x => setTimeout(x, 350));
    }

    if (okCount > 0) {
      db.prepare(`UPDATE belaped_promo_campanhas SET status = 'ENVIADA_CARRINHO', atualizado_em = datetime('now', 'localtime') WHERE id = ?`).run(campanhaId);
    }

    return {
      sucesso: okCount > 0,
      portal: campanha.portal,
      campanhaId,
      ok: okCount,
      falhas: falhasCount,
      bloqueadosDuplicidade,
      detalhes: [...detalhes, ...bloqueadosDuplicidade]
    };
  } finally {
    await Promise.resolve(robot.fechar?.()).catch(() => {});
  }
}

function listarCampanhas(db, limite = 20) {
  ensurePromoWatcherSchema(db);
  const campanhas = db.prepare(`
    SELECT * FROM belaped_promo_campanhas
    ORDER BY criado_em DESC
    LIMIT ?
  `).all(limite);

  const stmtItens = db.prepare(`
    SELECT * FROM belaped_promo_itens
    WHERE campanha_id = ?
    ORDER BY aprovado DESC, grupo ASC, (economia_unitaria * qtd_sugerida) DESC
  `);

  return campanhas.map(c => ({
    ...c,
    itens: stmtItens.all(c.id)
  }));
}

function listarAlertasAtivos(db) {
  ensurePromoWatcherSchema(db);
  return db.prepare(`
    SELECT id, portal, portal_id, titulo, status, total_itens_aprovados,
           qtd_faltas, qtd_oportunidades, valor_total_sugerido, economia_estimada,
           pedido_minimo_portal, atinge_minimo, criado_em
    FROM belaped_promo_campanhas
    WHERE status IN ('NOVA', 'ALERTADA')
      AND dispensado_em IS NULL
      AND criado_em >= datetime('now', 'localtime', '-2 days')
    ORDER BY criado_em DESC
    LIMIT 10
  `).all();
}

function dispensarCampanha(db, campanhaId) {
  ensurePromoWatcherSchema(db);
  db.prepare(`
    UPDATE belaped_promo_campanhas
    SET status = 'DISPENSADA', dispensado_em = datetime('now', 'localtime'), atualizado_em = datetime('now', 'localtime')
    WHERE id = ?
  `).run(campanhaId);
  return { sucesso: true };
}

function getEstadoExecucao() {
  return { ...estadoExecucao };
}

module.exports = {
  PORTAIS_CONFIG,
  ensurePromoWatcherSchema,
  executarVarreduraPromocoes,
  enviarCampanhaParaCarrinho,
  listarCampanhas,
  listarAlertasAtivos,
  dispensarCampanha,
  getEstadoExecucao
};
