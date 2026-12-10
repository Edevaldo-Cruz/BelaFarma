const puppeteer = require('puppeteer');
const fs = require('fs');
const farmacoMatcher = require('./belaped-farmaco-matcher.js');
const motorEssencia = require('./belaped-motor-essencia.js');
const pedidosHelper = require('./belaped-pedidos-helper.js');
const { requiredEnv, optionalEnv } = require("./belaped-config");

function findChromeExecutable() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Users\\User\\.cache\\puppeteer\\chrome\\win64-148.0.7778.97\\chrome-win64\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function extrairTermoLimpo(descricao) {
  if (!descricao) return '';
  let s = String(descricao).toUpperCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/P344\/98/g, ' ')
    .replace(/\b(\d+)\s*(MG|ML|MCG|G|GR)\b/g, '$1$2')
    .replace(/(\d+)GR\b/g, '$1G')
    .replace(/([A-Z])\./g, '$1 ')
    .replace(/[^A-Z0-9,.\s]/g, ' ');

  const stopWords = new Set([
    'C', 'COM', 'CPR', 'CPS', 'CP', 'COMP', 'CAPS', 'FR', 'SOL', 'AD', 'PED',
    'CLORID', 'CLORIDRATO', 'POTASS', 'POTASSICA', 'SOD', 'SODICO', 'SODICA',
    'FUMARATO', 'FUM', 'SULFATO', 'MALEATO', 'BESILATO', 'HEMITARTARATO',
    'GEN', 'GN', 'GENERICO', 'NEO', 'NEOQ', 'NOVA', 'QUIM', 'QUIMICA', 'CIMED',
    'MEDIX', 'BRASIL', 'UN', 'UNID', 'CX', 'PDA', 'POM', 'CR', 'CREME', 'FARMAX'
  ]);

  const tokens = s.split(/\s+/).filter(t => t.length >= 2 && !stopWords.has(t));
  return tokens.slice(0, 2).join(' ');
}

/**
 * Robô Oficial de Cotação e Montagem de Pedidos Divimed (BelaPed)
 * Plataforma: ArtPedidoWeb (https://divimed.artpedidoweb.com.br/#/)
 * Pedido Mínimo: R$ 400,00 | Prazo padrão: 28 dias
 * Montagem: Produto por produto buscando pelo nome do produto
 */
class DivimedRobot {
  constructor(options = {}) {
    this.usuario = options.usuario || requiredEnv('BELAPED_DIVIMED_USUARIO');
    this.senha = options.senha || requiredEnv('BELAPED_DIVIMED_SENHA');
    this.headless = options.headless !== undefined ? options.headless : true;
    this.browser = null;
    this.page = null;
  }

  async iniciar() {
    const execPath = findChromeExecutable();
    console.log(`[DivimedRobot] Iniciando navegador Puppeteer (${execPath || 'default'})...`);
    this.browser = await puppeteer.launch({
      headless: this.headless,
      executablePath: execPath,
      protocolTimeout: 180000,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--start-minimized'
      ]
    });

    this.page = await this.browser.newPage();
    if (!this.headless) {
      try {
        const session = await this.page.target().createCDPSession();
        const { windowId } = await session.send('Browser.getWindowForTarget');
        await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      } catch (e) {}
    }
    await this.page.setViewport({ width: 1366, height: 768 });

    // Otimização: desabilita imagens pesadas para acelerar a raspagem e cotação
    await this.page.setRequestInterception(true);
    this.page.on('request', (req) => {
      const type = req.resourceType();
      if (type === 'image' || type === 'media' || type === 'font') {
        req.abort();
      } else {
        req.continue();
      }
    });

    console.log('[DivimedRobot] Acessando autenticação da Divimed...');
    await this.page.goto('https://divimed.artpedidoweb.com.br/#/', {
      waitUntil: 'networkidle2',
      timeout: 45000
    });

    console.log('[DivimedRobot] Abrindo modal de login...');
    await this.page.waitForSelector('button.btn-brand', { timeout: 15000 });
    await this.page.evaluate(() => {
      const btn = document.querySelector('button.btn-brand');
      if (btn) btn.click();
    });

    console.log('[DivimedRobot] Efetuando login...');
    await this.page.waitForSelector('#login-email', { timeout: 10000 });
    await this.page.focus('#login-email').catch(() => {});
    await this.page.type('#login-email', this.usuario, { delay: 10 });

    await this.page.waitForSelector('#login-senha', { timeout: 10000 });
    await this.page.focus('#login-senha').catch(() => {});
    await this.page.type('#login-senha', this.senha, { delay: 10 });

    await this.page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const entrarBtn = btns.filter(b => (b.innerText || '').trim().toLowerCase() === 'entrar').pop();
      if (entrarBtn) entrarBtn.click();
    });

    await this.page.waitForSelector('input.filtro-search-input', { timeout: 35000 });
    console.log('[DivimedRobot] Login na Divimed efetuado com sucesso!');
  }

  async buscarTermo(termo) {
    return await this._buscarProdutosDivimed(termo);
  }

  /**
   * Garante que a página está na tela de catálogo (#/comprar) com o campo de busca presente.
   * Essencial após contarItensCarrinho() / limparCarrinho(), que navegam para #/carrinho.
   */
  async _garantirTelaComprar() {
    if (!this.page) return;
    const hasSearch = await this.page
      .evaluate(() => Boolean(document.querySelector('input.filtro-search-input')))
      .catch(() => false);
    if (!hasSearch) {
      await this.page
        .goto('https://divimed.artpedidoweb.com.br/#/comprar', {
          waitUntil: 'networkidle2',
          timeout: 30000
        })
        .catch(() => {});
      await this.page.waitForSelector('input.filtro-search-input', { timeout: 20000 });
      await new Promise(r => setTimeout(r, 500));
    }
  }

  /**
   * Executa busca de produtos na API do catálogo da Divimed
   */
  async _buscarProdutosDivimed(termo) {
    if (!this.page || !termo) return [];
    try {
      await this._garantirTelaComprar();

      const waitResponsePromise = this.page.waitForResponse(
        res => {
          if (!res.url().includes('/api/produto/comprar/all')) return false;
          const req = res.request();
          if (req.method() !== 'POST') return false;
          const postData = req.postData();
          if (!postData) return false;
          try {
            const parsed = JSON.parse(postData);
            return parsed.query === termo;
          } catch (_) {
            return false;
          }
        },
        { timeout: 12000 }
      ).catch(() => null);

      await this.page.evaluate(() => {
        const el = document.querySelector('input.filtro-search-input');
        if (el) {
          el.focus();
          if (typeof el.select === 'function') el.select();
        }
      }).catch(() => {});
      await this.page.focus('input.filtro-search-input').catch(() => {});
      await this.page.keyboard.down('Control');
      await this.page.keyboard.press('KeyA');
      await this.page.keyboard.up('Control');
      await this.page.keyboard.press('Backspace');

      await this.page.type('input.filtro-search-input', termo, { delay: 15 });
      await new Promise(r => setTimeout(r, 400));
      await this.page.keyboard.press('Enter');

      const res = await waitResponsePromise;
      if (!res) return [];

      const data = await res.json().catch(() => ({}));
      const produtos = data.content || [];

      return produtos.map(p => ({
        ean: p.codigoBarra ? String(p.codigoBarra).trim() : null,
        descricao: p.nome || '',
        preco: Number(p.valorLiquido1 || p.valorLiquido || p.precoProduto || 0),
        estoque: p.estoqueQuantidade || 0,
        produtoId: p.produtoId
      })).filter(p => p.preco > 0 && p.estoque > 0);
    } catch (e) {
      console.warn('[DivimedRobot] Erro ao buscar produtos:', e.message);
      return [];
    }
  }

  /**
   * Consulta um EAN no catálogo da Divimed com busca por essência e menor preço
   */
  async cotarEAN(ean, descricaoProduto = '', opts = {}) {
    if (!this.page) throw new Error('Robô Divimed não iniciado.');

    try {
      const eanLimpo = String(ean || '').trim();
      if (!eanLimpo) return { fornecedor: 'DIVIMED', disponivel: false, preco: null, motivo: 'EAN_VAZIO' };

      const eanDigitos = eanLimpo.replace(/\D/g, '');
      const termoNome = extrairTermoLimpo(descricaoProduto);

      // 1. Busca inicial por termo limpo da descrição no portal da Divimed (se houver)
      let itensOriginais = termoNome ? await this._buscarProdutosDivimed(termoNome) : [];
      let itensCorrespondentes = (itensOriginais || []).filter(it => {
        if (!it.ean) return false;
        const codLimpo = String(it.ean).replace(/\D/g, '');
        const bateEan = codLimpo === eanDigitos ||
                       (codLimpo.length === 14 && eanDigitos.length === 13 && codLimpo === '0' + eanDigitos) ||
                       (eanDigitos.length === 14 && codLimpo.length === 13 && eanDigitos === '0' + codLimpo);
        return bateEan;
      });

      // Fallback: Se a busca por descrição não retornou resultados ou se a descrição não foi informada
      // ou não encontrou o EAN correspondente, executa busca direta pelos dígitos do EAN no input da Divimed
      if ((!termoNome || itensOriginais.length === 0 || itensCorrespondentes.length === 0) && eanDigitos) {
        try {
          const itensEan = await this._buscarProdutosDivimed(eanDigitos);
          if (itensEan && itensEan.length > 0) {
            for (const it of itensEan) {
              if (!itensOriginais.some(existente => existente.produtoId === it.produtoId)) {
                itensOriginais.push(it);
              }
            }
            itensCorrespondentes = (itensOriginais || []).filter(it => {
              if (!it.ean) return false;
              const codLimpo = String(it.ean).replace(/\D/g, '');
              const bateEan = codLimpo === eanDigitos ||
                             (codLimpo.length === 14 && eanDigitos.length === 13 && codLimpo === '0' + eanDigitos) ||
                             (eanDigitos.length === 14 && codLimpo.length === 13 && eanDigitos === '0' + codLimpo);
              return bateEan;
            });
          }
        } catch (eFallback) {
          console.warn('[DivimedRobot] Aviso na busca fallback por EAN:', eFallback.message);
        }
      }

      let melhorEanOriginal = null;
      if (itensCorrespondentes && itensCorrespondentes.length > 0) {
        itensCorrespondentes.sort((a, b) => a.preco - b.preco);
        melhorEanOriginal = itensCorrespondentes[0];
      }

      // 2. Busca por Essência (Menor Preço Geral) - Ativada por padrão
      const cotarPorEssencia = opts.cotarPorEssencia !== false && Boolean(descricaoProduto);
      let todosCandidatos = [...itensCorrespondentes];

      if (cotarPorEssencia) {
        try {
          const prep = motorEssencia.prepararBuscaEssencia(eanLimpo, descricaoProduto);
          if (prep.termoBusca && prep.termoBusca !== termoNome && prep.termoBusca.length >= 3) {
            const itensEssencia = await this._buscarProdutosDivimed(prep.termoBusca);
            for (const it of (itensEssencia || [])) {
              if (!todosCandidatos.some(existente => existente.produtoId === it.produtoId)) {
                todosCandidatos.push(it);
              }
            }
          }
        } catch (eGen) {
          console.warn('[DivimedRobot] Aviso na busca por essência:', eGen.message);
        }
      }

      // 3. Classificação e Seleção do Vencedor pelo Menor Preço e Desempate por Histórico
      const itemOrigConfig = {
        ean: eanLimpo,
        descricao: descricaoProduto,
        precoOriginal: melhorEanOriginal ? melhorEanOriginal.preco : null,
        tipo_categoria: opts.tipo_categoria || 'MEDICAMENTO'
      };

      const resultadoClassificacao = motorEssencia.filtrarEClassificarCandidatos(todosCandidatos, itemOrigConfig, opts.db || this.db);
      const vencedor = resultadoClassificacao.vencedor || melhorEanOriginal;

      if (!vencedor) {
        return {
          fornecedor: 'DIVIMED',
          ean: eanLimpo,
          disponivel: false,
          preco: null,
          mensagem: 'Indisponível na Divimed'
        };
      }

      const isSubstituto = Boolean(vencedor.isSubstituto);

      if (!isSubstituto && vencedor.ean) {
        const vencDigitos = String(vencedor.ean).replace(/\D/g, '');
        const bateEan = vencDigitos === eanDigitos ||
                       (vencDigitos.length === 14 && eanDigitos.length === 13 && vencDigitos === '0' + eanDigitos) ||
                       (eanDigitos.length === 14 && vencDigitos.length === 13 && eanDigitos === '0' + vencDigitos);
        if (!bateEan) {
          console.warn(`[DivimedRobot] ⛔ Rejeitando item com EAN divergente: esperado "${eanDigitos}" vs encontrado "${vencDigitos}"`);
          return {
            fornecedor: 'DIVIMED',
            ean: eanLimpo,
            disponivel: false,
            preco: null,
            mensagem: 'EAN divergente no catálogo da Divimed'
          };
        }
      }

      return {
        fornecedor: 'DIVIMED',
        ean: vencedor.ean || eanLimpo,
        eanOriginal: eanLimpo,
        eanEncontrado: vencedor.ean || eanLimpo,
        disponivel: true,
        preco: Number(Number(vencedor.preco).toFixed(2)),
        descricao: vencedor.descricao || '',
        laboratorio: vencedor.laboratorio || farmacoMatcher.extrairLaboratorio(vencedor.descricao),
        isSubstituto,
        isGenericoEquivalente: isSubstituto,
        precoOriginalEan: melhorEanOriginal ? melhorEanOriginal.preco : null,
        economiaReais: vencedor.economiaReais || (melhorEanOriginal && isSubstituto && melhorEanOriginal.preco > vencedor.preco ? Number((melhorEanOriginal.preco - vencedor.preco).toFixed(2)) : 0),
        economiaPct: vencedor.economiaPct || (melhorEanOriginal && isSubstituto && melhorEanOriginal.preco > vencedor.preco ? Number((((melhorEanOriginal.preco - vencedor.preco) / melhorEanOriginal.preco) * 100).toFixed(1)) : 0),
        todosConcorrentes: resultadoClassificacao.todosConcorrentes || [],
        produtoId: vencedor.produtoId,
        urlProduto: 'https://divimed.artpedidoweb.com.br/#/comprar',
        mensagem: isSubstituto ? `Opção mais barata (${vencedor.laboratorio || ''} - R$ ${vencedor.preco.toFixed(2)})` : ''
      };

    } catch (err) {
      return {
        fornecedor: 'DIVIMED',
        ean,
        disponivel: false,
        preco: null,
        mensagem: 'Erro ao consultar item: ' + err.message
      };
    }
  }

  /**
   * Adiciona um produto ao carrinho da Divimed produto por produto
   */
  async adicionarAoCarrinho(ean, quantidade, descricaoProduto = '') {
    if (!this.page) throw new Error('Robô Divimed não iniciado.');
    const qtdNum = Math.max(1, parseInt(quantidade) || 1);

    try {
      const cotacao = await this.cotarEAN(ean, descricaoProduto);
      if (!cotacao.disponivel || !cotacao.produtoId) {
        return {
          sucesso: false,
          ean,
          quantidade: qtdNum,
          motivo: cotacao.mensagem || 'Produto não encontrado na Divimed'
        };
      }

      const produtoId = cotacao.produtoId;
      const eanLimpo = String(cotacao.ean || ean || '').trim();
      const descricaoRef = cotacao.descricao || descricaoProduto || '';

      // P0 checkout (Lote 2, padrão PR #2): registra o estado do carrinho ANTES de adicionar.
      let antes = 0;
      let itensAntes = [];
      try {
        antes = await this.contarItensCarrinho();
      } catch (eAntes) {
        console.warn('[DivimedRobot] Não foi possível contar o carrinho antes da adição:', eAntes.message);
      }
      try {
        itensAntes = await this.listarItensCarrinho();
      } catch (eAntes) {
        console.warn('[DivimedRobot] Não foi possível listar o carrinho antes da adição, seguindo só com a contagem:', eAntes.message);
      }

      // O snapshot acima navega para #/carrinho; volta para a tela de compra
      // antes de digitar a quantidade no input #qty-<produtoId>.
      try {
        await this._garantirTelaComprar();
      } catch (eTela) {
        console.warn('[DivimedRobot] Não foi possível voltar à tela de compra antes da adição:', eTela.message);
      }

      const selectorInput = `#qty-${produtoId}`;
      const inputFound = await this.page.waitForSelector(selectorInput, { timeout: 6000 }).catch(() => null);

      if (inputFound) {
        await this.page.click(selectorInput);
        await this.page.keyboard.down('Control');
        await this.page.keyboard.press('KeyA');
        await this.page.keyboard.up('Control');
        await this.page.keyboard.press('Backspace');
        await this.page.type(selectorInput, String(qtdNum), { delay: 20 });
        await this.page.keyboard.press('Enter');
      } else {
        const added = await this.page.evaluate(async (pId, qtd) => {
          const inp = document.querySelector(`#qty-${pId}`);
          if (inp) {
            inp.value = String(qtd);
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
          return false;
        }, produtoId, qtdNum);

        if (!added) {
          return {
            sucesso: false,
            ean,
            produtoId,
            quantidade: qtdNum,
            motivo: 'Campo de quantidade não localizado'
          };
        }
      }

      // P0 checkout: aguarda a contagem mudar em vez de assumir sucesso;
      // a confirmação é feita relendo o carrinho abaixo.
      try {
        await this.page.waitForFunction((qtdAntes) => {
          const botoes = Array.from(document.querySelectorAll('button, a, div'));
          const btn = botoes.find(b => {
            const t = (b.innerText || '').trim();
            return t.includes('Carrinho') && /\d+/.test(t);
          });
          if (!btn) return false;
          const m = (btn.innerText || '').match(/(\d+)\s*Carrinho|Carrinho\s*(\d+)/);
          const n = m ? parseInt(m[1] || m[2], 10) : NaN;
          return !isNaN(n) && n !== qtdAntes;
        }, { timeout: 10000 }, antes);
      } catch (eEspera) {
        console.warn('[DivimedRobot] Timeout aguardando mudança na contagem do carrinho; confirmando pela releitura:', eEspera.message);
      }

      let depois = antes;
      try {
        depois = await this.contarItensCarrinho();
      } catch (eDepois) {
        console.warn('[DivimedRobot] Não foi possível contar o carrinho após a adição:', eDepois.message);
      }
      const itensDepois = await this.listarItensCarrinho();

      const confere = (it) => {
        if (!it) return false;
        if (it.produtoId && String(it.produtoId) === String(produtoId)) return true;
        return this._itemConfereAdicao(it, eanLimpo, descricaoRef);
      };
      const itemAntes = itensAntes.find(confere);
      const itemDepois = itensDepois.find(confere);

      const confirmadoPorItem = Boolean(itemDepois && itemDepois.quantidade >= qtdNum);
      const confirmadoPorLinhaNova = depois === antes + 1;
      const confirmadoPorAumento = Boolean(
        itemAntes && itemDepois && itemDepois.quantidade >= itemAntes.quantidade + qtdNum
      );

      try {
        await this._garantirTelaComprar();
      } catch (_) {}

      if (confirmadoPorItem || confirmadoPorLinhaNova || confirmadoPorAumento) {
        return {
          sucesso: true,
          ean,
          produtoId,
          quantidade: qtdNum,
          motivo: 'Adicionado com sucesso no carrinho da Divimed (confirmado pela releitura do carrinho)'
        };
      }
      return {
        sucesso: false,
        ean,
        produtoId,
        quantidade: qtdNum,
        erro: 'adicao-nao-confirmada',
        motivo: `Adição não confirmada no carrinho da Divimed (antes=${antes}, depois=${depois}, itensDepois=${itensDepois.length})`
      };
    } catch (err) {
      return {
        sucesso: false,
        ean,
        quantidade: qtdNum,
        motivo: 'Erro na adição ao carrinho: ' + err.message
      };
    }
  }
  _normalizarTexto(texto) {
    return String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  _eanConfere(eanItem, eanAlvo) {
    const a = String(eanItem || '').replace(/\D/g, '');
    const b = String(eanAlvo || '').replace(/\D/g, '');
    if (!a || !b) return false;
    return a === b ||
      (a.length === 14 && b.length === 13 && a === '0' + b) ||
      (b.length === 14 && a.length === 13 && b === '0' + a);
  }

  _itemConfereAdicao(item, ean, descricao) {
    if (!item) return false;
    if (ean && item.ean && this._eanConfere(item.ean, ean)) return true;
    if (descricao && item.descricao) {
      const descNorm = this._normalizarTexto(descricao);
      const itemNorm = this._normalizarTexto(item.descricao);
      if (descNorm && itemNorm && (itemNorm.includes(descNorm) || descNorm.includes(itemNorm))) return true;
    }
    return false;
  }

  /**
   * Lista as linhas do carrinho da Divimed ({ ean, quantidade, descricao, preco, produtoId }).
   * Navega para a tela do carrinho (#/carrinho) e extrai uma linha por botão
   * qty-btn-delete, reaproveitando os seletores que contarItensCarrinho/
   * limparCarrinho já usam. O EAN é extraído quando aparece no texto da linha
   * (13/14 dígitos, padrão 789...); quando não aparece, a linha é identificada
   * pela descrição normalizada + quantidade, e a confirmação da adição usa a
   * descrição ou o produtoId (input #qty-<produtoId>). EAN ausente vira null,
   * nunca inventado. Retorna [] (sem lançar) se o carrinho estiver vazio ou a
   * leitura falhar, registrando o motivo em log.
   * @returns {Promise<Array<{ean: string|null, quantidade: number, descricao: string, preco: number|null, produtoId: string|null}>>}
   */
  async listarItensCarrinho() {
    if (!this.page) throw new Error('Robô Divimed não iniciado.');
    try {
      await this.page.goto('https://divimed.artpedidoweb.com.br/#/carrinho', {
        waitUntil: 'networkidle2',
        timeout: 25000
      });
      await new Promise(r => setTimeout(r, 1500));

      const itens = await this.page.evaluate(() => {
        const bodyText = document.body.innerText || '';
        if (
          bodyText.includes('Carrinho vazio') ||
          bodyText.includes('Nenhum item') ||
          bodyText.includes('Nenhum produto adicionado')
        ) {
          return [];
        }

        const linhas = [];
        const vistos = new Set();

        const extrairLinha = (raiz) => {
          const texto = (raiz.innerText || '').replace(/\s+/g, ' ').trim();
          if (!texto || vistos.has(texto)) return;
          vistos.add(texto);
          const mEan = texto.match(/\b(?:EAN|C[oó]d\.?\s*(?:de\s*)?Barras?|Barras?)\s*:?\s*(\d{8,14})\b/i) ||
                       texto.match(/\b(789\d{10}|790\d{10}|\d{13})\b/);
          const inputQtd = raiz.querySelector ? raiz.querySelector('input[id^="qty-"], input[type="number"], input.qty') : null;
          const quantidade = inputQtd ? Math.max(1, parseInt(inputQtd.value, 10) || 1) : 1;
          const mProdutoId = inputQtd && inputQtd.id ? inputQtd.id.match(/^qty-(.+)$/) : null;
          const precos = Array.from(texto.matchAll(/R\$\s*([\d.]+,\d{2})/g)).map(m => parseFloat(m[1].replace(/\./g, '').replace(',', '.')));
          const preco = precos.length > 0 && !isNaN(precos[0]) && precos[0] > 0 ? precos[0] : null;
          const descricao = texto.split('R$')[0].replace(/^EAN:\s*\d{8,14}\s*/i, '').trim();
          linhas.push({
            ean: mEan ? (mEan[1] || mEan[0]) : null,
            quantidade,
            descricao,
            preco,
            produtoId: mProdutoId ? mProdutoId[1] : null
          });
        };

        const botoesRemover = Array.from(document.querySelectorAll('button.qty-btn-delete, button[class*="delete"], button[class*="trash"]'));
        if (botoesRemover.length > 0) {
          for (const btn of botoesRemover) {
            let raiz = btn;
            for (let i = 0; i < 6 && raiz.parentElement; i++) {
              raiz = raiz.parentElement;
              if (raiz.querySelector && raiz.querySelector('input[id^="qty-"], input[type="number"], input.qty')) break;
            }
            extrairLinha(raiz);
          }
          return linhas;
        }

        const inputsQtd = Array.from(document.querySelectorAll('input[id^="qty-"], input.qty'));
        for (const input of inputsQtd) {
          let raiz = input;
          for (let i = 0; i < 6 && raiz.parentElement; i++) {
            raiz = raiz.parentElement;
            if ((raiz.innerText || '').includes('R$')) break;
          }
          extrairLinha(raiz);
        }
        return linhas;
      });

      return Array.isArray(itens) ? itens : [];
    } catch (err) {
      console.warn('[DivimedRobot] Falha ao listar itens do carrinho (retornando []):', err.message);
      return [];
    }
  }

  /**
   * Conta quantos itens existem no carrinho da Divimed
   * @returns {Promise<number>}
   */
  async contarItensCarrinho() {
    if (!this.page) throw new Error('Robô Divimed não iniciado.');
    try {
      // P0 checkout (Lote 2, padrão PR #2): conta relendo o carrinho e só usa
      // o selo do topo como conferência anti-falso-vazio.
      const itens = await this.listarItensCarrinho();
      if (itens.length > 0) return itens.length;

      const qtdTopo = await this.page.evaluate(() => {
        const botoes = Array.from(document.querySelectorAll('button, a, div'));
        const btnCarrinho = botoes.find(b => {
          const t = (b.innerText || '').trim();
          return t.includes('Carrinho') && /\d+/.test(t);
        });

        if (btnCarrinho) {
          const m = btnCarrinho.innerText.match(/(\d+)\s*Carrinho|Carrinho\s*(\d+)|\n(\d+)\nCarrinho/);
          if (m) {
            const n = parseInt(m[1] || m[2] || m[3], 10);
            if (!isNaN(n)) return n;
          }
        }
        return null;
      }).catch(() => null);

      if (qtdTopo !== null && qtdTopo > 0) {
        console.warn(`[DivimedRobot] Carrinho leu 0 linhas mas o selo indica ${qtdTopo}; usando o selo.`);
        return qtdTopo;
      }
      return 0;
    } catch (err) {
      console.error('[DivimedRobot] Erro ao contar itens no carrinho:', err.message);
      throw err;
    }
  }
  /**
   * Esvazia o carrinho da Divimed e confirma 0 itens
   * @returns {Promise<{ sucesso: boolean, itensRestantes: number }>}
   */
  async limparCarrinho() {
    if (!this.page) throw new Error('Robô Divimed não iniciado.');
    try {
      let qtdInicial = await this.contarItensCarrinho();
      if (qtdInicial === 0) {
        console.log('[DivimedRobot] Carrinho já está 100% vazio (0 itens).');
        return { sucesso: true, itensRestantes: 0 };
      }

      console.log(`[DivimedRobot] Limpando carrinho com ${qtdInicial} itens...`);
      await this.page.goto('https://divimed.artpedidoweb.com.br/#/carrinho', {
        waitUntil: 'networkidle2',
        timeout: 25000
      });
      await new Promise(r => setTimeout(r, 1500));

      const clicouGeral = await this.page.evaluate(() => {
        const botoes = Array.from(document.querySelectorAll('button, a'));
        const btnLimpar = botoes.find(b => {
          const t = (b.innerText || '').toLowerCase();
          return t.includes('limpar carrinho') || t.includes('esvaziar') || t.includes('excluir todos');
        });
        if (btnLimpar) {
          btnLimpar.click();
          return true;
        }
        return false;
      });

      if (clicouGeral) {
        await new Promise(r => setTimeout(r, 1000));
        await this.page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('button'));
          const btnConf = btns.find(b => ['sim', 'confirmar', 'excluir', 'ok'].includes((b.innerText || '').trim().toLowerCase()));
          if (btnConf) btnConf.click();
        });
        await new Promise(r => setTimeout(r, 2000));
      } else {
        let tentativas = 0;
        while (tentativas < 100) {
          tentativas++;
          const temLixeira = await this.page.evaluate(() => {
            const btn = document.querySelector('button.qty-btn-delete, button[class*="delete"], button[class*="trash"]');
            if (btn) {
              btn.click();
              return true;
            }
            return false;
          });

          if (!temLixeira) break;
          await new Promise(r => setTimeout(r, 600));

          await this.page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button'));
            const btnConf = btns.find(b => ['sim', 'confirmar', 'excluir'].includes((b.innerText || '').trim().toLowerCase()));
            if (btnConf) btnConf.click();
          });
          await new Promise(r => setTimeout(r, 800));
        }
      }

      await new Promise(r => setTimeout(r, 1500));
      const qtdFinal = await this.contarItensCarrinho();
      if (qtdFinal === 0) {
        console.log('[DivimedRobot] ✅ Carrinho da Divimed esvaziado com sucesso (0 itens).');
        return { sucesso: true, itensRestantes: 0 };
      } else {
        throw new Error(`Carrinho da Divimed ainda possui ${qtdFinal} itens após tentativa de limpeza.`);
      }
    } catch (err) {
      console.error('[DivimedRobot] Erro ao limpar carrinho:', err.message);
      throw err;
    }
  }

  /**
   * Lista pedidos recentes dos últimos N dias na Divimed
   */
  async listarPedidosRecentes(dias = 15) {
    if (!this.page) throw new Error('Robô Divimed não iniciado.');
    try {
      let apiResp = null;
      const onResp = async (res) => {
        if (res.url().includes('/api/pedido/all/usuario')) {
          try {
            const j = await res.json();
            if (j && Array.isArray(j.content)) apiResp = j.content;
          } catch (_) {}
        }
      };
      this.page.on('response', onResp);

      await this.page.evaluate(() => {
        const el = Array.from(document.querySelectorAll('a, button, li, span, div')).find(e =>
          (e.innerText || '').toLowerCase().includes('meus pedidos') && (e.innerText || '').length < 40
        );
        if (el) el.click();
      });

      const t0 = Date.now();
      while (!apiResp && Date.now() - t0 < 6000) {
        await new Promise(r => setTimeout(r, 300));
      }
      this.page.off('response', onResp);

      if (!Array.isArray(apiResp)) {
        apiResp = await this.page.evaluate(async () => {
          const headers = { accept: 'application/json' };
          for (const st of [localStorage, sessionStorage]) {
            for (let i = 0; i < st.length; i++) {
              const val = st.getItem(st.key(i)) || '';
              if (val.startsWith('eyJ')) { headers.authorization = 'Bearer ' + val; break; }
            }
          }
          const r = await fetch('/api/pedido/all/usuario?page=0&size=30', { headers, credentials: 'include' });
          if (!r.ok) return null;
          const j = await r.json().catch(() => null);
          return Array.isArray(j?.content) ? j.content : null;
        });
      }

      if (!Array.isArray(apiResp)) {
        return pedidosHelper.criarRespostaPedidos({ sucesso: false, erro: 'Falha ao consultar pedidos na Divimed.' });
      }

      const pedidos = [];
      for (const p of apiResp) {
        const dataPedido = pedidosHelper.extrairDataIso(p.dataCadastro || p.dataCriacao || p.dataPedido || p.data);
        if (!pedidosHelper.dentroJanelaDias(dataPedido, dias)) continue;

        const numeroPedido = String(p.numeroPedido || p.id || '').trim();
        if (!numeroPedido) continue;

        const statusPortal = String(p.statusNome || p.status || 'Enviado').trim();
        const dataEntrega = pedidosHelper.extrairDataIso(p.dataEntrega);
        const itens = (Array.isArray(p.itens) ? p.itens : []).map(it =>
          pedidosHelper.normalizarItemPedidoPortal({
            codigo: it.produtoId || it.codigo,
            ean: it.ean || it.codigoBarras || '',
            descricao: it.produtoNome || it.descricao || '',
            quantidadeSolicitada: Number(it.quantidade || 1),
            quantidadeAtendida: Number(it.quantidadeAtendida ?? it.quantidade ?? 1),
            precoUnitario: Number(it.valorUnitario || it.preco || 0),
            valorST: Number(it.valorSt || 0),
            subtotal: Number(it.valorTotal || 0)
          })
        );

        pedidos.push({
          numeroPedido,
          notaFiscal: p.notaFiscal ? String(p.notaFiscal).trim() : null,
          canal: 'Portal',
          segmento: null,
          dataPedido: dataPedido || new Date().toISOString().slice(0, 10),
          dataEntrega,
          statusPortal,
          statusBelinha: pedidosHelper.classificarStatusBelinha(statusPortal, false, dataEntrega),
          valorTotal: Number(Number(p.valorTotal || 0).toFixed(2)),
          prazoPagamento: p.prazoNome || null,
          vendedor: 'Portal Divimed',
          itens
        });
      }

      return pedidosHelper.criarRespostaPedidos({ sucesso: true, pedidos });
    } catch (err) {
      return pedidosHelper.criarRespostaPedidos({ sucesso: false, erro: err.message });
    }
  }

  /**
   * Captura banners e ofertas/promoções da Divimed (Vigia de Promoções)
   */
  async capturarPromocoesBanners() {
    if (!this.page) return [];
    const itens = [];
    const vistos = new Set();
    let titulo = 'Ofertas & Campanhas Divimed';
    let bannerUrl = null;
    try {
      const onResp = async (res) => {
        const u = res.url();
        if ((u.includes('produt') || u.includes('oferta') || u.includes('promo') || u.includes('campanh')) && (res.headers()['content-type'] || '').includes('json')) {
          try {
            const j = await res.json();
            const arr = Array.isArray(j) ? j : (Array.isArray(j?.data) ? j.data : (Array.isArray(j?.items) ? j.items : (Array.isArray(j?.produtos) ? j.produtos : [])));
            for (const p of arr) {
              const ean = String(p.ean || p.codigoBarras || p.barras || '').replace(/\D/g, '');
              const preco = Number(p.precoLiquido || p.valorLiquido || p.preco || p.valor || 0);
              const descPct = Number(p.desconto || p.percentualDesconto || 0);
              if (ean.length >= 8 && preco > 0 && (descPct >= 20 || p.promocao || p.oferta || u.includes('oferta') || u.includes('promo')) && !vistos.has(ean)) {
                vistos.add(ean);
                itens.push({
                  ean,
                  descricao: String(p.descricao || p.nome || '').trim(),
                  laboratorio: String(p.fabricante || p.laboratorio || '').trim(),
                  preco
                });
              }
            }
          } catch (_) {}
        }
      };
      this.page.on('response', onResp);

      await this.page.goto('https://divimed.artpedidoweb.com.br/#/inicio', { waitUntil: 'networkidle2', timeout: 20000 }).catch(() => {});
      await new Promise(r => setTimeout(r, 2500));

      const banner = await this.page.evaluate(() => {
        const img = Array.from(document.querySelectorAll('img')).find(i => (i.naturalWidth || 0) >= 300);
        const btnOferta = Array.from(document.querySelectorAll('a, button, div, span')).find(e => /promo[çc]|oferta|campanha|feir/i.test((e.innerText || '').trim()));
        if (btnOferta) btnOferta.click();
        return img ? { alt: img.alt || '', src: img.src || null } : null;
      }).catch(() => null);
      if (banner?.src) bannerUrl = banner.src;
      if (banner?.alt) titulo = banner.alt;

      await new Promise(r => setTimeout(r, 2500));
      this.page.off('response', onResp);
    } catch (err) {
      console.warn('[DivimedRobot] Aviso capturarPromocoesBanners:', err.message);
    }
    return itens.length > 0 ? [{ titulo, bannerUrl, itens }] : [];
  }

  async fechar() {
    if (this.browser) {
      console.log('[DivimedRobot] Fechando navegador...');
      await this.browser.close().catch(() => {});
      this.browser = null;
      this.page = null;
    }
  }
}

module.exports = { DivimedRobot, extrairTermoLimpo };
