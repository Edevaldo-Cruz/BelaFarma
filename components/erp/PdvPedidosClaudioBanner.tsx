import React, { useEffect, useState, useRef, useCallback } from 'react';
import {
  Bell,
  Volume2,
  VolumeX,
  X,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Truck,
  Store,
  Phone,
  MapPin,
  ShoppingCart,
  Clock,
  RefreshCw,
  ArrowRight,
  Eye
} from 'lucide-react';

export interface PedidoAtendimentoItem {
  id: number;
  ean: string | null;
  produtoId: string | null;
  nome: string;
  quantidade: number;
  precoUnitario: number;
  precoCadastro: number | null;
  estoqueAtual: number | null;
  produtoEncontrado: boolean;
  precoDivergente: boolean;
  semEstoque: boolean;
  subtotal: number;
}

export interface PedidoAtendimentoAlerta {
  tipo: string;
  item?: string;
  mensagem: string;
}

export interface PedidoAtendimentoHistorico {
  id: number;
  status_anterior: string | null;
  status_novo: string;
  operador: string;
  motivo: string | null;
  criado_em: string;
}

export interface PedidoAtendimento {
  id: string;
  pedidoExternoId: string;
  origem: string;
  status: 'novo' | 'aceito' | 'em_separacao' | 'saiu_entrega' | 'pronto_retirada' | 'concluido' | 'cancelado';
  cliente: {
    nome: string;
    telefone: string | null;
  };
  entrega: {
    tipo: 'entrega' | 'retirada';
    endereco: string | null;
    bairro: string | null;
    referencia: string | null;
  };
  pagamento: {
    forma: 'pix' | 'cartao' | 'dinheiro';
    trocoPara: number | null;
    pixStatus?: 'aprovado' | 'reprovado' | 'inconclusivo' | null;
    pixValor?: number | null;
    pixPagador?: string | null;
    pixMotivo?: string | null;
    pixVerificadoEm?: string | null;
  };
  observacao: string | null;
  totalCalculado: number;
  temDivergencia: boolean;
  alertas: PedidoAtendimentoAlerta[];
  cancelReason: string | null;
  criadoEm: string;
  recebidoEm: string;
  atualizadoEm: string;
  itens: PedidoAtendimentoItem[];
  historico: PedidoAtendimentoHistorico[];
}

export interface ChamadoHumano {
  id: string;
  replyJid: string | null;
  clienteNome: string;
  clienteTelefone: string | null;
  motivo: string;
  resumo: string;
  ultimaMensagem: string | null;
  prioridade: 'normal' | 'alta';
  status: 'aberto' | 'em_atendimento' | 'resolvido';
  operador: string | null;
  observacaoResolucao: string | null;
  criadoEm: string;
}

const MOTIVO_CHAMADO_LABEL: Record<string, string> = {
  foto_produto: 'Foto de produto',
  farmaceutico: 'Dúvida clínica / Farmacêutico',
  comprovante_pix: 'Conferir comprovante Pix',
  receita: 'Receita / Controlado',
  cliente_pediu: 'Cliente pediu atendente',
  estoque_divergente: 'Divergência de estoque',
  outro: 'Atendimento humano'
};

interface PdvPedidosClaudioBannerProps {
  operatorName: string;
  onLoadPedidoToCart?: (pedido: PedidoAtendimento) => void;
  onOpenPdvWithPedido?: (pedido: PedidoAtendimento) => void;
  onNotify: (message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

const SOUND_STORAGE_KEY = 'belinha_pdv_claudio_sound_enabled';
export const PENDING_CLAUDIO_PEDIDO_KEY = 'belinha_pending_claudio_pedido';

const STATUS_LABEL: Record<PedidoAtendimento['status'], { label: string; badge: string }> = {
  novo: { label: 'Novo', badge: 'bg-amber-100 text-amber-900 border-amber-300' },
  aceito: { label: 'Aceito', badge: 'bg-blue-100 text-blue-900 border-blue-300' },
  em_separacao: { label: 'Em separação', badge: 'bg-indigo-100 text-indigo-900 border-indigo-300' },
  saiu_entrega: { label: 'Saiu p/ entrega', badge: 'bg-orange-100 text-orange-900 border-orange-300' },
  pronto_retirada: { label: 'Pronto p/ retirada', badge: 'bg-teal-100 text-teal-900 border-teal-300' },
  concluido: { label: 'Concluído', badge: 'bg-emerald-100 text-emerald-900 border-emerald-300' },
  cancelado: { label: 'Cancelado', badge: 'bg-rose-100 text-rose-900 border-rose-300' }
};

function playShortChime(urgent = false) {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = urgent ? 'triangle' : 'sine';
    const now = ctx.currentTime;
    if (urgent) {
      osc.frequency.setValueAtTime(987.77, now);
      osc.frequency.setValueAtTime(1318.51, now + 0.12);
      osc.frequency.setValueAtTime(987.77, now + 0.24);
      gain.gain.setValueAtTime(0.11, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(now + 0.46);
    } else {
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.setValueAtTime(1174.66, now + 0.11);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(now + 0.36);
    }
  } catch (_) {}
}

function showBrowserNotification(title: string, body: string, tag: string, onClick?: () => void) {
  try {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    const n = new Notification(title, {
      body,
      tag,
      icon: '/pwa-192x192.png',
      requireInteraction: true
    });
    n.onclick = () => {
      try { window.focus(); } catch (_) {}
      n.close();
      if (onClick) onClick();
    };
  } catch (_) {}
}

function formatHoraBrt(iso: string) {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(iso));
  } catch {
    return '--:--';
  }
}

export const PdvPedidosClaudioBanner: React.FC<PdvPedidosClaudioBannerProps> = ({
  operatorName,
  onLoadPedidoToCart,
  onOpenPdvWithPedido,
  onNotify
}) => {
  const [pedidos, setPedidos] = useState<PedidoAtendimento[]>([]);
  const [novosCount, setNovosCount] = useState(0);
  const [ativosCount, setAtivosCount] = useState(0);
  const [chamados, setChamados] = useState<ChamadoHumano[]>([]);
  const [chamadosAbertosCount, setChamadosAbertosCount] = useState(0);
  const [isChamadosModalOpen, setIsChamadosModalOpen] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'ativos' | 'novo' | 'todos'>('ativos');
  const [selectedPedidoId, setSelectedPedidoId] = useState<string | null>(null);
  const [cancelTargetId, setCancelTargetId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [isUpdating, setIsUpdating] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [notifPerm, setNotifPerm] = useState<string>(() => {
    try {
      return typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported';
    } catch {
      return 'unsupported';
    }
  });

  const handleRequestBrowserNotif = async () => {
    try {
      if (typeof window === 'undefined' || !('Notification' in window)) return;
      const perm = await Notification.requestPermission();
      setNotifPerm(perm);
      if (perm === 'granted') {
        onNotify('Notificações do Windows/navegador ativadas para pedidos e solicitações!', 'success');
      } else {
        onNotify('Notificação do navegador não autorizada — o banner e o som na Belinha continuam ativos.', 'info');
      }
    } catch (_) {}
  };

  const triggerLoadIntoPdv = (pedido: PedidoAtendimento) => {
    if (onLoadPedidoToCart) {
      onLoadPedidoToCart(pedido);
    } else if (onOpenPdvWithPedido) {
      try {
        sessionStorage.setItem(PENDING_CLAUDIO_PEDIDO_KEY, JSON.stringify(pedido));
      } catch (_) {}
      onOpenPdvWithPedido(pedido);
    }
  };

  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(SOUND_STORAGE_KEY);
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });

  const knownNewIdsRef = useRef<Set<string>>(new Set());
  const knownChamadoIdsRef = useRef<Set<string>>(new Set());
  const firstLoadRef = useRef<boolean>(true);

  const fetchPedidos = useCallback(async (filterOverride?: 'ativos' | 'novo' | 'todos') => {
    const filtro = filterOverride || (isModalOpen ? statusFilter : 'ativos');
    try {
      setIsLoading(true);
      const [res, chRes] = await Promise.all([
        fetch(`/api/erp/pedidos-atendimento?status=${encodeURIComponent(filtro)}&limit=50`, {
          cache: 'no-store'
        }),
        fetch('/api/erp/claudio-chamados?status=abertos&limit=30', {
          cache: 'no-store'
        })
      ]);

      let newOrdersArrived: PedidoAtendimento[] = [];
      let newChamadosArrived: ChamadoHumano[] = [];

      if (res.ok) {
        const json = await res.json();
        if (json.success) {
          const list: PedidoAtendimento[] = Array.isArray(json.pedidos) ? json.pedidos : [];
          setPedidos(list);
          setNovosCount(Number(json.novosCount || 0));
          setAtivosCount(Number(json.ativosCount || 0));

          const currentNewIds = new Set<string>();
          for (const p of list) {
            if (p.status !== 'novo') continue;
            currentNewIds.add(p.id);
            if (!knownNewIdsRef.current.has(p.id)) newOrdersArrived.push(p);
          }
          knownNewIdsRef.current = currentNewIds;
        }
      }

      if (chRes.ok) {
        const chJson = await chRes.json();
        if (chJson.success) {
          const chList: ChamadoHumano[] = Array.isArray(chJson.chamados) ? chJson.chamados : [];
          setChamados(chList);
          setChamadosAbertosCount(Number(chJson.abertosCount || 0));

          const currentChIds = new Set<string>();
          for (const c of chList) {
            if (c.status !== 'aberto') continue;
            currentChIds.add(c.id);
            if (!knownChamadoIdsRef.current.has(c.id)) newChamadosArrived.push(c);
          }
          knownChamadoIdsRef.current = currentChIds;
        }
      }

      if (!firstLoadRef.current) {
        if (newChamadosArrived.length > 0) {
          if (soundEnabled) playShortChime(true);
          const ch = newChamadosArrived[0];
          showBrowserNotification(
            `🚨 Solicitação WhatsApp (${MOTIVO_CHAMADO_LABEL[ch.motivo] || 'Atendimento'})`,
            `${ch.clienteNome}: ${ch.resumo}`,
            `claudio-ch-${ch.id}`,
            () => setIsChamadosModalOpen(true)
          );
        } else if (newOrdersArrived.length > 0) {
          if (soundEnabled) playShortChime(false);
          const p = newOrdersArrived[0];
          showBrowserNotification(
            '🔔 Novo pedido fechado no WhatsApp',
            `${p.cliente.nome} • ${p.itens.length} item(ns) • R$ ${p.totalCalculado.toFixed(2).replace('.', ',')} • ${p.entrega.tipo}`,
            `claudio-ped-${p.id}`,
            () => {
              setSelectedPedidoId(p.id);
              setIsModalOpen(true);
            }
          );
        }
      }
      firstLoadRef.current = false;
    } catch (_) {
      // Polling silencioso: nunca trava o caixa
    } finally {
      setIsLoading(false);
    }
  }, [isModalOpen, statusFilter, soundEnabled]);

  useEffect(() => {
    fetchPedidos();
    const timer = setInterval(() => {
      fetchPedidos();
    }, 12000);
    return () => clearInterval(timer);
  }, [fetchPedidos]);

  const toggleSound = () => {
    const next = !soundEnabled;
    setSoundEnabled(next);
    try {
      localStorage.setItem(SOUND_STORAGE_KEY, String(next));
    } catch (_) {}
  };

  const handleUpdateStatus = async (
    pedido: PedidoAtendimento,
    nextStatus: PedidoAtendimento['status'],
    motivo = '',
    loadIntoCart = false
  ) => {
    setIsUpdating(true);
    try {
      const res = await fetch(`/api/erp/pedidos-atendimento/${encodeURIComponent(pedido.id)}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: nextStatus,
          operador: operatorName || 'Operador PDV',
          motivo
        })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        onNotify(json.error || 'Não foi possível atualizar o status do pedido.', 'error');
        return;
      }

      const updated: PedidoAtendimento = json.pedido;
      setCancelTargetId(null);
      setCancelReason('');
      await fetchPedidos();

      if (loadIntoCart) {
        triggerLoadIntoPdv(updated);
        setIsModalOpen(false);
        onNotify(`Pedido de ${updated.cliente.nome} aceito e carregado no PDV!`, 'success');
      } else {
        onNotify(`Pedido de ${updated.cliente.nome} atualizado para "${STATUS_LABEL[nextStatus].label}".`, 'success');
      }
    } catch {
      onNotify('Erro de comunicação ao atualizar pedido.', 'error');
    } finally {
      setIsUpdating(false);
    }
  };

  const novosPedidos = pedidos.filter(p => p.status === 'novo');
  const primeiroNovo = novosPedidos[0];
  const selectedPedido = pedidos.find(p => p.id === selectedPedidoId) || primeiroNovo || pedidos[0] || null;

  const getNextStep = (p: PedidoAtendimento): { status: PedidoAtendimento['status']; label: string } | null => {
    if (p.status === 'novo') return { status: 'aceito', label: 'Aceitar' };
    if (p.status === 'aceito') return { status: 'em_separacao', label: 'Separar' };
    if (p.status === 'em_separacao') {
      return p.entrega.tipo === 'entrega'
        ? { status: 'saiu_entrega', label: 'Saiu p/ entrega' }
        : { status: 'pronto_retirada', label: 'Pronto p/ retirada' };
    }
    if (p.status === 'saiu_entrega' || p.status === 'pronto_retirada') {
      return { status: 'concluido', label: 'Concluir' };
    }
    return null;
  };

  const handleUpdateChamadoStatus = async (chamado: ChamadoHumano, nextStatus: 'em_atendimento' | 'resolvido') => {
    setIsUpdating(true);
    try {
      const res = await fetch(`/api/erp/claudio-chamados/${encodeURIComponent(chamado.id)}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: nextStatus,
          operador: operatorName || 'Operador PDV'
        })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        onNotify(json.error || 'Erro ao atualizar chamado.', 'error');
        return;
      }
      await fetchPedidos();
      onNotify(
        nextStatus === 'em_atendimento'
          ? `Você assumiu o atendimento de ${chamado.clienteNome}!`
          : `Chamado de ${chamado.clienteNome} marcado como resolvido.`,
        'success'
      );
    } catch {
      onNotify('Erro de rede ao atualizar chamado.', 'error');
    } finally {
      setIsUpdating(false);
    }
  };

  const primeiroChamadoAberto = chamados.find(c => c.status === 'aberto') || null;

  return (
    <>
      {/* BANNER VERMELHO PERSISTENTE: INTERVENÇÃO HUMANA NECESSÁRIA NO WHATSAPP */}
      {chamadosAbertosCount > 0 && (
        <div className="bg-rose-600 text-white px-3 py-1.5 border-b-2 border-rose-800 flex items-center justify-between gap-2 shrink-0 shadow-sm">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0 animate-pulse text-amber-300" />
            <span className="text-xs font-black truncate">
              {chamadosAbertosCount === 1 && primeiroChamadoAberto ? (
                <>
                  Intervenção no WhatsApp ({MOTIVO_CHAMADO_LABEL[primeiroChamadoAberto.motivo] || 'Atendimento'}) —{' '}
                  {primeiroChamadoAberto.clienteNome}: {primeiroChamadoAberto.resumo}
                </>
              ) : (
                <>{chamadosAbertosCount} atendimentos no WhatsApp aguardando intervenção humana</>
              )}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {notifPerm === 'default' && (
              <button
                type="button"
                onClick={handleRequestBrowserNotif}
                title="Ativar notificações nativas no Windows"
                className="px-2 py-1 rounded-md bg-rose-800/80 hover:bg-rose-900 text-white text-[11px] font-bold cursor-pointer hidden sm:inline-flex items-center gap-1"
              >
                <Bell className="w-3 h-3" />
                <span>Avisar no Windows</span>
              </button>
            )}
            <button
              type="button"
              onClick={toggleSound}
              title={soundEnabled ? 'Silenciar alerta sonoro' : 'Ativar alerta sonoro'}
              className="p-1 rounded bg-rose-800/60 hover:bg-rose-800 text-white cursor-pointer"
            >
              {soundEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={() => setIsChamadosModalOpen(true)}
              className="px-2.5 py-1 rounded-md bg-white hover:bg-rose-50 text-rose-800 text-xs font-black cursor-pointer flex items-center gap-1"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>Atender agora</span>
            </button>
          </div>
        </div>
      )}

      {/* BANNER PERSISTENTE NO TOPO DO PDV QUANDO HÁ PEDIDO NOVO */}
      {novosCount > 0 ? (
        <div className="bg-amber-500 text-slate-950 px-3 py-1.5 border-b-2 border-amber-700 flex items-center justify-between gap-2 shrink-0 shadow-sm">
          <div className="flex items-center gap-2 min-w-0">
            <Bell className="w-4 h-4 shrink-0 animate-bounce" />
            <span className="text-xs font-black truncate">
              {novosCount === 1 && primeiroNovo ? (
                <>
                  Novo pedido do WhatsApp — {primeiroNovo.itens.length}{' '}
                  {primeiroNovo.itens.length === 1 ? 'item' : 'itens'} • R${' '}
                  {primeiroNovo.totalCalculado.toFixed(2).replace('.', ',')} •{' '}
                  {primeiroNovo.entrega.tipo}
                  {primeiroNovo.temDivergencia ? ' ⚠️ divergência' : ''}
                </>
              ) : (
                <>{novosCount} pedidos novos do WhatsApp aguardando atendimento</>
              )}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {notifPerm === 'default' && (
              <button
                type="button"
                onClick={handleRequestBrowserNotif}
                title="Ativar notificações nativas no Windows"
                className="px-2 py-1 rounded-md bg-amber-600/60 hover:bg-amber-700/70 text-slate-950 text-[11px] font-black cursor-pointer hidden sm:inline-flex items-center gap-1"
              >
                <Bell className="w-3 h-3" />
                <span>Avisar no Windows</span>
              </button>
            )}
            <button
              type="button"
              onClick={toggleSound}
              title={soundEnabled ? 'Silenciar alerta sonoro' : 'Ativar alerta sonoro'}
              className="p-1 rounded bg-amber-600/40 hover:bg-amber-600/70 text-slate-950 cursor-pointer"
            >
              {soundEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={() => {
                if (primeiroNovo) setSelectedPedidoId(primeiroNovo.id);
                setIsModalOpen(true);
              }}
              className="px-2.5 py-1 rounded-md bg-slate-950 hover:bg-slate-800 text-white text-xs font-black cursor-pointer flex items-center gap-1"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>{novosCount === 1 ? 'Ver pedido' : 'Ver pedidos'}</span>
            </button>
          </div>
        </div>
      ) : ativosCount > 0 ? (
        <div className="bg-slate-800 text-slate-200 px-3 py-1 border-b border-slate-700 flex items-center justify-between gap-2 shrink-0 text-[11px]">
          <span className="font-semibold flex items-center gap-1.5">
            <Bell className="w-3.5 h-3.5 text-emerald-400" />
            <span>
              {ativosCount} {ativosCount === 1 ? 'pedido do WhatsApp em andamento' : 'pedidos do WhatsApp em andamento'}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setIsModalOpen(true)}
            className="px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-white font-bold cursor-pointer"
          >
            Abrir fila
          </button>
        </div>
      ) : null}

      {/* MODAL DE FILA E DETALHE DE PEDIDOS DO WHATSAPP (CLAUDIO) */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-3">
          <div className="bg-white rounded-2xl border border-slate-300 shadow-2xl w-full max-w-6xl max-h-[90vh] flex flex-col overflow-hidden">
            {/* Cabeçalho */}
            <div className="bg-[#0b2545] text-white px-4 py-3 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Bell className="w-4 h-4 text-amber-400" />
                <h2 className="text-sm font-black uppercase tracking-wide">
                  Pedidos Recebidos — WhatsApp (Claudio)
                </h2>
                {novosCount > 0 && (
                  <span className="px-2 py-0.5 rounded-full bg-amber-400 text-slate-950 text-[11px] font-black">
                    {novosCount} novo(s)
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <div className="flex rounded-lg overflow-hidden border border-slate-600 text-[11px] font-bold">
                  {(['ativos', 'novo', 'todos'] as const).map(f => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => {
                        setStatusFilter(f);
                        fetchPedidos(f);
                      }}
                      className={`px-2.5 py-1 cursor-pointer ${
                        statusFilter === f ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      {f === 'ativos' ? 'Ativos' : f === 'novo' ? 'Novos' : 'Todos'}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={toggleSound}
                  title={soundEnabled ? 'Som ativado (clique para desligar)' : 'Som desligado (clique para ativar)'}
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                >
                  {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
                </button>
                <button
                  type="button"
                  onClick={() => fetchPedidos()}
                  title="Atualizar fila"
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                >
                  <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  title="Fechar (não cancela pedidos)"
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-600 text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Corpo: Lista Densa + Detalhe Lateral */}
            <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 min-h-0 overflow-hidden">
              {/* Lista Densa (7 cols) */}
              <div className="lg:col-span-7 border-r border-slate-200 overflow-y-auto">
                {pedidos.length === 0 ? (
                  <div className="p-8 text-center text-slate-500 text-xs">
                    Nenhum pedido neste filtro.
                  </div>
                ) : (
                  <table className="w-full text-xs border-collapse">
                    <thead className="bg-slate-100 sticky top-0 z-10 border-b border-slate-200 text-slate-700">
                      <tr>
                        <th className="px-2.5 py-2 text-left font-black whitespace-nowrap">Hora</th>
                        <th className="px-2.5 py-2 text-left font-black whitespace-nowrap">Cliente / Itens</th>
                        <th className="px-2.5 py-2 text-right font-black whitespace-nowrap">Total</th>
                        <th className="px-2.5 py-2 text-left font-black whitespace-nowrap">Tipo / Pgto</th>
                        <th className="px-2.5 py-2 text-left font-black whitespace-nowrap">Status</th>
                        <th className="px-2.5 py-2 text-right font-black whitespace-nowrap">Ações</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pedidos.map(p => {
                        const isSel = selectedPedido?.id === p.id;
                        const st = STATUS_LABEL[p.status];
                        const nextStep = getNextStep(p);
                        return (
                          <tr
                            key={p.id}
                            onClick={() => setSelectedPedidoId(p.id)}
                            className={`cursor-pointer transition-colors ${
                              isSel
                                ? 'bg-blue-50/90'
                                : p.status === 'novo'
                                ? 'bg-amber-50/50 hover:bg-amber-50'
                                : 'hover:bg-slate-50'
                            }`}
                          >
                            <td className="px-2.5 py-2 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                              {formatHoraBrt(p.recebidoEm)}
                            </td>
                            <td className="px-2.5 py-2 max-w-[220px]">
                              <div className="font-bold text-slate-900 truncate flex items-center gap-1">
                                <span className="truncate">{p.cliente.nome}</span>
                                {p.temDivergencia && (
                                  <span title={p.alertas.map(a => a.mensagem).join('\n')}>
                                    <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] text-slate-500 truncate">
                                {p.itens.length} {p.itens.length === 1 ? 'item' : 'itens'} •{' '}
                                {p.itens.map(i => `${i.quantidade}x ${i.nome}`).join(', ')}
                              </div>
                            </td>
                            <td className="px-2.5 py-2 text-right font-mono font-black text-slate-900 whitespace-nowrap">
                              R$ {p.totalCalculado.toFixed(2)}
                            </td>
                            <td className="px-2.5 py-2 whitespace-nowrap">
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700">
                                {p.entrega.tipo === 'entrega' ? (
                                  <Truck className="w-3 h-3 text-orange-600" />
                                ) : (
                                  <Store className="w-3 h-3 text-emerald-600" />
                                )}
                                <span className="uppercase">{p.pagamento.forma}</span>
                                {p.pagamento.pixStatus === 'aprovado' && (
                                  <span className="ml-1 px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300 text-[9px] font-black">
                                    PIX OK
                                  </span>
                                )}
                                {p.pagamento.pixStatus === 'reprovado' && (
                                  <span className="ml-1 px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 border border-rose-300 text-[9px] font-black" title={p.pagamento.pixMotivo || 'Comprovante reprovado'}>
                                    PIX ✕
                                  </span>
                                )}
                                {p.pagamento.pixStatus === 'inconclusivo' && (
                                  <span className="ml-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[9px] font-black" title={p.pagamento.pixMotivo || 'Conferir comprovante'}>
                                    PIX ?
                                  </span>
                                )}
                              </span>
                            </td>
                            <td className="px-2.5 py-2 whitespace-nowrap">
                              <span className={`px-1.5 py-0.5 rounded border text-[10px] font-black ${st.badge}`}>
                                {st.label}
                              </span>
                            </td>
                            <td className="px-2.5 py-2 text-right whitespace-nowrap" onClick={e => e.stopPropagation()}>
                              <div className="inline-flex items-center gap-1">
                                {p.status === 'novo' && (
                                  <button
                                    type="button"
                                    disabled={isUpdating}
                                    onClick={() => handleUpdateStatus(p, 'aceito', '', true)}
                                    title="Aceitar e carregar no PDV"
                                    className="p-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
                                  >
                                    <ShoppingCart className="w-3.5 h-3.5" />
                                  </button>
                                )}
                                {nextStep && (
                                  <button
                                    type="button"
                                    disabled={isUpdating}
                                    onClick={() => handleUpdateStatus(p, nextStep.status)}
                                    title={nextStep.label}
                                    className="p-1 rounded bg-blue-600 hover:bg-blue-700 text-white cursor-pointer"
                                  >
                                    {p.status === 'novo' ? (
                                      <CheckCircle2 className="w-3.5 h-3.5" />
                                    ) : (
                                      <ArrowRight className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                )}
                                {p.status !== 'concluido' && p.status !== 'cancelado' && (
                                  <button
                                    type="button"
                                    disabled={isUpdating}
                                    onClick={() => {
                                      setSelectedPedidoId(p.id);
                                      setCancelTargetId(p.id);
                                      setCancelReason('');
                                    }}
                                    title="Cancelar pedido"
                                    className="p-1 rounded bg-rose-100 hover:bg-rose-600 text-rose-700 hover:text-white cursor-pointer"
                                  >
                                    <XCircle className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              {/* Painel de Detalhe (5 cols) */}
              <div className="lg:col-span-5 bg-slate-50 overflow-y-auto p-4 space-y-3">
                {!selectedPedido ? (
                  <div className="text-center text-slate-400 text-xs py-12">
                    Selecione um pedido na lista para ver os detalhes.
                  </div>
                ) : (
                  <>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-sm font-black text-[#0b2545]">{selectedPedido.cliente.nome}</div>
                        <div className="text-[11px] text-slate-600 flex items-center gap-2 mt-0.5">
                          {selectedPedido.cliente.telefone && (
                            <span className="inline-flex items-center gap-1 font-mono">
                              <Phone className="w-3 h-3 text-emerald-600" />
                              {selectedPedido.cliente.telefone}
                            </span>
                          )}
                          <span className="inline-flex items-center gap-1">
                            <Clock className="w-3 h-3 text-slate-400" />
                            {formatHoraBrt(selectedPedido.recebidoEm)}
                          </span>
                        </div>
                      </div>
                      <span className={`px-2 py-0.5 rounded border text-[11px] font-black ${STATUS_LABEL[selectedPedido.status].badge}`}>
                        {STATUS_LABEL[selectedPedido.status].label}
                      </span>
                    </div>

                    {/* Alertas de Divergência */}
                    {selectedPedido.alertas.length > 0 && (
                      <div className="bg-rose-50 border border-rose-300 rounded-lg p-2.5 space-y-1">
                        <div className="text-[11px] font-black text-rose-800 flex items-center gap-1">
                          <AlertTriangle className="w-3.5 h-3.5" />
                          Divergências detectadas na revalidação:
                        </div>
                        {selectedPedido.alertas.map((a, idx) => (
                          <div key={idx} className="text-[11px] text-rose-700">
                            • {a.mensagem}
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Entrega e Pagamento */}
                    <div className="bg-white rounded-lg border border-slate-200 p-2.5 text-xs space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-600">Atendimento:</span>
                        <span className="font-black uppercase text-slate-900">
                          {selectedPedido.entrega.tipo}
                        </span>
                      </div>
                      {selectedPedido.entrega.endereco && (
                        <div className="text-[11px] text-slate-700 flex items-start gap-1">
                          <MapPin className="w-3.5 h-3.5 text-orange-500 shrink-0 mt-0.5" />
                          <span>
                            {selectedPedido.entrega.endereco}
                            {selectedPedido.entrega.bairro ? ` — ${selectedPedido.entrega.bairro}` : ''}
                            {selectedPedido.entrega.referencia ? ` (${selectedPedido.entrega.referencia})` : ''}
                          </span>
                        </div>
                      )}
                      <div className="flex items-center justify-between pt-1 border-t border-slate-100">
                        <span className="font-bold text-slate-600">Pagamento:</span>
                        <span className="font-black uppercase text-slate-900">
                          {selectedPedido.pagamento.forma}
                          {selectedPedido.pagamento.trocoPara
                            ? ` (Troco p/ R$ ${selectedPedido.pagamento.trocoPara.toFixed(2)})`
                            : ''}
                        </span>
                      </div>
                      {selectedPedido.pagamento.pixStatus && (
                        <div className={`text-[11px] rounded px-2 py-1.5 mt-1 border font-semibold ${
                          selectedPedido.pagamento.pixStatus === 'aprovado'
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                            : selectedPedido.pagamento.pixStatus === 'reprovado'
                              ? 'bg-rose-50 text-rose-800 border-rose-300'
                              : 'bg-amber-50 text-amber-900 border-amber-300'
                        }`}>
                          {selectedPedido.pagamento.pixStatus === 'aprovado' && (
                            <>✔ Pix conferido{selectedPedido.pagamento.pixValor ? ` (R$ ${selectedPedido.pagamento.pixValor.toFixed(2)})` : ''}</>
                          )}
                          {selectedPedido.pagamento.pixStatus === 'reprovado' && (
                            <>✕ Comprovante reprovado — conferir{selectedPedido.pagamento.pixMotivo ? `: ${selectedPedido.pagamento.pixMotivo}` : ''}</>
                          )}
                          {selectedPedido.pagamento.pixStatus === 'inconclusivo' && (
                            <>? Pix inconclusivo — conferir{selectedPedido.pagamento.pixMotivo ? `: ${selectedPedido.pagamento.pixMotivo}` : ''}</>
                          )}
                        </div>
                      )}
                      {selectedPedido.observacao && (
                        <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-2 py-1 mt-1">
                          <strong>Obs:</strong> {selectedPedido.observacao}
                        </div>
                      )}
                    </div>

                    {/* Itens */}
                    <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
                      <div className="px-2.5 py-1.5 bg-slate-100 text-[11px] font-black text-slate-700 uppercase">
                        Itens do Pedido
                      </div>
                      <div className="divide-y divide-slate-100">
                        {selectedPedido.itens.map(it => (
                          <div key={it.id} className="px-2.5 py-2 text-xs flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="font-bold text-slate-900">
                                {it.quantidade}x {it.nome}
                              </div>
                              <div className="text-[10px] text-slate-500 flex flex-wrap gap-1.5 mt-0.5">
                                {it.ean && <span className="font-mono">EAN: {it.ean}</span>}
                                {it.estoqueAtual !== null && (
                                  <span className={it.semEstoque ? 'text-rose-600 font-bold' : 'text-emerald-700'}>
                                    Est: {it.estoqueAtual}
                                  </span>
                                )}
                                {it.precoDivergente && it.precoCadastro !== null && (
                                  <span className="text-rose-600 font-bold">
                                    Cad: R$ {it.precoCadastro.toFixed(2)}
                                  </span>
                                )}
                                {!it.produtoEncontrado && (
                                  <span className="text-rose-600 font-bold">Não cadastrado</span>
                                )}
                              </div>
                            </div>
                            <div className="text-right font-mono shrink-0">
                              <div className="font-black text-slate-900">R$ {it.subtotal.toFixed(2)}</div>
                              <div className="text-[10px] text-slate-500">R$ {it.precoUnitario.toFixed(2)}/un</div>
                            </div>
                          </div>
                        ))}
                      </div>
                      <div className="px-2.5 py-2 bg-slate-900 text-white flex items-center justify-between text-xs font-black">
                        <span>TOTAL RECALCULADO</span>
                        <span className="font-mono text-emerald-400">R$ {selectedPedido.totalCalculado.toFixed(2)}</span>
                      </div>
                    </div>

                    {/* Ações Principais */}
                    {selectedPedido.status !== 'concluido' && selectedPedido.status !== 'cancelado' && (
                      <div className="space-y-2">
                        <div className="flex flex-wrap gap-2">
                          {selectedPedido.status === 'novo' && (
                            <button
                              type="button"
                              disabled={isUpdating}
                              onClick={() => handleUpdateStatus(selectedPedido, 'aceito', '', true)}
                              className="flex-1 py-2 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
                            >
                              <ShoppingCart className="w-4 h-4" />
                              <span>Aceitar e Carregar no PDV</span>
                            </button>
                          )}
                          {getNextStep(selectedPedido) && (
                            <button
                              type="button"
                              disabled={isUpdating}
                              onClick={() => handleUpdateStatus(selectedPedido, getNextStep(selectedPedido)!.status)}
                              className="py-2 px-3 rounded-lg bg-[#0f3460] hover:bg-[#164985] text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
                            >
                              <CheckCircle2 className="w-4 h-4" />
                              <span>{getNextStep(selectedPedido)!.label}</span>
                            </button>
                          )}
                          {selectedPedido.status !== 'novo' && (
                            <button
                              type="button"
                              onClick={() => {
                                triggerLoadIntoPdv(selectedPedido);
                                setIsModalOpen(false);
                                onNotify(`Itens de ${selectedPedido.cliente.nome} carregados no PDV.`, 'info');
                              }}
                              className="py-2 px-3 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-900 text-xs font-bold flex items-center gap-1 cursor-pointer"
                            >
                              <ShoppingCart className="w-3.5 h-3.5" />
                              <span>Carregar no PDV</span>
                            </button>
                          )}
                        </div>

                        {/* Cancelamento com motivo obrigatório (sem prompt/alert) */}
                        {cancelTargetId === selectedPedido.id ? (
                          <div className="bg-rose-50 border border-rose-300 rounded-lg p-2.5 space-y-2">
                            <label className="block text-[11px] font-black text-rose-900">
                              Motivo do cancelamento *
                            </label>
                            <input
                              type="text"
                              value={cancelReason}
                              onChange={e => setCancelReason(e.target.value)}
                              placeholder="Ex: Cliente desistiu, sem estoque, Pix não confirmado..."
                              className="w-full px-2.5 py-1.5 rounded border border-rose-300 bg-white text-xs text-slate-900"
                            />
                            <div className="flex justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => setCancelTargetId(null)}
                                className="px-2.5 py-1 rounded bg-white border border-slate-300 text-xs font-bold text-slate-700 cursor-pointer"
                              >
                                Voltar
                              </button>
                              <button
                                type="button"
                                disabled={isUpdating || cancelReason.trim().length < 2}
                                onClick={() => handleUpdateStatus(selectedPedido, 'cancelado', cancelReason.trim())}
                                className="px-3 py-1 rounded bg-rose-600 hover:bg-rose-700 disabled:opacity-40 text-white text-xs font-black cursor-pointer"
                              >
                                Confirmar Cancelamento
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setCancelTargetId(selectedPedido.id);
                              setCancelReason('');
                            }}
                            className="w-full py-1.5 rounded-lg border border-rose-300 text-rose-700 hover:bg-rose-50 text-xs font-bold cursor-pointer"
                          >
                            Cancelar Pedido
                          </button>
                        )}
                      </div>
                    )}

                    {/* Histórico de Status */}
                    {selectedPedido.historico.length > 0 && (
                      <div className="bg-white rounded-lg border border-slate-200 p-2.5 space-y-1">
                        <div className="text-[10px] font-black uppercase text-slate-500">Histórico</div>
                        {selectedPedido.historico.map(h => (
                          <div key={h.id} className="text-[11px] text-slate-700 flex items-center justify-between gap-2">
                            <span>
                              <strong>{STATUS_LABEL[h.status_novo as PedidoAtendimento['status']]?.label || h.status_novo}</strong>
                              {' '}por {h.operador}
                              {h.motivo ? ` — ${h.motivo}` : ''}
                            </span>
                            <span className="font-mono text-[10px] text-slate-400 shrink-0">
                              {formatHoraBrt(h.criado_em)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DE CHAMADOS DE INTERVENÇÃO HUMANA (CLAUDIO -> EQUIPE PDV) */}
      {isChamadosModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-3">
          <div className="bg-white rounded-2xl border border-rose-300 shadow-2xl w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="bg-rose-700 text-white px-4 py-3 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-300" />
                <h2 className="text-sm font-black uppercase tracking-wide">
                  Intervenção Humana Necessária — WhatsApp (Claudio)
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setIsChamadosModalOpen(false)}
                className="p-1.5 rounded-lg bg-rose-900/60 hover:bg-rose-900 text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto space-y-3">
              {chamados.length === 0 ? (
                <div className="text-center text-slate-500 text-xs py-8">
                  Nenhum chamado humano em aberto no momento.
                </div>
              ) : (
                chamados.map(ch => {
                  const digits = String(ch.clienteTelefone || '').replace(/\D/g, '');
                  const waLink = digits.length >= 10 ? `https://wa.me/${digits.startsWith('55') ? digits : `55${digits}`}` : null;
                  return (
                    <div
                      key={ch.id}
                      className={`p-3.5 rounded-xl border space-y-2 ${
                        ch.status === 'aberto'
                          ? 'bg-rose-50/70 border-rose-300'
                          : 'bg-blue-50/60 border-blue-200'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded bg-rose-600 text-white text-[10px] font-black uppercase">
                            {MOTIVO_CHAMADO_LABEL[ch.motivo] || ch.motivo}
                          </span>
                          <span className="font-black text-sm text-slate-900">{ch.clienteNome}</span>
                          <span className="text-[11px] font-mono text-slate-500">{formatHoraBrt(ch.criadoEm)}</span>
                        </div>
                        <span className={`px-2 py-0.5 rounded text-[10px] font-black uppercase ${
                          ch.status === 'aberto' ? 'bg-amber-200 text-amber-950' : 'bg-blue-200 text-blue-950'
                        }`}>
                          {ch.status === 'aberto' ? 'Aguardando' : `Assumido por ${ch.operador || 'Equipe'}`}
                        </span>
                      </div>

                      <div className="text-xs text-slate-800 font-semibold">{ch.resumo}</div>
                      {ch.ultimaMensagem && (
                        <div className="text-[11px] text-slate-600 bg-white/80 border border-slate-200 rounded px-2.5 py-1.5 italic">
                          Cliente: "{ch.ultimaMensagem}"
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <div className="text-[11px] text-slate-600 font-mono">
                          {ch.clienteTelefone ? `Tel: ${ch.clienteTelefone}` : (ch.replyJid || '')}
                        </div>
                        <div className="flex items-center gap-2">
                          {waLink && (
                            <a
                              href={waLink}
                              target="_blank"
                              rel="noreferrer"
                              className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
                            >
                              Abrir WhatsApp
                            </a>
                          )}
                          {ch.status === 'aberto' && (
                            <button
                              type="button"
                              disabled={isUpdating}
                              onClick={() => handleUpdateChamadoStatus(ch, 'em_atendimento')}
                              className="px-3 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-black cursor-pointer"
                            >
                              Assumir atendimento
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isUpdating}
                            onClick={() => handleUpdateChamadoStatus(ch, 'resolvido')}
                            className="px-3 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-black cursor-pointer"
                          >
                            Marcar Resolvido
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
