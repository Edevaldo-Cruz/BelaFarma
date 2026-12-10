/**
 * tests/asymmetric-pricing.test.js
 *
 * Fase 2 — Motor de precificação dinâmica assimétrica (Issue #6).
 * Testes unitários isolados, 100% offline.
 *
 * Como rodar só esta suíte:
 *   node --experimental-strip-types --test tests/asymmetric-pricing.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * O núcleo (arredondamento + decisão do motor) não toca em banco e roda sempre.
 * Os testes de persistência precisam do better-sqlite3 do backend; se ele não
 * for resolvido neste ambiente, esses testes são pulados com aviso.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import pricing from '../backend/services/asymmetric-pricing.service.js';

const require = createRequire(import.meta.url);

const {
  arredondarPrecoCima,
  maiorDegrauAte,
  calcularPrecoAssimetrico,
  custoMedioPonderado,
  avaliarPreco,
  processarNovaCompra,
  carregarEstadoProduto,
  obterMargensAbc
} = pricing;

let Database = null;
try {
  Database = require('../backend/node_modules/better-sqlite3');
} catch (errBackend) {
  try {
    Database = require('better-sqlite3');
  } catch (errRoot) {
    Database = null;
  }
}

const MARGEM_ALVO_B = 0.35;
const MARGEM_MINIMA_B = 0.28;
const TAXAS = 0.08;

function assertQuaseIgual(real, esperado, tolerancia = 0.001) {
  assert.ok(
    Math.abs(real - esperado) <= tolerancia,
    `esperado ${esperado} (±${tolerancia}), obtido ${real}`
  );
}

describe('arredondarPrecoCima — centavos aceitos (.00, .25, .50, .90)', () => {
  const casos = [
    [10.00, 10.00],
    [10.01, 10.25],
    [10.25, 10.25],
    [10.26, 10.50],
    [10.50, 10.50],
    [10.51, 10.90],
    [10.90, 10.90],
    [10.91, 11.00],
    [17.54, 17.90],
    [20.18, 20.25]
  ];
  for (const [entrada, esperado] of casos) {
    it(`${entrada.toFixed(2)} -> ${esperado.toFixed(2)}`, () => {
      assert.strictEqual(arredondarPrecoCima(entrada), esperado);
    });
  }

  it('bordas extras: valores baixos e exatos', () => {
    assert.strictEqual(arredondarPrecoCima(5.00), 5.00);
    assert.strictEqual(arredondarPrecoCima(0.01), 0.25);
    assert.strictEqual(arredondarPrecoCima(99.99), 100.00);
    assert.strictEqual(arredondarPrecoCima(0), 0);
    assert.strictEqual(arredondarPrecoCima(-3), 0);
  });
});

describe('maiorDegrauAte — teto com degrau comercial', () => {
  it('retorna o maior degrau .00/.25/.50/.90 menor ou igual ao teto', () => {
    assert.strictEqual(maiorDegrauAte(17.80), 17.50);
    assert.strictEqual(maiorDegrauAte(17.90), 17.90);
    assert.strictEqual(maiorDegrauAte(17.99), 17.90);
    assert.strictEqual(maiorDegrauAte(17.24), 17.00);
    assert.strictEqual(maiorDegrauAte(17.25), 17.25);
    assert.strictEqual(maiorDegrauAte(20.00), 20.00);
  });
});

describe('calcularPrecoAssimetrico — 5 ciclos encadeados (curva B, alvo 35%, mínima 28%, taxas 8%)', () => {
  it('ciclos 1 a 5 com os valores do plano', () => {
    let custoRef = 10.00;
    let sequencia = 0;
    const ciclo = (custo) => {
      const resultado = calcularPrecoAssimetrico({
        custoReposicao: custo,
        custoReferenciaAtual: custoRef,
        sequenciaQuedas: sequencia,
        curvaAbc: 'B',
        margemAlvo: MARGEM_ALVO_B,
        margemMinima: MARGEM_MINIMA_B,
        taxasVariaveis: TAXAS
      });
      custoRef = resultado.novo_custo_ref;
      sequencia = resultado.sequencia_quedas;
      return resultado;
    };

    // Ciclo 1: custo R$ 10,00 -> R$ 17,90 (margem real ~36,1%)
    const c1 = ciclo(10.00);
    assert.strictEqual(c1.preco_final, 17.90);
    assertQuaseIgual(c1.margem_real_final, 0.361, 0.002);
    assert.strictEqual(c1.sequencia_quedas, 0);

    // Ciclo 2: custo R$ 11,50 (+15%) -> R$ 20,25 (~35,2%)
    const c2 = ciclo(11.50);
    assert.strictEqual(c2.decisao, 'ALTA');
    assert.strictEqual(c2.preco_final, 20.25);
    assertQuaseIgual(c2.margem_real_final, 0.352, 0.002);
    assert.strictEqual(c2.novo_custo_ref, 11.50);

    // Ciclo 3: custo R$ 9,20 (1ª queda -20%) -> mantém R$ 20,25 (~46,6%)
    const c3 = ciclo(9.20);
    assert.strictEqual(c3.decisao, 'QUEDA_PRIMEIRA');
    assert.strictEqual(c3.preco_final, 20.25);
    assert.strictEqual(c3.novo_custo_ref, 11.50);
    assert.strictEqual(c3.sequencia_quedas, 1);
    assertQuaseIgual(c3.margem_real_final, 0.466, 0.002);

    // Ciclo 4: custo R$ 9,00 (2ª queda, novo_custo_ref = 10,25) -> R$ 18,00 (~42,0%)
    const c4 = ciclo(9.00);
    assert.strictEqual(c4.decisao, 'QUEDA_REPETIDA');
    assert.strictEqual(c4.novo_custo_ref, 10.25);
    assert.strictEqual(c4.preco_final, 18.00);
    assertQuaseIgual(c4.margem_real_final, 0.42, 0.002);

    // Ciclo 5: custo R$ 10,80 (+20%) -> R$ 19,00 (~35,2%)
    const c5 = ciclo(10.80);
    assert.strictEqual(c5.decisao, 'ALTA');
    assert.strictEqual(c5.preco_final, 19.00);
    assert.strictEqual(c5.novo_custo_ref, 10.80);
    assert.strictEqual(c5.sequencia_quedas, 0);
    assertQuaseIgual(c5.margem_real_final, 0.352, 0.002);
  });

  it('não há erosão de margem nem drift de arredondamento ao fim dos 5 ciclos', () => {
    let custoRef = 10.00;
    let sequencia = 0;
    let ultimo = null;
    for (const custo of [10.00, 11.50, 9.20, 9.00, 10.80]) {
      ultimo = calcularPrecoAssimetrico({
        custoReposicao: custo,
        custoReferenciaAtual: custoRef,
        sequenciaQuedas: sequencia,
        curvaAbc: 'B',
        margemAlvo: MARGEM_ALVO_B,
        margemMinima: MARGEM_MINIMA_B,
        taxasVariaveis: TAXAS
      });
      custoRef = ultimo.novo_custo_ref;
      sequencia = ultimo.sequencia_quedas;
    }
    // Margem real final (~35,2%) continua acima da mínima (28%).
    assert.ok(ultimo.margem_real_final > MARGEM_MINIMA_B);
    // Preço final sempre termina em .00, .25, .50 ou .90.
    const centavos = Math.round((ultimo.preco_final * 100) % 100);
    assert.ok([0, 25, 50, 90].includes(centavos), `centavos ${centavos} fora do degrau`);
  });
});

describe('calcularPrecoAssimetrico — banda neutra e bordas dos limites', () => {
  it('variação de +2% (banda neutra) mantém o preço e zera a sequência', () => {
    const r = calcularPrecoAssimetrico({
      custoReposicao: 10.20,
      custoReferenciaAtual: 10.00,
      sequenciaQuedas: 1,
      curvaAbc: 'B',
      margemAlvo: MARGEM_ALVO_B,
      margemMinima: MARGEM_MINIMA_B,
      taxasVariaveis: TAXAS
    });
    assert.strictEqual(r.decisao, 'NEUTRA');
    assert.strictEqual(r.sequencia_quedas, 0);
    assert.strictEqual(r.preco_final, 17.90);
  });

  it('variação de -5% (banda neutra) mantém o preço e preserva a sequência', () => {
    const r = calcularPrecoAssimetrico({
      custoReposicao: 9.50,
      custoReferenciaAtual: 10.00,
      sequenciaQuedas: 1,
      curvaAbc: 'B',
      margemAlvo: MARGEM_ALVO_B,
      margemMinima: MARGEM_MINIMA_B,
      taxasVariaveis: TAXAS
    });
    assert.strictEqual(r.decisao, 'NEUTRA');
    assert.strictEqual(r.sequencia_quedas, 1);
    assert.strictEqual(r.preco_final, 17.90);
  });

  it('exatamente +3% é banda neutra (só acima de 3% repassa)', () => {
    const r = calcularPrecoAssimetrico({
      custoReposicao: 10.30,
      custoReferenciaAtual: 10.00,
      sequenciaQuedas: 0,
      curvaAbc: 'B',
      margemAlvo: MARGEM_ALVO_B,
      margemMinima: MARGEM_MINIMA_B,
      taxasVariaveis: TAXAS
    });
    assert.strictEqual(r.decisao, 'NEUTRA');
    assert.strictEqual(r.novo_custo_ref, 10.00);
  });

  it('exatamente -8% é banda neutra (só acima de 8% de queda conta)', () => {
    const r = calcularPrecoAssimetrico({
      custoReposicao: 9.20,
      custoReferenciaAtual: 10.00,
      sequenciaQuedas: 0,
      curvaAbc: 'B',
      margemAlvo: MARGEM_ALVO_B,
      margemMinima: MARGEM_MINIMA_B,
      taxasVariaveis: TAXAS
    });
    assert.strictEqual(r.decisao, 'NEUTRA');
    assert.strictEqual(r.sequencia_quedas, 0);
  });

  it('produto novo: referência inicial igual ao custo de reposição', () => {
    const r = calcularPrecoAssimetrico({
      custoReposicao: 10.00,
      custoReferenciaAtual: 0,
      curvaAbc: 'B',
      margemAlvo: MARGEM_ALVO_B,
      margemMinima: MARGEM_MINIMA_B,
      taxasVariaveis: TAXAS
    });
    assert.strictEqual(r.decisao, 'NOVO_PRODUTO');
    assert.strictEqual(r.novo_custo_ref, 10.00);
    assert.strictEqual(r.preco_final, 17.90);
  });

  it('retorno contém todos os campos obrigatórios', () => {
    const r = calcularPrecoAssimetrico({
      custoReposicao: 10.00,
      custoReferenciaAtual: 10.00,
      curvaAbc: 'B',
      margemAlvo: MARGEM_ALVO_B,
      margemMinima: MARGEM_MINIMA_B,
      taxasVariaveis: TAXAS
    });
    for (const campo of [
      'preco_final', 'preco_bruto', 'novo_custo_ref', 'sequencia_quedas',
      'custo_medio_ponderado', 'margem_real_final', 'motivo_decisao', 'alertas'
    ]) {
      assert.ok(campo in r, `campo ausente: ${campo}`);
    }
    assertQuaseIgual(r.preco_bruto, 10.00 / (1 - (MARGEM_ALVO_B + TAXAS)));
    assert.strictEqual(r.custo_medio_ponderado, 10.00);
  });
});

describe('calcularPrecoAssimetrico — erros de validação', () => {
  it('custo de reposição inválido gera erro claro', () => {
    assert.throws(
      () => calcularPrecoAssimetrico({ custoReposicao: 0, custoReferenciaAtual: 10 }),
      /custoReposicao inválido/
    );
  });

  it('margem alvo + taxas >= 100% gera erro de divisor', () => {
    assert.throws(
      () => calcularPrecoAssimetrico({
        custoReposicao: 10, custoReferenciaAtual: 10, curvaAbc: 'B',
        margemAlvo: 0.95, margemMinima: 0.28, taxasVariaveis: 0.08
      }),
      /divisor alvo inválido/
    );
  });

  it('margem mínima + taxas >= 100% gera erro de divisor', () => {
    assert.throws(
      () => calcularPrecoAssimetrico({
        custoReposicao: 10, custoReferenciaAtual: 10, curvaAbc: 'B',
        margemAlvo: 0.35, margemMinima: 0.95, taxasVariaveis: 0.08
      }),
      /divisor mínimo inválido/
    );
  });
});

describe('calcularPrecoAssimetrico — travas de piso e teto', () => {
  it('trava de piso: preço final não fica abaixo do piso de margem mínima', () => {
    const r = calcularPrecoAssimetrico({
      custoReposicao: 10.00,
      custoReferenciaAtual: 10.00,
      curvaAbc: 'B',
      margemAlvo: 0.35,
      margemMinima: 0.60,
      taxasVariaveis: 0.08
    });
    // Piso bruto 10 / (1 - 0,68) = 31,25; sugerido 17,90 -> final é o piso.
    assert.strictEqual(r.preco_final, 31.25);
    assert.ok(r.alertas.some((a) => a.includes('piso de margem mínima')));
  });

  it('trava de teto sem degrau: limita ao valor exato do teto', () => {
    const r = calcularPrecoAssimetrico({
      custoReposicao: 10.00,
      custoReferenciaAtual: 10.00,
      curvaAbc: 'B',
      margemAlvo: MARGEM_ALVO_B,
      margemMinima: MARGEM_MINIMA_B,
      taxasVariaveis: TAXAS,
      tetoPreco: 15.00
    });
    assert.strictEqual(r.preco_final, 15.00);
    assert.ok(r.alertas.includes('Margem comprimida pelo teto de mercado/PMC.'));
  });

  it('trava de teto com degrau: limita ao maior degrau <= teto', () => {
    const r = calcularPrecoAssimetrico({
      custoReposicao: 10.00,
      custoReferenciaAtual: 10.00,
      curvaAbc: 'B',
      margemAlvo: MARGEM_ALVO_B,
      margemMinima: MARGEM_MINIMA_B,
      taxasVariaveis: TAXAS,
      tetoPreco: 17.80,
      respeitarDegrauNoTeto: true
    });
    assert.strictEqual(r.preco_final, 17.50);
    assert.ok(r.alertas.includes('Margem comprimida pelo teto de mercado/PMC.'));
  });

  it('teto acima do preço sugerido não limita nada', () => {
    const r = calcularPrecoAssimetrico({
      custoReposicao: 10.00,
      custoReferenciaAtual: 10.00,
      curvaAbc: 'B',
      margemAlvo: MARGEM_ALVO_B,
      margemMinima: MARGEM_MINIMA_B,
      taxasVariaveis: TAXAS,
      tetoPreco: 25.00
    });
    assert.strictEqual(r.preco_final, 17.90);
    assert.strictEqual(r.alertas.length, 0);
  });
});

describe('custoMedioPonderado — média móvel ponderada do histórico', () => {
  it('pondera por quantidade e usa só as entradas válidas', () => {
    assertQuaseIgual(custoMedioPonderado([
      { quantidade: 10, custo_unitario_liquido: 10 },
      { quantidade: 30, custo_unitario_liquido: 9 }
    ], 10), 9.25);
    assert.strictEqual(custoMedioPonderado([], 10), 10);
    assert.strictEqual(custoMedioPonderado(null, 7.5), 7.5);
  });
});

describe('persistência em SQLite (DB in-memory)', () => {
  it('sem better-sqlite3, estes testes são pulados', (t) => {
    if (!Database) t.skip('better-sqlite3 não resolvido neste ambiente (procure em backend/node_modules).');
  });

  it('avaliarPreco cria o estado e processarNovaCompra encadeia quedas', { skip: !Database }, () => {
    const db = new Database(':memory:');
    try {
      const margens = obterMargensAbc(db);
      assert.strictEqual(margens.alvo.B, 0.35);
      assert.strictEqual(margens.minima.C, 0.40);

      // 1ª avaliação: produto novo, custo 10 -> 17,90 (curva B).
      const a1 = avaliarPreco(db, {
        produtoId: 'P1', nome: 'Produto Teste', curvaAbc: 'B',
        custoReposicao: 10.00, taxasVariaveis: TAXAS
      });
      assert.strictEqual(a1.preco_final, 17.90);
      assert.strictEqual(a1.decisao, 'NOVO_PRODUTO');

      // Compra com custo 11,50 (+15%): repasse imediato -> 20,25.
      const a2 = processarNovaCompra(db, {
        produtoId: 'P1', nome: 'Produto Teste', curvaAbc: 'B',
        quantidade: 10, custoUnitarioLiquido: 11.50, taxasVariaveis: TAXAS
      });
      assert.strictEqual(a2.preco_final, 20.25);
      assert.strictEqual(a2.decisao, 'ALTA');

      // Compra com custo 9,20 (1ª queda): preço mantido, sequência = 1 persistida.
      const a3 = processarNovaCompra(db, {
        produtoId: 'P1', nome: 'Produto Teste', curvaAbc: 'B',
        quantidade: 5, custoUnitarioLiquido: 9.20, taxasVariaveis: TAXAS
      });
      assert.strictEqual(a3.preco_final, 20.25);
      assert.strictEqual(a3.sequencia_quedas, 1);

      const estado = carregarEstadoProduto(db, 'P1');
      assert.strictEqual(estado.sequencia_quedas, 1);
      assert.strictEqual(estado.custo_referencia_atual, 11.50);
      assert.strictEqual(estado.historico_compras.length, 2);
      assertQuaseIgual(a3.custo_medio_ponderado, (10 * 11.50 + 5 * 9.20) / 15);

      // 2ª queda (custo 9,00): repasse de 50% -> 18,00, sequência = 2.
      const a4 = processarNovaCompra(db, {
        produtoId: 'P1', nome: 'Produto Teste', curvaAbc: 'B',
        quantidade: 5, custoUnitarioLiquido: 9.00, taxasVariaveis: TAXAS
      });
      assert.strictEqual(a4.preco_final, 18.00);
      assert.strictEqual(a4.sequencia_quedas, 2);
      assert.strictEqual(carregarEstadoProduto(db, 'P1').sequencia_quedas, 2);
    } finally {
      db.close();
    }
  });

  it('histórico guarda no máximo as últimas 5 compras', { skip: !Database }, () => {
    const db = new Database(':memory:');
    try {
      for (let i = 1; i <= 7; i++) {
        processarNovaCompra(db, {
          produtoId: 'P2', nome: 'Produto H', curvaAbc: 'C',
          quantidade: 1, custoUnitarioLiquido: 10 + i, taxasVariaveis: TAXAS
        });
      }
      const estado = carregarEstadoProduto(db, 'P2');
      assert.strictEqual(estado.historico_compras.length, 5);
      assert.strictEqual(estado.historico_compras[4].custo_unitario_liquido, 17);
    } finally {
      db.close();
    }
  });
});
