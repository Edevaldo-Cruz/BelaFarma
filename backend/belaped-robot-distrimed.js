const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const os = require('os');
const farmacoMatcher = require('./belaped-farmaco-matcher');
const motorEssencia = require('./belaped-motor-essencia');
const pedidosHelper = require('./belaped-pedidos-helper');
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
    'MEDIX', 'BRASIL', 'UN', 'UNID', 'CX', 'PDA', 'POM', 'CR', 'CREME'
  ]);

  const tokens = s.split(/\s+/).filter(t => t.length >= 2 && !stopWords.has(t));
  return tokens.slice(0, 2).join(' ');
}

/**
 * Módulo de Automação e Raspagem B2B da Distrimed (BelaPed)
 * Plataforma: Inovação Distrimed (inovacao.distrimed.com.br)
 */
class DistrimedRobot {
  constructor(options = {}) {
    this.usuario = options.usuario || requiredEnv('BELAPED_DISTRIMED_USUARIO');
    this.senha = options.senha || requiredEnv('BELAPED_DISTRIMED_SENHA');
    this.headless = options.headless !== undefined ? options.headless : true;
    this.browser = null;
    this.page = null;
  }

  async iniciar() {
    const execPath = findChromeExecutable();
    const tempUserDataDir = path.join(os.tmpdir(), 'puppeteer_distrimed_' + Date.now());
    console.log(`[DistrimedRobot] Iniciando navegador Puppeteer (${execPath || 'default'})...`);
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

    this.apiParams = { codCliente: optionalEnv('BELAPED_DISTRIMED_COD_CLIENTE', '022132'), tabelaPreco: optionalEnv('BELAPED_DISTRIMED_TABELA_PRECO', '1'), idCarrinho: optionalEnv('BELAPED_DISTRIMED_ID_CARRINHO', '022132-1') };
    this.apiHeaders = {};

    // Otimização de Performance: Bloqueia imagens, mídias e fontes para cotações ultra-rápidas
    // e captura parâmetros e headers dinâmicos da API (codCliente, tabelaPreco, idCarrinho, authorization)
    await this.page.setRequestInterception(true);
    this.page.on('request', (req) => {
      const url = req.url();
      if (url.includes('/api/geral/produtos') || url.includes('/api/')) {
        try {
          const h = req.headers();
          if (h['authorization']) this.apiHeaders['authorization'] = h['authorization'];
          if (h['x-access-token']) this.apiHeaders['x-access-token'] = h['x-access-token'];
          if (h['token']) this.apiHeaders['token'] = h['token'];
          if (url.includes('/api/geral/produtos')) {
            const u = new URL(url);
            if (u.searchParams.get('codCliente')) this.apiParams.codCliente = u.searchParams.get('codCliente');
            if (u.searchParams.get('tabelaPreco')) this.apiParams.tabelaPreco = u.searchParams.get('tabelaPreco');
            if (u.searchParams.get('idCarrinho')) this.apiParams.idCarrinho = u.searchParams.get('idCarrinho');
            this.apiHeaders = { ...h };
          }
        } catch (_) {}
      }
      const type = req.resourceType();
      if (type === 'image' || type === 'media' || type === 'font') {
        req.abort();
      } else {
        req.continue();
      }
    });

    console.log('[DistrimedRobot] Acessando autenticação da Distrimed...');
    await this.page.goto('https://inovacao.distrimed.com.br/login?referencia=/produtos', {
      waitUntil: 'domcontentloaded',
      timeout: 45000
    });

    console.log('[DistrimedRobot] Efetuando login...');
    await this.page.waitForSelector('input[name="usuario"]', { timeout: 20000 });
    await this.page.type('input[name="usuario"]', this.usuario, { delay: 5 });
    await this.page.type('input[senha="senha"]', this.senha, { delay: 5 }).catch(async () => {
      await this.page.type('input[name="senha"]', this.senha, { delay: 5 });
    });

    await this.page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('Entrar'));
      if (btn) btn.click();
    });

    await new Promise(r => setTimeout(r, 5000));

    if (!this.page.url().includes('/produtos')) {
      await this.page.goto('https://inovacao.distrimed.com.br/produtos', {
        waitUntil: 'networkidle2',
        timeout: 35000
      });
    }

    console.log('[DistrimedRobot] Login efetuado com sucesso!');

    // Garante que a condição comercial PADRÃO seja ativada e confirmada
    await this.ativarCondicaoPadrao();
    return true;
  }

  /**
   * Garante que a condição comercial PADRÃO está ativa e confirmada para exibição de preços
   */
  async ativarCondicaoPadrao() {
    return this.selecionarCondicaoComercial('PADRÃO');
  }

  /**
   * Seleciona e confirma uma condição comercial na modal da Distrimed (ex: PADRÃO, PHARMALINK - UNILEVER, NIVEA, etc.)
   */
  async selecionarCondicaoComercial(nomeCondicao = 'PADRÃO') {
    try {
      const alvo = String(nomeCondicao || 'PADRÃO').toUpperCase().trim();
      const condicaoAtual = await this.page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('sell'));
        return btn ? btn.innerText.toUpperCase() : '';
      });

      if (condicaoAtual.includes('NENHUMA') || !condicaoAtual.includes(alvo)) {
        console.log(`[DistrimedRobot] Alternando condição comercial para: "${alvo}"...`);
        await this.page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('sell'));
          if (btn) btn.click();
        });
        await new Promise(r => setTimeout(r, 1200));

        // Clica no item correspondente da lista na modal
        const clicou = await this.page.evaluate((termo) => {
          const itens = Array.from(document.querySelectorAll('li, div, button, span, [role="option"]'));
          const exato = itens.find(el => (el.innerText || '').trim().toUpperCase() === termo);
          if (exato) {
            exato.click();
            return true;
          }
          const parcial = itens.find(el => (el.innerText || '').trim().toUpperCase().includes(termo));
          if (parcial) {
            parcial.click();
            return true;
          }
          return false;
        }, alvo);

        if (!clicou) {
          console.warn(`[DistrimedRobot] Opção comercial "${alvo}" não encontrada na modal da Distrimed.`);
          // Fecha modal se estiver aberta
          await this.page.evaluate(() => {
            const btnClose = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('close'));
            if (btnClose) btnClose.click();
          });
          return false;
        }

        await new Promise(r => setTimeout(r, 800));

        // Clica no botão Confirmar da modal de condição de preços
        await this.page.evaluate(() => {
          const btnConfirmar = document.querySelector('button.botao-confirmar') ||
            Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('Confirmar'));
          if (btnConfirmar) btnConfirmar.click();
        });
        await new Promise(r => setTimeout(r, 2500));

        // Fecha eventual aviso "Entendido"
        await this.page.evaluate(() => {
          const btnEntendido = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('Entendido'));
          if (btnEntendido) btnEntendido.click();
        });

        console.log(`[DistrimedRobot] Condição comercial "${alvo}" confirmada com sucesso!`);
        return true;
      }
      return true;
    } catch (e) {
      console.warn('[DistrimedRobot] Aviso ao ajustar condição de preço:', e.message);
      return false;
    }
  }

  async buscarTermo(termo) {
    return await this._buscarNoCatalogo(termo);
  }

  async _buscarNoCatalogo(termo) {
    if (!this.page || !termo) return [];

    // 1. MODO TURBO: Requisição direta na API JSON da Distrimed (~300ms)
    const params = this.apiParams || { codCliente: optionalEnv('BELAPED_DISTRIMED_COD_CLIENTE', '022132'), tabelaPreco: optionalEnv('BELAPED_DISTRIMED_TABELA_PRECO', '1'), idCarrinho: optionalEnv('BELAPED_DISTRIMED_ID_CARRINHO', '022132-1') };
    const headers = this.apiHeaders || {};
    try {
      const resApi = await this.page.evaluate(async (termoBusca, p, h) => {
        try {
          const fetchHeaders = { accept: 'application/json, text/plain, */*' };
          if (h && h.authorization) fetchHeaders.authorization = h.authorization;
          if (h && h['x-access-token']) fetchHeaders['x-access-token'] = h['x-access-token'];
          if (h && h.token) fetchHeaders.token = h.token;

          // Tenta também recuperar token do localStorage/sessionStorage caso não tenha sido interceptado ainda
          if (!fetchHeaders.authorization) {
            for (const st of [localStorage, sessionStorage]) {
              for (let i = 0; i < st.length; i++) {
                const k = st.key(i);
                const val = st.getItem(k) || '';
                if (val.startsWith('eyJ')) {
                  fetchHeaders.authorization = `Bearer ${val}`;
                  break;
                }
                if (val.includes('"token"') || val.includes('"accessToken"')) {
                  try {
                    const parsed = JSON.parse(val);
                    const tk = parsed.token || parsed.accessToken || parsed.jwt;
                    if (tk) {
                      fetchHeaders.authorization = tk.startsWith('Bearer') ? tk : `Bearer ${tk}`;
                      break;
                    }
                  } catch (_) {}
                }
              }
            }
          }

          const url = `/api/geral/produtos?pagina=0&mostrarCarrinho=false&pesquisa=${encodeURIComponent(termoBusca)}&ordenacao=vendidos&codCliente=${p.codCliente}&tabelaPreco=${p.tabelaPreco}&idCarrinho=${p.idCarrinho}`;
          const resp = await fetch(url, { method: 'GET', headers: fetchHeaders, credentials: 'include' });
          if (!resp.ok) return { ok: false, status: resp.status };
          const data = await resp.json();
          if (!data || data.erro || !Array.isArray(data.dados)) return { ok: false };

          function calcularPrecoNFDistrimed(item, qtd = 1) {
            let precoBase = Number(item.preco || 0);
            let desconto = Number(item.desconto || 0);
            if (Array.isArray(item.precos) && item.precos.length > 0) {
              const faixas = [...item.precos].sort((a, b) => Number(a.faixa || 0) - Number(b.faixa || 0));
              const faixaAdequada = faixas.find(f => Number(f.faixa || 0) >= qtd) || faixas[0];
              if (faixaAdequada && Number(faixaAdequada.preco) > 0) {
                precoBase = Number(faixaAdequada.preco);
                if (faixaAdequada.desconto) desconto = Number(faixaAdequada.desconto);
              }
            }

            // Cálculo oficial de ST da Distrimed (fórmula nativa extraída do frontend da Distrimed)
            const n = precoBase;
            const r = Number(item.mcAliquotaIcms || 0);
            const a = Number(item.mcAliquotaSt || 0);
            const o = Number(item.mcFem || 0);
            const i = Number(item.mcMva || 0);
            const s = {
              0: 0,
              1: (n + n * i) * (a + o) - n * r,
              2: Number(item.mcValorIcm || 0) * 1 * (a + o) - n * 1 * r,
              3: 0,
              4: Number(item.mcValorStTts || 0)
            };
            const modo = Number(item.mcCalculoVendaSt || 0);
            const valorSt = Math.max(0, Number(s[modo] || 0));
            const precoNF = Number((n + valorSt).toFixed(2));

            return { precoNF, precoBase, valorSt, desconto };
          }

          const encontrados = [];
          for (const item of data.dados) {
            const estUpper = String(item.estoque || '').toUpperCase();
            if (
              item.semEstoque === true ||
              estUpper.includes('SEM ESTOQUE') ||
              estUpper.includes('INDISPON') ||
              estUpper.includes('ESGOTADO')
            ) {
              continue;
            }
            const calc = calcularPrecoNFDistrimed(item, 1);
            if (calc.precoNF > 0) {
              encontrados.push({
                ean: item.ean ? String(item.ean).trim() : '',
                descricao: item.descricao || '',
                laboratorio: item.grupo ? String(item.grupo).replace(/\s*GEN\.?$/i, '').trim() : undefined,
                preco: calc.precoNF,
                preco_nf: calc.precoNF,
                preco_liquido: calc.precoBase,
                valor_st: calc.valorSt,
                pmc: item.pmc ? Number(item.pmc) : null,
                desconto: calc.desconto,
                codigo: item.codProduto ? String(item.codProduto) : null
              });
            }
          }
          return { ok: true, encontrados };
        } catch (err) {
          return { ok: false, error: err.message };
        }
      }, String(termo).trim(), params, headers);

      if (resApi && resApi.ok && Array.isArray(resApi.encontrados)) {
        return resApi.encontrados;
      }
    } catch (apiErr) {
      console.warn('[DistrimedRobot] Fallback para DOM após aviso na API direta:', apiErr.message);
    }

    // 2. FALLBACK DOM: Caso a chamada direta falhe
    const searchSel = 'input[placeholder*="Pesquise por: produtos"]';
    await this.page.waitForSelector(searchSel, { timeout: 15000 });

    // Limpa e foca o input de forma garantida sem depender de page.click
    await this.page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (el) {
        el.focus();
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (typeof el.select === 'function') el.select();
      }
    }, searchSel).catch(() => {});

    await this.page.focus(searchSel).catch(() => {});
    await this.page.keyboard.down('Control');
    await this.page.keyboard.press('A');
    await this.page.keyboard.up('Control');
    await this.page.keyboard.press('Backspace');

    await this.page.type(searchSel, termo, { delay: 10 });
    await this.page.keyboard.press('Enter');

    // Clica também no botão de busca da Distrimed (botão "Buscar" com ícone de lupa)
    await this.page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const btnBuscar = btns.find(b => (b.innerText || '').trim().toUpperCase().includes('BUSCAR'));
      if (btnBuscar) btnBuscar.click();
    }).catch(() => {});

    // Espera a resposta da busca
    await new Promise(r => setTimeout(r, 1600));

    return await this.page.evaluate(() => {
      const bodyText = document.body.innerText || '';
      const idxImportar = bodyText.indexOf('Importar');
      const areaProdutos = idxImportar >= 0 ? bodyText.slice(idxImportar) : bodyText;

      if (
        areaProdutos.includes('Produto não encontrado') ||
        areaProdutos.includes('Nenhum produto') ||
        areaProdutos.includes('não encontramos nenhum produto')
      ) {
        return [];
      }

      // Na Distrimed, cada card começa com "VAL. DD/MM/AAAA"
      const blocos = areaProdutos.split(/VAL\.\s*\d{2}\/\d{2}\/\d{4}/).slice(1);
      const encontrados = [];

      for (const bloco of blocos) {
        const blocoUpper = bloco.toUpperCase();

        // 🚨 VERIFICAÇÃO CRÍTICA DE ESTOQUE:
        // Na Distrimed, produtos esgotados exibem o botão "Avise-me quando chegar" ou "Sem estoque"
        const semEstoque =
          blocoUpper.includes('AVISE-ME') ||
          blocoUpper.includes('AVISE ME') ||
          blocoUpper.includes('SEM ESTOQUE') ||
          blocoUpper.includes('INDISPONÍVEL') ||
          blocoUpper.includes('INDISPONIVEL') ||
          blocoUpper.includes('ESGOTADO') ||
          blocoUpper.includes('PRODUTO NÃO DISPONÍVEL');

        if (semEstoque) {
          // PRODUTO SEM ESTOQUE: O preço no card é apenas de catálogo, não pode ser comprado!
          continue;
        }

        const linhas = bloco.split('\n').map(l => l.trim()).filter(Boolean);
        let eanCard = '';
        let descricaoCard = '';
        let precoUnit = null;
        let precoComSt = null;

        for (let i = 0; i < linhas.length; i++) {
          const l = linhas[i];
          if (l.startsWith('EAN:')) {
            eanCard = l.replace('EAN:', '').split('/')[0].trim();
          } else if (l.includes('Preço + ST:') || l.includes('Preco + ST:')) {
            const mSt = l.match(/R\$\s*([\d\.,]+)/i);
            if (mSt) precoComSt = parseFloat(mSt[1].replace(/\./g, '').replace(',', '.'));
          } else if (/^R\$\s*[\d.,]+$/.test(l)) {
            const num = parseFloat(l.replace('R$', '').trim().replace(/\./g, '').replace(',', '.'));
            if (!isNaN(num) && num > 0 && precoUnit === null) {
              precoUnit = num;
              if (i > 0 && !linhas[i - 1].startsWith('PMC')) {
                descricaoCard = linhas[i - 1];
              } else if (i > 1) {
                descricaoCard = linhas[i - 1];
              }
            }
          }
        }

        const precoFinalNF = (precoComSt && precoComSt > 0) ? precoComSt : precoUnit;

        if (precoFinalNF !== null && precoFinalNF > 0) {
          encontrados.push({
            ean: eanCard,
            descricao: descricaoCard,
            preco: precoFinalNF,
            preco_nf: precoFinalNF,
            preco_liquido: precoUnit,
            valor_st: precoComSt && precoUnit ? Number((precoComSt - precoUnit).toFixed(2)) : 0
          });
        }
      }

      return encontrados;
    });
  }

  /**
   * Consulta um EAN no catálogo da Distrimed com validação estrita de EAN,
   * suporte a busca por princípio ativo/genérico mais barato e validação de equivalência
   */
  async cotarEAN(ean, descricaoProduto = '', opts = {}) {
    if (!this.page) throw new Error('Robô Distrimed não iniciado.');

    try {
      const eanLimpo = String(ean || '').trim();
      if (!eanLimpo) return { fornecedor: 'DISTRIMED', disponivel: false, preco: null };

      // 1. Busca exata por EAN primeiro
      let itensEan = await this._buscarNoCatalogo(eanLimpo);

      const eanDigitos = eanLimpo.replace(/\D/g, '');
      let itensCorrespondentes = itensEan.filter(it => {
        if (!it.ean) return false;
        const eanCardDigitos = String(it.ean).replace(/\D/g, '');
        return eanCardDigitos === eanDigitos ||
               (eanCardDigitos.length >= 8 && eanDigitos.length >= 8 && (eanCardDigitos.endsWith(eanDigitos) || eanDigitos.endsWith(eanCardDigitos)));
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
            const itensEssencia = await this._buscarNoCatalogo(prep.termoBusca);
            for (const it of itensEssencia) {
              if (!todosCandidatos.some(existente => existente.ean && it.ean && String(existente.ean) === String(it.ean))) {
                todosCandidatos.push(it);
              }
            }
          }
        } catch (eGen) {
          console.warn('[DistrimedRobot] Aviso na busca por essência:', eGen.message);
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

      // Validação Estrita de EAN: Se o produto original existir e não houver solicitação explícita de substituição,
      // a cotação oficial SEMPRE preserva o produto e preço do EAN original pesquisado
      const vencedor = (melhorEanOriginal && !opts.aceitarSubstituto)
        ? melhorEanOriginal
        : (resultadoClassificacao.vencedor || melhorEanOriginal);

      if (!vencedor) {
        return {
          fornecedor: 'DISTRIMED',
          ean: eanLimpo,
          disponivel: false,
          preco: null,
          descricao: '',
          mensagem: 'Sem estoque ou indisponível na Distrimed'
        };
      }

      const isSubstituto = Boolean(vencedor.isSubstituto || (vencedor.ean && String(vencedor.ean).replace(/\D/g, '') !== eanDigitos));

      return {
        fornecedor: 'DISTRIMED',
        ean: vencedor.ean, // EAN vencedor (usado no faturamento e carrinho)
        eanOriginal: eanLimpo,
        eanEncontrado: vencedor.ean,
        disponivel: true,
        preco: vencedor.preco,
        descricao: vencedor.descricao || '',
        laboratorio: vencedor.laboratorio || farmacoMatcher.extrairLaboratorio(vencedor.descricao),
        isSubstituto,
        isGenericoEquivalente: isSubstituto,
        precoOriginalEan: melhorEanOriginal ? melhorEanOriginal.preco : null,
        economiaReais: vencedor.economiaReais || (melhorEanOriginal && isSubstituto && melhorEanOriginal.preco > vencedor.preco ? Number((melhorEanOriginal.preco - vencedor.preco).toFixed(2)) : 0),
        economiaPct: vencedor.economiaPct || (melhorEanOriginal && isSubstituto && melhorEanOriginal.preco > vencedor.preco ? Number((((melhorEanOriginal.preco - vencedor.preco) / melhorEanOriginal.preco) * 100).toFixed(1)) : 0),
        todosConcorrentes: resultadoClassificacao.todosConcorrentes || [],
        mensagem: isSubstituto ? `Opção mais barata (${vencedor.laboratorio || ''} - R$ ${vencedor.preco.toFixed(2)})` : ''
      };

    } catch (err) {
      return {
        fornecedor: 'DISTRIMED',
        ean,
        disponivel: false,
        preco: null,
        mensagem: 'Erro ao consultar item: ' + err.message
      };
    }
  }

  /**
   * Importa pedido no carrinho da Distrimed via Modal
   */
  async importarCarrinhoArquivo(caminhoArquivo) {
    if (!this.page) throw new Error('Robô Distrimed não iniciado.');

    try {
      // P0 checkout: registra o estado do carrinho ANTES da importação.
      let itensAntes = [];
      try {
        itensAntes = await this.listarItensCarrinho();
      } catch (eAntes) {
        console.warn('[DistrimedRobot] Não foi possível listar o carrinho antes da importação:', eAntes.message);
      }
      const antesLinhas = itensAntes.length;
      const antesQtd = itensAntes.reduce((acc, it) => acc + (it.quantidade || 1), 0);

      console.log('[DistrimedRobot] Abrindo modal de importação...');
      await this.page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const btn = btns.find(b => (b.innerText || '').includes('Importar'));
        if (btn) btn.click();
      });
      await new Promise(r => setTimeout(r, 2000));

      // Etapa 1: Upload do arquivo na modal
      console.log(`[DistrimedRobot] Anexando arquivo ${caminhoArquivo}...`);
      const inputFile = await this.page.$('input[type="file"]');
      if (!inputFile) {
        throw new Error('Campo input[type="file"] não encontrado na modal da Distrimed.');
      }

      await inputFile.uploadFile(caminhoArquivo);
      await new Promise(r => setTimeout(r, 2500));

      // Etapa 2: Mapeamento automático das colunas (Select 1: EAN/Código, Select 2: Quantidade)
      console.log('[DistrimedRobot] Mapeando colunas EAN e Quantidade nos selects da modal...');
      await this.page.evaluate(() => {
        // Filtra apenas os <select> de mapeamento de coluna da modal (que possuem opções "EAN/Código" e "Quantidade"),
        // ignorando o <select> de Ordenação ("Mais vendidos") da página principal.
        const selects = Array.from(document.querySelectorAll('select')).filter(s =>
          Array.from(s.options).some(o => o.value === 'ean' || /ean|código|codigo/i.test(o.text))
        );

        // Coluna 1 -> EAN/Código
        if (selects.length >= 1) {
          const s1 = selects[0];
          for (let i = 0; i < s1.options.length; i++) {
            if (s1.options[i].value === 'ean' || /ean|código|codigo/i.test(s1.options[i].text)) {
              s1.selectedIndex = i;
              s1.value = s1.options[i].value;
              s1.dispatchEvent(new Event('change', { bubbles: true }));
              break;
            }
          }
        }

        // Coluna 2 -> Quantidade
        if (selects.length >= 2) {
          const s2 = selects[1];
          for (let i = 0; i < s2.options.length; i++) {
            if (s2.options[i].value === 'quantidade' || /quantidade|qtd/i.test(s2.options[i].text)) {
              s2.selectedIndex = i;
              s2.value = s2.options[i].value;
              s2.dispatchEvent(new Event('change', { bubbles: true }));
              break;
            }
          }
        }
      });

      await new Promise(r => setTimeout(r, 1500));

      // Etapa 3: Clica em Confirmar para submeter o pedido
      console.log('[DistrimedRobot] Submetendo importação na modal...');
      const confirmou = await this.page.evaluate(() => {
        const modal = document.querySelector('.modal, [role="dialog"], [class*="modal"]');
        const btns = modal ? Array.from(modal.querySelectorAll('button')) : Array.from(document.querySelectorAll('button'));
        const btnConfirmar = btns.find(b => {
          const t = (b.innerText || '').toLowerCase();
          return t.includes('confirmar') || t.includes('check');
        });
        if (btnConfirmar) {
          btnConfirmar.click();
          return true;
        }
        return false;
      });

      if (!confirmou) {
        throw new Error('Botão Confirmar não encontrado na modal da Distrimed.');
      }

      await new Promise(r => setTimeout(r, 1800));

      // Etapa 4: Se já houver itens no carrinho, a Distrimed exibe o modal:
      // "Deseja limpar o carrinho antes de incluir os produtos?" -> Clicar em "Não" para somar/incluir sem apagar os atuais!
      await this.page.evaluate(() => {
        const bodyTxt = document.body.innerText || '';
        if (bodyTxt.includes('Deseja limpar o carrinho antes de incluir')) {
          const btns = Array.from(document.querySelectorAll('button'));
          const btnNao = btns.find(b => {
            const t = (b.innerText || ''). normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
            return t.includes('nao') || (t.includes('cancel') && !t.includes('cancelar'));
          });
          if (btnNao) btnNao.click();
        }
      });

      // P0 checkout: o sleep fixo de 5000ms NÃO é critério de sucesso.
      // Aguarda a importação refletir no carrinho (badge mudar) e confirma
      // relendo o carrinho; sucesso só se houver linhas a mais (ou quantidade
      // total maior) do que antes da importação.
      try {
        await this.page.waitForFunction((qtdAntes) => {
          const botoes = Array.from(document.querySelectorAll('button, a, div, span'));
          const btn = botoes.find(b => (b.innerText || '').trim().includes('Carrinho'));
          if (btn) {
            const m = btn.innerText.match(/Carrinho\s*(\d+)/i);
            if (m) return parseInt(m[1], 10) !== qtdAntes;
          }
          return false;
        }, { timeout: 10000 }, antesLinhas);
      } catch (eEspera) {
        console.warn('[DistrimedRobot] Timeout aguardando reflexo da importação no carrinho; confirmando pela releitura:', eEspera.message);
      }

      const itensDepois = await this.listarItensCarrinho();
      const depoisLinhas = itensDepois.length;
      const depoisQtd = itensDepois.reduce((acc, it) => acc + (it.quantidade || 1), 0);

      if (itensDepois.length === 0 || (depoisLinhas <= antesLinhas && depoisQtd <= antesQtd)) {
        return {
          sucesso: false,
          erro: 'importacao-nao-confirmada',
          motivo: `Importação não confirmada no carrinho da Distrimed (linhas antes=${antesLinhas}, depois=${depoisLinhas}; qtd antes=${antesQtd}, depois=${depoisQtd})`
        };
      }

      return {
        sucesso: true,
        mensagem: 'Arquivo importado com sucesso na modal da Distrimed (confirmado pela releitura do carrinho)!',
        itensImportados: depoisLinhas - antesLinhas,
        itensCarrinho: depoisLinhas
      };

    } catch (err) {
      console.error('[DistrimedRobot] Erro ao importar carrinho na modal:', err.message);
      return {
        sucesso: false,
        motivo: err.message
      };
    }
  }

  /**
   * Adiciona um produto ao carrinho da Distrimed (utilizando modal de importação por arquivo com 1 item)
   */
  async adicionarAoCarrinho(ean, quantidade, descricaoProduto = '') {
    if (!this.page) throw new Error('Robô Distrimed não iniciado.');
    const qtdNum = Math.max(1, parseInt(quantidade) || 1);
    const tempFile = path.resolve(__dirname, `temp_distrimed_item_${ean}_${Date.now()}.csv`);
    try {
      // P0 checkout: registra o estado do carrinho ANTES de adicionar.
      let antes = 0;
      let itensAntes = [];
      try {
        antes = await this.contarItensCarrinho();
      } catch (eAntes) {
        console.warn('[DistrimedRobot] Não foi possível contar o carrinho antes da adição:', eAntes.message);
      }
      try {
        itensAntes = await this.listarItensCarrinho();
      } catch (eAntes) {
        console.warn('[DistrimedRobot] Não foi possível listar o carrinho antes da adição, seguindo só com a contagem:', eAntes.message);
      }

      const csvContent = `EAN;Quantidade\r\n${ean};${qtdNum}\r\n`;
      fs.writeFileSync(tempFile, csvContent, 'utf-8');
      const res = await this.importarCarrinhoArquivo(tempFile);
      if (!res.sucesso) {
        return {
          sucesso: false,
          ean,
          quantidade: qtdNum,
          erro: res.erro || 'importacao-nao-confirmada',
          motivo: res.motivo || 'Falha na importação'
        };
      }

      // P0 checkout: a importação já verifica o carrinho de volta; aqui a
      // confirmação final relê o carrinho e aplica os critérios (a)/(b)/(c).
      try {
        await this.page.waitForFunction((qtdAntes) => {
          const botoes = Array.from(document.querySelectorAll('button, a, div, span'));
          const btn = botoes.find(b => (b.innerText || '').trim().includes('Carrinho'));
          if (btn) {
            const m = btn.innerText.match(/Carrinho\s*(\d+)/i);
            if (m) return parseInt(m[1], 10) !== qtdAntes;
          }
          return false;
        }, { timeout: 10000 }, antes);
      } catch (eEspera) {
        console.warn('[DistrimedRobot] Timeout aguardando mudança na contagem do carrinho; confirmando pela releitura:', eEspera.message);
      }

      let depois = antes;
      try {
        depois = await this.contarItensCarrinho();
      } catch (eDepois) {
        console.warn('[DistrimedRobot] Não foi possível contar o carrinho após a adição:', eDepois.message);
      }
      const itensDepois = await this.listarItensCarrinho();

      const eanLimpo = String(ean || '').trim();
      const itemAntes = itensAntes.find(it => this._itemConfereAdicao(it, eanLimpo, descricaoProduto));
      const itemDepois = itensDepois.find(it => this._itemConfereAdicao(it, eanLimpo, descricaoProduto));

      const confirmadoPorItem = Boolean(itemDepois && itemDepois.quantidade >= qtdNum);
      const confirmadoPorLinhaNova = depois === antes + 1;
      const confirmadoPorAumento = Boolean(
        itemAntes && itemDepois && itemDepois.quantidade >= itemAntes.quantidade + qtdNum
      );

      if (confirmadoPorItem || confirmadoPorLinhaNova || confirmadoPorAumento) {
        return {
          sucesso: true,
          ean,
          quantidade: qtdNum,
          motivo: 'Adicionado com sucesso no carrinho da Distrimed (confirmado pela releitura do carrinho)'
        };
      }

      return {
        sucesso: false,
        ean,
        quantidade: qtdNum,
        erro: 'adicao-nao-confirmada',
        motivo: `Adição não confirmada no carrinho da Distrimed (antes=${antes}, depois=${depois}, itensDepois=${itensDepois.length})`
      };
    } catch (err) {
      return {
        sucesso: false,
        ean,
        quantidade: qtdNum,
        motivo: 'Erro ao adicionar item Distrimed: ' + err.message
      };
    } finally {
      try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch (e) {}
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
   * Lista as linhas do carrinho da Distrimed ({ ean, quantidade, descricao }).
   * Abre o drawer do carrinho (mesmo caminho usado por limparCarrinho, botão
   * "Carrinho" + "Limpar carrinho") e extrai uma linha por input de quantidade
   * do drawer, reaproveitando esses seletores.
   * O drawer nem sempre exibe o EAN de cada linha: o EAN é extraído quando
   * aparece no texto da linha ("EAN: ..." ou 13 dígitos padrão 789...);
   * quando não aparece, a linha é identificada pela descrição normalizada +
   * quantidade, e a confirmação da adição usa a descrição.
   * Retorna [] (sem lançar) se o carrinho estiver vazio ou a leitura falhar,
   * registrando o motivo em log. Fecha o drawer ao final (best effort).
   * @returns {Promise<Array<{ean: string|null, quantidade: number, descricao: string}>>}
   */
  async listarItensCarrinho() {
    if (!this.page) throw new Error('Robô Distrimed não iniciado.');
    try {
      // Abre o drawer do carrinho (mesmo caminho usado por limparCarrinho).
      await this.page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const btnCart = btns.find(b => (b.innerText || '').includes('Carrinho'));
        if (btnCart) btnCart.click();
      });
      await new Promise(r => setTimeout(r, 1500));

      const itens = await this.page.evaluate(() => {
        // Container do drawer: ancestral do botão "Limpar carrinho", ou o body.
        const btnLimpar = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('Limpar carrinho'));
        let raiz = document.body;
        if (btnLimpar) {
          let el = btnLimpar;
          for (let i = 0; i < 8 && el.parentElement; i++) {
            el = el.parentElement;
            raiz = el;
            if (el.querySelector && el.querySelector('input[type="number"], input.qty')) break;
          }
        }

        const linhas = [];
        const vistos = new Set();
        const extrair = (texto, qtd) => {
          const t = (texto || '').replace(/\s+/g, ' ').trim();
          if (!t || vistos.has(t)) return;
          vistos.add(t);
          const mEan = t.match(/\bEAN:\s*(\d{8,14})\b/i) || t.match(/\b(789\d{10}|790\d{10}|\d{13})\b/);
          const descricao = t.split('R$')[0].replace(/^EAN:\s*\d{8,14}\s*/i, '').trim();
          linhas.push({
            ean: mEan ? (mEan[1] || mEan[0]) : null,
            quantidade: Math.max(1, qtd || 1),
            descricao
          });
        };

        const inputs = Array.from(raiz.querySelectorAll('input[type="number"], input.qty'));
        if (inputs.length > 0) {
          for (const input of inputs) {
            let row = input;
            for (let i = 0; i < 6 && row.parentElement; i++) {
              row = row.parentElement;
              if (/EAN/i.test(row.innerText || '') || (row.innerText || '').includes('R$')) break;
            }
            extrair(row.innerText, parseInt(input.value, 10));
          }
          return linhas;
        }

        // Fallback: blocos de texto com "EAN:" dentro do drawer (só os mais internos).
        const candidatos = Array.from(raiz.querySelectorAll('div, li, tr'))
          .filter(el => /EAN:/i.test(el.innerText || '') && (el.innerText || '').length < 600)
          .filter(el => !Array.from(el.querySelectorAll('div, li, tr')).some(c => /EAN:/i.test(c.innerText || '')));
        for (const el of candidatos) {
          const mQtd = (el.innerText || '').match(/(?:Qtd\.?|Quantidade)\s*:?\s*(\d+)/i);
          extrair(el.innerText, mQtd ? parseInt(mQtd[1], 10) : 1);
        }
        return linhas;
      });

      return Array.isArray(itens) ? itens : [];
    } catch (err) {
      console.warn('[DistrimedRobot] Falha ao listar itens do carrinho (retornando []):', err.message);
      return [];
    } finally {
      // Fecha o drawer para devolver a página ao estado anterior (best effort).
      if (this.page) {
        await this.page.evaluate(() => {
          const btnClose = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').trim() === 'close');
          if (btnClose) btnClose.click();
        }).catch(() => {});
      }
    }
  }

  /**
   * Conta quantos itens existem no carrinho da Distrimed
   * @returns {Promise<number>}
   */
  async contarItensCarrinho() {
    if (!this.page) throw new Error('Robô Distrimed não iniciado.');
    try {
      // Padronizado (P0 checkout): vai primeiro à tela do carrinho do portal
      // (drawer do carrinho) e só então conta as linhas lidas.
      const itens = await this.listarItensCarrinho();
      if (itens.length > 0) return itens.length;

      // Se a leitura do drawer voltou vazia, confere o badge antes de afirmar 0
      // (evita um falso "vazio" caso a leitura do drawer tenha falhado).
      const badge = await this.page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, a, div, span'));
        const btn = btns.find(b => (b.innerText || '').trim().includes('Carrinho'));
        if (btn) {
          const m = btn.innerText.match(/Carrinho\s*(\d+)/i);
          if (m) return parseInt(m[1], 10);
        }
        return null;
      }).catch(() => null);
      if (badge !== null && badge > 0) {
        console.warn(`[DistrimedRobot] Drawer do carrinho leu 0 linhas mas o badge indica ${badge}; usando o badge.`);
        return badge;
      }
      return 0;
    } catch (err) {
      console.error('[DistrimedRobot] Erro ao contar itens no carrinho:', err.message);
      throw err;
    }
  }

  /**
   * Limpa o carrinho da Distrimed e confirma 0 itens
   * @returns {Promise<{ sucesso: boolean, itensRestantes: number }>}
   */
  async limparCarrinho() {
    if (!this.page) throw new Error('Robô Distrimed não iniciado.');
    try {
      console.log('[DistrimedRobot] Abrindo drawer do Carrinho para limpeza...');
      await this.page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const btnCart = btns.find(b => (b.innerText || '').includes('Carrinho'));
        if (btnCart) btnCart.click();
      });
      await new Promise(r => setTimeout(r, 1500));

      console.log('[DistrimedRobot] Clicando em Limpar carrinho...');
      const clicouLimpar = await this.page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const btn = btns.find(b => (b.innerText || '').includes('Limpar carrinho'));
        if (btn) {
          btn.click();
          return true;
        }
        return false;
      });

      if (clicouLimpar) {
        await new Promise(r => setTimeout(r, 1500));
        // Clica no botão Sim do modal de confirmação (texto contém "Sim")
        await this.page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('button'));
          const btnSim = btns.find(b => (b.innerText || '').includes('Sim'));
          if (btnSim) btnSim.click();
        });
        await new Promise(r => setTimeout(r, 2500));
      }

      // Fecha eventuais modais/gavetas clicando no fechar ou fora
      await this.page.evaluate(() => {
        const btnClose = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').trim() === 'close');
        if (btnClose) btnClose.click();
      }).catch(() => {});

      const qtdFinal = await this.contarItensCarrinho();
      if (qtdFinal === 0) {
        console.log('[DistrimedRobot] ✅ Carrinho da Distrimed esvaziado com sucesso (0 itens).');
        return { sucesso: true, itensRestantes: 0 };
      } else {
        throw new Error(`Carrinho da Distrimed ainda possui ${qtdFinal} itens após tentativa de limpeza.`);
      }
    } catch (err) {
      console.error('[DistrimedRobot] Erro ao limpar carrinho:', err.message);
      throw err;
    }
  }

  /**
   * Cotação em Lote Inteligente com comparação de múltiplas condições comerciais (Unilever, Nívea, Dapa, etc.)
   */
  async cotarLoteDistrimedMultiCondicoes(itens, campanhas = []) {
    if (!this.page) throw new Error('Robô Distrimed não iniciado.');

    const resultados = new Map();

    // 1. Fase 1: Garante que a condição PADRÃO está ativa e cota todos os itens
    await this.ativarCondicaoPadrao();

    console.log(`[DistrimedRobot] Cotando ${itens.length} itens na condição PADRÃO...`);
    for (const item of itens) {
      const resPadrao = await this.cotarEAN(item.ean, item.descricao, { tipo_categoria: item.tipo_categoria });
      resPadrao.condicao_comercial = 'PADRÃO';
      resPadrao.preco_padrao = resPadrao.preco;
      resultados.set(String(item.ean).trim(), resPadrao);
    }

    // Se não houver campanhas cadastradas ou nenhum item, encerra
    if (!campanhas || campanhas.length === 0) {
      return resultados;
    }

    // 2. Fase 2: Agrupa produtos por campanha elegível
    for (const campanha of campanhas) {
      const termos = (campanha.termos_busca || '').split(',').map(t => t.trim().toUpperCase()).filter(Boolean);
      if (termos.length === 0) continue;

      const itensCampanha = itens.filter(item => {
        const desc = (item.descricao || '').toUpperCase();
        return termos.some(termo => desc.includes(termo));
      });

      if (itensCampanha.length === 0) continue;

      console.log(`[DistrimedRobot] Encontrados ${itensCampanha.length} itens elegíveis para campanha "${campanha.nome_opcao}"`);

      // Alterna a condição comercial no portal
      const ativou = await this.selecionarCondicaoComercial(campanha.nome_opcao);
      if (!ativou) {
        console.warn(`[DistrimedRobot] Não foi possível ativar "${campanha.nome_opcao}". Pulando campanha.`);
        continue;
      }

      // Cota os itens nesta condição especial
      const cotacoesCampanha = [];
      let totalValorCampanha = 0;
      let totalQtdCampanha = 0;

      for (const item of itensCampanha) {
        const resCamp = await this.cotarEAN(item.ean, item.descricao, { tipo_categoria: item.tipo_categoria });
        const qtdSugerida = Number(item.quantidade || 1);
        if (resCamp.disponivel && resCamp.preco > 0) {
          totalValorCampanha += (resCamp.preco * qtdSugerida);
          totalQtdCampanha += qtdSugerida;
        }
        cotacoesCampanha.push({ item, resCamp, qtdSugerida });
      }

      // Validação de requisitos mínimos da campanha
      const minimoValor = Number(campanha.minimo_valor || 0);
      const minimoQtd = Number(campanha.minimo_qtd || 0);
      const atendeValor = minimoValor <= 0 || totalValorCampanha >= minimoValor;
      const atendeQtd = minimoQtd <= 0 || totalQtdCampanha >= minimoQtd;

      if (!atendeValor || !atendeQtd) {
        console.log(`[DistrimedRobot] Lote da campanha "${campanha.nome_opcao}" NÃO atingiu os mínimos exigidos (Valor: R$ ${totalValorCampanha.toFixed(2)}/${minimoValor}, Qtd: ${totalQtdCampanha}/${minimoQtd}). Mantendo PADRÃO.`);
        continue;
      }

      // Aplica a condição especial para os itens em que o preço da campanha for menor
      for (const { item, resCamp } of cotacoesCampanha) {
        if (!resCamp.disponivel || !resCamp.preco) continue;
        const eanKey = String(item.ean).trim();
        const resPadrao = resultados.get(eanKey);

        if (!resPadrao || !resPadrao.disponivel || resCamp.preco < resPadrao.preco) {
          const precoPadrao = resPadrao && resPadrao.preco ? resPadrao.preco : resCamp.preco;
          const economiaPct = precoPadrao > resCamp.preco
            ? Number((((precoPadrao - resCamp.preco) / precoPadrao) * 100).toFixed(1))
            : 0;

          resultados.set(eanKey, {
            ...resCamp,
            condicao_comercial: campanha.nome_opcao,
            preco_padrao: precoPadrao,
            economia_campanha_pct: economiaPct,
            mensagem: `Preço reduzido pela campanha ${campanha.nome_opcao} (-${economiaPct}%)`
          });
        }
      }
    }

    // 4. Retorna para a condição PADRÃO
    await this.ativarCondicaoPadrao();

    return resultados;
  }

  /**
   * Lista pedidos recentes (Portal + Vendas) dos últimos N dias na Distrimed
   */
  async listarPedidosRecentes(dias = 15) {
    if (!this.page) throw new Error('Robô Distrimed não iniciado.');
    try {
      let apiDados = null;
      const onResp = async (res) => {
        if (res.url().includes('/api/pedidos/')) {
          try {
            const j = await res.json();
            if (j && Array.isArray(j.dados)) apiDados = j.dados;
          } catch (_) {}
        }
      };
      this.page.on('response', onResp);

      await this.page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('a, button, li, span, div')).filter(el => {
          const t = (el.innerText || '').trim().toLowerCase();
          return (t === 'pedidos' || t === 'meus pedidos') && t.length < 25;
        });
        if (els.length > 0) els[0].click();
      });

      const tInicio = Date.now();
      while (!apiDados && Date.now() - tInicio < 8000) {
        await new Promise(r => setTimeout(r, 350));
      }
      this.page.off('response', onResp);

      if (!apiDados) {
        apiDados = await this.page.evaluate(async (codCliente) => {
          const r = await fetch('/api/pedidos/' + codCliente, { credentials: 'include' });
          if (!r.ok) return null;
          const j = await r.json().catch(() => null);
          return Array.isArray(j?.dados) ? j.dados : null;
        }, (this.apiParams && this.apiParams.codCliente) || '022132');
      }

      if (!Array.isArray(apiDados)) {
        return pedidosHelper.criarRespostaPedidos({ sucesso: false, erro: 'API /api/pedidos da Distrimed não retornou lista.' });
      }

      const statusLabels = {
        1: 'Em análise',
        2: 'Liberado',
        3: 'Separação Concluída',
        4: 'Nota emitida',
        5: 'Em transporte',
        6: 'Entregue'
      };

      const pedidos = [];
      for (const p of apiDados) {
        const dataPedido = pedidosHelper.extrairDataIso(p.dataEmissao || p.ultimaAtualizacao);
        if (!pedidosHelper.dentroJanelaDias(dataPedido, dias)) continue;

        const dataEntrega = pedidosHelper.extrairDataIso(p.dataEntregue);
        const statusPortal = p.cancelado ? 'Cancelado' : (statusLabels[p.status] || `Status ${p.status || ''}`.trim());
        const statusBelinha = pedidosHelper.classificarStatusBelinha(statusPortal, Boolean(p.cancelado), dataEntrega);
        const filialStr = String(p.filial || '').trim();
        const segmento = filialStr === '01' ? 'FARMA' : (filialStr === '03' ? 'DEDICADA' : (filialStr || null));

        const itens = (Array.isArray(p.produtos) ? p.produtos : []).map((prod) =>
          pedidosHelper.normalizarItemPedidoPortal({
            codigo: prod.codProduto,
            descricao: prod.descricao,
            quantidadeSolicitada: Number(prod.quantidade || 1),
            quantidadeAtendida: prod.quantidadeAtendida !== undefined ? Number(prod.quantidadeAtendida) : Number(prod.quantidade || 1),
            precoUnitario: Number(prod.precoAtendido ?? prod.preco ?? 0),
            subtotal: Number(prod.totalAtendido ?? prod.total ?? 0)
          })
        );

        pedidos.push({
          numeroPedido: String(p.numero || p.id || '').trim(),
          notaFiscal: p.notaFiscal ? String(p.notaFiscal).trim() : null,
          canal: p.canal ? String(p.canal).trim() : 'Portal',
          segmento,
          dataPedido: dataPedido || new Date().toISOString().slice(0, 10),
          dataEntrega,
          statusPortal,
          statusBelinha,
          valorTotal: Number(Number(p.totalPedido || 0).toFixed(2)),
          prazoPagamento: p.prazoPagamento ? String(p.prazoPagamento).trim() : null,
          vendedor: p.canal === 'Vendas' ? 'Vendedor Distrimed' : 'Portal Distrimed',
          itens
        });
      }

      return pedidosHelper.criarRespostaPedidos({ sucesso: true, pedidos });
    } catch (err) {
      return pedidosHelper.criarRespostaPedidos({ sucesso: false, erro: err.message });
    }
  }

  /**
   * Captura banners e ofertas/campanhas da Distrimed (Vigia de Promoções)
   */
  async capturarPromocoesBanners() {
    if (!this.page) return [];
    const itens = [];
    const vistos = new Set();
    let titulo = 'Ofertas & Campanhas Distrimed';
    let bannerUrl = null;
    try {
      const onResp = async (res) => {
        const u = res.url();
        if ((u.includes('/api/') && (u.includes('produt') || u.includes('oferta') || u.includes('promo') || u.includes('campanh'))) && (res.headers()['content-type'] || '').includes('json')) {
          try {
            const j = await res.json();
            const arr = Array.isArray(j) ? j : (Array.isArray(j?.dados) ? j.dados : (Array.isArray(j?.items) ? j.items : (Array.isArray(j?.itens) ? j.itens : [])));
            for (const p of arr) {
              const ean = String(p.codigoBarras || p.ean || '').replace(/\D/g, '');
              const preco = Number(p.precoFinal || p.precoLiquido || p.valorUnitario || p.preco || 0);
              const descPct = Number(p.desconto || p.percentualDesconto || 0);
              const temEstoque = p.estoque === undefined || Number(p.estoque) > 0;
              if (ean.length >= 8 && preco > 0 && temEstoque && (descPct >= 25 || p.emPromocao || p.oferta || u.includes('oferta') || u.includes('promo')) && !vistos.has(ean)) {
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

      const banner = await this.page.evaluate(() => {
        const img = Array.from(document.querySelectorAll('img')).find(i => (i.naturalWidth || 0) >= 350);
        const btnOferta = Array.from(document.querySelectorAll('a, button, li, span')).find(e => /promo[çc]|oferta|campanha|feir/i.test((e.innerText || '').trim()));
        if (btnOferta) btnOferta.click();
        return img ? { alt: img.alt || '', src: img.src || null } : null;
      }).catch(() => null);
      if (banner?.src) bannerUrl = banner.src;
      if (banner?.alt) titulo = banner.alt;

      await new Promise(r => setTimeout(r, 3000));
      this.page.off('response', onResp);
    } catch (err) {
      console.warn('[DistrimedRobot] Aviso capturarPromocoesBanners:', err.message);
    }
    return itens.length > 0 ? [{ titulo, bannerUrl, itens }] : [];
  }

  async fechar() {
    if (this.browser) {
      console.log('[DistrimedRobot] Fechando navegador...');
      await this.browser.close().catch(() => {});
      this.browser = null;
      this.page = null;
    }
  }
}

module.exports = { DistrimedRobot };
