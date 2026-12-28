/**
 * backend/services/caju-belaped.service.js
 *
 * Orquestrador seguro e assíncrono dos 6 robôs BelaPed para agentes autorizados (Caju / Bela)
 * via API /api/caju/belaped/* (Issue #62).
 *
 * Travas inquebráveis em código:
 * - SOTON bloqueada para cotação e carrinho (403)
 * - DPC permitida para cotação de referência, mas PAUSADA para carrinho desde 19/12/2026 (403)
 * - limparCarrinho(), finalizarPedido() e remoção/redução de itens existentes proibidos (403)
 * - Anti-duplicidade local (últimos 14 dias em belaped_pedidos + belaped_produtos_regras)
 * - Verificação do carrinho aberto no portal antes de adicionar (nunca duplica item já presente)
 * - Execução sequencial por portal (withPortalLock) e sessão única (essencial p/ MG Medicamentos)
 * - Sanitização recursiva de qualquer campo sensível (credenciais/tokens/cookies)
 * - Jobs assíncronos persistidos em SQLite (caju_belaped_jobs) para evitar timeout 504/524 em nuvem
 */

const crypto = require('crypto');

const PORTAIS_COTACAO = Object.freeze([
  'ORIENTE',
  'DISTRIMED',
  'MG_MEDICAMENTOS',
  'DIVIMED',
  'PROFARMA',
  'DPC'
]);

const PORTAIS_CARRINHO = Object.freeze([
  'ORIENTE',
  'DISTRIMED',
  'MG_MEDICAMENTOS',
  'DIVIMED',
  'PROFARMA'
]);

const PORTAIS_CARRINHO_SET = new Set(PORTAIS_CARRINHO);
const PORTAIS_COTACAO_SET = new Set(PORTAIS_COTACAO);

const STATUS_PEDIDO_CANCELADO = new Set(['CANCELADO', 'CANCELADA', 'EXCLUIDO', 'EXCLUIDA', 'ERRO']);

const DEFAULT_ROBOT_FACTORIES = {
  ORIENTE: () => require('../belaped-robot-oriente').OrienteRobot,
  DISTRIMED: () => require('../belaped-robot-distrimed').DistrimedRobot,
  MG_MEDICAMENTOS: () => require('../belaped-robot-mgmedicamentos'),
  DIVIMED: () => require('../belaped-robot-divimed').DivimedRobot,
  PROFARMA: () => require('../belaped-robot-profarma').ProfarmaRobot,
  DPC: () => require('../belaped-robot-dpc').DpcRobot
};

function criarErro(statusCode, mensagem, detalhes = undefined) {
  const err = new Error(mensagem);
  err.statusCode = statusCode;
  if (detalhes !== undefined) err.detalhes = detalhes;
  return err;
}

function normEan(valor) {
  return String(valor || '').replace(/\D/g, '');
}

function hojeBrtIso(nowDate = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(nowDate);
}

function normalizarPortal(nome) {
  const raw = String(nome || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!raw) return null;
  if (raw === 'SOTON' || raw.includes('SOTON')) return 'SOTON';
  if (raw === 'ORIENTE' || raw === 'ORIENTE FARMA' || raw === 'STOCKFARMA' || raw === 'STOCK') return 'ORIENTE';
  if (raw === 'DISTRIMED') return 'DISTRIMED';
  if (raw === 'MG' || raw === 'MG MED' || raw === 'MGMED' || raw === 'MG MEDICAMENTOS' || raw === 'MG_MEDICAMENTOS' || raw === 'MGMEDICAMENTOS') {
    return 'MG_MEDICAMENTOS';
  }
  if (raw === 'DIVIMED') return 'DIVIMED';
  if (raw === 'PROFARMA') return 'PROFARMA';
  if (raw === 'DPC' || raw === 'DPC DISTRIBUIDORA') return 'DPC';
  return null;
}

function sanitizarResultado(valor, depth = 0) {
  if (depth > 8 || valor === null || valor === undefined) return valor;
  if (typeof valor !== 'object') return valor;
  if (Array.isArray(valor)) {
    return valor.map(item => sanitizarResultado(item, depth + 1));
  }
  const limpo = {};
  for (const [k, v] of Object.entries(valor)) {
    if (/senha|pass|token|secret|cookie|auth|credencial/i.test(k)) continue;
    limpo[k] = sanitizarResultado(v, depth + 1);
  }
  return limpo;
}

function comTimeout(promise, ms, msg) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg || `Timeout após ${ms}ms`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function delay(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

function ensureBelapedJobsSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS caju_belaped_jobs (
      id TEXT PRIMARY KEY,
      tipo TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT,
      resultado_json TEXT,
      erro TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_caju_belaped_jobs_created ON caju_belaped_jobs(created_at DESC);
  `);
}

function tabelaExiste(db, nomeTabela) {
  if (!db) return false;
  try {
    return Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(nomeTabela)
    );
  } catch (_) {
    return false;
  }
}

function extrairPrecoNumerico(res) {
  if (!res || typeof res !== 'object') return null;
  const bruto = res.preco ?? res.precoUnit ?? res.preco_unitario ?? res.precoUnitario;
  const n = Number(bruto);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(2)) : null;
}

function extrairMelhorPrecoDeResultado(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.disponivel && extrairPrecoNumerico(res) !== null) {
    return {
      preco: extrairPrecoNumerico(res),
      descricao: res.descricao || res.nome || '',
      ean: normEan(res.ean || res.eanSubstituto || '') || null,
      origem: res.origem || 'cotarEAN'
    };
  }
  const candidatos = Array.isArray(res.resultados)
    ? res.resultados
    : Array.isArray(res.itens)
      ? res.itens
      : [];
  let melhor = null;
  for (const c of candidatos) {
    if (c && c.disponivel === false) continue;
    const p = extrairPrecoNumerico(c);
    if (p !== null && (!melhor || p < melhor.preco)) {
      melhor = {
        preco: p,
        descricao: c.descricao || c.nome || '',
        ean: normEan(c.ean || '') || null,
        origem: res.origem || 'buscarTermo'
      };
    }
  }
  return melhor;
}

function createCajuBelapedService(db, deps = {}) {
  const robotFactories = deps.robotFactories || DEFAULT_ROBOT_FACTORIES;
  const nowFn = deps.now || (() => new Date());
  const dpcInitDelayMs = deps.dpcInitDelayMs ?? 2500;
  const itemTimeoutMs = deps.itemTimeoutMs ?? 25000;
  const maxConcurrentPortals = Math.max(1, Number(deps.maxConcurrentPortals ?? 2));

  ensureBelapedJobsSchema(db);

  const jobsMemoria = new Map();
  const portalLocks = new Map();

  function withPortalLock(portal, fn) {
    const anterior = portalLocks.get(portal) || Promise.resolve();
    const executada = anterior.catch(() => {}).then(fn);
    const tail = executada.catch(() => {});
    portalLocks.set(portal, tail);
    tail.finally(() => {
      if (portalLocks.get(portal) === tail) {
        portalLocks.delete(portal);
      }
    });
    return executada;
  }

  function persistirJob(job) {
    jobsMemoria.set(job.id, job);
    if (jobsMemoria.size > 30) {
      const oldestKey = jobsMemoria.keys().next().value;
      if (oldestKey) jobsMemoria.delete(oldestKey);
    }
    if (!db) return;
    try {
      db.prepare(`
        INSERT INTO caju_belaped_jobs (id, tipo, status, payload_json, resultado_json, erro, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          payload_json = excluded.payload_json,
          resultado_json = excluded.resultado_json,
          erro = excluded.erro,
          updated_at = excluded.updated_at
      `).run(
        job.id,
        job.tipo,
        job.status,
        JSON.stringify(job.payload || null),
        job.resultado !== null && job.resultado !== undefined ? JSON.stringify(job.resultado) : null,
        job.erro || null,
        job.createdAt,
        job.updatedAt
      );
    } catch (_) {}
  }

  function formatarJob(row) {
    if (!row) return null;
    if (row.id && row.createdAt) {
      return {
        jobId: row.id,
        tipo: row.tipo,
        status: row.status,
        payload: row.payload || null,
        resultado: row.resultado ?? null,
        erro: row.erro || null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
      };
    }
    let payload = null;
    let resultado = null;
    try { if (row.payload_json) payload = JSON.parse(row.payload_json); } catch (_) {}
    try { if (row.resultado_json) resultado = JSON.parse(row.resultado_json); } catch (_) {}
    return {
      jobId: row.id,
      tipo: row.tipo,
      status: row.status,
      payload,
      resultado,
      erro: row.erro || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function obterJob(jobId) {
    const id = String(jobId || '').trim();
    if (!id) return null;
    if (jobsMemoria.has(id)) {
      return formatarJob(jobsMemoria.get(id));
    }
    if (!db) return null;
    try {
      const row = db.prepare('SELECT * FROM caju_belaped_jobs WHERE id = ?').get(id);
      return formatarJob(row);
    } catch (_) {
      return null;
    }
  }

  function listarJobs(limit = 20) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 20));
    if (db) {
      try {
        const rows = db.prepare(`
          SELECT *
          FROM caju_belaped_jobs
          ORDER BY created_at DESC
          LIMIT ?
        `).all(lim);
        return {
          total: rows.length,
          jobs: rows.map(formatarJob)
        };
      } catch (_) {}
    }
    const lista = Array.from(jobsMemoria.values())
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, lim)
      .map(formatarJob);
    return {
      total: lista.length,
      jobs: lista
    };
  }

  function instanciarRobo(portal) {
    const factory = robotFactories[portal];
    if (!factory) {
      throw criarErro(400, `Robô não disponível para o portal: ${portal}`);
    }
    const RobotCls = factory();
    if (!RobotCls) {
      throw criarErro(500, `Falha ao carregar robô do portal: ${portal}`);
    }
    return new RobotCls({ headless: true });
  }

  function verificarAntiDuplicidadeItens(itens) {
    const hojeIso = hojeBrtIso(nowFn());
    const pedidosPorEan = new Map();
    const regrasPorEan = new Map();

    if (db && tabelaExiste(db, 'belaped_pedidos') && tabelaExiste(db, 'belaped_pedidos_itens')) {
      try {
        const rows = db.prepare(`
          SELECT i.ean, i.descricao, i.qtd_pedida, p.distribuidora, p.status, p.created_at
          FROM belaped_pedidos_itens i
          JOIN belaped_pedidos p ON p.id = i.pedido_id
          WHERE p.created_at >= datetime('now', '-14 days')
        `).all();
        for (const r of rows) {
          const st = String(r.status || '').toUpperCase();
          if (STATUS_PEDIDO_CANCELADO.has(st)) continue;
          const e = normEan(r.ean);
          if (!e) continue;
          if (!pedidosPorEan.has(e)) pedidosPorEan.set(e, []);
          pedidosPorEan.get(e).push({
            distribuidora: r.distribuidora || '',
            status: r.status || '',
            qtdPedida: Number(r.qtd_pedida || 0),
            data: String(r.created_at || '').slice(0, 10)
          });
        }
      } catch (_) {}
    }

    if (db && tabelaExiste(db, 'belaped_produtos_regras')) {
      try {
        const rows = db.prepare(`
          SELECT ean, nao_carrinho, ja_pedido_ate, motivo_justificativa
          FROM belaped_produtos_regras
          WHERE ean IS NOT NULL AND ean != ''
        `).all();
        for (const r of rows) {
          const e = normEan(r.ean);
          if (e) regrasPorEan.set(e, r);
        }
      } catch (_) {}
    }

    const itensLiberados = [];
    const bloqueadosDuplicidade = [];

    for (const item of itens) {
      const motivos = [];
      const peds = pedidosPorEan.get(item.ean) || [];
      if (peds.length > 0) {
        const p = peds[0];
        motivos.push(`Já pedido nos últimos 14 dias (${p.distribuidora} em ${p.data}, status ${p.status}, qtd ${p.qtdPedida}).`);
      }

      const regra = regrasPorEan.get(item.ean);
      if (regra) {
        if (Number(regra.nao_carrinho) === 1) {
          motivos.push(`Bloqueado por regra nao_carrinho${regra.motivo_justificativa ? `: ${regra.motivo_justificativa}` : '.'}`);
        }
        if (regra.ja_pedido_ate && String(regra.ja_pedido_ate).slice(0, 10) >= hojeIso) {
          motivos.push(`Regra ja_pedido_ate vigente até ${String(regra.ja_pedido_ate).slice(0, 10)}.`);
        }
      }

      if (motivos.length > 0) {
        bloqueadosDuplicidade.push({
          ean: item.ean,
          descricao: item.descricao,
          quantidade: item.quantidade,
          motivo: motivos.join(' ')
        });
      } else {
        itensLiberados.push(item);
      }
    }

    return { itensLiberados, bloqueadosDuplicidade };
  }

  function resolverListaPortais(portaisPayload, { permitirDpc = true, defaultPortais = PORTAIS_COTACAO } = {}) {
    if (portaisPayload === undefined || portaisPayload === null) {
      return [...defaultPortais];
    }
    if (!Array.isArray(portaisPayload) || portaisPayload.length === 0) {
      throw criarErro(400, 'Se informado, "portais" deve ser um array não vazio.');
    }

    const resolvidos = [];
    const vistos = new Set();
    for (const p of portaisPayload) {
      const normP = normalizarPortal(p);
      if (!normP) {
        throw criarErro(400, `Portal desconhecido ou não suportado: ${String(p || '')}`);
      }
      if (normP === 'SOTON') {
        throw criarErro(403, 'Soton Farma está permanentemente bloqueada e não pode ser pesquisada ou acessada.');
      }
      if (!permitirDpc && normP === 'DPC') {
        throw criarErro(403, 'Carrinho da DPC está pausado desde 19/12/2026 (atrasos > 15 dias). Apenas cotação de referência é permitida.');
      }
      if (!PORTAIS_COTACAO_SET.has(normP)) {
        throw criarErro(400, `Portal não habilitado: ${normP}`);
      }
      if (!vistos.has(normP)) {
        vistos.add(normP);
        resolvidos.push(normP);
      }
    }
    return resolvidos;
  }

  function iniciarCotacao(payload = {}) {
    const rawItens = payload.itens;
    if (!Array.isArray(rawItens) || rawItens.length === 0 || rawItens.length > 40) {
      throw criarErro(400, '"itens" deve ser um array entre 1 e 40 itens para cotação.');
    }

    const itens = rawItens.map((it, idx) => {
      const ean = normEan(it?.ean);
      const termo = String(it?.termo || '').trim();
      const descricao = String(it?.descricao || termo || '').trim();
      if (ean.length < 8 && termo.length < 2 && descricao.length < 2) {
        throw criarErro(400, `Item #${idx + 1} inválido: informe "ean" (>= 8 dígitos) ou "termo" (>= 2 caracteres).`);
      }
      return {
        indice: idx + 1,
        ean: ean.length >= 8 ? ean : '',
        termo,
        descricao,
        quantidade: Math.max(1, Math.min(500, parseInt(it?.quantidade, 10) || 1)),
        buscarSimilares: Boolean(it?.buscarSimilares),
        fallbackTermo: it?.fallbackTermo !== false
      };
    });

    const portais = resolverListaPortais(payload.portais, {
      permitirDpc: true,
      defaultPortais: PORTAIS_COTACAO
    });

    const agora = nowFn().toISOString();
    const jobId = `job_cot_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const job = {
      id: jobId,
      tipo: 'cotacao',
      status: 'em_andamento',
      payload: {
        portais,
        totalItens: itens.length,
        itens: itens.map(i => ({ ean: i.ean || null, termo: i.termo || null, descricao: i.descricao, quantidade: i.quantidade }))
      },
      resultado: null,
      erro: null,
      createdAt: agora,
      updatedAt: agora
    };
    persistirJob(job);

    setImmediate(async () => {
      const resultadosPorPortal = {};
      const errosPorPortal = {};
      let portaisOk = 0;

      const fila = [...portais];
      const executarWorker = async () => {
        while (fila.length > 0) {
          const portal = fila.shift();
          if (!portal) break;
          await withPortalLock(portal, async () => {
            let robot = null;
            const itensPortal = [];
            try {
              robot = instanciarRobo(portal);
              await robot.iniciar();
              if (portal === 'DPC' && dpcInitDelayMs > 0) {
                await delay(dpcInitDelayMs);
              }

              for (const item of itens) {
                let resItem = null;
                try {
                  if ((item.buscarSimilares || !item.ean) && typeof robot.buscarTermo === 'function') {
                    const termoBusca = item.termo || item.descricao;
                    const raw = await comTimeout(
                      robot.buscarTermo(termoBusca),
                      itemTimeoutMs,
                      `Timeout em buscarTermo(${portal})`
                    );
                    resItem = {
                      ...(sanitizarResultado(Array.isArray(raw) ? { resultados: raw } : (raw || {}))),
                      origem: 'buscarTermo'
                    };
                  } else {
                    const raw = await comTimeout(
                      robot.cotarEAN(item.ean, item.descricao || item.termo || ''),
                      itemTimeoutMs,
                      `Timeout em cotarEAN(${portal})`
                    );
                    resItem = {
                      ...(sanitizarResultado(raw || { disponivel: false })),
                      origem: 'cotarEAN'
                    };

                    if (
                      !resItem.disponivel &&
                      item.termo &&
                      item.fallbackTermo &&
                      typeof robot.buscarTermo === 'function'
                    ) {
                      try {
                        const rawFallback = await comTimeout(
                          robot.buscarTermo(item.termo),
                          itemTimeoutMs,
                          `Timeout em fallback buscarTermo(${portal})`
                        );
                        resItem = {
                          ...(sanitizarResultado(Array.isArray(rawFallback) ? { resultados: rawFallback } : (rawFallback || {}))),
                          origem: 'fallback_termo'
                        };
                      } catch (_) {}
                    }
                  }
                } catch (errItem) {
                  resItem = {
                    disponivel: false,
                    erro: errItem.message
                  };
                }
                itensPortal.push(resItem);
              }

              resultadosPorPortal[portal] = itensPortal;
              portaisOk += 1;
            } catch (errPortal) {
              errosPorPortal[portal] = errPortal.message;
            } finally {
              if (robot && typeof robot.fechar === 'function') {
                await robot.fechar().catch(() => {});
              }
            }
          });
        }
      };

      const numWorkers = Math.min(maxConcurrentPortals, portais.length);
      await Promise.all(Array.from({ length: numWorkers }, () => executarWorker()));

      const resultadosPorItem = itens.map((item, idx) => {
        const cotacoesPorPortal = {};
        let melhorOpcaoCarrinho = null;
        let referenciaDpc = null;

        for (const portal of portais) {
          const listaP = resultadosPorPortal[portal];
          const resPortal = listaP ? listaP[idx] : { disponivel: false, erro: errosPorPortal[portal] || 'Portal não retornou.' };
          cotacoesPorPortal[portal] = resPortal;

          const melhorPortal = extrairMelhorPrecoDeResultado(resPortal);
          if (portal === 'DPC') {
            referenciaDpc = melhorPortal ? { portal: 'DPC', ...melhorPortal, carrinhoPausado: true } : null;
          } else if (PORTAIS_CARRINHO_SET.has(portal) && melhorPortal) {
            if (!melhorOpcaoCarrinho || melhorPortal.preco < melhorOpcaoCarrinho.preco) {
              melhorOpcaoCarrinho = { portal, ...melhorPortal };
            }
          }
        }

        return {
          indice: item.indice,
          ean: item.ean || null,
          termo: item.termo || null,
          descricao: item.descricao,
          quantidade: item.quantidade,
          melhorOpcaoCarrinho,
          referenciaDpc,
          cotacoesPorPortal
        };
      });

      const finishedAt = nowFn().toISOString();
      job.status = portaisOk > 0 ? 'concluido' : 'erro';
      job.erro = portaisOk > 0 ? null : 'Nenhum portal respondeu com sucesso.';
      job.resultado = {
        portaisSolicitados: portais,
        portaisConcluidos: Object.keys(resultadosPorPortal),
        errosPorPortal,
        resultadosPorItem
      };
      job.updatedAt = finishedAt;
      persistirJob(job);
    });

    return {
      jobId,
      tipo: 'cotacao',
      status: 'em_andamento',
      portais,
      totalItens: itens.length,
      consultarEm: `/api/caju/belaped/jobs/${jobId}`
    };
  }

  function iniciarAdicaoCarrinho(payload = {}) {
    if (
      payload.limparAntes ||
      payload.limparCarrinho ||
      payload.finalizar ||
      payload.fecharPedido ||
      payload.removerExistentes
    ) {
      throw criarErro(
        403,
        'Operação proibida: limparCarrinho, finalizarPedido e remoção de itens existentes são bloqueados nesta API sem autorização explícita do Edevaldo.'
      );
    }

    const distribuidora = normalizarPortal(payload.distribuidora || payload.portal);
    if (distribuidora === 'SOTON') {
      throw criarErro(403, 'Soton Farma está permanentemente bloqueada e não pode receber itens no carrinho.');
    }
    if (distribuidora === 'DPC') {
      throw criarErro(403, 'Carrinho da DPC está pausado desde 19/12/2026 (atrasos > 15 dias). Apenas cotação de referência é permitida.');
    }
    if (!distribuidora || !PORTAIS_CARRINHO_SET.has(distribuidora)) {
      throw criarErro(400, `Distribuidora inválida para carrinho: ${String(payload.distribuidora || payload.portal || '')}`);
    }

    const rawItens = payload.itens;
    if (!Array.isArray(rawItens) || rawItens.length === 0 || rawItens.length > 40) {
      throw criarErro(400, '"itens" deve ser um array entre 1 e 40 itens.');
    }

    const eansPayload = new Set();
    const itensValidados = rawItens.map((it, idx) => {
      const ean = normEan(it?.ean);
      if (ean.length < 8) {
        throw criarErro(400, `Item #${idx + 1} inválido: "ean" deve conter ao menos 8 dígitos.`);
      }
      if (eansPayload.has(ean)) {
        throw criarErro(400, `EAN repetido no mesmo envio: ${ean}`);
      }
      eansPayload.add(ean);

      const qtd = Number(it?.quantidade);
      if (!Number.isInteger(qtd) || qtd < 1 || qtd > 500) {
        throw criarErro(400, `Item #${idx + 1} (${ean}) inválido: "quantidade" deve ser inteiro entre 1 e 500.`);
      }

      return {
        ean,
        quantidade: qtd,
        descricao: String(it?.descricao || '').trim()
      };
    });

    const { itensLiberados, bloqueadosDuplicidade } = verificarAntiDuplicidadeItens(itensValidados);
    if (itensLiberados.length === 0) {
      throw criarErro(
        409,
        'Todos os itens foram bloqueados pela trava anti-duplicidade (já pedidos nos últimos 14 dias ou regra vigente).',
        { bloqueadosDuplicidade }
      );
    }

    const agora = nowFn().toISOString();
    const jobId = `job_car_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const job = {
      id: jobId,
      tipo: 'adicionar_carrinho',
      status: 'em_andamento',
      payload: {
        distribuidora,
        itensEnviados: itensLiberados.length,
        itens: itensLiberados,
        bloqueadosDuplicidade
      },
      resultado: null,
      erro: null,
      createdAt: agora,
      updatedAt: agora
    };
    persistirJob(job);

    setImmediate(async () => {
      await withPortalLock(distribuidora, async () => {
        let robot = null;
        try {
          robot = instanciarRobo(distribuidora);
          await robot.iniciar();

          let itensAntes = null;
          if (typeof robot.contarItensCarrinho === 'function') {
            try {
              itensAntes = await robot.contarItensCarrinho();
            } catch (_) {}
          }

          const eansNoCarrinhoAntes = new Set();
          if (typeof robot.listarItensCarrinho === 'function') {
            try {
              const listaAntes = await robot.listarItensCarrinho();
              if (Array.isArray(listaAntes)) {
                for (const linha of listaAntes) {
                  const e = normEan(linha?.ean || linha?.codigo || linha?.codBarras || '');
                  if (e.length >= 8) eansNoCarrinhoAntes.add(e);
                }
              }
            } catch (_) {}
          }

          const resultadosItens = [];
          for (const item of itensLiberados) {
            if (eansNoCarrinhoAntes.has(item.ean)) {
              resultadosItens.push({
                ean: item.ean,
                descricao: item.descricao,
                quantidade: item.quantidade,
                status: 'ja_no_carrinho',
                adicionado: false,
                motivo: 'EAN já presente no carrinho aberto do portal (mantido sem duplicar/alterar).'
              });
              continue;
            }

            try {
              const resAdd = await comTimeout(
                robot.adicionarAoCarrinho(item.ean, item.quantidade, item.descricao || ''),
                itemTimeoutMs,
                `Timeout ao adicionar EAN ${item.ean} em ${distribuidora}`
              );
              const sucesso = Boolean(resAdd && resAdd.sucesso);
              resultadosItens.push({
                ean: item.ean,
                descricao: item.descricao,
                quantidade: item.quantidade,
                status: sucesso ? 'adicionado' : 'falha',
                adicionado: sucesso,
                motivo: resAdd?.motivo || resAdd?.erro || null,
                detalhes: sanitizarResultado(resAdd)
              });
            } catch (errItem) {
              resultadosItens.push({
                ean: item.ean,
                descricao: item.descricao,
                quantidade: item.quantidade,
                status: 'falha',
                adicionado: false,
                motivo: errItem.message
              });
            }
          }

          let itensDepois = null;
          if (typeof robot.contarItensCarrinho === 'function') {
            try {
              itensDepois = await robot.contarItensCarrinho();
            } catch (_) {}
          }

          let itensCarrinhoDepois = null;
          if (typeof robot.listarItensCarrinho === 'function') {
            try {
              const rawListaDepois = await robot.listarItensCarrinho();
              if (Array.isArray(rawListaDepois)) {
                itensCarrinhoDepois = sanitizarResultado(rawListaDepois);
              }
            } catch (_) {}
          }

          job.status = 'concluido';
          job.resultado = {
            distribuidora,
            sessaoUnica: true,
            limparCarrinhoExecutado: false,
            finalizarPedidoExecutado: false,
            itensAntes,
            itensDepois,
            adicionados: resultadosItens.filter(r => r.adicionado).length,
            jaNoCarrinho: resultadosItens.filter(r => r.status === 'ja_no_carrinho').length,
            falhas: resultadosItens.filter(r => r.status === 'falha').length,
            bloqueadosDuplicidade,
            resultadosItens,
            itensCarrinhoDepois
          };
        } catch (err) {
          job.status = 'erro';
          job.erro = err.message;
        } finally {
          if (robot && typeof robot.fechar === 'function') {
            await robot.fechar().catch(() => {});
          }
          job.updatedAt = nowFn().toISOString();
          persistirJob(job);
        }
      });
    });

    return {
      jobId,
      tipo: 'adicionar_carrinho',
      status: 'em_andamento',
      distribuidora,
      itensEnviados: itensLiberados.length,
      bloqueadosDuplicidade,
      travasAtivas: {
        limparCarrinho: 'PROIBIDO',
        finalizarPedido: 'PROIBIDO',
        manterItensExistentes: true
      },
      consultarEm: `/api/caju/belaped/jobs/${jobId}`
    };
  }

  function iniciarConsultaCarrinhos(payload = {}) {
    const portais = resolverListaPortais(payload.portais, {
      permitirDpc: true,
      defaultPortais: PORTAIS_CARRINHO
    });

    const agora = nowFn().toISOString();
    const jobId = `job_sts_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const job = {
      id: jobId,
      tipo: 'consultar_carrinhos',
      status: 'em_andamento',
      payload: { portais },
      resultado: null,
      erro: null,
      createdAt: agora,
      updatedAt: agora
    };
    persistirJob(job);

    setImmediate(async () => {
      const carrinhos = {};
      const erros = {};

      for (const portal of portais) {
        await withPortalLock(portal, async () => {
          let robot = null;
          try {
            robot = instanciarRobo(portal);
            await robot.iniciar();

            const quantidadeItens = typeof robot.contarItensCarrinho === 'function'
              ? await comTimeout(robot.contarItensCarrinho(), itemTimeoutMs, `Timeout em contarItensCarrinho(${portal})`)
              : null;

            let itens = null;
            if (typeof robot.listarItensCarrinho === 'function') {
              try {
                const rawLista = await comTimeout(robot.listarItensCarrinho(), itemTimeoutMs, `Timeout em listarItensCarrinho(${portal})`);
                if (Array.isArray(rawLista)) itens = sanitizarResultado(rawLista);
              } catch (_) {}
            }

            carrinhos[portal] = {
              quantidadeItens,
              itens
            };
          } catch (err) {
            erros[portal] = err.message;
          } finally {
            if (robot && typeof robot.fechar === 'function') {
              await robot.fechar().catch(() => {});
            }
          }
        });
      }

      job.status = Object.keys(carrinhos).length > 0 ? 'concluido' : 'erro';
      job.erro = Object.keys(carrinhos).length > 0 ? null : 'Nenhum portal respondeu ao consultar carrinhos.';
      job.resultado = {
        portaisConsultados: portais,
        carrinhos,
        erros
      };
      job.updatedAt = nowFn().toISOString();
      persistirJob(job);
    });

    return {
      jobId,
      tipo: 'consultar_carrinhos',
      status: 'em_andamento',
      portais,
      consultarEm: `/api/caju/belaped/jobs/${jobId}`
    };
  }

  return {
    PORTAIS_COTACAO,
    PORTAIS_CARRINHO,
    normalizarPortal,
    iniciarCotacao,
    iniciarAdicaoCarrinho,
    iniciarConsultaCarrinhos,
    obterJob,
    listarJobs
  };
}

module.exports = {
  createCajuBelapedService,
  ensureBelapedJobsSchema,
  normalizarPortal,
  sanitizarResultado,
  PORTAIS_COTACAO,
  PORTAIS_CARRINHO
};
