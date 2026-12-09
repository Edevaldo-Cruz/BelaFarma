const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { validarCorrespondenciaProduto } = require('./belaped-validador.js');
const farmacoMatcher = require('./belaped-farmaco-matcher.js');
const motorEssencia = require('./belaped-motor-essencia.js');
const pedidosHelper = require('./belaped-pedidos-helper.js');
const { requiredEnv, optionalEnv } = require('./belaped-config');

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
    'MEDIX', 'BRASIL', 'UN', 'UNID', 'CX', 'PDA', 'POM', 'CR', 'CREME'
  ]);

  const tokens = s.split(/\s+/).filter(t => t.length >= 2 && !stopWords.has(t));
  return tokens.slice(0, 2).join(' ');
}

/**
 * Módulo de Automação e Raspagem B2B da Profarma (BelaPed)
 * Realiza login e cotação de produtos por EAN (com fallback inteligente por nome/dosagem)
 */
class ProfarmaRobot {
  constructor(options = {}) {
    this.usuario = options.usuario || requiredEnv("BELAPED_PROFARMA_USUARIO");
    this.senha = options.senha || requiredEnv("BELAPED_PROFARMA_SENHA");
    this.headless = options.headless !== undefined ? options.headless : true;
    this.browser = null;
    this.page = null;
  }

  async iniciar() {
    const execPath = findChromeExecutable();
    const tempUserDataDir = path.join(os.tmpdir(), 'puppeteer_profarma_' + Date.now());
    console.log(`[ProfarmaRobot] Iniciando navegador Puppeteer (${execPath || 'default'})...`);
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
        '--start-minimized',
        `--user-data-dir=${tempUserDataDir}`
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
    await this.page.setViewport({ width: 1440, height: 900 });

    // Otimização: desabilita carregamento de imagens pesadas para acelerar a cotação
    await this.page.setRequestInterception(true);
    this.page.on('request', (req) => {
      const type = req.resourceType();
      if (type === 'image' || type === 'media') {
        req.abort();
      } else {
        req.continue();
      }
    });

    // MODO TURBO: captura o catálogo completo (/api/salesforce/products?orderCode=...) quando o portal o carrega
    this.catalogo = null;
    this.catalogoUrl = null;
    this.catalogoCarregadoEm = 0;
    this.page.on('response', async (res) => {
      const url = res.url();
      if (url.includes('/api/salesforce/products?orderCode=') && res.status() === 200) {
        this.catalogoUrl = url;
        try {
          const json = await res.json();
          const prods = json?.dados?.products;
          if (Array.isArray(prods) && prods.length > 0) {
            this.catalogo = prods;
            this.catalogoCarregadoEm = Date.now();
            console.log(`[ProfarmaRobot] ⚡ Catálogo completo capturado (${prods.length} produtos).`);
          }
        } catch (_) {}
      }
    });

    console.log('[ProfarmaRobot] Acessando tela de autenticação...');
    await this.page.goto('https://pedido.profarma.com.br/?callbackUrl=%2Fnovo-pedido', {
      waitUntil: 'domcontentloaded',
      timeout: 45000
    });

    console.log('[ProfarmaRobot] login Profarma iniciado');
    await this.page.waitForSelector('input#email', { timeout: 15000 });
    await this.page.focus('input#email').catch(() => {});
    await this.page.type('input#email', this.usuario, { delay: 10 });
    await this.page.focus('input#password').catch(() => {});
    await this.page.type('input#password', this.senha, { delay: 10 });
    await this.page.click('button[type="submit"]');

    // Aguarda o botão de cabeçalho confirmar autenticação
    await this.page.waitForSelector('button[aria-label*="Carrinho" i], button[aria-label*="Compras" i]', { timeout: 35000 });

    // Aguarda o painel carregar a barra de busca (SPA React)
    const searchInputSel = 'input[placeholder="O que você está buscando?"]';
    await this.page.waitForSelector(searchInputSel, { timeout: 35000 });
    console.log('[ProfarmaRobot] Login realizado com sucesso no portal Profarma!');
  }

  /**
   * Garante o catálogo completo da Profarma em memória (validade de 10 minutos).
   * Se o portal ainda não o carregou, dispara uma busca na tela uma única vez para obter o orderCode.
   */
  async _garantirCatalogo() {
    const VALIDADE_MS = 10 * 60 * 1000;
    if (this.catalogo && (Date.now() - this.catalogoCarregadoEm) < VALIDADE_MS) return true;

    // Já conhecemos a URL: recarrega direto via fetch na sessão logada
    if (this.catalogoUrl) {
      try {
        const prods = await this.page.evaluate(async (url) => {
          const r = await fetch(url, { credentials: 'include' });
          if (!r.ok) return null;
          const j = await r.json();
          return j?.dados?.products || null;
        }, this.catalogoUrl);
        if (Array.isArray(prods) && prods.length > 0) {
          this.catalogo = prods;
          this.catalogoCarregadoEm = Date.now();
          return true;
        }
      } catch (_) {}
    }

    // Primeira vez: uma busca pela tela faz o portal carregar o catálogo (capturado pelo listener)
    await this._executarBuscaNoPortalDom('7896004713038').catch(() => {});
    const limite = Date.now() + 15000;
    while (!this.catalogo && Date.now() < limite) {
      await new Promise(r => setTimeout(r, 300));
    }
    return Boolean(this.catalogo);
  }

  async buscarTermo(termo) {
    return this._buscarNoCatalogoMemoria(termo);
  }

  /**
   * Busca no catálogo em memória (por EAN ou por termos de essência)
   */
  _buscarNoCatalogoMemoria(termo) {
    const normalizar = (s) => String(s || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toUpperCase();

    const termoLimpo = String(termo || '').trim();
    const digitos = termoLimpo.replace(/\D/g, '');
    const ehEan = /^\d{8,14}$/.test(termoLimpo);
    const tokens = normalizar(termoLimpo).split(/\s+/).filter(t => t.length >= 2);

    const resultados = [];
    for (const p of this.catalogo || []) {
      const preco = Number(p.price || 0);
      const estoque = Number(p.stockBalance || 0);
      if (preco <= 0 || estoque <= 0) continue;

      if (ehEan) {
        const ed = String(p.ean || '').replace(/\D/g, '');
        if (!ed) continue;
        const bate = ed === digitos || (ed.length >= 8 && (ed.endsWith(digitos) || digitos.endsWith(ed)));
        if (!bate) continue;
      } else {
        const alvo = normalizar(`${p.title || ''} ${p.description || ''} ${p.substance || ''}`);
        if (!tokens.every(t => alvo.includes(t))) continue;
      }

      resultados.push({
        ean: p.ean ? String(p.ean).trim() : null,
        descricao: p.title || p.description || '',
        laboratorio: p.laboratoryName ? String(p.laboratoryName).replace(/\s*GENERICO$/i, '').trim() : undefined,
        preco,
        descPct: Number(p.discount || 0),
        pmc: p.pmc ? Number(p.pmc) : null,
        estoque,
        codigo: p.code ? String(p.code) : null
      });
    }

    resultados.sort((a, b) => a.preco - b.preco);
    return resultados.slice(0, 60);
  }

  /**
   * Busca produtos na Profarma: MODO TURBO (catálogo em memória) com fallback para a busca na tela
   */
  async _executarBuscaNoPortal(termo) {
    try {
      const ok = await this._garantirCatalogo();
      if (ok) {
        return this._buscarNoCatalogoMemoria(termo);
      }
    } catch (e) {
      console.warn('[ProfarmaRobot] Fallback para busca na tela:', e.message);
    }
    return this._executarBuscaNoPortalDom(termo);
  }

  async _executarBuscaNoPortalDom(termo) {
    const searchInputSel = 'input[placeholder="O que você está buscando?"]';
    await this.page.waitForSelector(searchInputSel, { timeout: 10000 });

    // Limpa e foca o input sem depender de page.click
    await this.page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (el) {
        el.focus();
        if (typeof el.select === 'function') el.select();
      }
    }, searchInputSel).catch(() => {});
    await this.page.focus(searchInputSel).catch(() => {});
    await this.page.keyboard.down('Control');
    await this.page.keyboard.press('A');
    await this.page.keyboard.up('Control');
    await this.page.keyboard.press('Backspace');

    await this.page.type(searchInputSel, termo, { delay: 15 });

    // Clica especificamente no botão verde de busca (MuiButton-containedSuccess) ou último botão do container
    await this.page.evaluate((sel) => {
      const btnVerde = document.querySelector('button.MuiButton-containedSuccess');
      if (btnVerde) {
        btnVerde.click();
        return;
      }
      const input = document.querySelector(sel);
      if (input) {
        const container = input.closest('div').parentElement;
        const buttons = Array.from(container.querySelectorAll('button'));
        if (buttons.length > 0) buttons[buttons.length - 1].click();
      }
    }, searchInputSel);

    // Pequena espera para iniciar o estado de carregamento
    await new Promise(r => setTimeout(r, 400));

    // Aguarda finalizar "Carregando produtos"
    await this.page.waitForFunction(() => !document.body.innerText.includes('Carregando produtos'), {
      timeout: 15000
    }).catch(() => {});

    await new Promise(r => setTimeout(r, 600));

    // Extrai linhas da tabela de resultados da Profarma
    return await this.page.evaluate(() => {
      const texto = document.body.innerText || '';
      if (texto.includes('Nenhum resultado')) {
        return [];
      }

      // Na Profarma (modo LISTA), os itens vêm após o cabeçalho "Importado"
      const linhas = texto.split('\n').map(l => l.trim()).filter(Boolean);
      const resultados = [];

      for (let i = 0; i < linhas.length; i++) {
        // Procura um EAN de 8 a 14 dígitos
        if (/^\d{8,14}$/.test(linhas[i]) && i + 4 < linhas.length) {
          const eanLinha = linhas[i];
          const descLinha = linhas[i + 1] || '';
          const bloco = linhas.slice(i, i + 12);
          const semEstoque = bloco.some(b => b.toUpperCase().includes('AVISE-ME') || b.toUpperCase().includes('INDISPON'));

          let preco = null;
          let descPct = 0;

          for (let j = i + 2; j < Math.min(i + 8, linhas.length); j++) {
            const valStr = linhas[j];
            if (/^\d{1,4},\d{2}$/.test(valStr) && preco === null) {
              preco = parseFloat(valStr.replace('.', '').replace(',', '.'));
            } else if (/^\d{1,2}(\.\d+)?%$/.test(valStr) && descPct === 0) {
              descPct = parseFloat(valStr.replace('%', ''));
            }
          }

          if (preco !== null && preco > 0 && !semEstoque) {
            resultados.push({
              ean: eanLinha,
              descricao: descLinha,
              preco,
              descPct
            });
          }
        }
      }

      return resultados;
    });
  }

  /**
   * Consulta um EAN na Profarma (com fallback pelo nome/dosagem quando for genérico/similar de outro laboratório)
   */
  async cotarEAN(ean, descricaoProduto = '', opts = {}) {
    if (!this.page) throw new Error('Robô não iniciado.');

    try {
      const eanLimpo = String(ean || '').trim();
      if (!eanLimpo) return { fornecedor: 'PROFARMA', disponivel: false, preco: null, motivo: 'EAN_VAZIO' };

      // 1. Busca por EAN original no portal
      let itensEan = await this._executarBuscaNoPortal(eanLimpo);
      const eanDigitos = eanLimpo.replace(/\D/g, '');
      let itensCorrespondentes = (itensEan || []).filter(it => {
        if (!it.ean) return false;
        const itDigitos = String(it.ean).replace(/\D/g, '');
        return itDigitos === eanDigitos ||
               (itDigitos.length >= 8 && eanDigitos.length >= 8 && (itDigitos.endsWith(eanDigitos) || eanDigitos.endsWith(itDigitos)));
      });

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
          if (prep.termoBusca && prep.termoBusca.length >= 3) {
            const itensEssencia = await this._executarBuscaNoPortal(prep.termoBusca);
            for (const it of (itensEssencia || [])) {
              if (!todosCandidatos.some(existente => existente.ean && it.ean && String(existente.ean) === String(it.ean))) {
                todosCandidatos.push(it);
              }
            }
          }
        } catch (eGen) {
          console.warn('[ProfarmaRobot] Aviso na busca por essência:', eGen.message);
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
          fornecedor: 'PROFARMA',
          ean: eanLimpo,
          disponivel: false,
          preco: null,
          mensagem: 'Sem estoque ou não encontrado na Profarma'
        };
      }

      const isSubstituto = Boolean(vencedor.isSubstituto || (vencedor.ean && String(vencedor.ean).replace(/\D/g, '') !== eanDigitos));

      return {
        fornecedor: 'PROFARMA',
        ean: vencedor.ean, // EAN do vencedor para compra
        eanOriginal: eanLimpo,
        eanEncontrado: vencedor.ean,
        disponivel: true,
        descricao: vencedor.descricao,
        preco: vencedor.preco,
        laboratorio: vencedor.laboratorio || farmacoMatcher.extrairLaboratorio(vencedor.descricao),
        isSubstituto,
        isGenericoEquivalente: isSubstituto,
        precoOriginalEan: melhorEanOriginal ? melhorEanOriginal.preco : null,
        economiaReais: vencedor.economiaReais || (melhorEanOriginal && isSubstituto && melhorEanOriginal.preco > vencedor.preco ? Number((melhorEanOriginal.preco - vencedor.preco).toFixed(2)) : 0),
        economiaPct: vencedor.economiaPct || (melhorEanOriginal && isSubstituto && melhorEanOriginal.preco > vencedor.preco ? Number((((melhorEanOriginal.preco - vencedor.preco) / melhorEanOriginal.preco) * 100).toFixed(1)) : 0),
        todosConcorrentes: resultadoClassificacao.todosConcorrentes || [],
        descPct: vencedor.descPct || 0,
        mensagem: isSubstituto ? `Opção mais barata (${vencedor.laboratorio || ''} - R$ ${vencedor.preco.toFixed(2)})` : '',
        dataHora: new Date().toISOString()
      };

    } catch (err) {
      console.error(`[ProfarmaRobot] Erro ao cotar EAN ${ean}:`, err.message);
      return {
        fornecedor: 'PROFARMA',
        ean,
        disponivel: false,
        preco: null,
        erro: err.message
      };
    }
  }

  /**
   * Adiciona um produto ao carrinho da Profarma
   */
  async adicionarAoCarrinho(ean, quantidade, descricaoProduto = '') {
    if (!this.page) throw new Error('Robô Profarma não iniciado.');
    const qtdNum = Math.max(1, parseInt(quantidade) || 1);

    try {
      const eanLimpo = String(ean || '').trim();
      // A inclusão no carrinho precisa da linha do produto renderizada na tela -> usa a busca visual
      const itens = await this._executarBuscaNoPortalDom(eanLimpo);
      if (!itens || itens.length === 0) {
        return {
          sucesso: false,
          ean: eanLimpo,
          quantidade: qtdNum,
          motivo: 'Produto indisponível ou não localizado na Profarma'
        };
      }

      if (descricaoProduto && itens[0]?.descricao) {
        const checagem = validarCorrespondenciaProduto(descricaoProduto, itens[0].descricao);
        if (!checagem.valido) {
          console.warn(`[ProfarmaRobot] ⛔ Rejeitando adição ao carrinho Profarma: esperado "${descricaoProduto}" vs encontrado "${itens[0].descricao}" (${checagem.motivo})`);
          return {
            sucesso: false,
            ean: eanLimpo,
            quantidade: qtdNum,
            motivo: `Incompatível no portal Profarma: ${checagem.motivo}`
          };
        }
      }

      // Localiza o input do produto (que não seja a barra de busca principal)
      const inputElement = await this.page.$('input.MuiOutlinedInput-input:not([placeholder*="buscando"])');
      if (!inputElement) {
        return {
          sucesso: false,
          ean: eanLimpo,
          quantidade: qtdNum,
          motivo: 'Campo de quantidade não encontrado na tabela de produtos da Profarma'
        };
      }

      // Foca, limpa e digita a quantidade desejada + Enter para submeter imediatamente
      await inputElement.evaluate(el => {
        el.focus();
        if (typeof el.select === 'function') el.select();
      });
      await this.page.keyboard.press('Backspace');
      await this.page.keyboard.type(String(qtdNum), { delay: 30 });
      await this.page.keyboard.press('Enter');

      await new Promise(r => setTimeout(r, 1800));

      console.log(`[ProfarmaRobot] ✅ EAN ${eanLimpo} - ${qtdNum} un adicionado com sucesso via Enter no input!`);
      return {
        sucesso: true,
        ean: eanLimpo,
        quantidade: qtdNum,
        motivo: 'Adicionado com sucesso no carrinho da Profarma'
      };
    } catch (err) {
      return {
        sucesso: false,
        ean,
        quantidade: qtdNum,
        motivo: 'Erro ao adicionar item Profarma: ' + err.message
      };
    }
  }

  /**
   * Importa um lote de produtos no carrinho via modal/arquivo CSV oficial da Profarma
   * Cabeçalho obrigatório: "Codigo/EAN;Quantidade"
   * @param {string} caminhoArquivo
   * @returns {Promise<{ sucesso: boolean, totalItens?: number, detalhes?: any }>}
   */
  async importarCarrinhoArquivo(caminhoArquivo) {
    if (!this.page) throw new Error('Robô Profarma não iniciado.');

    try {
      console.log('[ProfarmaRobot] Abrindo modal de importação...');
      await this.page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const btn = btns.find(b => (b.innerText || '').trim() === 'Importação');
        if (btn) btn.click();
      });
      await new Promise(r => setTimeout(r, 2000));

      const inputFile = await this.page.$('input[type="file"]');
      if (!inputFile) {
        throw new Error('Campo input[type="file"] não encontrado na tela da Profarma.');
      }

      console.log(`[ProfarmaRobot] Anexando arquivo ${caminhoArquivo}...`);
      await inputFile.uploadFile(caminhoArquivo);
      await new Promise(r => setTimeout(r, 2500));

      console.log('[ProfarmaRobot] Clicando em ENVIAR para processar importação...');
      let importResult = null;
      const respPromise = new Promise(resolve => {
        const handler = async res => {
          if (res.url().includes('import-order-file')) {
            try {
              const json = await res.json();
              resolve(json);
            } catch (e) {
              resolve(null);
            }
          }
        };
        this.page.on('response', handler);
        setTimeout(() => resolve(null), 15000);
      });

      await this.page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const btnEnviar = btns.find(b => (b.innerText || '').trim().toUpperCase() === 'ENVIAR');
        if (btnEnviar) btnEnviar.click();
      });

      importResult = await respPromise;
      await new Promise(r => setTimeout(r, 3000));

      if (importResult && importResult.status === 'SUCCESS') {
        const qtdSucesso = (importResult.dados && importResult.dados.successItems) ? importResult.dados.successItems.length : 0;
        console.log(`[ProfarmaRobot] ✅ Importação concluída com sucesso: ${qtdSucesso} itens importados!`);
        return {
          sucesso: true,
          totalItens: qtdSucesso,
          detalhes: importResult.dados
        };
      } else {
        const msg = importResult?.message || 'Falha desconhecida no retorno da importação da Profarma';
        console.warn(`[ProfarmaRobot] ⚠️ Retorno da importação: ${msg}`);
        return {
          sucesso: false,
          motivo: msg,
          detalhes: importResult
        };
      }
    } catch (err) {
      console.error('[ProfarmaRobot] Erro ao importar carrinho via arquivo:', err.message);
      throw err;
    }
  }

  /**
   * Conta quantos itens existem no carrinho da Profarma
   * @returns {Promise<number>}
   */
  async contarItensCarrinho() {
    if (!this.page) throw new Error('Robô Profarma não iniciado.');
    try {
      const qtd = await this.page.evaluate(() => {
        // 1. Procura especificamente o botão do carrinho de compras
        const btnCart = document.querySelector('button[aria-label="Abrir Carrinho de Compras"], button[aria-label*="Carrinho" i]');
        if (btnCart) {
          const t = (btnCart.innerText || '').trim();
          // Se o texto for "R$ 0,00" ou "0\n\nR$ 0,00", está vazio
          if (t === 'R$ 0,00' || t.includes('0,00') && !t.match(/R\$\s*[1-9]/)) {
            return 0;
          }

          // Se tem valor monetário diferente de 0, tenta ler a badge ou deduzir
          const m = t.match(/^(\d+)\s*(?:\n+|\s+)*R\$/i);
          if (m) return parseInt(m[1], 10);

          const badge = btnCart.querySelector('[class*="MuiBadge-badge"]');
          if (badge && badge.innerText.trim()) {
            const num = parseInt(badge.innerText.trim(), 10);
            if (!isNaN(num)) return num;
          }

          // Se há valor em R$ maior que zero, tem ao menos 1 item
          if (t.includes('R$')) return 1;
        }

        // Se estiver na tela de /carrinho-compras, lê o total de itens
        const corpo = document.body ? document.body.innerText : '';
        const mTotal = corpo.match(/Total\s*\(\s*(\d+)\s*itens?\s*\)/i);
        if (mTotal) {
          return parseInt(mTotal[1], 10);
        }

        if (corpo.includes('Carrinho de compras atualizado!\nTotal (0 itens)') || corpo.includes('Total (0 itens)')) {
          return 0;
        }

        return 0;
      });

      return qtd;
    } catch (err) {
      console.error('[ProfarmaRobot] Erro ao contar itens no carrinho:', err.message);
      throw err;
    }
  }

  /**
   * Limpa o carrinho da Profarma e confirma 0 itens
   * @returns {Promise<{ sucesso: boolean, itensRestantes: number }>}
   */
  async limparCarrinho() {
    if (!this.page) throw new Error('Robô Profarma não iniciado.');
    try {
      let qtdInicial = await this.contarItensCarrinho();
      if (qtdInicial === 0) {
        console.log('[ProfarmaRobot] Carrinho já está 100% vazio (0 itens / R$ 0,00).');
        return { sucesso: true, itensRestantes: 0 };
      }

      console.log(`[ProfarmaRobot] Limpando carrinho com itens... Acessando /carrinho-compras...`);
      await this.page.goto('https://pedido.profarma.com.br/carrinho-compras', { waitUntil: 'networkidle2', timeout: 25000 }).catch(() => {});
      await new Promise(r => setTimeout(r, 2000));

      let tentativas = 0;
      while (tentativas < 50) {
        tentativas++;
        // Procura os botões de Menos (-) que decrementam/removem os itens
        const clicouMenos = await this.page.evaluate(() => {
          const botoes = Array.from(document.querySelectorAll('button'));
          const btnMenos = botoes.find(b => {
            const path = b.querySelector('svg path');
            return path && path.getAttribute('d') && path.getAttribute('d').includes('104.11');
          });
          if (btnMenos) {
            btnMenos.click();
            return true;
          }
          return false;
        });

        if (!clicouMenos) break;
        await new Promise(r => setTimeout(r, 1200));

        // Confirma modal de diálogo caso apareça
        await this.page.evaluate(() => {
          const dialog = document.querySelector('[role="dialog"]');
          if (dialog) {
            const btns = Array.from(dialog.querySelectorAll('button'));
            const btnConf = btns.find(b => ['sim', 'confirmar', 'excluir', 'remover', 'ok'].includes((b.innerText || '').trim().toLowerCase()));
            if (btnConf) btnConf.click();
          }
        });

        await new Promise(r => setTimeout(r, 800));

        // Verifica se já zerou
        const zerou = await this.page.evaluate(() => {
          const t = document.body ? document.body.innerText : '';
          return t.includes('Total (0 itens)') || t.includes('Carrinho vazio');
        });
        if (zerou) break;
      }

      // Volta para a tela de novo pedido
      await this.page.goto('https://pedido.profarma.com.br/novo-pedido', { waitUntil: 'networkidle2', timeout: 25000 }).catch(() => {});
      await new Promise(r => setTimeout(r, 1500));

      const qtdFinal = await this.contarItensCarrinho();
      if (qtdFinal === 0) {
        console.log('[ProfarmaRobot] ✅ Carrinho da Profarma esvaziado com sucesso (0 itens).');
        return { sucesso: true, itensRestantes: 0 };
      } else {
        throw new Error(`Carrinho da Profarma ainda possui ${qtdFinal} itens após tentativa de limpeza.`);
      }
    } catch (err) {
      console.error('[ProfarmaRobot] Erro ao limpar carrinho:', err.message);
      throw err;
    }
  }

  /**
   * Lista pedidos recentes dos últimos N dias na Profarma
   */
  async listarPedidosRecentes(dias = 15) {
    if (!this.page) throw new Error('Robô Profarma não iniciado.');
    try {
      const hoje = new Date();
      const inicio = new Date(hoje.getTime() - dias * 86400000);
      const startDate = inicio.toISOString().slice(0, 10);
      const endDate = hoje.toISOString().slice(0, 10);

      let apiPedidos = null;
      const onResp = async (res) => {
        if (res.url().includes('/api/odata/order-status')) {
          try {
            const j = await res.json();
            if (Array.isArray(j?.dados)) apiPedidos = j.dados;
          } catch (_) {}
        }
      };
      this.page.on('response', onResp);

      await this.page.goto('https://pedido.profarma.com.br/pedidos', { waitUntil: 'networkidle2', timeout: 25000 }).catch(() => {});
      await new Promise(r => setTimeout(r, 2500));
      this.page.off('response', onResp);

      if (!Array.isArray(apiPedidos)) {
        apiPedidos = await this.page.evaluate(async (sd, ed) => {
          let subsidiary = 'MG01';
          let idEstablishment = '232752';
          try {
            const estResp = await fetch('/api/salesforce/establishments', { credentials: 'include' });
            if (estResp.ok) {
              const estJson = await estResp.json().catch(() => null);
              const first = Array.isArray(estJson?.dados) ? estJson.dados[0] : null;
              if (first?.subsidiary) subsidiary = first.subsidiary;
              if (first?.id) idEstablishment = String(parseInt(first.id, 10) || first.id);
            }
          } catch (_) {}
          const r = await fetch(`/api/odata/order-status?startDate=${sd}&endDate=${ed}&subsidiary=${encodeURIComponent(subsidiary)}&idEstablishment=${encodeURIComponent(idEstablishment)}`, { credentials: 'include' });
          if (!r.ok) return null;
          const j = await r.json().catch(() => null);
          return Array.isArray(j?.dados) ? j.dados : null;
        }, startDate, endDate);
      }

      if (!Array.isArray(apiPedidos)) {
        return pedidosHelper.criarRespostaPedidos({ sucesso: false, erro: 'Falha ao consultar order-status na Profarma.' });
      }

      const pedidos = [];
      for (const p of apiPedidos) {
        const dataPedido = pedidosHelper.extrairDataIso(p.dateOrder);
        if (!pedidosHelper.dentroJanelaDias(dataPedido, dias)) continue;

        const numeroPedido = String(p.sapCode || p.orderCode || p.idocCode || '').trim();
        if (!numeroPedido) continue;

        const invoices = Array.isArray(p.invoice) ? p.invoice : [];
        const nfs = invoices.map(inv => String(inv.invoiceNumber || '').trim()).filter(Boolean);
        const notaFiscal = nfs.length > 0 ? nfs.join('/') : null;
        const stage = String(p.stage || '').trim();
        const statusRaw = String(p.status || '').trim();
        const statusPortal = [statusRaw, stage].filter(Boolean).join(' • ') || 'Pedido Aceito';

        // Extrai itens diretamente da tabela SSR em /detalhe-pedido/...
        let itens = [];
        if (p.orderCode && p.process) {
          try {
            await this.page.goto(
              `https://pedido.profarma.com.br/detalhe-pedido/${encodeURIComponent(p.orderCode)}?process=${encodeURIComponent(p.process)}&seq=${encodeURIComponent(p.seq || '1')}`,
              { waitUntil: 'networkidle2', timeout: 15000 }
            ).catch(() => {});
            await this.page.waitForSelector('table tbody tr', { timeout: 6000 }).catch(() => {});
            await new Promise(r => setTimeout(r, 800));

            const rawItens = await this.page.evaluate(() => {
              const out = [];
              const trs = Array.from(document.querySelectorAll('table tbody tr'));
              for (const tr of trs) {
                const cells = Array.from(tr.querySelectorAll('th, td')).map(c => (c.innerText || '').replace(/\s+/g, ' ').trim());
                const eanIdx = cells.findIndex(c => /^\d{8,14}$/.test(c));
                if (eanIdx < 0) continue;

                const ean = cells[eanIdx];
                const statusTxt = eanIdx >= 1 ? cells[eanIdx - 1] : '';

                let descricao = '';
                const thEl = tr.querySelector('th');
                if (thEl && (thEl.innerText || '').trim()) {
                  descricao = (thEl.innerText || '').replace(/\s+/g, ' ').trim();
                }
                if (!descricao) {
                  const prefixCells = cells.slice(0, Math.max(0, eanIdx - 1)).filter(Boolean);
                  if (prefixCells.length > 0) descricao = prefixCells[0];
                }
                if (!descricao && statusTxt) {
                  const fullTxt = (tr.innerText || '').replace(/\s+/g, ' ').trim();
                  const idxSt = fullTxt.indexOf(statusTxt);
                  if (idxSt > 0) descricao = fullTxt.slice(0, idxSt).trim();
                }

                const qtdPedido = parseInt(cells[eanIdx + 1], 10) || 1;
                const qtdFatRaw = parseInt(cells[eanIdx + 2], 10);
                const qtdFaturado = Number.isNaN(qtdFatRaw) ? qtdPedido : qtdFatRaw;
                const valStr = String(cells[eanIdx + 3] || '0').replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.');
                const subtotal = Number((parseFloat(valStr) || 0).toFixed(2));
                const denom = qtdFaturado > 0 ? qtdFaturado : qtdPedido;
                const precoUnitario = denom > 0 && subtotal > 0 ? Number((subtotal / denom).toFixed(2)) : 0;

                out.push({
                  ean,
                  statusTxt,
                  descricao,
                  qtdPedido,
                  qtdFaturado,
                  precoUnitario,
                  subtotal
                });
              }
              return out;
            });

            if (Array.isArray(rawItens) && rawItens.length > 0) {
              itens = rawItens.map((it) =>
                pedidosHelper.normalizarItemPedidoPortal({
                  ean: it.ean,
                  descricao: it.descricao || `Item EAN ${it.ean}`,
                  quantidadeSolicitada: it.qtdPedido,
                  quantidadeAtendida: it.qtdFaturado,
                  precoUnitario: it.precoUnitario,
                  subtotal: it.subtotal
                })
              );
            }
          } catch (_) {}
        }

        pedidos.push({
          numeroPedido,
          notaFiscal,
          canal: p.origin ? String(p.origin).trim() : 'ProfarmaON',
          segmento: p.orderCode ? `Portal ${p.orderCode}` : null,
          dataPedido: dataPedido || endDate,
          dataEntrega: null,
          statusPortal,
          statusBelinha: pedidosHelper.classificarStatusBelinha(statusPortal, false, null),
          valorTotal: Number(Number(p.value || 0).toFixed(2)),
          prazoPagamento: p.conditionPayment?.description ? String(p.conditionPayment.description).trim() : null,
          vendedor: p.origin || 'ProfarmaON',
          itens
        });
      }

      return pedidosHelper.criarRespostaPedidos({ sucesso: true, pedidos });
    } catch (err) {
      return pedidosHelper.criarRespostaPedidos({ sucesso: false, erro: err.message });
    }
  }

  /**
   * Captura banners de promoções/feirões e itens promocionais da Profarma (Vigia de Promoções)
   */
  async capturarPromocoesBanners() {
    if (!this.page) return [];
    const campanhas = [];
    try {
      // 1. Verifica banners na home (ex: Feirão, Lança+, Campanhas)
      await this.page.goto('https://pedido.profarma.com.br/', { waitUntil: 'networkidle2', timeout: 25000 }).catch(() => {});
      await new Promise(r => setTimeout(r, 2000));

      const bannersInfo = await this.page.evaluate(() => {
        const imgs = Array.from(document.querySelectorAll('img')).filter(img => {
          const w = img.naturalWidth || img.width || 0;
          const alt = (img.alt || '').toLowerCase();
          const src = (img.src || '').toLowerCase();
          return w >= 250 || /banner|feir|promo|oferta|campanha/i.test(alt + ' ' + src);
        });
        return imgs.slice(0, 4).map(img => ({
          titulo: (img.alt || '').trim() || 'Banner Promocional Profarma',
          bannerUrl: img.src || null
        }));
      });

      // 2. Carrega catálogo em memória e extrai itens em oferta / alto desconto / campanha
      await this._garantirCatalogo().catch(() => {});
      const itensPromo = [];
      if (Array.isArray(this.catalogo) && this.catalogo.length > 0) {
        for (const it of this.catalogo) {
          const preco = Number(it.preco || it.precoLiquido || it.valor || 0);
          const descPct = Number(it.desconto || it.percentualDesconto || 0);
          const ean = String(it.ean || it.codigoBarras || '').replace(/\D/g, '');
          const emEstoque = it.disponivel !== false && it.semEstoque !== true;
          if (ean.length >= 8 && preco > 0 && emEstoque && (descPct >= 25 || it.promocao || it.campanha || it.feirao)) {
            itensPromo.push({
              ean,
              descricao: String(it.descricao || it.nome || '').trim(),
              laboratorio: String(it.laboratorio || it.fabricante || '').trim(),
              preco
            });
          }
        }
      }

      if (itensPromo.length > 0) {
        const primeiroBanner = bannersInfo[0] || {};
        campanhas.push({
          titulo: primeiroBanner.titulo || 'Feirão / Ofertas Profarma',
          bannerUrl: primeiroBanner.bannerUrl || null,
          itens: itensPromo
        });
      }
    } catch (err) {
      console.warn('[ProfarmaRobot] Aviso capturarPromocoesBanners:', err.message);
    }
    return campanhas;
  }

  async fechar() {
    if (this.browser) {
      console.log('[ProfarmaRobot] Encerrando navegador...');
      await this.browser.close().catch(() => {});
      this.browser = null;
      this.page = null;
    }
  }
}

module.exports = { ProfarmaRobot };
