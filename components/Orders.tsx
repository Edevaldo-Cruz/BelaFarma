
import React, { useEffect, useRef, useState } from 'react';
import { 
  Plus, 
  Search, 
  Filter, 
  Edit, 
  Trash2, 
  CheckCircle2, 
  Clock, 
  XCircle,
  AlertTriangle,
  Layers,
  RefreshCw,
  X,
  FileText,
  Calendar as CalendarIcon,
  Save,
  ChevronRight,
  RotateCcw,
  BarChart3,
  Package,
  Download,
  ShoppingCart
} from 'lucide-react';
import { 
  Order, 
  OrderStatus, 
  User, 
  UserRole,
  Boleto,
  BoletoStatus
} from '../types';
import { useToast } from './ToastContext';
import { OrderForm } from './OrderForm';
import { OrderStatusModal } from './OrderStatusModal';
import { QuotationComparator } from './QuotationComparator';
import { OrderItemsModal } from './OrderItemsModal';
import { OrienteImportModal } from './OrienteImportModal';
import { OrdersPortalSyncPanel, PortalOrdersSyncState } from './OrdersPortalSyncPanel';
import { OrdersQuotationApprovalTab } from './OrdersQuotationApprovalTab';

interface OrdersProps {
  user: User;
  orders: Order[];
  onAdd: (order: Order) => void;
  onUpdate: (order: Order) => void;
  onDelete: (id: string) => void;
  onUpdateBoletos: (orderId: string, boletos: Boleto[]) => void;
  onRefresh?: () => void;
}

export const Orders: React.FC<OrdersProps> = ({ user, orders, onAdd, onUpdate, onDelete, onUpdateBoletos, onRefresh }) => {
  const { addToast } = useToast();
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingOrder, setEditingOrder] = useState<Order | undefined>(undefined);
  const [showComparator, setShowComparator] = useState(false);
  
  const [statusModalOrder, setStatusModalOrder] = useState<Order | null>(null);
  const [selectedOrderForItems, setSelectedOrderForItems] = useState<Order | null>(null);
  const [isOrienteImportOpen, setIsOrienteImportOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<'cotacao' | 'pedidos'>('cotacao');

  const [portalSyncStatus, setPortalSyncStatus] = useState<PortalOrdersSyncState | null>(null);
  const [carregandoPortalSync, setCarregandoPortalSync] = useState(false);
  const estavaSincronizandoRef = useRef(false);

  const carregarPortalSyncStatus = async () => {
    try {
      const res = await fetch('/api/orders/portal-sync/status');
      const data = await res.json();
      if (data.success) {
        const emAndamentoAgora = Boolean(data.emAndamento);
        if (estavaSincronizandoRef.current && !emAndamentoAgora) {
          addToast(
            `Sincronização concluída: ${data.resumo?.novos || 0} novo(s), ${data.resumo?.atualizados || 0} atualizado(s).`,
            data.resumo?.atencao > 0 ? 'warning' : 'success'
          );
          if (onRefresh) onRefresh();
        }
        estavaSincronizandoRef.current = emAndamentoAgora;
        setPortalSyncStatus(data);
      }
    } catch (_) {}
  };

  useEffect(() => {
    carregarPortalSyncStatus();
  }, []);

  useEffect(() => {
    if (!portalSyncStatus?.emAndamento) return;
    const id = window.setInterval(carregarPortalSyncStatus, 3000);
    return () => window.clearInterval(id);
  }, [portalSyncStatus?.emAndamento]);

  const dispararSincronizacaoPortais = async (portalIds?: string[]) => {
    setCarregandoPortalSync(true);
    try {
      const res = await fetch('/api/orders/portal-sync/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(portalIds ? { portalIds, dias: 15 } : { dias: 15 })
      });
      const data = await res.json();
      if (data.success) {
        estavaSincronizandoRef.current = Boolean(data.emAndamento || data.started);
        setPortalSyncStatus(data);
        addToast(
          portalIds?.length === 1
            ? 'Sincronizando distribuidora em segundo plano...'
            : 'Sincronizando pedidos dos 12 portais em segundo plano...',
          'info'
        );
      } else {
        addToast(data.error || 'Erro ao iniciar sincronização dos portais.', 'error');
      }
    } catch (err: any) {
      addToast('Falha ao conectar com o servidor de sincronização: ' + err.message, 'error');
    } finally {
      setCarregandoPortalSync(false);
    }
  };

  const now = new Date();
  now.setHours(0, 0, 0, 0);

  const getEffectiveStatus = (order: Order): OrderStatus => {
    const forecast = new Date(order.arrivalForecast);
    forecast.setHours(0, 0, 0, 0);
    
    if (order.status === OrderStatus.PENDENTE && forecast < now) {
      return OrderStatus.ATRASADO;
    }
    return order.status;
  };

  const filteredOrders = orders.filter(order => {
    const effectiveStatus = getEffectiveStatus(order);
    const matchesSearch = order.distributor.toLowerCase().includes(searchTerm.toLowerCase()) ||
                          order.seller.toLowerCase().includes(searchTerm.toLowerCase());
    
    // Regra: Se o filtro for 'all', não mostra ENTREGUE por padrão
    const matchesStatus = statusFilter === 'all' 
      ? effectiveStatus !== OrderStatus.ENTREGUE 
      : effectiveStatus === statusFilter;

    return matchesSearch && matchesStatus;
  });

  const handleOpenStatusModal = (order: Order) => {
    setStatusModalOrder(order);
  };

  const getStatusBadge = (order: Order) => {
    const status = getEffectiveStatus(order);

    if (status === OrderStatus.ENTREGUE) {
      return (
        <div className="flex flex-col items-start gap-1">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-700">
            <CheckCircle2 className="w-3.5 h-3.5" /> Entregue
          </span>
          {order.receiptDate && (
            <span className="text-[10px] font-black text-emerald-600/70 uppercase tracking-tighter ml-1">
              Em: {new Date(order.receiptDate + 'T00:00:00').toLocaleDateString('pt-BR')}
            </span>
          )}
        </div>
      );
    }
    if (status === OrderStatus.CANCELADO) {
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-slate-100 text-slate-700">
          <XCircle className="w-3.5 h-3.5" /> Cancelado
        </span>
      );
    }
    if (status === OrderStatus.DEVOLVIDO) {
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-orange-100 text-orange-700">
          <RotateCcw className="w-3.5 h-3.5" /> Devolvido
        </span>
      );
    }
    if (status === OrderStatus.ATRASADO) {
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-red-100 text-red-700 border border-red-200 animate-pulse">
          <AlertTriangle className="w-3.5 h-3.5" /> Atrasado
        </span>
      );
    }

    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-100">
        <Clock className="w-3.5 h-3.5" /> Pendente
      </span>
    );
  };

  // Se modo comparador estiver ativo, renderiza o comparador
  if (showComparator) {
    return <QuotationComparator onBack={() => setShowComparator(false)} />;
  }

  return (
    <div className="space-y-6 animate-in slide-in-from-bottom-4 duration-500">
      <header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 uppercase tracking-tighter leading-none">Gestão de Pedidos</h1>
          <p className="text-slate-500 font-medium text-sm">Controle de suprimentos em trânsito e pendentes.</p>
        </div>
        
        <div className="flex items-center gap-3">
          {/* Ocultado temporariamente a pedido do usuário
          <button
            onClick={() => setShowComparator(true)}
            className="flex items-center justify-center gap-2 px-5 py-2.5 bg-blue-700 text-white rounded-xl font-bold hover:bg-blue-800 transition-all shadow-lg shadow-blue-200 active:scale-95 text-sm"
          >
            <BarChart3 className="w-4 h-4" /> Comparar Cotações
          </button>
          */}
          {user.role === UserRole.ADM && (
            <>
              <button
                type="button"
                onClick={() => dispararSincronizacaoPortais()}
                disabled={carregandoPortalSync || Boolean(portalSyncStatus?.emAndamento)}
                className="flex items-center justify-center gap-2 px-4 py-2.5 bg-slate-900 text-white rounded-xl font-bold hover:bg-slate-800 disabled:opacity-50 transition-all shadow-lg shadow-slate-200 active:scale-95 text-sm cursor-pointer"
                title="Sincronizar pedidos dos últimos 15 dias nas 12 distribuidoras"
              >
                <RefreshCw className={`w-4 h-4 ${portalSyncStatus?.emAndamento ? 'animate-spin' : ''}`} aria-hidden="true" />
                {portalSyncStatus?.emAndamento ? 'Sincronizando...' : 'Sincronizar Portais'}
              </button>

              <button
                type="button"
                onClick={() => setIsOrienteImportOpen(true)}
                className="flex items-center justify-center gap-2 px-4 py-2.5 bg-orange-500 text-white rounded-xl font-bold hover:bg-orange-600 transition-all shadow-lg shadow-orange-200 active:scale-95 text-sm"
                title="Sincronizar pedidos finalizados diretamente do Gerenciador da Oriente Farma"
              >
                <Download className="w-4 h-4" /> Importar Oriente
              </button>

              <button 
                type="button"
                onClick={() => {
                  setEditingOrder(undefined);
                  setIsModalOpen(true);
                }}
                className="flex items-center justify-center gap-2 px-5 py-2.5 bg-red-600 text-white rounded-xl font-bold hover:bg-red-700 transition-all shadow-lg shadow-red-200 active:scale-95 text-sm"
              >
                <Plus className="w-5 h-5" /> Novo Pedido
              </button>
            </>
          )}
        </div>
      </header>

      {/* SELETOR DE ABAS PRINCIPAIS */}
      <div className="flex items-center gap-2 border-b border-slate-200 pb-2">
        <button
          type="button"
          onClick={() => setActiveTab('cotacao')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl font-bold text-sm transition-all cursor-pointer ${
            activeTab === 'cotacao'
              ? 'bg-indigo-600 text-white shadow-md shadow-indigo-100 ring-2 ring-indigo-600/20'
              : 'bg-white text-slate-600 hover:bg-slate-50 border border-slate-200 hover:text-slate-900'
          }`}
        >
          <ShoppingCart className="w-4 h-4" />
          Conferência de Cotações & Carrinho
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-black ${
            activeTab === 'cotacao' ? 'bg-white/20 text-white' : 'bg-indigo-50 text-indigo-700'
          }`}>
            Robôs BelaPed
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('pedidos')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl font-bold text-sm transition-all cursor-pointer ${
            activeTab === 'pedidos'
              ? 'bg-slate-900 text-white shadow-md shadow-slate-200 ring-2 ring-slate-900/20'
              : 'bg-white text-slate-600 hover:bg-slate-50 border border-slate-200 hover:text-slate-900'
          }`}
        >
          <Package className="w-4 h-4" />
          Pedidos dos Portais & Sincronização
        </button>
      </div>

      {activeTab === 'cotacao' ? (
        <OrdersQuotationApprovalTab />
      ) : (
        <>
          {user.role === UserRole.ADM && (
            <OrdersPortalSyncPanel
              statusData={portalSyncStatus}
              carregandoStatus={carregandoPortalSync}
              onSyncAll={() => dispararSincronizacaoPortais()}
              onSyncPortal={(portalId) => dispararSincronizacaoPortais([portalId])}
            />
          )}

          <div className="flex flex-col md:flex-row gap-4 items-center bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
        <div className="relative flex-1 w-full">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <input 
            type="text" 
            placeholder="Buscar por distribuidora..."
            className="w-full pl-10 pr-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500 transition-all"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
          />
        </div>
        <div className="relative w-full md:w-56">
          <Filter className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <select 
            className="w-full pl-10 pr-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm font-bold appearance-none focus:outline-none focus:ring-2 focus:ring-red-500 transition-all"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="all">Visão Ativa (S/ Entregues)</option>
            {Object.values(OrderStatus).map(s => (
              <option key={s} value={s}>{s}s</option>
            ))}
          </select>
        </div>
      </div>

      <div className="bg-white rounded-[2rem] border border-slate-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse responsive-table">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200">
                <th className="px-6 py-4 text-[10px] font-black text-slate-400 uppercase tracking-widest">Distribuidora</th>
                <th className="px-6 py-4 text-[10px] font-black text-slate-400 uppercase tracking-widest">Cronograma</th>
                <th className="px-6 py-4 text-[10px] font-black text-slate-400 uppercase tracking-widest">Situação</th>
                <th className="px-6 py-4 text-[10px] font-black text-slate-400 uppercase tracking-widest text-right">Faturamento</th>
                <th className="px-6 py-4 text-[10px] font-black text-slate-400 uppercase tracking-widest text-center">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredOrders.map((order) => {
                const isDelayed = getEffectiveStatus(order) === OrderStatus.ATRASADO;
                return (
                  <tr key={order.id} className={`transition-colors group ${isDelayed ? 'bg-red-50/20' : 'hover:bg-red-50/30'}`}>
                    <td className="px-6 py-4" data-label="Distribuidora">
                      <div className="flex flex-col">
                        <div className="flex items-center gap-2">
                          <span className={`font-black uppercase group-hover:text-red-700 transition-colors tracking-tighter ${isDelayed ? 'text-red-700' : 'text-slate-900'}`}>{order.distributor}</span>
                          {order.isFogueteAmarelo && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-gradient-to-r from-amber-400 to-orange-500 text-white rounded-full text-[9px] font-black uppercase tracking-wider shadow-sm" title="Pedido Foguete Amarelo - Amortização D+1">
                              🚀 FA
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 mt-0.5">
                          {order.invoiceNumber && (
                            <span className="text-[10px] text-slate-400 font-bold uppercase tracking-tighter">
                              {order.invoiceNumber.startsWith('#') ? order.invoiceNumber : `#${order.invoiceNumber}`}
                            </span>
                          )}
                          {order.items && order.items.length > 0 && (
                            <button
                              onClick={() => setSelectedOrderForItems(order)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-[10px] font-black uppercase tracking-tight transition-all cursor-pointer"
                              title="Ver espelho de itens e conferência de cortes"
                            >
                              <Package className="w-3 h-3 text-blue-600" />
                              <span>{order.items.length} itens</span>
                              {order.items.some(i => i.status === 'Corte' || (i.quantidadeCorte && i.quantidadeCorte > 0)) && (
                                <span className="w-1.5 h-1.5 rounded-full bg-rose-500" title="Contém cortes parciais ou totais" />
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="px-6 py-4" data-label="Cronograma">
                      <div className="flex flex-col">
                        <span className="text-sm font-bold text-slate-700">{new Date(order.orderDate).toLocaleDateString('pt-BR')}</span>
                        <span className={`text-[10px] font-black uppercase ${isDelayed ? 'text-red-600' : 'text-slate-400'}`}>
                          Previsão: {new Date(order.arrivalForecast).toLocaleDateString('pt-BR')}
                        </span>
                      </div>
                    </td>
                    <td className="px-6 py-4 relative" data-label="Situação">
                      <div className="flex items-center gap-2">
                        {getStatusBadge(order)}
                        <button 
                          onClick={() => handleOpenStatusModal(order)}
                          className="p-1.5 text-slate-300 hover:text-red-600 hover:bg-white rounded-lg transition-all border border-transparent hover:border-red-100 shadow-sm"
                          title="Alterar Status"
                        >
                          <RefreshCw className="w-3 h-3" />
                        </button>
                      </div>
                    </td>
                    <td className="px-6 py-4 text-right" data-label="Faturamento">
                      {user.role === UserRole.ADM ? (
                        <div className="flex flex-col items-end">
                          <span className="font-black text-slate-900 text-base tracking-tighter">
                            {new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(order.totalValue)}
                          </span>
                          <div className="flex items-center gap-1 mt-0.5">
                            {order.installments && order.installments.length > 0 && (
                              <span className="flex items-center gap-0.5 px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded text-[9px] font-black uppercase tracking-widest">
                                {order.installments.length}x
                              </span>
                            )}
                            <span className="text-[9px] text-red-600 font-black uppercase tracking-tighter">{order.paymentMethod}</span>
                          </div>
                        </div>
                      ) : (
                        <span className="text-[10px] font-black text-slate-300 uppercase tracking-widest">Protegido</span>
                      )}
                    </td>
                    <td className="px-6 py-4" data-label="Ações">
                      <div className="flex items-center justify-center gap-1">
                        {order.items && order.items.length > 0 && (
                          <button 
                            onClick={() => setSelectedOrderForItems(order)}
                            className="p-2 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-xl transition-all" 
                            title="Ver Itens do Pedido"
                          >
                            <Package className="w-4 h-4" />
                          </button>
                        )}

                        <button 
                          onClick={() => { setEditingOrder(order); setIsModalOpen(true); }}
                          className="p-2 text-slate-300 hover:text-red-600 hover:bg-red-100 rounded-xl transition-all" 
                          title="Editar Detalhes"
                        >
                          <Edit className="w-4 h-4" />
                        </button>
                        
                        {user.role === UserRole.ADM && (
                          <button 
                            onClick={() => confirm('Excluir este pedido permanentemente?') && onDelete(order.id)}
                            className="p-2 text-slate-300 hover:text-red-700 hover:bg-red-100 rounded-xl transition-all" 
                            title="Excluir"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {filteredOrders.length === 0 && (
            <div className="py-16 text-center space-y-4">
              <CheckCircle2 className="w-12 h-12 text-emerald-100 mx-auto" />
              <p className="text-slate-400 font-bold uppercase tracking-widest text-xs">Nenhum pedido pendente encontrado.</p>
            </div>
          )}
        </div>
      </div>
      </>
      )}

      {statusModalOrder && (
        <OrderStatusModal
          user={user}
          order={statusModalOrder}
          onClose={() => setStatusModalOrder(null)}
          onUpdate={onUpdate}
          onUpdateBoletos={onUpdateBoletos}
        />
      )}

      {isModalOpen && (
        <OrderForm 
          user={user}
          order={editingOrder} 
          onSave={(data) => {
            if (editingOrder) onUpdate({ ...editingOrder, ...data });
            else onAdd({ id: Math.random().toString(36).substr(2, 9), ...data });
            setIsModalOpen(false);
          }} 
          onCancel={() => setIsModalOpen(false)} 
        />
      )}

      {selectedOrderForItems && (
        <OrderItemsModal
          user={user}
          order={selectedOrderForItems}
          onClose={() => setSelectedOrderForItems(null)}
        />
      )}

      {isOrienteImportOpen && (
        <OrienteImportModal
          isOpen={isOrienteImportOpen}
          onClose={() => setIsOrienteImportOpen(false)}
          onOrderImported={() => {
            if (onRefresh) onRefresh();
          }}
        />
      )}
    </div>
  );
};
