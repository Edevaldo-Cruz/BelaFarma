/**
 * tests/pdv-estoque-negativo.test.js
 *
 * Pedido do Edevaldo (22/12/2026): o PDV precisa registrar mercadoria
 * mesmo com estoque zerado/negativo (estoque fantasma conhecido).
 * O bloqueio estava no clique do autocomplete da barra principal e na
 * tabela de busca F1/equivalentes (linha, Enter e botão "+ Incluir"
 * substituído por "Marcar Falta"). Bipagem e finalização já não
 * bloqueavam: addItemToCart não valida estoque e o backend
 * (registrarVenda) dá baixa incondicional, sem checar saldo.
 *
 * Teste offline de regressão sobre o código-fonte (sem banco real,
 * sem rede): garante que nenhum caminho de registro volte a barrar
 * item por estoque <= 0 e que o aviso continua não-bloqueante (toast).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pdv = readFileSync(new URL('../components/erp/BelinhaPDV.tsx', import.meta.url), 'utf8');
const posService = readFileSync(new URL('../backend/modules/erp/erp-pos.service.js', import.meta.url), 'utf8');

describe('PDV registra item com estoque zerado/negativo', () => {
  it('nenhum clique/Enter de registro retorna cedo por estoque <= 0', () => {
    assert.ok(!pdv.includes('if (Number(prod.stock_qty) <= 0) return;'));
    assert.ok(!pdv.includes("e.key !== 'Enter' || Number(prod.stock_qty) <= 0"));
  });

  it('autocomplete oferece incluir mesmo sem estoque', () => {
    assert.ok(pdv.includes("'Sem estoque • Clique para Incluir'"));
  });

  it('busca F1 mantém "+ Incluir" e "Marcar Falta" como ação extra', () => {
    assert.ok(pdv.includes('+ Incluir'));
    assert.ok(pdv.includes('{Number(prod.stock_qty) <= 0 && ('));
    assert.ok(pdv.includes('Marcar Falta'));
  });

  it('aviso de estoque é toast não-bloqueante, sem alert()', () => {
    assert.ok(pdv.includes('registrado com estoque ${prod.stock_qty} un'));
    assert.ok(!pdv.includes('alert('));
  });

  it('finalização no backend dá baixa sem validar saldo (pode ficar mais negativo)', () => {
    assert.ok(posService.includes('SET stock_qty = stock_qty - ?'));
    assert.ok(!/stock_qty\s*<=\s*0|estoque insuficiente/i.test(posService));
  });
});
