/**
 * tests/belaped-checkout.test.js
 *
 * Issue #8 — Regressão P0 checkout BelaPed: backend/belaped-checkout.js.
 * Testes isolados, 100% offline (sem rede, sem portais reais, sem robô real:
 * o robô é substituído por uma página falsa que responde de forma controlada).
 *
 * Como rodar só esta suíte:
 *   npm run test:regressao
 *   node --experimental-strip-types --test tests/belaped-checkout.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * Cobertura:
 *  - extrairNumeroPedido (número válido, rejeição de token sem dígito e do
 *    prazo "28DDL", ausência de número -> null, nunca inventado);
 *  - helpers internos (normalizarTexto, extrairDigitos, parseValorBRL,
 *    normalizarItemEsperado, validarResumoPedido com as tolerâncias
 *    documentadas: quantidade zero; preço max(0,5%, R$ 0,05);
 *    total max(1%, R$ 1,00) contra o total recalculado no servidor);
 *  - executarCheckoutRobo com página falsa: sucesso só com as 5 confirmações,
 *    revalidação do resumo antes do clique final, prazo com dígitos e prazo
 *    textual ("à vista"), e garantia de que nenhuma falha retorna número
 *    de pedido inventado (sempre null quando o portal não o informa);
 *  - checagem estática de regressão no fonte: nenhum "PED-" inventado e as
 *    5 confirmações presentes.
 *
 * Nota sobre os helpers internos: eles não são exportados por
 * belaped-checkout.js (só executarCheckoutRobo, salvarScreenshotComprovante
 * e extrairNumeroPedido são). Para testá-los sem alterar o código de
 * produção, o teste carrega o texto exato do arquivo em uma VM e anexa um
 * objeto __internosCheckout com as referências — o fonte em disco não muda.
 * Se um helper for renomeado em produção, o teste falha de forma explícita.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CAMINHO_CHECKOUT = path.join(__dirname, '..', 'backend', 'belaped-checkout.js');

const checkout = require('../backend/belaped-checkout.js');
const { executarCheckoutRobo, salvarScreenshotComprovante, extrairNumeroPedido } = checkout;

/** Carrega o fonte exato de belaped-checkout.js numa VM e reexporta os internos. */
function carregarInternosCheckout() {
  const fonte = fs.readFileSync(CAMINHO_CHECKOUT, 'utf8');
  const shim = '\n;module.exports.__internosCheckout = { normalizarTexto, extrairDigitos, parseValorBRL, normalizarItemEsperado, validarResumoPedido, MARCADORES_SUCESSO };';
  const sandbox = {
    require,
    module: { exports: {} },
    exports: {},
    console,
    process,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  };
  sandbox.exports = sandbox.module.exports;
  vm.createContext(sandbox);
  vm.runInContext(fonte + shim, sandbox, { filename: 'belaped-checkout.js' });
  return sandbox.module.exports.__internosCheckout;
}

const {
  normalizarTexto,
  extrairDigitos,
  parseValorBRL,
  normalizarItemEsperado,
  validarResumoPedido,
  MARCADORES_SUCESSO
} = carregarInternosCheckout();

describe('regressão estática no fonte de belaped-checkout.js', () => {
  const fonte = fs.readFileSync(CAMINHO_CHECKOUT, 'utf8');

  it('nunca inventa número de pedido (nenhum "PED-" no fonte)', () => {
    assert.ok(!/PED-/.test(fonte), 'o fonte não pode conter fallback PED-<portal>-<timestamp>');
    assert.ok(!/PED-\$\{/.test(fonte));
    assert.ok(fonte.includes('NUNCA é inventado'), 'o comentário de segurança deve permanecer');
  });

  it('as 5 confirmações de sucesso estão presentes', () => {
    for (const falha of [
      'botao-final-nao-clicado',
      'url-inalterada',
      'marcador-sucesso-ausente',
      'numero-pedido-nao-detectado',
      'comprovante-nao-salvo'
    ]) {
      assert.ok(fonte.includes(falha), `confirmação ausente no fonte: ${falha}`);
    }
  });

  it('a lista de marcadores de sucesso está presente', () => {
    assert.ok(Array.isArray(MARCADORES_SUCESSO));
    assert.ok(MARCADORES_SUCESSO.includes('pedido realizado'));
    assert.ok(MARCADORES_SUCESSO.includes('obrigado'));
  });
});

describe('extrairNumeroPedido — número real ou null, nunca inventado', () => {
  it('extrai o número após "Pedido nº"', () => {
    assert.strictEqual(extrairNumeroPedido('Pedido realizado! Pedido nº 45210. Obrigado.', '28 DDL'), '45210');
  });

  it('extrai número com letras e traço', () => {
    assert.strictEqual(extrairNumeroPedido('Número do pedido: ABC-1234', '28 DDL'), 'ABC-1234');
  });

  it('sem número no texto retorna null', () => {
    assert.strictEqual(extrairNumeroPedido('pedido realizado com sucesso', '28 DDL'), null);
    assert.strictEqual(extrairNumeroPedido('obrigado pela compra', '28 DDL'), null);
    assert.strictEqual(extrairNumeroPedido('', '28 DDL'), null);
    assert.strictEqual(extrairNumeroPedido(null, '28 DDL'), null);
  });

  it('token sem dígito nunca vira número ("realizado", "pedido")', () => {
    assert.strictEqual(extrairNumeroPedido('Pedido realizado', '28 DDL'), null);
    assert.strictEqual(extrairNumeroPedido('Pedido XYZ confirmado', '28 DDL'), null);
  });

  it('rejeita token que é apenas o prazo pedido ("28DDL")', () => {
    assert.strictEqual(extrairNumeroPedido('Pedido 28DDL confirmado', '28 DDL'), null);
    assert.strictEqual(extrairNumeroPedido('Pedido 28 confirmado', '28 DDL'), null);
  });
});

describe('normalizarTexto / extrairDigitos / parseValorBRL', () => {
  it('normalizarTexto: minúsculas, sem acento, espaços únicos', () => {
    assert.strictEqual(normalizarTexto('À Vista  28 DDL'), 'a vista 28 ddl');
    assert.strictEqual(normalizarTexto('  Boleto   Bancário '), 'boleto bancario');
    assert.strictEqual(normalizarTexto(null), '');
  });

  it('extrairDigitos: só os dígitos', () => {
    assert.strictEqual(extrairDigitos('28 DDL'), '28');
    assert.strictEqual(extrairDigitos('7/14/21'), '71421');
    assert.strictEqual(extrairDigitos('à vista'), '');
    assert.strictEqual(extrairDigitos(null), '');
  });

  it('parseValorBRL: formato brasileiro e internacional', () => {
    assert.strictEqual(parseValorBRL('R$ 1.234,56'), 1234.56);
    assert.strictEqual(parseValorBRL('1234,56'), 1234.56);
    assert.strictEqual(parseValorBRL('28.90'), 28.9);
    assert.strictEqual(parseValorBRL('R$ 10,00'), 10);
    assert.strictEqual(parseValorBRL('-15,00'), -15);
    assert.ok(Number.isNaN(parseValorBRL('sem valor')));
    assert.ok(Number.isNaN(parseValorBRL(null)));
  });
});

describe('normalizarItemEsperado — aliases e ausência de preço', () => {
  it('normaliza com aliases e mantém EAN só com dígitos', () => {
    const item = normalizarItemEsperado({ codigoEan: '7891-2345-6789-0', nome: 'Dipirona', qtd: 2, valorUnitario: 10 });
    assert.strictEqual(item.ean, '7891234567890');
    assert.strictEqual(item.descricao, 'Dipirona');
    assert.strictEqual(item.descricaoNorm, 'dipirona');
    assert.strictEqual(item.quantidade, 2);
    assert.strictEqual(item.preco, 10);
  });

  it('quantidade padrão é 1 quando ausente', () => {
    assert.strictEqual(normalizarItemEsperado({ ean: '12345678', descricao: 'X', preco: 1 }).quantidade, 1);
  });

  it('preço ausente vira null (checagem de preço pulada, não aborta)', () => {
    assert.strictEqual(normalizarItemEsperado({ ean: '12345678', descricao: 'X', quantidade: 1 }).preco, null);
  });

  it('retorna null sem descrição e sem EAN', () => {
    assert.strictEqual(normalizarItemEsperado({ quantidade: 1, preco: 1 }), null);
    assert.strictEqual(normalizarItemEsperado(null), null);
  });
});

describe('validarResumoPedido — tolerâncias contra o total recalculado', () => {
  const itens = [
    { ean: '7891234567890', descricao: 'Dipirona 500mg', descricaoNorm: 'dipirona 500mg', quantidade: 2, preco: 10 },
    { ean: '7890000000001', descricao: 'Paracetamol 750mg', descricaoNorm: 'paracetamol 750mg', quantidade: 1, preco: 5.5 }
  ];
  // Total recalculado: 2x10 + 1x5,50 = R$ 25,50.
  const resumoOk = {
    linhas: [
      { descricao: 'Dipirona 500mg', descricaoNorm: 'dipirona 500mg', ean: '7891234567890', quantidade: 2, precoUnitario: 10, subtotal: 20 },
      { descricao: 'Paracetamol 750mg', descricaoNorm: 'paracetamol 750mg', ean: '7890000000001', quantidade: 1, precoUnitario: 5.5, subtotal: 5.5 }
    ],
    total: 25.5
  };
  const comResumo = (linhas, total) => ({ linhas, total });

  it('resumo correto valida e devolve o total recalculado', () => {
    const r = validarResumoPedido(itens, resumoOk);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.totalRecalculado, 25.5);
  });

  it('sem linhas no resumo falha fechado (resumo-nao-lido)', () => {
    assert.strictEqual(validarResumoPedido(itens, comResumo([], 25.5)).motivo, 'resumo-nao-lido');
    assert.strictEqual(validarResumoPedido(itens, null).motivo, 'resumo-nao-lido');
  });

  it('item ausente no resumo falha', () => {
    const r = validarResumoPedido(itens, comResumo([resumoOk.linhas[0]], 20));
    assert.strictEqual(r.ok, false);
    assert.match(r.motivo, /item-ausente: Paracetamol/);
  });

  it('quantidade divergente falha (tolerância zero)', () => {
    const linhas = [{ ...resumoOk.linhas[0], quantidade: 3 }, resumoOk.linhas[1]];
    const r = validarResumoPedido(itens, comResumo(linhas, 35.5));
    assert.strictEqual(r.ok, false);
    assert.match(r.motivo, /quantidade-divergente/);
  });

  it('preço dentro de max(0,5%, R$ 0,05) passa; acima falha', () => {
    // 10,04 está dentro (diferença R$ 0,04 < R$ 0,05); 10,06 está fora.
    const dentro = [{ ...resumoOk.linhas[0], precoUnitario: 10.04 }, resumoOk.linhas[1]];
    assert.strictEqual(validarResumoPedido(itens, comResumo(dentro, 25.58)).ok, true);
    const fora = [{ ...resumoOk.linhas[0], precoUnitario: 10.06 }, resumoOk.linhas[1]];
    const r = validarResumoPedido(itens, comResumo(fora, 25.62));
    assert.strictEqual(r.ok, false);
    assert.match(r.motivo, /preco-divergente/);
  });

  it('preço: tolerância percentual vale para preço alto (R$ 100,00 ± R$ 0,50)', () => {
    const itemCaro = [{ ean: '7891234567890', descricao: 'Caro', descricaoNorm: 'caro', quantidade: 1, preco: 100 }];
    const dentro = [{ descricao: 'Caro', descricaoNorm: 'caro', ean: '7891234567890', quantidade: 1, precoUnitario: 100.5, subtotal: 100.5 }];
    assert.strictEqual(validarResumoPedido(itemCaro, comResumo(dentro, 100.5)).ok, true);
    const fora = [{ descricao: 'Caro', descricaoNorm: 'caro', ean: '7891234567890', quantidade: 1, precoUnitario: 100.51, subtotal: 100.51 }];
    assert.match(validarResumoPedido(itemCaro, comResumo(fora, 100.51)).motivo, /preco-divergente/);
  });

  it('total dentro de max(1%, R$ 1,00) passa; acima falha', () => {
    const dentro = { ...resumoOk, total: 26.4 }; // diferença R$ 0,90
    assert.strictEqual(validarResumoPedido(itens, dentro).ok, true);
    const fora = { ...resumoOk, total: 26.51 }; // diferença R$ 1,01
    const r = validarResumoPedido(itens, fora);
    assert.strictEqual(r.ok, false);
    assert.match(r.motivo, /total-divergente/);
  });

  it('total: tolerância percentual vale para total alto (R$ 1.000,00 ± R$ 10,00)', () => {
    const itemCaro = [{ ean: '7891234567890', descricao: 'Caro', descricaoNorm: 'caro', quantidade: 10, preco: 100 }];
    const linhas = [{ descricao: 'Caro', descricaoNorm: 'caro', ean: '7891234567890', quantidade: 10, precoUnitario: 100, subtotal: 1000 }];
    assert.strictEqual(validarResumoPedido(itemCaro, comResumo(linhas, 1009)).ok, true);
    assert.match(validarResumoPedido(itemCaro, comResumo(linhas, 1010.01)).motivo, /total-divergente/);
  });

  it('item sem preço não é validado por preço (passa com o resto correto)', () => {
    const itensSemPreco = [{ ean: '7891234567890', descricao: 'Dipirona 500mg', descricaoNorm: 'dipirona 500mg', quantidade: 2, preco: null }];
    const linhas = [{ descricao: 'Dipirona 500mg', descricaoNorm: 'dipirona 500mg', ean: '7891234567890', quantidade: 2, precoUnitario: 99.99, subtotal: 199.98 }];
    assert.strictEqual(validarResumoPedido(itensSemPreco, comResumo(linhas, 199.98)).ok, true);
  });

  it('casa por EAN quando a descrição difere, e por descrição quando não há EAN', () => {
    const linhasEan = [{ descricao: 'Outro nome', descricaoNorm: 'outro nome', ean: '7891234567890', quantidade: 2, precoUnitario: 10, subtotal: 20 }, resumoOk.linhas[1]];
    assert.strictEqual(validarResumoPedido(itens, comResumo(linhasEan, 25.5)).ok, true);
    const linhasDesc = [{ descricao: 'Dipirona 500mg', descricaoNorm: 'dipirona 500mg', ean: null, quantidade: 2, precoUnitario: 10, subtotal: 20 }, resumoOk.linhas[1]];
    assert.strictEqual(validarResumoPedido(itens, comResumo(linhasDesc, 25.5)).ok, true);
  });

  it('total ausente no resumo não bloqueia (só itens são validados)', () => {
    assert.strictEqual(validarResumoPedido(itens, comResumo(resumoOk.linhas, null)).ok, true);
  });

  it('sem itens esperados exige total maior que zero', () => {
    assert.strictEqual(validarResumoPedido([], comResumo(resumoOk.linhas, 10)).ok, true);
    assert.match(validarResumoPedido([], comResumo(resumoOk.linhas, 0)).motivo, /total-invalido/);
  });
});

describe('salvarScreenshotComprovante — comprovante real ou null', () => {
  it('salva o buffer e devolve a URL pública', async () => {
    const cwdOriginal = process.cwd();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'belaped-checkout-comprovante-'));
    try {
      process.chdir(tmp);
      const url = salvarScreenshotComprovante(Buffer.from('png-falso'), 'DPC', 'teste123');
      assert.match(url, /^\/comprovantes\/comprovante-dpc-teste123-.*\.png$/);
      assert.ok(fs.existsSync(path.join(tmp, 'public', 'comprovantes', path.basename(url))));
    } finally {
      process.chdir(cwdOriginal);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ─── executarCheckoutRobo com página falsa ────────────────────────────────────

const ITENS_OPCOES = [
  { ean: '7891234567890', descricao: 'Dipirona 500mg', quantidade: 2, preco: 10 },
  { ean: '7890000000001', descricao: 'Paracetamol 750mg', quantidade: 1, preco: 5.5 }
];

const RESUMO_OK = {
  linhas: [
    { descricao: 'Dipirona 500mg', descricaoNorm: 'dipirona 500mg', ean: '7891234567890', quantidade: 2, precoUnitario: 10, subtotal: 20 },
    { descricao: 'Paracetamol 750mg', descricaoNorm: 'paracetamol 750mg', ean: '7890000000001', quantidade: 1, precoUnitario: 5.5, subtotal: 5.5 }
  ],
  total: 25.5
};

const TEXTO_CONFIRMACAO_OK = 'Pedido realizado com sucesso! Pedido nº 45210. Obrigado pela preferência.';

/**
 * Página falsa: responde de forma controlada a cada evaluate do checkout,
 * distinguindo as chamadas pelo conteúdo da função avaliada.
 */
function criarPaginaFalsa(config = {}) {
  const {
    condicaoDetectada = 'Boleto 28 DDL',
    casouOpcao = true,
    resumo = RESUMO_OK,
    textoConfirmacao = TEXTO_CONFIRMACAO_OK,
    urlConfirmacao = 'https://portal.exemplo/pedido-confirmado',
    clicouFinal = true
  } = config;
  return {
    url: () => 'https://portal.exemplo/carrinho',
    bringToFront: async () => {},
    waitForFunction: async () => true,
    screenshot: async () => Buffer.from('png-falso'),
    evaluate: async (fn) => {
      const fonte = Function.prototype.toString.call(fn);
      if (fonte.includes('casaPrazo')) {
        return { selecionouBoleto: true, condicaoDetectada, casouOpcao };
      }
      if (fonte.includes('carrinho-linha')) return resumo;
      if (fonte.includes('btnFinal')) return { clicou: clicouFinal, textoBotao: 'Finalizar pedido' };
      if (fonte.includes('corpoTexto')) return { urlAtual: urlConfirmacao, textoCompleto: textoConfirmacao };
      return undefined;
    }
  };
}

/** Roda o checkout com a página falsa dentro de um diretório temporário (comprovantes). */
async function rodarCheckout(config = {}, opcoes = {}) {
  const cwdOriginal = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'belaped-checkout-teste-'));
  try {
    process.chdir(tmp);
    const robot = { page: criarPaginaFalsa(config) };
    return await executarCheckoutRobo('DPC', robot, {
      prazoEscolhido: '28 DDL',
      valorTotal: 9999.99, // total do cliente propositalmente errado: nunca é usado
      itens: ITENS_OPCOES,
      semResumo: false,
      ...opcoes
    });
  } finally {
    process.chdir(cwdOriginal);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('executarCheckoutRobo — 5 confirmações e revalidação (página falsa)', () => {
  it('sucesso só com as 5 confirmações; total do cliente errado não atrapalha', async () => {
    const r = await rodarCheckout();
    assert.strictEqual(r.sucesso, true);
    assert.strictEqual(r.numeroPedido, '45210');
    assert.strictEqual(r.requerConfirmacaoManual, undefined);
    assert.ok(r.comprovanteUrl);
    assert.strictEqual(r.condicaoDetectada, 'Boleto 28 DDL');
  });

  it('quantidade divergente no resumo aborta antes do clique final', async () => {
    const resumo = {
      linhas: [{ ...RESUMO_OK.linhas[0], quantidade: 3 }, RESUMO_OK.linhas[1]],
      total: 35.5
    };
    const r = await rodarCheckout({ resumo });
    assert.strictEqual(r.sucesso, false);
    assert.strictEqual(r.requerConfirmacaoManual, true);
    assert.match(r.motivo, /quantidade-divergente/);
    assert.strictEqual(r.numeroPedido, null);
  });

  it('preço divergente no resumo aborta', async () => {
    const resumo = {
      linhas: [{ ...RESUMO_OK.linhas[0], precoUnitario: 10.5 }, RESUMO_OK.linhas[1]],
      total: 26.5
    };
    const r = await rodarCheckout({ resumo });
    assert.strictEqual(r.sucesso, false);
    assert.match(r.motivo, /preco-divergente/);
    assert.strictEqual(r.numeroPedido, null);
  });

  it('total divergente no resumo aborta', async () => {
    const resumo = { ...RESUMO_OK, total: 30 };
    const r = await rodarCheckout({ resumo });
    assert.strictEqual(r.sucesso, false);
    assert.match(r.motivo, /total-divergente/);
    assert.strictEqual(r.numeroPedido, null);
  });

  it('resumo vazio falha fechado, salvo portal declarado semResumo', async () => {
    const r = await rodarCheckout({ resumo: { linhas: [], total: null } });
    assert.strictEqual(r.sucesso, false);
    assert.match(r.motivo, /resumo-nao-lido/);

    const r2 = await rodarCheckout({ resumo: { linhas: [], total: null } }, { semResumo: true });
    assert.strictEqual(r2.sucesso, true);
    assert.strictEqual(r2.numeroPedido, '45210');
  });

  it('prazo textual "à vista" casa com a condição lida "À vista"', async () => {
    const r = await rodarCheckout(
      { condicaoDetectada: 'À vista' },
      { prazoEscolhido: 'à vista' }
    );
    assert.strictEqual(r.sucesso, true);
    assert.strictEqual(r.numeroPedido, '45210');
  });

  it('prazo textual "à vista" diverge quando o portal devolve outro prazo', async () => {
    const r = await rodarCheckout(
      { condicaoDetectada: 'Boleto 28 DDL' },
      { prazoEscolhido: 'à vista' }
    );
    assert.strictEqual(r.sucesso, false);
    assert.match(r.motivo, /condicao-prazo-divergente/);
    assert.strictEqual(r.numeroPedido, null);
  });

  it('prazo com dígitos diverge quando os dígitos não batem', async () => {
    const r = await rodarCheckout({ condicaoDetectada: 'Boleto 7 DDL' });
    assert.strictEqual(r.sucesso, false);
    assert.match(r.motivo, /condicao-prazo-divergente/);
    assert.strictEqual(r.numeroPedido, null);
  });

  it('prazo vazio nunca casa (termo vazio não é match)', async () => {
    const r = await rodarCheckout(
      { condicaoDetectada: 'À vista' },
      { prazoEscolhido: '' }
    );
    assert.strictEqual(r.sucesso, false);
    assert.match(r.motivo, /condicao-prazo-divergente/);
  });

  it('sem marcador de sucesso a confirmação é incompleta', async () => {
    const r = await rodarCheckout({ textoConfirmacao: 'Pedido nº 45210. Aguardando processamento.' });
    assert.strictEqual(r.sucesso, false);
    assert.match(r.motivo, /confirmacao-incompleta: marcador-sucesso-ausente/);
  });

  it('sem número detectado a confirmação é incompleta e o número fica null', async () => {
    const r = await rodarCheckout({ textoConfirmacao: 'Pedido realizado com sucesso! Obrigado pela preferência.' });
    assert.strictEqual(r.sucesso, false);
    assert.match(r.motivo, /numero-pedido-nao-detectado/);
    assert.strictEqual(r.numeroPedido, null);
  });

  it('botão final não clicado impede o sucesso', async () => {
    const r = await rodarCheckout({ clicouFinal: false });
    assert.strictEqual(r.sucesso, false);
    assert.match(r.motivo, /botao-final-nao-clicado/);
    // O número foi detectado no portal e é mantido para a conferência
    // manual — não é inventado, é o que o portal informou.
    assert.strictEqual(r.numeroPedido, '45210');
  });
});
