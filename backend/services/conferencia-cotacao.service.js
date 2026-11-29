/**
 * backend/services/conferencia-cotacao.service.js
 * Serviço de Gestão e Conferência de Cotações com Envio Automatizado para Carrinho BelaPed
 */

const fs = require('fs');
const path = require('path');

const MINIMOS_DISTRIBUIDORAS = {
  'DISTRIMED': 250.00,
  'DPC': 300.00,
  'MG MEDICAMENTOS': 250.00,
  'ORIENTE': 300.00,
  'ORGAFARMA': 250.00,
  'PROFARMA': 350.00,
  'PANPHARMA': 400.00
};

function createConferenciaCotacaoService(db) {
  // Inicializa a tabela
  db.prepare(`
    CREATE TABLE IF NOT EXISTS compras_conferencia_cotacao (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sessao_id TEXT NOT NULL,
      ean TEXT NOT NULL,
      descricao TEXT NOT NULL,
      laboratorio TEXT,
      categoria TEXT,
      distribuidora TEXT NOT NULL,
      preco_cotado REAL NOT NULL,
      preco_ult_compra REAL,
      fornecedor_ult_compra TEXT,
      data_ult_compra TEXT,
      saldo_loja REAL DEFAULT 0,
      vendas_30d REAL DEFAULT 0,
      qtd_sugerida INTEGER DEFAULT 1,
      qtd_aprovada INTEGER DEFAULT 1,
      aprovado INTEGER DEFAULT 0,
      adicionado_carrinho INTEGER DEFAULT 0,
      detalhes_carrinho TEXT,
      observacao TEXT,
      criado_em TEXT DEFAULT (datetime('now', 'localtime')),
      atualizado_em TEXT DEFAULT (datetime('now', 'localtime'))
    )
  `).run();

  function listarItens(sessaoId = 'atual') {
    const rows = db.prepare(`
      SELECT * FROM compras_conferencia_cotacao
      WHERE sessao_id = ?
      ORDER BY distribuidora ASC, descricao ASC
    `).all(sessaoId);

    const itens = rows.map(r => {
      const precoCotado = Number(r.preco_cotado || 0);
      const precoUlt = r.preco_ult_compra ? Number(r.preco_ult_compra) : null;
      const economiaUnit = precoUlt && precoUlt > 0 ? (precoUlt - precoCotado) : 0;
      const economiaPerc = precoUlt && precoUlt > 0 ? ((economiaUnit / precoUlt) * 100) : 0;
      const subtotal = Number((precoCotado * (r.qtd_aprovada || 1)).toFixed(2));

      return {
        ...r,
        preco_cotado: precoCotado,
        preco_ult_compra: precoUlt,
        economia_unitaria: Number(economiaUnit.toFixed(2)),
        economia_percentual: Number(economiaPerc.toFixed(1)),
        subtotal
      };
    });

    // Agrupamento por Distribuidora
    const porDistribuidora = {};
    for (const it of itens) {
      const dist = (it.distribuidora || 'OUTROS').toUpperCase();
      if (!porDistribuidora[dist]) {
        const minVal = MINIMOS_DISTRIBUIDORAS[dist] || 250.00;
        porDistribuidora[dist] = {
          distribuidora: dist,
          pedidoMinimo: minVal,
          totalAprovado: 0,
          totalCotado: 0,
          qtdItensTotal: 0,
          qtdItensAprovados: 0,
          atingiuMinimo: false,
          faltaParaMinimo: minVal,
          itens: []
        };
      }

      porDistribuidora[dist].totalCotado = Number((porDistribuidora[dist].totalCotado + it.subtotal).toFixed(2));
      porDistribuidora[dist].qtdItensTotal += 1;
      porDistribuidora[dist].itens.push(it);

      if (it.aprovado) {
        porDistribuidora[dist].totalAprovado = Number((porDistribuidora[dist].totalAprovado + it.subtotal).toFixed(2));
        porDistribuidora[dist].qtdItensAprovados += 1;
      }
    }

    for (const dist of Object.keys(porDistribuidora)) {
      const d = porDistribuidora[dist];
      d.atingiuMinimo = d.totalAprovado >= d.pedidoMinimo;
      d.faltaParaMinimo = d.atingiuMinimo ? 0 : Number((d.pedidoMinimo - d.totalAprovado).toFixed(2));
    }

    return {
      sessaoId,
      totalItens: itens.length,
      distribuidoras: Object.values(porDistribuidora),
      itens
    };
  }

  function atualizarItem(id, dados) {
    const { aprovado, qtd_aprovada, observacao } = dados;
    const stmt = db.prepare(`
      UPDATE compras_conferencia_cotacao
      SET aprovado = COALESCE(?, aprovado),
          qtd_aprovada = COALESCE(?, qtd_aprovada),
          observacao = COALESCE(?, observacao),
          atualizado_em = datetime('now', 'localtime')
      WHERE id = ?
    `);
    const res = stmt.run(
      aprovado !== undefined ? (aprovado ? 1 : 0) : null,
      qtd_aprovada !== undefined ? Number(qtd_aprovada) : null,
      observacao !== undefined ? observacao : null,
      id
    );
    return { sucesso: res.changes > 0 };
  }

  function aprovarLoteDistribuidora(sessaoId, distribuidora, aprovado = 1) {
    const res = db.prepare(`
      UPDATE compras_conferencia_cotacao
      SET aprovado = ?,
          atualizado_em = datetime('now', 'localtime')
      WHERE sessao_id = ? AND UPPER(distribuidora) = UPPER(?)
    `).run(aprovado ? 1 : 0, sessaoId, distribuidora);
    return { sucesso: true, alterados: res.changes };
  }

  async function enviarParaCarrinhoRobo(sessaoId, distribuidora, itemIds = null) {
    const distUpper = (distribuidora || '').toUpperCase();
    
    let query = `
      SELECT * FROM compras_conferencia_cotacao
      WHERE sessao_id = ? AND UPPER(distribuidora) = ? AND aprovado = 1
    `;
    const params = [sessaoId, distUpper];
    if (Array.isArray(itemIds) && itemIds.length > 0) {
      query += ` AND id IN (${itemIds.map(() => '?').join(',')})`;
      params.push(...itemIds);
    }

    const itensParaEnviar = db.prepare(query).all(...params);
    if (itensParaEnviar.length === 0) {
      return { sucesso: false, motivo: 'Nenhum item aprovado para envio nessa distribuidora.' };
    }

    console.log(`[ConferenciaCotacao] Enviando ${itensParaEnviar.length} itens para carrinho de ${distUpper}...`);

    let resultadoEnvio = { sucesso: false, itensAdicionados: 0, erros: [] };

    if (distUpper === 'DISTRIMED') {
      const { DistrimedRobot } = require('../belaped-robot-distrimed');
      const robot = new DistrimedRobot();
      try {
        await robot.iniciar();
        // Gerar CSV consolidado
        const tempCsv = path.resolve(__dirname, `../temp_distrimed_conf_${Date.now()}.csv`);
        const linhasCsv = ['EAN;Quantidade'];
        for (const it of itensParaEnviar) {
          linhasCsv.push(`${it.ean};${it.qtd_aprovada || 1}`);
        }
        fs.writeFileSync(tempCsv, linhasCsv.join('\r\n'), 'utf-8');

        const resImport = await robot.importarCarrinhoArquivo(tempCsv);
        try { fs.unlinkSync(tempCsv); } catch (_) {}

        if (resImport && resImport.sucesso) {
          resultadoEnvio.sucesso = true;
          resultadoEnvio.itensAdicionados = itensParaEnviar.length;
          // Marcar no banco
          const ids = itensParaEnviar.map(i => i.id);
          db.prepare(`
            UPDATE compras_conferencia_cotacao
            SET adicionado_carrinho = 1,
                detalhes_carrinho = 'Adicionado com sucesso no carrinho Distrimed via robô',
                atualizado_em = datetime('now', 'localtime')
            WHERE id IN (${ids.map(() => '?').join(',')})
          `).run(...ids);
        } else {
          resultadoEnvio.sucesso = false;
          resultadoEnvio.motivo = resImport?.motivo || 'Falha ao importar carrinho Distrimed';
        }
      } catch (err) {
        resultadoEnvio.sucesso = false;
        resultadoEnvio.motivo = err.message;
      } finally {
        try { await robot.fechar(); } catch (_) {}
      }
    } else if (distUpper === 'MG MEDICAMENTOS') {
      const MgMedicamentosRobot = require('../belaped-robot-mgmedicamentos');
      const robot = new MgMedicamentosRobot();
      try {
        await robot.iniciar();
        let adicionados = 0;
        for (const it of itensParaEnviar) {
          const res = await robot.adicionarAoCarrinho(it.ean, it.qtd_aprovada || 1, it.descricao);
          if (res && res.sucesso) {
            adicionados++;
            db.prepare(`
              UPDATE compras_conferencia_cotacao
              SET adicionado_carrinho = 1,
                  detalhes_carrinho = 'Adicionado ao carrinho MG Medicamentos',
                  atualizado_em = datetime('now', 'localtime')
              WHERE id = ?
            `).run(it.id);
          } else {
            resultadoEnvio.erros.push(`${it.descricao}: ${res?.motivo || 'Erro'}`);
          }
        }
        resultadoEnvio.sucesso = adicionados > 0;
        resultadoEnvio.itensAdicionados = adicionados;
      } catch (err) {
        resultadoEnvio.sucesso = false;
        resultadoEnvio.motivo = err.message;
      } finally {
        try { await robot.fechar(); } catch (_) {}
      }
    } else if (distUpper === 'DPC') {
      const { DpcRobot } = require('../belaped-robot-dpc');
      const robot = new DpcRobot();
      try {
        await robot.iniciar();
        let adicionados = 0;
        for (const it of itensParaEnviar) {
          const res = await robot.adicionarAoCarrinho(it.ean, it.qtd_aprovada || 1, it.descricao);
          if (res && res.sucesso) {
            adicionados++;
            db.prepare(`
              UPDATE compras_conferencia_cotacao
              SET adicionado_carrinho = 1,
                  detalhes_carrinho = 'Adicionado ao carrinho DPC',
                  atualizado_em = datetime('now', 'localtime')
              WHERE id = ?
            `).run(it.id);
          } else {
            resultadoEnvio.erros.push(`${it.descricao}: ${res?.motivo || 'Erro'}`);
          }
        }
        resultadoEnvio.sucesso = adicionados > 0;
        resultadoEnvio.itensAdicionados = adicionados;
      } catch (err) {
        resultadoEnvio.sucesso = false;
        resultadoEnvio.motivo = err.message;
      } finally {
        try { await robot.fechar(); } catch (_) {}
      }
    } else {
      return { sucesso: false, motivo: `Distribuidora ${distUpper} sem automação de carrinho direto.` };
    }

    return resultadoEnvio;
  }

  function semearCotacao(sessaoId, itens) {
    // Limpa a sessão se já existir ou atualiza
    const insertStmt = db.prepare(`
      INSERT INTO compras_conferencia_cotacao (
        sessao_id, ean, descricao, laboratorio, categoria, distribuidora,
        preco_cotado, preco_ult_compra, fornecedor_ult_compra, data_ult_compra,
        saldo_loja, vendas_30d, qtd_sugerida, qtd_aprovada, aprovado, adicionado_carrinho, observacao
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    db.transaction(() => {
      for (const it of itens) {
        // Buscar dados complementares da loja caso não informados
        const est = db.prepare(`SELECT saldo, vendas_30d FROM compras_estoque_cache WHERE ean = ?`).get(it.ean);
        const ult = db.prepare(`SELECT fornecedor_nome, data_compra, preco_unitario_ult_compra FROM digifarma_ultimas_compras_cache WHERE ean = ? ORDER BY data_compra DESC LIMIT 1`).get(it.ean);

        const saldoLoja = it.saldo_loja !== undefined ? it.saldo_loja : (est ? est.saldo : 0);
        const vendas30d = it.vendas_30d !== undefined ? it.vendas_30d : (est ? est.vendas_30d : 0);
        const precoUlt = it.preco_ult_compra !== undefined ? it.preco_ult_compra : (ult ? ult.preco_unitario_ult_compra : null);
        const fornUlt = it.fornecedor_ult_compra || (ult ? ult.fornecedor_nome : null);
        const dataUlt = it.data_ult_compra || (ult ? ult.data_compra : null);

        insertStmt.run(
          sessaoId,
          String(it.ean).trim(),
          it.descricao,
          it.laboratorio || null,
          it.categoria || 'Geral',
          it.distribuidora.toUpperCase(),
          Number(it.preco_cotado),
          precoUlt,
          fornUlt,
          dataUlt,
          saldoLoja,
          vendas30d,
          it.qtd_sugerida || 1,
          it.qtd_aprovada !== undefined ? it.qtd_aprovada : (it.qtd_sugerida || 1),
          it.aprovado ? 1 : 0,
          it.adicionado_carrinho ? 1 : 0,
          it.observacao || null
        );
      }
    })();

    return { sucesso: true, total: itens.length };
  }

  function limparSessao(sessaoId) {
    const res = db.prepare(`DELETE FROM compras_conferencia_cotacao WHERE sessao_id = ?`).run(sessaoId);
    return { sucesso: true, apagados: res.changes };
  }

  return {
    listarItens,
    atualizarItem,
    aprovarLoteDistribuidora,
    enviarParaCarrinhoRobo,
    semearCotacao,
    limparSessao
  };
}

module.exports = { createConferenciaCotacaoService, MINIMOS_DISTRIBUIDORAS };
