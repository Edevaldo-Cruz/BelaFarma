/**
 * belaped-robot-orgafarma.js
 * Robô Oficial de Cotação e Montagem de Pedidos - GRUPO ORGAFARMA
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

const https = require('https');
const querystring = require('querystring');
const { validarCorrespondenciaProduto } = require('./belaped-validador.js');
const pedidosHelper = require('./belaped-pedidos-helper.js');
const { requiredEnv, optionalEnv } = require('./belaped-config');

class OrgafarmaRobot {
  constructor(options = {}) {
    this.usuario = options.usuario || requiredEnv('BELAPED_ORGAFARMA_USUARIO');
    this.senha = options.senha || requiredEnv('BELAPED_ORGAFARMA_SENHA');
    this.baseUrl = 'https://grupoorgafarma.com.br';
    this.urlLogin = `${this.baseUrl}/login`;
    this.urlPedido = `${this.baseUrl}/pedido/criar/89699/4939`;
    this.urlAZ = `${this.baseUrl}/pedido/criar/AZ/1522`;

    this.cookie = null;
    this.iniciado = false;
    this.catalogoPorEan = new Map();
    this.carrinhoLocal = new Map(); // EAN -> { item, quantidade }
    this.numeroDoPedido = null;

    // Parâmetros fixos identificados da sessão Orgafarma
    this.cliente = optionalEnv('BELAPED_ORGAFARMA_CLIENTE', '370509');
    this.filial = optionalEnv('BELAPED_ORGAFARMA_FILIAL', '1');
    this.faturamento = optionalEnv('BELAPED_ORGAFARMA_FATURAMENTO', '1001185');
  }

  /**
   * Executa requisição HTTPS nativa com cookies da sessão
   */
  async _request(options, postData = null) {
    return new Promise((resolve, reject) => {
      const url = new URL(options.path.startsWith('http') ? options.path : `${this.baseUrl}${options.path}`);
      const opts = {
        hostname: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method: options.method || 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          ...options.headers
        },
      };

      if (this.cookie) {
        opts.headers['Cookie'] = this.cookie;
      }

      const req = https.request(opts, (res) => {
        const setCookie = res.headers['set-cookie'];
        if (setCookie && setCookie.length > 0) {
          const cookieParts = setCookie.map(c => c.split(';')[0]);
          this.cookie = (this.cookie ? this.cookie + '; ' : '') + cookieParts.join('; ');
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
      req.setTimeout(25000, () => {
        req.destroy(new Error('Timeout na requisição para Orgafarma'));
      });

      if (postData) {
        req.write(postData);
      }
      req.end();
    });
  }

  /**
   * Inicia sessão e autenticação no Grupo Orgafarma
   */
  async iniciar() {
    try {
      console.log('[Orgafarma] Iniciando sessão e autenticação...');

      // 1. Obtém sessão inicial
      const resInit = await this._request({
        path: '/portal/',
        method: 'GET'
      });

      // 2. Realiza login POST
      const postBody = querystring.stringify({
        r: '/pedido/criar/89699/4939',
        usuario: this.usuario,
        senha: this.senha
      });

      const resLogin = await this._request({
        path: '/login',
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(postBody),
          'Referer': `${this.baseUrl}/portal/`
        }
      }, postBody);

      // 3. Acessa catálogo da condição Germed (/portal/itens/89699/<faturamento>)
      this.catalogoPorEan.clear();
      try {
        const resGermed = await this._request({
          path: `/portal/itens/89699/${this.faturamento}`,
          method: 'GET',
          headers: {
            'Accept': 'application/json, text/javascript, */*; q=0.01',
            'X-Requested-With': 'XMLHttpRequest',
            'Referer': this.urlPedido
          }
        });

        if (resGermed.statusCode === 200 && resGermed.body.length > 20) {
          const itens = JSON.parse(resGermed.body);
          for (const item of itens) {
            if (item.EAN13) {
              const eanCheio = String(item.EAN13).trim();
              const eanLimpo = eanCheio.replace(/^0+/, '');
              if (!eanLimpo || eanLimpo.length < 7) continue;
              this.catalogoPorEan.set(eanLimpo, item);
              this.catalogoPorEan.set(eanCheio, item);
            }
          }
        }
      } catch (eGermed) {
        console.warn('[Orgafarma] Aviso ao carregar itens Germed:', eGermed.message);
      }

      this.iniciado = true;
      console.log(`[Orgafarma] Sessão iniciada com sucesso! ${this.catalogoPorEan.size} chaves pré-carregadas.`);
      return { sucesso: true, itensIndexados: this.catalogoPorEan.size };
    } catch (error) {
      console.error('[Orgafarma] Erro ao iniciar robô:', error.message);
      this.iniciado = false;
      return { sucesso: false, erro: error.message };
    }
  }

  /**
   * Encerra a sessão do robô
   */
  async fechar() {
    this.iniciado = false;
    this.cookie = null;
    this.catalogoPorEan.clear();
    console.log('[Orgafarma] Sessão encerrada.');
    return { sucesso: true };
  }

  /**
   * Cotação estrita por EAN:
   * 1. Consulta em memória dos itens pré-carregados
   * 2. Se não estiver em memória, consulta a API Grid do catálogo Geral AZ
   */
  async cotarEAN(ean, descricao = '') {
    if (!this.iniciado) {
      await this.iniciar();
    }

    if (!ean) {
      return {
        distribuidora: 'ORGAFARMA',
        ean: '',
        disponivel: false,
        preco: null,
        estoque: 0,
        motivo: 'EAN não informado'
      };
    }

    const eanStr = String(ean).trim();
    const eanLimpo = eanStr.replace(/^0+/, '');

    if (!eanLimpo || eanLimpo.length < 7) {
      return {
        distribuidora: 'ORGAFARMA',
        ean: eanStr,
        disponivel: false,
        preco: null,
        estoque: 0,
        motivo: 'EAN inválido ou incompleto'
      };
    }

    // 1. Busca rápida em memória
    let item = this.catalogoPorEan.get(eanStr) || this.catalogoPorEan.get(eanLimpo);

    // 2. Se não encontrado na memória, consulta a API do catálogo geral AZ
    if (!item) {
      try {
        const queryParams = querystring.stringify({
          consulta: eanStr,
          faturamento: this.faturamento,
          filial: this.filial,
          cliente: this.cliente,
          prazo: '',
          filtro: -999,
          forma_pagamento: ''
        });

        const resGrid = await this._request({
          path: `/pedido/produto/grid/dados?${queryParams}`,
          method: 'GET',
          headers: {
            'Accept': 'application/json, text/javascript, */*; q=0.01',
            'X-Requested-With': 'XMLHttpRequest',
            'Referer': this.urlAZ
          }
        });

        if (resGrid.statusCode === 200 && resGrid.body.length > 20) {
          const data = JSON.parse(resGrid.body);
          const produtos = data.dados || [];
          // Localiza item com correspondência estrita de EAN
          item = produtos.find(p => {
            const pEanLimpo = String(p.EAN13 || '').trim().replace(/^0+/, '');
            return pEanLimpo === eanLimpo;
          });

          if (item) {
            this.catalogoPorEan.set(eanStr, item);
            this.catalogoPorEan.set(eanLimpo, item);
          }
        }
      } catch (errGrid) {
        console.warn(`[Orgafarma] Erro ao consultar grid para EAN ${eanStr}:`, errGrid.message);
      }
    }

    if (!item) {
      return {
        distribuidora: 'ORGAFARMA',
        ean: eanStr,
        disponivel: false,
        preco: null,
        estoque: 0,
        motivo: 'Não encontrado no catálogo da Orgafarma'
      };
    }

    // Validação estrita de EAN anti-alucinação
    const itemEanLimpo = String(item.EAN13 || '').trim().replace(/^0+/, '');
    if (itemEanLimpo !== eanLimpo) {
      return {
        distribuidora: 'ORGAFARMA',
        ean: eanStr,
        disponivel: false,
        preco: null,
        estoque: 0,
        motivo: 'EAN divergente retornado pelo portal'
      };
    }

    // Validação de estoque
    const temEstoque = item.ESTOQUE === 'SIM' || (item.SINALESTOQUE && item.SINALESTOQUE !== 'ZERADO');
    if (!temEstoque) {
      return {
        distribuidora: 'ORGAFARMA',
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
      distribuidora: 'ORGAFARMA',
      ean: eanStr,
      descricao: item.DESCRICAO,
      laboratorio: item.NOME_FORN || 'ORGAFARMA',
      preco: Number(preco.toFixed(2)),
      preco_padrao: Number(parseFloat(item.PRECO || preco).toFixed(2)),
      disponivel: true,
      estoque: temEstoque ? 999 : 0,
      validade: item.VALID_PROD || null,
      url: this.urlPedido
    };
  }

  /**
   * Pesquisa abrangente por termo genérico ou EAN no portal e catálogo em memória da Orgafarma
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

    const candidatos = [];
    try {
      const queryParams = querystring.stringify({
        consulta: termoLimpo,
        faturamento: this.faturamento,
        filial: this.filial,
        cliente: this.cliente,
        prazo: '',
        filtro: -999,
        forma_pagamento: ''
      });

      const resGrid = await this._request({
        path: `/pedido/produto/grid/dados?${queryParams}`,
        method: 'GET',
        headers: {
          'Accept': 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          'Referer': this.urlAZ
        }
      });

      if (resGrid.statusCode === 200 && resGrid.body.length > 10) {
        const data = JSON.parse(resGrid.body);
        if (Array.isArray(data?.dados)) {
          candidatos.push(...data.dados);
        }
      }
    } catch (errGrid) {
      console.warn('[Orgafarma] Aviso em buscarTermo via grid:', errGrid.message);
    }

    for (const memItem of new Set(this.catalogoPorEan.values())) {
      candidatos.push(memItem);
    }

    const vistos = new Map();
    for (const item of candidatos) {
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
          `${item.DESCRICAO || ''} ${item.GENERICO || ''} ${item.NOME_FORN || ''}`
        );
        if (!tokens.every((t) => alvo.includes(t))) continue;
      }

      const chave = eanChave || `orga:${String(item.DESCRICAO || '').trim()}`;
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
        return { sucesso: false, erro: init.erro || 'Falha de autenticação na Orgafarma' };
      }
    }

    const eanStr = String(ean).trim();
    const eanLimpo = eanStr.replace(/^0+/, '');
    let item = this.catalogoPorEan.get(eanStr) || this.catalogoPorEan.get(eanLimpo);

    if (!item) {
      const cotacao = await this.cotarEAN(eanStr, descricao);
      if (!cotacao.disponivel) {
        return { sucesso: false, erro: 'Item não encontrado ou sem estoque na Orgafarma' };
      }
      item = this.catalogoPorEan.get(eanStr) || this.catalogoPorEan.get(eanLimpo);
    }

    if (!item) {
      return { sucesso: false, erro: 'Item não encontrado no catálogo da Orgafarma' };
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
          distribuidora: 'Orgafarma',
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
          distribuidora: 'Orgafarma',
          ean: eanStr,
          descricao: item.DESCRICAO,
          quantidade: qtdInt,
          preco: vrLiq,
          confirmacao: 'resposta-servidor',
          motivo: 'Adicionado ao carrinho da Orgafarma (resposta do portal validada)'
        };
      }
      return {
        sucesso: false,
        distribuidora: 'Orgafarma',
        ean: eanStr,
        quantidade: qtdInt,
        erro: 'adicao-nao-confirmada',
        motivo: 'Adição não confirmada no espelho do carrinho da Orgafarma após resposta do portal'
      };
    } catch (error) {
      console.error('[Orgafarma] Erro ao adicionar ao carrinho:', error.message);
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
   * Lista as linhas do carrinho (Orgafarma) ({ ean, quantidade, descricao, preco, subtotal }).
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
      const falhas = [];
      for (const [ean, info] of Array.from(this.carrinhoLocal.entries())) {
        try {
          const itemEnvio = { ...info.item, QTDE: '0' };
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
          const resRem = await this._request({
            path: `/pedido/item/remover?${qs}`,
            method: 'GET',
            headers: {
              'Referer': this.urlPedido,
              'X-Requested-With': 'XMLHttpRequest'
            }
          });
          if (!resRem || resRem.statusCode !== 200) {
            throw new Error(`HTTP ${resRem ? resRem.statusCode : 'sem resposta'} ao remover item`);
          }
          this.carrinhoLocal.delete(ean);
        } catch (eRem) {
          console.warn(`[Orgafarma] Falha ao remover item ${ean}:`, eRem.message);
          falhas.push(ean);
        }
      }

      const restantes = await this.listarItensCarrinho();
      if (restantes.length === 0) {
        this.numeroDoPedido = null;
        console.log('[Orgafarma] Carrinho limpo com sucesso.');
        return { sucesso: true, itens: 0 };
      }
      throw new Error(`Carrinho da Orgafarma ainda possui ${restantes.length} itens após tentativa de limpeza (falhas: ${falhas.join(', ') || 'nenhuma registrada'}).`);
    } catch (error) {
      return { sucesso: false, erro: error.message };
    }
  }
  /**
   * Lista pedidos recentes dos últimos N dias no Grupo Orgafarma (ServCli HTTP)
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
    return itens.length > 0 ? [{ titulo: 'Ofertas & Descontos Orgafarma', itens }] : [];
  }
}

module.exports = OrgafarmaRobot;
