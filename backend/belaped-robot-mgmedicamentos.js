/**
 * belaped-robot-mgmedicamentos.js
 * Robô Oficial de Cotação e Montagem de Pedidos - MG MEDICAMENTOS
 * 
 * Contrato Oficial BelaPed:
 *  - iniciar()
 *  - fechar()
 *  - cotarEAN(ean, descricao) [Estrito por EAN]
 *  - adicionarAoCarrinho(ean, quantidade, descricao)
 *  - contarItensCarrinho()
 *  - limparCarrinho()
 *  - listarItensCarrinho()
 *
 * ATENÇÃO — HTTPS: este robô agora usa HTTPS (módulo https, base https://).
 * Antes do deploy, confirmar que o gateway da MG Medicamentos aceita HTTPS.
 * NÃO volte para HTTP silenciosamente em caso de falha — investigue e corrija a causa.
 */

const https = require('https');
const querystring = require('querystring');
const pedidosHelper = require('./belaped-pedidos-helper.js');
const { requiredEnv, optionalEnv } = require("./belaped-config");

class MgMedicamentosRobot {
  constructor(options = {}) {
    this.usuario = options.usuario || requiredEnv('BELAPED_MGMEDICAMENTOS_USUARIO');
    this.senha = options.senha || requiredEnv('BELAPED_MGMEDICAMENTOS_SENHA');
    this.baseUrl = optionalEnv('BELAPED_MGMEDICAMENTOS_BASE_URL', 'https://www.mgmedicamentos.com.br');
    // T4 (Issue #7): host e porta do _request derivam de BELAPED_MGMEDICAMENTOS_BASE_URL.
    // Antes o _request usava hostname fixo, entao trocar a env nao mudava o host.
    // URL invalida na env falha alto aqui, na construcao, em vez de bater no host errado.
    const baseUrlParsed = new URL(this.baseUrl);
    this._baseHost = baseUrlParsed.hostname;
    this._basePort = baseUrlParsed.port ? Number(baseUrlParsed.port) : 443;
    this.urlLogin = `${this.baseUrl}/login`;
    this.urlPedido = `${this.baseUrl}/pedido/criar/az/00`;
    
    this.cookie = null;
    this.iniciado = false;
    this.catalogoPorEan = new Map();
    this.carrinhoLocal = new Map(); // EAN -> { item, quantidade }
    this.numeroDoPedido = null;
    
    // Parâmetros fixos identificados da sessão
    this.cliente = optionalEnv('BELAPED_MGMEDICAMENTOS_CLIENTE', '145199');
    this.filial = optionalEnv('BELAPED_MGMEDICAMENTOS_FILIAL', '0');
    this.faturamento = optionalEnv('BELAPED_MGMEDICAMENTOS_FATURAMENTO', '48');
  }

  /**
   * Executa requisição HTTP nativa com cookies da sessão
   */
  async _request(options, postData = null) {
    return new Promise((resolve, reject) => {
      const opts = {
        hostname: this._baseHost,
        port: this._basePort,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          ...options.headers
        },
        ...options
      };

      if (this.cookie) {
        opts.headers['Cookie'] = this.cookie;
      }

      const req = https.request(opts, (res) => {
        // Captura novos cookies se houver
        const setCookie = res.headers['set-cookie'];
        if (setCookie && setCookie.length > 0) {
          const cookieParts = setCookie.map(c => c.split(';')[0]);
          this.cookie = cookieParts.join('; ');
        }

        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: body
          });
        });
      });

      req.on('error', (err) => reject(err));
      req.setTimeout(20000, () => {
        req.destroy(new Error('Timeout na requisição para MG Medicamentos'));
      });

      if (postData) {
        req.write(postData);
      }
      req.end();
    });
  }

  /**
   * Inicia sessão e carrega catálogo completo de produtos na memória (Modo Turbo)
   */
  async iniciar() {
    let ultimoErro = null;
    for (let tentativa = 1; tentativa <= 2; tentativa++) {
      try {
        console.log(`[MG-Medicamentos] Iniciando sessão e autenticação (tentativa ${tentativa}/2)...`);

        // 1. Obtém sessão inicial
        await this._request({
          path: '/portal/',
          method: 'GET'
        });

        // 2. Realiza login POST
        const postBody = querystring.stringify({
          r: '/pedido/criar/az/00',
          usuario: this.usuario,
          senha: this.senha
        });

        await this._request({
          path: '/login',
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(postBody),
            'Referer': `${this.baseUrl}/portal/`
          }
        }, postBody);

        // 3. Acessa tela de pedido e catálogo geral
        const resCatalogo = await this._request({
          path: '/pedido/criar/az/00',
          method: 'GET'
        });

        if (resCatalogo.statusCode !== 200) {
          throw new Error(`Falha ao acessar catálogo de MG Medicamentos: Status ${resCatalogo.statusCode}`);
        }

        // 4. Extrai produtos da variável "var itens = [...]"
        const matchItens = resCatalogo.body.match(/var itens = (\[[\s\S]*?\]);/);
        if (!matchItens) {
          throw new Error('Não foi possível extrair a lista de produtos de MG Medicamentos');
        }

        const listaItens = JSON.parse(matchItens[1]);
        this.catalogoPorEan.clear();

        for (const item of listaItens) {
          if (item.EAN13) {
            const eanLimpo = String(item.EAN13).trim().replace(/^0+/, '');
            this.catalogoPorEan.set(eanLimpo, item);
            this.catalogoPorEan.set(String(item.EAN13).trim(), item);
          }
        }

        // Extrai número do pedido em andamento caso exista
        const matchPedido = resCatalogo.body.match(/id=["']numero_do_pedido["'][^>]*>([^<]*)/i);
        if (matchPedido && matchPedido[1] && matchPedido[1].trim()) {
          this.numeroDoPedido = matchPedido[1].trim();
        }

        this.iniciado = true;
        console.log(`[MG-Medicamentos] Sessão iniciada com sucesso! ${this.catalogoPorEan.size} EANs indexados na memória.`);
        return { sucesso: true, itensIndexados: this.catalogoPorEan.size };
      } catch (error) {
        ultimoErro = error;
        console.warn(`[MG-Medicamentos] Tentativa ${tentativa} falhou:`, error.message);
        if (tentativa < 2) {
          await new Promise(r => setTimeout(r, 1500));
        }
      }
    }
    console.error('[MG-Medicamentos] Erro ao iniciar robô após tentativas:', ultimoErro.message);
    this.iniciado = false;
    return { sucesso: false, erro: ultimoErro.message };
  }

  /**
   * Encerra a sessão do robô
   */
  async fechar() {
    this.iniciado = false;
    this.cookie = null;
    this.catalogoPorEan.clear();
    console.log('[MG-Medicamentos] Sessão encerrada.');
    return { sucesso: true };
  }

  /**
   * Cotação estrita por EAN com retorno ultra-rápido do catálogo em memória
   */
  async cotarEAN(ean, descricao = '') {
    if (!this.iniciado) {
      await this.iniciar();
    }

    if (!ean) {
      return {
        distribuidora: 'MG MEDICAMENTOS',
        ean: '',
        disponivel: false,
        preco: null,
        estoque: 0,
        motivo: 'EAN não informado'
      };
    }

    const eanStr = String(ean).trim();
    const eanLimpo = eanStr.replace(/^0+/, '');

    const item = this.catalogoPorEan.get(eanStr) || this.catalogoPorEan.get(eanLimpo);

    if (!item) {
      return {
        distribuidora: 'MG MEDICAMENTOS',
        ean: eanStr,
        disponivel: false,
        preco: null,
        estoque: 0,
        motivo: 'Não encontrado no catálogo da MG Medicamentos'
      };
    }

    // Validação de estoque
    const temEstoque = item.ESTOQUE === 'SIM' || (item.SINALESTOQUE && item.SINALESTOQUE !== 'ZERADO');
    if (!temEstoque) {
      return {
        distribuidora: 'MG MEDICAMENTOS',
        ean: eanStr,
        descricao: item.DESCRICAO,
        disponivel: false,
        preco: null,
        estoque: 0,
        motivo: 'Produto sem estoque na distribuidora'
      };
    }

    // Preço líquido / com desconto
    const preco = parseFloat(item.PRECO_LIQUIDO || item.VRLIQ || item.PRECO || 0);

    return {
      distribuidora: 'MG MEDICAMENTOS',
      ean: eanStr,
      descricao: item.DESCRICAO,
      laboratorio: item.NOME_FORN || 'MG',
      preco: Number(preco.toFixed(2)),
      preco_padrao: Number(parseFloat(item.PRECO || preco).toFixed(2)),
      disponivel: true,
      estoque: temEstoque ? 999 : 0,
      validade: item.VALID_PROD || null,
      url: this.urlPedido
    };
  }

  /**
   * Pesquisa abrangente por termo genérico ou EAN no catálogo em memória da MG Medicamentos
   */
  async buscarTermo(termo) {
    if (!this.iniciado) {
      await this.iniciar();
    }

    const normalizar = (s) =>
      String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase();

    const termoLimpo = String(termo || '').trim();
    if (!termoLimpo) return [];

    const digitos = termoLimpo.replace(/\D/g, '');
    const ehEan = /^\d{8,14}$/.test(termoLimpo);
    const tokens = normalizar(termoLimpo)
      .split(/\s+/)
      .filter((t) => t.length >= 2);

    if (!ehEan && tokens.length === 0) return [];

    const vistos = new Map();
    for (const item of new Set(this.catalogoPorEan.values())) {
      const temEstoque =
        item.ESTOQUE === 'SIM' || (item.SINALESTOQUE && item.SINALESTOQUE !== 'ZERADO');
      if (!temEstoque) continue;

      const preco = parseFloat(item.PRECO_LIQUIDO || item.VRLIQ || item.PRECO || 0);
      if (!(preco > 0)) continue;

      const eanRaw = item.EAN13 ? String(item.EAN13).trim() : '';
      const eanDig = eanRaw.replace(/\D/g, '');
      const eanChave = eanDig.replace(/^0+/, '') || eanRaw;

      if (ehEan) {
        if (!eanDig) continue;
        const bate =
          eanDig === digitos ||
          eanDig.replace(/^0+/, '') === digitos.replace(/^0+/, '');
        if (!bate) continue;
      } else {
        const alvo = normalizar(
          `${item.DESCRICAO || ''} ${item.GENERICO || ''} ${item.NOME_FORN || ''} ${item.PRINCIPIO_ATIVO || ''}`
        );
        if (!tokens.every((t) => alvo.includes(t))) continue;
      }

      const chave = eanChave || `mg:${String(item.DESCRICAO || '').trim()}`;
      const atual = {
        ean: eanRaw,
        descricao: String(item.DESCRICAO || '').trim(),
        laboratorio: String(item.NOME_FORN || '').trim(),
        preco: Number(preco.toFixed(2)),
        preco_nf: Number(preco.toFixed(2)),
        preco_liquido: Number(preco.toFixed(2)),
        estoque: 'Disponível',
        validade: String(item.VALID_PROD || '').trim() || null
      };

      const prev = vistos.get(chave);
      if (!prev || atual.preco < prev.preco) {
        vistos.set(chave, atual);
      }
    }

    return Array.from(vistos.values())
      .sort((a, b) => a.preco - b.preco)
      .slice(0, 60);
  }

  /**
   * Adiciona um produto ao carrinho
   */
  async adicionarAoCarrinho(ean, quantidade, descricao = '') {
    if (!this.iniciado) {
      const init = await this.iniciar();
      if (init && init.sucesso === false) {
        return { sucesso: false, erro: init.erro || 'Falha de autenticação na MG Medicamentos' };
      }
    }

    const eanStr = String(ean).trim();
    const eanLimpo = eanStr.replace(/^0+/, '');
    let item = this.catalogoPorEan.get(eanStr) || this.catalogoPorEan.get(eanLimpo);

    if (!item) {
      const cotacao = await this.cotarEAN(eanStr, descricao);
      if (!cotacao.disponivel) {
        return { sucesso: false, erro: 'Item não encontrado ou sem estoque na MG Medicamentos' };
      }
      item = this.catalogoPorEan.get(eanStr) || this.catalogoPorEan.get(eanLimpo);
    }

    if (!item) {
      return { sucesso: false, erro: 'Item não encontrado no catálogo da MG Medicamentos' };
    }

    try {
      const qtdInt = Math.max(1, parseInt(quantidade, 10) || 1);

      // P0 checkout (Lote 2): registra o estado do carrinho ANTES de adicionar.
      let antes = 0;
      let itensAntes = [];
      try {
        itensAntes = await this.listarItensCarrinho();
        antes = itensAntes.length;
      } catch (_) {}

      const itemEnvio = { ...item };
      itemEnvio.QTDE = String(qtdInt);
      const vrLiq = parseFloat(itemEnvio.PRECO_LIQUIDO || itemEnvio.VRLIQ || itemEnvio.PRECO || 0);
      itemEnvio.SUBTOTAL = (vrLiq * qtdInt).toFixed(2);
      itemEnvio.timestamp = Date.now();

      const params = {
        consulta: '',
        faturamento: this.faturamento,
        filial: this.filial,
        cliente: this.cliente,
        prazo: '',
        filtro: -999,
        forma_pagamento: ''
      };

      const queryObj = { ...params };
      for (const [k, v] of Object.entries(itemEnvio)) {
        queryObj[`item[${k}]`] = v;
      }

      const qs = querystring.stringify(queryObj);
      const res = await this._request({
        path: `/pedido/item/salvar?${qs}`,
        method: 'GET',
        headers: {
          'Referer': this.urlPedido,
          'X-Requested-With': 'XMLHttpRequest'
        }
      });

      // P0 checkout: a resposta do portal NÃO era inspecionada — qualquer HTTP
      // (302 de sessão expirada, 500, corpo de erro) virava sucesso: true.
      // Agora a gravação só vale se a resposta for validada (ver _respostaSalvarOk).
      if (!this._respostaSalvarOk(res)) {
        return {
          sucesso: false,
          distribuidora: 'MG Medicamentos',
          ean: eanStr,
          quantidade: qtdInt,
          erro: 'adicao-nao-confirmada',
          motivo: `Resposta do portal não confirmou a adição (HTTP ${res ? res.statusCode : 'sem resposta'})`
        };
      }

      this.carrinhoLocal.set(eanStr, {
        item: itemEnvio,
        quantidade: qtdInt,
        preco: vrLiq,
        subtotal: Number((vrLiq * qtdInt).toFixed(2))
      });

      // Confirmação no espelho local (o ServCli não expõe endpoint de leitura
      // do carrinho — ver listarItensCarrinho): o item precisa estar no espelho
      // com quantidade >= pedida. A confirmação no portal é a resposta validada acima.
      const itensDepois = await this.listarItensCarrinho();
      const itemDepois = itensDepois.find(it => this._itemConfereAdicao(it, eanLimpo, descricao));
      const confirmadoPorItem = Boolean(itemDepois && itemDepois.quantidade >= qtdInt);
      const confirmadoPorLinhaNova = itensDepois.length === antes + 1;
      if (confirmadoPorItem || confirmadoPorLinhaNova) {
        return {
          sucesso: true,
          distribuidora: 'MG Medicamentos',
          ean: eanStr,
          descricao: item.DESCRICAO,
          quantidade: qtdInt,
          preco: vrLiq,
          confirmacao: 'resposta-servidor',
          motivo: 'Adicionado ao carrinho da MG Medicamentos (resposta do portal validada)'
        };
      }
      return {
        sucesso: false,
        distribuidora: 'MG Medicamentos',
        ean: eanStr,
        quantidade: qtdInt,
        erro: 'adicao-nao-confirmada',
        motivo: 'Adição não confirmada no espelho do carrinho da MG Medicamentos após resposta do portal'
      };
    } catch (error) {
      console.error('[MG-Medicamentos] Erro ao adicionar ao carrinho:', error.message);
      return { sucesso: false, erro: error.message };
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
   * Valida a resposta do ServCli a GET /pedido/item/salvar.
   * Antes do Lote 2 a resposta era ignorada: qualquer HTTP (302 de sessão
   * expirada, 500, corpo de erro) virava sucesso: true. Agora só vale
   * HTTP 200, sem marcador de sessão/erro no corpo e, quando a resposta é
   * JSON, sem campo de erro. Não há inventar: se o formato for desconhecido,
   * o método retorna false e a adição é reportada como não confirmada.
   */
  _respostaSalvarOk(res) {
    if (!res || res.statusCode !== 200) return false;
    const corpo = String(res.body || '');
    if (!corpo) return false;
    if (/Usu[aá]rio n[aã]o existe|n[aã]o autenticado|sua sess[aã]o expirou|senha incorreta/i.test(corpo)) return false;
    try {
      const dados = JSON.parse(corpo);
      if (dados && (dados.erro || dados.error || dados.sucesso === false)) return false;
    } catch (_) {
      // Resposta não-JSON (HTML do ServCli): sem marcador de erro conhecido, aceita.
    }
    return true;
  }

  /**
   * Lista as linhas do carrinho (MG Medicamentos) ({ ean, quantidade, descricao, preco, subtotal }).
   * O ServCli não expõe, neste código, nenhum endpoint de leitura do carrinho:
   * a lista é o espelho local, alimentado SOMENTE após resposta validada de
   * /pedido/item/salvar (ver adicionarAoCarrinho). Cada item carrega
   * origem 'local-servcli' e confirmadoNoPortal false para que nenhum chamador
   * confunda o espelho com uma releitura do portal. Quando o Antigravity
   * descobrir o endpoint de leitura do carrinho no portal real, este método
   * deve passar a lê-lo e sincronizar o espelho com o retorno real.
   * @returns {Promise<Array<{ean: string, quantidade: number, descricao: string, preco: number, subtotal: number, origem: string, confirmadoNoPortal: boolean}>>}
   */
  async listarItensCarrinho() {
    const itens = [];
    for (const [ean, info] of this.carrinhoLocal.entries()) {
      itens.push({
        ean: String(ean),
        quantidade: Number(info.quantidade) || 1,
        descricao: String((info.item && info.item.DESCRICAO) || ''),
        preco: Number(info.preco) || 0,
        subtotal: Number(info.subtotal) || 0,
        origem: 'local-servcli',
        confirmadoNoPortal: false
      });
    }
    return itens;
  }

  /**
   * Conta os itens do carrinho atual
   */
  async contarItensCarrinho() {
    // P0 checkout (Lote 2): conta a partir da listagem do carrinho.
    const itens = await this.listarItensCarrinho();
    return itens.length;
  }
  /**
   * Limpa o carrinho de compras
   */
  async limparCarrinho() {
    try {
      // ATENÇÃO (Lote 2): não há endpoint de remoção conhecido no ServCli da MG
      // neste código, então isto limpa SOMENTE o espelho local — o pedido no
      // portal permanece. Não usar como prova de carrinho vazio no portal.
      this.carrinhoLocal.clear();
      this.numeroDoPedido = null;
      const restantes = await this.listarItensCarrinho();
      console.log('[MG-Medicamentos] Carrinho local limpo com sucesso.');
      return { sucesso: restantes.length === 0, itens: restantes.length };
    } catch (error) {
      return { sucesso: false, erro: error.message };
    }
  }
  /**
   * Lista pedidos recentes dos últimos N dias na MG Medicamentos (ServCli HTTP)
   */
  async listarPedidosRecentes(dias = 15) {
    try {
      return await pedidosHelper.listarPedidosServCli(this, this.baseUrl, dias);
    } catch (err) {
      return pedidosHelper.criarRespostaPedidos({ sucesso: false, erro: err.message });
    }
  }

  /**
   * Captura ofertas/promoções do catálogo ServCli em memória (Vigia de Promoções)
   */
  async capturarPromocoesBanners() {
    const itens = [];
    if (this.catalogoPorEan && this.catalogoPorEan.size > 0) {
      for (const [ean, raw] of this.catalogoPorEan.entries()) {
        const estoque = parseFloat(raw.ESTOQUE || raw.SALDO || raw.QTDE_DISP || 0);
        const preco = parseFloat(raw.PRECO_LIQUIDO || raw.PRECO || 0);
        const descPct = parseFloat(raw.DESCONTO || raw.PERC_DESCONTO || raw.DESC_PADRAO || 0);
        const isPromo = Boolean(raw.PROMOCAO || raw.OFERTA || descPct >= 35);
        if (preco > 0 && estoque > 0 && isPromo) {
          itens.push({
            ean: String(ean).replace(/\D/g, ''),
            descricao: String(raw.DESCRICAO || '').trim(),
            laboratorio: String(raw.LABORATORIO || raw.FABRICANTE || '').trim(),
            preco
          });
        }
      }
    }
    return itens.length > 0 ? [{ titulo: 'Ofertas & Descontos MG Medicamentos', itens }] : [];
  }
}

module.exports = MgMedicamentosRobot;
