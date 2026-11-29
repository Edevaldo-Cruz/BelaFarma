const fs = require('fs');
const path = require('path');
const { normalizarEanChave, enriquecerEansSqlite } = require('./triagem-pesquisa-livre');

const PORTAL_ALIASES = {
  DISTRIMED: 'Distrimed',
  'MG MEDICAMENTOS': 'MG Med',
  'MG MED': 'MG Med',
  MGMED: 'MG Med',
  MG_MED: 'MG Med',
  DPC: 'DPC',
  ORIENTE: 'Oriente',
  'ORIENTE FARMA': 'Oriente',
  DIVIMED: 'Divimed',
  PROFARMA: 'Profarma',
  SOTON: 'Soton',
  ORGAFARMA: 'Orgafarma'
};

function normalizarPortalExterna(nome) {
  const raw = String(nome || '').trim();
  if (!raw) return 'Outros';
  const upper = raw.toUpperCase();
  if (PORTAL_ALIASES[upper]) return PORTAL_ALIASES[upper];
  return raw;
}

function slugifyTexto(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function gerarSessaoId(titulo) {
  const hoje = new Date().toISOString().slice(0, 10);
  const slug = slugifyTexto(titulo) || 'cotacao-externa';
  return `${hoje}-${slug}-${Date.now().toString(36)}`;
}

function inferirTipoItem(grupo, categoria, descricao) {
  const texto = `${grupo || ''} ${categoria || ''} ${descricao || ''}`.toUpperCase();
  if (
    /MEDICAMENTO|GENERICO|GENÉRICO|SIMILAR|REFERENCIA|REFERÊNCIA|CONTROLADO|ANTIBIOT|COMP|CPR|CAPS|GOTAS|XAROPE|POMADA|COLIRIO|COLÍRIO|COVID|TESTE RAPIDO|TESTE RÁPIDO/.test(
      texto
    )
  ) {
    return 'MEDICAMENTO';
  }
  return 'PERFUMARIA';
}

function normalizarListaItens(rawItens) {
  const mapPorChave = new Map();

  for (const raw of Array.isArray(rawItens) ? rawItens : []) {
    if (!raw || typeof raw !== 'object') continue;

    const eanBruto = String(raw.ean || '').replace(/\D/g, '');
    const eanChave = normalizarEanChave(eanBruto);
    const produto = String(raw.produto || raw.descricao || '').trim();
    if (!produto && !eanChave) continue;

    const chaveAgrupamento = eanChave || `noean::${slugifyTexto(produto)}`;
    const grupo = String(raw.grupo || raw.categoria || raw.subtipo || 'Geral').trim();
    const lab = String(raw.laboratorio || raw.lab || '').trim();
    const apresentacao = String(raw.apresentacao || '').trim();
    const tipo =
      raw.tipo === 'MEDICAMENTO' || raw.tipo === 'PERFUMARIA'
        ? raw.tipo
        : inferirTipoItem(grupo, raw.categoria, produto);

    const ofertasEntrada = [];
    if (Array.isArray(raw.ofertas)) {
      for (const o of raw.ofertas) {
        const preco = Number(o?.preco ?? o?.preco_cotado ?? 0);
        if (!(preco > 0)) continue;
        const precoSemSt = Number(o?.precoSemSt ?? o?.preco_nf ?? preco);
        ofertasEntrada.push({
          portal: normalizarPortalExterna(o?.portal || o?.distribuidora),
          preco: Number(preco.toFixed(2)),
          precoSemSt: Number((precoSemSt > 0 ? precoSemSt : preco).toFixed(2)),
          lab: String(o?.lab || o?.laboratorio || lab || '').trim(),
          val: o?.val ? String(o.val).trim() : undefined,
          linha: o?.linha ? String(o.linha).trim() : undefined,
          estPortal: o?.estPortal !== undefined ? Number(o.estPortal) : undefined,
          fatorEmbalagem: o?.fatorEmbalagem !== undefined ? Number(o.fatorEmbalagem) : undefined
        });
      }
    } else {
      const preco = Number(raw.preco_cotado ?? raw.preco ?? 0);
      if (preco > 0) {
        const precoSemSt = Number(raw.precoSemSt ?? raw.preco_nf ?? preco);
        ofertasEntrada.push({
          portal: normalizarPortalExterna(raw.distribuidora || raw.portal),
          preco: Number(preco.toFixed(2)),
          precoSemSt: Number((precoSemSt > 0 ? precoSemSt : preco).toFixed(2)),
          lab,
          fatorEmbalagem: raw.fatorEmbalagem !== undefined ? Number(raw.fatorEmbalagem) : undefined
        });
      }
    }

    if (ofertasEntrada.length === 0) continue;

    let entry = mapPorChave.get(chaveAgrupamento);
    if (!entry) {
      entry = {
        ean: eanBruto || chaveAgrupamento,
        eanChave,
        produto: produto || `Produto ${eanBruto}`,
        apresentacao,
        grupo,
        tipo,
        subtipo: String(raw.subtipo || grupo || 'Cotação Externa').trim(),
        c1: Boolean(raw.c1),
        est: Number(raw.est ?? raw.saldo_loja ?? 0),
        v30: Number(raw.v30 ?? raw.vendas_30d ?? 0),
        v90: Number(raw.v90 ?? 0),
        giroMensal: Number(raw.giroMensal ?? 0),
        sugRaw: raw.sug ?? raw.qtd_sugerida ?? null,
        cmv: Number(raw.cmv ?? 0),
        ult: Number(raw.ult ?? raw.preco_ult_compra ?? 0),
        refCost: Number(raw.refCost ?? raw.preco_ult_compra ?? 0),
        prVenda: Number(raw.prVenda ?? 0),
        ultimaCompraData: raw.ultimaCompraData || raw.data_ult_compra || null,
        ultimaCompraFornecedor: raw.ultimaCompraFornecedor || raw.fornecedor_ult_compra || null,
        cadastradoNaLoja: Boolean(raw.cadastradoNaLoja),
        notaOrigem: String(raw.notaOrigem || raw.nota || '').trim(),
        ofertasMap: new Map(),
        decisaoInicial: null
      };
      mapPorChave.set(chaveAgrupamento, entry);
    } else {
      if (grupo && entry.grupo === 'Geral') entry.grupo = grupo;
      if (raw.notaOrigem || raw.nota) {
        entry.notaOrigem = entry.notaOrigem || String(raw.notaOrigem || raw.nota).trim();
      }
    }

    for (const o of ofertasEntrada) {
      const prev = entry.ofertasMap.get(o.portal);
      if (!prev || o.preco < prev.preco) {
        entry.ofertasMap.set(o.portal, o);
      }
    }

    // Decisão inicial explícita caso venha no item de entrada
    const temDecisaoExplicita =
      raw.comprar !== undefined ||
      raw.aprovado !== undefined ||
      raw.qtd_aprovada !== undefined ||
      raw.qtd !== undefined ||
      raw.observacao !== undefined ||
      raw.obs !== undefined;

    if (temDecisaoExplicita) {
      const comprar = Boolean(raw.comprar !== undefined ? raw.comprar : raw.aprovado);
      const qtd = Math.max(1, parseInt(raw.qtd ?? raw.qtd_aprovada ?? raw.sug ?? raw.qtd_sugerida ?? 1, 10) || 1);
      const obs = String(raw.obs ?? raw.observacao ?? '').trim();
      const portalPreferido = raw.portalSelecionado
        ? normalizarPortalExterna(raw.portalSelecionado)
        : raw.distribuidora
        ? normalizarPortalExterna(raw.distribuidora)
        : null;

      if (!entry.decisaoInicial) {
        entry.decisaoInicial = { comprar, qtd, obs, portalPreferido };
      } else {
        if (comprar && !entry.decisaoInicial.comprar) {
          entry.decisaoInicial.comprar = true;
          entry.decisaoInicial.qtd = qtd;
          if (portalPreferido) entry.decisaoInicial.portalPreferido = portalPreferido;
        }
        if (obs && !entry.decisaoInicial.obs) {
          entry.decisaoInicial.obs = obs;
        }
      }
    }
  }

  return Array.from(mapPorChave.values());
}

function aplicarEnriquecimento(entry, lojaInfo) {
  const ofertas = Array.from(entry.ofertasMap.values()).sort((a, b) => a.preco - b.preco);
  const info = lojaInfo || null;

  const est = info ? Number(info.est || 0) : Number(entry.est || 0);
  const v30 = info ? Math.max(Number(info.v30 || 0), Number(entry.v30 || 0)) : Number(entry.v30 || 0);
  const v90 = info ? Math.max(Number(info.v90 || 0), Number(entry.v90 || 0)) : Number(entry.v90 || 0);
  const giroMensal = Math.max(Number(info?.giroMensal || 0), Number(entry.giroMensal || 0), v30);
  const cmv = info && info.cmv > 0 ? info.cmv : Number(entry.cmv || 0);
  const ult = info && info.ult > 0 ? info.ult : Number(entry.ult || 0);
  const refCost = (info && info.refCost > 0 ? info.refCost : Number(entry.refCost || 0)) || ult || cmv;
  const prVenda = info && info.prVenda > 0 ? info.prVenda : Number(entry.prVenda || 0);

  const sugCalculado = Math.max(1, (giroMensal || 1) - Math.max(0, est));
  const sug = entry.sugRaw !== null && Number(entry.sugRaw) > 0 ? Number(entry.sugRaw) : sugCalculado;

  const item = {
    ean: entry.ean,
    eanChave: entry.eanChave,
    produto: entry.produto,
    apresentacao: entry.apresentacao,
    grupo: entry.grupo,
    tipo: entry.tipo,
    subtipo: entry.subtipo,
    c1: entry.c1,
    est,
    v30,
    v90,
    giroMensal,
    sug,
    cmv: Number(cmv.toFixed(2)),
    ult: Number(ult.toFixed(2)),
    refCost: Number(refCost.toFixed(2)),
    prVenda: Number(prVenda.toFixed(2)),
    ultimaCompraData: info?.ultimaCompraData || entry.ultimaCompraData || null,
    ultimaCompraFornecedor: info?.ultimaCompraFornecedor || entry.ultimaCompraFornecedor || null,
    cadastradoNaLoja: Boolean(info?.cadastradoNaLoja || entry.cadastradoNaLoja),
    notaOrigem: entry.notaOrigem || '',
    ofertas
  };

  let decisaoInicial = null;
  if (entry.decisaoInicial) {
    let portalIndex = 0;
    if (entry.decisaoInicial.portalPreferido) {
      const idx = ofertas.findIndex((o) => o.portal === entry.decisaoInicial.portalPreferido);
      if (idx >= 0) portalIndex = idx;
    }
    decisaoInicial = {
      comprar: entry.decisaoInicial.comprar,
      portalIndex,
      qtd: entry.decisaoInicial.qtd,
      obs: entry.decisaoInicial.obs || entry.notaOrigem || ''
    };
  }

  return { item, decisaoInicial };
}

function reEnriquecerItensComSqlite(db, itens) {
  if (!Array.isArray(itens) || itens.length === 0) return [];
  const eans = itens.map((it) => it.ean).filter((e) => e && !String(e).startsWith('noean::'));
  const lojaMap = enriquecerEansSqlite(db, eans);

  return itens.map((it) => {
    const chave = normalizarEanChave(it.eanChave || it.ean);
    const info = chave ? lojaMap[chave] : null;
    if (!info) return it;

    const est = Number(info.est ?? it.est ?? 0);
    const v30 = Math.max(Number(info.v30 || 0), Number(it.v30 || 0));
    const giroMensal = Math.max(Number(info.giroMensal || 0), Number(it.giroMensal || 0), v30);
    const cmv = info.cmv > 0 ? info.cmv : Number(it.cmv || 0);
    const ult = info.ult > 0 ? info.ult : Number(it.ult || 0);
    const refCost = (info.refCost > 0 ? info.refCost : Number(it.refCost || 0)) || ult || cmv;
    const prVenda = info.prVenda > 0 ? info.prVenda : Number(it.prVenda || 0);

    return {
      ...it,
      est,
      v30,
      giroMensal,
      cmv: Number(cmv.toFixed(2)),
      ult: Number(ult.toFixed(2)),
      refCost: Number(refCost.toFixed(2)),
      prVenda: Number(prVenda.toFixed(2)),
      ultimaCompraData: info.ultimaCompraData || it.ultimaCompraData || null,
      ultimaCompraFornecedor: info.ultimaCompraFornecedor || it.ultimaCompraFornecedor || null,
      cadastradoNaLoja: Boolean(info.cadastradoNaLoja || it.cadastradoNaLoja)
    };
  });
}

function createTriagemCotacaoExternaManager(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS triagem_cotacao_externa_sessoes (
      id TEXT PRIMARY KEY,
      titulo TEXT NOT NULL,
      origem TEXT DEFAULT 'Antigravity',
      descricao TEXT DEFAULT '',
      criado_em TEXT NOT NULL,
      atualizado_em TEXT NOT NULL,
      portais_resumo TEXT DEFAULT '{}',
      itens_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS triagem_cotacao_externa_decisoes (
      sessao_id TEXT NOT NULL,
      ean TEXT NOT NULL,
      comprar INTEGER NOT NULL DEFAULT 0,
      portal_index INTEGER NOT NULL DEFAULT 0,
      qtd INTEGER NOT NULL DEFAULT 1,
      observacao TEXT DEFAULT '',
      usuario TEXT DEFAULT '',
      atualizado_em TEXT NOT NULL,
      PRIMARY KEY (sessao_id, ean)
    );
    CREATE TABLE IF NOT EXISTS triagem_cotacao_externa_seeds_aplicados (
      seed_id TEXT PRIMARY KEY,
      aplicado_em TEXT NOT NULL
    );
  `);

  function garantirSeedsIniciais() {
    try {
      const seedPath = path.join(__dirname, 'seeds', 'triagem-cotacao-externa-seed.json');
      if (!fs.existsSync(seedPath)) return;

      const raw = fs.readFileSync(seedPath, 'utf8');
      const lista = JSON.parse(raw);
      if (!Array.isArray(lista) || lista.length === 0) return;

      const checkSeedStmt = db.prepare(
        `SELECT 1 FROM triagem_cotacao_externa_seeds_aplicados WHERE seed_id = ?`
      );
      const checkSessaoStmt = db.prepare(
        `SELECT 1 FROM triagem_cotacao_externa_sessoes WHERE id = ?`
      );
      const insertSeedAplicadoStmt = db.prepare(
        `INSERT OR IGNORE INTO triagem_cotacao_externa_seeds_aplicados (seed_id, aplicado_em) VALUES (?, ?)`
      );
      const insertSessaoStmt = db.prepare(`
        INSERT INTO triagem_cotacao_externa_sessoes (
          id, titulo, origem, descricao, criado_em, atualizado_em, portais_resumo, itens_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertDecStmt = db.prepare(`
        INSERT INTO triagem_cotacao_externa_decisoes (
          sessao_id, ean, comprar, portal_index, qtd, observacao, usuario, atualizado_em
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sessao_id, ean) DO NOTHING
      `);
      const deleteDecStmt = db.prepare(`DELETE FROM triagem_cotacao_externa_decisoes WHERE sessao_id = ?`);
      const deleteSessaoStmt = db.prepare(`DELETE FROM triagem_cotacao_externa_sessoes WHERE id = ?`);

      const now = new Date().toISOString();

      const tx = db.transaction(() => {
        for (const s of lista) {
          if (!s?.id || !s?.titulo) continue;
          const seedId = String(s.id);

          if (checkSeedStmt.get(seedId)) continue;

          if (Array.isArray(s.substituirIds)) {
            for (const oldIdRaw of s.substituirIds) {
              const oldId = String(oldIdRaw || '').trim();
              if (!oldId || oldId === seedId) continue;
              deleteDecStmt.run(oldId);
              deleteSessaoStmt.run(oldId);
              insertSeedAplicadoStmt.run(oldId, now);
            }
          }

          if (checkSessaoStmt.get(seedId)) {
            insertSeedAplicadoStmt.run(seedId, now);
            continue;
          }

          insertSessaoStmt.run(
            seedId,
            String(s.titulo),
            String(s.origem || 'Antigravity'),
            String(s.descricao || ''),
            String(s.criadoEm || now),
            String(s.atualizadoEm || now),
            JSON.stringify(s.portaisResumo || {}),
            JSON.stringify(Array.isArray(s.itens) ? s.itens : [])
          );

          if (s.decisoes && typeof s.decisoes === 'object') {
            for (const [ean, d] of Object.entries(s.decisoes)) {
              if (!ean || !d) continue;
              insertDecStmt.run(
                seedId,
                String(ean),
                d.comprar ? 1 : 0,
                Math.max(0, Number(d.portalIndex) || 0),
                Math.max(1, parseInt(d.qtd, 10) || 1),
                String(d.obs || ''),
                'Seed',
                now
              );
            }
          }

          insertSeedAplicadoStmt.run(seedId, now);
        }
      });

      tx();
    } catch (err) {
      console.warn('[CotacaoExterna] Aviso ao aplicar seed inicial:', err.message);
    }
  }

  garantirSeedsIniciais();

  function lerDecisoesSessao(sessaoId) {
    const rows = db
      .prepare(
        `SELECT ean, comprar, portal_index, qtd, observacao FROM triagem_cotacao_externa_decisoes WHERE sessao_id = ?`
      )
      .all(String(sessaoId));
    const map = {};
    for (const r of rows) {
      map[r.ean] = {
        comprar: Boolean(r.comprar),
        portalIndex: Math.max(0, Number(r.portal_index) || 0),
        qtd: Math.max(1, Number(r.qtd) || 1),
        obs: String(r.observacao || '')
      };
    }
    return map;
  }

  function listarSessoes() {
    const rows = db
      .prepare(
        `SELECT id, titulo, origem, descricao, criado_em, atualizado_em, portais_resumo, itens_json
         FROM triagem_cotacao_externa_sessoes
         ORDER BY atualizado_em DESC`
      )
      .all();

    return rows.map((r) => {
      const itens = JSON.parse(r.itens_json || '[]');
      const decisoes = lerDecisoesSessao(r.id);

      let totalSelecionados = 0;
      let totalValorSelecionado = 0;
      for (const it of itens) {
        const dec = decisoes[it.ean];
        if (dec?.comprar && Array.isArray(it.ofertas) && it.ofertas.length > 0) {
          const offer = it.ofertas[dec.portalIndex] || it.ofertas[0];
          totalSelecionados += 1;
          totalValorSelecionado += Number(offer.preco || 0) * Math.max(1, Number(dec.qtd || 1));
        }
      }

      return {
        id: r.id,
        titulo: r.titulo,
        origem: r.origem || 'Antigravity',
        descricao: r.descricao || '',
        criadoEm: r.criado_em,
        atualizadoEm: r.atualizado_em,
        portaisResumo: r.portais_resumo ? JSON.parse(r.portais_resumo) : {},
        totalItens: itens.length,
        totalSelecionados,
        totalValorSelecionado: Number(totalValorSelecionado.toFixed(2))
      };
    });
  }

  function obterSessao(id) {
    const row = db
      .prepare(
        `SELECT id, titulo, origem, descricao, criado_em, atualizado_em, portais_resumo, itens_json
         FROM triagem_cotacao_externa_sessoes
         WHERE id = ?`
      )
      .get(String(id));

    if (!row) return null;

    const itensBrutos = JSON.parse(row.itens_json || '[]');
    const itens = reEnriquecerItensComSqlite(db, itensBrutos);
    const decisoes = lerDecisoesSessao(row.id);

    // Garante entrada de decisão default em memória para itens sem linha persistida ainda
    for (const it of itens) {
      if (!decisoes[it.ean]) {
        decisoes[it.ean] = {
          comprar: false,
          portalIndex: 0,
          qtd: Math.max(1, Number(it.sug) || 1),
          obs: it.notaOrigem || ''
        };
      }
    }

    return {
      sessao: {
        id: row.id,
        titulo: row.titulo,
        origem: row.origem || 'Antigravity',
        descricao: row.descricao || '',
        criadoEm: row.criado_em,
        atualizadoEm: row.atualizado_em,
        portaisResumo: row.portais_resumo ? JSON.parse(row.portais_resumo) : {},
        itens
      },
      decisoes
    };
  }

  function salvarSessao(payload) {
    const {
      id,
      titulo,
      origem = 'Antigravity',
      descricao = '',
      itens: rawItens,
      substituirDecisoes = false,
      usuario = 'Sistema'
    } = payload || {};

    const tituloTrim = String(titulo || '').trim();
    if (!tituloTrim) {
      throw new Error('O título da lista de cotação é obrigatório.');
    }
    if (!Array.isArray(rawItens) || rawItens.length === 0) {
      throw new Error('A lista precisa conter pelo menos 1 item válido com preço.');
    }

    const entries = normalizarListaItens(rawItens);
    if (entries.length === 0) {
      throw new Error('Nenhum item válido com descrição e preço > 0 foi encontrado.');
    }

    const eansParaEnriquecer = entries.map((e) => e.ean).filter((e) => e && !String(e).startsWith('noean::'));
    const lojaMap = enriquecerEansSqlite(db, eansParaEnriquecer);

    const itensFinais = [];
    const decisoesIniciais = [];
    const portaisResumo = {};

    for (const entry of entries) {
      const info = entry.eanChave ? lojaMap[entry.eanChave] : null;
      const { item, decisaoInicial } = aplicarEnriquecimento(entry, info);
      itensFinais.push(item);

      const seenPortais = new Set();
      for (const o of item.ofertas) {
        if (!seenPortais.has(o.portal)) {
          seenPortais.add(o.portal);
          portaisResumo[o.portal] = (portaisResumo[o.portal] || 0) + 1;
        }
      }

      if (decisaoInicial) {
        decisoesIniciais.push({ ean: item.ean, ...decisaoInicial });
      }
    }

    const sessaoId = String(id || '').trim() || gerarSessaoId(tituloTrim);
    const now = new Date().toISOString();

    const tx = db.transaction(() => {
      db.prepare(`
        INSERT INTO triagem_cotacao_externa_sessoes (
          id, titulo, origem, descricao, criado_em, atualizado_em, portais_resumo, itens_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          titulo = excluded.titulo,
          origem = excluded.origem,
          descricao = excluded.descricao,
          atualizado_em = excluded.atualizado_em,
          portais_resumo = excluded.portais_resumo,
          itens_json = excluded.itens_json
      `).run(
        sessaoId,
        tituloTrim,
        String(origem || 'Antigravity').trim(),
        String(descricao || '').trim(),
        now,
        now,
        JSON.stringify(portaisResumo),
        JSON.stringify(itensFinais)
      );

      if (substituirDecisoes) {
        db.prepare(`DELETE FROM triagem_cotacao_externa_decisoes WHERE sessao_id = ?`).run(sessaoId);
      }

      if (decisoesIniciais.length > 0) {
        const stmtDec = db.prepare(`
          INSERT INTO triagem_cotacao_externa_decisoes (
            sessao_id, ean, comprar, portal_index, qtd, observacao, usuario, atualizado_em
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(sessao_id, ean) DO NOTHING
        `);
        for (const d of decisoesIniciais) {
          stmtDec.run(
            sessaoId,
            d.ean,
            d.comprar ? 1 : 0,
            Math.max(0, Number(d.portalIndex) || 0),
            Math.max(1, parseInt(d.qtd, 10) || 1),
            String(d.obs || ''),
            String(usuario || 'Sistema'),
            now
          );
        }
      }
    });

    tx();
    return obterSessao(sessaoId);
  }

  function salvarDecisao(sessaoId, dados) {
    const { ean, comprar, portalIndex, qtd, obs, usuario = 'Usuário' } = dados || {};
    if (!sessaoId || !ean) {
      throw new Error('sessaoId e ean são obrigatórios.');
    }
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO triagem_cotacao_externa_decisoes (
        sessao_id, ean, comprar, portal_index, qtd, observacao, usuario, atualizado_em
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sessao_id, ean) DO UPDATE SET
        comprar = excluded.comprar,
        portal_index = excluded.portal_index,
        qtd = excluded.qtd,
        observacao = excluded.observacao,
        usuario = excluded.usuario,
        atualizado_em = excluded.atualizado_em
    `).run(
      String(sessaoId),
      String(ean),
      comprar ? 1 : 0,
      Math.max(0, Number(portalIndex) || 0),
      Math.max(1, parseInt(qtd, 10) || 1),
      String(obs || ''),
      String(usuario || 'Usuário'),
      now
    );

    db.prepare(`UPDATE triagem_cotacao_externa_sessoes SET atualizado_em = ? WHERE id = ?`).run(now, String(sessaoId));
    return { atualizadoEm: now };
  }

  function salvarDecisoesLote(sessaoId, decisoes, usuario = 'Usuário') {
    if (!sessaoId || !Array.isArray(decisoes)) {
      throw new Error('sessaoId e decisoes[] são obrigatórios.');
    }
    const now = new Date().toISOString();
    const stmt = db.prepare(`
      INSERT INTO triagem_cotacao_externa_decisoes (
        sessao_id, ean, comprar, portal_index, qtd, observacao, usuario, atualizado_em
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sessao_id, ean) DO UPDATE SET
        comprar = excluded.comprar,
        portal_index = excluded.portal_index,
        qtd = excluded.qtd,
        observacao = excluded.observacao,
        usuario = excluded.usuario,
        atualizado_em = excluded.atualizado_em
    `);

    const tx = db.transaction((list) => {
      for (const d of list) {
        if (!d?.ean) continue;
        stmt.run(
          String(sessaoId),
          String(d.ean),
          d.comprar ? 1 : 0,
          Math.max(0, Number(d.portalIndex) || 0),
          Math.max(1, parseInt(d.qtd, 10) || 1),
          String(d.obs || ''),
          String(usuario || 'Usuário'),
          now
        );
      }
      db.prepare(`UPDATE triagem_cotacao_externa_sessoes SET atualizado_em = ? WHERE id = ?`).run(now, String(sessaoId));
    });

    tx(decisoes);
    return { total: decisoes.length, atualizadoEm: now };
  }

  function excluirSessao(sessaoId) {
    const idStr = String(sessaoId || '').trim();
    if (!idStr) throw new Error('sessaoId é obrigatório.');

    const tx = db.transaction(() => {
      db.prepare(`DELETE FROM triagem_cotacao_externa_decisoes WHERE sessao_id = ?`).run(idStr);
      const info = db.prepare(`DELETE FROM triagem_cotacao_externa_sessoes WHERE id = ?`).run(idStr);
      return info.changes > 0;
    });

    return tx();
  }

  return {
    listarSessoes,
    obterSessao,
    salvarSessao,
    salvarDecisao,
    salvarDecisoesLote,
    excluirSessao
  };
}

module.exports = {
  normalizarPortalExterna,
  createTriagemCotacaoExternaManager
};
