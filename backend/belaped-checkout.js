/**
 * backend/belaped-checkout.js
 * Módulo de Checkout Automatizado e Compra Direta nos Portais B2B do BelaPed
 *
 * Regras:
 * 1. Navega até o carrinho e tela de checkout da distribuidora
 * 2. Seleciona a forma de pagamento "Boleto" e a condição/prazo solicitada
 *    (prazo com dígitos: só casa a opção cujos dígitos aparecem no texto
 *    dela; prazo sem dígitos — ex.: "à vista", "antecipado", "pix" — casa
 *    por match textual normalizado, sem acento e sem case)
 * 3. Revalida o resumo do pedido na tela de revisão contra opcoes.itens
 *    (itens, quantidades, preços e total recalculado no servidor) ANTES de
 *    submeter — falha fechada se o resumo não puder ser lido
 * 4. Tira screenshot do resumo do pedido
 * 5. Submete o pedido no portal
 * 6. Só retorna sucesso:true se TODAS as confirmações forem verdadeiras:
 *    botão final clicado, URL mudou, marcador de sucesso no texto,
 *    número de pedido válido extraído e screenshot final salvo.
 *    Sem número extraído, o número é null — NUNCA é inventado.
 * 7. Em qualquer falha: sucesso:false + requerConfirmacaoManual:true +
 *    motivo explicando qual checagem falhou. O pedido NÃO é dado como
 *    concluído e precisa de conferência manual no portal.
 * 8. Registra comprovante em public/comprovantes/
 */

const fs = require('fs');
const path = require('path');

/** Marcadores de sucesso aceitos no texto da página pós-submissão. */
const MARCADORES_SUCESSO = [
  'pedido realizado',
  'pedido confirmado',
  'pedido enviado',
  'compra realizada',
  'compra confirmada',
  'obrigado',
  'pedido recebido',
  'seu pedido'
];

/** Normaliza texto para comparação: minúsculas, sem acento, espaços únicos. */
function normalizarTexto(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Só os dígitos de uma string (ex.: "28 DDL" -> "28"). */
function extrairDigitos(s) {
  return String(s || '').replace(/\D/g, '');
}

/**
 * Converte um valor monetário em texto ("R$ 1.234,56", "1234,56", "28.90")
 * para número. Retorna NaN quando não há número parseável.
 */
function parseValorBRL(texto) {
  if (texto == null) return NaN;
  const m = String(texto).match(/-?[\d.,]+/);
  if (!m) return NaN;
  let v = m[0];
  if (v.includes(',')) {
    // Formato brasileiro: ponto = milhar, vírgula = decimal.
    v = v.replace(/\./g, '').replace(',', '.');
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Extrai o número do pedido do texto da página de confirmação.
 *
 * Aperto de segurança: o token capturado só é aceito se contiver ao menos
 * um dígito — assim "pedido realizado" (token "realizado") ou a palavra
 * "pedido" sozinha nunca viram número de pedido. Também rejeita um token
 * que seja apenas o prazo pedido (ex.: "28DDL") e tokens puramente
 * alfabéticos. Percorre todas as ocorrências e devolve a primeira válida.
 * Sem número válido, retorna null (o chamador NUNCA inventa um número).
 */
function extrairNumeroPedido(texto, prazoEscolhido) {
  if (!texto) return null;
  const prazoDigitos = extrairDigitos(prazoEscolhido);
  const re = /(?:pedido|n[ºo°]|n[uú]mero|pedido\s*c[oó]digo|c[oó]digo)\s*[#:]?\s*([A-Za-z0-9][A-Za-z0-9\-_]{3,24})/gi;
  for (const match of texto.matchAll(re)) {
    const token = match[1].trim();
    // Precisa de ao menos um dígito: barra "realizado", "pedido", etc.
    if (!/\d/.test(token)) continue;
    // Rejeita token que seja apenas o prazo pedido (ex.: "28DDL").
    const tokenNorm = token.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
    if (prazoDigitos && tokenNorm === prazoDigitos + 'ddl') continue;
    if (prazoDigitos && tokenNorm === prazoDigitos) continue;
    return token;
  }
  return null;
}

/**
 * Salva o screenshot de comprovante. Retorna a URL pública quando ao menos
 * um dos caminhos foi gravado com sucesso, ou null quando nenhum foi —
 * o chamador usa isso para decidir se o comprovante realmente existe.
 */
function salvarScreenshotComprovante(buffer, portal, idUnico) {
  const nomeArquivo = `comprovante-${portal.toLowerCase()}-${idUnico}-${Date.now()}.png`;
  const caminhos = [
    path.join(process.cwd(), 'public', 'comprovantes', nomeArquivo),
    path.join(process.cwd(), 'backend', 'public', 'comprovantes', nomeArquivo)
  ];

  let salvouAlgum = false;
  for (const cam of caminhos) {
    try {
      const pasta = path.dirname(cam);
      if (!fs.existsSync(pasta)) fs.mkdirSync(pasta, { recursive: true });
      fs.writeFileSync(cam, buffer);
      salvouAlgum = true;
    } catch (e) {
      console.warn(`[Checkout] Erro ao salvar screenshot em ${cam}:`, e.message);
    }
  }

  return salvouAlgum ? `/comprovantes/${nomeArquivo}` : null;
}

/**
 * Aguarda uma condição observável na página (waitForFunction) com timeout.
 * Retorna true se a condição foi atendida, false se expirou/erro — o fluxo
 * segue e a checagem seguinte decide se falha fechado. Não usa sleep fixo.
 */
async function aguardarCondicao(page, fn, args, timeoutMs, descricao) {
  try {
    await page.waitForFunction(fn, { timeout: timeoutMs }, ...(args || []));
    return true;
  } catch (e) {
    console.warn(`[Checkout] Condição não atendida em ${timeoutMs}ms (${descricao}):`, e.message);
    return false;
  }
}

/**
 * Normaliza um item de opcoes.itens para o formato interno.
 * Aceita aliases porque o formato exato do chamador ainda não está
 * documentado (PENDÊNCIA: confirmar com belaped-endpoints.js).
 * Retorna null quando o item não tem descrição/EAN utilizável.
 */
function normalizarItemEsperado(item) {
  if (!item || typeof item !== 'object') return null;
  const ean = item.ean || item.codigoEan || item.codigo || item.codBarras || null;
  const descricao = item.descricao || item.nome || item.produto || item.titulo || null;
  const quantidade = Number(item.quantidade ?? item.qtd ?? item.qty ?? 1);
  const preco = Number(item.preco ?? item.precoUnitario ?? item.valor ?? item.valorUnitario);
  if (!descricao && !ean) return null;
  return {
    ean: ean ? String(ean).replace(/\D/g, '') : null,
    descricao: descricao ? String(descricao) : '',
    descricaoNorm: normalizarTexto(descricao),
    quantidade: Number.isFinite(quantidade) && quantidade > 0 ? quantidade : 1,
    // Preço pode vir ausente: nesse caso a checagem de preço desse item é
    // pulada (com aviso em log) em vez de abortar o checkout.
    preco: Number.isFinite(preco) && preco > 0 ? preco : null
  };
}

/**
 * Lê o resumo do pedido na tela de revisão do portal: linhas de itens
 * (descrição, EAN quando visível, quantidade, preço unitário/subtotal)
 * e o total visível. Heurística genérica por portal (linhas de tabela e
 * blocos de item/produto); cada portal pode expor o resumo de forma
 * diferente — validar por portal (PENDÊNCIA).
 */
async function lerResumoPedido(page) {
  return page.evaluate(() => {
    const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const parseValor = (txt) => {
      if (txt == null) return null;
      const m = String(txt).match(/-?[\d.,]+/);
      if (!m) return null;
      let v = m[0];
      if (v.includes(',')) v = v.replace(/\./g, '').replace(',', '.');
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };

    const linhas = [];
    const vistos = new Set();

    // Candidatos a linha de item: <tr> de tabelas e blocos item/produto.
    const candidatos = Array.from(document.querySelectorAll(
      'table tbody tr, table tr, [class*="item"], [class*="produto"], [class*="product"], [class*="carrinho-linha"], [class*="cart-item"]'
    ));
    for (const el of candidatos) {
      const texto = (el.innerText || '').trim();
      if (!texto || texto.length < 3 || texto.length > 600) continue;
      const chave = norm(texto).slice(0, 120);
      if (vistos.has(chave)) continue;
      vistos.add(chave);

      // Precisa parecer linha de item: tem valor monetário ou quantidade.
      const temValor = /R\$\s*[\d.,]+/.test(texto) || /\d+,\d{2}/.test(texto);
      const qtdMatch = texto.match(/(?:qtd|quantidade|qtde)[\s.:]*(\d+)/i);
      const inputQtd = el.querySelector('input[type="number"], input[name*="qtd" i], input[name*="quant" i]');
      const quantidade = qtdMatch
        ? Number(qtdMatch[1])
        : (inputQtd && inputQtd.value ? Number(inputQtd.value) : null);
      if (!temValor && quantidade == null) continue;

      const valores = Array.from(texto.matchAll(/R\$\s*([\d.,]+)/g)).map(m => parseValor(m[1]));
      const eanMatch = texto.match(/\b(\d{8,14})\b/);
      // Descrição: primeira linha de texto do bloco.
      const descricao = texto.split('\n').map(l => l.trim()).find(l => l.length > 1) || '';
      linhas.push({
        descricao,
        descricaoNorm: norm(descricao),
        ean: eanMatch ? eanMatch[1] : null,
        quantidade,
        // Último valor monetário da linha tende a ser o subtotal; o primeiro,
        // o unitário (quando há dois). Com um só valor, assume-se subtotal.
        precoUnitario: valores.length > 1 ? valores[0] : null,
        subtotal: valores.length > 0 ? valores[valores.length - 1] : null
      });
    }

    // Total visível: elemento cujo texto começa por "total" (não subtotal).
    let total = null;
    const todos = Array.from(document.querySelectorAll('body *'));
    for (const el of todos) {
      if (el.children.length > 0) continue;
      const t = (el.innerText || '').trim();
      if (/^total\b/i.test(t)) {
        const v = parseValor(t.replace(/^total\b/i, ''));
        if (v != null) { total = v; break; }
      }
    }
    if (total == null) {
      const corpo = document.body ? document.body.innerText : '';
      const m = corpo.match(/total(?:\s+do\s+pedido|\s+geral)?[\s:]*R\$\s*([\d.,]+)/i);
      if (m) total = parseValor(m[1]);
    }

    return { linhas, total };
  });
}

/**
 * Compara o resumo lido no portal com os itens esperados.
 * Retorna { ok:true, totalRecalculado } ou { ok:false, motivo }.
 * Tolerâncias: quantidade zero; preço unitário max(0,5%, R$ 0,05);
 * total max(1%, R$ 1,00) contra o total recalculado no servidor a partir
 * de opcoes.itens — NUNCA contra o valorTotal enviado pelo cliente
 * (ele só serve como referência em log).
 */
function validarResumoPedido(itensEsperados, resumo) {
  const totalRecalculado = itensEsperados.reduce(
    (acc, it) => acc + it.quantidade * (it.preco || 0), 0
  );

  // Nenhuma linha lida: falhar fechado, salvo portal sem resumo declarado.
  if (!resumo || !Array.isArray(resumo.linhas) || resumo.linhas.length === 0) {
    return { ok: false, motivo: 'resumo-nao-lido', totalRecalculado };
  }

  for (const esperado of itensEsperados) {
    const linha = resumo.linhas.find((l) => {
      if (esperado.ean && l.ean) return l.ean === esperado.ean;
      if (!esperado.descricaoNorm) return false;
      return l.descricaoNorm.includes(esperado.descricaoNorm) ||
        esperado.descricaoNorm.includes(l.descricaoNorm);
    });
    if (!linha) {
      return { ok: false, motivo: `item-ausente: ${esperado.descricao || esperado.ean}`, totalRecalculado };
    }
    if (linha.quantidade != null && linha.quantidade !== esperado.quantidade) {
      return {
        ok: false,
        motivo: `quantidade-divergente: ${esperado.descricao || esperado.ean} (esperada ${esperado.quantidade}, portal ${linha.quantidade})`,
        totalRecalculado
      };
    }
    if (esperado.preco != null && linha.precoUnitario != null) {
      const tol = Math.max(esperado.preco * 0.005, 0.05);
      if (Math.abs(linha.precoUnitario - esperado.preco) > tol) {
        return {
          ok: false,
          motivo: `preco-divergente: ${esperado.descricao || esperado.ean} (esperado R$ ${esperado.preco.toFixed(2)}, portal R$ ${linha.precoUnitario.toFixed(2)})`,
          totalRecalculado
        };
      }
    }
    if (esperado.preco == null) {
      console.warn(`[Checkout] Item sem preço unitário em opcoes.itens; preço não validado:`, esperado.descricao || esperado.ean);
    }
  }

  if (resumo.total != null) {
    const todosComPreco = itensEsperados.length > 0 && itensEsperados.every((it) => it.preco != null);
    if (!todosComPreco) {
      // Sem itens ou com algum item sem preço unitário: totalRecalculado ficaria incompleto; exige ao menos total > 0 visível.
      if (!(resumo.total > 0)) {
        return { ok: false, motivo: 'total-invalido: total visivel nao maior que zero', totalRecalculado };
      }
    } else {
      const tolTotal = Math.max(totalRecalculado * 0.01, 1.0);
      if (Math.abs(resumo.total - totalRecalculado) > tolTotal) {
        return {
          ok: false,
          motivo: `total-divergente: recalculado R$ ${totalRecalculado.toFixed(2)}, portal R$ ${resumo.total.toFixed(2)}`,
          totalRecalculado
        };
      }
    }
  }

  return { ok: true, totalRecalculado };
}

/**
 * Executa o checkout e finalização de pedido em um robô logado
 */
async function executarCheckoutRobo(portalNome, robot, opcoes = {}) {
  const portal = String(portalNome || '').toUpperCase();
  const page = robot.page;
  const {
    prazoEscolhido = '28 DDL',
    valorTotal = 0,
    itens = [],
    // PENDÊNCIA: marcar true apenas para portais que comprovadamente não
    // expõem resumo do pedido na tela de revisão. Quando true, a ausência
    // de linhas no resumo é registrada e o fluxo continua (sem abortar);
    // o padrão é falhar fechado (resumo-nao-lido).
    semResumo = false
  } = opcoes;
  const idUnico = Math.random().toString(36).substring(2, 8);
  const prazoDigitos = extrairDigitos(prazoEscolhido);

  if (!page) {
    throw new Error(`Robô de ${portal} não possui página ativa para checkout.`);
  }

  console.log(`[Checkout ${portal}] 🛒 Iniciando fechamento de pedido... Prazo Eleito: "${prazoEscolhido}" • Total (ref. cliente): R$ ${valorTotal}`);

  // Monta o retorno padrão de falha: nunca sucesso:true neste caminho.
  // Tira screenshot de evidência; se nem isso for possível, segue sem URL.
  async function montarFalha(motivo, extras = {}) {
    const bufferErro = await page.screenshot({ fullPage: false }).catch(() => null);
    let comprovanteUrl = null;
    if (bufferErro) {
      comprovanteUrl = salvarScreenshotComprovante(bufferErro, portal, `${idUnico}-falha`);
    }
    console.error(`[Checkout ${portal}] ❌ Checkout não concluído — ${motivo}`);
    return {
      sucesso: false,
      requerConfirmacaoManual: true,
      motivo,
      portal,
      numeroPedido: extras.numeroPedido ?? null,
      prazoEscolhido,
      condicaoDetectada: extras.condicaoDetectada ?? null,
      total: valorTotal,
      comprovanteUrl,
      mensagem: `Checkout no portal ${portal} não concluído e requer conferência manual: ${motivo}`,
      dataHora: new Date().toISOString()
    };
  }

  try {
    // 1. Navegação para o Carrinho / Checkout conforme o portal
    await page.bringToFront().catch(() => {});
    // Aguarda o link do carrinho/checkout aparecer em vez de sleep fixo.
    await aguardarCondicao(page, () => {
      const els = Array.from(document.querySelectorAll('a, button, [role="button"], div[class*="cart"], div[class*="carrinho"]'));
      return els.some(el => {
        const t = (el.innerText || el.getAttribute('aria-label') || el.title || '').toLowerCase();
        const href = (el.getAttribute('href') || '').toLowerCase();
        return href.includes('carrinho') || href.includes('cart') || href.includes('checkout') ||
               t.includes('meu carrinho') || t.includes('ver carrinho') || t.includes('ir para o carrinho');
      });
    }, [], 8000, 'link do carrinho/checkout');

    // Procura e clica em botões que levam ao Carrinho ou Checkout
    await page.evaluate(() => {
      const linksEClicaveis = Array.from(document.querySelectorAll('a, button, [role="button"], div[class*="cart"], div[class*="carrinho"]'));
      const btnCarrinho = linksEClicaveis.find(el => {
        const t = (el.innerText || el.getAttribute('aria-label') || el.title || '').toLowerCase();
        const href = (el.getAttribute('href') || '').toLowerCase();
        return href.includes('carrinho') || href.includes('cart') || href.includes('checkout') ||
               t.includes('meu carrinho') || t.includes('ver carrinho') || t.includes('ir para o carrinho');
      });
      if (btnCarrinho) btnCarrinho.click();
    });

    // Aguarda a tela de carrinho/checkout carregar (URL ou botão de avançar).
    await aguardarCondicao(page, () => {
      const href = window.location.href.toLowerCase();
      if (href.includes('carrinho') || href.includes('cart') || href.includes('checkout')) return true;
      const btns = Array.from(document.querySelectorAll('button, a[role="button"], a.btn, input[type="submit"]'));
      return btns.some(b => /finalizar|avançar|avancar|prosseguir|fechar pedido|ir para pagamento|continuar/i.test((b.innerText || b.value || '')));
    }, [], 10000, 'tela de carrinho/checkout');

    // 2. Procura botão de Avançar / Finalizar Carrinho
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, a[role="button"], a.btn, input[type="submit"]'));
      const btnAvancar = btns.find(b => {
        const t = (b.innerText || b.value || '').trim().toLowerCase();
        return t.includes('finalizar') || t.includes('avançar') || t.includes('prosseguir') ||
               t.includes('fechar pedido') || t.includes('ir para pagamento') || t.includes('continuar');
      });
      if (btnAvancar) btnAvancar.click();
    });

    // Aguarda a área de pagamento aparecer (select de condição ou opção boleto).
    await aguardarCondicao(page, () => {
      if (document.querySelectorAll('select').length > 0) return true;
      const txt = (document.body ? document.body.innerText : '').toLowerCase();
      return txt.includes('boleto') || txt.includes('pagamento');
    }, [], 10000, 'área de pagamento');

    // 3. Seleção de Forma de Pagamento: Boleto & Prazo
    // Prazo COM dígitos: a opção só casa se os dígitos do prazo pedido
    // estiverem no texto dela (com "DDL" removido). Prazo SEM dígitos
    // (ex.: "à vista", "antecipado", "pix"): casa por match textual
    // normalizado (sem acento, sem case). NÃO há mais OR por "boleto":
    // aceitar qualquer boleto seria aceitar qualquer prazo.
    const prazoSelecionadoInfo = await page.evaluate((prazoDesejado) => {
      // Normalização igual à de normalizarTexto (lado Node): minúsculas,
      // sem acento, espaços únicos. O evaluate roda no navegador e não
      // enxerga os helpers do Node, por isso a normalização é local.
      const normalizar = (s) => String(s || '')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase().replace(/\s+/g, ' ').trim();
      const termoPrazo = normalizar(prazoDesejado).replace(/ddl/g, '').trim();
      const diasTokens = termoPrazo.match(/\d+/g) || [];
      // Prazo COM dígitos: só casa se todos os dígitos estiverem no texto
      // da opção. Prazo SEM dígitos (ex.: "à vista", "antecipado", "pix"):
      // casa por match textual normalizado do termo na opção.
      const casaPrazo = (txt) => {
        const txtNorm = normalizar(txt);
        if (diasTokens.length > 0) return diasTokens.every(d => txtNorm.includes(d));
        return termoPrazo.length > 0 && txtNorm.includes(termoPrazo);
      };

      // Procura primeiro opção de Boleto Bancário
      const radiosBoleto = Array.from(document.querySelectorAll('input[type="radio"], input[type="checkbox"], label, option, div[class*="payment"], div[class*="pagamento"]'));
      let selecionouBoleto = false;
      for (const el of radiosBoleto) {
        const txt = (el.innerText || el.textContent || el.value || '').toLowerCase();
        if (txt.includes('boleto') && !txt.includes('cartão') && !txt.includes('pix')) {
          if (typeof el.click === 'function') {
            el.click();
            selecionouBoleto = true;
            break;
          }
        }
      }

      // Procura seleção de prazo nos selects — casa pelos dígitos ou pelo termo normalizado.
      const selects = Array.from(document.querySelectorAll('select'));
      let matchSelect = null;
      let condicaoLidaSelect = null;
      for (const sel of selects) {
        for (let i = 0; i < sel.options.length; i++) {
          const optText = sel.options[i].text.toLowerCase();
          if (casaPrazo(optText)) {
            sel.selectedIndex = i;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            matchSelect = sel.options[i].text;
            break;
          }
        }
        if (matchSelect) {
          // Leitura de volta: o que ficou selecionado de fato.
          const selIdx = sel.selectedIndex;
          condicaoLidaSelect = selIdx >= 0 ? (sel.options[selIdx].text || sel.value) : sel.value;
          break;
        }
      }

      // Se não for select, procura labels ou botões com os prazos.
      let matchLabel = null;
      let condicaoLidaLabel = null;
      if (!matchSelect) {
        const elementosTexto = Array.from(document.querySelectorAll('label, div[class*="condicao"], div[class*="prazo"], span, button'));
        for (const el of elementosTexto) {
          const txt = (el.innerText || '').toLowerCase();
          if (casaPrazo(txt)) {
            el.click();
            matchLabel = el.innerText.trim();
            // Leitura de volta: rádio marcado ou texto do elemento clicado.
            const marcado = document.querySelector('input[type="radio"]:checked, input[type="checkbox"]:checked');
            condicaoLidaLabel = marcado
              ? ((marcado.closest('label') || {}).innerText || marcado.value || matchLabel)
              : matchLabel;
            break;
          }
        }
      }

      return {
        selecionouBoleto,
        // Condição lida de volta no portal (null quando nada casou).
        // O prazo desejado NUNCA é devolvido como "detectado".
        condicaoDetectada: condicaoLidaSelect || condicaoLidaLabel || null,
        casouOpcao: Boolean(matchSelect || matchLabel)
      };
    }, prazoEscolhido);

    console.log(`[Checkout ${portal}] Condição de pagamento aplicada:`, prazoSelecionadoInfo);

    // Condição lida de volta precisa ser a pedida (dígitos ou termo
    // normalizado). Sem isso, aborta — nunca segue com outra condição.
    if (!prazoSelecionadoInfo.casouOpcao || !prazoSelecionadoInfo.condicaoDetectada) {
      return montarFalha(
        `condicao-prazo-nao-encontrada: nenhuma opcao com o prazo ${prazoEscolhido} no portal`,
        { condicaoDetectada: null }
      );
    }
    if (prazoDigitos) {
      if (extrairDigitos(prazoSelecionadoInfo.condicaoDetectada) !== prazoDigitos) {
        return montarFalha(
          `condicao-prazo-divergente: pedida ${prazoEscolhido} (digitos ${prazoDigitos}), lida no portal "${prazoSelecionadoInfo.condicaoDetectada}"`,
          { condicaoDetectada: prazoSelecionadoInfo.condicaoDetectada }
        );
      }
    } else {
      // Prazo sem dígitos (ex.: "à vista", "antecipado", "pix"): a condição
      // lida de volta precisa conter o termo normalizado pedido.
      const termoPrazoNorm = normalizarTexto(prazoEscolhido).replace(/ddl/g, '').trim();
      if (!termoPrazoNorm || !normalizarTexto(prazoSelecionadoInfo.condicaoDetectada).includes(termoPrazoNorm)) {
        return montarFalha(
          `condicao-prazo-divergente: pedida ${prazoEscolhido} (termo "${termoPrazoNorm}"), lida no portal "${prazoSelecionadoInfo.condicaoDetectada}"`,
          { condicaoDetectada: prazoSelecionadoInfo.condicaoDetectada }
        );
      }
    }
    const condicaoDetectada = prazoSelecionadoInfo.condicaoDetectada;

    // Sleep curto mantido: após trocar a condição o portal recalcula
    // totais/valores na tela e não há uma condição única observável em
    // todos os portais para aguardar esse recálculo.
    await new Promise(r => setTimeout(r, 1000));

    // 3b. Revalidação do resumo do pedido ANTES do clique final.
    // Compara itens/quantidades/preços/total lidos na tela de revisão com
    // opcoes.itens. O valorTotal do cliente NÃO é usado como referência.
    const itensEsperados = (Array.isArray(itens) ? itens : [])
      .map(normalizarItemEsperado)
      .filter(Boolean);
    const resumo = await lerResumoPedido(page).catch((e) => {
      console.warn(`[Checkout ${portal}] Falha ao ler resumo do pedido:`, e.message);
      return { linhas: [], total: null };
    });
    const validacao = validarResumoPedido(itensEsperados, resumo);
    console.log(`[Checkout ${portal}] Resumo validado: linhas=${resumo.linhas.length} totalVisivel=${resumo.total} totalRecalculado=${validacao.totalRecalculado.toFixed(2)} (ref. cliente: R$ ${valorTotal})`);
    if (!validacao.ok) {
      if (validacao.motivo === 'resumo-nao-lido' && semResumo) {
        // Portal declarado sem resumo na tela de revisão: registra o motivo
        // e continua — a confirmação pós-submissão continua obrigatória.
        // PENDÊNCIA: confirmar por portal quais realmente não expõem resumo.
        console.warn(`[Checkout ${portal}] resumo-nao-lido, mas portal declarado semResumo; seguindo sem revalidacao por item.`);
      } else {
        return montarFalha(validacao.motivo, { condicaoDetectada });
      }
    }

    // 4. Screenshot pré-finalização
    const bufferPre = await page.screenshot({ fullPage: false }).catch(() => null);
    if (bufferPre) {
      salvarScreenshotComprovante(bufferPre, portal, `${idUnico}-pre`);
    }

    // 5. Clica no Botão de Fechamento / Enviar Pedido
    // Aguarda o botão final ficar visível antes de clicar, em vez de
    // assumir que a tela já carregou.
    const urlAntes = page.url ? page.url() : '';
    await aguardarCondicao(page, () => {
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"], a.btn, [role="button"]'));
      return btns.some(b => {
        const t = (b.innerText || b.value || '').trim().toLowerCase();
        const visivel = b.offsetParent !== null || b.getClientRects().length > 0;
        return visivel && (t === 'concluir pedido' || t === 'finalizar pedido' || t === 'enviar pedido' ||
               t === 'confirmar pedido' || t === 'fechar pedido' || t === 'comprar' ||
               t.includes('finalizar compra') || t.includes('concluir compra'));
      });
    }, [], 10000, 'botão final visível');

    const resultadoCliqueFinal = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"], a.btn, [role="button"]'));
      const btnFinal = btns.find(b => {
        const t = (b.innerText || b.value || '').trim().toLowerCase();
        return t === 'concluir pedido' || t === 'finalizar pedido' || t === 'enviar pedido' ||
               t === 'confirmar pedido' || t === 'fechar pedido' || t === 'comprar' ||
               t.includes('finalizar compra') || t.includes('concluir compra');
      });

      if (btnFinal) {
        btnFinal.click();
        return { clicou: true, textoBotao: btnFinal.innerText || btnFinal.value };
      }
      return { clicou: false };
    });

    console.log(`[Checkout ${portal}] Submissão de pedido disparada:`, resultadoCliqueFinal);

    // Aguarda mudança de URL ou texto de confirmação (~15s) em vez do
    // sleep fixo de 4500ms.
    await aguardarCondicao(page, (urlAnterior) => {
      if (window.location.href !== urlAnterior) return true;
      const txt = (document.body ? document.body.innerText : '').toLowerCase();
      return /pedido|confirm|obrigado|sucesso|compra/i.test(txt) && /realizado|confirmado|enviado|recebido|obrigado/i.test(txt);
    }, [urlAntes], 15000, 'confirmação pós-submissão');
    // Sleep curto mantido: deixa a tela de confirmação terminar de renderizar
    // antes do screenshot; não há evento único observável para isso.
    await new Promise(r => setTimeout(r, 500));

    // 6. Captura de tela pós-submissão e leitura do número do pedido
    const bufferPos = await page.screenshot({ fullPage: false }).catch(() => null);
    let comprovanteUrl = null;
    if (bufferPos) {
      comprovanteUrl = salvarScreenshotComprovante(bufferPos, portal, `${idUnico}-final`);
    }

    const dadosConfirmacao = await page.evaluate(() => {
      const corpoTexto = document.body ? document.body.innerText : '';
      return {
        urlAtual: window.location.href,
        textoCompleto: corpoTexto.substring(0, 3000)
      };
    });

    // Sem número extraído, o número é null — NUNCA inventado.
    const numeroDetectado = extrairNumeroPedido(dadosConfirmacao.textoCompleto, prazoEscolhido);
    const textoPosNorm = normalizarTexto(dadosConfirmacao.textoCompleto);
    const marcadorEncontrado = MARCADORES_SUCESSO.some(m => textoPosNorm.includes(m));

    // Sucesso SÓ se todas as confirmações forem verdadeiras.
    const falhasConfirmacao = [];
    if (!resultadoCliqueFinal.clicou) falhasConfirmacao.push('botao-final-nao-clicado');
    if (!dadosConfirmacao.urlAtual || dadosConfirmacao.urlAtual === urlAntes) falhasConfirmacao.push('url-inalterada');
    if (!marcadorEncontrado) falhasConfirmacao.push('marcador-sucesso-ausente');
    if (!numeroDetectado) falhasConfirmacao.push('numero-pedido-nao-detectado');
    if (!comprovanteUrl) falhasConfirmacao.push('comprovante-nao-salvo');

    if (falhasConfirmacao.length > 0) {
      return montarFalha(
        `confirmacao-incompleta: ${falhasConfirmacao.join('; ')}`,
        { numeroPedido: numeroDetectado, condicaoDetectada }
      );
    }

    console.log(`[Checkout ${portal}] ✅ Compra concluída! Pedido Nº: ${numeroDetectado}`);

    return {
      sucesso: true,
      portal,
      numeroPedido: numeroDetectado,
      prazoEscolhido,
      condicaoDetectada,
      total: valorTotal,
      comprovanteUrl,
      mensagem: `Pedido ${numeroDetectado} finalizado com sucesso no portal da ${portal}.`,
      dataHora: new Date().toISOString()
    };
  } catch (err) {
    console.error(`[Checkout ${portal}] ❌ Erro ao finalizar compra:`, err.message);
    const bufferErro = await page.screenshot({ fullPage: false }).catch(() => null);
    let comprovanteUrl = null;
    if (bufferErro) {
      comprovanteUrl = salvarScreenshotComprovante(bufferErro, portal, `${idUnico}-erro`);
    }

    return {
      sucesso: false,
      requerConfirmacaoManual: true,
      motivo: `erro-execucao: ${err.message}`,
      portal,
      numeroPedido: null,
      erro: err.message,
      comprovanteUrl,
      mensagem: `Falha ao finalizar no portal ${portal}: ${err.message}`,
      dataHora: new Date().toISOString()
    };
  }
}

module.exports = {
  executarCheckoutRobo,
  salvarScreenshotComprovante,
  extrairNumeroPedido
};
