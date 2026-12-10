/**
 * ================================================================================
 * Belinha — Cliente da API oficial do iFood (Merchant API) — iFood Direto, Fase 1
 * Issue #20
 * ================================================================================
 *
 * Fundação 100% testável offline: nenhum teste deste módulo faz chamada real
 * nem precisa de credenciais — o `fetch` é injetável (`fetchImpl`) e o relógio
 * e o `sleep` também (`nowImpl`, `sleepImpl`).
 *
 * Autenticação OAuth2 (`client_credentials`):
 *  - `POST /authentication/v1.0/oauth/token` com `grantType`, `clientId` e
 *    `clientSecret` (form-urlencoded), usando `IFOOD_CLIENT_ID`,
 *    `IFOOD_CLIENT_SECRET` e `IFOOD_API_BASE_URL` (default
 *    `https://merchant-api.ifood.com.br`).
 *  - NUNCA hardcodear credenciais: sem `IFOOD_CLIENT_ID`/`IFOOD_CLIENT_SECRET`
 *    e fora do dry-run, `getAccessToken()` lança erro claro.
 *  - Cache do `accessToken` em memória com renovação preventiva (~60s antes
 *    de `expiresIn`).
 *
 * Cliente HTTP resiliente (`request()`):
 *  - Retry exponencial em `429` e `5xx`, respeitando `Retry-After` quando
 *    presente; máximo de tentativas configurável (`maxAttempts`, padrão 3).
 *  - Sem retry em `4xx` definitivos (`400`, `403`, `404`); `401` faz 1
 *    refresh de token e tenta 1 vez.
 *
 * Modo Dry-Run (`dryRun: true` por padrão):
 *  - Qualquer escrita (`POST`/`PUT`/`PATCH`/`DELETE`) NÃO dispara HTTP e
 *    retorna `{ dryRun: true, simulated: true, method, path, payload }`.
 *  - Sem credenciais e em dry-run, `getAccessToken()` devolve um token
 *    sintético em memória (sem HTTP), para leituras continuarem testáveis
 *    offline com `fetchImpl` mockado. Com credenciais, o OAuth2 real é feito
 *    mesmo em dry-run (as escritas continuam simuladas).
 *
 * Métodos de catálogo (Fase 1 — base para as próximas fases):
 *  - Os caminhos e corpos seguem a Merchant API pública do iFood, mas DEVEM
 *    ser confirmados contra a documentação oficial antes da primeira chamada
 *    real (Fase 2). Com `dryRun: true` (padrão) nada real é chamado.
 *
 * Uso:
 *   const { criarIfoodClient } = require('./ifood-api.service.js');
 *   const ifood = criarIfoodClient({ dryRun: true });
 *   await ifood.listarCatalogos('merchant-id');
 */
'use strict';

const DEFAULT_BASE_URL = 'https://merchant-api.ifood.com.br';
const TOKEN_PATH = '/authentication/v1.0/oauth/token';
// Renovação preventiva: o token é renovado ~60s antes de expirar.
const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 200;
const MAX_RETRY_DELAY_MS = 30 * 1000;

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function sleepPadrao(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function montarUrl(baseUrl, caminho, query) {
  const url = `${baseUrl}${caminho}`;
  if (!query || Object.keys(query).length === 0) return url;
  const params = new URLSearchParams();
  for (const [chave, valor] of Object.entries(query)) {
    if (valor !== undefined && valor !== null) params.append(chave, String(valor));
  }
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

/**
 * Converte `Retry-After` (segundos ou data HTTP) em milissegundos.
 * Retorna null quando o valor é ausente/inválido.
 */
function parseRetryAfterMs(valor) {
  if (valor === undefined || valor === null || valor === '') return null;
  const segundos = Number(valor);
  if (Number.isFinite(segundos)) return Math.max(0, segundos * 1000);
  const data = Date.parse(String(valor));
  if (Number.isFinite(data)) return Math.max(0, data - Date.now());
  return null;
}

function lerRetryAfter(resposta) {
  if (!resposta || !resposta.headers) return null;
  try {
    if (typeof resposta.headers.get === 'function') {
      return resposta.headers.get('retry-after');
    }
    return resposta.headers['retry-after'] ?? resposta.headers['Retry-After'] ?? null;
  } catch (_e) {
    return null;
  }
}

function calcularAtrasoRetry(resposta, tentativa, retryBaseMs) {
  const viaHeader = parseRetryAfterMs(lerRetryAfter(resposta));
  const atraso = viaHeader !== null ? viaHeader : retryBaseMs * 2 ** (tentativa - 1);
  return Math.min(atraso, MAX_RETRY_DELAY_MS);
}

async function lerCorpoSucesso(resposta) {
  if (!resposta) return null;
  if (resposta.status === 204) return null;
  try {
    if (typeof resposta.json === 'function') return await resposta.json();
  } catch (_e) {
    // Corpo vazio ou não-JSON: tenta texto.
  }
  try {
    if (typeof resposta.text === 'function') {
      const texto = await resposta.text();
      return texto === '' ? null : texto;
    }
  } catch (_e) {
    // Sem corpo legível.
  }
  return null;
}

async function lerCorpoErro(resposta) {
  if (!resposta || typeof resposta.text !== 'function') return '';
  try {
    const texto = await resposta.text();
    return (texto || '').trim().slice(0, 300);
  } catch (_e) {
    return '';
  }
}

function erroHttp(metodo, caminho, status, detalhe) {
  const erro = new Error(
    `iFood: ${metodo} ${caminho} falhou (HTTP ${status})${detalhe ? ` — ${detalhe}` : ''}.`
  );
  erro.status = status;
  return erro;
}

function exigirMerchantId(merchantId) {
  if (!merchantId || typeof merchantId !== 'string') {
    throw new Error('iFood: merchantId é obrigatório (string não vazia).');
  }
}

function exigirItemCatalogo(payload, campos) {
  for (const campo of campos) {
    if (payload[campo] === undefined || payload[campo] === null || payload[campo] === '') {
      throw new Error(`iFood: payload exige "${campo}".`);
    }
  }
}

class IfoodApiClient {
  /**
   * @param {object} [opcoes]
   * @param {string} [opcoes.clientId] — padrão: env `IFOOD_CLIENT_ID`.
   * @param {string} [opcoes.clientSecret] — padrão: env `IFOOD_CLIENT_SECRET`.
   * @param {string} [opcoes.baseUrl] — padrão: env `IFOOD_API_BASE_URL` ou
   *   `https://merchant-api.ifood.com.br`.
   * @param {boolean} [opcoes.dryRun=true] — escritas simuladas, sem HTTP.
   * @param {number} [opcoes.maxAttempts=3] — tentativas por requisição.
   * @param {number} [opcoes.retryBaseMs=200] — base do backoff exponencial.
   * @param {Function} [opcoes.fetchImpl] — `fetch(url, init)` injetável
   *   (testes offline). Padrão: `globalThis.fetch`.
   * @param {Function} [opcoes.sleepImpl] — `sleep(ms)` injetável (testes).
   * @param {Function} [opcoes.nowImpl] — relógio injetável (testes).
   */
  constructor(opcoes = {}) {
    this.clientId = opcoes.clientId || null;
    this.clientSecret = opcoes.clientSecret || null;
    this.baseUrl = (
      opcoes.baseUrl ||
      process.env.IFOOD_API_BASE_URL ||
      DEFAULT_BASE_URL
    ).replace(/\/+$/, '');
    this.dryRun = opcoes.dryRun !== undefined ? !!opcoes.dryRun : true;
    this.maxAttempts =
      Number.isInteger(opcoes.maxAttempts) && opcoes.maxAttempts >= 1
        ? opcoes.maxAttempts
        : DEFAULT_MAX_ATTEMPTS;
    this.retryBaseMs =
      Number.isInteger(opcoes.retryBaseMs) && opcoes.retryBaseMs >= 0
        ? opcoes.retryBaseMs
        : DEFAULT_RETRY_BASE_MS;
    this._fetch =
      opcoes.fetchImpl ||
      (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this._sleep = typeof opcoes.sleepImpl === 'function' ? opcoes.sleepImpl : sleepPadrao;
    this._now = typeof opcoes.nowImpl === 'function' ? opcoes.nowImpl : () => Date.now();
    // Cache em memória: { accessToken, expiresAt (ms) }.
    this._token = null;
  }

  /** Config efetiva (nunca expõe o secret). */
  getConfig() {
    return {
      baseUrl: this.baseUrl,
      dryRun: this.dryRun,
      maxAttempts: this.maxAttempts,
      temCredenciais: Boolean(
        (this.clientId || process.env.IFOOD_CLIENT_ID) &&
          (this.clientSecret || process.env.IFOOD_CLIENT_SECRET)
      )
    };
  }

  /**
   * Devolve um `accessToken` válido, usando o cache quando ainda falta mais
   * de ~60s para expirar. Com `forceRefresh: true`, ignora o cache.
   */
  async getAccessToken({ forceRefresh = false } = {}) {
    const agora = this._now();
    if (
      !forceRefresh &&
      this._token &&
      this._token.expiresAt - agora > TOKEN_REFRESH_MARGIN_MS
    ) {
      return this._token.accessToken;
    }

    const clientId = this.clientId || process.env.IFOOD_CLIENT_ID || '';
    const clientSecret = this.clientSecret || process.env.IFOOD_CLIENT_SECRET || '';
    if (!clientId || !clientSecret) {
      if (this.dryRun) {
        // Dry-run/mock sem credenciais: token sintético em memória, sem HTTP.
        this._token = { accessToken: 'dry-run-token', expiresAt: agora + 3600 * 1000 };
        return this._token.accessToken;
      }
      throw new Error(
        'iFood: IFOOD_CLIENT_ID e IFOOD_CLIENT_SECRET não configurados. ' +
          'Defina as variáveis de ambiente (nunca commite os valores) ou passe ' +
          'clientId/clientSecret ao criar o cliente.'
      );
    }

    if (!this._fetch) {
      throw new Error('iFood: nenhum fetch disponível (passe fetchImpl ao criar o cliente).');
    }
    const corpo = new URLSearchParams({
      grantType: 'client_credentials',
      clientId,
      clientSecret
    });
    const resposta = await this._fetch(`${this.baseUrl}${TOKEN_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: corpo.toString()
    });
    if (!resposta || resposta.status < 200 || resposta.status >= 300) {
      const detalhe = await lerCorpoErro(resposta);
      throw new Error(
        `iFood: falha na autenticação OAuth2 (HTTP ${resposta ? resposta.status : 'sem resposta'})` +
          `${detalhe ? ` — ${detalhe}` : ''}.`
      );
    }
    const dados = await resposta.json();
    if (!dados || !dados.accessToken) {
      throw new Error('iFood: resposta de autenticação sem accessToken.');
    }
    const expiraEmMs = (Number(dados.expiresIn) > 0 ? Number(dados.expiresIn) : 3600) * 1000;
    this._token = { accessToken: dados.accessToken, expiresAt: agora + expiraEmMs };
    return this._token.accessToken;
  }

  /**
   * Requisição à Merchant API com retry e dry-run.
   * @param {object} args
   * @param {string} [args.method='GET']
   * @param {string} args.path caminho (ex.: `/catalog/v1.0/...`).
   * @param {object} [args.body] corpo JSON (ou null).
   * @param {object} [args.query] query string.
   * @param {object} [args.headers] cabeçalhos extras.
   * @param {boolean} [args.auth=true] inclui `Authorization: Bearer <token>`.
   * @returns {Promise<object|string|null>} corpo JSON (ou texto/null).
   *   Em dry-run, escritas retornam
   *   `{ dryRun: true, simulated: true, method, path, payload }` sem HTTP.
   */
  async request({ method = 'GET', path, body = null, query = null, headers = {}, auth = true } = {}) {
    if (!path || typeof path !== 'string') {
      throw new Error('iFood: request() exige path (ex.: /catalog/v1.0/...).');
    }
    const metodo = String(method).toUpperCase();
    const caminho = path.startsWith('/') ? path : `/${path}`;
    const ehEscrita = WRITE_METHODS.has(metodo);

    if (ehEscrita && this.dryRun) {
      // Dry-run: nenhuma escrita dispara HTTP — retorno simulado.
      return { dryRun: true, simulated: true, method: metodo, path: caminho, payload: body ?? null };
    }
    if (!this._fetch) {
      throw new Error('iFood: nenhum fetch disponível (passe fetchImpl ao criar o cliente).');
    }

    const url = montarUrl(this.baseUrl, caminho, query);
    let token = null;
    if (auth) token = await this.getAccessToken();

    let jaAtualizouToken = false;
    for (let tentativa = 1; tentativa <= this.maxAttempts; tentativa++) {
      const cabecalhos = { ...headers };
      if (auth && token) cabecalhos.Authorization = `Bearer ${token}`;
      if (body !== null && body !== undefined) cabecalhos['Content-Type'] = 'application/json';

      const resposta = await this._fetch(url, {
        method: metodo,
        headers: cabecalhos,
        body: body !== null && body !== undefined ? JSON.stringify(body) : undefined
      });
      const status = resposta ? resposta.status : 0;

      if (status >= 200 && status < 300) {
        return await lerCorpoSucesso(resposta);
      }

      if (status === 401 && auth && !jaAtualizouToken) {
        // 401: 1 refresh de token e 1 nova tentativa.
        if (tentativa >= this.maxAttempts) {
          throw erroHttp(metodo, caminho, status, await lerCorpoErro(resposta));
        }
        jaAtualizouToken = true;
        token = await this.getAccessToken({ forceRefresh: true });
        continue;
      }

      if (RETRYABLE_STATUS.has(status) && tentativa < this.maxAttempts) {
        await this._sleep(calcularAtrasoRetry(resposta, tentativa, this.retryBaseMs));
        continue;
      }

      throw erroHttp(metodo, caminho, status, await lerCorpoErro(resposta));
    }
    throw new Error(`iFood: ${metodo} ${caminho} falhou após ${this.maxAttempts} tentativas.`);
  }

  // ---------------------------------------------------------------------------
  // Métodos de catálogo (base para as Fases 2–3).
  // ---------------------------------------------------------------------------

  /** Lista os catálogos de um merchant. */
  async listarCatalogos(merchantId) {
    exigirMerchantId(merchantId);
    return this.request({
      method: 'GET',
      path: `/catalog/v1.0/merchants/${encodeURIComponent(merchantId)}/catalogs`
    });
  }

  /** Lista os itens de um catálogo. */
  async listarItensCatalogo(merchantId, catalogId) {
    exigirMerchantId(merchantId);
    if (!catalogId) throw new Error('iFood: listarItensCatalogo exige catalogId.');
    return this.request({
      method: 'GET',
      path:
        `/catalog/v1.0/merchants/${encodeURIComponent(merchantId)}` +
        `/catalogs/${encodeURIComponent(catalogId)}/items`
    });
  }

  /**
   * Atualiza o preço de um item.
   * @param {string} merchantId
   * @param {object} payload `{ catalogId, itemId, price }`.
   */
  async atualizarPrecoItem(merchantId, payload = {}) {
    exigirMerchantId(merchantId);
    exigirItemCatalogo(payload, ['catalogId', 'itemId', 'price']);
    if (typeof payload.price !== 'number' || !Number.isFinite(payload.price) || payload.price < 0) {
      throw new Error('iFood: atualizarPrecoItem exige "price" (número >= 0).');
    }
    return this.request({
      method: 'PATCH',
      path:
        `/catalog/v1.0/merchants/${encodeURIComponent(merchantId)}` +
        `/catalogs/${encodeURIComponent(payload.catalogId)}` +
        `/items/${encodeURIComponent(payload.itemId)}/price`,
      body: { price: payload.price }
    });
  }

  /**
   * Atualiza o estoque de um item.
   * @param {string} merchantId
   * @param {object} payload `{ catalogId, itemId, stock }`.
   */
  async atualizarEstoqueItem(merchantId, payload = {}) {
    exigirMerchantId(merchantId);
    exigirItemCatalogo(payload, ['catalogId', 'itemId', 'stock']);
    if (!Number.isInteger(payload.stock) || payload.stock < 0) {
      throw new Error('iFood: atualizarEstoqueItem exige "stock" (inteiro >= 0).');
    }
    return this.request({
      method: 'PATCH',
      path:
        `/catalog/v1.0/merchants/${encodeURIComponent(merchantId)}` +
        `/catalogs/${encodeURIComponent(payload.catalogId)}` +
        `/items/${encodeURIComponent(payload.itemId)}/stock`,
      body: { stock: payload.stock }
    });
  }

  /**
   * Atualiza o status de um item (ex.: `AVAILABLE`, `UNAVAILABLE`).
   * @param {string} merchantId
   * @param {object} payload `{ catalogId, itemId, status }`.
   */
  async atualizarStatusItem(merchantId, payload = {}) {
    exigirMerchantId(merchantId);
    exigirItemCatalogo(payload, ['catalogId', 'itemId', 'status']);
    if (typeof payload.status !== 'string' || payload.status.trim() === '') {
      throw new Error('iFood: atualizarStatusItem exige "status" (string não vazia).');
    }
    return this.request({
      method: 'PATCH',
      path:
        `/catalog/v1.0/merchants/${encodeURIComponent(merchantId)}` +
        `/catalogs/${encodeURIComponent(payload.catalogId)}` +
        `/items/${encodeURIComponent(payload.itemId)}/status`,
      body: { status: payload.status }
    });
  }
}

function criarIfoodClient(opcoes) {
  return new IfoodApiClient(opcoes);
}

module.exports = {
  IfoodApiClient,
  criarIfoodClient,
  DEFAULT_BASE_URL,
  TOKEN_PATH,
  TOKEN_REFRESH_MARGIN_MS
};
