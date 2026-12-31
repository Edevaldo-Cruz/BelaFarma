/**
 * Persistência local (localStorage) para contagem de inventário por computador (Issue #59).
 * Cada navegador mantém sua própria contagem offline e envia o lote consolidado ao servidor
 * com idempotency_key (batch_id) para evitar duplicidade em reenvios.
 */

export interface LocalInventoryItem {
  codigo_barras: string;
  descricao: string;
  quantidade: number;
  data_hora_bip: string;
  data_hora_ultimo_bip: string;
}

export interface LocalSessionCache {
  sessao_id: string;
  terminal_id: string;
  terminal_nome: string;
  batch_id: string;
  iniciado_em: string;
  atualizado_em: string;
  items: LocalInventoryItem[];
}

export interface TerminalIdentity {
  terminal_id: string;
  terminal_nome: string;
}

const TERMINAL_ID_KEY = 'belafarma_inv_terminal_id';
const TERMINAL_NAME_KEY = 'belafarma_inv_terminal_name';
const CATALOG_MAP_KEY = 'belafarma_inv_catalog_map';
const SESSION_CACHE_PREFIX = 'belafarma_inv_cache_';

function gerarIdCurto(prefixo: string): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefixo}_${rand}`;
}

export function gerarBatchId(): string {
  return gerarIdCurto('batch');
}

export function getOrCreateTerminalIdentity(userName?: string): TerminalIdentity {
  try {
    let terminalId = localStorage.getItem(TERMINAL_ID_KEY) || '';
    if (!terminalId || terminalId.length < 3) {
      terminalId = gerarIdCurto('term');
      localStorage.setItem(TERMINAL_ID_KEY, terminalId);
    }
    let terminalNome = localStorage.getItem(TERMINAL_NAME_KEY) || '';
    if (!terminalNome.trim()) {
      const sufixo = terminalId.slice(-4).toUpperCase();
      terminalNome = userName ? `PC ${userName} (${sufixo})` : `Computador ${sufixo}`;
      localStorage.setItem(TERMINAL_NAME_KEY, terminalNome);
    }
    return { terminal_id: terminalId, terminal_nome: terminalNome };
  } catch {
    return {
      terminal_id: gerarIdCurto('term'),
      terminal_nome: userName ? `PC ${userName}` : 'Computador Local'
    };
  }
}

export function setTerminalName(name: string): string {
  const limpo = String(name || '').trim().slice(0, 60);
  if (!limpo) return '';
  try {
    localStorage.setItem(TERMINAL_NAME_KEY, limpo);
  } catch {
    // Ignora falha de quota
  }
  return limpo;
}

export function createEmptyLocalSessionCache(
  sessaoId: string,
  identity: TerminalIdentity
): LocalSessionCache {
  const nowIso = new Date().toISOString();
  return {
    sessao_id: sessaoId,
    terminal_id: identity.terminal_id,
    terminal_nome: identity.terminal_nome,
    batch_id: gerarBatchId(),
    iniciado_em: nowIso,
    atualizado_em: nowIso,
    items: []
  };
}

export function loadLocalSessionCache(
  sessaoId: string,
  identity: TerminalIdentity
): LocalSessionCache {
  if (!sessaoId) return createEmptyLocalSessionCache('', identity);
  try {
    const raw = localStorage.getItem(`${SESSION_CACHE_PREFIX}${sessaoId}`);
    if (!raw) return createEmptyLocalSessionCache(sessaoId, identity);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.sessao_id !== sessaoId) {
      return createEmptyLocalSessionCache(sessaoId, identity);
    }
    const items: LocalInventoryItem[] = Array.isArray(parsed.items)
      ? parsed.items
          .filter((it: any) => it && typeof it.codigo_barras === 'string' && Number(it.quantidade) > 0)
          .map((it: any) => ({
            codigo_barras: String(it.codigo_barras).trim(),
            descricao: String(it.descricao || 'Produto Desconhecido').trim(),
            quantidade: Number(it.quantidade) || 0,
            data_hora_bip: String(it.data_hora_bip || new Date().toISOString()),
            data_hora_ultimo_bip: String(it.data_hora_ultimo_bip || it.data_hora_bip || new Date().toISOString())
          }))
      : [];
    return {
      sessao_id: sessaoId,
      terminal_id: identity.terminal_id,
      terminal_nome: identity.terminal_nome,
      batch_id: String(parsed.batch_id || gerarBatchId()),
      iniciado_em: String(parsed.iniciado_em || new Date().toISOString()),
      atualizado_em: String(parsed.atualizado_em || new Date().toISOString()),
      items
    };
  } catch {
    return createEmptyLocalSessionCache(sessaoId, identity);
  }
}

export function saveLocalSessionCache(cache: LocalSessionCache): boolean {
  if (!cache || !cache.sessao_id) return false;
  try {
    localStorage.setItem(`${SESSION_CACHE_PREFIX}${cache.sessao_id}`, JSON.stringify(cache));
    return true;
  } catch {
    return false;
  }
}

export function clearLocalSessionCache(sessaoId: string): void {
  if (!sessaoId) return;
  try {
    localStorage.removeItem(`${SESSION_CACHE_PREFIX}${sessaoId}`);
  } catch {
    // Ignora
  }
}

export function addLocalBip(
  cache: LocalSessionCache,
  entry: {
    codigo_barras: string;
    descricao?: string;
    quantidade?: number;
    nowIso?: string;
  }
): { cache: LocalSessionCache; item: LocalInventoryItem; isNew: boolean } {
  const codigo = String(entry.codigo_barras || '').trim();
  const qty = Number(entry.quantidade ?? 1);
  const nowIso = entry.nowIso || new Date().toISOString();
  const descInformada = String(entry.descricao || '').trim();

  const existingIdx = cache.items.findIndex(it => it.codigo_barras === codigo);
  let nextItems: LocalInventoryItem[];
  let updatedItem: LocalInventoryItem;
  let isNew = false;

  if (existingIdx >= 0) {
    const prev = cache.items[existingIdx];
    const nextDesc = (prev.descricao === 'Produto Desconhecido' && descInformada)
      ? descInformada
      : prev.descricao;
    updatedItem = {
      ...prev,
      descricao: nextDesc,
      quantidade: prev.quantidade + qty,
      data_hora_ultimo_bip: nowIso
    };
    nextItems = [...cache.items];
    nextItems[existingIdx] = updatedItem;
  } else {
    isNew = true;
    updatedItem = {
      codigo_barras: codigo,
      descricao: descInformada || 'Produto Desconhecido',
      quantidade: qty,
      data_hora_bip: nowIso,
      data_hora_ultimo_bip: nowIso
    };
    nextItems = [updatedItem, ...cache.items];
  }

  nextItems.sort((a, b) =>
    new Date(b.data_hora_ultimo_bip || b.data_hora_bip).getTime() -
    new Date(a.data_hora_ultimo_bip || a.data_hora_bip).getTime()
  );

  return {
    cache: {
      ...cache,
      atualizado_em: nowIso,
      items: nextItems
    },
    item: updatedItem,
    isNew
  };
}

export function updateLocalItemQty(
  cache: LocalSessionCache,
  barcode: string,
  qty: number
): LocalSessionCache {
  const nowIso = new Date().toISOString();
  const safeQty = Number.isFinite(qty) && qty >= 0 ? qty : 0;
  const nextItems = safeQty === 0
    ? cache.items.filter(it => it.codigo_barras !== barcode)
    : cache.items.map(it =>
        it.codigo_barras === barcode ? { ...it, quantidade: safeQty } : it
      );
  return {
    ...cache,
    atualizado_em: nowIso,
    items: nextItems
  };
}

export function updateLocalItemDescricao(
  cache: LocalSessionCache,
  barcode: string,
  descricao: string
): LocalSessionCache {
  const desc = String(descricao || '').trim();
  if (!desc) return cache;
  return {
    ...cache,
    atualizado_em: new Date().toISOString(),
    items: cache.items.map(it =>
      it.codigo_barras === barcode ? { ...it, descricao: desc } : it
    )
  };
}

export function removeLocalItem(
  cache: LocalSessionCache,
  barcode: string
): LocalSessionCache {
  return {
    ...cache,
    atualizado_em: new Date().toISOString(),
    items: cache.items.filter(it => it.codigo_barras !== barcode)
  };
}

export function saveCatalogMap(items: Array<{ c: string; d: string }>): void {
  if (!Array.isArray(items) || items.length === 0) return;
  try {
    const map: Record<string, string> = {};
    for (const it of items) {
      if (it && it.c && it.d) {
        map[String(it.c).trim()] = String(it.d).trim();
      }
    }
    localStorage.setItem(CATALOG_MAP_KEY, JSON.stringify(map));
  } catch {
    // Se estourar quota do localStorage, segue sem mapa offline
  }
}

export function lookupLocalCatalog(barcode: string): string {
  const raw = String(barcode || '').trim();
  if (!raw) return '';
  try {
    const json = localStorage.getItem(CATALOG_MAP_KEY);
    if (!json) return '';
    const map = JSON.parse(json) as Record<string, string>;
    if (map[raw]) return map[raw];
    const semZeros = raw.replace(/^0+/, '');
    if (semZeros) {
      if (map[semZeros]) return map[semZeros];
      if (semZeros.length <= 13 && map[semZeros.padStart(13, '0')]) {
        return map[semZeros.padStart(13, '0')];
      }
      if (semZeros.length <= 14 && map[semZeros.padStart(14, '0')]) {
        return map[semZeros.padStart(14, '0')];
      }
    }
    return '';
  } catch {
    return '';
  }
}
