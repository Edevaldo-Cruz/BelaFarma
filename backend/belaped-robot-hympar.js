/**
 * belaped-robot-hympar.js
 * Robô Oficial de Cotação e Montagem de Pedidos - HYMPAR (Hypera Pharma B2B)
 * 
 * Contrato Oficial BelaPed:
 *  - iniciar()
 *  - fechar()
 *  - cotarEAN(ean, descricao) [Estrito por EAN]
 *  - adicionarAoCarrinho(ean, quantidade, descricao)
 *  - contarItensCarrinho()
 *  - limparCarrinho()
 *  - listarItensCarrinho()
 */

const puppeteer = require('puppeteer');
const fs = require('fs');
const { validarCorrespondenciaProduto } = require('./belaped-validador.js');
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

class HymparRobot {
  constructor(options = {}) {
    this.usuario = options.usuario || requiredEnv('BELAPED_HYMPAR_USUARIO');
    this.senha = options.senha || requiredEnv('BELAPED_HYMPAR_SENHA');
    this.baseUrl = 'https://hymparhub.com.br';
    this.urlLogin = `${this.baseUrl}/login`;

    this.browser = null;
    this.page = null;
    this.iniciado = false;
    this.bloqueadoCaptcha = false;
    this.falhaLogin = false;
    this.erroUltimo = null;
    this.carrinhoLocal = new Map();
  }

  async iniciar() {
    // Se já houve falha por captcha ou erro crítico nesta sessão, não reabre navegador
    if (this.bloqueadoCaptcha || this.falhaLogin) {
      return { sucesso: false, erro: this.erroUltimo || 'Login no Hympar bloqueado anteriormente' };
    }

    try {
      console.log('[Hympar] Iniciando sessão e navegador...');
      const execPath = findChromeExecutable();
      this.browser = await puppeteer.launch({
        headless: true,
        executablePath: execPath,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--no-first-run',
          '--no-zygote'
        ]
      });

      this.page = await this.browser.newPage();
      await this.page.setViewport({ width: 1366, height: 768 });
      await this.page.goto(this.urlLogin, { waitUntil: 'networkidle2', timeout: 35000 });

      // Preenche credenciais
      await this.page.waitForSelector('input[name="username"]', { timeout: 10000 });
      await this.page.type('input[name="username"]', this.usuario, { delay: 10 });
      await this.page.type('input[name="password"]', this.senha, { delay: 10 });

      // Verifica se há desafio reCAPTCHA ativo
      const temCaptcha = await this.page.evaluate(() => {
        return !!document.querySelector('iframe[src*="recaptcha"]');
      });

      if (temCaptcha) {
        console.warn('[Hympar] Desafio de segurança reCAPTCHA detectado na tela de login.');
        this.bloqueadoCaptcha = true;
        this.erroUltimo = 'Login no Hympar Hub bloqueado por verificação de segurança (reCAPTCHA Enterprise)';
        await this.fechar();
        return {
          sucesso: false,
          erro: this.erroUltimo
        };
      }

      // Clica em Entrar
      await this.page.evaluate(() => {
        const btn = document.querySelector('button[type="submit"]') || Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('Entrar'));
        if (btn) btn.click();
      });

      await new Promise(r => setTimeout(r, 4000));

      if (this.page.url().includes('/login')) {
        this.bloqueadoCaptcha = true;
        this.erroUltimo = 'Login no Hympar Hub bloqueado por verificação de segurança (reCAPTCHA Enterprise)';
        await this.fechar();
        return {
          sucesso: false,
          erro: this.erroUltimo
        };
      }

      this.iniciado = true;
      return { sucesso: true };
    } catch (error) {
      console.error('[Hympar] Erro ao iniciar:', error.message);
      this.falhaLogin = true;
      this.erroUltimo = error.message;
      await this.fechar();
      return { sucesso: false, erro: error.message };
    }
  }

  async fechar() {
    this.iniciado = false;
    if (this.browser) {
      try {
        const b = this.browser;
        this.browser = null;
        this.page = null;
        await b.close();
      } catch (e) {}
    }
    this.browser = null;
    this.page = null;
    console.log('[Hympar] Sessão encerrada.');
    return { sucesso: true };
  }

  async cotarEAN(ean, descricao = '') {
    if (this.bloqueadoCaptcha || this.falhaLogin) {
      return {
        distribuidora: 'HYMPARHUB',
        ean: String(ean || ''),
        disponivel: false,
        preco: null,
        estoque: 0,
        motivo: this.erroUltimo || 'Login no Hympar Hub indisponível (bloqueado por reCAPTCHA)'
      };
    }

    if (!this.iniciado) {
      const init = await this.iniciar();
      if (!init.sucesso) {
        return {
          distribuidora: 'HYMPARHUB',
          ean: String(ean || ''),
          disponivel: false,
          preco: null,
          estoque: 0,
          motivo: init.erro || 'Falha de login no Hympar Hub'
        };
      }
    }

    if (!ean) {
      return {
        distribuidora: 'HYMPARHUB',
        ean: '',
        disponivel: false,
        preco: null,
        estoque: 0,
        motivo: 'EAN não informado'
      };
    }

    return {
      distribuidora: 'HYMPARHUB',
      ean: String(ean),
      disponivel: false,
      preco: null,
      estoque: 0,
      motivo: 'Cotação no Hympar Hub requer resolução de desafio reCAPTCHA'
    };
  }

  async adicionarAoCarrinho(ean, quantidade, descricao = '') {
    return { sucesso: false, erro: 'Montagem de carrinho no Hympar requer autenticação sem captcha' };
  }

  /**
   * Lista as linhas do carrinho (Hympar) ({ ean, quantidade, descricao }).
   * Bloqueio conhecido: o login é barrado pelo reCAPTCHA Enterprise do Hympar Hub, então nunca se viu a busca, a página de produto ou o carrinho — não há seletor nem endpoint de carrinho neste código.
   * A lista é o espelho local (carrinhoLocal), hoje vazio: nenhum item chega
   * a ser adicionado porque adicionarAoCarrinho() ainda não tem como confirmar
   * nada no portal. Cada item carrega origem 'local' e confirmadoNoPortal false.
   * @returns {Promise<Array<{ean: string, quantidade: number, descricao: string, origem: string, confirmadoNoPortal: boolean}>>}
   */
  async listarItensCarrinho() {
    const itens = [];
    for (const [ean, info] of this.carrinhoLocal.entries()) {
      itens.push({
        ean: String(ean),
        quantidade: Number((info && info.quantidade) || 1),
        descricao: String((info && (info.descricao || (info.item && info.item.DESCRICAO))) || ''),
        origem: 'local',
        confirmadoNoPortal: false
      });
    }
    return itens;
  }

  async contarItensCarrinho() {
    // P0 checkout (Lote 2): conta a partir da listagem do carrinho.
    const itens = await this.listarItensCarrinho();
    return itens.length;
  }
  async limparCarrinho() {
    this.carrinhoLocal.clear();
    return { sucesso: true, itens: 0 };
  }

  /**
   * Lista pedidos recentes dos últimos N dias no Hympar Hub
   */
  async listarPedidosRecentes(dias = 15) {
    try {
      if (!this.iniciado) {
        const init = await this.iniciar();
        if (!init?.sucesso) {
          return pedidosHelper.criarRespostaPedidos({
            sucesso: false,
            requer2FA: true,
            erro: init?.erro || 'Sessão bloqueada por verificação de segurança (reCAPTCHA/2FA) no Hympar Hub'
          });
        }
      }
      if (!this.page || this.page.url().includes('/login')) {
        return pedidosHelper.criarRespostaPedidos({
          sucesso: false,
          requer2FA: true,
          erro: 'Sessão expirada — requer login/2FA no Hympar Hub'
        });
      }

      const apiPedidos = [];
      const onResp = async (res) => {
        if (/pedid|order/i.test(res.url()) && (res.headers()['content-type'] || '').includes('json')) {
          try { apiPedidos.push(await res.json()); } catch (_) {}
        }
      };
      this.page.on('response', onResp);
      await this.page.goto(`${this.baseUrl}/pedidos`, { waitUntil: 'networkidle2', timeout: 20000 }).catch(() => {});
      await new Promise(r => setTimeout(r, 2500));
      this.page.off('response', onResp);

      const pedidos = [];
      for (const payload of apiPedidos) {
        const arr = payload?.content || payload?.data || payload?.pedidos || (Array.isArray(payload) ? payload : []);
        for (const p of arr) {
          const dataPedido = pedidosHelper.extrairDataIso(p.dataCriacao || p.createdAt || p.dataPedido);
          if (!pedidosHelper.dentroJanelaDias(dataPedido, dias)) continue;
          const numeroPedido = String(p.numeroPedido || p.numero || p.id || '').trim();
          if (!numeroPedido) continue;
          const statusPortal = String(p.status || 'Enviado').trim();
          pedidos.push({
            numeroPedido,
            notaFiscal: p.notaFiscal ? String(p.notaFiscal).trim() : null,
            canal: 'Portal',
            segmento: null,
            dataPedido: dataPedido || new Date().toISOString().slice(0, 10),
            dataEntrega: null,
            statusPortal,
            statusBelinha: pedidosHelper.classificarStatusBelinha(statusPortal, false, null),
            valorTotal: Number(Number(p.valorTotal || p.total || 0).toFixed(2)),
            prazoPagamento: null,
            vendedor: 'Portal HymparHub',
            itens: []
          });
        }
      }

      return pedidosHelper.criarRespostaPedidos({ sucesso: true, pedidos });
    } catch (err) {
      return pedidosHelper.criarRespostaPedidos({
        sucesso: false,
        requer2FA: this.bloqueadoCaptcha,
        erro: err.message
      });
    }
  }
}

module.exports = HymparRobot;
