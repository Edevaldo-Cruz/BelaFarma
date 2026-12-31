const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const createCajuReadonlyRouter = require('../caju-readonly-endpoints');
const { createBelaPromocoesService } = require('../services/bela-promocoes.service');

const VALID_TOKEN = 'caju_promo_test_token_1234567890abcdef';
const FIXED_NOW = new Date('2026-12-31T10:00:00-03:00');

function criarServidor() {
  const db = new Database(':memory:');
  const svc = createBelaPromocoesService(db, { now: () => FIXED_NOW });
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/caju', createCajuReadonlyRouter(db, {
    getToken: () => VALID_TOKEN,
    belaPromocoesService: svc,
    now: () => FIXED_NOW
  }));
  return { db, svc, app };
}

test('Issue #63 — auth 401, bloqueio 405, health e validação de payload', async () => {
  const { db, app } = criarServidor();
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}/api/caju`;

    assert.equal((await fetch(`${base}/promocoes-fornecedores/rodada`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/promocoes-fornecedores/rodada`, {
      method: 'DELETE',
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).status, 405);

    const health = await (await fetch(`${base}/health`, {
      headers: { 'X-Caju-Token': VALID_TOKEN }
    })).json();
    assert.ok(health.escritaEscopada.includes('POST /api/caju/promocoes-fornecedores/rodada'));
    assert.ok(health.endpoints.includes('POST /api/caju/promocoes-fornecedores/rodada'));

    const invalido = await fetch(`${base}/promocoes-fornecedores/rodada`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Caju-Token': VALID_TOKEN },
      body: JSON.stringify({ ofertas: [] })
    });
    assert.equal(invalido.status, 400);
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #63 — rodada real de exemplo, idempotência no reenvio, histórico preservado, filtros e ordenações', async () => {
  const { db, svc, app } = criarServidor();
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}/api/caju`;
    const headers = { 'Content-Type': 'application/json', 'X-Caju-Token': VALID_TOKEN };

    const rodada1 = {
      meta: {
        rodada_id: 'rod_2026_12_29_1000',
        data_hora: '2026-12-29T10:00:00-03:00',
        origem: 'bela_whatsapp'
      },
      ofertas: [
        {
          oferta: 'Dipirona Monoidratada 1g c/10 Medley',
          preco_promocao: 8.5,
          preco_promocao_texto: 'R$ 8,50',
          condicao: 'Mínimo 10 cx',
          remetente_data: 'Oriente Farma - 29/12 09:40',
          numero_whatsapp: '5532999990001',
          belinha_casado: {
            produto: 'DIPIRONA 1G C/10 MEDLEY',
            ean: '7891112223334',
            estoque: -3,
            vendas_90d: 42
          },
          ultima_compra: {
            registrada: true,
            preco_unitario: 10.0,
            data: '2026-12-10',
            fornecedor: 'Distrimed',
            quantidade: 12,
            texto_original: 'R$ 10,00 em 10/12 Distrimed'
          },
          ultimo_pago_real: 10.0,
          diferenca_percentual: -15.0,
          diferenca_percentual_texto: '-15,0%',
          veredito: 'VALE',
          item_carrinho: 'Oriente #1234',
          observacao: 'Ruptura com estoque negativo'
        },
        {
          oferta: 'Losartana 50mg c/30 EMS',
          preco_promocao_texto: 'R$ 4,90',
          condicao: 'Caixa c/50',
          remetente_data: 'Distrimed - 29/12 09:50',
          belinha_casado: {
            produto: 'LOSARTANA 50MG C/30 EMS',
            estoque: 20,
            giro: 30
          },
          ultima_compra_registrada: true,
          ultima_compra_preco: 'R$ 4,50',
          ultima_compra_data: '2026-12-15',
          ultima_compra_fornecedor: 'MG Med',
          ultima_compra_quantidade: 30,
          diferenca_percentual_texto: '+8,9%',
          veredito: 'NÃO VALE'
        },
        {
          oferta: 'Sérum Facial Vitamina C 30ml',
          preco_promocao: 29.9,
          condicao: 'Unidade avulsa',
          remetente_data: 'MG Med - 29/12 09:55',
          belinha_casado: {
            produto: 'SERUM VIT C 30ML',
            estoque: 0,
            vendas_90d: 0
          },
          ultima_compra: { registrada: false },
          veredito: 'SEM COMPRA REGISTRADA'
        },
        {
          oferta: 'Ibuprofeno 600mg c/20 Prati',
          preco_promocao: 6.2,
          condicao: 'Mínimo R$ 300',
          remetente_data: 'Oriente Farma - 29/12 09:58',
          belinha_casado: { produto: 'IBUPROFENO 600MG C/20', estoque: 5, vendas_90d: 18 },
          ultima_compra: { registrada: true, preco_unitario: 6.1, data: '2026-12-01', fornecedor: 'Oriente', quantidade: 10 },
          diferenca_percentual: 1.6,
          veredito: 'SEGURAR'
        }
      ]
    };

    // 1) Primeiro envio -> 201
    const r1 = await fetch(`${base}/promocoes-fornecedores/rodada`, {
      method: 'POST', headers, body: JSON.stringify(rodada1)
    });
    assert.equal(r1.status, 201);
    const b1 = await r1.json();
    assert.equal(b1.duplicada, false);
    assert.equal(b1.inseridas, 4);
    assert.equal(b1.resumoVereditos.VALE, 1);
    assert.equal(b1.resumoVereditos.SEGURAR, 1);
    assert.equal(b1.resumoVereditos['NÃO VALE'], 1);
    assert.equal(b1.resumoVereditos['SEM COMPRA REGISTRADA'], 1);

    // 2) Reenvio idêntico -> 200 idempotente (zero duplicação)
    const r1Dup = await fetch(`${base}/promocoes-fornecedores/rodada`, {
      method: 'POST', headers, body: JSON.stringify(rodada1)
    });
    assert.equal(r1Dup.status, 200);
    const b1Dup = await r1Dup.json();
    assert.equal(b1Dup.duplicada, true);
    assert.equal(b1Dup.inseridas, 0);
    assert.equal(b1Dup.totalRodada, 4);

    // 3) Segunda rodada preserva a primeira no histórico
    const rodada2 = {
      meta: {
        data_hora: '2026-12-30T16:30:00-03:00',
        origem: 'bela_whatsapp'
      },
      ofertas: [
        {
          oferta: 'Omeprazol 20mg c/28 Teuto',
          preco_promocao: 5.5,
          remetente_data: 'Profarma - 30/12 16:10',
          ultima_compra: { registrada: true, preco_unitario: 6.5, data: '2026-12-05', fornecedor: 'Oriente', quantidade: 20 },
          veredito: 'VALE'
        }
      ]
    };
    const r2 = await fetch(`${base}/promocoes-fornecedores/rodada`, {
      method: 'POST', headers, body: JSON.stringify(rodada2)
    });
    assert.equal(r2.status, 201);

    const rodadas = svc.listarRodadas();
    assert.equal(rodadas.total, 2);
    assert.equal(rodadas.ultimaAtualizacao, '2026-12-30T16:30:00-03:00');

    // 4) Filtros e ordenações sobre todas as rodadas
    const todasAsc = svc.listarOfertas({ rodadaId: 'todas', sortBy: 'diferenca_asc' });
    assert.equal(todasAsc.total, 5);
    assert.equal(todasAsc.ofertas[0].oferta, 'Omeprazol 20mg c/28 Teuto'); // -15.38%
    assert.equal(todasAsc.ofertas[1].oferta, 'Dipirona Monoidratada 1g c/10 Medley'); // -15.0%
    assert.equal(todasAsc.ofertas[4].ultimaCompra.registrada, false); // NULL por último

    const soVale = svc.listarOfertas({ rodadaId: 'todas', veredito: 'VALE' });
    assert.equal(soVale.total, 2);

    const porForn = svc.listarOfertas({ rodadaId: 'todas', fornecedor: 'Distrimed' });
    assert.equal(porForn.total, 1);
    assert.equal(porForn.ofertas[0].veredito, 'NÃO VALE');

    const porBusca = svc.listarOfertas({ rodadaId: 'todas', q: 'vitamina' });
    assert.equal(porBusca.total, 1);
    assert.equal(porBusca.ofertas[0].estoque, 0);

    const porDesc = svc.listarOfertas({ rodadaId: 'todas', sortBy: 'diferenca_desc' });
    assert.equal(porDesc.ofertas[0].oferta, 'Losartana 50mg c/30 EMS');

    const porData = svc.listarOfertas({ rodadaId: 'todas', sortBy: 'data_desc' });
    assert.equal(porData.ofertas[0].oferta, 'Omeprazol 20mg c/28 Teuto');
  } finally {
    server.close();
    db.close();
  }
});
