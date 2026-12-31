import React, { useState, useEffect, useRef } from 'react';
import { 
  Barcode, ClipboardList, Check, RefreshCw, X, Play, 
  AlertTriangle, AlertCircle, ShoppingCart, ArrowLeft, Loader2, Save, FileText, Search,
  Monitor, Upload, Trash2
} from 'lucide-react';
import { User, UserRole } from '../types';
import { useToast } from './ToastContext';
import { InventoryFiscalExportModal } from './InventoryFiscalExportModal';
import {
  LocalSessionCache,
  TerminalIdentity,
  getOrCreateTerminalIdentity,
  setTerminalName as persistTerminalName,
  loadLocalSessionCache,
  saveLocalSessionCache,
  clearLocalSessionCache,
  createEmptyLocalSessionCache,
  addLocalBip,
  updateLocalItemQty,
  updateLocalItemDescricao,
  removeLocalItem,
  saveCatalogMap,
  lookupLocalCatalog
} from '../utils/inventoryLocalCache';

interface TerminalCacheRecord {
  id: string;
  sessao_id: string;
  terminal_id: string;
  terminal_nome: string;
  usuario_nome?: string | null;
  status: 'aberto' | 'enviado' | 'descartado';
  itens_estimados: number;
  unidades_estimadas: number;
  iniciado_em: string;
  atualizado_em: string;
  enviado_em?: string | null;
  descartado_em?: string | null;
  descartado_por?: string | null;
  motivo_descarte?: string | null;
}

interface InventoryItem {
  codigo_barras: string;
  descricao: string;
  quantidade_contada: number;
  quantidade_vendida: number;
  vendas_digifarma?: number;
  vendas_belinha_pendentes?: number;
  data_hora_bip: string;
  data_hora_ultimo_bip?: string;
  sincronizado?: number;
  erro_sinc?: string | null;
}

interface ReportItem {
  codigo_barras: string;
  descricao: string;
  quantidade_contada: number;
  vendas_periodo: number;
  vendas_digifarma?: number;
  vendas_belinha_pendentes?: number;
  saldo_anterior?: number | null;
  estoque_corrigido: number | null;
  divergencia?: number | null;
  giro_30d: number;
  media_diaria: number;
  dias_cobertura: number;
  status_estoque: 'Crítico' | 'Normal' | 'Sobrando' | string;
  sincronizado: boolean;
  erro_sinc?: string;
}

interface InventorySession {
  id: string;
  data_inicio: string;
  data_fim?: string;
  status: 'aberto' | 'finalizado';
  modo_teste?: number;
}

// Parser de moeda brasileira: "1.234,56" -> 1234.56 (antes virava 1.234).
const parseMoedaBR = (valor: string): number => {
  let texto = valor.trim().replace(/^R\$\s*/i, '').replace(/\s+/g, '');
  if (!texto) return NaN;
  if (texto.includes(',')) {
    texto = texto.replace(/\./g, '').replace(',', '.');
  }
  if (!/^-?\d+(\.\d+)?$/.test(texto)) return NaN;
  return parseFloat(texto);
};

interface SearchSuggestion {
  codigo_barras: string;
  produto_id: string;
  descricao: string;
  estoque_atual: number;
  preco_venda: number;
}

interface InventoryManagerProps {
  user: User;
}

// Utilitário para tocar feedback sonoro via AudioContext nativo (sem depender de arquivos estáticos de áudio)
const playSound = (type: 'success' | 'error') => {
  try {
    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioContextClass) return;
    const ctx = new AudioContextClass();
    
    // Força o resume caso o navegador suspenda o áudio por políticas de autoplay
    if (ctx.state === 'suspended') {
      ctx.resume();
    }

    if (type === 'success') {
      // Som de sucesso: bip duplo ("bi-bip") rápido e suave
      // Bip 1
      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.frequency.setValueAtTime(800, ctx.currentTime);
      gain1.gain.setValueAtTime(0.2, ctx.currentTime);
      gain1.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
      osc1.start(ctx.currentTime);
      osc1.stop(ctx.currentTime + 0.08);

      // Bip 2 (um pouco depois e mais agudo)
      const osc2 = ctx.createOscillator();
      const gain2 = ctx.createGain();
      osc2.connect(gain2);
      gain2.connect(ctx.destination);
      osc2.frequency.setValueAtTime(1000, ctx.currentTime + 0.1);
      gain2.gain.setValueAtTime(0.2, ctx.currentTime + 0.1);
      gain2.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
      osc2.start(ctx.currentTime + 0.1);
      osc2.stop(ctx.currentTime + 0.18);
    } else if (type === 'error') {
      // Som de erro/atenção de 3 segundos (sirene oscilante de advertência)
      const duration = 3.0;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      
      osc.type = 'sawtooth'; // Onda dente de serra para ser bem audível/estridente
      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.frequency.setValueAtTime(200, ctx.currentTime);
      
      // Efeito de oscilação estilo sirene
      const oscFreqs = [180, 240];
      for (let t = 0; t < duration; t += 0.3) {
        osc.frequency.setValueAtTime(oscFreqs[Math.floor(t / 0.3) % 2], ctx.currentTime + t);
      }
      
      gain.gain.setValueAtTime(0.7, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0.001, ctx.currentTime + duration);

      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + duration);
    }
  } catch (err) {
    console.error('[Som] Erro ao reproduzir feedback sonoro:', err);
  }
};

export const InventoryManager: React.FC<InventoryManagerProps> = ({ user }) => {
  const [session, setSession] = useState<InventorySession | null>(null);
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [barcodeInput, setBarcodeInput] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmittingBip, setIsSubmittingBip] = useState(false);
  const [isFinalizing, setIsFinalizing] = useState(false);
  
  // Modais
  const [isConfirmFinalizeOpen, setIsConfirmFinalizeOpen] = useState(false);
  const [isUnknownProductOpen, setIsUnknownProductOpen] = useState(false);
  const [unknownBarcode, setUnknownBarcode] = useState('');
  const [unknownName, setUnknownName] = useState('');
  const [newProductPrice, setNewProductPrice] = useState('0,00');
  const [newProductQty, setNewProductQty] = useState('1');
  const [isLookingUpEan, setIsLookingUpEan] = useState(false);
  const [isSavingNewProduct, setIsSavingNewProduct] = useState(false);
  
  // Novos Estados
  const [isTestMode, setIsTestMode] = useState(false);
  const [isSyncingCache, setIsSyncingCache] = useState(false);
  const [qtyMultiplier, setQtyMultiplier] = useState(1);
  const [isConfirmResetOpen, setIsConfirmResetOpen] = useState(false);
  const [itemParaExcluir, setItemParaExcluir] = useState<InventoryItem | null>(null);
  const [isResetting, setIsResetting] = useState(false);
  const [pendenciasBelinhaTotal, setPendenciasBelinhaTotal] = useState(0);
  const [isFiscalExportOpen, setIsFiscalExportOpen] = useState(false);
  const [finalizeErrorModal, setFinalizeErrorModal] = useState<{
    error: string;
    falhas: Array<{ codigo_barras: string; descricao: string; erro: string }>;
  } | null>(null);
  const [showOnlyErrors, setShowOnlyErrors] = useState(false);

  // Issue #59: cache local por computador, envio em lote e trava na finalização
  const [terminalIdentity, setTerminalIdentity] = useState<TerminalIdentity>(() =>
    getOrCreateTerminalIdentity(user?.name)
  );
  const [editingTerminalName, setEditingTerminalName] = useState(false);
  const [terminalNameDraft, setTerminalNameDraft] = useState('');
  const [localCache, setLocalCache] = useState<LocalSessionCache | null>(null);
  const [serverCaches, setServerCaches] = useState<TerminalCacheRecord[]>([]);
  const [isSendingCache, setIsSendingCache] = useState(false);
  const [discardTargetCache, setDiscardTargetCache] = useState<TerminalCacheRecord | null>(null);
  const [discardReason, setDiscardReason] = useState('');
  const [discardConfirmed, setDiscardConfirmed] = useState(false);
  const [isDiscardingCache, setIsDiscardingCache] = useState(false);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const catalogLoadedRef = useRef<boolean>(false);

  // Autocomplete por nome (igual ao PDV) na barra de bip
  const [searchResults, setSearchResults] = useState<SearchSuggestion[]>([]);
  const [isSearchingProducts, setIsSearchingProducts] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  
  // Edição inline
  const [editingBarcode, setEditingBarcode] = useState<string | null>(null);
  const [editingQty, setEditingQty] = useState('');
  
  // Relatórios pós-finalização
  const [report, setReport] = useState<ReportItem[] | null>(null);
  const [finishedSessionId, setFinishedSessionId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'adjustments' | 'unscanned'>('adjustments');
  const [unscannedItems, setUnscannedItems] = useState<any[]>([]);
  const [isLoadingUnscanned, setIsLoadingUnscanned] = useState(false);

  const barcodeInputRef = useRef<HTMLInputElement>(null);
  const { addToast } = useToast();

  // Carrega a sessão ativa na montagem do componente e monitora status de rede
  useEffect(() => {
    fetchSessionStatus();
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Hidrata cache local e baixa catálogo compacto quando uma sessão está aberta
  useEffect(() => {
    if (!session || session.status !== 'aberto') {
      setLocalCache(null);
      return;
    }
    const hydrated = loadLocalSessionCache(session.id, terminalIdentity);
    setLocalCache(hydrated);

    if (!catalogLoadedRef.current) {
      catalogLoadedRef.current = true;
      fetch('/api/inventario/catalogo-local')
        .then(res => (res.ok ? res.json() : null))
        .then(data => {
          if (data && data.success && Array.isArray(data.items)) {
            saveCatalogMap(data.items);
          }
        })
        .catch(() => {
          // Offline: usa o último catálogo salvo no localStorage
        });
    }
  }, [session?.id, session?.status]);

  // Heartbeat silencioso para manter o "pai" ciente deste computador quando há cache aberto
  useEffect(() => {
    if (!session || session.status !== 'aberto' || !localCache || localCache.items.length === 0) return;

    const sendHeartbeat = () => {
      const unidades = localCache.items.reduce((s, it) => s + (Number(it.quantidade) || 0), 0);
      fetch('/api/inventario/cache/registrar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessao_id: session.id,
          terminal_id: terminalIdentity.terminal_id,
          terminal_nome: terminalIdentity.terminal_nome,
          usuario_nome: user?.name || 'Operador',
          itens_estimados: localCache.items.length,
          unidades_estimadas: unidades
        })
      })
        .then(res => (res.ok ? res.json() : null))
        .then(data => {
          if (data && data.success) {
            setServerCaches(prev => {
              const idx = prev.findIndex(c => c.terminal_id === terminalIdentity.terminal_id);
              if (idx >= 0) {
                const next = [...prev];
                next[idx] = data.cache;
                return next;
              }
              return [...prev, data.cache];
            });
          }
        })
        .catch(() => {
          // Offline: continua contando normalmente no localStorage
        });
    };

    const timer = setInterval(sendHeartbeat, 20000);
    return () => clearInterval(timer);
  }, [session?.id, session?.status, localCache?.items?.length, terminalIdentity.terminal_id, terminalIdentity.terminal_nome, user?.name]);

  // Atualiza a compensação de vendas e caches dos computadores a cada 30s
  // (a fonte são as vendas reais do Digifarma, via /status).
  useEffect(() => {
    if (!session || session.status !== 'aberto') return;
    const timer = setInterval(async () => {
      try {
        const res = await fetch('/api/inventario/status');
        if (!res.ok) return;
        const data = await res.json();
        if (data.active && data.session && data.session.id === session.id) {
          setItems(data.items);
          setPendenciasBelinhaTotal(Number(data.pendencias_belinha_total) || 0);
          if (Array.isArray(data.caches_terminais)) {
            setServerCaches(data.caches_terminais);
          }
        }
      } catch (err) {
        // Silencioso: a próxima atualização tenta de novo.
      }
    }, 30000);
    return () => clearInterval(timer);
  }, [session?.id, session?.status]);

  // Desbloqueia o contexto de áudio do navegador na primeira interação do usuário (Autoplay policy)
  useEffect(() => {
    const unlockAudio = () => {
      try {
        const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioContextClass) {
          const ctx = new AudioContextClass();
          if (ctx.state === 'suspended') {
            ctx.resume();
          }
        }
      } catch (e) {
        console.warn('Falha ao desbloquear áudio:', e);
      }
      window.removeEventListener('click', unlockAudio);
      window.removeEventListener('keydown', unlockAudio);
      window.removeEventListener('touchstart', unlockAudio);
    };

    window.addEventListener('click', unlockAudio);
    window.addEventListener('keydown', unlockAudio);
    window.addEventListener('touchstart', unlockAudio);

    return () => {
      window.removeEventListener('click', unlockAudio);
      window.removeEventListener('keydown', unlockAudio);
      window.removeEventListener('touchstart', unlockAudio);
    };
  }, []);

  // Força o foco contínuo no input de código de barras
  useEffect(() => {
    if (session && session.status === 'aberto' && !isUnknownProductOpen && !isConfirmFinalizeOpen && !isConfirmResetOpen && !itemParaExcluir && !editingBarcode && !isSubmittingBip && !discardTargetCache && !editingTerminalName) {
      const focusInput = () => {
        barcodeInputRef.current?.focus();
      };
      
      focusInput();
      
      // Reconecta o foco se o usuário clicar em qualquer lugar da tela
      document.addEventListener('click', focusInput);
      return () => document.removeEventListener('click', focusInput);
    }
  }, [session, isUnknownProductOpen, isConfirmFinalizeOpen, isConfirmResetOpen, itemParaExcluir, editingBarcode, isSubmittingBip, discardTargetCache, editingTerminalName]);

  const fetchSessionStatus = async () => {
    setIsLoading(true);
    try {
      const res = await fetch('/api/inventario/status');
      if (res.ok) {
        const data = await res.json();
        if (data.active) {
          setSession(data.session);
          setItems(data.items);
          setPendenciasBelinhaTotal(Number(data.pendencias_belinha_total) || 0);
          setServerCaches(Array.isArray(data.caches_terminais) ? data.caches_terminais : []);
        } else {
          setSession(null);
          setItems([]);
          setPendenciasBelinhaTotal(0);
          setServerCaches([]);
          setLocalCache(null);
        }
      }
    } catch (err) {
      console.error('Erro ao buscar status do inventário:', err);
      addToast('❌ Falha ao carregar status do inventário.', 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleSyncCache = async () => {
    setIsSyncingCache(true);
    try {
      const res = await fetch('/api/inventario/sincronizar-cache', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await res.json();
      if (res.ok && data.success) {
        addToast(`✔ Sincronização concluída! ${data.count} produtos salvos localmente.`, 'success');
      } else {
        addToast(`❌ ${data.error || 'Erro ao sincronizar banco local.'}`, 'error');
      }
    } catch (err) {
      console.error(err);
      addToast('❌ Erro de conexão ao sincronizar banco local.', 'error');
    } finally {
      setIsSyncingCache(false);
    }
  };

  const handleStartInventory = async () => {
    setIsLoading(true);
    try {
      const res = await fetch('/api/inventario/iniciar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modo_teste: isTestMode })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setSession(data.session);
        setItems([]);
        setReport(null);
        setFinishedSessionId(null);
        if (isTestMode) {
          addToast('🚀 Sessão de inventário iniciada no MODO DE TESTE!', 'warning');
        } else {
          addToast('🚀 Sessão de inventário iniciada com a loja aberta!', 'success');
        }
      } else {
        addToast(`❌ ${data.error || 'Erro ao iniciar inventário.'}`, 'error');
      }
    } catch (err) {
      console.error(err);
      addToast('❌ Erro de conexão ao iniciar inventário.', 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleResetInventory = async () => {
    if (!session) return;
    setIsResetting(true);
    try {
      const res = await fetch('/api/inventario/resetar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessao_id: session.id })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setItems([]);
        setServerCaches([]);
        if (session) {
          clearLocalSessionCache(session.id);
          setLocalCache(createEmptyLocalSessionCache(session.id, terminalIdentity));
        }
        setIsConfirmResetOpen(false);
        addToast('🧹 Contagem limpa com sucesso!', 'success');
      } else {
        addToast(`❌ ${data.error || 'Erro ao resetar contagem.'}`, 'error');
      }
    } catch (err) {
      console.error(err);
      addToast('❌ Erro de conexão ao resetar contagem.', 'error');
    } finally {
      setIsResetting(false);
    }
  };

  const handleUpdateItemQty = async (barcode: string, qty: number) => {
    if (!session) return;
    try {
      const res = await fetch('/api/inventario/item/quantidade', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessao_id: session.id,
          codigo_barras: barcode,
          quantidade: qty
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setItems(prev => prev.map(item => 
          item.codigo_barras === barcode ? { ...item, quantidade_contada: qty } : item
        ));
        setEditingBarcode(null);
        addToast('✔ Quantidade atualizada!', 'success');
      } else {
        addToast(`❌ ${data.error || 'Erro ao atualizar quantidade.'}`, 'error');
      }
    } catch (err) {
      console.error(err);
      addToast('❌ Erro de conexão ao atualizar quantidade.', 'error');
    }
  };

  const handleDeleteItem = async (barcode: string) => {
    if (!session) return;
    try {
      const res = await fetch('/api/inventario/item', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessao_id: session.id,
          codigo_barras: barcode
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setItems(prev => prev.filter(item => item.codigo_barras !== barcode));
        addToast('✔ Item removido da contagem!', 'success');
      } else {
        addToast(`❌ ${data.error || 'Erro ao remover item.'}`, 'error');
      }
    } catch (err) {
      console.error(err);
      addToast('❌ Erro de conexão ao remover item.', 'error');
    }
  };

  const fetchUnscannedItems = async (sessId: string) => {
    setIsLoadingUnscanned(true);
    try {
      const res = await fetch(`/api/inventario/nao-bipados?sessao_id=${sessId}`);
      if (res.ok) {
        const data = await res.json();
        setUnscannedItems(data.items || []);
      }
    } catch (err) {
      console.error('Erro ao buscar não bipados:', err);
      addToast('❌ Falha ao buscar lista de produtos não encontrados.', 'error');
    } finally {
      setIsLoadingUnscanned(false);
    }
  };

  const handleExportCSV = () => {
    if (unscannedItems.length === 0) return;
    
    // Header
    let csvContent = '\uFEFF'; // UTF-8 BOM
    csvContent += 'Código Barras;Descrição;Estoque Atual Digifarma;Preço Venda\r\n';
    
    unscannedItems.forEach(item => {
      csvContent += `"${item.codigo_barras || ''}";"${item.descricao || ''}";"${String(item.estoque_atual || 0).replace('.', ',')}";"${String(item.preco_venda || 0).replace('.', ',')}"\r\n`;
    });
    
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `produtos_nao_encontrados_sessao_${finishedSessionId}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleExportAdjustmentsCSV = () => {
    if (!report || report.length === 0) return;
    
    // Header
    let csvContent = '\uFEFF'; // UTF-8 BOM
    csvContent += 'Descrição;Código Barras;Quantidade Contada;Vendas Período;Saldo Anterior;Estoque Corrigido;Divergência;Giro 30d;Status Estoque;Sincronizado\r\n';
    
    report.forEach(item => {
      csvContent += `"${item.descricao || ''}";"${item.codigo_barras || ''}";"${String(item.quantidade_contada || 0).replace('.', ',')}";"${String(item.vendas_periodo || 0).replace('.', ',')}";"${item.saldo_anterior === null || item.saldo_anterior === undefined ? '' : String(item.saldo_anterior).replace('.', ',')}";"${item.estoque_corrigido === null || item.estoque_corrigido === undefined ? '' : String(item.estoque_corrigido).replace('.', ',')}";"${item.divergencia === null || item.divergencia === undefined ? '' : String(item.divergencia).replace('.', ',')}";"${String(item.giro_30d || 0).replace('.', ',')}";"${item.status_estoque || ''}";"${item.sincronizado ? 'OK' : 'Erro'}"\r\n`;
    });
    
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `relatorio_ajustes_sessao_${finishedSessionId}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Pesquisa por nome (debounce) quando o usuário digita texto na barra de bip.
  // Códigos puramente numéricos (leitor de código de barras) não abrem busca automática.
  useEffect(() => {
    const termo = barcodeInput.trim();
    const temLetras = /[a-zA-ZÀ-ÿ]/.test(termo);
    if (!session || session.status !== 'aberto' || termo.length < 2 || !temLetras) {
      setSearchResults([]);
      setIsDropdownOpen(false);
      setHighlightedIndex(-1);
      setIsSearchingProducts(false);
      return;
    }

    let cancelled = false;
    setIsSearchingProducts(true);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/inventario/buscar-produto?q=${encodeURIComponent(termo)}&limit=12`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled) return;
        const lista = Array.isArray(data.items) ? data.items : [];
        setSearchResults(lista);
        setIsDropdownOpen(true);
        setHighlightedIndex(lista.length > 0 ? 0 : -1);
      } catch {
        if (!cancelled) {
          setSearchResults([]);
          setIsDropdownOpen(false);
        }
      } finally {
        if (!cancelled) setIsSearchingProducts(false);
      }
    }, 200);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [barcodeInput, session?.id, session?.status]);

  const handleSaveTerminalName = () => {
    const salvo = persistTerminalName(terminalNameDraft);
    if (!salvo) {
      addToast('Informe um nome válido para este computador.', 'warning');
      return;
    }
    setTerminalIdentity(prev => ({ ...prev, terminal_nome: salvo }));
    setLocalCache(prev => {
      if (!prev) return prev;
      const updated = { ...prev, terminal_nome: salvo };
      saveLocalSessionCache(updated);
      return updated;
    });
    setEditingTerminalName(false);
    addToast(`Computador identificado como "${salvo}".`, 'success');
  };

  const registrarCacheBestEffort = async (nextCache: LocalSessionCache) => {
    if (!session || nextCache.items.length === 0) return;
    const unidades = nextCache.items.reduce((s, it) => s + (Number(it.quantidade) || 0), 0);
    try {
      const res = await fetch('/api/inventario/cache/registrar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessao_id: session.id,
          terminal_id: terminalIdentity.terminal_id,
          terminal_nome: terminalIdentity.terminal_nome,
          usuario_nome: user?.name || 'Operador',
          itens_estimados: nextCache.items.length,
          unidades_estimadas: unidades
        })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.cache) {
          setServerCaches(prev => {
            const idx = prev.findIndex(c => c.terminal_id === data.cache.terminal_id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = data.cache;
              return next;
            }
            return [...prev, data.cache];
          });
        }
      }
    } catch {
      // Offline: mantém tudo salvo localmente no navegador
    }
  };

  const handleSendLocalCache = async (): Promise<boolean> => {
    if (!session || !localCache || localCache.items.length === 0 || isSendingCache) return false;
    setIsSendingCache(true);
    try {
      const res = await fetch('/api/inventario/cache/enviar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessao_id: session.id,
          terminal_id: terminalIdentity.terminal_id,
          terminal_nome: terminalIdentity.terminal_nome,
          usuario_nome: user?.name || 'Operador',
          idempotency_key: localCache.batch_id,
          itens: localCache.items.map(it => ({
            codigo_barras: it.codigo_barras,
            descricao: it.descricao,
            quantidade: it.quantidade,
            data_hora_bip: it.data_hora_bip,
            data_hora_ultimo_bip: it.data_hora_ultimo_bip
          }))
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        clearLocalSessionCache(session.id);
        setLocalCache(createEmptyLocalSessionCache(session.id, terminalIdentity));
        if (Array.isArray(data.caches_terminais)) {
          setServerCaches(data.caches_terminais);
        }
        await fetchSessionStatus();
        addToast(
          data.duplicado
            ? '✔ Lote já havia sido recebido anteriormente (sem duplicar).'
            : `✔ Contagem enviada e somada! ${data.itens_mesclados} item(ns), ${data.unidades_mescladas} un.`,
          'success'
        );
        playSound('success');
        return true;
      }
      addToast(`❌ ${data.error || 'Erro ao enviar contagem local.'}`, 'error');
      playSound('error');
      return false;
    } catch {
      addToast('❌ Sem conexão com o servidor. Sua contagem continua salva neste computador.', 'warning');
      return false;
    } finally {
      setIsSendingCache(false);
    }
  };

  const handleConfirmDiscardCache = async () => {
    if (!session || !discardTargetCache || isDiscardingCache) return;
    if (!discardConfirmed) {
      addToast('Marque a caixa de confirmação para descartar o cache.', 'warning');
      return;
    }
    if (discardReason.trim().length < 3) {
      addToast('Informe o motivo do descarte (mínimo 3 caracteres).', 'warning');
      return;
    }
    setIsDiscardingCache(true);
    try {
      const res = await fetch('/api/inventario/cache/descartar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessao_id: session.id,
          terminal_id: discardTargetCache.terminal_id,
          motivo: discardReason.trim(),
          confirmado: true
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (Array.isArray(data.caches_terminais)) {
          setServerCaches(data.caches_terminais);
        }
        if (discardTargetCache.terminal_id === terminalIdentity.terminal_id) {
          clearLocalSessionCache(session.id);
          setLocalCache(createEmptyLocalSessionCache(session.id, terminalIdentity));
        }
        setDiscardTargetCache(null);
        setDiscardReason('');
        setDiscardConfirmed(false);
        addToast('Cache descartado e registrado na auditoria da sessão.', 'warning');
      } else {
        addToast(`❌ ${data.error || 'Erro ao descartar cache.'}`, 'error');
      }
    } catch {
      addToast('❌ Erro de conexão ao descartar cache.', 'error');
    } finally {
      setIsDiscardingCache(false);
    }
  };

  const handleUpdateLocalQty = (barcode: string, qty: number) => {
    if (!localCache) return;
    const nextCache = updateLocalItemQty(localCache, barcode, qty);
    saveLocalSessionCache(nextCache);
    setLocalCache(nextCache);
    setEditingBarcode(null);
    addToast('✔ Quantidade local atualizada!', 'success');
    registrarCacheBestEffort(nextCache);
  };

  const handleRemoveLocalItem = (barcode: string) => {
    if (!localCache) return;
    const nextCache = removeLocalItem(localCache, barcode);
    saveLocalSessionCache(nextCache);
    setLocalCache(nextCache);
    addToast('✔ Item removido do cache local!', 'success');
  };

  const submitBarcode = async (rawCode: string, descOpcional?: string) => {
    const barcode = rawCode.trim();
    if (!barcode || !session) return;

    if (barcode.length > 14 || /[^0-9A-Za-z._-]/.test(barcode)) {
      addToast(`❌ Código inválido ("${barcode}"). Use até 14 caracteres sem símbolos.`, 'error');
      playSound('error');
      return;
    }

    setBarcodeInput('');
    setSearchResults([]);
    setIsDropdownOpen(false);
    setHighlightedIndex(-1);

    const baseCache = localCache || loadLocalSessionCache(session.id, terminalIdentity);
    const localCatalogDesc = descOpcional || lookupLocalCatalog(barcode) || '';
    const wasFirstItem = baseCache.items.length === 0;
    const { cache: nextCache, item: localItem } = addLocalBip(baseCache, {
      codigo_barras: barcode,
      descricao: localCatalogDesc || undefined,
      quantidade: qtyMultiplier
    });

    saveLocalSessionCache(nextCache);
    setLocalCache(nextCache);
    setQtyMultiplier(1);

    if (localItem.descricao !== 'Produto Desconhecido') {
      playSound('success');
      addToast(`✔ ${localItem.descricao} (cache local: ${localItem.quantidade})`, 'success');
      if (wasFirstItem || nextCache.items.length % 10 === 0) {
        registrarCacheBestEffort(nextCache);
      }
      return;
    }

    // Sem descrição no catálogo offline: avisa e tenta lookup online sem travar a fila
    playSound('error');
    addToast(`💾 Bip salvo localmente (${barcode}). Produto não localizado no cache offline.`, 'warning');
    registrarCacheBestEffort(nextCache);

    if (typeof navigator === 'undefined' || navigator.onLine) {
      setUnknownBarcode(barcode);
      setUnknownName('');
      setNewProductPrice('0,00');
      setNewProductQty(String(localItem.quantidade));
      setIsUnknownProductOpen(true);
      setIsLookingUpEan(true);
      try {
        const lookupRes = await fetch(`/api/inventario/lookup?ean=${encodeURIComponent(barcode)}`);
        const lookupData = await lookupRes.json();
        if (lookupRes.ok && lookupData.success && lookupData.name) {
          setUnknownName(String(lookupData.name).replace(/\s+/g, ' ').trim().slice(0, 50));
        }
      } catch {
        // Offline: mantém item no cache local como desconhecido para nomear depois
      } finally {
        setIsLookingUpEan(false);
      }
    }
  };

  const handleBarcodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const termo = barcodeInput.trim();
    if (!termo || !session) return;

    // Se o usuário digitou texto e há item selecionado no dropdown, bipa o item escolhido.
    if (isDropdownOpen && highlightedIndex >= 0 && searchResults[highlightedIndex]) {
      const escolhido = searchResults[highlightedIndex];
      await submitBarcode(escolhido.codigo_barras, escolhido.descricao);
      return;
    }

    // Se digitou texto (nome) e ainda não selecionou com seta, usa o primeiro resultado se existir.
    if (/[a-zA-ZÀ-ÿ]/.test(termo) && searchResults.length > 0) {
      const primeiro = searchResults[0];
      await submitBarcode(primeiro.codigo_barras, primeiro.descricao);
      return;
    }

    await submitBarcode(termo);
  };

  const handleUnknownProductSave = async () => {
    if (!unknownName.trim() || !session) return;

    setIsSavingNewProduct(true);
    try {
      const price = parseMoedaBR(newProductPrice);
      const qty = parseFloat(newProductQty);

      const res = await fetch('/api/inventario/produtos/cadastrar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          sessao_id: session.id, 
          codigo_barras: unknownBarcode, 
          descricao: unknownName.trim(),
          preco: isNaN(price) ? 0 : price,
          estoque: isNaN(qty) ? 0 : qty
        })
      });

      const data = await res.json();
      if (res.ok && data.success) {
        const { product } = data;
        
        // Atualiza também no cache local se o item estiver lá
        setLocalCache(prev => {
          if (!prev) return prev;
          const existeLocal = prev.items.some(i => i.codigo_barras === unknownBarcode);
          if (!existeLocal) return prev;
          let updated = updateLocalItemDescricao(prev, unknownBarcode, product.name);
          if (product.stock > 0) {
            updated = updateLocalItemQty(updated, unknownBarcode, product.stock);
          }
          saveLocalSessionCache(updated);
          return updated;
        });

        // Adiciona ou atualiza na lista local consolidada
        setItems(prevItems => {
          const index = prevItems.findIndex(i => i.codigo_barras === unknownBarcode);
          const nowStr = new Date().toISOString();
          if (index > -1) {
            const updated = [...prevItems];
            updated[index] = {
              ...updated[index],
              descricao: product.name,
              quantidade_contada: product.stock > 0 ? product.stock : updated[index].quantidade_contada,
              data_hora_ultimo_bip: nowStr
            };
            return updated.sort((a, b) => new Date(b.data_hora_ultimo_bip || b.data_hora_bip).getTime() - new Date(a.data_hora_ultimo_bip || a.data_hora_bip).getTime());
          } else {
            return [{
              codigo_barras: unknownBarcode,
              descricao: product.name,
              quantidade_contada: product.stock,
              quantidade_vendida: 0,
              data_hora_bip: nowStr,
              data_hora_ultimo_bip: nowStr
            }, ...prevItems];
          }
        });

        if (data.simulated) {
          addToast(`✔ Produto "${product.name}" registrado só na simulação (nada foi gravado no Digifarma).`, 'warning');
        } else {
          addToast(`✔ Produto "${product.name}" cadastrado e contagem registrada!`, 'success');
        }
        setIsUnknownProductOpen(false);
        // Som agradável de sucesso ao cadastrar com sucesso
        playSound('success');
      } else {
        addToast(`❌ ${data.error || 'Erro ao cadastrar produto.'}`, 'error');
        playSound('error');
      }
    } catch (err) {
      console.error(err);
      addToast('❌ Erro de conexão ao cadastrar produto.', 'error');
      playSound('error');
    } finally {
      setIsSavingNewProduct(false);
      setQtyMultiplier(1);
    }
  };

  const handleFinalizeInventory = async () => {
    if (!session || isFinalizing) return;
    const isTest = session.modo_teste === 1;
    setIsConfirmFinalizeOpen(false);
    setFinalizeErrorModal(null);
    setIsFinalizing(true);

    try {
      const res = await fetch('/api/inventario/finalizar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessao_id: session.id })
      });
      const text = await res.text();
      let data: any = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = {
          success: false,
          error: `O servidor demorou para responder (HTTP ${res.status}). Recarregue a página (Ctrl+Shift+R) para conferir se a sessão já foi finalizada ou quantos itens ficaram pendentes.`
        };
      }

      if (res.ok && data.success) {
        setReport(data.relatorio);
        setFinishedSessionId(data.sessao_id || session.id);
        setActiveTab('adjustments');
        fetchUnscannedItems(data.sessao_id || session.id);

        setSession(null);
        setItems([]);
        if (isTest) {
          addToast('🎉 Inventário simulado finalizado! (Nenhuma alteração feita no Digifarma)', 'success');
        } else {
          addToast('🎉 Inventário finalizado e estoques sincronizados e conferidos no Digifarma!', 'success');
        }
      } else {
        // Falha total ou parcial: a sessão continua aberta para nova
        // tentativa. Mostra modal clara com o erro e os itens que falharam.
        const falhas = Array.isArray(data.falhas) ? data.falhas : [];
        const msg = data.error || 'Erro ao finalizar inventário.';
        setFinalizeErrorModal({ error: msg, falhas });
        addToast(`❌ ${msg}`, 'error');
        fetchSessionStatus();
      }
    } catch (err) {
      console.error(err);
      const msg = 'Erro de conexão ou tempo esgotado ao finalizar contagem. Recarregue a página para verificar quantos itens já foram sincronizados.';
      setFinalizeErrorModal({ error: msg, falhas: [] });
      addToast(`❌ ${msg}`, 'error');
    } finally {
      setIsFinalizing(false);
    }
  };

  if (isLoading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] gap-3">
        <Loader2 className="w-10 h-10 text-red-500 animate-spin" />
        <span className="text-sm font-bold text-slate-500">Buscando status de sessões...</span>
      </div>
    );
  }

  // Visualização de Relatório Concluído (Pós-finalização)
  if (report) {
    return (
      <div className="flex flex-col gap-5 p-4 md:p-6 bg-slate-50 dark:bg-zinc-950 rounded-2xl min-h-screen">
        {pendenciasBelinhaTotal > 0 && (
        <div className="bg-orange-500/10 border border-orange-500/35 text-orange-800 dark:text-orange-300 px-4 py-3 rounded-2xl flex items-center gap-2.5 text-xs md:text-sm font-bold shadow-sm">
          <AlertTriangle className="w-5 h-5 text-orange-500 shrink-0" />
          <span>
            Há {pendenciasBelinhaTotal} unidade(s) vendida(s) no BelinhaPDV ainda pendente(s) de sincronização com o Digifarma. Elas já aparecem na compensação abaixo (sem duplicar as já sincronizadas), mas sincronize o BelinhaPDV antes de finalizar para evitar baixa dupla no estoque.
          </span>
        </div>
      )}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-3">
          <div>
            <h1 className="text-xl md:text-2xl font-bold text-slate-800 dark:text-white flex items-center gap-2">
              <Check className="w-6 h-6 text-green-500" /> Relatório de Sincronização do Inventário
            </h1>
            <p className="text-xs md:text-sm text-slate-500 dark:text-zinc-400">
              Estoque corrigido descontando as vendas que ocorreram no PDV durante a contagem.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={() => setIsFiscalExportOpen(true)}
              className="flex items-center gap-1.5 px-4 py-2.5 bg-slate-800 dark:bg-zinc-700 text-white rounded-xl font-bold hover:bg-slate-900 dark:hover:bg-zinc-600 transition-all text-sm shadow-sm"
            >
              <FileText className="w-4 h-4" /> Arquivos Receita / SPED
            </button>
            <button
              onClick={() => setReport(null)}
              className="flex items-center gap-1.5 px-4 py-2.5 bg-red-500 text-white rounded-xl font-bold hover:bg-red-600 transition-all text-sm shadow-sm"
            >
              <Play className="w-4 h-4" /> Iniciar Novo Inventário
            </button>
          </div>
        </div>

        {/* Abas */}
        <div className="flex border-b border-slate-200 dark:border-zinc-800 gap-4 text-sm font-bold">
          <button
            onClick={() => setActiveTab('adjustments')}
            className={`pb-3.5 transition-all relative ${
              activeTab === 'adjustments' 
                ? 'text-red-500 dark:text-red-400 border-b-2 border-red-500' 
                : 'text-slate-500 dark:text-zinc-400 hover:text-slate-700'
            }`}
          >
            Relatório de Ajustes ({report.length})
          </button>
          <button
            onClick={() => setActiveTab('unscanned')}
            className={`pb-3.5 transition-all relative ${
              activeTab === 'unscanned' 
                ? 'text-red-500 dark:text-red-400 border-b-2 border-red-500' 
                : 'text-slate-500 dark:text-zinc-400 hover:text-slate-700'
            }`}
          >
            Produtos Não Encontrados ({unscannedItems.length})
          </button>
        </div>

        {activeTab === 'adjustments' ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col sm:flex-row justify-between sm:items-center bg-white dark:bg-zinc-900 p-4 border border-slate-200 dark:border-zinc-800 rounded-2xl shadow-sm gap-2">
              <span className="text-sm font-medium text-slate-500 dark:text-zinc-400">
                Relatório de produtos contados e seus respectivos ajustes de saldo de estoque.
              </span>
              {report.length > 0 && (
                <button
                  onClick={handleExportAdjustmentsCSV}
                  className="px-4 py-2 bg-green-600 hover:bg-green-700 text-white rounded-xl font-bold text-sm shadow-sm transition-all flex items-center justify-center gap-2 self-start sm:self-auto"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="lucide lucide-file-spreadsheet"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M8 13h2"/><path d="M14 13h2"/><path d="M8 17h2"/><path d="M14 17h2"/><path d="M10 10h4v12h-4z"/></svg>
                  Exportar Ajustes (CSV)
                </button>
              )}
            </div>

            <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-2xl shadow-sm overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-zinc-800/50 text-slate-600 dark:text-zinc-300 text-xs font-bold uppercase border-b border-slate-200 dark:border-zinc-800">
                      <th className="p-4 whitespace-nowrap">Produto</th>
                      <th className="p-4 text-center whitespace-nowrap">Contado</th>
                      <th className="p-4 text-center whitespace-nowrap">Vendas PDV</th>
                      <th className="p-4 text-center whitespace-nowrap">Saldo Anterior</th>
                      <th className="p-4 text-center whitespace-nowrap">Final Corrigido</th>
                      <th className="p-4 text-center whitespace-nowrap">Divergência</th>
                      <th className="p-4 text-center whitespace-nowrap">Giro (30d)</th>
                      <th className="p-4 text-center whitespace-nowrap">Dias Cobertura</th>
                      <th className="p-4 text-center whitespace-nowrap">Status Giro</th>
                      <th className="p-4 text-center whitespace-nowrap">Sincronização</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80 text-sm text-slate-700 dark:text-zinc-200 font-medium">
                    {report.map((item, index) => (
                      <tr key={index} className="hover:bg-slate-50/50 dark:hover:bg-zinc-800/20">
                        <td className="p-4">
                          <div className="font-bold text-slate-800 dark:text-white">{item.descricao}</div>
                          <div className="text-xs text-slate-400 font-mono mt-0.5">{item.codigo_barras}</div>
                        </td>
                        <td className="p-4 text-center font-bold">{item.quantidade_contada}</td>
                        <td className="p-4 text-center text-amber-600 font-bold" title={item.vendas_belinha_pendentes ? `Digifarma: ${item.vendas_digifarma || 0} | BelinhaPDV pendente: ${item.vendas_belinha_pendentes}` : undefined}>
                          -{item.vendas_periodo}
                          {(item.vendas_belinha_pendentes || 0) > 0 && (
                            <div className="text-[10px] font-semibold text-orange-600 dark:text-orange-400">
                              +{item.vendas_belinha_pendentes} pend. Belinha
                            </div>
                          )}
                        </td>
                        <td className="p-4 text-center">{item.saldo_anterior === null || item.saldo_anterior === undefined ? '—' : item.saldo_anterior}</td>
                        <td className="p-4 text-center text-green-600 dark:text-green-400 font-bold text-base bg-green-50/20 dark:bg-green-500/5">
                          {item.estoque_corrigido === null || item.estoque_corrigido === undefined ? '—' : item.estoque_corrigido}
                        </td>
                        <td className={`p-4 text-center font-bold ${item.divergencia === null || item.divergencia === undefined || item.divergencia === 0 ? '' : item.divergencia > 0 ? 'text-green-600 dark:text-green-400' : 'text-red-500'}`}>
                          {item.divergencia === null || item.divergencia === undefined ? '—' : item.divergencia > 0 ? `+${item.divergencia}` : item.divergencia}
                        </td>
                        <td className="p-4 text-center">{item.giro_30d}</td>
                        <td className="p-4 text-center">
                          {item.dias_cobertura === 999 ? '∞' : `${item.dias_cobertura} dias`}
                        </td>
                        <td className="p-4 text-center">
                          <span className={`px-2 py-1 text-xs rounded-full font-bold ${
                            item.status_estoque === 'Crítico' 
                              ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' 
                              : item.status_estoque === 'Sobrando'
                                ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
                                : 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'
                          }`}>
                            {item.status_estoque}
                          </span>
                        </td>
                        <td className="p-4 text-center">
                          {item.sincronizado ? (
                            <span className="text-green-600 dark:text-green-400 font-bold flex items-center justify-center gap-1">
                              <Check className="w-4 h-4" /> OK
                            </span>
                          ) : (
                            <span className="text-red-500 font-bold flex flex-col items-center justify-center" title={item.erro_sinc}>
                              <span className="flex items-center gap-1 text-xs"><X className="w-3.5 h-3.5" /> Erro</span>
                              <span className="text-[10px] text-red-400 font-normal max-w-[120px] truncate">{item.erro_sinc}</span>
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col sm:flex-row justify-between sm:items-center bg-white dark:bg-zinc-900 p-4 border border-slate-200 dark:border-zinc-800 rounded-2xl shadow-sm gap-2">
              <span className="text-sm font-medium text-slate-500 dark:text-zinc-400">
                Produtos cadastrados no Digifarma que não foram encontrados (não bipados) durante esta sessão.
              </span>
              {unscannedItems.length > 0 && (
                <button
                  onClick={handleExportCSV}
                  className="px-4 py-2 bg-green-600 hover:bg-green-700 text-white rounded-xl font-bold text-sm shadow-sm transition-all flex items-center justify-center gap-2 self-start sm:self-auto"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="lucide lucide-file-spreadsheet"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M8 13h2"/><path d="M14 13h2"/><path d="M8 17h2"/><path d="M14 17h2"/><path d="M10 10h4v12h-4z"/></svg>
                  Exportar Excel/CSV
                </button>
              )}
            </div>

            {isLoadingUnscanned ? (
              <div className="flex flex-col items-center justify-center py-12 gap-2 bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-2xl">
                <Loader2 className="w-8 h-8 text-red-500 animate-spin" />
                <span className="text-xs text-slate-400">Carregando lista de não bipados...</span>
              </div>
            ) : unscannedItems.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 gap-2 bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-2xl text-slate-400">
                <Check className="w-10 h-10 text-green-500" />
                <span className="text-sm font-bold">Todos os produtos do catálogo foram bipados!</span>
              </div>
            ) : (
              <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-2xl shadow-sm overflow-hidden">
                <div className="overflow-x-auto max-h-[500px]">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-50 dark:bg-zinc-800/50 text-slate-600 dark:text-zinc-300 text-xs font-bold uppercase border-b border-slate-200 dark:border-zinc-800 sticky top-0 z-10">
                        <th className="p-4">Código Barras</th>
                        <th className="p-4">Descrição</th>
                        <th className="p-4 text-center">Estoque Atual Digifarma</th>
                        <th className="p-4 text-center">Preço Venda</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80 text-sm text-slate-700 dark:text-zinc-200 font-medium">
                      {unscannedItems.map((item, index) => (
                        <tr key={index} className="hover:bg-slate-50/50 dark:hover:bg-zinc-800/20">
                          <td className="p-4 font-mono text-xs">{item.codigo_barras}</td>
                          <td className="p-4 font-bold text-slate-800 dark:text-white">{item.descricao}</td>
                          <td className="p-4 text-center text-red-500 font-bold bg-red-50/10">{item.estoque_atual}</td>
                          <td className="p-4 text-center">
                            {new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(item.preco_venda || 0)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
        <InventoryFiscalExportModal
          isOpen={isFiscalExportOpen}
          onClose={() => setIsFiscalExportOpen(false)}
          defaultSessaoId={finishedSessionId}
        />
      </div>
    );
  }

  // Interface de Início
  if (!session) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[500px] p-4 md:p-6 bg-slate-50 dark:bg-zinc-950 rounded-2xl">
        <div className="max-w-md w-full text-center bg-white dark:bg-zinc-900 p-6 md:p-8 border border-slate-200 dark:border-zinc-800 rounded-3xl shadow-lg flex flex-col items-center gap-5">
          <div className="w-16 h-16 bg-red-50 dark:bg-red-500/10 rounded-2xl flex items-center justify-center text-red-500">
            <ClipboardList className="w-8 h-8" />
          </div>
          <div>
            <h2 className="text-xl md:text-2xl font-bold text-slate-800 dark:text-white">Inventário Rotativo</h2>
            <p className="text-sm text-slate-500 dark:text-zinc-400 mt-2">
              Faça a contagem e acerto do seu estoque com a farmácia aberta. O sistema compensará as vendas do PDV realizadas durante o período.
            </p>
          </div>
          
          <div className="w-full flex flex-col gap-4">
            <button
              type="button"
              onClick={() => setIsTestMode(!isTestMode)}
              className={`w-full flex items-center justify-between p-4 rounded-2xl border transition-all text-left shadow-sm ${
                isTestMode 
                  ? 'bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-400' 
                  : 'bg-slate-50 dark:bg-zinc-800/40 border-slate-200 dark:border-zinc-800 text-slate-700 dark:text-zinc-300'
              }`}
            >
              <div className="flex flex-col">
                <span className="text-sm font-bold flex items-center gap-1.5">
                  <span className={`w-2.5 h-2.5 rounded-full ${isTestMode ? 'bg-amber-500 animate-pulse' : 'bg-slate-400'}`} />
                  Modo de Teste (Simulação)
                </span>
                <span className="text-[11px] text-slate-400 dark:text-zinc-500 font-medium mt-0.5">
                  {isTestMode ? 'Nenhuma alteração de estoque no Digifarma' : 'Grava alterações reais no Digifarma'}
                </span>
              </div>
              <div className={`w-12 h-6 flex items-center rounded-full p-1 cursor-pointer transition-all ${isTestMode ? 'bg-amber-500' : 'bg-slate-300 dark:bg-zinc-700'}`}>
                <div className={`bg-white w-4 h-4 rounded-full shadow-md transform transition-all duration-300 ${isTestMode ? 'translate-x-6' : ''}`} />
              </div>
            </button>
            
            <button
              onClick={handleStartInventory}
              className="w-full flex items-center justify-center gap-2 py-3 bg-red-500 text-white font-bold rounded-2xl hover:bg-red-600 shadow-md hover:shadow-lg transition-all"
            >
              <Play className="w-5 h-5 fill-white" /> Iniciar Nova Contagem
            </button>
            
            <div className="border-t border-slate-150 dark:border-zinc-800/50 my-1"></div>
            
            <button
              onClick={handleSyncCache}
              disabled={isSyncingCache}
              className="w-full flex items-center justify-center gap-2 py-3.5 border border-slate-200 dark:border-zinc-850 hover:bg-slate-50 dark:hover:bg-zinc-800/30 text-slate-700 dark:text-zinc-200 font-bold rounded-2xl transition-all disabled:opacity-50 text-sm shadow-sm"
            >
              {isSyncingCache ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin text-red-500" /> Sincronizando catálogo...
                </>
              ) : (
                <>
                  <RefreshCw className="w-4 h-4 text-slate-550" /> Sincronizar Banco Local
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => setIsFiscalExportOpen(true)}
              className="w-full flex items-center justify-center gap-2 py-3.5 bg-slate-800 hover:bg-slate-900 dark:bg-zinc-700 dark:hover:bg-zinc-600 text-white font-bold rounded-2xl transition-all text-sm shadow-sm"
            >
              <FileText className="w-4 h-4" /> Arquivos para Receita / SPED
            </button>
          </div>
        </div>
        <InventoryFiscalExportModal
          isOpen={isFiscalExportOpen}
          onClose={() => setIsFiscalExportOpen(false)}
          defaultSessaoId={null}
        />
      </div>
    );
  }

  const itensComErro = items.filter(i => i.sincronizado !== 1 && Boolean(i.erro_sinc));
  const itensSincronizados = items.filter(i => i.sincronizado === 1);
  const itensExibidos = showOnlyErrors ? itensComErro : items;
  const localItems = localCache ? localCache.items : [];
  const localUnitsTotal = localItems.reduce((sum, it) => sum + (Number(it.quantidade) || 0), 0);
  const cachesPendentes = serverCaches.filter(c => c.status === 'aberto');
  const outrosCachesPendentes = cachesPendentes.filter(c => c.terminal_id !== terminalIdentity.terminal_id);
  const temPendenciaParaFinalizar = localItems.length > 0 || cachesPendentes.length > 0;

  // Interface de Contagem Ativa
  return (
    <div className="flex flex-col gap-4 p-4 md:p-6 bg-slate-50 dark:bg-zinc-950 rounded-2xl min-h-screen">
      {session.modo_teste === 1 && (
        <div className="bg-amber-500/10 border-2 border-amber-500/35 text-amber-800 dark:text-amber-400 p-4 rounded-3xl flex items-center justify-between text-sm font-bold shadow-sm">
          <span className="flex items-center gap-2.5">
            <AlertTriangle className="w-5 h-5 text-amber-500 animate-bounce" />
            Modo de Teste / Simulação Ativo (As alterações NÃO serão enviadas ao Digifarma)
          </span>
          <span className="bg-amber-500 text-white px-3 py-1 rounded-xl text-xs font-black uppercase tracking-wider animate-pulse">
            Simulação
          </span>
        </div>
      )}
      {pendenciasBelinhaTotal > 0 && (
        <div className="bg-orange-500/10 border border-orange-500/35 text-orange-800 dark:text-orange-300 px-4 py-3 rounded-2xl flex items-center gap-2.5 text-xs md:text-sm font-bold shadow-sm">
          <AlertTriangle className="w-5 h-5 text-orange-500 shrink-0" />
          <span>
            Há {pendenciasBelinhaTotal} unidade(s) vendida(s) no BelinhaPDV ainda pendente(s) de sincronização com o Digifarma. Elas já aparecem na compensação abaixo (sem duplicar as já sincronizadas), mas sincronize o BelinhaPDV antes de finalizar para evitar baixa dupla no estoque.
          </span>
        </div>
      )}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-green-50 dark:bg-green-500/10 rounded-xl flex items-center justify-center text-green-500 animate-pulse">
            <Barcode className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-lg md:text-xl font-bold text-slate-800 dark:text-white flex items-center gap-2">
              Inventário em Progresso...
              {session.modo_teste === 1 && (
                <span className="text-[10px] bg-amber-500 text-white px-2 py-0.5 rounded-full font-black animate-pulse uppercase tracking-wider">
                  Modo Teste
                </span>
              )}
            </h1>
            <div className="flex items-center gap-2 flex-wrap mt-0.5">
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                Sessão iniciada às {new Date(session.data_inicio).toLocaleTimeString('pt-BR')} — Loja Aberta
              </p>
              <span className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full ${isOnline ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' : 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'}`}>
                {isOnline ? 'Online' : 'Offline (salvando neste PC)'}
              </span>
              {editingTerminalName ? (
                <div className="inline-flex items-center gap-1">
                  <input
                    type="text"
                    value={terminalNameDraft}
                    onChange={(e) => setTerminalNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleSaveTerminalName();
                      if (e.key === 'Escape') setEditingTerminalName(false);
                    }}
                    className="px-2 py-0.5 text-xs border border-slate-300 dark:border-zinc-700 rounded-lg bg-white dark:bg-zinc-900 text-slate-800 dark:text-white"
                    placeholder="Ex: Caixa 2"
                    autoFocus
                  />
                  <button
                    type="button"
                    onClick={handleSaveTerminalName}
                    className="p-1 bg-green-500 text-white rounded-md"
                    title="Salvar nome do computador"
                  >
                    <Check className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingTerminalName(false)}
                    className="p-1 bg-slate-200 dark:bg-zinc-700 text-slate-700 dark:text-zinc-200 rounded-md"
                    title="Cancelar"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setTerminalNameDraft(terminalIdentity.terminal_nome);
                    setEditingTerminalName(true);
                  }}
                  className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300 border border-blue-200 dark:border-blue-800 hover:bg-blue-100"
                  title="Clique para renomear este computador"
                >
                  <Monitor className="w-3 h-3" /> {terminalIdentity.terminal_nome}
                </button>
              )}
            </div>
          </div>
        </div>
        
        <div className="flex w-full md:w-auto gap-2 flex-wrap items-center">
          <button
            type="button"
            onClick={handleSendLocalCache}
            disabled={isSendingCache || localItems.length === 0}
            className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold transition-all text-sm flex items-center justify-center gap-1.5 shadow-sm disabled:opacity-45"
            title="Envia a contagem salva no cache deste computador para somar no servidor"
          >
            {isSendingCache ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
            {isSendingCache ? 'Enviando...' : `Enviar deste PC (${localItems.length})`}
          </button>

          <button
            type="button"
            onClick={() => setIsFiscalExportOpen(true)}
            className="px-4 py-2.5 bg-slate-800 hover:bg-slate-900 dark:bg-zinc-700 dark:hover:bg-zinc-600 text-white rounded-xl font-bold transition-all text-sm flex items-center justify-center gap-1.5 shadow-sm"
            title="Gerar arquivos para Receita Federal / SPED Bloco H, CSV e Livro Modelo 7"
          >
            <FileText className="w-4 h-4" /> Arquivos Receita / SPED
          </button>

          <button
            onClick={() => setIsConfirmResetOpen(true)}
            className="px-4 py-2.5 border border-slate-200 dark:border-zinc-800 bg-white hover:bg-slate-50 dark:bg-zinc-900 dark:hover:bg-zinc-800/50 text-slate-700 dark:text-zinc-200 rounded-xl font-bold transition-all text-sm flex items-center justify-center gap-1.5 shadow-sm"
          >
            <RefreshCw className="w-4 h-4 text-slate-400" /> Limpar Contagem
          </button>
          
          <button
            onClick={() => setIsConfirmFinalizeOpen(true)}
            disabled={isFinalizing}
            className="px-5 py-2.5 bg-red-500 text-white rounded-xl font-bold hover:bg-red-600 shadow-md hover:shadow-lg transition-all text-sm flex items-center justify-center gap-2 disabled:opacity-60"
          >
            {isFinalizing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
            {isFinalizing ? 'Finalizando...' : session.modo_teste === 1 ? 'Finalizar Simulação' : 'Finalizar e Compensar'}
          </button>
        </div>
      </div>

      {/* Painel de Computadores / Caches da Sessão (Issue #59) */}
      {(serverCaches.length > 0 || localItems.length > 0) && (
        <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-2xl p-4 shadow-sm flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Monitor className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <h3 className="text-sm font-bold text-slate-800 dark:text-white">
                Computadores / Caches da Sessão
              </h3>
              {temPendenciaParaFinalizar ? (
                <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                  Finalização travada ({cachesPendentes.length + (localItems.length > 0 && !cachesPendentes.some(c => c.terminal_id === terminalIdentity.terminal_id) ? 1 : 0)} pendente)
                </span>
              ) : (
                <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
                  Todos os caches enviados
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={fetchSessionStatus}
              className="text-xs font-bold text-slate-500 hover:text-slate-800 dark:text-zinc-400 dark:hover:text-white flex items-center gap-1"
              title="Atualizar lista de computadores"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Atualizar
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {serverCaches.map(c => {
              const isMe = c.terminal_id === terminalIdentity.terminal_id;
              return (
                <div
                  key={c.id}
                  className={`flex items-center gap-2 px-3 py-2 rounded-xl border text-xs ${
                    c.status === 'aberto'
                      ? 'bg-amber-50/70 dark:bg-amber-950/20 border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200'
                      : c.status === 'enviado'
                        ? 'bg-emerald-50/60 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                        : 'bg-slate-100 dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-600 dark:text-zinc-400'
                  }`}
                >
                  <Monitor className="w-3.5 h-3.5 shrink-0" />
                  <div className="flex flex-col">
                    <span className="font-bold">
                      {c.terminal_nome}{isMe ? ' (este PC)' : ''}
                    </span>
                    <span className="text-[10px] opacity-80">
                      {c.status === 'aberto'
                        ? `Aberto — ${c.itens_estimados} item(ns) / ${c.unidades_estimadas} un.`
                        : c.status === 'enviado'
                          ? `Enviado (${c.itens_estimados} item(ns) / ${c.unidades_estimadas} un.)`
                          : `Descartado${c.motivo_descarte ? `: ${c.motivo_descarte}` : ''}`}
                    </span>
                  </div>
                  {c.status === 'aberto' && !isMe && (
                    <button
                      type="button"
                      onClick={() => {
                        setDiscardTargetCache(c);
                        setDiscardReason('');
                        setDiscardConfirmed(false);
                      }}
                      className="ml-1 p-1 rounded-lg bg-red-100 hover:bg-red-200 text-red-700 dark:bg-red-900/40 dark:hover:bg-red-900/60 dark:text-red-300"
                      title="Descartar cache deste computador (exige confirmação e motivo)"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              );
            })}
            {localItems.length > 0 && !serverCaches.some(c => c.terminal_id === terminalIdentity.terminal_id) && (
              <div className="flex items-center gap-2 px-3 py-2 rounded-xl border text-xs bg-blue-50 dark:bg-blue-950/20 border-blue-300 dark:border-blue-800 text-blue-900 dark:text-blue-200">
                <Monitor className="w-3.5 h-3.5 shrink-0" />
                <div className="flex flex-col">
                  <span className="font-bold">{terminalIdentity.terminal_nome} (este PC — offline)</span>
                  <span className="text-[10px] opacity-80">{localItems.length} item(ns) / {localUnitsTotal} un. salvos localmente</span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Resumo persistente de pendências de sincronização (visível mesmo após recarregar a página) */}
      {itensComErro.length > 0 && (
        <div className="bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 px-4 py-3 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs md:text-sm shadow-sm">
          <div className="flex items-start gap-2.5 text-red-800 dark:text-red-300 font-medium">
            <AlertCircle className="w-5 h-5 text-red-500 shrink-0 mt-0.5" />
            <span>
              <strong>{itensSincronizados.length}</strong> item(ns) já sincronizado(s) OK no Digifarma e{' '}
              <strong>{itensComErro.length}</strong> item(ns) com erro pendente. A sessão continua aberta até resolver os pendentes.
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowOnlyErrors(prev => !prev)}
              className={`px-3 py-1.5 rounded-xl font-bold text-xs border transition-all ${
                showOnlyErrors
                  ? 'bg-red-600 border-red-600 text-white'
                  : 'bg-white dark:bg-zinc-900 border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-50'
              }`}
            >
              {showOnlyErrors ? 'Mostrar Todos' : `Filtrar Só Erros (${itensComErro.length})`}
            </button>
            <button
              type="button"
              onClick={() => setFinalizeErrorModal({
                error: `${itensComErro.length} item(ns) ainda não sincronizaram com o Digifarma. Corrija ou exclua os itens abaixo e clique em "Finalizar e Compensar" novamente.`,
                falhas: itensComErro.map(i => ({
                  codigo_barras: i.codigo_barras,
                  descricao: i.descricao,
                  erro: i.erro_sinc || 'Erro de sincronização'
                }))
              })}
              className="px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-xl font-bold text-xs transition-all"
            >
              Ver Relatório de Erros
            </button>
          </div>
        </div>
      )}

      {/* Input de Captura de Código de Barras (Scanner) */}
      <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-3xl p-5 md:p-6 shadow-sm flex flex-col items-center justify-center gap-4">
        <div className="text-center">
          <span className="text-xs font-bold text-red-500 flex items-center gap-1.5 justify-center mb-1">
            <span className="w-2.5 h-2.5 bg-red-500 rounded-full animate-ping"></span>
            SCANNER ATIVO
          </span>
          <h2 className="text-base font-bold text-slate-700 dark:text-zinc-200">Aponte o leitor de código de barras para o produto</h2>
        </div>

        {/* Painel do Multiplicador */}
        <div className="flex flex-wrap gap-2 items-center justify-center p-3 bg-slate-50 dark:bg-zinc-850/30 rounded-2xl border border-slate-100 dark:border-zinc-800/60 max-w-lg w-full">
          <span className="text-xs font-bold text-slate-500 dark:text-zinc-400">Multiplicar bip:</span>
          <input
            type="number"
            min="1"
            className="w-16 px-2.5 py-1 text-center bg-white dark:bg-zinc-900 border border-slate-250 dark:border-zinc-800 rounded-lg font-bold text-slate-800 dark:text-white focus:outline-none focus:border-red-500 text-sm"
            value={qtyMultiplier}
            onChange={(e) => setQtyMultiplier(Math.max(1, parseInt(e.target.value) || 1))}
          />
          <div className="flex gap-1.5">
            {[2, 5, 10, 20, 50].map(val => (
              <button
                key={val}
                type="button"
                onClick={() => setQtyMultiplier(val)}
                className={`px-2.5 py-1 rounded-lg text-xs font-black border transition-all ${
                  qtyMultiplier === val
                    ? 'bg-red-500 border-red-500 text-white'
                    : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-850'
                }`}
              >
                x{val}
              </button>
            ))}
            {qtyMultiplier > 1 && (
              <button
                type="button"
                onClick={() => setQtyMultiplier(1)}
                className="px-2 py-1 text-xs font-bold text-red-500 hover:underline ml-1"
              >
                Limpar
              </button>
            )}
          </div>
        </div>
        
        <form onSubmit={handleBarcodeSubmit} className="w-full max-w-lg relative">
          <Search className="w-5 h-5 text-slate-400 absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={barcodeInputRef}
            type="text"
            className="w-full pl-11 pr-12 py-4 bg-slate-50 dark:bg-zinc-800/50 border-2 border-slate-200 dark:border-zinc-800 rounded-2xl text-center text-base md:text-lg font-bold outline-none focus:border-red-500 transition-all text-slate-800 dark:text-white"
            placeholder={qtyMultiplier > 1 ? `Bipe ou pesquise (x${qtyMultiplier})...` : 'Bipe o código ou digite o nome...'}
            value={barcodeInput}
            onChange={(e) => setBarcodeInput(e.target.value)}
            onKeyDown={(e) => {
              if (!isDropdownOpen || searchResults.length === 0) {
                if (e.key === 'Escape') {
                  setBarcodeInput('');
                  setIsDropdownOpen(false);
                }
                return;
              }
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHighlightedIndex(prev => (prev + 1) % searchResults.length);
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlightedIndex(prev => (prev - 1 + searchResults.length) % searchResults.length);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setIsDropdownOpen(false);
                setSearchResults([]);
                setHighlightedIndex(-1);
              }
            }}
            disabled={isSubmittingBip}
            autoComplete="off"
          />
          {(isSubmittingBip || isSearchingProducts) && (
            <div className="absolute right-4 top-1/2 -translate-y-1/2">
              <Loader2 className="w-5 h-5 text-red-500 animate-spin" />
            </div>
          )}

          {/* Dropdown de busca por nome (igual ao PDV) */}
          {isDropdownOpen && (
            <div className="absolute left-0 right-0 top-full mt-2 bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 rounded-2xl shadow-2xl z-40 max-h-72 overflow-y-auto divide-y divide-slate-100 dark:divide-zinc-800 text-left">
              {searchResults.length === 0 ? (
                <div className="p-4 text-xs text-slate-400 text-center font-medium">
                  Nenhum produto encontrado para &ldquo;{barcodeInput.trim()}&rdquo;.
                </div>
              ) : (
                searchResults.map((prod, idx) => (
                  <button
                    key={`${prod.codigo_barras}-${prod.produto_id}`}
                    type="button"
                    onMouseEnter={() => setHighlightedIndex(idx)}
                    onClick={(e) => {
                      e.stopPropagation();
                      submitBarcode(prod.codigo_barras, prod.descricao);
                    }}
                    className={`w-full px-4 py-2.5 flex items-center justify-between gap-3 transition-colors text-left ${
                      idx === highlightedIndex
                        ? 'bg-red-50 dark:bg-red-500/15'
                        : 'hover:bg-slate-50 dark:hover:bg-zinc-800/60'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-bold text-slate-800 dark:text-white truncate">{prod.descricao}</div>
                      <div className="text-[11px] font-mono text-slate-400">
                        {prod.codigo_barras}{prod.produto_id && prod.produto_id !== prod.codigo_barras ? ` • Cód. ${prod.produto_id}` : ''}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-xs font-bold text-slate-700 dark:text-zinc-200">
                        {new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(prod.preco_venda || 0)}
                      </div>
                      <div className={`text-[10px] font-bold ${prod.estoque_atual > 0 ? 'text-green-600 dark:text-green-400' : 'text-slate-400'}`}>
                        Est.: {prod.estoque_atual}
                      </div>
                    </div>
                  </button>
                ))
              )}
            </div>
          )}
        </form>
        <p className="text-slate-400 dark:text-zinc-500 text-[11px] text-center max-w-sm">
          Bipe o código de barras ou digite o nome do produto (use ↑ ↓ e Enter para escolher).
        </p>
      </div>

      {/* Itens salvos no cache local deste PC (ainda não enviados ao servidor) */}
      {localItems.length > 0 && (
        <div className="flex flex-col bg-blue-50/40 dark:bg-blue-950/15 border-2 border-blue-200 dark:border-blue-900/60 rounded-3xl shadow-sm overflow-hidden">
          <div className="p-4 border-b border-blue-200/70 dark:border-blue-900/50 flex flex-wrap justify-between items-center gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-blue-900 dark:text-blue-200">
                Cache Local deste PC ({localItems.length} item(ns) / {localUnitsTotal} un.)
              </span>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                Ainda não enviado
              </span>
            </div>
            <button
              type="button"
              onClick={handleSendLocalCache}
              disabled={isSendingCache}
              className="px-4 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-xs flex items-center gap-1.5 disabled:opacity-50"
            >
              {isSendingCache ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
              Enviar contagem deste PC
            </button>
          </div>
          <div className="overflow-x-auto max-h-72">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-blue-100/50 dark:bg-blue-900/20 text-blue-900 dark:text-blue-200 text-xs font-bold uppercase border-b border-blue-200/70 dark:border-blue-900/50">
                  <th className="p-3 whitespace-nowrap">Código / Produto</th>
                  <th className="p-3 text-center whitespace-nowrap">Qtd Local</th>
                  <th className="p-3 text-center whitespace-nowrap">Último Bip</th>
                  <th className="p-3 text-center whitespace-nowrap">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-blue-100 dark:divide-blue-900/30 text-sm">
                {localItems.map(item => (
                  <tr key={`local-${item.codigo_barras}`} className="hover:bg-blue-50/70 dark:hover:bg-blue-900/20">
                    <td className="p-3">
                      <div className="font-bold text-slate-800 dark:text-white flex items-center gap-1.5 flex-wrap">
                        {item.descricao}
                        <span className="text-[10px] bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 px-1.5 py-0.5 rounded font-bold">
                          Local
                        </span>
                        {item.descricao === 'Produto Desconhecido' && (
                          <button
                            type="button"
                            onClick={() => {
                              setUnknownBarcode(item.codigo_barras);
                              setUnknownName('');
                              setNewProductPrice('0,00');
                              setNewProductQty(String(item.quantidade));
                              setIsUnknownProductOpen(true);
                            }}
                            className="text-[10px] bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400 px-1.5 py-0.5 rounded font-bold hover:underline"
                          >
                            Nomear
                          </button>
                        )}
                      </div>
                      <div className="text-xs text-slate-400 font-mono">{item.codigo_barras}</div>
                    </td>
                    <td className="p-3 text-center font-bold text-slate-800 dark:text-white">
                      {editingBarcode === `local:${item.codigo_barras}` ? (
                        <input
                          type="number"
                          min="0"
                          className="w-20 px-2 py-1 text-center bg-white dark:bg-zinc-800 border-2 border-blue-500 rounded-lg font-bold text-sm"
                          value={editingQty}
                          onChange={(e) => setEditingQty(e.target.value)}
                          autoFocus
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              handleUpdateLocalQty(item.codigo_barras, parseFloat(editingQty) || 0);
                            } else if (e.key === 'Escape') {
                              setEditingBarcode(null);
                            }
                          }}
                        />
                      ) : (
                        item.quantidade
                      )}
                    </td>
                    <td className="p-3 text-center text-xs text-slate-400 font-mono">
                      {new Date(item.data_hora_ultimo_bip || item.data_hora_bip).toLocaleTimeString('pt-BR')}
                    </td>
                    <td className="p-3 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        {editingBarcode === `local:${item.codigo_barras}` ? (
                          <>
                            <button
                              type="button"
                              onClick={() => handleUpdateLocalQty(item.codigo_barras, parseFloat(editingQty) || 0)}
                              className="p-1 bg-green-500 text-white rounded-md"
                              title="Salvar"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingBarcode(null)}
                              className="p-1 bg-slate-300 text-slate-700 rounded-md"
                              title="Cancelar"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingBarcode(`local:${item.codigo_barras}`);
                                setEditingQty(String(item.quantidade));
                              }}
                              className="p-1.5 hover:bg-blue-100 dark:hover:bg-blue-900/40 text-blue-600 dark:text-blue-300 rounded-lg"
                              title="Editar quantidade local"
                            >
                              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveLocalItem(item.codigo_barras)}
                              className="p-1.5 hover:bg-red-100 dark:hover:bg-red-900/40 text-red-500 rounded-lg"
                              title="Remover do cache local"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Grid de Itens Bipados (Consolidado no Servidor) */}
      <div className="flex flex-col bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-3xl shadow-sm overflow-hidden flex-1">
        <div className="p-4 border-b border-slate-100 dark:border-zinc-800 flex justify-between items-center bg-slate-50/50 dark:bg-zinc-800/30">
          <span className="text-sm font-bold text-slate-800 dark:text-white">Produtos Contados ({items.length})</span>
          <span className="text-xs bg-slate-200 dark:bg-zinc-800 px-2 py-1 rounded-lg font-bold text-slate-600 dark:text-zinc-300">
            Total Bipado: {items.reduce((sum, item) => sum + item.quantidade_contada, 0)} un
          </span>
        </div>

        <div className="overflow-x-auto flex-1">
          {items.length === 0 ? (
            <div className="flex flex-col items-center justify-center p-12 text-center text-slate-400 gap-2">
              <Barcode className="w-12 h-12 stroke-[1.2] text-slate-350" />
              <span className="text-sm font-bold">Nenhum produto bipado nesta sessão.</span>
              <span className="text-xs text-slate-450">Bipe o primeiro código de barras para iniciar a listagem.</span>
            </div>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50/30 dark:bg-zinc-800/20 text-slate-500 dark:text-zinc-400 text-xs font-bold uppercase border-b border-slate-100 dark:border-zinc-800/80">
                  <th className="p-4 whitespace-nowrap">Código / Produto</th>
                  <th className="p-4 text-center whitespace-nowrap">Contagem</th>
                  <th className="p-4 text-center whitespace-nowrap" title="Vendas reais no Digifarma desde o primeiro bip de cada item (atualiza a cada 30s)">Compensação Vendas (PDV)</th>
                  <th className="p-4 text-center whitespace-nowrap">Último Bip</th>
                  <th className="p-4 text-center whitespace-nowrap">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80 text-sm text-slate-700 dark:text-zinc-200 font-medium">
                {itensExibidos.map((item, index) => (
                  <tr key={item.codigo_barras} className={`hover:bg-slate-50/50 dark:hover:bg-zinc-800/10 ${item.sincronizado !== 1 && item.erro_sinc ? 'bg-red-50/40 dark:bg-red-950/15' : index === 0 ? 'bg-green-50/20 dark:bg-green-500/5 animate-fade-in' : ''}`}>
                    <td className="p-4">
                      <div className="font-bold text-slate-800 dark:text-white flex items-center gap-1.5 flex-wrap">
                        {item.descricao}
                        {item.sincronizado === 1 && (
                          <span className="text-[10px] bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300 px-1.5 py-0.5 rounded font-bold">
                            OK
                          </span>
                        )}
                        {item.sincronizado !== 1 && item.erro_sinc && (
                          <span
                            className="text-[10px] bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300 px-1.5 py-0.5 rounded font-bold"
                            title={item.erro_sinc}
                          >
                            Erro sinc.
                          </span>
                        )}
                        {item.descricao === 'Produto Desconhecido' && (
                          <button
                            onClick={() => {
                              setUnknownBarcode(item.codigo_barras);
                              setUnknownName('');
                              setIsUnknownProductOpen(true);
                            }}
                            className="text-[10px] bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400 px-1.5 py-0.5 rounded font-bold hover:underline"
                          >
                            Nomear
                          </button>
                        )}
                      </div>
                      <div className="text-xs text-slate-400 font-mono mt-0.5">{item.codigo_barras}</div>
                    </td>
                    <td className="p-4 text-center font-bold text-base text-slate-800 dark:text-white">
                      {editingBarcode === item.codigo_barras ? (
                        <input
                          type="number"
                          min="0"
                          className="w-20 px-2 py-1 text-center bg-slate-50 dark:bg-zinc-800 border-2 border-red-500 rounded-lg font-bold text-sm text-slate-900 dark:text-white focus:outline-none"
                          value={editingQty}
                          onChange={(e) => setEditingQty(e.target.value)}
                          autoFocus
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              handleUpdateItemQty(item.codigo_barras, parseFloat(editingQty) || 0);
                            } else if (e.key === 'Escape') {
                              setEditingBarcode(null);
                            }
                          }}
                        />
                      ) : (
                        item.quantidade_contada
                      )}
                    </td>
                    <td className="p-4 text-center font-bold text-amber-600">
                      <span
                        className="flex flex-col items-center justify-center gap-0.5"
                        title={(item.vendas_belinha_pendentes || 0) > 0
                          ? `Digifarma: ${item.vendas_digifarma || 0} | BelinhaPDV pendente: ${item.vendas_belinha_pendentes}`
                          : 'Vendas reais no Digifarma (já inclui vendas sincronizadas do BelinhaPDV)'}
                      >
                        <span className="flex items-center justify-center gap-1">
                          <ShoppingCart className="w-3.5 h-3.5" /> -{item.quantidade_vendida}
                        </span>
                        {(item.vendas_belinha_pendentes || 0) > 0 && (
                          <span className="text-[10px] font-semibold text-orange-600 dark:text-orange-400">
                            ({item.vendas_belinha_pendentes} pend. Belinha)
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="p-4 text-center text-xs text-slate-400 font-mono">
                      {new Date(item.data_hora_ultimo_bip || item.data_hora_bip).toLocaleTimeString('pt-BR')}
                    </td>
                    <td className="p-4 text-center">
                      <div className="flex items-center justify-center gap-2">
                        {editingBarcode === item.codigo_barras ? (
                          <>
                            <button
                              onClick={() => handleUpdateItemQty(item.codigo_barras, parseFloat(editingQty) || 0)}
                              className="p-1 bg-green-500 hover:bg-green-600 text-white rounded-md transition-colors"
                              title="Salvar"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={() => setEditingBarcode(null)}
                              className="p-1 bg-slate-300 hover:bg-slate-400 text-slate-700 rounded-md transition-colors"
                              title="Cancelar"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              onClick={() => {
                                setEditingBarcode(item.codigo_barras);
                                setEditingQty(String(item.quantidade_contada));
                              }}
                              className="p-1.5 hover:bg-slate-100 dark:hover:bg-zinc-800 text-blue-500 dark:text-blue-400 rounded-lg transition-colors"
                              title="Editar quantidade"
                            >
                              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="lucide lucide-pencil"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                            </button>
                            <button
                              onClick={() => setItemParaExcluir(item)}
                              className="p-1.5 hover:bg-slate-100 dark:hover:bg-zinc-800 text-red-500 rounded-lg transition-colors"
                              title="Excluir produto da lista"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Modal 1: Vinculação de Produto Desconhecido / Cadastro no Digifarma */}
      {isUnknownProductOpen && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 max-w-md w-full rounded-3xl p-6 shadow-xl flex flex-col gap-4">
            <div className="flex justify-between items-center border-b border-slate-100 dark:border-zinc-800 pb-3">
              <h3 className="text-base font-bold text-slate-800 dark:text-white flex items-center gap-1.5 text-red-500">
                <AlertCircle className="w-5 h-5" /> Cadastrar Novo Produto no Digifarma
              </h3>
              <button 
                onClick={() => setIsUnknownProductOpen(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            
            <div className="text-sm text-slate-500 dark:text-zinc-400">
              <p>O código de barras <strong className="font-mono text-slate-700 dark:text-white">{unknownBarcode}</strong> não foi encontrado no Digifarma.</p>
              {session.modo_teste === 1 && (
                <p className="mt-1 text-xs text-amber-600 dark:text-amber-400 font-bold">
                  Modo de Teste: o produto será registrado só nesta simulação, sem gravar no Digifarma.
                </p>
              )}
              
              {isLookingUpEan ? (
                <div className="flex items-center gap-2 text-red-500 mt-2 font-bold text-xs animate-pulse">
                  <Loader2 className="w-4 h-4 animate-spin" /> Buscando informações do produto na internet...
                </div>
              ) : (
                <p className="mt-1 text-xs text-green-600 dark:text-green-400 font-bold">
                  ✔ Busca finalizada. Confirme e complete os dados abaixo para cadastrar:
                </p>
              )}
            </div>

            <div className="flex flex-col gap-3">
              {/* Descrição */}
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-slate-600 dark:text-zinc-300">Descrição do Produto:</label>
                  <span className={`text-[11px] font-bold ${unknownName.length >= 50 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-400'}`}>
                    {unknownName.length}/50
                  </span>
                </div>
                <input
                  type="text"
                  maxLength={50}
                  className="px-4 py-2.5 bg-slate-50 dark:bg-zinc-800/80 border border-slate-200 dark:border-zinc-800 rounded-xl outline-none focus:border-red-500 font-bold text-slate-800 dark:text-white text-sm"
                  placeholder="Ex: Cimegripe 20 caps"
                  value={unknownName}
                  onChange={(e) => setUnknownName(e.target.value.slice(0, 50))}
                  autoFocus
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                {/* Preço de Venda */}
                <div className="flex flex-col gap-1.5">
                  <label className="text-xs font-bold text-slate-600 dark:text-zinc-300">Preço de Venda (R$):</label>
                  <input
                    type="text"
                    className="px-4 py-2.5 bg-slate-50 dark:bg-zinc-800/80 border border-slate-200 dark:border-zinc-800 rounded-xl outline-none focus:border-red-500 font-bold text-slate-800 dark:text-white text-sm"
                    placeholder="0,00"
                    value={newProductPrice}
                    onChange={(e) => setNewProductPrice(e.target.value)}
                  />
                </div>

                {/* Quantidade Contada Inicial */}
                <div className="flex flex-col gap-1.5">
                  <label className="text-xs font-bold text-slate-600 dark:text-zinc-300">Quant. Contada Inicial:</label>
                  <input
                    type="number"
                    min="0"
                    className="px-4 py-2.5 bg-slate-50 dark:bg-zinc-800/80 border border-slate-200 dark:border-zinc-800 rounded-xl outline-none focus:border-red-500 font-bold text-slate-800 dark:text-white text-sm"
                    value={newProductQty}
                    onChange={(e) => setNewProductQty(e.target.value)}
                  />
                </div>
              </div>
            </div>

            <div className="flex gap-3 justify-end mt-2">
              <button
                type="button"
                onClick={() => setIsUnknownProductOpen(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-300 rounded-xl font-bold transition-all text-sm"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleUnknownProductSave}
                disabled={!unknownName.trim() || isSavingNewProduct}
                className="px-5 py-2 bg-red-500 hover:bg-red-600 text-white rounded-xl font-bold transition-all text-sm disabled:opacity-50 flex items-center gap-1.5 shadow-md"
              >
                {isSavingNewProduct ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" /> Cadastrando...
                  </>
                ) : (
                  <>
                    <Save className="w-4 h-4" /> {session.modo_teste === 1 ? 'Registrar na Simulação' : 'Cadastrar no Digifarma'}
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 2: Confirmação de Finalização e Compensação */}
      {isConfirmFinalizeOpen && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 max-w-md w-full rounded-3xl p-6 shadow-xl flex flex-col gap-4">
            <div className="flex justify-between items-center border-b border-slate-100 dark:border-zinc-800 pb-3">
              <h3 className="text-base font-bold text-slate-800 dark:text-white flex items-center gap-1.5 text-amber-500">
                <AlertTriangle className="w-5 h-5" /> Confirmar Finalização e Ajuste
              </h3>
              <button 
                onClick={() => setIsConfirmFinalizeOpen(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            
            <div className="text-sm text-slate-500 dark:text-zinc-400 flex flex-col gap-2">
              {localItems.length > 0 && (
                <div className="p-3 bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 rounded-xl text-blue-800 dark:text-blue-200 font-semibold flex flex-col gap-2">
                  <span>
                    Este computador ainda possui <strong>{localItems.length} item(ns) ({localUnitsTotal} un.)</strong> no cache local não enviados ao servidor.
                  </span>
                  <button
                    type="button"
                    onClick={handleSendLocalCache}
                    disabled={isSendingCache}
                    className="self-start px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold flex items-center gap-1.5 disabled:opacity-50"
                  >
                    {isSendingCache ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                    Enviar minha contagem agora
                  </button>
                </div>
              )}
              {outrosCachesPendentes.length > 0 && (
                <div className="p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-xl text-red-700 dark:text-red-300 font-semibold">
                  Finalização bloqueada! Há computador(es) com cache aberto ainda não enviado:{' '}
                  <strong>{outrosCachesPendentes.map(c => c.terminal_nome).join(', ')}</strong>.
                  Peça para enviar a contagem ou descarte explicitamente o cache no painel acima.
                </div>
              )}
              <p>Você está finalizando a contagem com a **loja aberta**.</p>
              <p className="p-3 bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/30 rounded-xl text-amber-700 dark:text-amber-300 font-medium">
                <strong>Regra de Compensação:</strong> Quaisquer vendas efetuadas no PDV (Digifarma e BelinhaPDV) dos itens contados após o primeiro bip de cada item serão subtraídas da contagem final para evitar furos de estoque.
              </p>
              {pendenciasBelinhaTotal > 0 && session.modo_teste !== 1 && (
                <p className="p-3 bg-orange-50 dark:bg-orange-950/25 border border-orange-200 dark:border-orange-900/40 rounded-xl text-orange-700 dark:text-orange-300 font-semibold">
                  Atenção: há {pendenciasBelinhaTotal} unidade(s) do BelinhaPDV pendente(s) de sincronização com o Digifarma. Sincronize antes de finalizar para evitar baixa dupla no estoque.
                </p>
              )}
              {session.modo_teste === 1 ? (
                <p className="font-bold text-amber-600">
                  Aviso: O Modo de Teste está ATIVO. Esta finalização apenas gerará o relatório e NÃO atualizará o saldo no Digifarma.
                </p>
              ) : (
                <p className="font-bold text-red-500">
                  Esta ação atualizará diretamente o estoque no banco de dados Firebird do Digifarma!
                </p>
              )}
            </div>

            <div className="flex gap-3 justify-end mt-2">
              <button
                onClick={() => setIsConfirmFinalizeOpen(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold transition-all text-sm"
              >
                Voltar à Contagem
              </button>
              <button
                onClick={handleFinalizeInventory}
                disabled={isFinalizing || temPendenciaParaFinalizar}
                className="px-5 py-2 bg-red-500 hover:bg-red-600 text-white rounded-xl font-bold transition-all text-sm flex items-center gap-1.5 shadow-sm disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {isFinalizing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                Confirmar e Ajustar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Confirmar exclusão de item */}
      {itemParaExcluir && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 max-w-md w-full rounded-3xl p-6 shadow-xl flex flex-col gap-4">
            <div className="flex justify-between items-center border-b border-slate-100 dark:border-zinc-800 pb-3">
              <h3 className="text-base font-bold text-slate-800 dark:text-white flex items-center gap-1.5 text-red-500">
                <AlertTriangle className="w-5 h-5" /> Remover item da contagem
              </h3>
              <button
                onClick={() => setItemParaExcluir(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200"
                title="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm text-slate-500 dark:text-zinc-400">
              Deseja remover <strong className="text-slate-700 dark:text-white">{itemParaExcluir.descricao}</strong> ({itemParaExcluir.codigo_barras}) do inventário? A contagem deste item será apagada.
            </p>
            <div className="flex gap-3 justify-end mt-2">
              <button
                onClick={() => setItemParaExcluir(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-300 rounded-xl font-bold transition-all text-sm"
              >
                Cancelar
              </button>
              <button
                onClick={async () => {
                  const codigo = itemParaExcluir.codigo_barras;
                  setItemParaExcluir(null);
                  await handleDeleteItem(codigo);
                }}
                className="px-5 py-2 bg-red-500 hover:bg-red-600 text-white rounded-xl font-bold transition-all text-sm flex items-center gap-1.5 shadow-sm"
              >
                <X className="w-4 h-4" /> Remover
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Overlay de carregamento durante a finalização */}
      {isFinalizing && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-[60] flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 max-w-md w-full rounded-3xl p-6 shadow-2xl flex flex-col items-center text-center gap-4">
            <Loader2 className="w-12 h-12 text-red-500 animate-spin" />
            <h3 className="text-lg font-bold text-slate-800 dark:text-white">
              {session.modo_teste === 1 ? 'Gerando simulação do inventário...' : 'Finalizando e sincronizando no Digifarma...'}
            </h3>
            <p className="text-xs md:text-sm text-slate-500 dark:text-zinc-400">
              Aguarde e <strong>não feche esta aba</strong>. O sistema está conferindo as vendas e validando o saldo de <strong>{items.length}</strong> item(ns).
            </p>
          </div>
        </div>
      )}

      {/* Modal de erros na finalização */}
      {finalizeErrorModal && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[60] flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 max-w-2xl w-full rounded-3xl p-6 shadow-2xl flex flex-col gap-4 max-h-[85vh]">
            <div className="flex justify-between items-start border-b border-slate-100 dark:border-zinc-800 pb-3">
              <h3 className="text-base font-bold text-red-600 dark:text-red-400 flex items-center gap-2">
                <AlertCircle className="w-5 h-5 shrink-0" /> A sessão continua aberta — itens pendentes
              </h3>
              <button
                onClick={() => setFinalizeErrorModal(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200"
                title="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm text-slate-600 dark:text-zinc-300">{finalizeErrorModal.error}</p>
            {finalizeErrorModal.falhas.length > 0 && (
              <div className="overflow-y-auto border border-slate-200 dark:border-zinc-800 rounded-2xl max-h-[45vh]">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-50 dark:bg-zinc-800 sticky top-0">
                    <tr className="text-slate-600 dark:text-zinc-300 font-bold uppercase">
                      <th className="p-2.5 whitespace-nowrap">Código</th>
                      <th className="p-2.5 whitespace-nowrap">Produto</th>
                      <th className="p-2.5 whitespace-nowrap">Motivo</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                    {finalizeErrorModal.falhas.map((f, idx) => (
                      <tr key={`${f.codigo_barras}-${idx}`}>
                        <td className="p-2.5 font-mono whitespace-nowrap">{f.codigo_barras}</td>
                        <td className="p-2.5 font-bold text-slate-800 dark:text-white">{f.descricao}</td>
                        <td className="p-2.5 text-red-600 dark:text-red-400">{f.erro}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="flex justify-end">
              <button
                onClick={() => setFinalizeErrorModal(null)}
                className="px-5 py-2 bg-red-500 hover:bg-red-600 text-white rounded-xl font-bold text-sm"
              >
                Entendi
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 3: Confirmar Reset (Limpar Tudo) */}
      {isConfirmResetOpen && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 max-w-md w-full rounded-3xl p-6 shadow-xl flex flex-col gap-4">
            <div className="flex justify-between items-center border-b border-slate-100 dark:border-zinc-800 pb-3">
              <h3 className="text-base font-bold text-slate-800 dark:text-white flex items-center gap-1.5 text-red-500">
                <AlertTriangle className="w-5 h-5" /> Confirmar Limpeza Total
              </h3>
              <button 
                onClick={() => setIsConfirmResetOpen(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            
            <div className="text-sm text-slate-500 dark:text-zinc-400">
              <p>Tem certeza de que deseja **apagar todas as contagens** já realizadas nesta sessão?</p>
              <p className="mt-1.5 text-red-500 font-bold">Esta ação não pode ser desfeita, mas a sessão continuará aberta para recomeçar.</p>
            </div>

            <div className="flex gap-3 justify-end mt-2">
              <button
                onClick={() => setIsConfirmResetOpen(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold transition-all text-sm"
              >
                Cancelar
              </button>
              <button
                onClick={handleResetInventory}
                disabled={isResetting}
                className="px-5 py-2 bg-red-500 hover:bg-red-600 text-white rounded-xl font-bold transition-all text-sm flex items-center gap-1.5 shadow-sm disabled:opacity-50"
              >
                {isResetting ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                Limpar Tudo
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Modal: Descartar Cache Pendente de Outro Computador (Issue #59) */}
      {discardTargetCache && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[60] flex items-center justify-center p-4">
          <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 max-w-md w-full rounded-3xl p-6 shadow-xl flex flex-col gap-4">
            <div className="flex justify-between items-center border-b border-slate-100 dark:border-zinc-800 pb-3">
              <h3 className="text-base font-bold text-red-600 dark:text-red-400 flex items-center gap-1.5">
                <AlertTriangle className="w-5 h-5" /> Descartar Cache Aberto
              </h3>
              <button
                type="button"
                onClick={() => setDiscardTargetCache(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="text-sm text-slate-600 dark:text-zinc-300 flex flex-col gap-2">
              <p>
                Você está prestes a descartar o cache pendente do computador{' '}
                <strong>{discardTargetCache.terminal_nome}</strong> ({discardTargetCache.itens_estimados} item(ns) / {discardTargetCache.unidades_estimadas} un.).
              </p>
              <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 p-2.5 rounded-xl border border-amber-200 dark:border-amber-800">
                Use esta opção apenas se aquele computador não puder enviar os dados (ex.: contagem abandonada ou duplicada). O descarte ficará registrado na sessão.
              </p>
              <label className="text-xs font-bold text-slate-700 dark:text-zinc-200 mt-1">
                Motivo do descarte (obrigatório)
              </label>
              <input
                type="text"
                value={discardReason}
                onChange={(e) => setDiscardReason(e.target.value)}
                placeholder="Ex: Contagem abandonada / computador travou"
                className="w-full px-3 py-2 border border-slate-300 dark:border-zinc-700 rounded-xl bg-slate-50 dark:bg-zinc-800 text-slate-800 dark:text-white text-sm"
              />
              <label className="flex items-start gap-2 mt-1 text-xs font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={discardConfirmed}
                  onChange={(e) => setDiscardConfirmed(e.target.checked)}
                  className="mt-0.5"
                />
                <span>Confirmo que quero liberar a finalização sem os dados deste cache.</span>
              </label>
            </div>
            <div className="flex gap-3 justify-end">
              <button
                type="button"
                onClick={() => setDiscardTargetCache(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 rounded-xl font-bold text-sm"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirmDiscardCache}
                disabled={isDiscardingCache || !discardConfirmed || discardReason.trim().length < 3}
                className="px-5 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl font-bold text-sm flex items-center gap-1.5 disabled:opacity-45"
              >
                {isDiscardingCache ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                Confirmar Descarte
              </button>
            </div>
          </div>
        </div>
      )}

      <InventoryFiscalExportModal
        isOpen={isFiscalExportOpen}
        onClose={() => setIsFiscalExportOpen(false)}
        defaultSessaoId={session.id}
      />
    </div>
  );
};
