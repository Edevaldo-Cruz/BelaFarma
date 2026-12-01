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

  async function recotarSessao(sessaoId, opcoes = {}) {
    const idStr = String(sessaoId || '').trim();
    const atual = obterSessao(idStr);
    if (!atual) {
      throw new Error('Lista de cotação não encontrada.');
    }

    const itens = atual.sessao.itens || [];
    const decisoesAtuais = atual.decisoes || {};
    const portaisAlvo =
      Array.isArray(opcoes.portais) && opcoes.portais.length > 0
        ? opcoes.portais.map(normalizarPortalExterna)
        : ['Distrimed', 'DPC', 'MG Med', 'Divimed', 'Oriente'];

    const quoteRobotByEan = async (portalName, RobotCls) => {
      const r = new RobotCls();
      const map = {};
      const deadline = Date.now() + 100000;
      try {
        await r.iniciar();
        for (const it of itens) {
          if (Date.now() > deadline) break;
          if (!it.ean || String(it.ean).startsWith('noean::')) continue;
          try {
            const resC = await r.cotarEAN(it.ean, it.produto);
            const pNf = Number(resC?.preco_nf || resC?.preco || 0);
            if (resC && resC.disponivel && pNf > 0) {
              const pLiq = Number(resC.preco_liquido || pNf);
              map[it.ean] = {
                portal: portalName,
                precoSemSt: Number(pLiq.toFixed(2)),
                preco: Number(pNf.toFixed(2)),
                lab: String(resC.laboratorio || '').trim()
              };
            }
          } catch (_) {}
        }
        return { portal: portalName, ok: true, map };
      } catch (err) {
        return { portal: portalName, ok: false, map, erro: err.message };
      } finally {
        await Promise.resolve(r.fechar?.()).catch(() => {});
      }
    };

    const quoteMGByEan = async () => {
      const MgMedicamentosRobot = require('./belaped-robot-mgmedicamentos');
      const r = new MgMedicamentosRobot();
      const map = {};
      try {
        await r.iniciar();
        for (const it of itens) {
          if (!it.ean || String(it.ean).startsWith('noean::')) continue;
          const hit = r.catalogoPorEan.get(it.ean) || r.catalogoPorEan.get(String(it.ean).replace(/^0+/, ''));
          if (!hit) continue;
          const temEst = hit.ESTOQUE === 'SIM' || (hit.SINALESTOQUE && hit.SINALESTOQUE !== 'ZERADO');
          if (!temEst) continue;
          const p = parseFloat(hit.PRECO_LIQUIDO || hit.VRLIQ || hit.PRECO || 0);
          if (p > 0) {
            map[it.ean] = {
              portal: 'MG Med',
              precoSemSt: Number(p.toFixed(2)),
              preco: Number(p.toFixed(2)),
              lab: String(hit.NOME_FORN || '').trim(),
              val: String(hit.VALID_PROD || '').trim()
            };
          }
        }
        return { portal: 'MG Med', ok: true, map };
      } catch (err) {
        return { portal: 'MG Med', ok: false, map, erro: err.message };
      } finally {
        await Promise.resolve(r.fechar?.()).catch(() => {});
      }
    };

    const quoteOrienteByEan = async () => {
      const puppeteer = require('puppeteer');
      const browser = await puppeteer.launch({
        headless: true,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
      });
      const map = {};
      try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1440, height: 900 });
        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const t = req.resourceType();
          if (t === 'image' || t === 'media' || t === 'font') req.abort();
          else req.continue();
        });
        await page
          .goto('https://pedidoweb.orientefarma.com.br/auth/login', { waitUntil: 'networkidle2', timeout: 45000 })
          .catch(() => {});
        await page.waitForSelector('input#email', { timeout: 20000 });
        await page.type('input#email', process.env.ORIENTE_USER || 'belafarmasul@gmail.com', { delay: 10 });
        await page.type('input#senha', process.env.ORIENTE_PASS || 'Bfs@882494', { delay: 10 });
        await page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.innerText || '').trim() === 'Entrar');
          if (btn) btn.click();
        });
        await new Promise((r) => setTimeout(r, 3500));
        await page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) =>
            (b.innerText || '').toLowerCase().includes('confirmar')
          );
          if (btn) btn.click();
        });
        await new Promise((r) => setTimeout(r, 2500));
        await page.evaluate(() => {
          const allEls = Array.from(document.querySelectorAll('div, label, li, button')).filter(
            (el) => (el.innerText || '').trim().length > 0 && (el.innerText || '').trim().length < 90
          );
          const opt = allEls.find(
            (d) => (d.innerText || '').includes('PE ORIENTE FARMA') && (d.innerText || '').includes('96')
          );
          if (opt) opt.click();
        });
        await new Promise((r) => setTimeout(r, 600));
        await page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) =>
            (b.innerText || '').toLowerCase().includes('confirmar')
          );
          if (btn) btn.click();
        });
        await new Promise((r) => setTimeout(r, 3000));
        await page.goto('https://pedidoweb.orientefarma.com.br/pedidos', { waitUntil: 'networkidle2', timeout: 35000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 1200));

        const eansValidos = itens.map((x) => x.ean).filter((e) => e && !String(e).startsWith('noean::'));
        const orienteMap = await page.evaluate(async (eans) => {
          const out = {};
          const BATCH = 10;
          for (let i = 0; i < eans.length; i += BATCH) {
            const slice = eans.slice(i, i + BATCH);
            await Promise.all(
              slice.map(async (ean) => {
                try {
                  const url = `/api/produtos/condicao/96?codigoCliente=299103&termo=${encodeURIComponent(
                    ean
                  )}&pagina=1&tamanhoPagina=10&apenasComEstoque=true&ordenarPor=5&diasRetroativos=100`;
                  const resp = await fetch(url, { credentials: 'include' });
                  if (!resp.ok) return;
                  const data = await resp.json();
                  const hit = (data?.produtos || []).find((p) => String(p.codigoBarras || '').trim() === ean);
                  if (!hit) return;
                  const estQ = hit.estoque && typeof hit.estoque.quantidade === 'number' ? hit.estoque.quantidade : 1;
                  const niv = String(hit.nivelEstoque || '').toUpperCase();
                  if (hit.ativo === false || estQ <= 0 || niv.includes('INDISPON') || niv.includes('ESGOTADO') || niv.includes('ZERO')) return;
                  const pSemSt = Number(hit.precoFinal || hit.valor || 0);
                  const pComSt =
                    Number(hit.precoComSt || 0) > 0
                      ? Number(hit.precoComSt)
                      : Number((pSemSt + Number(hit.valorSt || 0)).toFixed(2));
                  if (pComSt > 0) {
                    out[ean] = {
                      portal: 'Oriente',
                      precoSemSt: Number(pSemSt.toFixed(2)),
                      preco: Number(pComSt.toFixed(2)),
                      lab: String(hit.nomeFantasiaFornecedor || '').trim(),
                      val: String(hit.dataValidade || '').slice(0, 10)
                    };
                  }
                } catch (_) {}
              })
            );
          }
          return out;
        }, eansValidos);
        return { portal: 'Oriente', ok: true, map: orienteMap };
      } catch (err) {
        return { portal: 'Oriente', ok: false, map, erro: err.message };
      } finally {
        await browser.close().catch(() => {});
      }
    };

    const tasks = [];
    if (portaisAlvo.includes('Distrimed')) {
      const { DistrimedRobot } = require('./belaped-robot-distrimed');
      tasks.push(quoteRobotByEan('Distrimed', DistrimedRobot));
    }
    if (portaisAlvo.includes('DPC')) {
      const { DpcRobot } = require('./belaped-robot-dpc');
      tasks.push(quoteRobotByEan('DPC', DpcRobot));
    }
    if (portaisAlvo.includes('MG Med')) {
      tasks.push(quoteMGByEan());
    }
    if (portaisAlvo.includes('Divimed')) {
      const { DivimedRobot } = require('./belaped-robot-divimed');
      tasks.push(quoteRobotByEan('Divimed', DivimedRobot));
    }
    if (portaisAlvo.includes('Oriente')) {
      tasks.push(quoteOrienteByEan());
    }

    const settled = await Promise.allSettled(tasks);
    const portaisOk = [];
    const portaisErro = [];
    const mapasPorPortal = {};

    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value) {
        if (s.value.ok) {
          portaisOk.push(s.value.portal);
          mapasPorPortal[s.value.portal] = s.value.map || {};
        } else {
          portaisErro.push({ portal: s.value.portal, erro: s.value.erro || 'Falha ao cotar' });
        }
      }
    }

    let itensAtualizados = 0;
    let ofertasEncontradas = 0;
    const portaisResumo = {};
    const novosItensBase = [];
    const ajustesDecisao = [];

    for (const it of itens) {
      const decAntiga = decisoesAtuais[it.ean];
      const portalEscolhidoAntes =
        decAntiga && Array.isArray(it.ofertas) && it.ofertas[decAntiga.portalIndex]
          ? it.ofertas[decAntiga.portalIndex].portal
          : null;

      // Mantém ofertas de portais que não rodaram ou que falharam (ex: Cimed Direto)
      const ofertasMap = new Map();
      for (const o of Array.isArray(it.ofertas) ? it.ofertas : []) {
        if (!portaisOk.includes(o.portal)) {
          ofertasMap.set(o.portal, o);
        }
      }

      // Aplica ofertas frescas dos portais que responderam com sucesso
      let teveNovaOferta = false;
      for (const portalName of portaisOk) {
        const hit = mapasPorPortal[portalName]?.[it.ean];
        if (hit && hit.preco > 0) {
          const prev = (it.ofertas || []).find((x) => x.portal === portalName);
          ofertasMap.set(portalName, {
            ...(prev || {}),
            ...hit
          });
          teveNovaOferta = true;
          ofertasEncontradas++;
        }
      }

      // Se um portal OK não retornou nada mas o item ficaria 100% sem ofertas, preserva a anterior como referência
      const ofertasOrdenadas =
        ofertasMap.size > 0
          ? Array.from(ofertasMap.values()).sort((a, b) => a.preco - b.preco)
          : Array.isArray(it.ofertas)
          ? it.ofertas
          : [];

      if (teveNovaOferta) itensAtualizados++;

      for (const o of ofertasOrdenadas) {
        portaisResumo[o.portal] = (portaisResumo[o.portal] || 0) + 1;
      }

      novosItensBase.push({
        ...it,
        ofertas: ofertasOrdenadas
      });

      if (decAntiga && portalEscolhidoAntes) {
        const novoIdx = ofertasOrdenadas.findIndex((o) => o.portal === portalEscolhidoAntes);
        const idxFinal = novoIdx >= 0 ? novoIdx : 0;
        if (idxFinal !== decAntiga.portalIndex) {
          ajustesDecisao.push({
            ean: it.ean,
            comprar: decAntiga.comprar,
            portalIndex: idxFinal,
            qtd: decAntiga.qtd,
            obs: decAntiga.obs
          });
        }
      }
    }

    const itensEnriquecidos = reEnriquecerItensComSqlite(db, novosItensBase);
    const now = new Date().toISOString();

    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE triagem_cotacao_externa_sessoes
        SET atualizado_em = ?, portais_resumo = ?, itens_json = ?
        WHERE id = ?
      `).run(now, JSON.stringify(portaisResumo), JSON.stringify(itensEnriquecidos), idStr);

      if (ajustesDecisao.length > 0) {
        const stmtDec = db.prepare(`
          UPDATE triagem_cotacao_externa_decisoes
          SET portal_index = ?, atualizado_em = ?
          WHERE sessao_id = ? AND ean = ?
        `);
        for (const d of ajustesDecisao) {
          stmtDec.run(d.portalIndex, now, idStr, d.ean);
        }
      }
    });
    tx();

    const atualizado = obterSessao(idStr);
    return {
      ...atualizado,
      resumoRecotacao: {
        portaisOk,
        portaisErro,
        itensAtualizados,
        ofertasEncontradas,
        atualizadoEm: now
      }
    };
  }

  // ── Cotação de Lista de Produtos em Lote (1 termo ou EAN por linha) ──
  const jobsCotacaoLista = new Map();

  function parseLinhasTermos(texto, linhas) {
    const bruto = Array.isArray(linhas)
      ? linhas
      : String(texto || '')
          .split(/\r?\n/)
          .map((l) => l.trim());
    const vistos = new Set();
    const out = [];
    for (const raw of bruto) {
      const limpo = String(raw || '')
        .replace(/^[\s\-•*·\d.)]+(?=[a-zA-ZÀ-ÿ0-9])/, '')
        .trim();
      if (!limpo || limpo.length < 2) continue;
      const key = limpo.toLowerCase();
      if (vistos.has(key)) continue;
      vistos.add(key);
      out.push(limpo);
      if (out.length >= 50) break;
    }
    return out;
  }

  function filtrarPorRelevanciaTermo(lista, termo, maxPorTermo) {
    const tokens = String(termo || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !['com', 'sem', 'para', 'por', 'das', 'dos', 'uma', 'uns'].includes(t));

    const pontuados = (Array.isArray(lista) ? lista : [])
      .map((x) => {
        const preco = Number(x?.preco_nf || x?.preco || x?.preco_liquido || 0);
        if (!(preco > 0)) return null;
        const descNorm = String(x?.descricao || x?.produto || '')
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '');
        let hits = 0;
        for (const tk of tokens) {
          if (descNorm.includes(tk)) hits++;
        }
        return { item: x, preco, hits, totalTokens: tokens.length };
      })
      .filter(Boolean);

    // Se algum item casou com todos os tokens, prioriza os que casam com todos
    const temMatchTotal = tokens.length > 1 && pontuados.some((p) => p.hits === p.totalTokens);
    const filtrados = temMatchTotal ? pontuados.filter((p) => p.hits === p.totalTokens) : pontuados;

    return filtrados
      .sort((a, b) => b.hits - a.hits || a.preco - b.preco)
      .slice(0, maxPorTermo)
      .map((p) => p.item);
  }

  function iniciarCotacaoLista(payload = {}) {
    const {
      texto = '',
      linhas = null,
      titulo = '',
      modo = 'nova',
      sessaoAlvoId = '',
      portais = ['Distrimed', 'DPC', 'MG Med', 'Divimed', 'Oriente'],
      maxPorTermo = 8,
      usuario = 'Usuário'
    } = payload || {};

    const termos = parseLinhasTermos(texto, linhas);
    if (termos.length === 0) {
      throw new Error('Informe pelo menos 1 produto ou EAN (um por linha) para cotar.');
    }

    const portaisAlvo = (Array.isArray(portais) && portais.length > 0 ? portais : ['Distrimed', 'DPC', 'MG Med'])
      .map(normalizarPortalExterna)
      .filter((p) => ['Distrimed', 'DPC', 'MG Med', 'Divimed', 'Oriente'].includes(p));

    if (portaisAlvo.length === 0) {
      throw new Error('Selecione pelo menos 1 distribuidora válida para cotação.');
    }

    const jobId = `job-ext-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    const portaisStatus = {};
    for (const p of portaisAlvo) {
      portaisStatus[p] = { status: 'aguardando', termosProcessados: 0, totalTermos: termos.length, ofertas: 0, erro: null };
    }

    const job = {
      id: jobId,
      status: 'em_andamento',
      cancelado: false,
      termos,
      modo: modo === 'mesclar' && sessaoAlvoId ? 'mesclar' : 'nova',
      sessaoAlvoId: String(sessaoAlvoId || ''),
      titulo:
        String(titulo || '').trim() ||
        `Cotação Lista (${termos.length} itens) · ${new Date().toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}`,
      portaisStatus,
      sessaoIdGerada: null,
      totalItensEncontrados: 0,
      erro: null,
      criadoEm: now,
      atualizadoEm: now
    };
    jobsCotacaoLista.set(jobId, job);

    // Execução assíncrona em segundo plano (1 navegador por portal, sequencial nos termos)
    (async () => {
      try {
        const ofertasColetadas = [];
        const limitPerTerm = Math.min(20, Math.max(1, parseInt(maxPorTermo, 10) || 8));

      const executarPortal = async (portalName) => {
        const st = job.portaisStatus[portalName];
        st.status = 'buscando';
        job.atualizadoEm = new Date().toISOString();

        if (portalName === 'MG Med') {
          const MgMedicamentosRobot = require('./belaped-robot-mgmedicamentos');
          const r = new MgMedicamentosRobot();
          try {
            await r.iniciar();
            for (let idx = 0; idx < termos.length; idx++) {
              if (job.cancelado) break;
              const termo = termos[idx];
              const grupo = `${idx + 1}. ${termo}`;
              const isEan = /^\d{8,14}$/.test(termo);
              let encontrados = [];

              if (isEan) {
                const hit = r.catalogoPorEan.get(termo) || r.catalogoPorEan.get(termo.replace(/^0+/, ''));
                if (hit) encontrados = [hit];
              } else {
                const tokens = termo
                  .toLowerCase()
                  .normalize('NFD')
                  .replace(/[\u0300-\u036f]/g, '')
                  .split(/\s+/)
                  .filter((t) => t.length >= 2);
                for (const item of r.catalogoPorEan.values()) {
                  const temEst = item.ESTOQUE === 'SIM' || (item.SINALESTOQUE && item.SINALESTOQUE !== 'ZERADO');
                  if (!temEst) continue;
                  const descNorm = String(item.DESCRICAO || '')
                    .toLowerCase()
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '');
                  if (tokens.every((tk) => descNorm.includes(tk))) {
                    encontrados.push(item);
                  }
                }
              }

              const norm = encontrados
                .map((m) => ({
                  ean: String(m.EAN13 || m.EAN || '').replace(/\D/g, ''),
                  descricao: String(m.DESCRICAO || '').trim(),
                  laboratorio: String(m.NOME_FORN || '').trim(),
                  preco: Number(parseFloat(m.PRECO_LIQUIDO || m.VRLIQ || m.PRECO || 0).toFixed(2))
                }))
                .filter((x) => x.ean && x.preco > 0)
                .sort((a, b) => a.preco - b.preco)
                .slice(0, limitPerTerm);

              for (const x of norm) {
                ofertasColetadas.push({
                  ean: x.ean,
                  produto: x.descricao,
                  grupo,
                  laboratorio: x.laboratorio,
                  distribuidora: 'MG Med',
                  preco_cotado: x.preco,
                  notaOrigem: `Cotado em lote (${new Date().toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })})`
                });
                st.ofertas++;
              }
              st.termosProcessados = idx + 1;
              job.atualizadoEm = new Date().toISOString();
            }
            st.status = job.cancelado ? 'cancelado' : 'concluido';
          } catch (err) {
            st.status = 'erro';
            st.erro = err.message;
          } finally {
            await Promise.resolve(r.fechar?.()).catch(() => {});
          }
          return;
        }

        if (portalName === 'Oriente') {
          const puppeteer = require('puppeteer');
          const browser = await puppeteer.launch({
            headless: true,
            executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
            args: ['--no-sandbox', '--disable-setuid-sandbox']
          });
          try {
            const page = await browser.newPage();
            await page.setViewport({ width: 1440, height: 900 });
            await page.setRequestInterception(true);
            page.on('request', (req) => {
              const t = req.resourceType();
              if (t === 'image' || t === 'media' || t === 'font') req.abort();
              else req.continue();
            });
            await page
              .goto('https://pedidoweb.orientefarma.com.br/auth/login', { waitUntil: 'networkidle2', timeout: 45000 })
              .catch(() => {});
            await page.waitForSelector('input#email', { timeout: 20000 });
            await page.type('input#email', process.env.ORIENTE_USER || 'belafarmasul@gmail.com', { delay: 10 });
            await page.type('input#senha', process.env.ORIENTE_PASS || 'Bfs@882494', { delay: 10 });
            await page.evaluate(() => {
              const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.innerText || '').trim() === 'Entrar');
              if (btn) btn.click();
            });
            await new Promise((r) => setTimeout(r, 3500));
            await page.evaluate(() => {
              const btn = Array.from(document.querySelectorAll('button')).find((b) =>
                (b.innerText || '').toLowerCase().includes('confirmar')
              );
              if (btn) btn.click();
            });
            await new Promise((r) => setTimeout(r, 2500));
            await page.evaluate(() => {
              const allEls = Array.from(document.querySelectorAll('div, label, li, button')).filter(
                (el) => (el.innerText || '').trim().length > 0 && (el.innerText || '').trim().length < 90
              );
              const opt = allEls.find(
                (d) => (d.innerText || '').includes('PE ORIENTE FARMA') && (d.innerText || '').includes('96')
              );
              if (opt) opt.click();
            });
            await new Promise((r) => setTimeout(r, 600));
            await page.evaluate(() => {
              const btn = Array.from(document.querySelectorAll('button')).find((b) =>
                (b.innerText || '').toLowerCase().includes('confirmar')
              );
              if (btn) btn.click();
            });
            await new Promise((r) => setTimeout(r, 3000));
            await page.goto('https://pedidoweb.orientefarma.com.br/pedidos', { waitUntil: 'networkidle2', timeout: 35000 }).catch(() => {});
            await new Promise((r) => setTimeout(r, 1000));

            for (let idx = 0; idx < termos.length; idx++) {
              if (job.cancelado) break;
              const termo = termos[idx];
              const grupo = `${idx + 1}. ${termo}`;
              try {
                const brutos = await page.evaluate(async (q) => {
                  const url = `/api/produtos/condicao/96?codigoCliente=299103&termo=${encodeURIComponent(
                    q
                  )}&pagina=1&tamanhoPagina=25&apenasComEstoque=true&ordenarPor=5&diasRetroativos=100`;
                  const resp = await fetch(url, { credentials: 'include' });
                  if (!resp.ok) return [];
                  const data = await resp.json();
                  return (data?.produtos || [])
                    .filter((p) => {
                      const estQ = p.estoque && typeof p.estoque.quantidade === 'number' ? p.estoque.quantidade : 1;
                      const niv = String(p.nivelEstoque || '').toUpperCase();
                      return p.ativo !== false && estQ > 0 && !niv.includes('INDISPON') && !niv.includes('ESGOTADO') && !niv.includes('ZERO');
                    })
                    .map((p) => {
                      const pSemSt = Number(p.precoFinal || p.valor || 0);
                      const pComSt = Number(p.precoComSt || 0) > 0 ? Number(p.precoComSt) : Number((pSemSt + Number(p.valorSt || 0)).toFixed(2));
                      return {
                        ean: String(p.codigoBarras || '').replace(/\D/g, ''),
                        descricao: String(p.descricao || p.nome || '').trim(),
                        laboratorio: String(p.nomeFantasiaFornecedor || '').trim(),
                        preco: pComSt,
                        preco_nf: pComSt,
                        precoSemSt: pSemSt
                      };
                    });
                }, termo);

                const melhores = filtrarPorRelevanciaTermo(brutos, termo, limitPerTerm);
                for (const x of melhores) {
                  ofertasColetadas.push({
                    ean: x.ean,
                    produto: x.descricao,
                    grupo,
                    laboratorio: x.laboratorio,
                    distribuidora: 'Oriente',
                    preco_cotado: Number(x.preco),
                    precoSemSt: Number(x.precoSemSt || x.preco),
                    notaOrigem: `Cotado em lote (${new Date().toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })})`
                  });
                  st.ofertas++;
                }
              } catch (_) {}
              st.termosProcessados = idx + 1;
              job.atualizadoEm = new Date().toISOString();
            }
            st.status = job.cancelado ? 'cancelado' : 'concluido';
          } catch (err) {
            st.status = 'erro';
            st.erro = err.message;
          } finally {
            await browser.close().catch(() => {});
          }
          return;
        }

        // Distrimed, DPC, Divimed (1 instância única para todos os termos)
        let RobotCls = null;
        if (portalName === 'Distrimed') RobotCls = require('./belaped-robot-distrimed').DistrimedRobot;
        else if (portalName === 'DPC') RobotCls = require('./belaped-robot-dpc').DpcRobot;
        else if (portalName === 'Divimed') RobotCls = require('./belaped-robot-divimed').DivimedRobot;

        if (!RobotCls) {
          st.status = 'erro';
          st.erro = `Robô não disponível para ${portalName}`;
          return;
        }

        const r = new RobotCls();
        try {
          await r.iniciar();
          for (let idx = 0; idx < termos.length; idx++) {
            if (job.cancelado) break;
            const termo = termos[idx];
            const grupo = `${idx + 1}. ${termo}`;
            const isEan = /^\d{8,14}$/.test(termo);
            try {
              let brutos = [];
              if (isEan) {
                const hit = await r.cotarEAN(termo, termo);
                if (hit && hit.disponivel && Number(hit.preco_nf || hit.preco || 0) > 0) {
                  brutos = [
                    {
                      ean: termo,
                      descricao: hit.descricao || hit.produto || `Produto ${termo}`,
                      laboratorio: hit.laboratorio || '',
                      preco: Number(hit.preco_nf || hit.preco),
                      preco_nf: Number(hit.preco_nf || hit.preco),
                      preco_liquido: Number(hit.preco_liquido || hit.preco_nf || hit.preco)
                    }
                  ];
                }
              } else if (typeof r.buscarTermo === 'function') {
                brutos = (await r.buscarTermo(termo)) || [];
              }

              const melhores = isEan ? brutos : filtrarPorRelevanciaTermo(brutos, termo, limitPerTerm);
              for (const x of melhores) {
                const preco = Number(x?.preco_nf || x?.preco || x?.preco_liquido || 0);
                const ean = String(x?.ean || '').replace(/\D/g, '');
                if (!(preco > 0) || !x?.descricao) continue;
                ofertasColetadas.push({
                  ean: ean || '',
                  produto: String(x.descricao).trim(),
                  grupo,
                  laboratorio: String(x.laboratorio || '').trim(),
                  distribuidora: portalName,
                  preco_cotado: Number(preco.toFixed(2)),
                  precoSemSt: Number(Number(x.preco_liquido || preco).toFixed(2)),
                  notaOrigem: `Cotado em lote (${new Date().toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })})`
                });
                st.ofertas++;
              }
            } catch (_) {}
            st.termosProcessados = idx + 1;
            job.atualizadoEm = new Date().toISOString();
          }
          st.status = job.cancelado ? 'cancelado' : 'concluido';
        } catch (err) {
          st.status = 'erro';
          st.erro = err.message;
        } finally {
          await Promise.resolve(r.fechar?.()).catch(() => {});
        }
      };

      await Promise.allSettled(portaisAlvo.map((p) => executarPortal(p)));

      if (job.cancelado) {
          job.status = 'cancelada';
          job.atualizadoEm = new Date().toISOString();
          return;
        }

        if (ofertasColetadas.length === 0) {
          job.status = 'concluida';
          job.totalItensEncontrados = 0;
          job.erro = 'Nenhum produto disponível encontrado nos portais selecionados para esta lista.';
          job.atualizadoEm = new Date().toISOString();
          return;
        }

        if (job.modo === 'mesclar' && job.sessaoAlvoId) {
          const existente = obterSessao(job.sessaoAlvoId);
          if (existente) {
            const itensCombinados = [
              ...existente.sessao.itens.map((it) => ({
                ...it,
                comprar: existente.decisoes[it.ean]?.comprar,
                qtd: existente.decisoes[it.ean]?.qtd,
                obs: existente.decisoes[it.ean]?.obs
              })),
              ...ofertasColetadas
            ];
            const salvo = salvarSessao({
              id: existente.sessao.id,
              titulo: existente.sessao.titulo,
              origem: existente.sessao.origem,
              descricao: existente.sessao.descricao,
              itens: itensCombinados,
              substituirDecisoes: false,
              usuario
            });
            job.sessaoIdGerada = salvo.sessao.id;
            job.totalItensEncontrados = salvo.sessao.itens.length;
          }
        }

        if (!job.sessaoIdGerada) {
          const salvo = salvarSessao({
            titulo: job.titulo,
            origem: 'Cotação em Lote',
            descricao: `Lista cotada ao vivo com ${termos.length} termo(s): ${termos.slice(0, 5).join(', ')}${termos.length > 5 ? '...' : ''}`,
            itens: ofertasColetadas,
            substituirDecisoes: true,
            usuario
          });
          job.sessaoIdGerada = salvo.sessao.id;
          job.totalItensEncontrados = salvo.sessao.itens.length;
        }

        job.status = 'concluida';
        job.atualizadoEm = new Date().toISOString();
      } catch (err) {
        job.status = 'erro';
        job.erro = err.message;
        job.atualizadoEm = new Date().toISOString();
      }
    })();

    return job;
  }

  function obterStatusCotacaoLista(jobId) {
    return jobsCotacaoLista.get(String(jobId || '')) || null;
  }

  function cancelarCotacaoLista(jobId) {
    const job = jobsCotacaoLista.get(String(jobId || ''));
    if (!job) return false;
    job.cancelado = true;
    job.status = 'cancelada';
    job.atualizadoEm = new Date().toISOString();
    return true;
  }

  return {
    listarSessoes,
    obterSessao,
    salvarSessao,
    salvarDecisao,
    salvarDecisoesLote,
    excluirSessao,
    recotarSessao,
    iniciarCotacaoLista,
    obterStatusCotacaoLista,
    cancelarCotacaoLista
  };
}

module.exports = {
  normalizarPortalExterna,
  createTriagemCotacaoExternaManager
};
