import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { 
  Barcode, 
  Search, 
  ShoppingCart, 
  Trash2, 
  CreditCard, 
  Banknote, 
  QrCode, 
  BookOpen, 
  CheckCircle2, 
  Check,
  X, 
  Printer, 
  AlertCircle,
  Plus,
  Minus,
  RefreshCw,
  Clock,
  User,
  UserCheck,
  DollarSign,
  ShieldCheck,
  RotateCcw,
  History,
  Receipt,
  Tag,
  Lock,
  Zap,
  ArrowRight,
  ArrowLeft,
  AlertTriangle,
  FileText,
  Key,
  Sparkles,
  ChevronRight,
  Maximize2,
  Minimize2,
  LogOut,
  Database,
  Package,
  Wifi,
  WifiOff,
  Download,
  Copy,
  MonitorDown,
  Pause,
  Play,
  Link2,
  ChevronDown,
  SlidersHorizontal,
  Calendar,
  Filter,
  Eye,
  Truck,
  Store,
  MapPin,
  ThumbsDown,
  Pill,
  Stethoscope,
  Pencil,
  Landmark
} from 'lucide-react';
import { useToast } from '../ToastContext';
import { BelaFarmaLogo } from '../BelaFarmaLogo';
import { DanfeNfceModal } from './DanfeNfceModal';
import { FiscalSettingsModal } from './FiscalSettingsModal';
import { PromotionsManagementModal } from './PromotionsManagementModal';
import { CaderninhoModal } from './CaderninhoModal';
import { RegisterRejectionModal, RejectedProductsListModal } from './RejectedProductsModal';
import { ProductPosologyModal, PosologyProductRef } from './ProductPosologyModal';
import { OrderAssistantTab, AssistantDraftItem } from './OrderAssistantTab';
import { SymptomTriageTab } from './SymptomTriageTab';
import { DeliveryAnalyticsModal } from './DeliveryAnalyticsModal';
import { imprimirCupomVenda, imprimirDanfeNfce, imprimirComprovanteMovimentacaoCaixa, imprimirComprovanteOrcamento } from '../../utils/thermalPrinter';
import { ControlledRecipeModal, ControlledProductItem, ControlledRecipeData } from './ControlledRecipeModal';
import { useThermalPrintSpooler } from './useThermalPrintSpooler';
import { TIERED_PRICING_SEED } from './tieredPricingSeed';
import { PdvPedidosClaudioBanner, PedidoAtendimento, PENDING_CLAUDIO_PEDIDO_KEY } from './PdvPedidosClaudioBanner';

interface CartItem {
  code: string;
  barcode: string;
  name: string;
  unit_price: number;
  base_sale_price?: number;
  base_promo_price?: number;
  crediario_price?: number;
  promo_vista?: string;
  promo_convenio?: string;
  cash_unit_price?: number;
  is_crediario_price?: boolean;
  unit_cost: number;
  quantity: number;
  discount: number;
  total_price: number;
  recipe_type?: 'AMARELA' | 'AZUL' | 'BRANCA' | 'CREME' | null;
  recipe_label?: string | null;
  is_controlado?: boolean;
  registro_ms?: string;
  category?: string;
  generic?: boolean;
  is_unregistered?: boolean;
}

interface PaymentOption {
  method: 'DINHEIRO' | 'CARTAO_DEBITO' | 'CARTAO_CREDITO' | 'PIX' | 'PIX_DIRETO' | 'CREDIARIO';
  amount: number;
  change_amount?: number;
  card_brand?: string;
  installments?: number;
  due_date?: string;
}

interface ProductSearchResult {
  code: string;
  barcode: string;
  name: string;
  sale_price: number;
  promo_price: number;
  crediario_price?: number;
  promo_vista?: string;
  promo_convenio?: string;
  cost_price: number;
  stock_qty: number;
  curve?: string;
  vendas_30d?: number;
  vendas_10m?: number;
  category?: string;
  generic?: boolean;
  recipe_type?: 'AMARELA' | 'AZUL' | 'BRANCA' | 'CREME' | null;
  recipe_label?: string | null;
  is_controlado?: boolean;
  registro_ms?: string;
  tiered_rules?: any[];
  // Busca com equivalentes (Issue #49)
  med_class?: 'REFERENCIA' | 'GENERICO' | 'SIMILAR' | 'OUTRO';
  med_class_label?: string;
  principio_ativo?: string | null;
  match_type?: string;
}

function resolveProductUnitPrice(
  prod: {
    sale_price?: number;
    promo_price?: number;
    crediario_price?: number;
    promo_vista?: string;
    promo_convenio?: string;
  },
  paymentMethod: string
): { unitPrice: number; cashUnitPrice: number; isCrediarioRule: boolean } {
  const sale = Math.max(0, Number(prod.sale_price || 0));
  const promo = Math.max(0, Number(prod.promo_price || 0));
  const crediario = Math.max(0, Number(prod.crediario_price || 0));
  const promoVista = String(prod.promo_vista || '').toUpperCase() === 'S';
  const cashUnitPrice = promo > 0 ? promo : sale;

  if (paymentMethod === 'CREDIARIO') {
    if (crediario > 0) {
      return {
        unitPrice: crediario,
        cashUnitPrice,
        isCrediarioRule: Math.abs(crediario - cashUnitPrice) > 0.004,
      };
    }
    if (promo > 0 && promoVista) {
      return {
        unitPrice: sale,
        cashUnitPrice,
        isCrediarioRule: Math.abs(sale - cashUnitPrice) > 0.004,
      };
    }
  }

  return {
    unitPrice: cashUnitPrice,
    cashUnitPrice,
    isCrediarioRule: false,
  };
}

interface CustomerOption {
  id: string;
  name: string;
  phone: string;
  cpf?: string;
  card_id?: number;
  digifarma_cliente_id?: number | null;
  authorized_buyers?: string[];
}

interface TieredOfferModalState {
  isOpen: boolean;
  productCode: string;
  productBarcode?: string | null;
  productName: string;
  unitPrice: number;
  promoQuantity: number;
  packagePrice: number;
  unitEffectivePrice: number;
  savings: number;
  rule: any;
}

const normalizeProductCode = (val: any): string => {
  if (val === null || val === undefined) return '';
  return String(val).trim().replace(/\.0+$/, '');
};

const normalizeProductBarcode = (val: any): string => {
  if (val === null || val === undefined) return '';
  return String(val).trim().replace(/^0+/, '');
};

interface BelinhaPDVProps {
  currentUser?: any;
  onNavigate?: (view: any) => void;
  isStandaloneWindow?: boolean;
}

export const BelinhaPDV: React.FC<BelinhaPDVProps> = ({ currentUser, onNavigate, isStandaloneWindow = false }) => {
  const { addToast } = useToast();

  // Spooler de Impressão Térmica em Rede (qualquer computador da farmácia imprime na Bematech do Caixa)
  const { isPrinterStation, togglePrinterStation, testNetworkPrint } = useThermalPrintSpooler();

  // Relógio ao Vivo
  const [currentTime, setCurrentTime] = useState<Date>(new Date());
  useEffect(() => {
    const timer = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Controle de Tela Cheia (Browser Fullscreen API + Tauri Window)
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    try {
      const isTauriEnv = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
      if (isTauriEnv) {
        try {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          const win = getCurrentWindow();
          const currentFs = await win.isFullscreen();
          await win.setFullscreen(!currentFs);
          setIsFullscreen(!currentFs);
          return;
        } catch {}
      }
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
        setIsFullscreen(true);
      } else {
        await document.exitFullscreen();
        setIsFullscreen(false);
      }
    } catch {}
  }, []);

  const handleMinimizeWindow = useCallback(async () => {
    try {
      const isTauriEnv = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
      if (isTauriEnv) {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().minimize();
      }
    } catch {}
  }, []);

  // Identificação do Vendedor com Persistência Permanente no Terminal (não perde o vendedor)
  const [currentSeller, setCurrentSeller] = useState<{ id: string; name: string; role?: string; jobRole?: string } | null>(() => {
    try {
      const stored = typeof window !== 'undefined' ? localStorage.getItem('belinha_pdv_current_seller') : null;
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed && parsed.name) {
          return parsed;
        }
      }
    } catch (e) {
      console.warn('Erro ao restaurar vendedor salvo:', e);
    }

    if (currentUser && currentUser.name && currentUser.name !== 'Caixa') {
      return {
        id: currentUser.id,
        name: currentUser.name,
        role: currentUser.role,
        jobRole: currentUser.jobRole || 'Vendedor'
      };
    }
    return null;
  });

  const handleSetSeller = useCallback((seller: { id: string; name: string; role?: string; jobRole?: string } | null) => {
    setCurrentSeller(seller);
    try {
      if (seller) {
        localStorage.setItem('belinha_pdv_current_seller', JSON.stringify(seller));
      } else {
        localStorage.removeItem('belinha_pdv_current_seller');
      }
    } catch (e) {
      console.error('Erro ao persistir vendedor no terminal:', e);
    }
  }, []);

  const [isSellerModalOpen, setIsSellerModalOpen] = useState(false);
  const [sellerKeyInput, setSellerKeyInput] = useState('');
  const [isIdentifyingSeller, setIsIdentifyingSeller] = useState(false);
  const [isPendingCheckout, setIsPendingCheckout] = useState(false);
  const sellerKeyInputRef = useRef<HTMLInputElement>(null);

  // Blindagem de sessão expirada (JWT) no terminal de caixa
  const [isSessionExpired, setIsSessionExpired] = useState<boolean>(false);
  const pendingBarcodeAfterAuthRef = useRef<string | null>(null);
  const lastUnauthorizedToastRef = useRef<number>(0);
  const processBarcodeLookupRef = useRef<((rawInput: string) => Promise<void>) | null>(null);

  // Modal de Produto Não Cadastrado / Cadastro Expresso Provisório / Vínculo ao Digifarma
  const [isUnregisteredModalOpen, setIsUnregisteredModalOpen] = useState(false);
  const [unregisteredModalMode, setUnregisteredModalMode] = useState<'link' | 'express'>('link');
  const [unregisteredBarcode, setUnregisteredBarcode] = useState('');
  const [unregisteredName, setUnregisteredName] = useState('');
  const [unregisteredPrice, setUnregisteredPrice] = useState('');
  const [unregisteredCostPrice, setUnregisteredCostPrice] = useState('');
  const [unregisteredQuantity, setUnregisteredQuantity] = useState(1);
  const [unregisteredCategory, setUnregisteredCategory] = useState<'cosmetico' | 'acessorio' | 'medicamento'>('cosmetico');
  const [unregisteredNcm, setUnregisteredNcm] = useState('33049990');
  const [unregisteredCest, setUnregisteredCest] = useState('');
  const [unregisteredSyncDigifarma, setUnregisteredSyncDigifarma] = useState(true);
  const [isSavingUnregistered, setIsSavingUnregistered] = useState(false);
  const [showAdvancedFiscal, setShowAdvancedFiscal] = useState(false);
  const [linkSearchQuery, setLinkSearchQuery] = useState('');
  const [linkSearchResults, setLinkSearchResults] = useState<ProductSearchResult[]>([]);
  const [isLinkSearching, setIsLinkSearching] = useState(false);
  const [isLinkingBarcode, setIsLinkingBarcode] = useState(false);
  const unregisteredPriceInputRef = useRef<HTMLInputElement>(null);
  const [isMoreOptionsMenuOpen, setIsMoreOptionsMenuOpen] = useState(false);
  const [isStatusMenuOpen, setIsStatusMenuOpen] = useState(false);
  const moreOptionsMenuRef = useRef<HTMLDivElement>(null);
  const statusMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (moreOptionsMenuRef.current && !moreOptionsMenuRef.current.contains(e.target as Node)) {
        setIsMoreOptionsMenuOpen(false);
      }
      if (statusMenuRef.current && !statusMenuRef.current.contains(e.target as Node)) {
        setIsStatusMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);
  const unregisteredCostPriceInputRef = useRef<HTMLInputElement>(null);
  const unregisteredNameInputRef = useRef<HTMLInputElement>(null);
  const linkSearchInputRef = useRef<HTMLInputElement>(null);

  // Preços Escalonados por Quantidade (DESCONTO_ESCALONADO Digifarma)
  const [tieredRules, setTieredRules] = useState<any[]>(TIERED_PRICING_SEED);
  const [tieredOfferModal, setTieredOfferModal] = useState<TieredOfferModalState>({
    isOpen: false,
    productCode: '',
    productBarcode: null,
    productName: '',
    unitPrice: 0,
    promoQuantity: 0,
    packagePrice: 0,
    unitEffectivePrice: 0,
    savings: 0,
    rule: null
  });

  const fetchTieredRules = useCallback(async () => {
    try {
      const res = await fetch('/api/erp/pos/tiered-pricing');
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json.rules)) {
          setTieredRules(json.rules);
        }
      }
    } catch (e) {
      console.warn('Erro ao carregar regras de preço escalonado:', e);
    }
  }, []);

  useEffect(() => {
    fetchTieredRules();
  }, [fetchTieredRules]);

  // Estados do Carrinho
  const [cart, setCart] = useState<CartItem[]>([]);
  const [barcodeInput, setBarcodeInput] = useState('');
  const [discount, setDiscount] = useState<number>(0);
  const [discountPercent, setDiscountPercent] = useState<number>(0);
  const [isProcessing, setIsProcessing] = useState(false);

  // Autocomplete em tempo real ao digitar na barra principal
  const [autocompleteResults, setAutocompleteResults] = useState<ProductSearchResult[]>([]);
  const [isAutocompleteLoading, setIsAutocompleteLoading] = useState(false);
  const autocompleteDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const autocompleteSeqRef = useRef(0);
  const autocompleteAbortRef = useRef<AbortController | null>(null);
  const barcodeBlockRef = useRef<HTMLDivElement>(null);

  const closeAutocompleteDropdown = useCallback(() => {
    autocompleteSeqRef.current += 1;
    if (autocompleteDebounceRef.current) {
      clearTimeout(autocompleteDebounceRef.current);
      autocompleteDebounceRef.current = null;
    }
    if (autocompleteAbortRef.current) {
      autocompleteAbortRef.current.abort();
      autocompleteAbortRef.current = null;
    }
    setIsAutocompleteLoading(false);
    setAutocompleteResults([]);
  }, []);

  // Modal de Catálogo / Busca Avançada [F1]
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<ProductSearchResult[]>([]);
  const [isSearchingProducts, setIsSearchingProducts] = useState(false);

  // Busca com equivalentes Referência/Genérico/Similar (Issue #49):
  // motor local zero IA; IA só pelo botão manual quando o local não resolve.
  const [searchPrincipioAtivo, setSearchPrincipioAtivo] = useState<string | null>(null);
  const [searchCanDiscoverAi, setSearchCanDiscoverAi] = useState(false);
  const [searchHasSearched, setSearchHasSearched] = useState(false);
  const [searchFilter, setSearchFilter] = useState<'TODOS' | 'ESTOQUE' | 'REFERENCIA' | 'GENERICO' | 'SIMILAR'>('TODOS');
  const [markedShortages, setMarkedShortages] = useState<Record<string, boolean>>({});
  const [markingShortageKey, setMarkingShortageKey] = useState<string | null>(null);
  const [isDiscoveringAi, setIsDiscoveringAi] = useState(false);

  const filteredSearchResults = useMemo(() => {
    if (searchFilter === 'TODOS') return searchResults;
    if (searchFilter === 'ESTOQUE') return searchResults.filter(p => Number(p.stock_qty) > 0);
    return searchResults.filter(p => p.med_class === searchFilter);
  }, [searchResults, searchFilter]);

  // Modal única de desconto geral [F6] — valor em R$ é o modo padrão.
  const [isDiscountModalOpen, setIsDiscountModalOpen] = useState(false);
  const [discountInputVal, setDiscountInputVal] = useState('');
  const [discountInputType, setDiscountInputType] = useState<'PERCENT' | 'VALUE'>('VALUE');

  // Modal de Cliente / CPF Fidelidade [F3]
  const [isCustomerModalOpen, setIsCustomerModalOpen] = useState(false);

  // Modal de Confirmação para Limpar Cupom [F9]
  const [isClearCartModalOpen, setIsClearCartModalOpen] = useState(false);

  // Forma de Pagamento e Dados Financeiros
  const [selectedMethod, setSelectedMethod] = useState<'DINHEIRO' | 'CARTAO_DEBITO' | 'CARTAO_CREDITO' | 'PIX' | 'PIX_DIRETO' | 'CREDIARIO'>('DINHEIRO');
  const [isDeliverySale, setIsDeliverySale] = useState<boolean>(false);
  const [deliveryNeighborhood, setDeliveryNeighborhood] = useState<string>('');
  const [deliveryChannel, setDeliveryChannel] = useState<'WHATSAPP' | 'TELEFONE' | 'BALCAO' | 'IFOOD'>('WHATSAPP');
  const [topNeighborhoods, setTopNeighborhoods] = useState<string[]>([
    'Ipiranga',
    'Santa Luzia',
    'São Mateus',
    'Cascatinha',
    'Teixeiras',
    'Santa Efigênia',
    'Jardim Gaúcho',
    'Centro'
  ]);
  const [allNeighborhoods, setAllNeighborhoods] = useState<string[]>([
    'Ipiranga', 'Santa Luzia', 'São Mateus', 'Cascatinha', 'Teixeiras', 'Santa Efigênia',
    'Jardim Gaúcho', 'Sagrado Coração', 'Bom Pastor', 'Centro', 'Bela Aurora', 'Alto dos Passos',
    'Estrela Sul', 'Graminha', 'Vila Ideal', 'Olavo Costa', 'Cruzeiro do Sul', 'São Geraldo'
  ]);
  const [showNeighborhoodSuggestions, setShowNeighborhoodSuggestions] = useState<boolean>(false);
  const [isDeliveryAnalyticsOpen, setIsDeliveryAnalyticsOpen] = useState<boolean>(false);
  const deliveryNeighborhoodInputRef = useRef<HTMLInputElement>(null);

  const fetchDeliveryNeighborhoods = useCallback(async () => {
    try {
      const res = await fetch('/api/erp/sales/delivery-neighborhoods?limit=8');
      if (res.ok) {
        const json = await res.json();
        if (json.success) {
          if (Array.isArray(json.topNeighborhoods) && json.topNeighborhoods.length > 0) {
            setTopNeighborhoods(json.topNeighborhoods);
          }
          if (Array.isArray(json.allNeighborhoods) && json.allNeighborhoods.length > 0) {
            setAllNeighborhoods(json.allNeighborhoods);
          }
        }
      }
    } catch (_) {}
  }, []);

  useEffect(() => {
    fetchDeliveryNeighborhoods();
  }, [fetchDeliveryNeighborhoods]);

  const filteredNeighborhoodSuggestions = useMemo(() => {
    const q = deliveryNeighborhood
      .trim()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase();
    if (!q) return allNeighborhoods.slice(0, 8);
    return allNeighborhoods
      .filter(n => n.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().includes(q))
      .slice(0, 8);
  }, [allNeighborhoods, deliveryNeighborhood]);
  const [cashReceived, setCashReceived] = useState<string>('');
  const [cardBrand, setCardBrand] = useState('MASTERCARD');
  const [installments, setInstallments] = useState<number>(1);

  // Cliente & Fidelidade
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerOption | null>(null);
  const [customersList, setCustomersList] = useState<CustomerOption[]>([]);
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerCpf, setCustomerCpf] = useState<string>('');
  const [customerNameInput, setCustomerNameInput] = useState<string>('');
  const [crediarioBuyerName, setCrediarioBuyerName] = useState<string>('');
  const [customerPoints, setCustomerPoints] = useState<number>(380);
  const [convenioNome, setConvenioNome] = useState<string>('Farmácia Popular / BelaFarma Club');

  // Identificação do cliente ativa
  const isCustomerIdentified = Boolean(selectedCustomer || customerCpf.trim() || customerNameInput.trim());

  // Cupom Concluído e Fiscal
  const [completedSale, setCompletedSale] = useState<any | null>(null);
  const completedSaleTimeRef = useRef<number>(0);
  const [saleModalCountdown, setSaleModalCountdown] = useState<number>(15);
  const [isCountdownPaused, setIsCountdownPaused] = useState<boolean>(false);
  const [pendingExpressCount, setPendingExpressCount] = useState<number>(0);
  const [emitNfce, setEmitNfce] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('belaped_emit_nfce_default');
      return saved !== null ? saved === 'true' : true; // Padrão ATIVADO
    } catch {
      return true;
    }
  });

  const toggleEmitNfce = (checked: boolean) => {
    setEmitNfce(checked);
    try {
      localStorage.setItem('belaped_emit_nfce_default', checked ? 'true' : 'false');
    } catch {}
  };

  const [activeDanfeModal, setActiveDanfeModal] = useState<any | null>(null);
  const [completedSaleFiscalStatus, setCompletedSaleFiscalStatus] = useState<any | null>(null);
  const [isFiscalSettingsOpen, setIsFiscalSettingsOpen] = useState<boolean>(false);
  const [autoPrintCupom, setAutoPrintCupom] = useState<boolean>(() => {
    try {
      return localStorage.getItem('belaped_auto_print') === 'true';
    } catch {
      return false;
    }
  });

  const toggleAutoPrint = (checked: boolean) => {
    setAutoPrintCupom(checked);
    try {
      localStorage.setItem('belaped_auto_print', checked ? 'true' : 'false');
    } catch {}
  };

  // Modo Sem Internet / Contingência Offline Instantânea
  const [isOfflineMode, setIsOfflineMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('belinha_pdv_offline_mode') === 'true';
    } catch {
      return false;
    }
  });

  const toggleOfflineMode = useCallback((val: boolean) => {
    setIsOfflineMode(val);
    try {
      localStorage.setItem('belinha_pdv_offline_mode', val ? 'true' : 'false');
    } catch {}
    if (val) {
      addToast('⚡ Modo Sem Internet ATIVADO! Vendas sairão instantaneamente em Contingência Offline com QR-Code.', 'warning', 4500);
    } else {
      addToast('🌐 Modo Normal (Online) ativado! NFC-e será enviada diretamente à SEFAZ.', 'success', 3000);
    }
  }, [addToast]);

  // Listener nativo de status de rede do navegador
  useEffect(() => {
    const handleOffline = () => {
      addToast('⚡ Queda de conexão com a Internet! O PDV continua funcionando 100% no servidor local e em Contingência.', 'warning', 6000);
    };
    const handleOnline = () => {
      addToast('🌐 Conexão com a Internet restabelecida!', 'success', 3500);
    };
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [addToast]);

  // Modal de Histórico e Cancelamento Rápido no PDV [F9]
  const [isRecentSalesOpen, setIsRecentSalesOpen] = useState<boolean>(false);
  const [recentSales, setRecentSales] = useState<any[]>([]);
  const [isLoadingRecent, setIsLoadingRecent] = useState<boolean>(false);
  const [saleToCancel, setSaleToCancel] = useState<any | null>(null);
  const [cancelReason, setCancelReason] = useState<string>('');
  const [isCancelling, setIsCancelling] = useState<boolean>(false);
  const [isEmittingFiscal, setIsEmittingFiscal] = useState<boolean>(false);

  // Filtros avançados para listagem de vendas por período [F9]
  const getTodayDateStr = () => {
    const d = new Date();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const [salesStartDate, setSalesStartDate] = useState<string>(getTodayDateStr);
  const [salesEndDate, setSalesEndDate] = useState<string>(getTodayDateStr);
  const [salesStatusFilter, setSalesStatusFilter] = useState<string>('TODOS');
  const [salesPaymentFilter, setSalesPaymentFilter] = useState<string>('TODOS');
  const [salesDeliveryFilter, setSalesDeliveryFilter] = useState<'TODOS' | 'ENTREGA' | 'LOCAL'>('TODOS');
  const [salesSearchQuery, setSalesSearchQuery] = useState<string>('');
  const [salesPeriodPreset, setSalesPeriodPreset] = useState<'HOJE' | 'ONTEM' | '7DIAS' | 'MES' | 'CUSTOM'>('HOJE');

  // Inspeção de Itens da Venda e Exclusão Individual (Padrão Digifarma)
  const [inspectedSaleDetail, setInspectedSaleDetail] = useState<any | null>(null);
  const [isLoadingInspectedDetail, setIsLoadingInspectedDetail] = useState<boolean>(false);
  const [isEditingSaleDelivery, setIsEditingSaleDelivery] = useState<boolean>(false);
  const [editSaleIsDelivery, setEditSaleIsDelivery] = useState<boolean>(false);
  const [editSaleNeighborhood, setEditSaleNeighborhood] = useState<string>('');
  const [editSaleChannel, setEditSaleChannel] = useState<string>('WHATSAPP');
  const [isSavingSaleDelivery, setIsSavingSaleDelivery] = useState<boolean>(false);
  const [itemToCancelInPdv, setItemToCancelInPdv] = useState<{ saleId: string; item: any } | null>(null);
  const [itemCancelReasonInPdv, setItemCancelReasonInPdv] = useState<string>('Devolução / Desistência no Balcão');
  const [isCancellingItemInPdv, setIsCancellingItemInPdv] = useState<boolean>(false);

  // Central de Promoções e Validade
  const [isPromotionsModalOpen, setIsPromotionsModalOpen] = useState<boolean>(false);
  const [priceEditTarget, setPriceEditTarget] = useState<{
    code: string;
    barcode: string;
    name: string;
    sale_price: number;
    promo_price: number;
  } | null>(null);
  const [priceEditSaleInput, setPriceEditSaleInput] = useState('');
  const [priceEditPromoInput, setPriceEditPromoInput] = useState('');
  const [isSavingPriceEdit, setIsSavingPriceEdit] = useState(false);

  // Modal de Instalação do Executável do PDV na Área de Trabalho
  const [isInstallAppModalOpen, setIsInstallAppModalOpen] = useState<boolean>(false);
  const [isCopiedInstallerCmd, setIsCopiedInstallerCmd] = useState<boolean>(false);
  const [isSyncingCatalog, setIsSyncingCatalog] = useState<boolean>(false);

  // Sincronização sob demanda com o banco Firebird do Digifarma
  const handleSyncDigifarmaCatalog = async () => {
    if (isSyncingCatalog) return;
    setIsSyncingCatalog(true);
    addToast('🔄 Sincronizando catálogo e preços com o Digifarma...', 'info', 4000);
    try {
      const res = await fetch('/api/erp/products/sync-digifarma', { method: 'POST' });
      const data = await res.json();
      if (data && data.success) {
        addToast(`✅ ${data.productsMigrated || 'Catálogo'} produtos e preços atualizados do Digifarma!`, 'success', 5000);
      } else {
        addToast(`Aviso: ${data?.error || 'Não foi possível contatar o Digifarma'}`, 'warning', 5000);
      }
    } catch (e: any) {
      addToast('Erro ao sincronizar com Digifarma: ' + (e?.message || 'Falha de rede'), 'error', 5000);
    } finally {
      setIsSyncingCatalog(false);
      focusBarcodeInput();
    }
  };

  // Movimentações de Caixa (Sangria e Suprimento) [F4]
  const [isCashMovementModalOpen, setIsCashMovementModalOpen] = useState<boolean>(false);
  const [movementType, setMovementType] = useState<'SANGRIA' | 'SUPRIMENTO'>('SANGRIA');
  const [movementAmount, setMovementAmount] = useState<string>('');
  const [movementReason, setMovementReason] = useState<string>('');
  const [isSavingMovement, setIsSavingMovement] = useState<boolean>(false);
  const [recentMovements, setRecentMovements] = useState<any[]>([]);

  // Pré-Vendas e Orçamentos do Balcão [F9]
  const [isPreSaleModalOpen, setIsPreSaleModalOpen] = useState<boolean>(false);
  const [preSalesList, setPreSalesList] = useState<any[]>([]);
  const [isLoadingPreSales, setIsLoadingPreSales] = useState<boolean>(false);

  // Caderninho do PDV (pequenas anotações fora da venda do dia até o pagamento)
  const [isCaderninhoModalOpen, setIsCaderninhoModalOpen] = useState<boolean>(false);
  const [caderninhoSummary, setCaderninhoSummary] = useState<{
    openPeopleCount: number;
    openEntriesCount: number;
    overduePeopleCount: number;
    overdueEntriesCount: number;
    totalOpenAmount: number;
  }>({
    openPeopleCount: 0,
    openEntriesCount: 0,
    overduePeopleCount: 0,
    overdueEntriesCount: 0,
    totalOpenAmount: 0
  });

  // Produtos Recusados no PDV (análise de preço fora de mercado)
  const [rejectTargetItem, setRejectTargetItem] = useState<{ item: CartItem; index: number } | null>(null);
  const [isRejectedListOpen, setIsRejectedListOpen] = useState<boolean>(false);
  const [rejectedPendingCount, setRejectedPendingCount] = useState<number>(0);

  // Guia principal do terminal: PDV (Caixa) vs Assistente de Pedido vs Indicação por Sintomas
  const [activePdvTab, setActivePdvTab] = useState<'PDV' | 'ASSISTENTE' | 'TRIAGEM'>('PDV');

  // Guia Farmacêutico & Posologia (IA gradual + cache SQLite)
  const [isPosologyModalOpen, setIsPosologyModalOpen] = useState<boolean>(false);
  const [posologyTarget, setPosologyTarget] = useState<PosologyProductRef | null>(null);
  const [posologyStatusMap, setPosologyStatusMap] = useState<Record<string, 'READY' | 'NON_MED' | 'LOADING'>>({});

  const triggerPosologyPrefetch = useCallback((code: string, barcode: string, name: string) => {
    const cleanCode = String(code || '').trim().replace(/\.0+$/, '');
    if (!cleanCode || cleanCode.startsWith('AVULSO')) return;

    fetch('/api/erp/posology/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        product_code: cleanCode,
        barcode: barcode || '',
        product_name: name || '',
        wait: false
      })
    })
      .then(res => (res.ok ? res.json() : null))
      .then(json => {
        if (!json?.success) return;
        if (json.status === 'CACHED' && json.data) {
          setPosologyStatusMap(prev => ({
            ...prev,
            [cleanCode]: json.data.is_medication ? 'READY' : 'NON_MED'
          }));
        } else if (json.status === 'QUEUED') {
          setPosologyStatusMap(prev => ({ ...prev, [cleanCode]: 'LOADING' }));
        }
      })
      .catch(() => {});
  }, []);

  const openPosologyModal = useCallback((target: PosologyProductRef | null) => {
    setPosologyTarget(target);
    setIsPosologyModalOpen(true);
  }, []);

  // Status de Crediário e Limite do Cliente
  const [customerCreditInfo, setCustomerCreditInfo] = useState<any | null>(null);

  // Controle Sanitário & Receitas Retidas (SNGPC)
  const [isControlledRecipeOpen, setIsControlledRecipeOpen] = useState<boolean>(false);
  const [controlledRecipesData, setControlledRecipesData] = useState<ControlledRecipeData[] | null>(null);
  const [isFinishingSale, setIsFinishingSale] = useState<boolean>(false);
  const [activeControlledItem, setActiveControlledItem] = useState<ControlledProductItem | null>(null);

  // Itens controlados no carrinho
  const controlledItemsInCart = useMemo<ControlledProductItem[]>(() => {
    return cart
      .filter(it => it.is_controlado || it.recipe_type)
      .map(it => ({
        code: it.code,
        barcode: it.barcode,
        name: it.name,
        quantity: it.quantity,
        unit_price: it.unit_price,
        recipe_type: (it.recipe_type || 'BRANCA') as 'AMARELA' | 'AZUL' | 'BRANCA' | 'CREME',
        recipe_label: it.recipe_label || 'Receita de Controle Especial',
        registro_ms: it.registro_ms || ''
      }));
  }, [cart]);

  // Tema visual dominante no PDV baseado na receita mais restrita
  const dominantRecipe = useMemo(() => {
    if (controlledItemsInCart.length === 0) return null;
    if (controlledItemsInCart.some(it => it.recipe_type === 'AMARELA')) {
      return {
        type: 'AMARELA' as const,
        label: 'Receita Amarela (Notificação A)',
        badge: 'bg-amber-400 text-amber-950 font-black border border-amber-500 shadow-sm',
        banner: 'bg-amber-400 text-amber-950 border-amber-500 shadow-md',
        border: 'border-amber-400 dark:border-amber-500 ring-2 ring-amber-400/40'
      };
    }
    if (controlledItemsInCart.some(it => it.recipe_type === 'AZUL')) {
      return {
        type: 'AZUL' as const,
        label: 'Receita Azul (Notificação B)',
        badge: 'bg-blue-600 text-white font-black border border-blue-700 shadow-sm',
        banner: 'bg-blue-600 text-white border-blue-700 shadow-md',
        border: 'border-blue-500 dark:border-blue-600 ring-2 ring-blue-500/40'
      };
    }
    if (controlledItemsInCart.some(it => it.recipe_type === 'CREME')) {
      return {
        type: 'CREME' as const,
        label: 'Receita Antimicrobiano (Creme / RDC 20)',
        badge: 'bg-amber-100 text-amber-950 font-black border border-amber-300 shadow-sm',
        banner: 'bg-amber-100 text-amber-950 border-amber-300 shadow-md',
        border: 'border-amber-300 dark:border-amber-500 ring-2 ring-amber-300/40'
      };
    }
    return {
      type: 'BRANCA' as const,
      label: 'Receita Controle Especial (2 Vias)',
      badge: 'bg-slate-700 text-white font-black border border-slate-800 shadow-sm',
      banner: 'bg-slate-700 text-white border-slate-800 shadow-md',
      border: 'border-slate-500 dark:border-slate-600 ring-2 ring-slate-500/40'
    };
  }, [controlledItemsInCart]);

  // Helper para buscar regra de desconto escalonado de um produto (normalizando code e barcode)
  const findTieredRuleForProduct = useCallback((code?: string | number | null, barcode?: string | null, productRules?: any[]) => {
    const rulesList = [
      ...(productRules || []),
      ...(tieredRules || []),
      ...TIERED_PRICING_SEED
    ];
    if (rulesList.length === 0) return null;
    const normCode = normalizeProductCode(code);
    const normBarcode = normalizeProductBarcode(barcode);

    const matches = rulesList.filter(r => {
      if (!r) return false;
      const rCode = normalizeProductCode(r.product_id);
      const rBarcode = normalizeProductBarcode(r.barcode);

      const matchByCode = Boolean(normCode && rCode && (normCode === rCode || parseInt(normCode, 10) === parseInt(rCode, 10)));
      const matchByBarcode = Boolean(normBarcode && rBarcode && normBarcode === rBarcode);
      return matchByCode || matchByBarcode;
    });

    if (matches.length === 0) return null;

    // Prioriza regras de varejo de balcão (quantidade entre 2 e 12 unidades)
    // Exemplo: Oferecer "Leve 3 por R$ 15" e NUNCA fardo de atacado de 60 caixas!
    const retailMatches = matches.filter(r => r.quantity >= 2 && r.quantity <= 12);
    if (retailMatches.length > 0) {
      retailMatches.sort((a, b) => a.quantity - b.quantity);
      return retailMatches[0];
    }

    matches.sort((a, b) => a.quantity - b.quantity);
    return matches[0];
  }, [tieredRules]);

  // Helper para calcular desconto escalonado (faixa por quantidade)
  const getTieredDiscount = useCallback((it: CartItem) => {
    if (!it || it.quantity <= 1) return null;
    if (
      selectedMethod === 'CREDIARIO' &&
      (it.is_crediario_price || (it.crediario_price || 0) > 0 || String(it.promo_vista || '').toUpperCase() === 'S')
    ) {
      return null;
    }
    const rulesList = [
      ...(tieredRules || []),
      ...TIERED_PRICING_SEED
    ];
    if (rulesList.length === 0) return null;
    const normCode = normalizeProductCode(it.code);
    const normBarcode = normalizeProductBarcode(it.barcode);
    const qtdItem = it.quantity;

    const matches = rulesList.filter(r => {
      if (!r) return false;
      const rCode = normalizeProductCode(r.product_id);
      const rBarcode = normalizeProductBarcode(r.barcode);

      const matchByCode = Boolean(normCode && rCode && (normCode === rCode || parseInt(normCode, 10) === parseInt(rCode, 10)));
      const matchByBarcode = Boolean(normBarcode && rBarcode && normBarcode === rBarcode);
      return matchByCode || matchByBarcode;
    });

    if (matches.length === 0) return null;
    matches.sort((a, b) => b.quantity - a.quantity);
    const applicable = matches.find(r => qtdItem >= r.quantity);
    if (!applicable) return null;

    const fullPacks = Math.floor(qtdItem / applicable.quantity);
    const remainder = qtdItem % applicable.quantity;
    const promoTotal = (fullPacks * applicable.package_price) + (remainder * it.unit_price);
    const normalTotal = it.unit_price * qtdItem;
    const savings = Math.max(0, normalTotal - promoTotal);

    if (savings <= 0.009) return null;

    return {
      rule: applicable,
      promoTotal: Math.round(promoTotal * 100) / 100,
      savings: Math.round(savings * 100) / 100,
      label: `${applicable.quantity} un por R$ ${applicable.package_price.toFixed(2)}`
    };
  }, [tieredRules, selectedMethod]);

  // Aplicação da oferta escalonada a partir da modal instantânea
  const handleConfirmTieredOffer = useCallback(() => {
    setTieredOfferModal(prev => {
      if (!prev.isOpen) return prev;
      const targetCode = prev.productCode;
      const targetQty = prev.promoQuantity;
      const offerInfo = { ...prev };

      setCart(cartPrev => {
        return cartPrev.map(item => {
          if (normalizeProductCode(item.code) === normalizeProductCode(targetCode)) {
            const itemDisc = item.discount || 0;
            return {
              ...item,
              quantity: targetQty,
              total_price: Math.round(targetQty * (item.unit_price - itemDisc) * 100) / 100
            };
          }
          return item;
        });
      });

      addToast(`🎉 Promoção Aplicada! Leve ${offerInfo.promoQuantity} por R$ ${offerInfo.packagePrice.toFixed(2)} (Economia de R$ ${offerInfo.savings.toFixed(2)})`, 'success', 3500);
      return { ...prev, isOpen: false };
    });
    setTimeout(() => barcodeInputRef.current?.focus(), 80);
  }, [addToast]);

  // Dispensar modal de oferta escalonada
  const handleDismissTieredOffer = useCallback(() => {
    setTieredOfferModal(prev => ({ ...prev, isOpen: false }));
    setTimeout(() => barcodeInputRef.current?.focus(), 80);
  }, []);

  // Atalho para aplicar oferta diretamente da linha do carrinho
  const handleApplyTieredOffer = useCallback((code: string, targetQty: number, packagePrice: number) => {
    setCart(prev => {
      return prev.map(item => {
        if (normalizeProductCode(item.code) === normalizeProductCode(code)) {
          const itemDisc = item.discount || 0;
          return {
            ...item,
            quantity: targetQty,
            total_price: Math.round(targetQty * (item.unit_price - itemDisc) * 100) / 100
          };
        }
        return item;
      });
    });
    addToast(`🎉 Promoção ativada: ${targetQty} un no cupom por R$ ${packagePrice.toFixed(2)}!`, 'success', 2500);
    setTimeout(() => barcodeInputRef.current?.focus(), 80);
  }, [addToast]);

  // Economia total de preços escalonados no carrinho
  const tieredSavingsTotal = useMemo(() => {
    return cart.reduce((acc, it) => {
      const td = getTieredDiscount(it);
      return acc + (td ? td.savings : 0);
    }, 0);
  }, [cart, getTieredDiscount]);

  // Totais calculados
  const subtotal = useMemo(() => cart.reduce((acc, it) => acc + (it.unit_price * it.quantity), 0), [cart]);
  const itemDiscounts = useMemo(() => cart.reduce((acc, it) => acc + ((it.discount || 0) * it.quantity), 0), [cart]);
  const generalDiscountAmount = useMemo(() => {
    if (discountPercent > 0) {
      return Math.round((subtotal - itemDiscounts) * (discountPercent / 100) * 100) / 100;
    }
    return discount;
  }, [subtotal, itemDiscounts, discountPercent, discount]);

  const totalDiscount = useMemo(() => itemDiscounts + generalDiscountAmount + tieredSavingsTotal, [itemDiscounts, generalDiscountAmount, tieredSavingsTotal]);
  const totalFinal = useMemo(() => Math.max(0, Math.round((subtotal - totalDiscount) * 100) / 100), [subtotal, totalDiscount]);
  const totalQuantity = useMemo(() => cart.reduce((acc, it) => acc + it.quantity, 0), [cart]);
  const totalVolume = totalQuantity;
  const totalVolumes = totalQuantity;

  // Cálculo de Margem e Desconto Seguro Anti-Prejuízo (Piso: Custo + 10%)
  const safeDiscountSummary = useMemo(() => {
    let totalCost = 0;
    let totalSafeFloor = 0;
    let maxSafeDiscount = 0;

    cart.forEach(it => {
      const cost = it.unit_cost || 0;
      const qtd = it.quantity || 1;
      totalCost += cost * qtd;

      if (cost > 0) {
        const floor = cost * 1.10; // Custo + 10%
        totalSafeFloor += floor * qtd;
        const itemMargin = Math.max(0, it.unit_price - floor);
        maxSafeDiscount += itemMargin * qtd;
      } else {
        totalSafeFloor += it.unit_price * qtd;
      }
    });

    maxSafeDiscount = Math.max(0, Math.round(maxSafeDiscount * 100) / 100);

    return {
      totalCost: Math.round(totalCost * 100) / 100,
      totalSafeFloor: Math.round(totalSafeFloor * 100) / 100,
      maxSafeDiscount,
      hasMargin: maxSafeDiscount > 0
    };
  }, [cart]);

  // Helper para obter margem segura de um item individual
  const getSafeItemDiscount = useCallback((it: CartItem) => {
    const cost = it.unit_cost || 0;
    if (cost <= 0) {
      return { safeUnitDiscount: 0, safeTotalDiscount: 0, cost: 0, floorPrice: it.unit_price };
    }
    const floorPrice = Math.round(cost * 1.10 * 100) / 100;
    const safeUnitDiscount = Math.max(0, Math.round((it.unit_price - floorPrice) * 100) / 100);
    const safeTotalDiscount = Math.round(safeUnitDiscount * it.quantity * 100) / 100;
    return { safeUnitDiscount, safeTotalDiscount, cost, floorPrice };
  }, []);

  // Aplicação segura de desconto individual em um item do carrinho
  const handleApplyItemSafeDiscount = useCallback((index: number, ratio: number = 1.0) => {
    setCart(prev => {
      const copy = [...prev];
      if (!copy[index]) return prev;
      const it = copy[index];
      const safeInfo = getSafeItemDiscount(it);
      const discUnit = Math.round(safeInfo.safeUnitDiscount * ratio * 100) / 100;
      copy[index] = {
        ...it,
        discount: discUnit,
        total_price: Math.round(it.quantity * (it.unit_price - discUnit) * 100) / 100
      };
      return copy;
    });
  }, [getSafeItemDiscount]);

  // Troco em dinheiro
  const isCashValueEntered = cashReceived.trim() !== '';
  const cashNum = isCashValueEntered ? (parseFloat(cashReceived.replace(',', '.')) || 0) : totalFinal;
  const cashChange = selectedMethod === 'DINHEIRO' && isCashValueEntered ? Math.max(0, cashNum - totalFinal) : 0;

  // Refs de Foco
  const barcodeInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Abertura rápida do modal de identificação de vendedor
  const handleOpenSellerModal = useCallback(() => {
    setSellerKeyInput('');
    setIsSellerModalOpen(true);
    setTimeout(() => sellerKeyInputRef.current?.focus(), 80);
  }, []);

  // Tratamento seguro quando o token JWT do terminal expira (401)
  const handleSessionExpired = useCallback((pendingCode?: string) => {
    if (pendingCode && !pendingBarcodeAfterAuthRef.current) {
      pendingBarcodeAfterAuthRef.current = pendingCode;
    }
    setIsSessionExpired(true);
    setSellerKeyInput('');
    setIsSellerModalOpen(true);
    setTimeout(() => sellerKeyInputRef.current?.focus(), 80);

    const now = Date.now();
    if (now - lastUnauthorizedToastRef.current > 4000) {
      lastUnauthorizedToastRef.current = now;
      addToast(
        '🔒 Sessão do caixa expirada. Digite sua chave de acesso para reativar a leitura de produtos (seu carrinho está preservado).',
        'warning',
        5500
      );
    }
  }, [addToast]);

  // Foco automático no input de bipagem
  const focusBarcodeInput = useCallback(() => {
    if (!isSearchOpen && !isSellerModalOpen && !isUnregisteredModalOpen && !isControlledRecipeOpen && !isPosologyModalOpen && !isDiscountModalOpen && !isCustomerModalOpen && !isRecentSalesOpen && !isClearCartModalOpen && !isCaderninhoModalOpen && !isRejectedListOpen && !rejectTargetItem && !completedSale && !tieredOfferModal.isOpen && !priceEditTarget) {
      setTimeout(() => barcodeInputRef.current?.focus(), 50);
    }
  }, [isSearchOpen, isSellerModalOpen, isUnregisteredModalOpen, isControlledRecipeOpen, isPosologyModalOpen, isDiscountModalOpen, isCustomerModalOpen, isRecentSalesOpen, isClearCartModalOpen, isCaderninhoModalOpen, isRejectedListOpen, rejectTargetItem, completedSale, tieredOfferModal.isOpen, priceEditTarget]);

  // Desconto geral unificado: o valor digitado substitui o desconto geral atual,
  // sem apagar descontos de item/convênio nem a economia escalonada.
  const totalBeforeGeneralDiscount = useMemo(
    () => Math.max(0, Math.round((subtotal - itemDiscounts - tieredSavingsTotal) * 100) / 100),
    [subtotal, itemDiscounts, tieredSavingsTotal]
  );

  const parseDiscountInput = useCallback((rawValue: string) => {
    const normalized = rawValue.trim().replace(/\s/g, '');
    const decimalValue = normalized.includes(',')
      ? normalized.replace(/\./g, '').replace(',', '.')
      : normalized;
    const parsed = Number.parseFloat(decimalValue);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  }, []);

  const discountInputNumber = parseDiscountInput(discountInputVal);
  const requestedGeneralDiscount = discountInputType === 'PERCENT'
    ? Math.round(Math.max(0, subtotal - itemDiscounts) * (discountInputNumber / 100) * 100) / 100
    : Math.round(discountInputNumber * 100) / 100;
  const discountPreviewTotal = Math.max(
    0,
    Math.round((totalBeforeGeneralDiscount - requestedGeneralDiscount) * 100) / 100
  );
  const discountExceedsSafeLimit = requestedGeneralDiscount > safeDiscountSummary.maxSafeDiscount + 0.0001;

  const formatDiscountInput = useCallback(
    (value: number) => value.toFixed(2).replace('.', ','),
    []
  );

  const handleOpenDiscountModal = useCallback(() => {
    setDiscountInputType('VALUE');
    setDiscountInputVal(generalDiscountAmount > 0 ? formatDiscountInput(generalDiscountAmount) : '');
    setIsDiscountModalOpen(true);
  }, [formatDiscountInput, generalDiscountAmount]);

  const handleCloseDiscountModal = useCallback(() => {
    setIsDiscountModalOpen(false);
    setTimeout(() => barcodeInputRef.current?.focus(), 50);
  }, []);

  const handleDiscountInputTypeChange = useCallback((nextType: 'PERCENT' | 'VALUE') => {
    if (nextType === discountInputType) return;

    if (nextType === 'PERCENT') {
      const percentBase = Math.max(0, subtotal - itemDiscounts);
      const equivalentPercent = percentBase > 0
        ? Math.round((requestedGeneralDiscount / percentBase) * 10000) / 100
        : 0;
      setDiscountInputVal(equivalentPercent > 0 ? formatDiscountInput(equivalentPercent) : '');
    } else {
      setDiscountInputVal(requestedGeneralDiscount > 0 ? formatDiscountInput(requestedGeneralDiscount) : '');
    }
    setDiscountInputType(nextType);
  }, [discountInputType, formatDiscountInput, itemDiscounts, requestedGeneralDiscount, subtotal]);

  const handleApplyGeneralDiscount = useCallback(() => {
    if (discountExceedsSafeLimit) {
      addToast(
        `⛔ Desconto bloqueado! R$ ${requestedGeneralDiscount.toFixed(2)} excede o limite seguro de R$ ${safeDiscountSummary.maxSafeDiscount.toFixed(2)} (custo + 10%).`,
        'warning',
        6000
      );
      return;
    }

    if (discountInputType === 'PERCENT') {
      setDiscountPercent(discountInputNumber);
      setDiscount(0);
    } else {
      setDiscount(requestedGeneralDiscount);
      setDiscountPercent(0);
    }
    handleCloseDiscountModal();
    addToast(
      requestedGeneralDiscount > 0
        ? `Desconto de R$ ${requestedGeneralDiscount.toFixed(2)} aplicado! Novo total: R$ ${discountPreviewTotal.toFixed(2)}.`
        : 'Desconto geral zerado.',
      requestedGeneralDiscount > 0 ? 'success' : 'info',
      3000
    );
  }, [
    addToast,
    discountExceedsSafeLimit,
    discountInputNumber,
    discountInputType,
    discountPreviewTotal,
    handleCloseDiscountModal,
    requestedGeneralDiscount,
    safeDiscountSummary.maxSafeDiscount
  ]);

  const handleClearGeneralDiscount = useCallback(() => {
    setDiscount(0);
    setDiscountPercent(0);
    setDiscountInputVal('');
    handleCloseDiscountModal();
    addToast('Desconto geral zerado.', 'info', 2500);
  }, [addToast, handleCloseDiscountModal]);

  const handleCloseCaderninho = useCallback(() => {
    setIsCaderninhoModalOpen(false);
    setTimeout(() => barcodeInputRef.current?.focus(), 50);
  }, []);

  const handleCaderninhoSummaryUpdated = useCallback((summary: any) => {
    if (summary) setCaderninhoSummary(summary);
  }, []);

  const handleCaderninhoEntryCreated = useCallback((summary: any) => {
    if (summary) setCaderninhoSummary(summary);
    setCart([]);
    setDiscount(0);
    setDiscountPercent(0);
    setSelectedCustomer(null);
    setCustomerCpf('');
    setCustomerNameInput('');
    setCustomerCreditInfo(null);
  }, []);

  const handleCloseRegisterRejection = useCallback(() => {
    setRejectTargetItem(null);
    setTimeout(() => barcodeInputRef.current?.focus(), 50);
  }, []);

  const handleRejectionConfirmed = useCallback((indexToRemove: number | null, summary: any) => {
    if (typeof indexToRemove === 'number' && indexToRemove >= 0) {
      setCart(prev => prev.filter((_, idx) => idx !== indexToRemove));
    }
    if (summary && typeof summary.pendentes === 'number') {
      setRejectedPendingCount(summary.pendentes);
    }
    setRejectTargetItem(null);
    setTimeout(() => barcodeInputRef.current?.focus(), 50);
  }, []);

  const handleCloseRejectedList = useCallback(() => {
    setIsRejectedListOpen(false);
    setTimeout(() => barcodeInputRef.current?.focus(), 50);
  }, []);

  const handleRejectedSummaryChanged = useCallback((summary: any) => {
    if (summary && typeof summary.pendentes === 'number') {
      setRejectedPendingCount(summary.pendentes);
    }
  }, []);

  // Foco inicial ao abrir o PDV (ou solicitação única do vendedor se não definido)
  const hasPromptedInitialSellerRef = useRef(false);
  useEffect(() => {
    if (!currentSeller && !hasPromptedInitialSellerRef.current) {
      hasPromptedInitialSellerRef.current = true;
      handleOpenSellerModal();
    } else if (currentSeller) {
      focusBarcodeInput();
    }
  }, [currentSeller, handleOpenSellerModal, focusBarcodeInput]);

  // Contagem de produtos expressos pendentes de saneamento
  const fetchPendingExpressCount = useCallback(async () => {
    try {
      const res = await fetch('/api/erp/sanitization/tasks/summary');
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.summary) {
          setPendingExpressCount(json.summary.pendentes || 0);
        }
      }
    } catch {}
  }, []);

  useEffect(() => {
    fetchPendingExpressCount();
    const interval = setInterval(fetchPendingExpressCount, 30000);
    return () => clearInterval(interval);
  }, [fetchPendingExpressCount]);

  // Resumo de contas em aberto no Caderninho do PDV
  const fetchCaderninhoSummary = useCallback(async () => {
    try {
      const res = await fetch('/api/erp/pos/caderninho/summary');
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.summary) {
          setCaderninhoSummary(json.summary);
        }
      }
    } catch {}
  }, []);

  useEffect(() => {
    fetchCaderninhoSummary();
    const interval = setInterval(fetchCaderninhoSummary, 60000);
    return () => clearInterval(interval);
  }, [fetchCaderninhoSummary]);

  // Resumo de produtos recusados pendentes de análise
  const fetchRejectedSummary = useCallback(async () => {
    try {
      const res = await fetch('/api/erp/pos/rejected-products/summary');
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.summary) {
          setRejectedPendingCount(json.summary.pendentes || 0);
        }
      }
    } catch {}
  }, []);

  useEffect(() => {
    fetchRejectedSummary();
    const interval = setInterval(fetchRejectedSummary, 60000);
    return () => clearInterval(interval);
  }, [fetchRejectedSummary]);

  // Verificação inicial da sessão JWT e escuta de erros 401 no PDV
  useEffect(() => {
    let active = true;
    fetch('/api/auth/session')
      .then((res) => {
        if (active && res.status === 401) {
          handleSessionExpired();
        } else if (active && res.ok) {
          setIsSessionExpired(false);
        }
      })
      .catch(() => {});

    const onUnauthorizedEvent = () => {
      handleSessionExpired();
    };
    window.addEventListener('belinha:unauthorized', onUnauthorizedEvent);
    return () => {
      active = false;
      window.removeEventListener('belinha:unauthorized', onUnauthorizedEvent);
    };
  }, [handleSessionExpired]);

  // Timer de 15 segundos para fechar modal de finalização de venda
  useEffect(() => {
    if (!completedSale) {
      setSaleModalCountdown(15);
      setIsCountdownPaused(false);
      return;
    }

    // Busca QR Code e dados enriquecidos se ainda não estiver presente
    if (completedSale.sale_id && !completedSale.qr_code_base64) {
      fetch(`/api/erp/sales/${encodeURIComponent(completedSale.sale_id)}/receipt-data`)
        .then(r => r.json())
        .then(res => {
          if (res.success && res.data?.qr_code_base64) {
            setCompletedSale((prev: any) => prev ? { ...prev, qr_code_base64: res.data.qr_code_base64 } : prev);
          }
        })
        .catch(() => {});
    }

    if (isCountdownPaused) return;

    const timer = setInterval(() => {
      setSaleModalCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          setCompletedSale(null);
          focusBarcodeInput();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [completedSale, isCountdownPaused, focusBarcodeInput]);

  // Abertura da modal de produto não cadastrado / sem código de barras (*123) / vínculo ao Digifarma
  const handleOpenUnregisteredModal = useCallback((barcode: string, qty: number = 1, initialName: string = '') => {
    const cleanB = String(barcode || '').trim();
    const isTextSearch = Boolean(initialName) || (cleanB.length > 0 && !cleanB.startsWith('*') && isNaN(Number(cleanB)));
    const targetName = initialName || (isTextSearch ? cleanB : '');
    const targetBarcode = isTextSearch ? '' : (cleanB.startsWith('*') ? '' : cleanB);

    setUnregisteredBarcode(targetBarcode);
    setUnregisteredName(targetName);
    setUnregisteredPrice('');
    setUnregisteredCostPrice('');
    setUnregisteredQuantity(qty > 0 ? qty : 1);
    setUnregisteredCategory('cosmetico');
    setUnregisteredNcm('33049990');
    setUnregisteredCest('');
    setUnregisteredSyncDigifarma(true);
    setShowAdvancedFiscal(false);
    setLinkSearchQuery('');
    setLinkSearchResults([]);

    if (isTextSearch || cleanB.startsWith('*') || !cleanB) {
      setUnregisteredModalMode('express');
      setTimeout(() => {
        if (targetName) {
          unregisteredPriceInputRef.current?.focus();
        } else {
          unregisteredNameInputRef.current?.focus();
        }
      }, 100);
    } else {
      setUnregisteredModalMode('link');
      setTimeout(() => {
        linkSearchInputRef.current?.focus();
      }, 100);
    }
    setIsUnregisteredModalOpen(true);
  }, []);

  // Busca rápida de produtos para vincular o EAN
  const searchProductsToLink = async (q: string) => {
    const clean = q.trim();
    if (clean.length < 2) {
      setLinkSearchResults([]);
      return;
    }
    setIsLinkSearching(true);
    try {
      const res = await fetch(`/api/erp/products?q=${encodeURIComponent(clean)}&limit=15`);
      if (res.status === 401) {
        handleSessionExpired();
        return;
      }
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.data)) {
          setLinkSearchResults(json.data);
        }
      }
    } catch (e) {
    } finally {
      setIsLinkSearching(false);
    }
  };

  // Vincula o código de barras bipado diretamente ao produto do Digifarma
  const handleLinkBarcodeToProduct = async (productToLink: ProductSearchResult) => {
    if (!productToLink || !unregisteredBarcode) return;
    try {
      setIsLinkingBarcode(true);
      const cleanBarcode = unregisteredBarcode.replace(/\s+/g, '');
      const res = await fetch('/api/erp/products/link-barcode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          product_code: productToLink.code,
          new_barcode: cleanBarcode
        })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Falha ao vincular código de barras.');
      }
      
      const updatedProduct = json.data || productToLink;
      addItemToCart(updatedProduct, unregisteredQuantity);
      addToast(`🔗 EAN ${cleanBarcode} vinculado a ${updatedProduct.name}!`, 'success', 4000);
      setIsUnregisteredModalOpen(false);
      focusBarcodeInput();
    } catch (err: any) {
      addToast(err.message || 'Erro ao vincular código de barras.', 'error');
    } finally {
      setIsLinkingBarcode(false);
    }
  };

  // Confirmação de inclusão do produto expresso provisório & Sincronização com o Digifarma
  const handleConfirmUnregisteredProduct = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleanPrice = unregisteredPrice.replace(',', '.').trim();
    const priceNum = parseFloat(cleanPrice);

    if (isNaN(priceNum) || priceNum <= 0) {
      addToast('Informe um valor de venda válido (maior que zero).', 'warning');
      unregisteredPriceInputRef.current?.focus();
      return;
    }

    const name = unregisteredName.trim() || `Produto Expresso (${unregisteredBarcode || 'S/ Código'})`;
    const isAvulsoShortcut = unregisteredBarcode.startsWith('*');
    const finalBarcode = isAvulsoShortcut ? '' : unregisteredBarcode.trim();
    const costNum = parseFloat(unregisteredCostPrice.replace(',', '.').trim()) || 0;

    setIsSavingUnregistered(true);
    try {
      // 1. Cadastra formalmente como produto expresso no ERP e opcionalmente sincroniza no Digifarma
      const res = await fetch('/api/erp/pos/quick-product', {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'x-user-name': currentSeller?.name || 'Caixa'
        },
        body: JSON.stringify({
          name,
          sale_price: priceNum,
          cost_price: costNum,
          barcode_read: finalBarcode,
          category: unregisteredCategory,
          ncm: unregisteredNcm,
          cest: unregisteredCest,
          sync_to_digifarma: unregisteredSyncDigifarma,
          user_name: currentSeller?.name || 'Caixa'
        })
      });

      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Erro ao registrar produto provisório.');
      }

      const prod = json.product;

      const newItem: CartItem = {
        code: prod.code,
        barcode: prod.barcode,
        name: prod.name,
        unit_price: prod.sale_price,
        unit_cost: typeof prod.cost_price === 'number' && !isNaN(prod.cost_price) ? prod.cost_price : (costNum || 0),
        quantity: unregisteredQuantity,
        discount: 0,
        total_price: Math.round(unregisteredQuantity * prod.sale_price * 100) / 100,
        recipe_type: null,
        recipe_label: null,
        is_controlado: false,
        category: prod.category || 'Expresso Provisório',
        generic: false,
        is_unregistered: false // VÁLIDO FISCALMENTE COM REGRA 'SEM GTIN'
      };

      setCart(prev => [...prev, newItem]);
      setIsUnregisteredModalOpen(false);
      
      if (prod.digifarma_synced) {
        addToast(`✅ ${unregisteredQuantity}x "${name.substring(0, 24)}" cadastrado no Digifarma (Cód: ${prod.code}) e incluído no caixa!`, 'success', 4500);
      } else {
        addToast(`⚡ ${unregisteredQuantity}x "${name.substring(0, 24)}" adicionado no caixa! Fila de saneamento criada.`, 'info', 4000);
      }

      // 2. Cria também a tarefa geral do sistema para alerta no quadro
      try {
        const creatorId = currentSeller?.id || 'caixa';
        fetch(`/api/tasks?userId=${creatorId}&userRole=Vendedor`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: `task-${Date.now()}`,
            title: `Saneamento Fiscal: ${name}`,
            description: `Produto cadastrado de forma expressa no PDV pelo operador ${currentSeller?.name || 'Caixa'}.\n` +
              `• Valor: R$ ${priceNum.toFixed(2)}\n` +
              `• Custo: R$ ${costNum.toFixed(2)}\n` +
              `• Código: ${prod.code}\n` +
              `• Código Lido: ${unregisteredBarcode || 'Sem Código'}\n` +
              `• Sincronizado no Digifarma: ${prod.digifarma_synced ? 'SIM' : 'NÃO (Pendente)'}\n` +
              `• NCM: ${prod.ncm}`,
            assignedUser: 'all_users',
            creator: creatorId,
            priority: prod.digifarma_synced ? 'Baixa' : 'Urgente',
            status: prod.digifarma_synced ? 'Concluído' : 'A Fazer',
            dueDate: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().split('T')[0],
            creationDate: new Date().toISOString(),
            color: prod.digifarma_synced ? 'green' : 'red'
          })
        }).catch(() => {});
      } catch {}

      focusBarcodeInput();
    } catch (err: any) {
      addToast(err.message || 'Erro ao registrar produto.', 'error');
    } finally {
      setIsSavingUnregistered(false);
    }
  };

  // Identificação do vendedor por chave de acesso/login
  const handleIdentifySeller = async (keyToVerify?: string) => {
    const key = (keyToVerify || sellerKeyInput).trim();
    if (!key) {
      addToast('Digite a chave de acesso do vendedor.', 'warning');
      sellerKeyInputRef.current?.focus();
      return;
    }

    setIsIdentifyingSeller(true);
    try {
      const res = await fetch('/api/erp/pos/identify-seller', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessKey: key })
      });

      const json = await res.json();
      if (res.ok && json.success && json.seller) {
        if (json.token) {
          try {
            localStorage.setItem('belinha_auth_token', json.token);
          } catch {}
        }
        setIsSessionExpired(false);
        handleSetSeller(json.seller);
        setIsSellerModalOpen(false);
        setSellerKeyInput('');
        addToast(`👤 Vendedor: ${json.seller.name} vinculado com sucesso (Fixo neste terminal)!`, 'success', 2500);
        fetchPendingExpressCount();

        const pendingCode = pendingBarcodeAfterAuthRef.current;
        pendingBarcodeAfterAuthRef.current = null;

        // Se o checkout estava aguardando a identificação do vendedor, prossegue imediatamente
        if (isPendingCheckout) {
          setIsPendingCheckout(false);
          setTimeout(() => handleStartCheckoutWithSeller(json.seller), 100);
        } else if (pendingCode && json.token) {
          setTimeout(() => {
            processBarcodeLookupRef.current?.(pendingCode);
          }, 100);
        } else {
          focusBarcodeInput();
        }
      } else {
        addToast(json.error || 'Chave de acesso não encontrada ou incorreta.', 'error');
        setSellerKeyInput('');
        sellerKeyInputRef.current?.focus();
      }
    } catch (err: any) {
      addToast('Erro na validação da chave de acesso.', 'error');
    } finally {
      setIsIdentifyingSeller(false);
    }
  };

  // Carregar lista de clientes para crediário e fidelidade (mesclando CRM + Central Unificada)
  useEffect(() => {
    const fetchCustomers = async () => {
      try {
        const [resCust, resCards] = await Promise.allSettled([
          fetch('/api/customers'),
          fetch('/api/crediario-v2/clients?recentOnly=0&filter=all')
        ]);

        const custRows =
          resCust.status === 'fulfilled' && resCust.value.ok
            ? await resCust.value.json().catch(() => [])
            : [];
        const cardJson =
          resCards.status === 'fulfilled' && resCards.value.ok
            ? await resCards.value.json().catch(() => null)
            : null;
        const cardRows: any[] = cardJson?.success && Array.isArray(cardJson.clients) ? cardJson.clients : [];

        const cleanDigits = (v: any) => String(v || '').replace(/\D/g, '');
        const cleanUpper = (v: any) => String(v || '').trim().toUpperCase();
        const parseSafeDfId = (v: any): number | null => {
          const s = String(v ?? '').trim();
          if (!/^\d+$/.test(s)) return null;
          const n = Number(s);
          return Number.isSafeInteger(n) && n >= 1 && n <= 2147483647 ? n : null;
        };
        const normalizeNameKey = (v: any) =>
          String(v || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toUpperCase()
            .replace(/[^A-Z0-9\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        const isNoiseContact = (name: string) => {
          const norm = normalizeNameKey(name);
          if (!norm) return true;
          if (
            norm.startsWith('CONTATO WHATSAPP') ||
            norm.startsWith('CLIENTE WHATSAPP') ||
            norm === 'BELA FARMA SUL' ||
            norm === 'BELA FARMA'
          ) {
            return true;
          }
          return !norm.split(' ').some(w => /[A-Z]{3,}/.test(w));
        };

        const cardByCustId = new Map<string, any>();
        const cardByDfId = new Map<number, any>();
        const cardByCpf = new Map<string, any>();
        const cardByName = new Map<string, any>();
        for (const card of cardRows) {
          if (card.customer_id) cardByCustId.set(String(card.customer_id), card);
          const safeDf = parseSafeDfId(card.digifarma_cliente_id);
          if (safeDf) cardByDfId.set(safeDf, card);
          const cpfD = cleanDigits(card.cpf);
          if (cpfD.length >= 11) cardByCpf.set(cpfD, card);
          const nm = normalizeNameKey(card.customer_name);
          if (nm) cardByName.set(nm, card);
        }

        const rawMerged: CustomerOption[] = [];
        const matchedCardIds = new Set<number>();

        if (Array.isArray(custRows)) {
          for (const c of custRows) {
            if (isNoiseContact(c.name)) continue;
            const cpfD = cleanDigits(c.cpf || c.document);
            const nm = normalizeNameKey(c.name);
            const numericCustId = parseSafeDfId(c.id);
            const matchedCard =
              cardByCustId.get(String(c.id)) ||
              (numericCustId ? cardByDfId.get(numericCustId) : undefined) ||
              (cpfD.length >= 11 ? cardByCpf.get(cpfD) : undefined) ||
              (nm ? cardByName.get(nm) : undefined);

            if (matchedCard?.id) matchedCardIds.add(matchedCard.id);

            const resolvedDfId = parseSafeDfId(matchedCard?.digifarma_cliente_id) ?? numericCustId;
            rawMerged.push({
              id: matchedCard?.customer_id ? String(matchedCard.customer_id) : String(c.id),
              name: matchedCard?.customer_name || c.name,
              phone: c.phone || matchedCard?.phone || '',
              cpf: c.cpf || c.document || matchedCard?.cpf || '',
              card_id: matchedCard?.id,
              digifarma_cliente_id: resolvedDfId,
              authorized_buyers: Array.isArray(matchedCard?.authorized_buyers) ? matchedCard.authorized_buyers : []
            });
          }
        }

        for (const card of cardRows) {
          if (matchedCardIds.has(card.id)) continue;
          const safeDf = parseSafeDfId(card.digifarma_cliente_id);
          rawMerged.push({
            id: String(card.customer_id || safeDf || `card_${card.id}`),
            name: card.customer_name,
            phone: card.phone || '',
            cpf: card.cpf || '',
            card_id: card.id,
            digifarma_cliente_id: safeDf,
            authorized_buyers: Array.isArray(card.authorized_buyers) ? card.authorized_buyers : []
          });
        }

        const dedupByName = new Map<string, CustomerOption>();
        const scoreOpt = (o: CustomerOption) =>
          (o.digifarma_cliente_id ? 100 : 0) +
          (o.card_id ? 50 : 0) +
          (cleanDigits(o.cpf).length >= 11 ? 10 : 0) +
          (parseSafeDfId(o.id) ? 5 : 0);
        for (const opt of rawMerged) {
          const key = normalizeNameKey(opt.name) || cleanUpper(opt.id);
          const existing = dedupByName.get(key);
          if (!existing || scoreOpt(opt) > scoreOpt(existing)) {
            dedupByName.set(key, opt);
          }
        }

        const merged = Array.from(dedupByName.values());
        merged.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
        setCustomersList(merged);
      } catch (e) {}
    };
    fetchCustomers();
  }, []);

  // Atalhos de teclado globais do PDV
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Quando um dialog nativo (Caderninho, Produtos Recusados, Receita Controlada ou Guia Farmacêutico) está aberto, não disparar atalhos do PDV por trás
      if (isCaderninhoModalOpen || isRejectedListOpen || rejectTargetItem || isControlledRecipeOpen || isPosologyModalOpen) return;

      // Se estiver com modal de oferta escalonada aberta ("Leve X por Y")
      if (tieredOfferModal.isOpen) {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleConfirmTieredOffer();
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          handleDismissTieredOffer();
          return;
        }
      }

      // Se estiver na tela de cupom concluído, ENTER ou ESC retorna ao caixa (com proteção de 500ms anti-fechamento acidental)
      if (completedSale && (e.key === 'Enter' || e.key === 'Escape')) {
        if (Date.now() - completedSaleTimeRef.current < 500) {
          return;
        }
        e.preventDefault();
        setCompletedSale(null);
        focusBarcodeInput();
        return;
      }

      // F1 ou F2 -> Abrir Catálogo / Consulta Inteligente de Produtos (Digifarma F2)
      if (e.key === 'F1' || e.key === 'F2') {
        e.preventDefault();
        setIsSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus(), 100);
      }
      // F3 -> Cliente / Convênio / Crediário
      else if (e.key === 'F3') {
        e.preventDefault();
        setIsCustomerModalOpen(true);
      }
      // F4 -> Sangria e Suprimento (Movimentações de Caixa)
      else if (e.key === 'F4') {
        e.preventDefault();
        fetchRecentMovements();
        setIsCashMovementModalOpen(true);
      }
      // F5 -> Identificar / Trocar Vendedor Rápido
      else if (e.key === 'F5') {
        e.preventDefault();
        handleOpenSellerModal();
      }
      // F6 -> Modal única de desconto, com valor em R$ como padrão
      else if (e.key === 'F6') {
        e.preventDefault();
        handleOpenDiscountModal();
      }
      // F7 -> Orçamentos do Balcão (Salvar Carrinho ou Puxar Orçamento Aberto para Venda)
      else if (e.key === 'F7') {
        e.preventDefault();
        fetchPreSales();
        setIsPreSaleModalOpen(true);
      }
      // F8 -> Finalizar Venda / Pagamento Rápido (Digifarma F8)
      else if (e.key === 'F8') {
        e.preventDefault();
        handleStartCheckout();
      }
      // F9 ou F10 -> Cancelar Venda / Consultar Vendas do Dia (Atalho Padronizado)
      else if (e.key === 'F9' || e.key === 'F10' || e.key === 'F12') {
        e.preventDefault();
        handleOpenRecentSales();
      }
      // F11 -> Alternar Tela Cheia Nativa
      else if (e.key === 'F11') {
        e.preventDefault();
        toggleFullscreen();
      }
      // ESC -> Fechar qualquer menu, modal aberta ou limpar cupom
      else if (e.key === 'Escape') {
        if (isMoreOptionsMenuOpen) setIsMoreOptionsMenuOpen(false);
        else if (isStatusMenuOpen) setIsStatusMenuOpen(false);
        else if (tieredOfferModal.isOpen) handleDismissTieredOffer();
        else if (priceEditTarget) setPriceEditTarget(null);
        else if (isPromotionsModalOpen) setIsPromotionsModalOpen(false);
        else if (isCashMovementModalOpen) setIsCashMovementModalOpen(false);
        else if (isPreSaleModalOpen) setIsPreSaleModalOpen(false);
        else if (isUnregisteredModalOpen) setIsUnregisteredModalOpen(false);
        else if (isSellerModalOpen) {
          setIsSellerModalOpen(false);
          setIsPendingCheckout(false);
        }
        else if (isControlledRecipeOpen) return;
        else if (isSearchOpen) setIsSearchOpen(false);
        else if (isDiscountModalOpen) handleCloseDiscountModal();
        else if (isCustomerModalOpen) setIsCustomerModalOpen(false);
        else if (isRecentSalesOpen) {
          if (itemToCancelInPdv) {
            setItemToCancelInPdv(null);
          } else if (inspectedSaleDetail) {
            setInspectedSaleDetail(null);
          } else {
            setIsRecentSalesOpen(false);
            setSaleToCancel(null);
          }
        }
        else if (isClearCartModalOpen) setIsClearCartModalOpen(false);
        else if (completedSale) setCompletedSale(null);
        else if (autocompleteResults.length > 0) setAutocompleteResults([]);
        else if (cart.length > 0) {
          // Se nenhuma modal está aberta e há itens no carrinho, ESC aciona confirmação de limpar cupom
          setIsClearCartModalOpen(true);
        }
        focusBarcodeInput();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    cart, 
    isSearchOpen, 
    isSellerModalOpen,
    isControlledRecipeOpen, 
    isDiscountModalOpen, 
    isCustomerModalOpen, 
    isRecentSalesOpen, 
    isClearCartModalOpen, 
    completedSale, 
    autocompleteResults, 
    focusBarcodeInput,
    handleOpenSellerModal,
    handleOpenDiscountModal,
    handleCloseDiscountModal,
    tieredOfferModal,
    handleConfirmTieredOffer,
    handleDismissTieredOffer,
    isCaderninhoModalOpen,
    isRejectedListOpen,
    rejectTargetItem,
    isPosologyModalOpen,
    priceEditTarget
  ]);

  // Fecha dropdown ao clicar fora da barra de bipagem/pesquisa
  useEffect(() => {
    if (autocompleteResults.length === 0) return;
    const handleOutsideClick = (ev: MouseEvent) => {
      if (barcodeBlockRef.current && !barcodeBlockRef.current.contains(ev.target as Node)) {
        closeAutocompleteDropdown();
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [autocompleteResults.length, closeAutocompleteDropdown]);

  // Autocomplete ao vivo ao digitar na barra de produto (ignora código de barras puro e evita race condition após Enter)
  useEffect(() => {
    const raw = barcodeInput.trim();
    if (raw.length < 2 || raw.includes('*') || /^\d{8,}$/.test(raw)) {
      closeAutocompleteDropdown();
      return;
    }

    if (autocompleteDebounceRef.current) {
      clearTimeout(autocompleteDebounceRef.current);
    }
    if (autocompleteAbortRef.current) {
      autocompleteAbortRef.current.abort();
      autocompleteAbortRef.current = null;
    }

    const reqSeq = ++autocompleteSeqRef.current;

    autocompleteDebounceRef.current = setTimeout(async () => {
      const controller = new AbortController();
      autocompleteAbortRef.current = controller;
      try {
        setIsAutocompleteLoading(true);
        // Barra principal volta a usar busca direta rápida (/api/erp/products) para manter
        // bipagem e autocomplete instantâneos; busca por equivalentes fica no modal F1/F2.
        const res = await fetch(`/api/erp/products?q=${encodeURIComponent(raw)}&limit=8&_t=${Date.now()}`, {
          headers: { 'Cache-Control': 'no-cache' },
          signal: controller.signal
        });
        if (reqSeq !== autocompleteSeqRef.current) return;
        if (res.status === 401) {
          handleSessionExpired();
          return;
        }
        if (res.ok) {
          const json = await res.json();
          if (reqSeq !== autocompleteSeqRef.current) return;
          if ((barcodeInputRef.current?.value || '').trim().length < 2) return;
          if (json.success && Array.isArray(json.data)) {
            const seen = new Set<string>();
            const deduped: ProductSearchResult[] = [];
            for (const item of json.data) {
              const codeClean = String(item.code || '').trim().replace(/\.0+$/, '');
              const eanClean = String(item.barcode || '').trim();
              const key = eanClean || codeClean;
              if (seen.has(key) || (codeClean && seen.has(`code:${codeClean}`))) continue;
              seen.add(key);
              if (codeClean) seen.add(`code:${codeClean}`);
              deduped.push({ ...item, code: codeClean });
            }
            setAutocompleteResults(deduped);
          }
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
      } finally {
        if (reqSeq === autocompleteSeqRef.current) {
          setIsAutocompleteLoading(false);
        }
      }
    }, 200);

    return () => {
      if (autocompleteDebounceRef.current) clearTimeout(autocompleteDebounceRef.current);
    };
  }, [barcodeInput, closeAutocompleteDropdown]);

  // Polling em tempo real do status fiscal da venda finalizada
  useEffect(() => {
    if (!completedSale?.sale_id) {
      setCompletedSaleFiscalStatus(null);
      return;
    }

    let isMounted = true;
    let timer: NodeJS.Timeout | null = null;

    const checkSaleStatus = async () => {
      try {
        const res = await fetch(`/api/erp/sales/${encodeURIComponent(completedSale.sale_id)}`);
        if (res.ok && isMounted) {
          const json = await res.json();
          if (json.success && json.data) {
            setCompletedSaleFiscalStatus(json.data);
            // Se já foi emitido, contingenciado ou erro definitivo, para o polling
            if (['EMITIDO', 'CONTINGENCIA', 'ERRO', 'NAO_FISCAL'].includes(json.data.fiscal_status)) {
              return;
            }
          }
        }
      } catch (e) {
      }
      if (isMounted) {
        timer = setTimeout(checkSaleStatus, 1500);
      }
    };

    checkSaleStatus();

    return () => {
      isMounted = false;
      if (timer) clearTimeout(timer);
    };
  }, [completedSale?.sale_id]);

  // Lookup principal de produto por código de barras / código / orçamento (reutilizável após reautenticação)
  const processBarcodeLookup = async (rawInput: string) => {
    closeAutocompleteDropdown();
    const raw = String(rawInput || '').trim();
    if (!raw) return;

    // Se o vendedor não estiver identificado, bloqueia e abre o modal de vendedor
    if (!currentSeller) {
      pendingBarcodeAfterAuthRef.current = raw;
      addToast('⚠️ Identifique o vendedor com a chave de acesso para iniciar a venda.', 'warning', 3500);
      handleOpenSellerModal();
      return;
    }

    // Suporte para produto sem código de barras (iniciado por *): ex: "*123", "*", "*avulso"
    if (raw.startsWith('*')) {
      handleOpenUnregisteredModal(raw, 1);
      setBarcodeInput('');
      setAutocompleteResults([]);
      return;
    }

    // Suporte para multiplicador: ex: "3*789..." ou "5*186276" ou "3**123"
    let multiplier = 1;
    let codeToSearch = raw;
    if (raw.includes('*')) {
      const parts = raw.split('*');
      if (parts.length === 2 && !isNaN(Number(parts[0])) && Number(parts[0]) > 0) {
        multiplier = parseFloat(parts[0]);
        codeToSearch = parts[1].trim();
        if (!codeToSearch || codeToSearch.startsWith('*')) {
          handleOpenUnregisteredModal(codeToSearch || '*123', multiplier);
          setBarcodeInput('');
          setAutocompleteResults([]);
          return;
        }
      }
    }

    const cleanCodeToSearch = codeToSearch.replace(/[\s\r\n\t\x00-\x1F\x7F]+/g, '');
    const targetCode = cleanCodeToSearch || codeToSearch;

    // Atalho direto: Se o operador bipar ou digitar um código de orçamento (ex: ORC-1001 ou PRE-...)
    if (targetCode.toUpperCase().startsWith('ORC') || targetCode.toUpperCase().startsWith('PRE')) {
      try {
        const quoteRes = await fetch(`/api/erp/pos/pre-sales/${encodeURIComponent(targetCode)}`);
        if (quoteRes.status === 401) {
          handleSessionExpired(raw);
          return;
        }
        if (quoteRes.ok) {
          const quoteJson = await quoteRes.json();
          if (quoteJson.success && quoteJson.data && quoteJson.data.status === 'ABERTA') {
            await handleImportPreSale(quoteJson.data);
            setBarcodeInput('');
            setAutocompleteResults([]);
            return;
          }
        }
      } catch {}
    }

    try {
      const res = await fetch(`/api/erp/products/${encodeURIComponent(targetCode)}`);
      if (res.status === 401) {
        handleSessionExpired(raw);
        return;
      }
      if (!res.ok && res.status !== 404) {
        let errDetail = '';
        try {
          const errJson = await res.json();
          errDetail = errJson?.error ? ` — ${errJson.error}` : '';
        } catch {}
        addToast(`Erro ao consultar produto (HTTP ${res.status})${errDetail}. Tente novamente.`, 'error', 4000);
        return;
      }
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.data) {
          const ruleFound = findTieredRuleForProduct(json.data.code, json.data.barcode, json.data.tiered_rules);
          const hasOffer = Boolean(ruleFound && multiplier < ruleFound.quantity);
          addItemToCart(json.data, multiplier);
          setBarcodeInput('');
          setAutocompleteResults([]);
          if (!hasOffer) {
            focusBarcodeInput();
          }
          return;
        }
      }

      // Se não achou exato pelo endpoint direto (404), tenta a busca rápida por query
      const searchRes = await fetch(`/api/erp/products?q=${encodeURIComponent(targetCode)}&limit=1`);
      if (searchRes.status === 401) {
        handleSessionExpired(raw);
        return;
      }
      if (!searchRes.ok) {
        addToast(`Erro na busca de produto (HTTP ${searchRes.status}). Tente novamente.`, 'error', 4000);
        return;
      }
      const searchJson = await searchRes.json();
      if (searchJson.success && searchJson.data && searchJson.data.length > 0) {
        const ruleFound = findTieredRuleForProduct(searchJson.data[0].code, searchJson.data[0].barcode, searchJson.data[0].tiered_rules);
        const hasOffer = Boolean(ruleFound && multiplier < ruleFound.quantity);
        addItemToCart(searchJson.data[0], multiplier);
        setBarcodeInput('');
        setAutocompleteResults([]);
        if (!hasOffer) {
          focusBarcodeInput();
        }
        return;
      }

      // Se for número curto (ex: 1001), verifica se é código de orçamento aberto antes de abrir cadastro expresso
      if (/^\d{3,6}$/.test(targetCode)) {
        try {
          const quoteRes = await fetch(`/api/erp/pos/pre-sales/${encodeURIComponent(targetCode)}`);
          if (quoteRes.status === 401) {
            handleSessionExpired(raw);
            return;
          }
          if (quoteRes.ok) {
            const quoteJson = await quoteRes.json();
            if (quoteJson.success && quoteJson.data && quoteJson.data.status === 'ABERTA') {
              await handleImportPreSale(quoteJson.data);
              setBarcodeInput('');
              setAutocompleteResults([]);
              return;
            }
          }
        } catch {}
      }

      // PRODUTO NÃO ENCONTRADO NO BANCO DE DADOS (confirmado via 404 + busca vazia):
      // Abre a modal inteligente para vincular a produto existente do Digifarma OU cadastrar expresso
      handleOpenUnregisteredModal(targetCode, multiplier);
      setBarcodeInput('');
      setAutocompleteResults([]);
    } catch (err: any) {
      addToast('Erro ao consultar produto.', 'error');
    }
  };

  processBarcodeLookupRef.current = processBarcodeLookup;

  // Bipagem de produto (Enter no input)
  const handleBarcodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await processBarcodeLookup(barcodeInput);
  };

  // Alterna forma de pagamento recalculando preços específicos do Crediário no carrinho
  const handleSelectPaymentMethod = useCallback((
    nextMethod: 'DINHEIRO' | 'CARTAO_DEBITO' | 'CARTAO_CREDITO' | 'PIX' | 'PIX_DIRETO' | 'CREDIARIO'
  ) => {
    setSelectedMethod(nextMethod);
    if (cart.length === 0) return;

    let anyStateChanged = false;
    let priceChangedCount = 0;
    let oldSubtotal = 0;
    let newSubtotal = 0;

    const updated = cart.map(item => {
      oldSubtotal += item.unit_price * item.quantity;
      if (item.base_sale_price === undefined && item.base_promo_price === undefined) {
        newSubtotal += item.unit_price * item.quantity;
        return item;
      }

      const resolved = resolveProductUnitPrice(
        {
          sale_price: item.base_sale_price,
          promo_price: item.base_promo_price,
          crediario_price: item.crediario_price,
          promo_vista: item.promo_vista,
          promo_convenio: item.promo_convenio
        },
        nextMethod
      );

      const priceDiffers = Math.abs(resolved.unitPrice - item.unit_price) > 0.004;
      const flagDiffers = Boolean(item.is_crediario_price) !== resolved.isCrediarioRule;
      if (priceDiffers || flagDiffers) {
        anyStateChanged = true;
      }
      if (priceDiffers) {
        priceChangedCount++;
      }

      newSubtotal += resolved.unitPrice * item.quantity;
      const clampedDiscount = Math.min(item.discount || 0, resolved.unitPrice);

      return {
        ...item,
        unit_price: resolved.unitPrice,
        cash_unit_price: resolved.cashUnitPrice,
        is_crediario_price: resolved.isCrediarioRule,
        discount: clampedDiscount,
        total_price: Math.round(Math.max(0, (resolved.unitPrice - clampedDiscount) * item.quantity) * 100) / 100
      };
    });

    if (anyStateChanged) {
      setCart(updated);
    }

    if (priceChangedCount > 0) {
      const diff = newSubtotal - oldSubtotal;
      const diffAbs = Math.abs(diff).toFixed(2);
      if (nextMethod === 'CREDIARIO') {
        addToast(
          `💳 Tabela Crediário aplicada: ${priceChangedCount} ${priceChangedCount === 1 ? 'item ajustado' : 'itens ajustados'} (${diff >= 0 ? '+' : '-'}R$ ${diffAbs}).`,
          'info',
          3800
        );
      } else {
        addToast(
          `💵 Tabela À Vista/Cartão restaurada em ${priceChangedCount} ${priceChangedCount === 1 ? 'item' : 'itens'} (${diff >= 0 ? '+' : '-'}R$ ${diffAbs}).`,
          'info',
          3200
        );
      }
    }
  }, [cart, addToast]);

  // Adiciona produto ao carrinho
  const addItemToCart = (prod: ProductSearchResult, qty: number = 1) => {
    if (!currentSeller) {
      addToast('⚠️ Identifique o vendedor com a chave de acesso para iniciar a venda.', 'warning', 3500);
      handleOpenSellerModal();
      return;
    }

    const { unitPrice: effectivePrice, cashUnitPrice, isCrediarioRule } = resolveProductUnitPrice(prod, selectedMethod);
    const baseSalePrice = Math.max(0, Number(prod.sale_price || 0));
    const basePromoPrice = Math.max(0, Number(prod.promo_price || 0));
    const crediarioPrice = Math.max(0, Number(prod.crediario_price || 0));
    const promoVista = String(prod.promo_vista || '').toUpperCase() === 'S' ? 'S' : 'N';
    const promoConvenio = String(prod.promo_convenio || '').toUpperCase() === 'S' ? 'S' : 'N';
    const costPrice = prod.cost_price || 0;
    const cleanCode = String(prod.code || '').trim().replace(/\.0+$/, '');
    const cleanBarcode = String(prod.barcode || '').trim();

    // Captura gradual de posologia em segundo plano (sem bloquear a bipagem)
    triggerPosologyPrefetch(cleanCode, cleanBarcode, prod.name);

    // Desconto automático para genéricos se o cliente estiver identificado
    let initialDiscount = 0;
    if (isCustomerIdentified && prod.generic) {
      initialDiscount = Math.round(effectivePrice * 0.10 * 100) / 100; // 10% de desconto fidelidade
    }

    setCart(prev => {
      const existingIdx = prev.findIndex(it => {
        const itCode = String(it.code || '').trim().replace(/\.0+$/, '');
        const itBarcode = String(it.barcode || '').trim();
        return itCode === cleanCode || (cleanBarcode && itBarcode && itBarcode === cleanBarcode);
      });
      if (existingIdx >= 0) {
        const copy = [...prev];
        const newQty = copy[existingIdx].quantity + qty;
        const unitPrice = effectivePrice; // Sempre alinha ao preço vigente para a forma de pagamento selecionada
        const itemDisc = Math.min(copy[existingIdx].discount || 0, unitPrice);
        copy[existingIdx] = {
          ...copy[existingIdx],
          code: cleanCode,
          barcode: cleanBarcode || copy[existingIdx].barcode,
          unit_price: unitPrice,
          base_sale_price: baseSalePrice,
          base_promo_price: basePromoPrice,
          crediario_price: crediarioPrice,
          promo_vista: promoVista,
          promo_convenio: promoConvenio,
          cash_unit_price: cashUnitPrice,
          is_crediario_price: isCrediarioRule,
          discount: itemDisc,
          quantity: newQty,
          total_price: Math.round(Math.max(0, newQty * (unitPrice - itemDisc)) * 100) / 100
        };
        return copy;
      } else {
        return [
          ...prev,
          {
            code: cleanCode,
            barcode: cleanBarcode,
            name: prod.name,
            unit_price: effectivePrice,
            base_sale_price: baseSalePrice,
            base_promo_price: basePromoPrice,
            crediario_price: crediarioPrice,
            promo_vista: promoVista,
            promo_convenio: promoConvenio,
            cash_unit_price: cashUnitPrice,
            is_crediario_price: isCrediarioRule,
            unit_cost: costPrice,
            quantity: qty,
            discount: initialDiscount,
            total_price: Math.round(Math.max(0, qty * (effectivePrice - initialDiscount)) * 100) / 100,
            recipe_type: prod.recipe_type || null,
            recipe_label: prod.recipe_label || null,
            is_controlado: prod.is_controlado || Boolean(prod.recipe_type),
            registro_ms: prod.registro_ms || '',
            category: prod.category || 'Geral',
            generic: prod.generic
          }
        ];
      }
    });

    const isControlled = Boolean(prod.is_controlado || prod.recipe_type);
    if (isControlled) {
      const controlledItem: ControlledProductItem = {
        code: cleanCode,
        barcode: cleanBarcode,
        name: prod.name,
        quantity: qty,
        unit_price: effectivePrice,
        recipe_type: (prod.recipe_type || 'BRANCA') as any,
        recipe_label: prod.recipe_label || 'Receita de Controle Especial'
      };
      setActiveControlledItem(controlledItem);
      setIsControlledRecipeOpen(true);
      addToast(`⚠️ Medicamento Controlado (${prod.recipe_label || prod.recipe_type}): Preencha os dados da receita retida conforme a legislação.`, 'warning', 4000);
    } else {
      if (Number(prod.stock_qty) <= 0) {
        // Estoque zerado/negativo (estoque fantasma) NÃO bloqueia o registro:
        // o item entra na venda e o operador só recebe o aviso.
        addToast(
          `⚠️ ${qty}x ${prod.name.substring(0, 24)}... registrado com estoque ${prod.stock_qty} un. Confira a prateleira depois da venda.`,
          'warning',
          3500
        );
      } else {
        addToast(
          isCrediarioRule && Math.abs(effectivePrice - cashUnitPrice) > 0.004
            ? `${qty}x ${prod.name.substring(0, 24)}... adicionado (Crediário: R$ ${effectivePrice.toFixed(2)})!`
            : `${qty}x ${prod.name.substring(0, 24)}... adicionado!`,
          'success',
          1800
        );
      }

      // Verificação instantânea de regra de Desconto Escalonado ("Leve 3 por tanto")
      // No Crediário, produtos com preço de crediário ou promoção à vista não recebem pacote à vista
      const allowTieredInMethod = !(selectedMethod === 'CREDIARIO' && (crediarioPrice > 0 || promoVista === 'S'));
      const tieredRule = allowTieredInMethod ? findTieredRuleForProduct(prod.code, prod.barcode, prod.tiered_rules) : null;
      if (tieredRule && qty < tieredRule.quantity) {
        const normalTotal = effectivePrice * tieredRule.quantity;
        const savings = Math.max(0, normalTotal - tieredRule.package_price);
        if (savings > 0.009) {
          const unitEffective = Math.round((tieredRule.package_price / tieredRule.quantity) * 100) / 100;
          setTieredOfferModal({
            isOpen: true,
            productCode: String(prod.code),
            productBarcode: prod.barcode || null,
            productName: prod.name,
            unitPrice: effectivePrice,
            promoQuantity: tieredRule.quantity,
            packagePrice: tieredRule.package_price,
            unitEffectivePrice: unitEffective,
            savings: Math.round(savings * 100) / 100,
            rule: tieredRule
          });
        }
      }
    }
  };

  // Remover item
  const handleRemoveItem = (index: number) => {
    setCart(prev => prev.filter((_, idx) => idx !== index));
    focusBarcodeInput();
  };

  // Alterar quantidade manualmente
  const handleUpdateQuantity = (index: number, delta: number) => {
    setCart(prev => {
      const copy = [...prev];
      const newQty = Math.max(1, copy[index].quantity + delta);
      const unitPrice = copy[index].unit_price;
      const itemDisc = copy[index].discount || 0;
      copy[index] = {
        ...copy[index],
        quantity: newQty,
        total_price: Math.round(newQty * (unitPrice - itemDisc) * 100) / 100
      };
      return copy;
    });
  };

  const handleOpenPriceEdit = (target: {
    code: string;
    barcode?: string | null;
    name: string;
    sale_price: number;
    promo_price: number;
  }) => {
    const code = normalizeProductCode(target.code);
    if (!code) {
      addToast('Produto sem código para editar o preço.', 'warning');
      return;
    }
    setPriceEditTarget({
      code,
      barcode: target.barcode || '',
      name: target.name,
      sale_price: Number(target.sale_price || 0),
      promo_price: Number(target.promo_price || 0)
    });
    setPriceEditSaleInput(Number(target.sale_price || 0).toFixed(2));
    setPriceEditPromoInput(Number(target.promo_price || 0) > 0 ? Number(target.promo_price).toFixed(2) : '');
  };

  const handleSavePriceEdit = async () => {
    if (!priceEditTarget || isSavingPriceEdit) return;

    const salePrice = parseFloat(priceEditSaleInput.replace(',', '.'));
    const promoPrice = priceEditPromoInput.trim() === ''
      ? 0
      : parseFloat(priceEditPromoInput.replace(',', '.'));

    if (!Number.isFinite(salePrice) || salePrice <= 0) {
      addToast('Informe um preço de venda válido, maior que zero.', 'warning');
      return;
    }
    if (!Number.isFinite(promoPrice) || promoPrice < 0) {
      addToast('Informe um preço promocional válido ou deixe em branco.', 'warning');
      return;
    }
    if (promoPrice > salePrice) {
      addToast('O preço promocional não pode ser maior que o preço de venda.', 'warning');
      return;
    }

    setIsSavingPriceEdit(true);
    try {
      const res = await fetch(`/api/erp/products/${encodeURIComponent(priceEditTarget.code)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sale_price: Math.round(salePrice * 100) / 100,
          promo_price: Math.round(promoPrice * 100) / 100
        })
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success || !json.data) {
        addToast(json.error || 'Erro ao salvar o novo preço.', 'error');
        return;
      }

      const updated = json.data;
      const updatedCode = normalizeProductCode(updated.code || priceEditTarget.code);
      const updatedBarcode = String(updated.barcode || priceEditTarget.barcode || '').trim();
      const nextSalePrice = Number(updated.sale_price ?? salePrice);
      const nextPromoPrice = Number(updated.promo_price ?? promoPrice);

      const matchesProduct = (code?: string | null, barcode?: string | null) => (
        normalizeProductCode(code) === updatedCode ||
        Boolean(updatedBarcode && String(barcode || '').trim() === updatedBarcode)
      );

      setCart(prev => prev.map(item => {
        if (!matchesProduct(item.code, item.barcode)) return item;
        const resolved = resolveProductUnitPrice(
          {
            sale_price: nextSalePrice,
            promo_price: nextPromoPrice,
            crediario_price: item.crediario_price,
            promo_vista: item.promo_vista,
            promo_convenio: item.promo_convenio
          },
          selectedMethod
        );
        const clampedDiscount = Math.min(item.discount || 0, resolved.unitPrice);
        return {
          ...item,
          code: updatedCode,
          barcode: updatedBarcode || item.barcode,
          name: updated.name || item.name,
          unit_price: resolved.unitPrice,
          base_sale_price: nextSalePrice,
          base_promo_price: nextPromoPrice,
          cash_unit_price: resolved.cashUnitPrice,
          is_crediario_price: resolved.isCrediarioRule,
          discount: clampedDiscount,
          total_price: Math.round(Math.max(0, (resolved.unitPrice - clampedDiscount) * item.quantity) * 100) / 100
        };
      }));

      const updateSearchList = (list: ProductSearchResult[]) => list.map(prod => (
        matchesProduct(prod.code, prod.barcode)
          ? {
              ...prod,
              code: updatedCode,
              barcode: updatedBarcode || prod.barcode,
              name: updated.name || prod.name,
              sale_price: nextSalePrice,
              promo_price: nextPromoPrice
            }
          : prod
      ));
      setAutocompleteResults(prev => updateSearchList(prev));
      setSearchResults(prev => updateSearchList(prev));

      setPriceEditTarget(null);
      if (updated.digifarma_sync === false) {
        addToast(
          `Preço de ${updated.name || priceEditTarget.name} salvo no BelaFarma. Digifarma offline/não confirmado: ${updated.digifarma_error || 'sincronização pendente'}.`,
          'warning',
          5200
        );
      } else {
        addToast(
          `Preço atualizado: ${updated.name || priceEditTarget.name} — R$ ${nextSalePrice.toFixed(2)}${nextPromoPrice > 0 ? ` (promo R$ ${nextPromoPrice.toFixed(2)})` : ''}.`,
          'success',
          3600
        );
      }
      focusBarcodeInput();
    } catch {
      addToast('Erro de conexão ao salvar o novo preço.', 'error');
    } finally {
      setIsSavingPriceEdit(false);
    }
  };

  // Limpar lista
  const handleClearCart = () => {
    setCart([]);
    setDiscount(0);
    setDiscountPercent(0);
    setCashReceived('');
    setControlledRecipesData(null);
    setIsClearCartModalOpen(false);
    addToast('Cupom cancelado e carrinho esvaziado.', 'info');
    focusBarcodeInput();
  };

  // Busca status de crediário do cliente
  const fetchCustomerCredit = async (term: string) => {
    if (!term) return;
    try {
      const res = await fetch(`/api/erp/pos/customer-credit/${encodeURIComponent(term)}`);
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.data) {
          setCustomerCreditInfo(json.data);
        }
      } else {
        setCustomerCreditInfo(null);
      }
    } catch {
      setCustomerCreditInfo(null);
    }
  };

  // Identificação do Cliente
  const handleIdentifyCustomer = (cpf: string, name?: string) => {
    const cleanCpf = cpf.trim();
    const cleanName = (name || '').trim();
    setCustomerCpf(cleanCpf);
    if (cleanName) setCustomerNameInput(cleanName);

    // Tenta encontrar cliente correspondente
    const found = customersList.find(c => 
      (cleanCpf && c.cpf && c.cpf.replace(/\D/g, '') === cleanCpf.replace(/\D/g, '')) ||
      (cleanName && c.name.toLowerCase() === cleanName.toLowerCase())
    );

    if (found) {
      setSelectedCustomer(found);
      setCustomerNameInput(found.name);
      fetchCustomerCredit(found.id || cleanCpf);
    } else if (cleanCpf || cleanName) {
      fetchCustomerCredit(cleanCpf || cleanName);
    }

    // Recalcula descontos de genéricos no carrinho se houver
    setCart(prev => prev.map(it => {
      if (it.generic) {
        const itemDisc = Math.round(it.unit_price * 0.10 * 100) / 100;
        return {
          ...it,
          discount: itemDisc,
          total_price: Math.round(it.quantity * (it.unit_price - itemDisc) * 100) / 100
        };
      }
      return it;
    }));

    setIsCustomerModalOpen(false);
    addToast(`Cliente ${cleanName || cleanCpf || 'Identificado'} vinculado à venda!`, 'success');
  };

  const handleResetCustomer = () => {
    setSelectedCustomer(null);
    setCustomerCpf('');
    setCustomerNameInput('');
    setCrediarioBuyerName('');
    setCustomerCreditInfo(null);
    setCart(prev => prev.map(it => ({
      ...it,
      discount: 0,
      total_price: Math.round(it.quantity * it.unit_price * 100) / 100
    })));
    addToast('Cliente desvinculado.', 'info');
  };

  // Movimentações de Caixa (Sangria e Suprimento)
  const fetchRecentMovements = async () => {
    try {
      const res = await fetch('/api/erp/pos/cash-movements');
      if (res.ok) {
        const json = await res.json();
        setRecentMovements(json.data?.movements || []);
      }
    } catch (err) {
      console.error('Erro ao buscar movimentações de caixa:', err);
    }
  };

  const handleConfirmCashMovement = async () => {
    const numVal = parseFloat(movementAmount.replace(',', '.')) || 0;
    if (numVal <= 0) {
      addToast('Informe um valor válido maior que zero.', 'warning');
      return;
    }

    setIsSavingMovement(true);
    try {
      const res = await fetch('/api/erp/pos/cash-movement', {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'x-user-name': currentSeller?.name || 'Caixa'
        },
        body: JSON.stringify({
          movement_type: movementType,
          amount: numVal,
          reason: movementReason || (movementType === 'SANGRIA' ? 'Sangria de Caixa' : 'Suprimento / Reforço'),
          user_name: currentSeller?.name || 'Caixa'
        })
      });

      const json = await res.json();
      if (res.ok && json.id) {
        addToast(`✅ ${movementType} de R$ ${numVal.toFixed(2)} lançada com sucesso!`, 'success');
        imprimirComprovanteMovimentacaoCaixa({
          id: json.id,
          movement_type: movementType,
          amount: numVal,
          reason: movementReason || (movementType === 'SANGRIA' ? 'Sangria de Caixa' : 'Suprimento / Reforço'),
          user_name: currentSeller?.name || 'Caixa',
          created_at: json.created_at
        });
        setMovementAmount('');
        setMovementReason('');
        setIsCashMovementModalOpen(false);
        focusBarcodeInput();
      } else {
        addToast(json.error || 'Erro ao registrar movimentação.', 'error');
      }
    } catch (err) {
      addToast('Erro na conexão com o servidor.', 'error');
    } finally {
      setIsSavingMovement(false);
    }
  };

  // Pré-Vendas e Orçamentos (Balcão / WhatsApp)
  const fetchPreSales = async () => {
    setIsLoadingPreSales(true);
    try {
      const res = await fetch('/api/erp/pos/pre-sales?status=ABERTA');
      if (res.ok) {
        const json = await res.json();
        setPreSalesList(json.data || []);
      }
    } catch (err) {
      addToast('Erro ao carregar pré-vendas.', 'error');
    } finally {
      setIsLoadingPreSales(false);
    }
  };

  const handleImportPreSale = async (preSale: any) => {
    if (!preSale || !Array.isArray(preSale.items)) return;

    const importedItems: CartItem[] = preSale.items.map((it: any) => ({
      code: it.product_code,
      barcode: it.barcode || '',
      name: it.product_name,
      unit_price: it.unit_price,
      unit_cost: it.unit_cost || 0,
      quantity: it.quantity,
      discount: 0,
      total_price: it.total_price,
      recipe_type: it.recipe_type || null,
      recipe_label: it.recipe_label || null
    }));

    setCart(importedItems);
    if (preSale.discount_value > 0) {
      setDiscount(preSale.discount_value);
    }
    if (preSale.customer_name) {
      setCustomerNameInput(preSale.customer_name);
      if (preSale.customer_id) {
        const found = customersList.find(c => c.id === preSale.customer_id);
        if (found) {
          setSelectedCustomer(found);
          fetchCustomerCredit(found.id);
        }
      }
    }

    try {
      await fetch(`/api/erp/pos/pre-sales/${preSale.id}/consume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sale_id: 'IMPORTADO_PDV' })
      });
    } catch {}

    setIsPreSaleModalOpen(false);
    setActivePdvTab('PDV');
    addToast(`✅ Orçamento #${preSale.short_code || preSale.id} transformado em venda com ${importedItems.length} item(ns)!`, 'success');
    focusBarcodeInput();
  };

  const handleConvertAssistantDraftToSale = (items: AssistantDraftItem[], custName: string) => {
    if (!items || items.length === 0) return;
    for (const it of items) {
      addItemToCart(it.rawProduct || {
        code: it.code,
        barcode: it.barcode,
        name: it.name,
        sale_price: it.sale_price,
        promo_price: it.promo_price,
        crediario_price: it.crediario_price,
        promo_vista: it.promo_vista,
        cost_price: it.unit_cost,
        stock_qty: it.stock_qty
      }, it.quantity);
    }
    if (custName) {
      setCustomerNameInput(custName);
    }
    setActivePdvTab('PDV');
    addToast(`✅ ${items.length} item(ns) enviados para o PDV / Caixa prontos para venda!`, 'success');
    setTimeout(() => focusBarcodeInput(), 80);
  };

  const handleAddTriageProductToCart = (rawProduct: any, quantity = 1, switchToPdv = false) => {
    if (!rawProduct) return;
    addItemToCart(rawProduct, quantity);
    if (switchToPdv) {
      setActivePdvTab('PDV');
      addToast(`✅ ${rawProduct.name || 'Produto'} adicionado ao PDV / Caixa!`, 'success');
      setTimeout(() => focusBarcodeInput(), 80);
    } else {
      addToast(`🛒 ${rawProduct.name || 'Produto'} adicionado ao carrinho do PDV!`, 'success', 2500);
    }
  };

  const handleSaveAsPreSale = async () => {
    if (cart.length === 0) {
      addToast('Adicione produtos para salvar como orçamento/pré-venda.', 'warning');
      return;
    }

    try {
      const res = await fetch('/api/erp/pos/pre-sales', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_id: selectedCustomer?.id || null,
          customer_name: selectedCustomer?.name || customerNameInput || null,
          seller_id: currentSeller?.id || null,
          seller_name: currentSeller?.name || null,
          items: cart,
          discount_value: totalDiscount,
          notes: 'Gerado pelo Balcão / PDV'
        })
      });

      const json = await res.json();
      if (res.ok && json.success) {
        const quoteCode = json.short_code || json.pre_sale_id;
        addToast(`📋 Orçamento #${quoteCode} gerado com sucesso!`, 'success', 4500);

        // Imprime automaticamente o comprovante térmico do orçamento
        try {
          imprimirComprovanteOrcamento({
            orcamento_id: json.pre_sale_id,
            short_code: json.short_code,
            data_hora: new Date().toLocaleString('pt-BR'),
            cliente_nome: selectedCustomer?.name || customerNameInput || 'Consumidor Balcão',
            vendedor_nome: currentSeller?.name || 'Balcão',
            itens: cart.map(it => ({
              nome: it.name,
              quantidade: it.quantity,
              preco_unitario: it.unit_price,
              subtotal: it.total_price,
              codigo: it.code
            })),
            total_itens: totalQuantity,
            desconto: totalDiscount,
            total_liquido: totalFinal
          });
        } catch (ePrint) {
          console.error('Erro ao imprimir filipeta do orçamento:', ePrint);
        }

        setCart([]);
        setDiscount(0);
        setDiscountPercent(0);
        setSelectedCustomer(null);
        setCustomerCpf('');
        setCustomerNameInput('');
        setCustomerCreditInfo(null);
        setIsPreSaleModalOpen(false);
        focusBarcodeInput();
      } else {
        addToast(json.error || 'Erro ao gerar orçamento.', 'error');
      }
    } catch {
      addToast('Erro ao comunicar com o servidor.', 'error');
    }
  };

  const handleCancelPreSale = async (preSaleId: string | number) => {
    try {
      const res = await fetch(`/api/erp/pos/pre-sales/${preSaleId}/cancel`, {
        method: 'POST'
      });
      if (res.ok) {
        addToast(`Orçamento #${preSaleId} cancelado.`, 'info');
        fetchPreSales();
      } else {
        addToast('Erro ao cancelar orçamento.', 'error');
      }
    } catch {
      addToast('Erro de comunicação.', 'error');
    }
  };

  const handlePrintExistingQuote = (ps: any) => {
    try {
      imprimirComprovanteOrcamento({
        orcamento_id: ps.id,
        short_code: ps.short_code,
        data_hora: ps.created_at ? new Date(ps.created_at).toLocaleString('pt-BR') : new Date().toLocaleString('pt-BR'),
        cliente_nome: ps.customer_name || 'Consumidor Balcão',
        vendedor_nome: ps.seller_name || 'Balcão',
        itens: (ps.items || []).map((it: any) => ({
          nome: it.product_name || it.name,
          quantidade: it.quantity,
          preco_unitario: it.unit_price,
          subtotal: it.total_price,
          codigo: it.product_code || it.code
        })),
        total_itens: ps.items?.length || 1,
        desconto: ps.discount_value || 0,
        total_liquido: ps.total_value || 0
      });
      addToast(`🖨️ Filipeta do orçamento #${ps.short_code || ps.id} enviada para impressão!`, 'info');
    } catch (e) {
      addToast('Erro ao imprimir orçamento.', 'error');
    }
  };

  // Busca de produtos por nome no modal [F1] — com equivalentes
  // Referência/Genérico/Similar e tolerância a erro de digitação,
  // 100% local no servidor (zero IA). Issue #49.
  const applySearchEquivalentsResult = (json: any) => {
    setSearchResults(Array.isArray(json?.data) ? json.data : []);
    setSearchPrincipioAtivo(json?.principio_ativo || null);
    setSearchCanDiscoverAi(Boolean(json?.can_discover_ai));
    setSearchHasSearched(true);
    setSearchFilter('TODOS');
  };

  const handleSearchByName = async () => {
    if (!searchQuery.trim()) return;
    setIsSearchingProducts(true);
    try {
      const res = await fetch(`/api/erp/products/search-equivalents?q=${encodeURIComponent(searchQuery.trim())}&limit=60`);
      if (res.status === 401) {
        handleSessionExpired();
        return;
      }
      if (!res.ok) {
        addToast(`Erro ao buscar produtos (HTTP ${res.status}).`, 'error');
        return;
      }
      const json = await res.json();
      applySearchEquivalentsResult(json);
    } catch (e) {
      addToast('Erro ao buscar produtos.', 'error');
    } finally {
      setIsSearchingProducts(false);
    }
  };

  // Marcar falta em 1 clique (produto sem estoque ou termo buscado),
  // sem duplicar falta aberta igual no mesmo dia. Sem alert/confirm.
  const handleMarkShortage = async (productName: string, key: string) => {
    const name = String(productName || '').trim();
    if (!name || markedShortages[key] || markingShortageKey) return;
    setMarkingShortageKey(key);
    try {
      const res = await fetch('/api/erp/shortages/mark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productName: name,
          type: 'Medicamento',
          notes: `Falta marcada na busca do PDV (F1/barra) — termo: "${searchQuery.trim() || name}"`,
          userName: currentSeller?.name || currentUser?.name || 'PDV'
        })
      });
      if (res.status === 401) {
        handleSessionExpired();
        return;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        addToast(json.error || 'Não foi possível marcar a falta.', 'error');
        return;
      }
      setMarkedShortages(prev => ({ ...prev, [key]: true }));
      addToast(
        json.duplicate
          ? `Falta de "${name}" já estava marcada hoje.`
          : `Falta marcada: ${name}`,
        json.duplicate ? 'info' : 'success',
        3000
      );
    } catch (e) {
      addToast('Não foi possível marcar a falta.', 'error');
    } finally {
      setMarkingShortageKey(null);
    }
  };

  // Fallback de IA SOMENTE manual: só aparece quando a busca local não
  // achou princípio ativo/equivalentes; o servidor salva o mapeamento em
  // cache local para nunca repetir a chamada para o mesmo termo.
  const handleDiscoverPrincipioAi = async () => {
    const term = searchQuery.trim();
    if (!term || isDiscoveringAi) return;
    setIsDiscoveringAi(true);
    try {
      const res = await fetch('/api/erp/products/search-equivalents/discover-ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: term, limit: 60 })
      });
      if (res.status === 401) {
        handleSessionExpired();
        return;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        addToast(json.error || 'Não foi possível descobrir o princípio ativo.', 'error', 4500);
        return;
      }
      applySearchEquivalentsResult(json);
      if (json.discovered_principio_ativo) {
        addToast(`Princípio ativo: ${json.discovered_principio_ativo}`, 'success', 3500);
      }
    } catch (e) {
      addToast('Não foi possível descobrir o princípio ativo.', 'error');
    } finally {
      setIsDiscoveringAi(false);
    }
  };

  // Iniciar finalização de venda (exige identificação do vendedor e controle sanitário)
  const handleStartCheckout = (sellerOverride?: { id: string; name: string }) => {
    if (cart.length === 0) {
      addToast('Adicione pelo menos um produto ao carrinho antes de finalizar.', 'warning');
      return;
    }

    if (isDeliverySale && !deliveryNeighborhood.trim()) {
      addToast('🛵 Selecione ou digite o Bairro da Entrega antes de finalizar a venda.', 'warning', 3500);
      setTimeout(() => deliveryNeighborhoodInputRef.current?.focus(), 60);
      return;
    }

    const seller = sellerOverride || currentSeller;
    if (!seller) {
      setIsPendingCheckout(true);
      handleOpenSellerModal();
      addToast('⚠️ Identifique o vendedor com a chave de acesso para concluir a venda.', 'warning', 3500);
      return;
    }

    // Se há itens controlados no carrinho: verificar se todos têm lote e receita preenchidos
    const hasMissingLot = controlledItemsInCart.some(it => {
      const rec = controlledRecipesData?.find(r => r.product_code === it.code);
      return !rec || !rec.batch_lot;
    });

    if (controlledItemsInCart.length > 0 && (!controlledRecipesData || hasMissingLot)) {
      setIsFinishingSale(true);
      setIsControlledRecipeOpen(true);
      addToast('⚠️ Informe o Lote e os dados da receita retida conforme a lei.', 'warning', 3500);
      return;
    }

    handleConfirmCheckout(seller);
  };

  const handleStartCheckoutWithSeller = (seller: { id: string; name: string }) => {
    handleStartCheckout(seller);
  };

  // Finalizar a venda e transmitir para SEFAZ / Bematech
  const handleConfirmCheckout = async (sellerOverride?: { id: string; name: string }) => {
    if (cart.length === 0) return;

    const seller = sellerOverride || currentSeller;
    if (!seller) {
      setIsPendingCheckout(true);
      handleOpenSellerModal();
      addToast('⚠️ Identifique o vendedor com a chave de acesso para concluir a venda.', 'warning', 3500);
      return;
    }

    if (selectedMethod === 'DINHEIRO') {
      if (isCashValueEntered && cashNum < totalFinal) {
        addToast(`Valor em dinheiro informado (R$ ${cashNum.toFixed(2)}) é menor que o total a pagar (R$ ${totalFinal.toFixed(2)}).`, 'warning');
        return;
      }
    }

    if (selectedMethod === 'CREDIARIO' && !selectedCustomer) {
      addToast('Selecione ou vincule o cliente para lançar no Crediário.', 'warning');
      setIsCustomerModalOpen(true);
      return;
    }

    setIsProcessing(true);
    try {
      const paymentPayload: PaymentOption = {
        method: selectedMethod,
        amount: totalFinal,
        change_amount: selectedMethod === 'DINHEIRO' ? cashChange : 0,
        card_brand: ['CARTAO_DEBITO', 'CARTAO_CREDITO'].includes(selectedMethod) ? cardBrand : undefined,
        installments: selectedMethod === 'CARTAO_CREDITO' ? installments : 1
      };

      const payload = {
        items: cart.map(it => ({
          code: it.code,
          barcode: it.barcode,
          product_name: it.name,
          quantity: it.quantity,
          unit_price: it.unit_price,
          unit_cost: it.unit_cost ?? 0,
          is_unregistered: it.is_unregistered
        })),
        payments: [
          {
            payment_method: paymentPayload.method,
            amount: paymentPayload.amount,
            change_amount: paymentPayload.change_amount,
            card_brand: paymentPayload.card_brand,
            installments: paymentPayload.installments
          }
        ],
        customer_id: selectedCustomer ? selectedCustomer.id : null,
        customer_name: (selectedCustomer ? selectedCustomer.name : customerNameInput.trim()) || null,
        customer_phone: selectedCustomer?.phone || null,
        card_id: selectedCustomer?.card_id ?? null,
        digifarma_cliente_id: selectedCustomer?.digifarma_cliente_id ?? null,
        buyer_name: selectedMethod === 'CREDIARIO' ? crediarioBuyerName.trim() : '',
        discount_value: totalDiscount,
        user_name: seller.name,
        seller_id: seller.id,
        seller_name: seller.name,
        is_delivery: isDeliverySale,
        delivery_neighborhood: isDeliverySale ? deliveryNeighborhood.trim() : '',
        delivery_channel: isDeliverySale ? deliveryChannel : '',
        controlled_recipes: controlledRecipesData || undefined,
        emit_nfce: emitNfce,
        force_contingency: isOfflineMode,
        customer_cpf: (customerCpf.trim() || selectedCustomer?.cpf || '').trim() || null
      };

      const res = await fetch('/api/erp/pos/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      const json = await res.json();
      if (res.ok && json.success) {
        const finalCustomerName = selectedCustomer?.name || customerNameInput.trim() || undefined;
        const saleData = {
          sale_id: json.sale_id,
          date: json.sale_date,
          time: json.sale_time,
          items: [...cart],
          total_items_value: subtotal,
          discount_value: totalDiscount,
          total_final: totalFinal,
          payment: paymentPayload,
          customer_name: finalCustomerName,
          seller_id: seller.id,
          seller_name: seller.name,
          change: cashChange,
          digifarma: json.digifarma
        };

        // Limpar carrinho e dados para o próximo atendimento rápido (< 100ms)
        setCart([]);
        setDiscount(0);
        setDiscountPercent(0);
        setCashReceived('');
        setSelectedMethod('DINHEIRO');
        setIsDeliverySale(false);
        setDeliveryNeighborhood('');
        setDeliveryChannel('WHATSAPP');
        setShowNeighborhoodSuggestions(false);
        setInstallments(1);
        if (isDeliverySale) fetchDeliveryNeighborhoods();
        setSelectedCustomer(null);
        setControlledRecipesData(null);
        setCustomerCpf('');
        setCustomerNameInput('');
        setCrediarioBuyerName('');

        // Venda finalizada com sucesso imediato no balcão
        completedSaleTimeRef.current = Date.now();
        setCompletedSale(saleData);

        const returnedDanfe = json.danfe || (json.nfe_number ? json : null);
        if (returnedDanfe && (returnedDanfe.qr_code_base64 || returnedDanfe.nfe_number)) {
          if (autoPrintCupom) {
            setTimeout(() => {
              imprimirDanfeNfce(returnedDanfe, true);
            }, 50);
          }

          if (returnedDanfe.fiscal_status === 'CONTINGENCIA') {
            addToast(`⚡ Venda finalizada! NFC-e #${returnedDanfe.nfe_number} impressa em CONTINGÊNCIA OFFLINE com QR-Code!`, 'warning', 4500);
          } else {
            addToast(`✅ Venda finalizada! NFC-e #${returnedDanfe.nfe_number} autorizada pela SEFAZ e impressa!`, 'success', 3500);
          }
        } else {
          if (autoPrintCupom) {
            setTimeout(() => {
              imprimirCupomVenda(saleData, true);
            }, 50);
          }
          addToast(`✅ Venda finalizada por ${seller.name}! (R$ ${totalFinal.toFixed(2)})`, 'success', 3000);
        }

        if (selectedMethod === 'CREDIARIO') {
          if (json.digifarma?.fichario_synced) {
            addToast(`📒 Crediário gravado no Belinha e no Digifarma (${finalCustomerName || 'Cliente'})!`, 'success', 4000);
          } else if (json.digifarma && json.digifarma.fichario_synced === false) {
            addToast(
              `⚠️ Crediário salvo no Belinha; pendência para gravar no Digifarma: ${json.digifarma.fichario_warning || json.digifarma.error || 'verifique o Caixa aberto no Digifarma'}.`,
              'warning',
              5500
            );
          }
        }

        focusBarcodeInput();

      } else {
        console.error('[BelinhaPDV Checkout Error]:', res.status, json);
        addToast(json.error || 'Erro ao registrar venda.', 'error');
      }

    } catch (err: any) {
      console.error('[BelinhaPDV Checkout Exception]:', err);
      addToast('Erro na comunicação com o servidor.', 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  // Buscar vendas do período selecionado para consulta em tabela e cancelamento [F9]
  const fetchRecentSales = async (
    customStart?: string,
    customEnd?: string,
    customStatus?: string,
    customPayment?: string,
    customDelivery?: 'TODOS' | 'ENTREGA' | 'LOCAL'
  ) => {
    setIsLoadingRecent(true);
    try {
      const start = customStart !== undefined ? customStart : salesStartDate;
      const end = customEnd !== undefined ? customEnd : salesEndDate;
      const status = customStatus !== undefined ? customStatus : salesStatusFilter;
      const payment = customPayment !== undefined ? customPayment : salesPaymentFilter;
      const delivery = customDelivery !== undefined ? customDelivery : salesDeliveryFilter;

      const params = new URLSearchParams();
      if (start) params.append('dataInicio', start);
      if (end) params.append('dataFim', end);
      if (status && status !== 'TODOS') params.append('status', status);
      if (payment && payment !== 'TODOS') params.append('paymentMethod', payment);
      if (delivery && delivery !== 'TODOS') params.append('deliveryType', delivery);
      params.append('limit', '300');

      const res = await fetch(`/api/erp/sales?${params.toString()}`);
      if (res.ok) {
        const json = await res.json();
        setRecentSales(json.data || []);
      } else {
        addToast('Erro ao carregar vendas do período.', 'error');
      }
    } catch (e) {
      addToast('Erro ao carregar histórico de vendas.', 'error');
    } finally {
      setIsLoadingRecent(false);
    }
  };

  const applyPeriodPreset = (preset: 'HOJE' | 'ONTEM' | '7DIAS' | 'MES') => {
    setSalesPeriodPreset(preset);
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const format = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

    let start = format(d);
    let end = format(d);

    if (preset === 'ONTEM') {
      const ontem = new Date();
      ontem.setDate(ontem.getDate() - 1);
      start = format(ontem);
      end = format(ontem);
    } else if (preset === '7DIAS') {
      const seteDias = new Date();
      seteDias.setDate(seteDias.getDate() - 6);
      start = format(seteDias);
      end = format(d);
    } else if (preset === 'MES') {
      const inicioMes = new Date(d.getFullYear(), d.getMonth(), 1);
      start = format(inicioMes);
      end = format(d);
    }

    setSalesStartDate(start);
    setSalesEndDate(end);
    fetchRecentSales(start, end, salesStatusFilter, salesPaymentFilter);
  };

  // Lista filtrada na visualização por busca rápida (cliente, ID cupom, vendedor, CPF)
  const filteredSalesList = useMemo(() => {
    let list = recentSales;
    if (salesSearchQuery.trim()) {
      const q = salesSearchQuery.toLowerCase().trim();
      list = list.filter((s: any) => {
        const idMatch = String(s.id).toLowerCase().includes(q);
        const clientMatch = s.customer_name?.toLowerCase().includes(q);
        const sellerMatch = s.seller_name?.toLowerCase().includes(q) || s.user_name?.toLowerCase().includes(q);
        const docMatch = s.customer_document?.includes(q);
        const nfeMatch = String(s.nfe_number || '').includes(q);
        return idMatch || clientMatch || sellerMatch || docMatch || nfeMatch;
      });
    }
    return list;
  }, [recentSales, salesSearchQuery]);

  // Totalizadores do período filtrado
  const salesSummary = useMemo(() => {
    const totalVendas = filteredSalesList.length;
    const concluidas = filteredSalesList.filter((s: any) => s.status !== 'CANCELADA');
    const canceladas = filteredSalesList.filter((s: any) => s.status === 'CANCELADA');
    const entregas = concluidas.filter((s: any) => Boolean(s.is_delivery));

    const totalFaturado = concluidas.reduce((acc: number, s: any) => acc + (Number(s.total_value) || 0), 0);
    const totalCancelado = canceladas.reduce((acc: number, s: any) => acc + (Number(s.total_value) || 0), 0);
    const totalEntregas = entregas.reduce((acc: number, s: any) => acc + (Number(s.total_value) || 0), 0);
    const ticketMedio = concluidas.length > 0 ? totalFaturado / concluidas.length : 0;

    return {
      totalVendas,
      concluidasCount: concluidas.length,
      canceladasCount: canceladas.length,
      deliveriesCount: entregas.length,
      deliveriesTotal: totalEntregas,
      totalFaturado,
      totalCancelado,
      ticketMedio
    };
  }, [filteredSalesList]);

  const handlePrintDeliveryReport = () => {
    const entregas = filteredSalesList.filter((s: any) => Boolean(s.is_delivery) && s.status !== 'CANCELADA');
    if (entregas.length === 0) {
      addToast('Nenhuma entrega encontrada no período selecionado para gerar relatório.', 'warning');
      return;
    }
    const totalVal = entregas.reduce((acc: number, s: any) => acc + (Number(s.total_value) || 0), 0);
    const formatDateBR = (ymd: string) => (ymd ? ymd.split('-').reverse().join('/') : '--/--/----');
    const rowsHtml = entregas
      .map(
        (s: any, idx: number) => `
        <tr>
          <td>${idx + 1}</td>
          <td>#${s.id}</td>
          <td>${formatDateBR(s.sale_date)} ${s.sale_time || ''}</td>
          <td>${s.customer_name || 'Cliente Balcão'}</td>
          <td>${s.seller_name || s.user_name || '-'}</td>
          <td>${s.payment_methods || 'DINHEIRO'}</td>
          <td style="text-align:right;font-weight:700;">R$ ${(Number(s.total_value) || 0).toFixed(2)}</td>
        </tr>`
      )
      .join('');

    const win = window.open('', '_blank', 'width=900,height=700');
    if (!win) {
      addToast('Permita pop-ups para imprimir o Relatório de Entregas.', 'warning');
      return;
    }
    win.document.write(`<!DOCTYPE html>
      <html lang="pt-BR">
      <head>
        <meta charset="utf-8" />
        <title>Relatório de Entregas — BelaFarma</title>
        <style>
          body { font-family: Arial, sans-serif; padding: 20px; color: #0f172a; }
          h1 { margin: 0 0 4px; font-size: 20px; }
          .meta { font-size: 12px; color: #475569; margin-bottom: 16px; }
          .summary { display: flex; gap: 16px; margin-bottom: 16px; }
          .box { border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px 14px; background: #f8fafc; }
          .box small { display: block; font-size: 10px; text-transform: uppercase; color: #64748b; font-weight: 700; }
          .box strong { font-size: 18px; }
          table { width: 100%; border-collapse: collapse; font-size: 12px; }
          th, td { border-bottom: 1px solid #e2e8f0; padding: 8px 6px; text-align: left; }
          th { background: #f1f5f9; font-size: 11px; text-transform: uppercase; }
          @media print { button { display: none; } }
        </style>
      </head>
      <body>
        <h1>Relatório de Entregas — Drogaria BelaFarma</h1>
        <div class="meta">Período: ${formatDateBR(salesStartDate)} até ${formatDateBR(salesEndDate)} • Emitido em ${new Date().toLocaleString('pt-BR')}</div>
        <div class="summary">
          <div class="box"><small>Total de Entregas</small><strong>${entregas.length}</strong></div>
          <div class="box"><small>Valor Total em Entregas</small><strong>R$ ${totalVal.toFixed(2)}</strong></div>
          <div class="box"><small>Ticket Médio Entrega</small><strong>R$ ${(totalVal / entregas.length).toFixed(2)}</strong></div>
        </div>
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Cupom</th>
              <th>Data / Hora</th>
              <th>Cliente</th>
              <th>Vendedor</th>
              <th>Pagamento</th>
              <th style="text-align:right;">Valor (R$)</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <script>window.onload = () => { window.print(); };</script>
      </body>
      </html>`);
    win.document.close();
  };

  const handleOpenRecentSales = () => {
    setIsRecentSalesOpen(true);
    fetchRecentSales();
  };

  // Impressão rápida de cupom da venda (com QR Code mesmo não fiscal)
  const handlePrintSaleReceipt = async (sale: any) => {
    if (!sale?.id) return;
    try {
      addToast('Carregando comprovante com QR Code...', 'info', 1500);
      const res = await fetch(`/api/erp/sales/${encodeURIComponent(sale.id)}/receipt-data`);
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.data) {
          imprimirCupomVenda(json.data, true);
          addToast('🖨️ Cupom enviado para impressão térmica!', 'info', 2500);
          return;
        }
      }
      // Fallback para rota padrão de venda
      const fallbackRes = await fetch(`/api/erp/sales/${encodeURIComponent(sale.id)}`);
      if (fallbackRes.ok) {
        const fullJson = await fallbackRes.json();
        const saleObj = fullJson.sale || fullJson.data;
        if (saleObj) {
          imprimirCupomVenda(saleObj, true);
          addToast('🖨️ Cupom enviado para impressão térmica!', 'info', 2500);
          return;
        }
      }
      addToast('Não foi possível carregar os dados de impressão desta venda.', 'error');
    } catch {
      addToast('Erro ao imprimir comprovante de venda.', 'error');
    }
  };

  // Abertura de DANFE NFC-e a partir da lista
  const handleOpenDanfeFromList = async (sale: any) => {
    if (!sale?.id) return;
    try {
      const res = await fetch(`/api/erp/fiscal/danfe/${encodeURIComponent(sale.id)}`);
      if (res.ok) {
        const json = await res.json();
        const danfeObj = json.danfe || (json.nfe_number ? json : null);
        if (danfeObj) {
          setActiveDanfeModal(danfeObj);
          return;
        }
      }
      addToast('DANFE NFC-e não disponível para esta venda.', 'warning');
    } catch {
      addToast('Erro ao carregar DANFE NFC-e.', 'error');
    }
  };

  const [isSyncingDigifarma, setIsSyncingDigifarma] = useState(false);

  const handleSyncPendingDigifarma = async () => {
    setIsSyncingDigifarma(true);
    try {
      const res = await fetch('/api/erp/pos/digifarma/sync-pending', { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        if (data.total > 0) {
          addToast(`Digifarma: ${data.sucessos} de ${data.total} venda(s) sincronizada(s) com sucesso!`, 'success', 4000);
        } else {
          addToast('Digifarma: Nenhuma venda pendente para sincronizar.', 'info', 3000);
        }
        fetchRecentSales();
      } else {
        addToast(`Digifarma: ${data.error || 'Falha ao sincronizar'}`, 'warning', 4000);
      }
    } catch (e: any) {
      addToast(`Digifarma: Servidor inacessível (${e.message})`, 'error', 4000);
    } finally {
      setIsSyncingDigifarma(false);
    }
  };

  const handleSyncSingleSale = async (saleId: string) => {
    try {
      addToast(`Enviando venda #${saleId} para o Digifarma...`, 'info', 2000);
      const res = await fetch(`/api/erp/pos/digifarma/sync/${saleId}`, { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        addToast(`Venda #${saleId} sincronizada no Digifarma! (Nota #${data.venda_nota_id})`, 'success', 4000);
        fetchRecentSales();
      } else {
        addToast(`Falha no Digifarma: ${data.error || 'Erro'}`, 'warning', 4000);
      }
    } catch (e: any) {
      addToast(`Erro de conexão com o Digifarma: ${e.message}`, 'error', 4000);
    }
  };

  const handleConfirmCancelSale = async () => {
    if (!saleToCancel) return;
    const cleanReason = cancelReason.trim();

    // Se a venda tiver cupom fiscal emitido na SEFAZ, exige no mínimo 15 caracteres
    const hasNfce = saleToCancel.fiscal_status === 'EMITIDO' || Boolean(saleToCancel.nfe_number);
    if (hasNfce && cleanReason.length < 15) {
      addToast(`A SEFAZ exige justificativa com no mínimo 15 caracteres para cancelamento (atual: ${cleanReason.length}).`, 'warning', 4000);
      return;
    }

    setIsCancelling(true);
    try {
      const res = await fetch(`/api/erp/pos/cancel/${saleToCancel.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: cleanReason || 'Cancelamento solicitado no balcão' })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        const msgFiscal = json.protocolo_cancelamento ? ` (SEFAZ Prot: ${json.protocolo_cancelamento})` : '';
        addToast(`✅ Venda #${saleToCancel.id} cancelada na SEFAZ, estornada no Digifarma e estoque recomposto!${msgFiscal}`, 'success', 5000);
        setSaleToCancel(null);
        setCancelReason('');
        if (completedSale?.sale_id === saleToCancel.id) {
          setCompletedSale(null);
        }
        fetchRecentSales();
      } else {
        addToast(json.error || 'Erro ao cancelar venda.', 'error', 6000);
      }
    } catch (e: any) {
      addToast('Erro de comunicação ao cancelar venda.', 'error');
    } finally {
      setIsCancelling(false);
    }
  };

  // Carregar detalhes de uma venda para inspecionar e permitir exclusão individual de itens
  const handleInspectSale = async (saleId: string) => {
    setIsLoadingInspectedDetail(true);
    setIsEditingSaleDelivery(false);
    try {
      const res = await fetch(`/api/erp/sales/${encodeURIComponent(saleId)}`);
      if (res.ok) {
        const json = await res.json();
        setInspectedSaleDetail(json.data);
        setEditSaleIsDelivery(Boolean(json.data?.is_delivery));
        setEditSaleNeighborhood(json.data?.delivery_neighborhood || '');
        setEditSaleChannel(json.data?.delivery_channel || 'WHATSAPP');
      } else {
        addToast('Não foi possível carregar os itens desta venda.', 'error');
      }
    } catch (e) {
      addToast('Erro ao obter itens da venda.', 'error');
    } finally {
      setIsLoadingInspectedDetail(false);
    }
  };

  const handleSaveInspectedSaleDelivery = async () => {
    if (!inspectedSaleDetail) return;
    if (editSaleIsDelivery && !editSaleNeighborhood.trim()) {
      addToast('Informe o bairro para marcar a venda como entrega.', 'warning');
      return;
    }
    setIsSavingSaleDelivery(true);
    try {
      const res = await fetch(`/api/erp/sales/${encodeURIComponent(inspectedSaleDetail.id)}/delivery`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          is_delivery: editSaleIsDelivery,
          delivery_neighborhood: editSaleIsDelivery ? editSaleNeighborhood.trim() : '',
          delivery_channel: editSaleIsDelivery ? editSaleChannel : ''
        })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        setInspectedSaleDetail((prev: any) => prev ? {
          ...prev,
          is_delivery: json.sale.is_delivery,
          delivery_neighborhood: json.sale.delivery_neighborhood,
          delivery_channel: json.sale.delivery_channel
        } : prev);
        setRecentSalesList(prev => prev.map(s => s.id === inspectedSaleDetail.id ? {
          ...s,
          is_delivery: json.sale.is_delivery,
          delivery_neighborhood: json.sale.delivery_neighborhood,
          delivery_channel: json.sale.delivery_channel
        } : s));
        setIsEditingSaleDelivery(false);
        addToast(
          json.sale.is_delivery
            ? `Entrega atualizada (${json.sale.delivery_neighborhood}).`
            : 'Venda marcada como Venda Local.',
          'success'
        );
        fetchRecentSales(salesStartDate, salesEndDate, salesDeliveryFilter);
      } else {
        addToast(json.error || 'Erro ao atualizar entrega da venda.', 'error');
      }
    } catch {
      addToast('Erro de comunicação ao atualizar entrega.', 'error');
    } finally {
      setIsSavingSaleDelivery(false);
    }
  };

  // Confirmar exclusão / devolução individual de item no PDV (Padrão Digifarma)
  const handleConfirmCancelItemInPdv = async () => {
    if (!itemToCancelInPdv) return;
    setIsCancellingItemInPdv(true);
    try {
      const res = await fetch(`/api/erp/pos/sales/${itemToCancelInPdv.saleId}/items/${itemToCancelInPdv.item.id}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: itemCancelReasonInPdv || 'Devolução / Desistência no Balcão' })
      });
      const json = await res.json();
      if (res.ok && json.success) {
        addToast(`✅ Item "${itemToCancelInPdv.item.product_name}" excluído e estoque estornado com sucesso!`, 'success', 3500);
        setItemToCancelInPdv(null);
        await handleInspectSale(itemToCancelInPdv.saleId);
        fetchRecentSales();
      } else {
        addToast(json.error || 'Erro ao excluir item da venda.', 'error');
      }
    } catch (e) {
      addToast('Erro de comunicação ao excluir item.', 'error');
    } finally {
      setIsCancellingItemInPdv(false);
    }
  };

  const handleEmitFiscalForSale = async (saleId: number | string) => {
    setIsEmittingFiscal(true);
    try {
      const fiscalRes = await fetch(`/api/erp/fiscal/emit/${encodeURIComponent(saleId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_cpf: customerCpf || null })
      });
      const fiscalData = await fiscalRes.json();
      if (fiscalRes.ok && fiscalData.success) {
        setCompletedSale(null);
        setActiveDanfeModal(fiscalData);
        addToast(`NFC-e #${fiscalData.nfe_number} emitida com sucesso!`, 'success');
      } else {
        addToast(`Falha na emissão fiscal: ${fiscalData.error || 'Erro desconhecido'}`, 'error');
      }
    } catch (err: any) {
      console.error('Erro ao emitir NFC-e:', err);
      addToast('Erro de comunicação com o servidor ao emitir NFC-e.', 'error');
    } finally {
      setIsEmittingFiscal(false);
    }
  };

  const lastScannedItem = cart.length > 0 ? cart[cart.length - 1] : null;
  const isTauriWindow = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);

  const isPdvAppMode = Boolean(
    isStandaloneWindow || 
    (typeof window !== 'undefined' && (
      '__TAURI_INTERNALS__' in window || 
      '__TAURI__' in window || 
      window.location.search.toLowerCase().includes('app=pdv') || 
      window.location.search.toLowerCase().includes('mode=pdv')
    ))
  );

  const applyClaudioPedidoToCart = useCallback((pedido: PedidoAtendimento) => {
    const novosItens: CartItem[] = pedido.itens.map((it, idx) => ({
      code: it.produtoId || it.ean || `CLAUDIO-${pedido.id}-${idx}`,
      barcode: it.ean || '',
      name: it.nome,
      unit_price: it.precoUnitario,
      unit_cost: 0,
      quantity: it.quantidade,
      discount: 0,
      total_price: Math.round((it.quantidade * it.precoUnitario + Number.EPSILON) * 100) / 100,
      is_unregistered: !it.produtoEncontrado
    }));
    setCart(novosItens);
    if (pedido.cliente?.nome) {
      setCustomerNameInput(pedido.cliente.nome);
    }
    if (pedido.entrega?.tipo === 'entrega') {
      setIsDeliverySale(true);
      setDeliveryChannel('WHATSAPP');
      if (pedido.entrega.bairro) {
        setDeliveryNeighborhood(pedido.entrega.bairro);
      }
    } else {
      setIsDeliverySale(false);
    }
    if (pedido.pagamento?.forma === 'pix') {
      setSelectedMethod('PIX_DIRETO');
    } else if (pedido.pagamento?.forma === 'cartao') {
      setSelectedMethod('CARTAO_CREDITO');
    } else {
      setSelectedMethod('DINHEIRO');
      if (pedido.pagamento?.trocoPara) {
        setCashReceived(String(pedido.pagamento.trocoPara));
      }
    }
    setActivePdvTab('PDV');
  }, []);

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(PENDING_CLAUDIO_PEDIDO_KEY);
      if (raw) {
        sessionStorage.removeItem(PENDING_CLAUDIO_PEDIDO_KEY);
        const parsed = JSON.parse(raw) as PedidoAtendimento;
        if (parsed && Array.isArray(parsed.itens) && parsed.itens.length > 0) {
          applyClaudioPedidoToCart(parsed);
        }
      }
    } catch (_) {}
  }, [applyClaudioPedidoToCart]);

  return (
    <div className={`flex flex-col ${isPdvAppMode ? 'h-screen w-screen rounded-none border-0' : 'h-[calc(100vh-4.25rem)] sm:h-[calc(100vh-4.5rem)] w-full rounded-xl border border-slate-400'} bg-[#e8eef5] text-slate-800 font-sans select-none overflow-hidden shadow-xl`}>
      
      {/* ========================================================================= */}
      {/* 1. NOVO CABEÇALHO DO PDV EM 2 NÍVEIS (DESIGN SYSTEM MODERNO & ALTO CONTRASTE) */}
      {/* ========================================================================= */}
      
      {/* NÍVEL 1: BARRA DE IDENTIDADE, STATUS UNIFICADO & TOTALIZADOR GIGANTE */}
      <header className="bg-gradient-to-r from-[#0b2545] via-[#0d2e53] to-[#08201a] border-b border-slate-700/80 px-3 sm:px-4 py-1.5 flex items-center justify-between gap-3 text-sm text-white shadow-md shrink-0">
        {/* Esquerda: Voltar, Identidade, Caixa e Vendedor */}
        <div className="flex items-center gap-2.5 sm:gap-3 flex-wrap">
          <button
            type="button"
            onClick={() => {
              localStorage.setItem('belinha_current_view', 'dashboard');
              if (onNavigate) {
                onNavigate('dashboard');
              } else {
                window.location.hash = '';
                window.location.pathname = '/';
              }
            }}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-rose-600/90 text-white font-bold text-sm border border-white/20 hover:border-rose-400 transition-all cursor-pointer shadow-sm group"
            title="Sair do Caixa e Voltar ao Painel Geral da BelaFarma"
          >
            <ArrowLeft className="w-3.5 h-3.5 text-amber-300 group-hover:text-white transition-colors" />
            <span className="hidden sm:inline">Voltar</span>
          </button>

          <div className="flex items-center gap-2">
            <BelaFarmaLogo size="sm" lightMode showSubtext={false} className="shrink-0 drop-shadow" />
            <div className="leading-tight">
              <div className="font-black text-base tracking-tight text-white flex items-center gap-1.5">
                <span>BELINHA PDV</span>
                <span className="text-[12px] font-mono bg-emerald-500/25 text-emerald-300 border border-emerald-400/40 px-1 py-0.2 rounded font-black uppercase">
                  PRO v5.0
                </span>
                {isPdvAppMode && (
                  <span className="text-[12px] font-bold bg-sky-500/30 text-sky-200 border border-sky-400/30 px-1 py-0.2 rounded uppercase">
                    DESKTOP
                  </span>
                )}
              </div>
              <div className="text-[12px] text-slate-300 font-medium tracking-wide uppercase hidden sm:block">
                Drogaria Bela Farma Sul
              </div>
            </div>
          </div>

          <div className="h-5 w-[1px] bg-white/20 hidden md:block" />

          {/* Status do Caixa */}
          <div className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-black text-[14px] tracking-wide shadow-sm ${
            cart.length > 0
              ? 'bg-amber-500/20 text-amber-300 border-amber-400/50'
              : 'bg-emerald-500/20 text-emerald-300 border-emerald-400/50'
          }`}>
            <Zap className={`w-3.5 h-3.5 ${cart.length > 0 ? 'text-amber-300 animate-bounce' : 'text-emerald-300 animate-pulse'}`} />
            <span>{cart.length > 0 ? `CAIXA 01 • EM VENDA` : 'CAIXA 01 • LIVRE'}</span>
          </div>

          {/* Vendedor Identificado */}
          <button
            onClick={handleOpenSellerModal}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-sm font-bold transition-all shadow-sm cursor-pointer ${
              currentSeller
                ? 'bg-emerald-950/70 border-emerald-400/60 text-emerald-200 hover:bg-emerald-900/80 shadow-emerald-950/40'
                : 'bg-amber-500 text-slate-950 border-amber-300 hover:bg-amber-400 animate-pulse font-black'
            }`}
            title="Vendedor fixo neste terminal. Clique ou pressione F5 para trocar"
          >
            <UserCheck className="w-3.5 h-3.5 text-emerald-400" />
            <span className="truncate max-w-[130px]">{currentSeller ? currentSeller.name : 'Identificar Vendedor'}</span>
            <kbd className="text-[12px] bg-black/40 text-white px-1 py-0.5 rounded font-mono">F5</kbd>
          </button>
        </div>

        {/* Centro / Direita: Status Unificado, Relógio e Totalizador Gigante */}
        <div className="flex items-center gap-2 sm:gap-3">
          {/* Pílula Unificada de Status do Sistema com Popover */}
          <div className="relative" ref={statusMenuRef}>
            <button
              onClick={() => setIsStatusMenuOpen(prev => !prev)}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[14px] font-bold transition cursor-pointer shadow-sm ${
                isOfflineMode
                  ? 'bg-amber-500/25 text-amber-200 border-amber-400/60'
                  : 'bg-white/10 hover:bg-white/15 text-emerald-300 border-white/20'
              }`}
              title="Status do Sistema: SEFAZ, Digifarma, Impressora e Rede. Clique para detalhes."
            >
              <span className={`w-2 h-2 rounded-full ${isOfflineMode ? 'bg-amber-400 animate-pulse' : 'bg-emerald-400 animate-pulse'}`} />
              <span className="hidden md:inline">{isOfflineMode ? 'Contingência Offline' : 'Sistema Conectado'}</span>
              <ChevronDown className="w-3 h-3 text-slate-300" />
            </button>

            {/* Menu Suspenso de Status do Sistema */}
            {isStatusMenuOpen && (
              <div className="absolute left-0 sm:right-0 sm:left-auto top-full mt-2 w-72 bg-slate-900/95 backdrop-blur-md border border-slate-700/80 rounded-xl shadow-2xl p-3 z-50 text-slate-200 space-y-2 animate-in fade-in zoom-in-95 duration-150">
                <div className="text-[14px] font-black uppercase tracking-wider text-slate-200 border-b border-slate-600 pb-1.5 flex items-center justify-between">
                  <span>Status dos Serviços</span>
                  <span className="text-[12px] text-emerald-400 font-mono">ONLINE</span>
                </div>

                <div className="space-y-1.5 text-sm">
                  {/* SEFAZ-MG */}
                  <div className="flex items-center justify-between p-1.5 rounded-lg bg-slate-800/60 border border-slate-700/50">
                    <div className="flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4 text-emerald-400" />
                      <span className="font-bold">SEFAZ-MG NFC-e</span>
                    </div>
                    <button
                      onClick={() => {
                        setIsStatusMenuOpen(false);
                        setIsFiscalSettingsOpen(true);
                      }}
                      className="text-[13px] bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 px-2 py-0.5 rounded border border-emerald-400/30 font-bold"
                    >
                      Ajustes
                    </button>
                  </div>

                  {/* Digifarma Sync */}
                  <div className="flex items-center justify-between p-1.5 rounded-lg bg-slate-800/60 border border-slate-700/50">
                    <div className="flex items-center gap-1.5">
                      <Database className="w-4 h-4 text-sky-400" />
                      <span className="font-bold">Digifarma Firebird</span>
                    </div>
                    <span className="text-[13px] text-sky-300 font-bold">Conectado</span>
                  </div>

                  {/* Modo Sem Internet */}
                  <div className="flex items-center justify-between p-1.5 rounded-lg bg-slate-800/60 border border-slate-700/50">
                    <div className="flex items-center gap-1.5">
                      {isOfflineMode ? <WifiOff className="w-4 h-4 text-amber-400" /> : <Wifi className="w-4 h-4 text-emerald-400" />}
                      <span className="font-bold">{isOfflineMode ? 'Modo Offline' : 'Rede Externa'}</span>
                    </div>
                    <button
                      onClick={() => toggleOfflineMode(!isOfflineMode)}
                      className={`text-[13px] px-2 py-0.5 rounded border font-black transition ${
                        isOfflineMode
                          ? 'bg-amber-500 text-slate-950 border-amber-300'
                          : 'bg-white/10 text-slate-300 border-white/20 hover:text-white'
                      }`}
                    >
                      {isOfflineMode ? 'Ativado' : 'Forçar'}
                    </button>
                  </div>

                  {/* Impressora MP-4200 */}
                  <div className="flex items-center justify-between p-1.5 rounded-lg bg-slate-800/60 border border-slate-700/50">
                    <div className="flex items-center gap-1.5">
                      <Printer className="w-4 h-4 text-teal-400" />
                      <span className="font-bold">MP-4200 TH</span>
                    </div>
                    <button
                      onClick={() => toggleAutoPrint(!autoPrintCupom)}
                      className="text-[13px] bg-slate-700 hover:bg-slate-600 px-2 py-0.5 rounded border border-slate-600 font-bold text-slate-200"
                    >
                      {autoPrintCupom ? 'Auto' : 'Manual'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Relógio Digital */}
          <div className="hidden xl:flex font-mono text-[14px] font-bold text-white bg-black/40 px-2.5 py-1 rounded-lg border border-white/15 items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-slate-300" />
            <span>{currentTime.toLocaleTimeString('pt-BR')}</span>
          </div>

          {/* ========================================================= */}
          {/* DISPLAY TOTALIZADOR GIGANTE NO TOPO DIREITO (DESTAQUE MÁXIMO) */}
          {/* ========================================================= */}
          <div className="bg-gradient-to-br from-slate-950 via-[#07241d] to-[#041a15] border-2 border-emerald-400/90 rounded-xl px-3.5 py-1 sm:py-1.5 shadow-lg shadow-emerald-950/50 flex items-center gap-3">
            <div className="text-right">
              <div className="text-[13px] font-black uppercase tracking-wider text-emerald-200 flex items-center justify-end gap-1">
                <ShoppingCart className="w-3 h-3 text-emerald-400" />
                <span>TOTAL A PAGAR</span>
              </div>
              <div className="text-[13px] text-slate-300 font-mono font-medium">
                {totalQuantity} un • {cart.length} itens
              </div>
            </div>
            <div className="h-8 w-[2px] bg-emerald-500/30" />
            <div className="font-mono font-black text-3xl sm:text-4xl text-emerald-300 tracking-tight drop-shadow select-all">
              R$ {totalFinal.toFixed(2)}
            </div>
          </div>
        </div>
      </header>

      {/* ========================================================================= */}
      {/* BANNER PERSISTENTE DE PEDIDOS DO WHATSAPP (CLAUDIO - Issue #52) */}
      <PdvPedidosClaudioBanner
        operatorName={currentSeller?.name || userName || 'Operador PDV'}
        onNotify={(msg, type = 'info') => addToast(msg, type)}
        onLoadPedidoToCart={applyClaudioPedidoToCart}
      />

      {/* NÍVEL 2: BARRA DE ATALHOS RÁPIDOS DE VENDA & MENU DESKTOP "MAIS OPÇÕES" */}
      {/* ========================================================================= */}
      <nav className="bg-gradient-to-r from-[#0d2a4a] via-[#103660] to-[#0c2e26] border-b-2 border-emerald-500/60 px-3 sm:px-4 py-1.5 flex flex-wrap items-center justify-between gap-2 shadow-sm shrink-0 text-white">
        {/* Lado Esquerdo: Guias do Terminal (PDV Principal + Assistente de Pedido) e Ações Rápidas */}
        <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
          {/* Seletor de Guias Principais */}
          <div className="inline-flex items-center rounded-lg bg-black/35 p-0.5 border border-white/20 mr-1">
            <button
              type="button"
              onClick={() => {
                setActivePdvTab('PDV');
                setTimeout(() => focusBarcodeInput(), 60);
              }}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-sm font-black transition cursor-pointer ${
                activePdvTab === 'PDV'
                  ? 'bg-emerald-500 text-slate-950 shadow-sm'
                  : 'text-slate-200 hover:bg-white/10'
              }`}
              title="Guia principal de vendas e caixa"
            >
              <ShoppingCart size={13} />
              <span>PDV / Caixa</span>
            </button>
            <button
              type="button"
              onClick={() => {
                fetchPreSales();
                setActivePdvTab('ASSISTENTE');
              }}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-sm font-black transition cursor-pointer ${
                activePdvTab === 'ASSISTENTE'
                  ? 'bg-indigo-400 text-slate-950 shadow-sm'
                  : 'text-slate-200 hover:bg-white/10'
              }`}
              title="Assistente de Pedido: montar orçamento com quantidades e transformar em venda"
            >
              <FileText size={13} />
              <span>Assistente de Pedido</span>
              {preSalesList.length > 0 && (
                <span className="bg-indigo-700 text-white font-black px-1.5 py-0.2 rounded-full text-[13px]">
                  {preSalesList.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setActivePdvTab('TRIAGEM')}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-sm font-black transition cursor-pointer ${
                activePdvTab === 'TRIAGEM'
                  ? 'bg-teal-400 text-slate-950 shadow-sm'
                  : 'text-slate-200 hover:bg-white/10'
              }`}
              title="Indicação por Sintomas: perguntas guiadas até encontrar medicamentos em estoque na farmácia"
            >
              <Stethoscope size={13} />
              <span>Indicação / Sintomas</span>
            </button>
          </div>

          {/* [F2] Buscar Produto */}
          <button
            onClick={() => {
              setIsSearchOpen(true);
              setTimeout(() => searchInputRef.current?.focus(), 100);
            }}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 border border-white/20 text-sm font-bold transition shadow-sm cursor-pointer group"
            title="Abrir Catálogo / Pesquisa Inteligente de Produtos (F2)"
          >
            <kbd className="bg-black/40 text-emerald-300 font-black px-1.5 py-0.5 rounded text-[13px] font-mono group-hover:bg-emerald-500 group-hover:text-slate-950 transition-colors">F2</kbd>
            <span>Buscar Produto</span>
          </button>

          {/* [F6] Desconto Geral */}
          <button
            onClick={handleOpenDiscountModal}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 text-sm font-bold transition shadow-sm cursor-pointer group"
            title="Aplicar Desconto Geral no Cupom em % ou R$ (F6)"
          >
            <kbd className="bg-amber-400 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F6</kbd>
            <span>Desconto</span>
          </button>

          {/* [F7] Orçamentos do Balcão */}
          <button
            onClick={() => {
              fetchPreSales();
              setIsPreSaleModalOpen(true);
            }}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/40 text-indigo-200 text-sm font-bold transition shadow-sm cursor-pointer group"
            title="Salvar Carrinho como Orçamento ou Puxar Orçamento Aberto para Venda (F7)"
          >
            <kbd className="bg-indigo-400 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F7</kbd>
            <span>Orçamentos</span>
            {preSalesList.length > 0 && (
              <span className="bg-indigo-500 text-white font-black px-1.5 py-0.2 rounded-full text-[13px]">
                {preSalesList.length}
              </span>
            )}
          </button>

          {/* Caderninho do PDV */}
          <button
            type="button"
            onClick={() => {
              fetchCaderninhoSummary();
              setIsCaderninhoModalOpen(true);
            }}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 text-sm font-bold transition shadow-sm cursor-pointer group"
            title={
              caderninhoSummary.overduePeopleCount > 0
                ? `Caderninho do PDV (${caderninhoSummary.overduePeopleCount} pessoa(s) com anotação há mais de 2 dias)`
                : 'Abrir Caderninho do PDV (anotações rápidas e recebimentos)'
            }
          >
            <BookOpen size={13} />
            <span>Caderninho</span>
            {caderninhoSummary.openPeopleCount > 0 && (
              <span
                className={`font-black px-1.5 py-0.2 rounded-full text-[13px] ${
                  caderninhoSummary.overduePeopleCount > 0
                    ? 'bg-red-500 text-white animate-pulse'
                    : 'bg-amber-500 text-slate-950'
                }`}
              >
                {caderninhoSummary.openPeopleCount}
              </span>
            )}
          </button>

          {/* Guia Farmacêutico & Posologia (sem precisar pesquisar no Google) */}
          <button
            type="button"
            onClick={() => openPosologyModal(null)}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-teal-500/20 hover:bg-teal-500/30 border border-teal-400/50 text-teal-100 text-sm font-bold transition shadow-sm cursor-pointer"
            title="Abrir Guia Farmacêutico: princípio ativo, posologia, interações, equivalentes em estoque e dúvidas clínicas"
          >
            <Pill size={13} className="text-teal-300" />
            <span>Guia Farmacêutico</span>
          </button>

          {/* [F4] Suprimento / Sangria de Caixa (visível na barra superior) */}
          <button
            type="button"
            onClick={() => {
              setMovementType('SUPRIMENTO');
              fetchRecentMovements();
              setIsCashMovementModalOpen(true);
            }}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-100 text-sm font-bold transition shadow-sm cursor-pointer"
            title="Lançar Suprimento (colocar troco/dinheiro no caixa) ou Sangria (retirada) [F4]"
          >
            <kbd className="bg-emerald-400 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F4</kbd>
            <span>Suprimento / Sangria</span>
          </button>

          {/* [F8] Finalizar Venda */}
          <button
            onClick={() => handleStartCheckout()}
            disabled={cart.length === 0}
            className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-sm font-black border border-emerald-400 shadow-md transition cursor-pointer group"
            title="Finalizar Venda e Receber Pagamento (F8)"
          >
            <kbd className="bg-white text-emerald-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F8</kbd>
            <span>Finalizar Venda</span>
          </button>

          {/* [F9] Histórico de Vendas & Cancelamentos */}
          <button
            onClick={handleOpenRecentSales}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 border border-white/20 text-sm font-bold transition shadow-sm cursor-pointer group"
            title="Histórico de Vendas, Reimpressão de Cupons e Cancelamentos do Dia (F9)"
          >
            <kbd className="bg-slate-300 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F9</kbd>
            <span>Vendas do Dia</span>
          </button>

          {/* [ESC] Cancelar Cupom */}
          {cart.length > 0 && (
            <button
              onClick={() => setIsClearCartModalOpen(true)}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-rose-600/30 hover:bg-rose-600/50 border border-rose-400/50 text-rose-200 text-sm font-bold transition cursor-pointer"
              title="Cancelar cupom e limpar todos os itens atuais (ESC)"
            >
              <kbd className="bg-rose-500 text-white font-black px-1.5 py-0.5 rounded text-[13px] font-mono">ESC</kbd>
              <span>Cancelar Cupom</span>
            </button>
          )}
        </div>

        {/* Lado Direito: Menu Dropdown "Mais Opções" */}
        <div className="relative flex items-center gap-1.5" ref={moreOptionsMenuRef}>
          <button
            onClick={() => setIsMoreOptionsMenuOpen(prev => !prev)}
            className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-white/15 hover:bg-white/25 border border-white/30 text-white text-sm font-black transition cursor-pointer shadow-sm"
            title="Mais Opções e Configurações do Terminal"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-amber-300" />
            <span>Mais Opções</span>
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isMoreOptionsMenuOpen ? 'rotate-180' : ''}`} />
          </button>

          {/* Dropdown Menu Suspenso estilo Shadcn */}
          {isMoreOptionsMenuOpen && (
            <div className="absolute right-0 top-full mt-2 w-64 bg-slate-900/95 backdrop-blur-md border border-slate-700/80 rounded-xl shadow-2xl p-1.5 z-50 text-slate-200 animate-in fade-in zoom-in-95 duration-150">
              <div className="text-[13px] font-black uppercase tracking-wider text-slate-200 px-2 py-1.5 border-b border-slate-600">
                Ações Administrativas
              </div>

              {/* Catálogo Geral */}
              <button
                onClick={() => {
                  setIsMoreOptionsMenuOpen(false);
                  if (onNavigate) {
                    onNavigate('erp-produtos');
                  } else {
                    setIsSearchOpen(true);
                  }
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-sm font-bold transition text-slate-200 hover:text-emerald-300"
              >
                <Package className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>Catálogo Geral de Produtos</span>
              </button>

              {/* Produtos Expressos */}
              {onNavigate && (
                <button
                  onClick={() => {
                    setIsMoreOptionsMenuOpen(false);
                    onNavigate('erp-express-products');
                  }}
                  className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-sm font-bold transition text-slate-200 hover:text-amber-300"
                >
                  <div className="flex items-center gap-2">
                    <Zap className="w-4 h-4 text-amber-400 shrink-0" />
                    <span>Produtos Expressos</span>
                  </div>
                  {pendingExpressCount > 0 && (
                    <span className="bg-amber-500 text-slate-950 font-black px-1.5 py-0.2 rounded-full text-[13px]">
                      {pendingExpressCount}
                    </span>
                  )}
                </button>
              )}

              {/* Produtos Recusados (Análise de Preço fora de mercado) */}
              <button
                onClick={() => {
                  setIsMoreOptionsMenuOpen(false);
                  setIsRejectedListOpen(true);
                }}
                className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-sm font-bold transition text-slate-200 hover:text-amber-300"
              >
                <div className="flex items-center gap-2">
                  <ThumbsDown className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>Produtos Recusados (Preço)</span>
                </div>
                {rejectedPendingCount > 0 && (
                  <span className="bg-rose-500 text-white font-black px-1.5 py-0.2 rounded-full text-[13px]">
                    {rejectedPendingCount}
                  </span>
                )}
              </button>

              {/* Promoções & Preços Escalonados */}
              <button
                onClick={() => {
                  setIsMoreOptionsMenuOpen(false);
                  setIsPromotionsModalOpen(true);
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-sm font-bold transition text-slate-200 hover:text-amber-300"
              >
                <Sparkles className="w-4 h-4 text-amber-400 shrink-0" />
                <span>Promoções & Escalonados</span>
              </button>

              {/* SNGPC / Portaria 344 */}
              <button
                onClick={() => {
                  setIsMoreOptionsMenuOpen(false);
                  if (controlledItemsInCart.length > 0) {
                    setIsControlledRecipeOpen(true);
                  } else {
                    addToast('Controle Sanitário Portaria 344 / SNGPC Ativo no Caixa.', 'info');
                  }
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-sm font-bold transition text-slate-200 hover:text-teal-300"
              >
                <ShieldCheck className="w-4 h-4 text-teal-400 shrink-0" />
                <span>Controle SNGPC / Portaria 344</span>
              </button>

              <div className="h-[1px] bg-slate-800 my-1" />

              {/* Sincronizar Digifarma */}
              <button
                onClick={() => {
                  setIsMoreOptionsMenuOpen(false);
                  handleSyncDigifarmaCatalog();
                }}
                disabled={isSyncingCatalog}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-sm font-bold transition text-slate-200 hover:text-sky-300 disabled:opacity-50"
              >
                <RefreshCw className={`w-4 h-4 text-sky-400 shrink-0 ${isSyncingCatalog ? 'animate-spin' : ''}`} />
                <span>{isSyncingCatalog ? 'Sincronizando...' : 'Sincronizar Digifarma'}</span>
              </button>

              {/* Instalar Desktop */}
              <button
                onClick={() => {
                  setIsMoreOptionsMenuOpen(false);
                  setIsInstallAppModalOpen(true);
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-sm font-bold transition text-slate-200 hover:text-emerald-300"
              >
                <Download className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>Instalar no Desktop</span>
              </button>

              {/* Tela Cheia F11 */}
              <button
                onClick={() => {
                  setIsMoreOptionsMenuOpen(false);
                  toggleFullscreen();
                }}
                className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-left text-sm font-bold transition text-slate-200"
              >
                <div className="flex items-center gap-2">
                  {isFullscreen ? <Minimize2 className="w-4 h-4 text-amber-300 shrink-0" /> : <Maximize2 className="w-4 h-4 text-emerald-300 shrink-0" />}
                  <span>{isFullscreen ? 'Sair de Tela Cheia' : 'Modo Tela Cheia'}</span>
                </div>
                <kbd className="bg-slate-800 text-slate-200 px-1.5 py-0.5 rounded text-[13px] font-mono">F11</kbd>
              </button>

              <div className="h-[1px] bg-slate-800 my-1" />

              {/* Sair do Caixa */}
              <button
                onClick={() => {
                  setIsMoreOptionsMenuOpen(false);
                  localStorage.setItem('belinha_current_view', 'dashboard');
                  if (onNavigate) {
                    onNavigate('dashboard');
                  } else {
                    window.location.hash = '';
                    window.location.pathname = '/';
                  }
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-rose-950/50 text-left text-sm font-bold transition text-rose-300 hover:text-rose-200"
              >
                <LogOut className="w-4 h-4 text-rose-400 shrink-0" />
                <span>Sair do Caixa</span>
              </button>
            </div>
          )}
        </div>
      </nav>

      {/* AVISO DE OPERAÇÃO SEM INTERNET / CONTINGÊNCIA OFFLINE */}
      {isOfflineMode && (
        <div className="bg-amber-500 text-slate-950 px-3 sm:px-4 py-1.5 flex flex-wrap items-center justify-between gap-2 text-sm font-black shadow-md shrink-0 border-b border-amber-600">
          <div className="flex items-center gap-2">
            <WifiOff className="w-4 h-4 text-slate-950 shrink-0 animate-pulse" />
            <span>MODO SEM INTERNET ATIVADO: Frente de Caixa operando 100% offline. Cupons fiscais saem direto em Contingência com QR-Code SEFAZ.</span>
          </div>
          <button
            onClick={() => toggleOfflineMode(false)}
            className="px-2.5 py-0.5 rounded bg-slate-950 hover:bg-slate-800 text-amber-300 text-[13px] font-bold uppercase transition cursor-pointer"
          >
            Voltar para Modo Online
          </button>
        </div>
      )}

      {/* AVISO DE SESSÃO EXPIRADA (EXIGE REVALIDAÇÃO DE CHAVE NO TERMINAL) */}
      {isSessionExpired && (
        <div className="bg-rose-600 text-white px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-sm font-black shadow-md shrink-0 border-b border-rose-700">
          <div className="flex items-center gap-2">
            <Lock className="w-4 h-4 text-amber-200 shrink-0 animate-pulse" />
            <span>
              SESSÃO DO TERMINAL EXPIRADA: A leitura de produtos está pausada até revalidar sua chave de acesso (seu carrinho está preservado).
            </span>
          </div>
          <button
            type="button"
            onClick={handleOpenSellerModal}
            className="px-3 py-1 rounded-lg bg-slate-950 hover:bg-slate-800 text-amber-300 text-[14px] font-black uppercase transition cursor-pointer flex items-center gap-1.5 shadow-sm"
          >
            <Key className="w-3.5 h-3.5" />
            Reativar Caixa [F5]
          </button>
        </div>
      )}

      {/* 2. BANNER TEMÁTICO DE RETENÇÃO DE RECEITA CONTROLADA (AMARELA / AZUL / BRANCA / CREME) */}
      {dominantRecipe && (
        <div className={`flex flex-wrap items-center justify-between gap-3 px-4 py-1.5 font-black transition-all shrink-0 ${dominantRecipe.banner}`}>
          <div className="flex items-center gap-2.5">
            <span className="text-lg animate-pulse">⚠️</span>
            <div>
              <p className="text-[13px] uppercase tracking-wider opacity-90">Controle Sanitário & Retenção de Receita (Portaria 344 / Anvisa)</p>
              <h2 className="text-sm font-black tracking-tight">{dominantRecipe.label}</h2>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {controlledRecipesData ? (
              <span className="bg-emerald-900/40 text-current px-3 py-1 rounded-lg text-sm font-black uppercase flex items-center gap-1.5 border border-current/20">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-300" />
                Receita Vinculada ({controlledRecipesData.length} {controlledRecipesData.length === 1 ? 'item' : 'itens'})
              </span>
            ) : (
              <span className="bg-black/20 text-current px-3 py-1 rounded-lg text-sm font-black uppercase">
                Médico, Lote e Comprador exigidos ao finalizar
              </span>
            )}
            <button
              onClick={() => setIsControlledRecipeOpen(true)}
              className="px-3 py-1 rounded-lg bg-white/25 hover:bg-white/35 text-current text-sm font-black transition-all border border-current/30 shadow-sm cursor-pointer"
            >
              {controlledRecipesData ? 'Editar Receita' : 'Preencher Receita Agora'}
            </button>
          </div>
        </div>
      )}

      {/* 3. WORKSPACE CENTRAL EM TELA CHEIA: GUIA PRINCIPAL (PDV), ASSISTENTE DE PEDIDO OU INDICAÇÃO POR SINTOMAS */}
      {activePdvTab === 'ASSISTENTE' ? (
        <OrderAssistantTab
          preSalesList={preSalesList}
          isLoadingPreSales={isLoadingPreSales}
          operatorName={currentSeller?.name || currentUser?.name || 'Caixa'}
          sellerId={currentSeller?.id || null}
          onRefreshPreSales={fetchPreSales}
          onConvertDraftToSale={handleConvertAssistantDraftToSale}
          onConvertPreSaleToSale={handleImportPreSale}
          onCancelPreSale={handleCancelPreSale}
          onOpenPosology={openPosologyModal}
        />
      ) : activePdvTab === 'TRIAGEM' ? (
        <SymptomTriageTab
          operatorName={currentSeller?.name || currentUser?.name || 'PDV'}
          onAddProductToCart={handleAddTriageProductToCart}
          onOpenPosology={openPosologyModal}
        />
      ) : (
      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-2.5 p-2.5 overflow-hidden bg-[#e8eef5] min-h-0">
        
        {/* COLUNA ESQUERDA: LEITOR EAN + VISOR DO ÚLTIMO ITEM BIPADO + TABELA CLÍNICA DO CUPOM (8 de 12 Colunas) */}
        <section className="lg:col-span-7 xl:col-span-8 flex flex-col gap-2 min-h-0 overflow-hidden">
          
          {/* BLOCO DE BIPAGEM + VISOR DIGITAL DO ÚLTIMO ITEM BIPADO */}
          <div ref={barcodeBlockRef} className="bg-white rounded-xl border border-slate-400 shadow-sm p-2.5 relative shrink-0">
            <form onSubmit={handleBarcodeSubmit} className="relative flex items-center gap-2">
              <div className="relative flex-1">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none">
                  <Barcode className="h-5 w-5 text-[#0f3460]" />
                </div>
                <input
                  ref={barcodeInputRef}
                  type="text"
                  value={barcodeInput}
                  onChange={(e) => setBarcodeInput(e.target.value)}
                  placeholder="Bipe o código de barras (EAN), digite o nome ou use multiplicador (Ex: 3*789...)"
                  className="w-full pl-11 pr-24 py-2.5 bg-slate-50 focus:bg-white text-[#0b2545] font-mono text-base sm:text-lg rounded-lg border-2 border-[#0f3460]/30 focus:outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-500/20 placeholder-slate-600 font-black transition-all"
                  autoFocus
                />
                <div className="absolute right-1.5 top-1.5 bottom-1.5 flex items-center gap-1">
                  <button
                    type="submit"
                    className="px-3 h-full bg-[#0f3460] hover:bg-[#164985] text-white rounded-md text-sm font-black uppercase tracking-wider transition-all cursor-pointer"
                  >
                    Enter
                  </button>
                </div>
              </div>

              <button 
                type="button"
                onClick={() => {
                  setIsSearchOpen(true);
                  setTimeout(() => searchInputRef.current?.focus(), 100);
                }}
                className="px-3.5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-black rounded-lg border border-emerald-700 flex items-center gap-1.5 shadow-sm shrink-0 cursor-pointer transition-all"
                title="Abrir Busca de Equivalentes (Referência, Genérico, Similar) e Catálogo (F1/F2)"
              >
                <Search className="w-4 h-4" />
                <span className="hidden sm:inline">Equivalentes / Busca</span>
                <kbd className="text-[13px] bg-black/25 px-1.5 py-0.5 rounded font-mono">F2</kbd>
              </button>

              <button
                type="button"
                onClick={() => openPosologyModal(null)}
                className="px-3 py-2.5 bg-teal-700 hover:bg-teal-600 text-white text-sm font-black rounded-lg border border-teal-800 flex items-center gap-1.5 shadow-sm shrink-0 cursor-pointer transition-all"
                title="Pesquisar princípio ativo, posologia, interações e equivalentes no Guia Farmacêutico"
              >
                <Pill className="w-4 h-4 text-teal-200" />
                <span className="hidden md:inline">Pesquisar Guia / Bula</span>
              </button>
            </form>

            {/* Menu Suspenso de Autocomplete Clínico ao Vivo */}
            {autocompleteResults.length > 0 && (
              <div className="absolute left-2.5 right-2.5 top-14 z-30 bg-white border-2 border-[#0f3460] rounded-xl shadow-2xl max-h-80 overflow-y-auto divide-y divide-slate-300 animate-in fade-in zoom-in-95 duration-100">
                <div className="sticky top-0 z-10 bg-slate-100/95 backdrop-blur-xs px-2.5 py-1 flex items-center justify-between text-[13px] font-bold text-slate-800 border-b border-slate-300">
                  <span>{autocompleteResults.length} resultado(s) — clique fora ou Esc para fechar</span>
                  <button
                    type="button"
                    onClick={() => {
                      closeAutocompleteDropdown();
                      focusBarcodeInput();
                    }}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white hover:bg-slate-200 border border-slate-400 text-slate-700 font-black cursor-pointer"
                    title="Fechar lista de busca (Esc)"
                  >
                    <X className="w-3 h-3" />
                    <span>Fechar</span>
                  </button>
                </div>
                {autocompleteResults.map((prod) => (
                  <div
                    key={prod.code}
                    onClick={() => {
                      addItemToCart(prod, 1);
                      setBarcodeInput('');
                      setAutocompleteResults([]);
                      focusBarcodeInput();
                    }}
                    className="p-2.5 hover:bg-blue-50 flex items-center justify-between transition-colors group cursor-pointer"
                  >
                    <div>
                      <div className="flex items-center space-x-2">
                        <span className="font-black text-[#0b2545] text-sm sm:text-base group-hover:text-emerald-700">{prod.name}</span>
                        {prod.curve === 'A' && (
                          <span className="bg-emerald-100 text-emerald-800 text-[12px] font-black px-1.5 py-0.5 rounded border border-emerald-300 shrink-0">★ TOP VENDA</span>
                        )}
                        {prod.med_class && prod.med_class !== 'OUTRO' && (
                          <span className={`text-[12px] font-black px-1.5 py-0.5 rounded border shrink-0 ${
                            prod.med_class === 'REFERENCIA'
                              ? 'bg-violet-100 text-violet-900 border-violet-300'
                              : prod.med_class === 'GENERICO'
                                ? 'bg-amber-100 text-amber-900 border-amber-300'
                                : 'bg-sky-100 text-sky-900 border-sky-300'
                          }`}>
                            {(prod.med_class_label || prod.med_class).toUpperCase()}
                          </span>
                        )}
                        {(prod.is_controlado || prod.recipe_type) && (
                          <span className="bg-rose-100 text-rose-800 text-[12px] font-black px-1.5 py-0.5 rounded border border-rose-300 shrink-0">RECEITA</span>
                        )}
                      </div>
                      <div className="text-[14px] text-slate-800 font-mono mt-0.5">
                        Cód: <strong>{String(prod.code).replace(/\.0+$/, '')}</strong> | EAN: {prod.barcode || 'S/N'} | Estoque: <span className={prod.stock_qty > 0 ? 'text-emerald-700 font-black' : 'text-rose-700 font-bold'}>{prod.stock_qty} un</span>
                        {prod.vendas_30d ? <span className="text-blue-700 font-bold ml-1.5">| {prod.vendas_30d} vend./mês</span> : null}
                      </div>
                    </div>
                    <div className="text-right pl-3 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenPriceEdit(prod);
                        }}
                        className="p-1.5 text-emerald-700 hover:text-emerald-700 hover:bg-emerald-50 rounded transition-colors cursor-pointer"
                        title="Editar preço e refletir no Digifarma"
                        aria-label={`Editar preço de ${prod.name}`}
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                      <div>
                      {(() => {
                        const resolved = resolveProductUnitPrice(prod, selectedMethod);
                        return (
                          <>
                            <div className={`font-black font-mono text-base sm:text-lg ${resolved.isCrediarioRule ? 'text-amber-700' : 'text-emerald-700'}`}>
                              R$ {resolved.unitPrice.toFixed(2)}
                            </div>
                            <span className="text-[12px] text-slate-700 uppercase font-bold">
                              {Number(prod.stock_qty) <= 0
                                ? 'Sem estoque • Clique para Incluir'
                                : resolved.isCrediarioRule ? 'Preço Crediário • Incluir' : 'Clique para Incluir'}
                            </span>
                          </>
                        );
                      })()}
                      </div>
                      {Number(prod.stock_qty) <= 0 && (
                        <button
                          type="button"
                          disabled={Boolean(markedShortages[`code:${prod.code}`]) || markingShortageKey === `code:${prod.code}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMarkShortage(prod.name, `code:${prod.code}`);
                          }}
                          className="px-2.5 py-1.5 bg-rose-600 hover:bg-rose-500 disabled:bg-slate-300 disabled:text-slate-800 text-white rounded-lg text-[14px] font-black whitespace-nowrap transition-colors cursor-pointer"
                          title={`Marcar falta de ${prod.name}`}
                        >
                          {markedShortages[`code:${prod.code}`] ? 'Falta marcada ✓' : 'Marcar Falta'}
                        </button>
                      )}
                    </div>
                  </div>
                ))}

                {/* Opção ao final da lista para cadastrar caso não seja nenhum dos itens */}
                {barcodeInput.trim().length >= 2 && (
                  <div
                    onClick={() => {
                      handleOpenUnregisteredModal('', 1, barcodeInput.trim());
                      setBarcodeInput('');
                      setAutocompleteResults([]);
                    }}
                    className="p-2.5 bg-slate-50 hover:bg-slate-100 cursor-pointer flex items-center justify-between transition-colors border-t border-slate-300 text-sm text-slate-700 font-bold"
                  >
                    <div className="flex items-center gap-2">
                      <Plus className="w-4 h-4 text-emerald-700" />
                      <span>Não é nenhum desses? <strong>Cadastrar "{barcodeInput.trim()}" sem código</strong></span>
                    </div>
                    <span className="px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[13px] font-black uppercase">
                      + Criar Produto
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Menu Suspenso de Sugestão Direta quando a busca por texto não encontrar nenhum produto */}
            {autocompleteResults.length === 0 && barcodeInput.trim().length >= 2 && !barcodeInput.includes('*') && isNaN(Number(barcodeInput.trim())) && (
              <div className="absolute left-2.5 right-2.5 top-14 z-30 bg-white border-2 border-emerald-600 rounded-xl shadow-2xl p-3 animate-in fade-in zoom-in-95 duration-100">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-bold text-slate-800">
                      Nenhum produto cadastrado com: <strong className="text-emerald-700 font-mono">"{barcodeInput.trim()}"</strong>
                    </p>
                    <p className="text-[14px] text-slate-700">
                      Deseja cadastrar agora no PDV e enviar diretamente para o Digifarma?
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      handleOpenUnregisteredModal('', 1, barcodeInput.trim());
                      setBarcodeInput('');
                      setAutocompleteResults([]);
                    }}
                    className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-sm font-black uppercase tracking-wider flex items-center gap-1.5 shadow-md cursor-pointer transition shrink-0"
                  >
                    <Plus className="w-4 h-4" />
                    Criar sem código
                  </button>
                </div>
              </div>
            )}

            {/* VISOR DIGITAL DO ÚLTIMO ITEM BIPADO (ESTILO DIGIFARMA / TRIER) */}
            <div className={`mt-2 rounded-lg px-3.5 py-2 border flex flex-wrap items-center justify-between gap-2 transition-all ${
              lastScannedItem
                ? 'bg-gradient-to-r from-[#f0f5ff] via-white to-[#ecfdf5] border-blue-300 shadow-inner'
                : 'bg-slate-100 border-slate-300 text-slate-700'
            }`}>
              {lastScannedItem ? (
                <>
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="bg-[#0f3460] text-white font-mono font-black text-sm px-2 py-1 rounded shrink-0">
                      #{String(cart.length).padStart(2, '0')}
                    </span>
                    <div className="min-w-0">
                      <div className="text-[13px] font-bold uppercase tracking-wider text-blue-800 flex items-center gap-2">
                        <span>Último Item Registrado</span>
                        <span className="font-mono text-slate-700">EAN: {lastScannedItem.barcode || lastScannedItem.code}</span>
                      </div>
                      <div className="text-base sm:text-lg font-black text-[#0b2545] truncate">
                        {lastScannedItem.name}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 font-mono shrink-0 ml-auto">
                    <div className="text-right">
                      <div className="text-[13px] text-slate-700 uppercase font-sans font-bold">Qtd × Unitário</div>
                      <div className="text-sm sm:text-base font-bold text-slate-700">
                        {lastScannedItem.quantity} un × R$ {lastScannedItem.unit_price.toFixed(2)}
                      </div>
                    </div>
                    <div className="h-7 w-[1px] bg-slate-300" />
                    <button
                      type="button"
                      onClick={() =>
                        openPosologyModal({
                          code: lastScannedItem.code,
                          barcode: lastScannedItem.barcode,
                          name: lastScannedItem.name
                        })
                      }
                      className="px-2.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white font-sans text-[14px] font-black flex items-center gap-1.5 shadow-xs cursor-pointer transition-colors shrink-0"
                      title="Ver princípio ativo, posologia, alertas e equivalentes deste medicamento"
                    >
                      <Pill className="w-3.5 h-3.5" />
                      <span>Posologia</span>
                      {posologyStatusMap[lastScannedItem.code] === 'READY' && (
                        <span className="w-2 h-2 rounded-full bg-emerald-300" title="Ficha já salva em cache" />
                      )}
                    </button>
                    <div className="h-7 w-[1px] bg-slate-300" />
                    <div className="text-right">
                      <div className="text-[13px] text-emerald-700 uppercase font-sans font-black">Subtotal Item</div>
                      <div className="text-lg sm:text-lg font-black text-emerald-700">
                        R$ {(() => {
                          const td = getTieredDiscount(lastScannedItem);
                          return (td ? td.promoTotal : lastScannedItem.total_price).toFixed(2);
                        })()}
                      </div>
                    </div>
                  </div>
                </>
              ) : (
                <div className="w-full flex items-center justify-between text-sm font-bold text-slate-700 py-0.5">
                  <span className="flex items-center gap-2">
                    <Package className="w-4 h-4 text-[#0f3460]" />
                    <span>CAIXA LIVRE — AGUARDANDO LEITURA DE CÓDIGO DE BARRAS OU BUSCA POR NOME (F2)</span>
                  </span>
                  <span className="font-mono text-[14px] text-emerald-700 font-black hidden sm:inline">
                    PRONTO PARA VENDA
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* TABELA CLÍNICA DE ITENS NO CUPOM (FUNDO BRANCO, CABEÇALHO AZUL INSTITUCIONAL) */}
          <div className="flex-1 bg-white rounded-xl border border-slate-400 shadow-sm overflow-hidden flex flex-col min-h-0">
            <div className="flex-1 overflow-y-auto min-h-0">
              {cart.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center p-8 text-center space-y-4">
                  <div className="p-6 rounded-2xl bg-slate-50 border border-slate-300 shadow-sm flex flex-col items-center max-w-md">
                    <BelaFarmaLogo size="lg" showSubtext={true} className="mb-2" />
                    <div className="h-[1px] w-48 bg-slate-200 my-2" />
                    <div className="flex items-center gap-2 text-sm font-black text-emerald-700 bg-emerald-50 px-3.5 py-1.5 rounded-full border border-emerald-200">
                      <Zap className="w-3.5 h-3.5 text-emerald-700" />
                      <span>TERMINAL DE CAIXA LIVRE • PRONTO PARA VENDA</span>
                    </div>
                    <p className="text-sm text-slate-700 mt-3 leading-relaxed">
                      Passe o leitor de código de barras ou utilize os botões de função abaixo (<kbd className="text-[#0f3460] font-black bg-white px-1.5 py-0.5 rounded border border-slate-400">F2</kbd> Buscar Produto, <kbd className="text-[#0f3460] font-black bg-white px-1.5 py-0.5 rounded border border-slate-400">F9</kbd> Pré-Venda).
                    </p>
                  </div>
                </div>
              ) : (
                <table className="w-full text-left text-sm border-collapse">
                  <thead className="sticky top-0 bg-[#0f3460] text-white border-b border-[#0b2545] font-sans uppercase tracking-wider z-10 text-[14px]">
                    <tr>
                      <th className="py-2.5 px-2.5 text-center w-14 whitespace-nowrap">Item</th>
                      <th className="py-2.5 px-2.5 w-36 whitespace-nowrap">Código / EAN</th>
                      <th className="py-2.5 px-2.5 whitespace-nowrap">Descrição do Produto</th>
                      <th className="py-2.5 px-2.5 text-center w-32 whitespace-nowrap">Quantidade</th>
                      <th className="py-2.5 px-2.5 text-right w-28 whitespace-nowrap">Vl. Unit (R$)</th>
                      <th className="py-2.5 px-2.5 text-right w-24 whitespace-nowrap">Desc. (R$)</th>
                      <th className="py-2.5 px-2.5 text-right w-32 whitespace-nowrap">Subtotal (R$)</th>
                      <th className="py-2.5 px-2 text-center w-24 whitespace-nowrap">Ações</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-300 font-mono text-slate-800">
                    {cart.map((item, index) => {
                      return (
                        <tr 
                          key={`${item.code}-${index}`} 
                          className={`odd:bg-white even:bg-slate-50/90 hover:bg-blue-50/80 transition-colors group ${
                            item.recipe_type === 'AMARELA' ? '!bg-amber-50 border-l-4 border-amber-500' :
                            item.recipe_type === 'AZUL' ? '!bg-blue-50 border-l-4 border-blue-600' :
                            item.recipe_type === 'CREME' ? '!bg-orange-50/70 border-l-4 border-amber-400' :
                            item.recipe_type === 'BRANCA' ? '!bg-slate-100 border-l-4 border-slate-600' :
                            item.is_unregistered ? '!bg-amber-50/60 border-l-4 border-amber-500' : ''
                          }`}
                        >
                          <td className="py-2 px-2.5 text-center font-bold text-slate-700">{String(index + 1).padStart(2, '0')}</td>
                          <td className="py-2 px-2.5 text-slate-800 font-mono text-[14px] font-semibold">{item.barcode || item.code}</td>
                          <td className="py-2 px-2.5 font-sans">
                            <div className="font-bold text-[#0b2545] flex items-center gap-1.5 flex-wrap text-sm sm:text-[15px]">
                              <span>{item.name}</span>
                              {item.generic && (
                                <span className="text-[12px] bg-amber-100 text-amber-900 font-black px-1.5 py-0.5 rounded border border-amber-300">GEN</span>
                              )}
                              {String(item.code).startsWith('EXP') && (
                                <span className="text-[12px] bg-emerald-100 text-emerald-800 font-bold px-1.5 py-0.5 rounded border border-emerald-300 flex items-center gap-1" title="Cadastrado Expressamente no Caixa (SEM GTIN)">
                                  <Zap className="w-2.5 h-2.5 text-amber-700" />
                                  <span>Expresso • SEM GTIN</span>
                                </span>
                              )}
                              {item.is_unregistered && !String(item.code).startsWith('EXP') && (
                                <span className="text-[12px] bg-amber-100 text-amber-900 font-bold px-1.5 py-0.5 rounded border border-amber-300 flex items-center gap-1">
                                  <span>🏷️</span>
                                  <span>Item Avulso</span>
                                </span>
                              )}
                            </div>
                            <div className="flex items-center space-x-2 mt-0.5 flex-wrap">
                              {selectedMethod === 'CREDIARIO' && item.is_crediario_price && (
                                <span
                                  className="text-[13px] text-amber-900 bg-amber-100 px-1.5 py-0.5 rounded border border-amber-300 font-bold inline-flex items-center gap-1"
                                  title={
                                    (item.crediario_price || 0) > 0
                                      ? `Valor diferenciado no Crediário (À vista: R$ ${(item.cash_unit_price ?? item.unit_price).toFixed(2)})`
                                      : `Promoção exclusiva à vista/cartão não aplicável no Crediário (À vista: R$ ${(item.cash_unit_price ?? item.unit_price).toFixed(2)})`
                                  }
                                >
                                  <span>💳</span>
                                  <span>
                                    Preço Crediário
                                    {item.cash_unit_price !== undefined && Math.abs(item.unit_price - item.cash_unit_price) > 0.004
                                      ? ` (À vista: R$ ${item.cash_unit_price.toFixed(2)})`
                                      : ''}
                                  </span>
                                </span>
                              )}
                              {(() => {
                                const tiered = getTieredDiscount(item);
                                if (tiered) {
                                  return (
                                    <span className="text-[13px] text-amber-900 bg-amber-100 px-1.5 py-0.5 rounded border border-amber-300 font-bold flex items-center gap-1">
                                      <Zap className="w-2.5 h-2.5 text-amber-700" />
                                      <span>{tiered.label} (-R$ {tiered.savings.toFixed(2)})</span>
                                    </span>
                                  );
                                }
                                const suppressedByCrediario = selectedMethod === 'CREDIARIO' && Boolean(
                                  item.is_crediario_price ||
                                  (item.crediario_price || 0) > 0 ||
                                  String(item.promo_vista || '').toUpperCase() === 'S'
                                );
                                const availableRule = suppressedByCrediario ? null : findTieredRuleForProduct(item.code, item.barcode);
                                if (availableRule && item.quantity < availableRule.quantity) {
                                  const normalTotalForPromo = item.unit_price * availableRule.quantity;
                                  const promoSavings = Math.max(0, normalTotalForPromo - availableRule.package_price);
                                  if (promoSavings > 0.009) {
                                    return (
                                      <button
                                        type="button"
                                        onClick={() => handleApplyTieredOffer(item.code, availableRule.quantity, availableRule.package_price)}
                                        className="text-[13px] bg-emerald-600 hover:bg-emerald-700 text-white px-2 py-0.5 rounded-md font-bold flex items-center gap-1 shadow-sm transition-all hover:scale-105 cursor-pointer"
                                        title={`Clique para aplicar: Leve ${availableRule.quantity} por R$ ${availableRule.package_price.toFixed(2)}`}
                                      >
                                        <span>🎁</span>
                                        <span>Leve {availableRule.quantity} por R$ ${availableRule.package_price.toFixed(2)} (Economize R$ {promoSavings.toFixed(2)})</span>
                                      </button>
                                    );
                                  }
                                }
                                return null;
                              })()}
                              {item.recipe_type && (() => {
                                const recipeData = controlledRecipesData?.find(r => r.product_code === item.code);
                                const hasLot = Boolean(recipeData?.batch_lot);
                                return (
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setActiveControlledItem({
                                          code: item.code,
                                          barcode: item.barcode,
                                          name: item.name,
                                          quantity: item.quantity,
                                          unit_price: item.unit_price,
                                          recipe_type: (item.recipe_type || 'BRANCA') as any,
                                          recipe_label: item.recipe_label || 'Receita de Controle Especial'
                                        });
                                        setIsControlledRecipeOpen(true);
                                      }}
                                      className={`text-[12px] font-bold px-1.5 py-0.5 rounded cursor-pointer hover:opacity-80 transition-opacity flex items-center gap-1 ${
                                        item.recipe_type === 'AMARELA' ? 'bg-amber-400 text-amber-950 font-black' :
                                        item.recipe_type === 'AZUL' ? 'bg-blue-600 text-white font-black' :
                                        item.recipe_type === 'CREME' ? 'bg-amber-200 text-amber-950 font-black' : 'bg-slate-700 text-white font-bold'
                                      }`}
                                      title="Clique para abrir ou editar o formulário da receita retida"
                                    >
                                      <span>📋</span>
                                      <span>{item.recipe_label || 'Receita Retida (SNGPC)'}</span>
                                    </button>

                                    {hasLot ? (
                                      <span 
                                        onClick={() => {
                                          setActiveControlledItem({
                                            code: item.code,
                                            barcode: item.barcode,
                                            name: item.name,
                                            quantity: item.quantity,
                                            unit_price: item.unit_price,
                                            recipe_type: (item.recipe_type || 'BRANCA') as any,
                                            recipe_label: item.recipe_label || 'Receita de Controle Especial'
                                          });
                                          setIsControlledRecipeOpen(true);
                                        }}
                                        className="text-[12px] font-mono font-bold bg-emerald-100 text-emerald-800 border border-emerald-300 px-1.5 py-0.5 rounded flex items-center gap-1 cursor-pointer hover:bg-emerald-200"
                                        title="Lote registrado no formulário. Clique para alterar."
                                      >
                                        <CheckCircle2 className="w-3 h-3 text-emerald-700" />
                                        <span>Lote: {recipeData?.batch_lot}</span>
                                        {recipeData?.expiry_date && <span className="text-slate-800 font-normal">({recipeData.expiry_date})</span>}
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setActiveControlledItem({
                                            code: item.code,
                                            barcode: item.barcode,
                                            name: item.name,
                                            quantity: item.quantity,
                                            unit_price: item.unit_price,
                                            recipe_type: (item.recipe_type || 'BRANCA') as any,
                                            recipe_label: item.recipe_label || 'Receita de Controle Especial'
                                          });
                                          setIsControlledRecipeOpen(true);
                                        }}
                                        className="text-[12px] font-bold bg-rose-100 text-rose-800 border border-rose-300 hover:bg-rose-200 px-1.5 py-0.5 rounded flex items-center gap-1 animate-pulse cursor-pointer"
                                        title="Obrigatório informar o lote do medicamento"
                                      >
                                        <AlertTriangle className="w-3 h-3 text-rose-700" />
                                        <span>Lote Obrigatório</span>
                                      </button>
                                    )}
                                  </div>
                                );
                              })()}
                              {item.discount > 0 && (
                                <span className="text-[12px] text-emerald-800 bg-emerald-100 px-1.5 py-0.5 rounded border border-emerald-300 font-bold">
                                  Desconto Fidelidade
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-2 px-2.5 text-center">
                            <div className="inline-flex items-center bg-white border border-slate-400 rounded-md overflow-hidden shadow-2xs">
                              <button 
                                onClick={() => handleUpdateQuantity(index, -1)}
                                className="px-2 py-1 text-slate-800 hover:bg-slate-200 hover:text-slate-900 transition-colors cursor-pointer"
                              >
                                <Minus className="w-3 h-3" />
                              </button>
                              <span className="px-2.5 font-black text-[#0b2545] text-sm">{item.quantity}</span>
                              <button 
                                onClick={() => handleUpdateQuantity(index, 1)}
                                className="px-2 py-1 text-slate-800 hover:bg-slate-200 hover:text-slate-900 transition-colors cursor-pointer"
                              >
                                <Plus className="w-3 h-3" />
                              </button>
                            </div>
                          </td>
                          <td className="py-2 px-2.5 text-right font-mono font-semibold text-slate-700">{item.unit_price.toFixed(2)}</td>
                          <td className="py-2 px-2.5 text-right font-mono font-bold text-amber-700 whitespace-nowrap">
                            {(() => {
                              const tiered = getTieredDiscount(item);
                              const totalItemDiscount = (item.discount * item.quantity) + (tiered ? tiered.savings : 0);
                              return totalItemDiscount > 0 ? `-${totalItemDiscount.toFixed(2)}` : '0.00';
                            })()}
                          </td>
                          <td className="py-2 px-2.5 text-right font-black text-emerald-700 text-sm sm:text-base">
                            {(() => {
                              const tiered = getTieredDiscount(item);
                              const finalItemTotal = tiered ? tiered.promoTotal : item.total_price;
                              return finalItemTotal.toFixed(2);
                            })()}
                          </td>
                          <td className="py-2 px-2 text-center whitespace-nowrap">
                            <div className="inline-flex items-center justify-center gap-1">
                              {!item.is_unregistered && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenPriceEdit({
                                    code: item.code,
                                    barcode: item.barcode,
                                    name: item.name,
                                    sale_price: item.base_sale_price ?? item.unit_price,
                                    promo_price: item.base_promo_price ?? 0
                                  })}
                                  className="p-1.5 text-emerald-700 hover:text-emerald-700 hover:bg-emerald-50 rounded transition-colors cursor-pointer"
                                  title="Editar preço de venda/promoção e refletir no Digifarma"
                                  aria-label={`Editar preço de ${item.name}`}
                                >
                                  <Pencil className="w-4 h-4" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  openPosologyModal({
                                    code: item.code,
                                    barcode: item.barcode,
                                    name: item.name
                                  })
                                }
                                className={`p-1.5 rounded transition-colors cursor-pointer ${
                                  posologyStatusMap[item.code] === 'READY'
                                    ? 'text-teal-700 bg-teal-50 hover:bg-teal-100'
                                    : posologyStatusMap[item.code] === 'NON_MED'
                                      ? 'text-slate-800 hover:text-slate-700 hover:bg-slate-100'
                                      : 'text-teal-700 hover:text-teal-800 hover:bg-teal-50'
                                }`}
                                title={
                                  posologyStatusMap[item.code] === 'READY'
                                    ? 'Ver Posologia e Guia Farmacêutico (ficha salva)'
                                    : posologyStatusMap[item.code] === 'NON_MED'
                                      ? 'Produto classificado como não-medicamento (clique para ver ou editar)'
                                      : 'Consultar Posologia, Princípio Ativo e Equivalentes'
                                }
                                aria-label={`Ver posologia de ${item.name}`}
                              >
                                <Pill className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setRejectTargetItem({ item, index })}
                                className="p-1.5 text-amber-700 hover:text-amber-700 hover:bg-amber-50 rounded transition-colors cursor-pointer"
                                title="Produto Recusado (preço fora de mercado) — registrar para análise"
                                aria-label={`Registrar produto recusado: ${item.name}`}
                              >
                                <ThumbsDown className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleRemoveItem(index)}
                                className="p-1.5 text-slate-700 hover:text-rose-700 hover:bg-rose-50 rounded transition-colors cursor-pointer"
                                title="Remover Item do Cupom"
                                aria-label={`Remover item do cupom: ${item.name}`}
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>

            {/* RODAPÉ DA TABELA DO CUPOM */}
            <div className="bg-slate-100 px-3.5 py-2 border-t border-slate-400 flex items-center justify-between text-sm text-slate-700 shrink-0">
              <div className="flex items-center space-x-5">
                <span>Volumes Totais: <strong className="text-[#0b2545] font-black">{totalQuantity} un</strong></span>
                <span>Itens no Cupom: <strong className="text-[#0b2545] font-black">{cart.length} produto(s)</strong></span>
                {totalDiscount > 0 && (
                  <span className="text-emerald-700 font-bold">
                    Economia no Cupom: <strong>R$ {totalDiscount.toFixed(2)}</strong>
                  </span>
                )}
              </div>
              {cart.length > 0 && (
                <button 
                  onClick={() => setIsClearCartModalOpen(true)}
                  className="px-2.5 py-1 bg-white hover:bg-rose-50 text-rose-700 font-bold rounded-md border border-rose-300 transition-colors flex items-center gap-1 shadow-2xs cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5 text-rose-700" />
                  <span>Cancelar Cupom (ESC)</span>
                </button>
              )}
            </div>
          </div>
        </section>

        {/* COLUNA DIREITA: CLIENTE, RESUMO FINANCEIRO, PAGAMENTO RÁPIDO E VISOR DE TOTAL (4 de 12 Colunas) */}
        <section className="lg:col-span-5 xl:col-span-4 flex flex-col gap-2 min-h-0 overflow-y-auto pr-0.5">
          
          {/* CARD 1: CLIENTE / CONVÊNIO / CREDIÁRIO (F3) */}
          <div className="bg-white rounded-xl border border-slate-400 p-3 shadow-sm shrink-0">
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center space-x-2 text-sm font-black text-[#0b2545] uppercase tracking-wide">
                <UserCheck className="w-4 h-4 text-emerald-700" />
                <span>Cliente / Fidelidade / Crediário</span>
              </div>
              <button
                onClick={() => setIsCustomerModalOpen(true)}
                className="text-[13px] bg-[#0f3460] text-white font-bold px-2 py-0.5 rounded hover:bg-[#164985] transition cursor-pointer"
              >
                F3 Buscar
              </button>
            </div>

            {isCustomerIdentified ? (
              <div className="bg-emerald-50/70 p-2.5 rounded-lg border border-emerald-300 flex items-start justify-between">
                <div>
                  <div className="font-black text-sm sm:text-base text-[#0b2545]">
                    {selectedCustomer ? selectedCustomer.name : (customerNameInput || 'Consumidor Identificado')}
                  </div>
                  <div className="text-[14px] text-slate-800 font-mono mt-0.5">
                    CPF/CNPJ: {customerCpf || (selectedCustomer?.cpf || 'Não informado')}
                  </div>
                  <div className="flex items-center space-x-2 mt-1.5 text-[13px]">
                    <span className="bg-emerald-600 text-white px-1.5 py-0.5 rounded font-bold">
                      Pontos: {customerPoints} pts
                    </span>
                    <span className="text-slate-800 font-semibold">{convenioNome}</span>
                  </div>

                  {customerCreditInfo && (
                    <div className="mt-2 pt-1.5 border-t border-emerald-200 flex items-center justify-between gap-3 text-[14px]">
                      <div>
                        <span className="text-slate-800">Em Aberto: </span>
                        <span className="text-amber-700 font-mono font-black">R$ {Number(customerCreditInfo.open_debt).toFixed(2)}</span>
                      </div>
                      <div>
                        <span className="text-slate-800">Disponível: </span>
                        <span className={`font-mono font-black ${customerCreditInfo.available_limit > 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                          R$ {Number(customerCreditInfo.available_limit).toFixed(2)}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
                <button 
                  onClick={handleResetCustomer}
                  className="text-[14px] text-rose-700 hover:text-rose-800 underline font-bold cursor-pointer"
                >
                  Trocar
                </button>
              </div>
            ) : (
              <div className="flex space-x-1.5">
                <input
                  type="text"
                  placeholder="Digite o CPF ou Nome do cliente..."
                  value={customerCpf}
                  onChange={(e) => setCustomerCpf(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleIdentifyCustomer(customerCpf);
                    }
                  }}
                  className="flex-1 bg-slate-50 border border-slate-400 rounded-lg px-2.5 py-1.5 text-sm text-slate-800 font-mono font-semibold focus:outline-none focus:bg-white focus:border-[#0f3460] placeholder-slate-600"
                />
                <button 
                  onClick={() => handleIdentifyCustomer(customerCpf)}
                  className="bg-[#0f3460] hover:bg-[#164985] text-white text-sm px-3 py-1.5 rounded-lg font-bold transition-all shadow-2xs cursor-pointer"
                >
                  Vincular
                </button>
              </div>
            )}
          </div>

          {/* CARD 2: RESUMO FINANCEIRO, DESCONTO SEGURO & PAGAMENTO DIRETO */}
          <div className="bg-white rounded-xl border border-slate-400 p-3 shadow-sm flex-1 flex flex-col justify-between space-y-2.5">
            <div className="space-y-2">
              <div className="flex items-center justify-between border-b border-slate-300 pb-1.5">
                <span className="text-sm font-black text-[#0b2545] uppercase tracking-wider flex items-center gap-1.5">
                  <DollarSign className="w-4 h-4 text-emerald-700" />
                  Resumo Financeiro
                </span>
                <button
                  onClick={handleOpenDiscountModal}
                  className="text-[13px] bg-amber-100 hover:bg-amber-200 px-2 py-0.5 rounded border border-amber-300 text-amber-900 font-black cursor-pointer"
                  title="Aplicar Desconto Geral no Cupom (F6)"
                >
                  F6 Desconto
                </button>
              </div>
              
              <div className="space-y-1 text-sm">
                <div className="flex justify-between text-slate-800 font-medium">
                  <span>Subtotal Bruto ({totalQuantity} un)</span>
                  <span className="font-mono text-slate-900 font-bold">R$ {subtotal.toFixed(2)}</span>
                </div>

                <div className="flex justify-between text-slate-800 items-center font-medium">
                  <span className="flex items-center space-x-1">
                    <Tag className="w-3.5 h-3.5 text-amber-700" />
                    <span>Descontos Aplicados</span>
                  </span>
                  <span className={`font-mono font-bold ${totalDiscount > 0 ? 'text-amber-700' : 'text-slate-700'}`}>
                    {totalDiscount > 0 ? `- R$ ${totalDiscount.toFixed(2)}` : 'R$ 0.00'}
                  </span>
                </div>

                {(tieredSavingsTotal > 0 || generalDiscountAmount > 0 || itemDiscounts > 0) && (
                  <div className="flex items-center justify-between text-[13px] text-slate-800 font-mono px-2 py-1 bg-amber-50 rounded border border-amber-200">
                    <span className="font-sans font-semibold">Composição:</span>
                    <span className="text-amber-900 font-bold">
                      {[
                        generalDiscountAmount > 0 ? `R$ ${generalDiscountAmount.toFixed(2)} geral` : null,
                        tieredSavingsTotal > 0 ? `R$ ${tieredSavingsTotal.toFixed(2)} escalonado` : null,
                        itemDiscounts > 0 ? `R$ ${itemDiscounts.toFixed(2)} convênio` : null
                      ].filter(Boolean).join(' + ')}
                    </span>
                  </div>
                )}

                {/* Acesso único ao desconto F6, já mostrando o limite seguro. */}
                <button
                  type="button"
                  onClick={handleOpenDiscountModal}
                  disabled={cart.length === 0}
                  className="w-full py-1.5 px-2.5 rounded-lg bg-gradient-to-r from-emerald-50 via-slate-50 to-amber-50 hover:from-emerald-100 hover:to-amber-100 border border-emerald-300 text-sm font-bold flex items-center justify-between transition-all cursor-pointer disabled:opacity-40"
                  title="Abrir desconto em R$ (F6). O limite seguro usa o piso de custo + 10%."
                >
                  <div className="flex items-center gap-1.5 text-[#0b2545]">
                    <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0" />
                    <span className="text-[14px] font-black">Desconto F6 • Máx seguro:</span>
                  </div>
                  <div className="flex items-center gap-1 font-mono">
                    <span className="text-emerald-700 font-black text-sm">
                      R$ {safeDiscountSummary.maxSafeDiscount.toFixed(2)}
                    </span>
                    <ChevronRight className="w-3.5 h-3.5 text-emerald-700" />
                  </div>
                </button>
              </div>
            </div>

            {/* TIPO DE VENDA: VENDA LOCAL (PADRÃO SEMPRE ATIVO) x ENTREGA */}
            <div className="space-y-1.5 pt-2 border-t border-slate-300">
              <label className="text-[14px] font-black text-[#0b2545] uppercase tracking-wider block">
                Tipo de Atendimento
              </label>
              <div className="grid grid-cols-2 gap-1.5 text-sm">
                <button
                  type="button"
                  onClick={() => {
                    setIsDeliverySale(false);
                    setShowNeighborhoodSuggestions(false);
                  }}
                  className={`flex items-center justify-center gap-1.5 p-2 rounded-lg border-2 font-black transition-all cursor-pointer ${
                    !isDeliverySale
                      ? 'bg-emerald-600 border-emerald-700 text-white shadow-sm ring-2 ring-emerald-500/25'
                      : 'bg-slate-50 border-slate-400 text-slate-800 hover:bg-slate-100'
                  }`}
                  title="Venda realizada presencialmente no balcão (padrão)"
                >
                  <Store className="w-4 h-4 shrink-0" />
                  <span>Venda Local</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsDeliverySale(true);
                    setTimeout(() => deliveryNeighborhoodInputRef.current?.focus(), 60);
                  }}
                  className={`flex items-center justify-center gap-1.5 p-2 rounded-lg border-2 font-black transition-all cursor-pointer ${
                    isDeliverySale
                      ? 'bg-orange-600 border-orange-700 text-white shadow-sm ring-2 ring-orange-500/25'
                      : 'bg-slate-50 border-slate-400 text-slate-800 hover:bg-slate-100'
                  }`}
                  title="Marcar esta venda como Entrega (exige apenas o Bairro — 1 clique)"
                >
                  <Truck className="w-4 h-4 shrink-0" />
                  <span>Entrega</span>
                </button>
              </div>

              {/* Painel Ultra-Ágil de Entrega: Bairros 1 clique + Pesquisa com Autocomplete (Obrigatório) + Canal */}
              {isDeliverySale && (
                <div className="p-2.5 rounded-xl bg-orange-50 border-2 border-orange-300 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-black uppercase tracking-wider text-orange-900 flex items-center gap-1">
                      <MapPin className="w-3.5 h-3.5 text-orange-700" />
                      Bairro da Entrega *
                    </span>
                    {deliveryNeighborhood.trim() ? (
                      <span className="text-[13px] font-black text-emerald-700 bg-emerald-100 border border-emerald-300 px-1.5 py-0.5 rounded">
                        ✓ {deliveryNeighborhood.trim()}
                      </span>
                    ) : (
                      <span className="text-[13px] font-bold text-rose-700">Obrigatório</span>
                    )}
                  </div>

                  {/* Botões de 1 clique com os Bairros Mais Pedidos */}
                  <div className="flex flex-wrap gap-1">
                    {topNeighborhoods.map(bairro => {
                      const active = deliveryNeighborhood.trim().toUpperCase() === bairro.toUpperCase();
                      return (
                        <button
                          key={bairro}
                          type="button"
                          onClick={() => {
                            setDeliveryNeighborhood(bairro);
                            setShowNeighborhoodSuggestions(false);
                          }}
                          className={`px-2 py-1 rounded-md text-[14px] font-bold border transition cursor-pointer ${
                            active
                              ? 'bg-orange-600 border-orange-700 text-white shadow-xs'
                              : 'bg-white border-orange-200 text-orange-950 hover:bg-orange-100'
                          }`}
                        >
                          {bairro}
                        </button>
                      );
                    })}
                  </div>

                  {/* Barra de Pesquisa de Bairro com Autocomplete */}
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-orange-500 absolute left-2.5 top-2 pointer-events-none" />
                    <input
                      ref={deliveryNeighborhoodInputRef}
                      type="text"
                      value={deliveryNeighborhood}
                      onFocus={() => setShowNeighborhoodSuggestions(true)}
                      onBlur={() => setTimeout(() => setShowNeighborhoodSuggestions(false), 160)}
                      onChange={e => {
                        setDeliveryNeighborhood(e.target.value);
                        setShowNeighborhoodSuggestions(true);
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          if (filteredNeighborhoodSuggestions.length > 0 && !deliveryNeighborhood.trim()) {
                            setDeliveryNeighborhood(filteredNeighborhoodSuggestions[0]);
                          }
                          setShowNeighborhoodSuggestions(false);
                        }
                      }}
                      placeholder="Pesquisar ou digitar outro bairro..."
                      className="w-full pl-8 pr-7 py-1.5 bg-white border border-orange-300 focus:border-orange-600 rounded-lg text-sm font-bold text-slate-900 placeholder:text-slate-800 focus:outline-none"
                    />
                    {deliveryNeighborhood && (
                      <button
                        type="button"
                        onClick={() => {
                          setDeliveryNeighborhood('');
                          deliveryNeighborhoodInputRef.current?.focus();
                        }}
                        aria-label="Limpar bairro"
                        className="absolute right-2 top-1.5 text-slate-700 hover:text-slate-700 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}

                    {showNeighborhoodSuggestions && filteredNeighborhoodSuggestions.length > 0 && (
                      <div className="absolute left-0 right-0 top-full mt-1 z-30 bg-white border border-orange-300 rounded-lg shadow-lg max-h-36 overflow-y-auto divide-y divide-slate-100">
                        {filteredNeighborhoodSuggestions.map(b => (
                          <button
                            key={b}
                            type="button"
                            onMouseDown={e => {
                              e.preventDefault();
                              setDeliveryNeighborhood(b);
                              setShowNeighborhoodSuggestions(false);
                            }}
                            className="w-full text-left px-2.5 py-1.5 text-sm font-semibold text-slate-800 hover:bg-orange-50 flex items-center gap-1.5 cursor-pointer"
                          >
                            <MapPin className="w-3 h-3 text-orange-500 shrink-0" />
                            <span>{b}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Canal de Origem (1 clique, opcional) */}
                  <div className="flex items-center justify-between gap-1 pt-1 border-t border-orange-200/80">
                    <span className="text-[13px] font-bold text-orange-900 uppercase shrink-0">Canal:</span>
                    <div className="flex items-center gap-1 flex-wrap justify-end">
                      {([
                        { id: 'WHATSAPP', label: 'WhatsApp' },
                        { id: 'TELEFONE', label: 'Telefone' },
                        { id: 'BALCAO', label: 'Balcão' },
                        { id: 'IFOOD', label: 'iFood' }
                      ] as const).map(ch => (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => setDeliveryChannel(ch.id)}
                          className={`px-2 py-0.5 rounded text-[13px] font-black border transition cursor-pointer ${
                            deliveryChannel === ch.id
                              ? 'bg-slate-900 border-slate-900 text-white'
                              : 'bg-white border-orange-200 text-slate-700 hover:bg-orange-100'
                          }`}
                        >
                          {ch.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* SELEÇÃO DIRETA DA FORMA DE PAGAMENTO */}
            <div className="space-y-2 pt-2 border-t border-slate-300">
              <label className="text-base font-black text-[#0b2545] uppercase tracking-wider block">
                Forma de Pagamento
              </label>
              
              <div className="grid grid-cols-2 gap-2">
                {[
                  { id: 'DINHEIRO', label: 'Dinheiro', icon: Banknote },
                  { id: 'PIX', label: 'PIX QR Code', icon: QrCode },
                  { id: 'CARTAO_DEBITO', label: 'Cartão Débito', icon: CreditCard },
                  { id: 'CARTAO_CREDITO', label: 'Cartão Crédito', icon: CreditCard },
                  { id: 'PIX_DIRETO', label: 'PIX Direto na Conta', icon: Landmark },
                  { id: 'CREDIARIO', label: 'Crediário', icon: BookOpen }
                ].map((method) => {
                  const Icon = method.icon;
                  const isActive = selectedMethod === method.id;
                  return (
                    <button
                      key={method.id}
                      type="button"
                      aria-pressed={isActive}
                      onClick={() => handleSelectPaymentMethod(method.id as any)}
                      className={`flex items-center gap-2.5 min-h-[58px] px-3 py-2.5 rounded-xl border-2 text-base leading-tight font-black text-left transition-all cursor-pointer focus:outline-none focus-visible:ring-4 focus-visible:ring-emerald-500/50 ${
                        isActive
                          ? 'bg-[#0b2545] border-emerald-500 text-white shadow-md ring-4 ring-emerald-500/30'
                          : 'bg-white border-slate-500 text-slate-950 shadow-sm hover:bg-blue-50 hover:border-[#0b2545]'
                      }`}
                    >
                      <Icon className={`w-6 h-6 shrink-0 ${isActive ? 'text-emerald-300' : 'text-[#0b2545]'}`} />
                      <span>{method.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* CAMPOS ESPECÍFICOS POR FORMA DE PAGAMENTO */}
              {selectedMethod === 'DINHEIRO' && (
                <div className="bg-slate-50 p-2.5 rounded-lg border border-slate-400 space-y-1.5">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-[14px] font-bold text-slate-800">Valor Recebido em Espécie:</span>
                    <button
                      type="button"
                      onClick={() => setCashReceived(totalFinal.toFixed(2))}
                      className="text-[13px] font-black text-emerald-700 hover:underline cursor-pointer"
                    >
                      Valor Exato
                    </button>
                  </div>
                  <div className="flex">
                    <span className="flex items-center px-2.5 bg-slate-200 text-slate-700 font-mono font-bold border border-r-0 border-slate-400 rounded-l-md text-sm">R$</span>
                    <input
                      type="text"
                      placeholder={`Ex: ${totalFinal.toFixed(2)}`}
                      value={cashReceived}
                      onChange={(e) => setCashReceived(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleStartCheckout();
                        }
                      }}
                      className="w-full bg-white border border-slate-400 rounded-r-md px-2.5 py-1 font-mono text-[#0b2545] font-black text-base focus:outline-none focus:border-emerald-600"
                    />
                  </div>
                  {cashChange > 0 && (
                    <div className="flex justify-between items-center mt-2 px-3 py-2 rounded-xl bg-emerald-100 border-2 border-emerald-500 shadow-xs">
                      <span className="font-black text-sm uppercase tracking-wide text-emerald-900">
                        TROCO A DEVOLVER:
                      </span>
                      <span className="font-mono font-black text-xl text-emerald-700">
                        R$ {cashChange.toFixed(2)}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {selectedMethod === 'PIX' && (
                <div className="bg-slate-50 p-2 rounded-lg border border-slate-400 text-center flex items-center justify-between gap-2">
                  <div className="text-left">
                    <div className="text-sm font-black text-[#0b2545]">Pagamento Instantâneo PIX</div>
                    <p className="text-[13px] text-slate-700">Confirme o recebimento na maquininha ou conta bancária.</p>
                  </div>
                  <QrCode className="w-8 h-8 text-[#0f3460] shrink-0" />
                </div>
              )}

              {selectedMethod === 'PIX_DIRETO' && (
                <div className="bg-slate-50 p-2 rounded-lg border border-slate-400 text-center flex items-center justify-between gap-2">
                  <div className="text-left">
                    <div className="text-sm font-black text-[#0b2545]">PIX Direto na Conta</div>
                    <p className="text-[13px] text-slate-700">Cliente pagou direto na conta da farmácia (sem maquininha). Cai em "Pix Direto na Conta" no Fechamento de Caixa.</p>
                  </div>
                  <Landmark className="w-8 h-8 text-[#0f3460] shrink-0" />
                </div>
              )}

              {['CARTAO_DEBITO', 'CARTAO_CREDITO'].includes(selectedMethod) && (
                <div className="bg-slate-50 p-2.5 rounded-lg border border-slate-400">
                  <div className="grid grid-cols-2 gap-2 text-sm">
                    <div>
                      <label className="block text-[13px] font-bold text-slate-800 mb-0.5">Bandeira:</label>
                      <select
                        value={cardBrand}
                        onChange={(e) => setCardBrand(e.target.value)}
                        className="w-full bg-white border border-slate-400 rounded-md px-2 py-1 text-sm text-slate-800 font-bold focus:outline-none focus:border-[#0f3460]"
                      >
                        <option value="MASTERCARD">Mastercard</option>
                        <option value="VISA">Visa</option>
                        <option value="ELO">Elo</option>
                        <option value="HIPERCARD">Hipercard</option>
                      </select>
                    </div>

                    {selectedMethod === 'CARTAO_CREDITO' && (
                      <div>
                        <label className="block text-[13px] font-bold text-slate-800 mb-0.5">Parcelas:</label>
                        <select
                          value={installments}
                          onChange={(e) => setInstallments(parseInt(e.target.value, 10))}
                          className="w-full bg-white border border-slate-400 rounded-md px-2 py-1 text-sm text-slate-800 font-bold focus:outline-none focus:border-[#0f3460]"
                        >
                          <option value="1">1x à vista (R$ {totalFinal.toFixed(2)})</option>
                          <option value="2">2x (R$ {(totalFinal / 2).toFixed(2)})</option>
                          <option value="3">3x (R$ {(totalFinal / 3).toFixed(2)})</option>
                        </select>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {selectedMethod === 'CREDIARIO' && (
                <div className="bg-slate-50 p-2.5 rounded-lg border border-slate-400 space-y-1.5">
                  {(() => {
                    const credItems = cart.filter(it => it.is_crediario_price);
                    if (credItems.length === 0) return null;
                    const diffTotal = credItems.reduce(
                      (acc, it) => acc + ((it.unit_price - (it.cash_unit_price ?? it.unit_price)) * it.quantity),
                      0
                    );
                    return (
                      <div className="bg-amber-50 border border-amber-300 text-amber-900 rounded-md px-2 py-1.5 text-[14px] font-bold flex items-center justify-between gap-2">
                        <span>💳 {credItems.length} {credItems.length === 1 ? 'item com preço de Crediário' : 'itens com preço de Crediário'}</span>
                        {Math.abs(diffTotal) > 0.004 && (
                          <span className="font-mono shrink-0">
                            {diffTotal >= 0 ? '+' : '-'}R$ {Math.abs(diffTotal).toFixed(2)}
                          </span>
                        )}
                      </div>
                    );
                  })()}
                  <label className="block text-[13px] font-bold text-slate-800">Cliente do Crediário:</label>
                  <input
                    type="text"
                    value={customerSearch}
                    onChange={(e) => setCustomerSearch(e.target.value)}
                    placeholder="Filtrar clientes cadastrados..."
                    className="w-full bg-white border border-slate-400 rounded-md px-2 py-1 text-sm text-slate-800 font-medium mb-1"
                  />
                  <div className="max-h-20 overflow-y-auto border border-slate-400 rounded-md bg-white divide-y divide-slate-300">
                    {customersList
                      .filter(c => {
                        const q = customerSearch.trim().toLowerCase();
                        if (!q) return true;
                        return (
                          c.name.toLowerCase().includes(q) ||
                          (c.cpf && c.cpf.toLowerCase().includes(q)) ||
                          (c.phone && c.phone.toLowerCase().includes(q))
                        );
                      })
                      .slice(0, 6)
                      .map(c => (
                        <div
                          key={c.id}
                          onClick={() => {
                            setSelectedCustomer(c);
                            setCustomerNameInput(c.name);
                            if (c.cpf) setCustomerCpf(c.cpf);
                            setCrediarioBuyerName('');
                          }}
                          className={`p-1.5 text-sm cursor-pointer font-bold flex justify-between ${
                            selectedCustomer?.id === c.id ? 'bg-[#0f3460] text-white' : 'hover:bg-slate-100 text-slate-700'
                          }`}
                        >
                          <span>{c.name}</span>
                          <span className="font-semibold">{c.phone || c.cpf}</span>
                        </div>
                      ))}
                  </div>
                  {selectedCustomer && (
                    <div className="space-y-1.5 pt-1">
                      <p className="text-[14px] font-bold text-emerald-700">
                        Vinculado: {selectedCustomer.name}
                      </p>
                      <div>
                        <label className="block text-[13px] font-bold text-slate-800 mb-0.5">
                          Comprador / Quem retirou (opcional):
                        </label>
                        <input
                          type="text"
                          value={crediarioBuyerName}
                          onChange={(e) => setCrediarioBuyerName(e.target.value)}
                          placeholder="Ex: Próprio cliente ou familiar"
                          className="w-full bg-white border border-slate-400 rounded-md px-2 py-1 text-sm text-slate-800 font-medium"
                        />
                        {Array.isArray(selectedCustomer.authorized_buyers) && selectedCustomer.authorized_buyers.length > 0 && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {selectedCustomer.authorized_buyers.map((buyer) => (
                              <button
                                key={buyer}
                                type="button"
                                onClick={() => setCrediarioBuyerName(buyer)}
                                className={`px-1.5 py-0.5 rounded text-[13px] font-bold border transition cursor-pointer ${
                                  crediarioBuyerName.toUpperCase() === buyer.toUpperCase()
                                    ? 'bg-[#0f3460] text-white border-[#0f3460]'
                                    : 'bg-white text-slate-700 border-slate-400 hover:bg-slate-100'
                                }`}
                              >
                                {buyer}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* SEÇÃO FISCAL COMPACTA: EMISSÃO NFC-e & CPF NA NOTA */}
              <div className="bg-slate-50 p-2 rounded-lg border border-slate-400 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[14px] font-bold text-[#0b2545] flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
                    Cupom Fiscal NFC-e (SEFAZ)
                  </span>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={emitNfce}
                      onChange={(e) => toggleEmitNfce(e.target.checked)}
                      className="w-3.5 h-3.5 text-emerald-700 rounded border-slate-400 bg-white focus:ring-emerald-500"
                    />
                    <span className="text-[14px] font-bold text-slate-700">
                      Emitir c/ QR-Code
                    </span>
                  </label>
                </div>

                {emitNfce && (
                  <div className="grid grid-cols-2 gap-1.5 pt-1 border-t border-slate-300">
                    <input
                      type="text"
                      value={customerCpf}
                      onChange={(e) => setCustomerCpf(e.target.value)}
                      placeholder="CPF/CNPJ na Nota"
                      className="w-full px-2 py-1 text-[14px] font-mono rounded bg-white border border-slate-400 text-slate-800 placeholder-slate-600 focus:outline-none focus:border-[#0f3460]"
                    />
                    <input
                      type="text"
                      value={customerNameInput}
                      onChange={(e) => setCustomerNameInput(e.target.value)}
                      placeholder="Nome (Opcional)"
                      className="w-full px-2 py-1 text-[14px] font-medium rounded bg-white border border-slate-400 text-slate-800 placeholder-slate-600 focus:outline-none focus:border-[#0f3460]"
                    />
                  </div>
                )}
              </div>
            </div>

            {/* VISOR GIGANTE DO TOTAL A PAGAR + BOTÃO DE FINALIZAÇÃO */}
            <div className="space-y-2 pt-1">
              <div className="bg-[#0b2545] text-white p-3 sm:p-3.5 rounded-xl border-2 border-emerald-500 shadow-md flex items-center justify-between">
                <div>
                  <div className="text-sm sm:text-base text-white uppercase tracking-wider font-black">TOTAL A PAGAR</div>
                  <div className="text-base text-emerald-200 font-bold mt-0.5">
                    {cart.length} {cart.length === 1 ? 'item' : 'itens'} ({totalQuantity} un)
                  </div>
                </div>
                <div className="text-3xl sm:text-4xl xl:text-5xl font-black text-emerald-300 font-mono tracking-tight">
                  R$ {totalFinal.toFixed(2)}
                </div>
              </div>

              <button
                onClick={() => handleStartCheckout()}
                disabled={cart.length === 0 || isProcessing}
                className="w-full py-3.5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-50 text-white font-black text-xl rounded-xl shadow-md transition-all flex items-center justify-center space-x-2 border-2 border-emerald-800 active:scale-[0.99] tracking-wide cursor-pointer"
              >
                {isProcessing ? (
                  <RefreshCw className="w-5 h-5 animate-spin" />
                ) : (
                  <CheckCircle2 className="w-5 h-5" />
                )}
                <span>FINALIZAR VENDA (F8)</span>
              </button>
            </div>
          </div>
        </section>

      </main>
      )}

      {/* 4. BARRA FIXA DE COMANDOS E TECLAS DE FUNÇÃO NO RODAPÉ (ESTILO ERP / DIGIFARMA) */}
      <footer className="bg-[#0b2545] border-t-2 border-[#0f3460] px-3 py-1.5 flex items-center justify-between gap-2 text-sm text-white shrink-0 overflow-x-auto">
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => {
              setIsSearchOpen(true);
              setTimeout(() => searchInputRef.current?.focus(), 100);
            }}
            className="flex items-center gap-1.5 bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded border border-white/15 transition cursor-pointer"
          >
            <kbd className="bg-amber-400 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F2</kbd>
            <span className="font-bold">Buscar Produto</span>
          </button>

          <button
            onClick={() => setIsCustomerModalOpen(true)}
            className="flex items-center gap-1.5 bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded border border-white/15 transition cursor-pointer"
          >
            <kbd className="bg-sky-400 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F3</kbd>
            <span className="font-bold">Cliente / Crediário</span>
          </button>

          <button
            onClick={() => {
              fetchRecentMovements();
              setIsCashMovementModalOpen(true);
            }}
            className="flex items-center gap-1.5 bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded border border-white/15 transition cursor-pointer"
          >
            <kbd className="bg-emerald-400 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F4</kbd>
            <span className="font-bold">Sangria / Suprimento</span>
          </button>

          <button
            onClick={handleOpenSellerModal}
            className="flex items-center gap-1.5 bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded border border-white/15 transition cursor-pointer"
          >
            <kbd className="bg-amber-400 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F5</kbd>
            <span className="font-bold">Vendedor</span>
          </button>

          <button
            onClick={handleOpenDiscountModal}
            className="flex items-center gap-1.5 bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded border border-white/15 transition cursor-pointer"
          >
            <kbd className="bg-amber-400 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F6</kbd>
            <span className="font-bold">Desconto</span>
          </button>

          <button
            onClick={() => {
              fetchPreSales();
              setIsPreSaleModalOpen(true);
            }}
            className="flex items-center gap-1.5 bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded border border-white/15 transition cursor-pointer"
          >
            <kbd className="bg-indigo-300 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F7</kbd>
            <span className="font-bold">Orçamentos</span>
          </button>

          <button
            type="button"
            onClick={() => {
              fetchCaderninhoSummary();
              setIsCaderninhoModalOpen(true);
            }}
            className="flex items-center gap-1.5 bg-amber-500/20 hover:bg-amber-500/30 px-2.5 py-1 rounded border border-amber-400/30 text-amber-200 transition cursor-pointer"
            title="Abrir Caderninho do PDV (pequenas anotações e recebimentos)"
          >
            <BookOpen size={13} className="text-amber-300" />
            <span className="font-bold">Caderninho</span>
            {caderninhoSummary.openPeopleCount > 0 && (
              <span
                className={`font-black px-1.5 py-0.2 rounded-full text-[13px] ${
                  caderninhoSummary.overduePeopleCount > 0
                    ? 'bg-red-500 text-white animate-pulse'
                    : 'bg-amber-400 text-slate-950'
                }`}
              >
                {caderninhoSummary.openPeopleCount}
              </span>
            )}
          </button>

          <button
            onClick={() => handleStartCheckout()}
            disabled={cart.length === 0}
            className="flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 px-2.5 py-1 rounded border border-emerald-400 transition cursor-pointer"
          >
            <kbd className="bg-white text-emerald-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F8</kbd>
            <span className="font-black">Finalizar</span>
          </button>

          <button
            onClick={handleOpenRecentSales}
            className="flex items-center gap-1.5 bg-rose-600/80 hover:bg-rose-500 px-2.5 py-1 rounded border border-rose-400/50 transition cursor-pointer"
          >
            <kbd className="bg-white text-rose-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">F9</kbd>
            <span className="font-bold">Vendas do Dia</span>
          </button>

          <button
            onClick={() => {
              if (cart.length > 0) setIsClearCartModalOpen(true);
            }}
            disabled={cart.length === 0}
            className="flex items-center gap-1.5 bg-white/10 hover:bg-white/20 disabled:opacity-40 px-2.5 py-1 rounded border border-white/15 transition cursor-pointer"
          >
            <kbd className="bg-slate-300 text-slate-950 font-black px-1.5 py-0.5 rounded text-[13px] font-mono">ESC</kbd>
            <span className="font-bold">Limpar</span>
          </button>
        </div>

        <div className="hidden 2xl:flex items-center gap-3 text-[14px] text-slate-300 shrink-0 font-mono">
          <span>Bela Farma Sul Ltda • CNPJ 47.378.578/0001-40</span>
        </div>
      </footer>

      {/* ========================================================================= */}
      {/* MODAL 1: CATÁLOGO DE PRODUTOS / BUSCA AVANÇADA [F1] */}
      {/* ========================================================================= */}
      {isSearchOpen && (
        <div className="fixed inset-0 bg-slate-950/85 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-4xl w-full max-h-[85vh] flex flex-col shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            
            {/* Modal Header */}
            <div className="p-4 border-b border-slate-600 flex items-center justify-between bg-slate-850">
              <div className="flex items-center space-x-2 text-slate-200 font-black text-lg">
                <Search className="w-5 h-5 text-emerald-400" />
                <span>Catálogo de Produtos • Consulta Rápida (F1)</span>
              </div>
              <button 
                onClick={() => {
                  setIsSearchOpen(false);
                  focusBarcodeInput();
                }}
                className="text-slate-200 hover:text-white text-sm bg-slate-800 px-2.5 py-1 rounded-lg border border-slate-700"
              >
                ESC Fechar
              </button>
            </div>

            {/* Input de Busca */}
            <div className="p-4 border-b border-slate-600 bg-slate-900">
              <div className="flex gap-2">
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleSearchByName()}
                  placeholder="Digite o nome, princípio ativo, laboratório ou EAN..."
                  className="flex-1 px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-700 focus:outline-none focus:border-emerald-500 font-bold text-base text-slate-100"
                />
                <button
                  onClick={handleSearchByName}
                  disabled={isSearchingProducts}
                  className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-sm font-black uppercase tracking-wider flex items-center gap-2"
                >
                  {isSearchingProducts ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                  Buscar
                </button>
              </div>
            </div>

            {/* Princípio ativo + filtros rápidos + ações de 1 clique (Issue #49) */}
            {searchHasSearched && (
              <div className="px-4 py-2.5 border-b border-slate-600 bg-slate-900 flex items-center gap-2 overflow-x-auto whitespace-nowrap">
                {searchPrincipioAtivo && (
                  <span className="text-sm font-black text-teal-300 shrink-0">
                    Princípio Ativo: {searchPrincipioAtivo}
                  </span>
                )}
                {([
                  ['TODOS', `Todos (${searchResults.length})`],
                  ['ESTOQUE', `Em Estoque (${searchResults.filter(p => Number(p.stock_qty) > 0).length})`],
                  ['REFERENCIA', `Referência (${searchResults.filter(p => p.med_class === 'REFERENCIA').length})`],
                  ['GENERICO', `Genérico (${searchResults.filter(p => p.med_class === 'GENERICO').length})`],
                  ['SIMILAR', `Similar (${searchResults.filter(p => p.med_class === 'SIMILAR').length})`]
                ] as const).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setSearchFilter(value)}
                    className={`px-2.5 py-1 rounded-lg text-[14px] font-black border transition-colors cursor-pointer shrink-0 ${
                      searchFilter === value
                        ? 'bg-emerald-600 text-white border-emerald-500'
                        : 'bg-slate-800 text-slate-300 border-slate-700 hover:bg-slate-700'
                    }`}
                    title={`Filtrar: ${label}`}
                  >
                    {label}
                  </button>
                ))}
                <span className="flex-1" />
                {searchCanDiscoverAi && (
                  <button
                    type="button"
                    onClick={handleDiscoverPrincipioAi}
                    disabled={isDiscoveringAi}
                    className="px-2.5 py-1 bg-violet-700 hover:bg-violet-600 disabled:opacity-60 text-white rounded-lg text-[14px] font-black flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
                    title="Consultar IA uma única vez e salvar o princípio ativo no cache local"
                  >
                    {isDiscoveringAi ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                    Descobrir princípio ativo (IA)
                  </button>
                )}
                {searchQuery.trim() && (
                  <button
                    type="button"
                    onClick={() => handleMarkShortage(searchQuery.trim(), `termo:${searchQuery.trim().toUpperCase()}`)}
                    disabled={Boolean(markedShortages[`termo:${searchQuery.trim().toUpperCase()}`]) || markingShortageKey === `termo:${searchQuery.trim().toUpperCase()}`}
                    className="px-2.5 py-1 bg-rose-700 hover:bg-rose-600 disabled:bg-slate-700 disabled:text-slate-300 text-white rounded-lg text-[14px] font-black transition-colors cursor-pointer shrink-0"
                    title={`Marcar falta de "${searchQuery.trim()}"`}
                  >
                    {markedShortages[`termo:${searchQuery.trim().toUpperCase()}`]
                      ? 'Falta marcada ✓'
                      : `Marcar falta de '${searchQuery.trim()}'`}
                  </button>
                )}
              </div>
            )}

            {/* Tabela de Produtos */}
            <div className="p-4 flex-1 overflow-y-auto space-y-4">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="bg-slate-800 text-slate-200 border-b border-slate-700 font-mono">
                      <th className="py-2 px-3 whitespace-nowrap">Código / EAN</th>
                      <th className="py-2 px-3 whitespace-nowrap">Nome / Descrição</th>
                      <th className="py-2 px-3 text-center whitespace-nowrap">Estoque</th>
                      <th className="py-2 px-3 text-right whitespace-nowrap">Preço</th>
                      <th className="py-2 px-3 text-center whitespace-nowrap">Ação</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-600 font-mono">
                    {filteredSearchResults.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-8 text-center text-slate-200 font-sans">
                          {searchResults.length > 0 ? (
                            'Nenhum produto neste filtro.'
                          ) : searchHasSearched && searchQuery.trim() ? (
                            <div className="max-w-md mx-auto space-y-3">
                              <p className="text-base font-medium text-slate-300">
                                Nenhum produto encontrado com "{searchQuery}".
                              </p>
                              <div className="flex flex-wrap items-center justify-center gap-2">
                                {searchCanDiscoverAi && (
                                  <button
                                    type="button"
                                    onClick={handleDiscoverPrincipioAi}
                                    disabled={isDiscoveringAi}
                                    className="px-4 py-2 bg-violet-700 hover:bg-violet-600 disabled:opacity-60 text-white font-black text-sm rounded-xl inline-flex items-center gap-2 shadow-md transition cursor-pointer"
                                    title="Consultar IA uma única vez e salvar o princípio ativo no cache local"
                                  >
                                    {isDiscoveringAi ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                                    Descobrir princípio ativo (IA)
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleMarkShortage(searchQuery.trim(), `termo:${searchQuery.trim().toUpperCase()}`)}
                                  disabled={Boolean(markedShortages[`termo:${searchQuery.trim().toUpperCase()}`])}
                                  className="px-4 py-2 bg-rose-700 hover:bg-rose-600 disabled:bg-slate-700 disabled:text-slate-300 text-white font-black text-sm rounded-xl inline-flex items-center gap-2 shadow-md transition cursor-pointer"
                                  title={`Marcar falta de "${searchQuery.trim()}"`}
                                >
                                  {markedShortages[`termo:${searchQuery.trim().toUpperCase()}`]
                                    ? 'Falta marcada ✓'
                                    : `Marcar falta de '${searchQuery.trim()}'`}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setIsSearchOpen(false);
                                    handleOpenUnregisteredModal('', 1, searchQuery.trim());
                                  }}
                                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-black text-sm rounded-xl inline-flex items-center gap-2 shadow-md transition cursor-pointer"
                                >
                                  <Plus className="w-4 h-4" />
                                  Cadastrar "{searchQuery}" sem código de barras
                                </button>
                              </div>
                            </div>
                          ) : (
                            'Digite o termo de busca acima e clique em Buscar.'
                          )}
                        </td>
                      </tr>
                    ) : (
                      filteredSearchResults.map((prod) => (
                        <tr
                          key={prod.code}
                          tabIndex={0}
                          onClick={() => {
                            addItemToCart(prod, 1);
                            setIsSearchOpen(false);
                            focusBarcodeInput();
                          }}
                          onKeyDown={(e) => {
                            if (e.key !== 'Enter') return;
                            addItemToCart(prod, 1);
                            setIsSearchOpen(false);
                            focusBarcodeInput();
                          }}
                          className="hover:bg-slate-800/50 transition-colors cursor-pointer"
                          title={Number(prod.stock_qty) > 0 ? `Adicionar ${prod.name} ao cupom` : `Adicionar ${prod.name} ao cupom mesmo com estoque ${prod.stock_qty} un`}
                        >
                          <td className="py-1.5 px-3 text-slate-200 whitespace-nowrap">{prod.barcode || prod.code}</td>
                          <td className="py-1.5 px-3 font-sans">
                            <div className="font-semibold text-slate-200">{prod.name}</div>
                            <div className="flex items-center gap-1 mt-0.5">
                              {prod.curve === 'A' && (
                                <span className="text-[12px] bg-emerald-950 text-emerald-300 font-bold px-1 rounded border border-emerald-700/60">★ Top Vendas</span>
                              )}
                              {prod.med_class && prod.med_class !== 'OUTRO' && (
                                <span className={`text-[12px] font-bold px-1 rounded border ${
                                  prod.med_class === 'REFERENCIA'
                                    ? 'bg-violet-950 text-violet-300 border-violet-800'
                                    : prod.med_class === 'GENERICO'
                                      ? 'bg-amber-950 text-amber-300 border-amber-800'
                                      : 'bg-sky-950 text-sky-300 border-sky-800'
                                }`}>
                                  {prod.med_class_label || prod.med_class}
                                </span>
                              )}
                              {(prod.is_controlado || prod.recipe_type) && (
                                <span className="text-[12px] bg-rose-950 text-rose-300 font-bold px-1 rounded border border-rose-800">Controlado</span>
                              )}
                              {prod.vendas_30d ? (
                                <span className="text-[13px] text-slate-200 font-mono ml-1">{prod.vendas_30d} vend./mês</span>
                              ) : null}
                            </div>
                          </td>
                          <td className="py-1.5 px-3 text-center font-bold whitespace-nowrap">
                            {Number(prod.stock_qty) > 0 ? (
                              <span className="text-emerald-400">{prod.stock_qty} un</span>
                            ) : (
                              <span className="text-rose-400">{prod.stock_qty} un</span>
                            )}
                          </td>
                          <td className="py-1.5 px-3 text-right font-bold whitespace-nowrap">
                            {(() => {
                              const resolved = resolveProductUnitPrice(prod, selectedMethod);
                              const hasPromo = Number(prod.promo_price) > 0 && Number(prod.promo_price) < Number(prod.sale_price);
                              return (
                                <div className={resolved.isCrediarioRule ? 'text-amber-400' : 'text-emerald-400'}>
                                  {hasPromo && !resolved.isCrediarioRule && (
                                    <div className="text-[13px] text-slate-300 line-through">
                                      De R$ {Number(prod.sale_price).toFixed(2)}
                                    </div>
                                  )}
                                  {hasPromo && !resolved.isCrediarioRule ? 'Por ' : ''}R$ {resolved.unitPrice.toFixed(2)}
                                  {resolved.isCrediarioRule && (
                                    <div className="text-[12px] font-sans uppercase tracking-wider text-amber-300">Crediário</div>
                                  )}
                                </div>
                              );
                            })()}
                          </td>
                          <td className="py-1.5 px-3 text-center whitespace-nowrap">
                            <div className="inline-flex items-center justify-center gap-1.5">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleOpenPriceEdit(prod);
                                }}
                                className="p-1.5 text-emerald-300 hover:text-emerald-100 hover:bg-emerald-900/60 rounded-lg transition-colors cursor-pointer"
                                title="Editar preço e refletir no Digifarma"
                                aria-label={`Editar preço de ${prod.name}`}
                              >
                                <Pencil className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  addItemToCart(prod, 1);
                                  setIsSearchOpen(false);
                                  focusBarcodeInput();
                                }}
                                className="px-3 py-1 bg-emerald-700 hover:bg-emerald-600 text-white rounded-lg text-sm font-sans font-bold transition-colors cursor-pointer"
                                title={`Adicionar ${prod.name} ao cupom`}
                              >
                                + Incluir
                              </button>
                              {Number(prod.stock_qty) <= 0 && (
                                <button
                                  type="button"
                                  disabled={Boolean(markedShortages[`code:${prod.code}`]) || markingShortageKey === `code:${prod.code}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleMarkShortage(prod.name, `code:${prod.code}`);
                                  }}
                                  className="px-3 py-1 bg-rose-700 hover:bg-rose-600 disabled:bg-slate-700 disabled:text-slate-300 text-white rounded-lg text-sm font-sans font-bold transition-colors cursor-pointer"
                                  title={`Marcar falta de ${prod.name}`}
                                >
                                  {markedShortages[`code:${prod.code}`] ? 'Falta marcada ✓' : 'Marcar Falta'}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL ÚNICA DE DESCONTO [F6] — VALOR EM R$ COMO PADRÃO                  */}
      {/* ========================================================================= */}
      {isDiscountModalOpen && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-start justify-between border-b border-slate-600 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-amber-500/10 text-amber-400 border border-amber-500/20 flex items-center justify-center">
                  <DollarSign className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-black text-base text-slate-100">Desconto (F6)</h3>
                  <p className="text-[14px] text-slate-200">Informe quanto quer subtrair do total.</p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleCloseDiscountModal}
                className="text-slate-200 hover:text-white cursor-pointer"
                title="Fechar desconto (Esc)"
                aria-label="Fechar desconto"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Prévia ao vivo: os descontos automáticos já estão no total inicial. */}
            <div className="p-3.5 rounded-2xl bg-slate-950 border border-slate-600 space-y-1.5 text-sm">
              <div className="flex justify-between items-center text-slate-200">
                <span>Total antes do desconto:</span>
                <span className="font-mono font-bold text-slate-200">
                  R$ {formatDiscountInput(totalBeforeGeneralDiscount)}
                </span>
              </div>
              <div className="flex justify-between items-center text-slate-200">
                <span>Desconto (subtraindo):</span>
                <span className={`font-mono font-black ${discountExceedsSafeLimit ? 'text-red-400' : 'text-amber-300'}`}>
                  - R$ {formatDiscountInput(requestedGeneralDiscount)}
                </span>
              </div>
              <div className="pt-2 border-t border-slate-600 flex justify-between items-center">
                <span className="font-black text-slate-100">Novo total a pagar:</span>
                <span className="font-mono font-black text-lg text-emerald-400">
                  R$ {formatDiscountInput(discountPreviewTotal)}
                </span>
              </div>
              {(itemDiscounts > 0 || tieredSavingsTotal > 0) && (
                <p className="pt-1 text-[13px] leading-tight text-slate-300">
                  O total inicial já considera R$ {formatDiscountInput(itemDiscounts + tieredSavingsTotal)} de descontos automáticos
                  {itemDiscounts > 0 ? ` (convênio/item: R$ ${formatDiscountInput(itemDiscounts)})` : ''}
                  {tieredSavingsTotal > 0 ? ` (escalonado: R$ ${formatDiscountInput(tieredSavingsTotal)})` : ''}.
                </p>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <label htmlFor="pdv-general-discount" className="text-sm font-bold text-slate-300">
                  {discountInputType === 'VALUE'
                    ? 'Valor a subtrair do total (R$)'
                    : 'Porcentagem a subtrair (%)'}
                </label>
                <div className="flex rounded-lg border border-slate-700 bg-slate-950 p-0.5" aria-label="Tipo de desconto">
                  <button
                    type="button"
                    onClick={() => handleDiscountInputTypeChange('VALUE')}
                    className={`px-2.5 py-1 rounded-md text-[14px] font-black transition cursor-pointer ${
                      discountInputType === 'VALUE'
                        ? 'bg-amber-500 text-slate-950'
                        : 'text-slate-200 hover:text-slate-200'
                    }`}
                    title="Informar diretamente o valor em reais"
                  >
                    R$
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDiscountInputTypeChange('PERCENT')}
                    className={`px-2.5 py-1 rounded-md text-[14px] font-black transition cursor-pointer ${
                      discountInputType === 'PERCENT'
                        ? 'bg-amber-500 text-slate-950'
                        : 'text-slate-200 hover:text-slate-200'
                    }`}
                    title="Alternar para porcentagem (opcional)"
                  >
                    %
                  </button>
                </div>
              </div>

              <input
                id="pdv-general-discount"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={discountInputVal}
                onChange={(e) => setDiscountInputVal(e.target.value.replace(/[^0-9,.]/g, ''))}
                onFocus={(e) => e.currentTarget.select()}
                placeholder={discountInputType === 'VALUE' ? 'Ex: 5,00' : 'Ex: 5'}
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleApplyGeneralDiscount();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    handleCloseDiscountModal();
                  }
                }}
                className={`w-full px-3 py-2.5 bg-slate-950 border rounded-xl font-mono text-lg font-black focus:outline-none ${
                  discountExceedsSafeLimit
                    ? 'border-red-500 text-red-300 focus:border-red-400'
                    : 'border-slate-700 text-amber-300 focus:border-amber-500'
                }`}
              />

              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {[5, 10].map((percent) => (
                  <button
                    key={percent}
                    type="button"
                    onClick={() => {
                      setDiscountInputType('PERCENT');
                      setDiscountInputVal(String(percent));
                    }}
                    className={`px-2.5 py-1 rounded-lg border text-[14px] font-black transition cursor-pointer ${
                      discountInputType === 'PERCENT' && discountInputNumber === percent
                        ? 'bg-amber-950/80 border-amber-500 text-amber-300'
                        : 'bg-slate-950 border-slate-600 text-slate-200 hover:bg-slate-800 hover:text-slate-200'
                    }`}
                    title={`Aplicar ${percent}% de desconto`}
                  >
                    {percent}%
                  </button>
                ))}
                <button
                  type="button"
                  disabled={safeDiscountSummary.maxSafeDiscount <= 0}
                  onClick={() => {
                    setDiscountInputType('VALUE');
                    setDiscountInputVal(formatDiscountInput(safeDiscountSummary.maxSafeDiscount));
                  }}
                  className="px-2.5 py-1 rounded-lg border border-emerald-800 bg-emerald-950/60 text-emerald-300 text-[14px] font-black transition hover:bg-emerald-900 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  title="Preencher com o maior desconto sem ficar abaixo de custo + 10%"
                >
                  Usar máximo seguro
                </button>
              </div>

              <div className={`mt-2.5 flex items-center gap-1.5 text-[14px] ${discountExceedsSafeLimit ? 'text-red-300' : 'text-slate-200'}`}>
                <ShieldCheck className={`w-3.5 h-3.5 shrink-0 ${discountExceedsSafeLimit ? 'text-red-400' : 'text-emerald-400'}`} />
                <span>
                  Máx seguro: <strong className="font-mono">R$ {formatDiscountInput(safeDiscountSummary.maxSafeDiscount)}</strong>
                  {' '}(custo + 10%)
                  {discountExceedsSafeLimit ? ' — valor acima do limite; reduza para aplicar.' : ''}
                </span>
              </div>
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={handleClearGeneralDiscount}
                disabled={generalDiscountAmount <= 0 && requestedGeneralDiscount <= 0}
                className="flex-1 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold rounded-xl transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                title="Remover o desconto geral aplicado"
              >
                Zerar Desconto
              </button>
              <button
                type="button"
                onClick={handleApplyGeneralDiscount}
                disabled={discountExceedsSafeLimit}
                className="flex-1 py-2 bg-amber-600 hover:bg-amber-500 text-slate-950 text-sm font-black rounded-xl shadow-md transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                title="Aplicar o desconto informado (Enter)"
              >
                Aplicar desconto
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL 3: IDENTIFICAÇÃO DE CLIENTE / CPF FIDELIDADE [F3] */}
      {/* ========================================================================= */}
      {isCustomerModalOpen && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-600 pb-3">
              <div className="flex items-center gap-2">
                <UserCheck className="w-5 h-5 text-emerald-400" />
                <h3 className="font-black text-base text-slate-100">Cliente / CPF Fidelidade (F3)</h3>
              </div>
              <button 
                onClick={() => {
                  setIsCustomerModalOpen(false);
                  focusBarcodeInput();
                }}
                className="text-slate-200 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-sm font-bold text-slate-200 mb-1">CPF ou CNPJ do Cliente:</label>
                <input
                  type="text"
                  value={customerCpf}
                  onChange={(e) => setCustomerCpf(e.target.value)}
                  placeholder="Ex: 123.456.789-00"
                  autoFocus
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl font-mono text-base text-slate-100 focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label className="block text-sm font-bold text-slate-200 mb-1">Nome / Razão Social (Opcional):</label>
                <input
                  type="text"
                  value={customerNameInput}
                  onChange={(e) => setCustomerNameInput(e.target.value)}
                  placeholder="Nome do cliente"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-base text-slate-100 focus:outline-none focus:border-emerald-500"
                />
              </div>

              {/* Lista Rápida de Clientes Cadastrados */}
              <div>
                <label className="block text-sm font-bold text-slate-200 mb-1">Ou selecione cliente cadastrado:</label>
                <div className="max-h-32 overflow-y-auto border border-slate-600 rounded-xl bg-slate-950 divide-y divide-slate-850 p-1">
                  {customersList.slice(0, 8).map(c => (
                    <div
                      key={c.id}
                      onClick={() => {
                        setSelectedCustomer(c);
                        setCustomerNameInput(c.name);
                        if (c.cpf) setCustomerCpf(c.cpf);
                      }}
                      className="p-1.5 text-sm rounded hover:bg-slate-850 cursor-pointer flex justify-between font-medium text-slate-300"
                    >
                      <span>{c.name}</span>
                      <span className="text-slate-300 font-mono">{c.cpf || c.phone}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex gap-2 pt-2 border-t border-slate-600">
              <button
                type="button"
                onClick={handleResetCustomer}
                className="flex-1 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold rounded-xl"
              >
                Limpar Cliente
              </button>
              <button
                type="button"
                onClick={() => handleIdentifyCustomer(customerCpf, customerNameInput)}
                className="flex-1 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-black rounded-xl shadow-md"
              >
                Confirmar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL 4: CONFIRMAÇÃO PARA LIMPAR CUPOM [F9] */}
      {/* ========================================================================= */}
      {isClearCartModalOpen && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-rose-800 rounded-2xl max-w-sm w-full p-5 shadow-2xl space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center gap-2.5 text-rose-400">
              <AlertTriangle className="w-6 h-6" />
              <h3 className="font-black text-base text-slate-100">Cancelar e Limpar Cupom?</h3>
            </div>
            <p className="text-sm text-slate-300">
              Todos os {totalQuantity} itens adicionados serão removidos da tela. Esta ação não pode ser desfeita.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => {
                  setIsClearCartModalOpen(false);
                  focusBarcodeInput();
                }}
                className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold rounded-xl"
              >
                Voltar
              </button>
              <button
                onClick={handleClearCart}
                className="px-4 py-1.5 bg-rose-600 hover:bg-rose-500 text-white text-sm font-black rounded-xl shadow-md"
              >
                Sim, Limpar Cupom
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL OFERTA ESCALONADA INSTANTÂNEA: "LEVE X POR R$ Y" */}
      {/* ========================================================================= */}
      {tieredOfferModal.isOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150">
          <div className="bg-gradient-to-b from-slate-900 to-slate-950 border-2 border-emerald-500/70 rounded-3xl shadow-[0_0_50px_rgba(16,185,129,0.3)] max-w-md w-full p-6 space-y-4 animate-in zoom-in-95 duration-200">
            {/* Cabeçalho */}
            <div className="flex items-center justify-between border-b border-slate-600 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-2xl bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center shadow-inner">
                  <Zap className="w-6 h-6 text-emerald-400 animate-pulse" />
                </div>
                <div>
                  <span className="text-[13px] font-black tracking-wider uppercase text-emerald-400 bg-emerald-950/80 px-2 py-0.5 rounded border border-emerald-800">
                    Oportunidade de Venda
                  </span>
                  <h3 className="font-black text-lg text-white mt-0.5">Desconto Escalonado Ativo!</h3>
                </div>
              </div>
              <button
                type="button"
                onClick={handleDismissTieredOffer}
                className="text-slate-200 hover:text-white px-2 py-1 rounded-lg hover:bg-slate-800 transition-colors text-sm font-mono border border-slate-700/60"
                title="Pressione ESC para fechar"
              >
                ✕ ESC
              </button>
            </div>

            {/* Nome do Produto */}
            <div className="bg-slate-800/60 rounded-2xl p-3 border border-slate-700/60">
              <div className="text-[14px] font-semibold text-slate-200 uppercase tracking-wide">Produto bipado</div>
              <div className="font-bold text-slate-100 text-base line-clamp-2 mt-0.5">
                {tieredOfferModal.productName}
              </div>
            </div>

            {/* Card Principal da Oferta */}
            <div className="bg-gradient-to-r from-emerald-950/70 via-emerald-900/40 to-slate-900 border border-emerald-500/50 rounded-2xl p-4 text-center space-y-2 relative overflow-hidden">
              <div className="text-sm uppercase tracking-wider font-extrabold text-emerald-300">
                OFERTA ESPECIAL BELAFARMA
              </div>
              
              <div className="text-2xl sm:text-3xl font-black text-white tracking-tight flex items-baseline justify-center gap-1.5">
                <span>Leve</span>
                <span className="text-emerald-400 text-3xl sm:text-4xl">{tieredOfferModal.promoQuantity}</span>
                <span>por</span>
                <span className="text-emerald-300 text-3xl sm:text-4xl font-extrabold">
                  R$ {tieredOfferModal.packagePrice.toFixed(2)}
                </span>
              </div>

              <div className="inline-flex items-center gap-2 bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 px-3 py-1 rounded-full text-sm font-black shadow-sm">
                <span>⚡ Sai a R$ {tieredOfferModal.unitEffectivePrice.toFixed(2)} cada</span>
                <span>•</span>
                <span>Economiza R$ {tieredOfferModal.savings.toFixed(2)}!</span>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-2 border-t border-emerald-800/40 text-[14px] text-slate-300">
                <div className="text-left bg-slate-900/50 p-2 rounded-xl">
                  <div className="text-slate-200 text-[13px]">Preço avulso (1 un):</div>
                  <div className="font-bold text-slate-200">R$ {tieredOfferModal.unitPrice.toFixed(2)}</div>
                </div>
                <div className="text-right bg-slate-900/50 p-2 rounded-xl">
                  <div className="text-slate-200 text-[13px]">{tieredOfferModal.promoQuantity} un normais:</div>
                  <div className="font-semibold text-slate-200 line-through">
                    R$ {(tieredOfferModal.unitPrice * tieredOfferModal.promoQuantity).toFixed(2)}
                  </div>
                </div>
              </div>
            </div>

            {/* Ações / Atalhos */}
            <div className="space-y-2 pt-1">
              <button
                type="button"
                onClick={handleConfirmTieredOffer}
                className="w-full py-3 px-4 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-black text-base rounded-2xl shadow-lg shadow-emerald-900/40 flex items-center justify-center gap-2 transition-all hover:scale-[1.01] active:scale-[0.99] cursor-pointer"
              >
                <Check className="w-5 h-5" />
                <span>[ENTER] Sim, Levar {tieredOfferModal.promoQuantity} un (R$ {tieredOfferModal.packagePrice.toFixed(2)})</span>
              </button>

              <button
                type="button"
                onClick={handleDismissTieredOffer}
                className="w-full py-2.5 px-4 bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-sm rounded-2xl border border-slate-700 flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <span>[ESC] Manter apenas 1 unidade normal (R$ {tieredOfferModal.unitPrice.toFixed(2)})</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL 5: CUPOM DE VENDA FINALIZADA & IMPRESSÃO TÉRMICA */}
      {/* ========================================================================= */}
      {completedSale && (
        <div className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4">
          <style>{`
            @media print {
              @page {
                size: 80mm auto;
                margin: 0mm;
              }
              html, body {
                margin: 0 !important;
                padding: 0 !important;
                background: #ffffff !important;
                color: #000000 !important;
                width: 100% !important;
              }
              body * {
                visibility: hidden !important;
              }
              #thermal-pdv-receipt, #thermal-pdv-receipt * {
                visibility: visible !important;
              }
              #thermal-pdv-receipt {
                position: absolute !important;
                left: 0 !important;
                top: 0 !important;
                width: 72mm !important;
                max-width: 72mm !important;
                margin: 0 auto !important;
                padding: 2mm !important;
                font-family: 'Courier New', Courier, monospace !important;
                font-size: 11px !important;
                line-height: 1.25 !important;
                color: #000000 !important;
                background: #ffffff !important;
                box-shadow: none !important;
                border: none !important;
              }
              .no-print {
                display: none !important;
              }
            }
          `}</style>

          <div className="bg-slate-900 border border-slate-700 rounded-3xl shadow-2xl max-w-md w-full p-6 animate-in fade-in zoom-in-95 duration-200 relative">
            {/* Header da Modal com Timer de 15 Segundos e Fechamento Automático */}
            <div className="mb-4 no-print space-y-2">
              <div className="flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  <span className="flex h-2.5 w-2.5 relative">
                    <span className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${
                      isCountdownPaused ? 'bg-amber-400' : 'bg-emerald-400'
                    }`}></span>
                    <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${
                      isCountdownPaused ? 'bg-amber-500' : 'bg-emerald-500'
                    }`}></span>
                  </span>
                  <span className="font-bold text-slate-200">
                    {isCountdownPaused ? (
                      <span className="text-amber-300">Timer pausado em {saleModalCountdown}s</span>
                    ) : (
                      <>Fechando em <span className="font-mono text-emerald-400 font-black text-base">{saleModalCountdown}s</span></>
                    )}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setIsCountdownPaused(!isCountdownPaused)}
                    className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-[14px] font-bold flex items-center gap-1 transition cursor-pointer"
                    title={isCountdownPaused ? "Retomar fechamento automático" : "Pausar fechamento automático"}
                  >
                    {isCountdownPaused ? <Play className="w-3 h-3 text-emerald-400" /> : <Pause className="w-3 h-3 text-amber-400" />}
                    <span>{isCountdownPaused ? "Retomar" : "Pausar"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCompletedSale(null);
                      focusBarcodeInput();
                    }}
                    className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 text-[14px] font-bold transition cursor-pointer"
                    title="Fechar imediatamente e voltar ao caixa (ESC)"
                  >
                    Fechar Agora
                  </button>
                </div>
              </div>

              {/* Barra de Progresso Visual de 15s */}
              <div className="w-full bg-slate-800 rounded-full h-1.5 overflow-hidden">
                <div
                  className={`h-full transition-all duration-1000 ease-linear ${
                    isCountdownPaused
                      ? 'bg-amber-400'
                      : saleModalCountdown <= 3
                      ? 'bg-rose-500'
                      : saleModalCountdown <= 7
                      ? 'bg-amber-400'
                      : 'bg-emerald-500'
                  }`}
                  style={{ width: `${Math.max(0, Math.min(100, (saleModalCountdown / 15) * 100))}%` }}
                />
              </div>
            </div>

            <div id="thermal-pdv-receipt" className="bg-white text-slate-900 p-4 rounded-xl font-mono text-[11px] leading-tight shadow-inner">
              <div className="text-center border-b border-dashed border-slate-300 pb-3 mb-3">
                <div className="font-bold text-xs uppercase">DROGARIA BELA FARMA SUL</div>
                <div className="text-[11px] font-bold text-slate-800 uppercase tracking-wide">Comprovante de Venda</div>
                <h3 className="font-black text-sm text-slate-900 mt-1">CUPOM #{completedSale.sale_id}</h3>
                <p className="text-[10px] text-slate-700">{completedSale.date} às {completedSale.time}</p>
                {completedSale.customer_name && (
                  <p className="text-[10px] font-bold text-slate-800 mt-0.5">Cliente: {completedSale.customer_name}</p>
                )}
              </div>

              {/* Itens do Cupom */}
              <div className="border-b border-dashed border-slate-300 pb-2 mb-2 max-h-48 overflow-y-auto space-y-1">
                {completedSale.items.map((it: any, i: number) => (
                  <div key={i} className="flex justify-between">
                    <span className="truncate pr-2">{it.quantity}x {it.name}</span>
                    <span className="font-bold">R$ {it.total_price.toFixed(2)}</span>
                  </div>
                ))}
              </div>

              {/* Totais do Cupom */}
              <div className="space-y-1 font-mono text-[11px]">
                <div className="flex justify-between text-slate-800">
                  <span>Subtotal:</span>
                  <span>R$ {completedSale.total_items_value.toFixed(2)}</span>
                </div>
                {completedSale.discount_value > 0 && (
                  <div className="flex justify-between text-amber-700 font-bold">
                    <span>Descontos:</span>
                    <span>- R$ {completedSale.discount_value.toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between font-black text-sm text-slate-900 pt-1 border-t border-slate-300">
                  <span>TOTAL PAGO:</span>
                  <span className="text-emerald-700">R$ {completedSale.total_final.toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-slate-800 pt-0.5">
                  <span>Forma de Pagto:</span>
                  <span className="font-bold">{completedSale.payment.method}</span>
                </div>
                {completedSale.change > 0 && (
                  <div className="flex justify-between items-center mt-1.5 px-3 py-2 rounded-xl bg-emerald-100 border-2 border-emerald-500 text-emerald-900">
                    <span className="font-black text-xs uppercase tracking-wide">Troco a Devolver:</span>
                    <span className="font-mono font-black text-xl text-emerald-700">
                      R$ {completedSale.change.toFixed(2)}
                    </span>
                  </div>
                )}

                {/* Status da Transmissão Fiscal (SEFAZ) & Digifarma */}
                <div className="pt-2 mt-2 border-t border-dashed border-slate-300 space-y-1.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="font-bold text-slate-700 flex items-center gap-1">
                      <QrCode className="w-3 h-3 text-blue-600" />
                      Emissão NFC-e (SEFAZ):
                    </span>
                    {(() => {
                      const st = completedSaleFiscalStatus?.fiscal_status || (emitNfce ? 'EM_PROCESSAMENTO' : 'NAO_EMITIDO');
                      if (st === 'EMITIDO' || completedSaleFiscalStatus?.nfe_number) {
                        return (
                          <span className="px-2 py-0.5 rounded font-black bg-emerald-100 text-emerald-800 border border-emerald-300 flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                            NFC-e #{completedSaleFiscalStatus?.nfe_number || ''} AUTORIZADA
                          </span>
                        );
                      }
                      if (st === 'CONTINGENCIA') {
                        return (
                          <span className="px-2 py-0.5 rounded font-black bg-amber-100 text-amber-800 border border-amber-300 flex items-center gap-1">
                            <Clock className="w-3 h-3 text-amber-600" />
                            CONTINGÊNCIA OFFLINE
                          </span>
                        );
                      }
                      if (st === 'ERRO') {
                        return (
                          <span className="px-2 py-0.5 rounded font-black bg-rose-100 text-rose-800 border border-rose-300 flex items-center gap-1" title={completedSaleFiscalStatus?.contingency_reason}>
                            <AlertCircle className="w-3 h-3 text-rose-600" />
                            PENDENTE SEFAZ
                          </span>
                        );
                      }
                      if (st === 'EM_PROCESSAMENTO') {
                        return (
                          <span className="px-2 py-0.5 rounded font-bold bg-blue-50 text-blue-700 border border-blue-200 flex items-center gap-1">
                            <RefreshCw className="w-3 h-3 text-blue-600 animate-spin" />
                            Transmitindo...
                          </span>
                        );
                      }
                      return (
                        <span className="px-1.5 py-0.5 rounded text-slate-700 bg-slate-100 border border-slate-200 font-medium">
                          Cupom Interno
                        </span>
                      );
                    })()}
                  </div>

                  {/* Resguardo no Digifarma */}
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="font-bold text-slate-700 flex items-center gap-1">
                      <ShieldCheck className="w-3 h-3 text-teal-600" />
                      Espelho Digifarma:
                    </span>
                    {(() => {
                      const syncSt = completedSaleFiscalStatus?.digifarma_sync_status;
                      const digiId = completedSaleFiscalStatus?.digifarma_venda_id;
                      if (syncSt === 'SINCRONIZADO') {
                        return (
                          <span className="px-2 py-0.5 rounded font-bold bg-teal-50 text-teal-800 border border-teal-200 flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3 text-teal-600" />
                            Sincronizado {digiId ? `(#${digiId})` : '/ Caixa Ativo'}
                          </span>
                        );
                      }
                      if (syncSt === 'ERRO') {
                        return (
                          <span className="px-2 py-0.5 rounded font-bold bg-rose-50 text-rose-800 border border-rose-200 flex items-center gap-1" title={completedSaleFiscalStatus?.digifarma_sync_error}>
                            <AlertCircle className="w-3 h-3 text-rose-600" />
                            Falha Sincronização
                          </span>
                        );
                      }
                      return (
                        <span className="px-2 py-0.5 rounded font-bold bg-amber-50 text-amber-800 border border-amber-200 flex items-center gap-1">
                          <Clock className="w-3 h-3 text-amber-600" />
                          Aguardando Rede / Fila
                        </span>
                      );
                    })()}
                  </div>
                </div>

                {/* QR Code de Autenticidade / Consulta (Padrão Digifarma) */}
                {completedSale.qr_code_base64 && (
                  <div className="flex flex-col items-center justify-center my-3 text-center border-t border-dashed border-slate-300 pt-3">
                    <img 
                      src={completedSale.qr_code_base64} 
                      alt="QR Code Cupom" 
                      className="w-28 h-28 mx-auto" 
                      style={{ imageRendering: 'pixelated' }} 
                    />
                    <span className="text-[9px] text-slate-800 font-bold mt-1 uppercase tracking-wide">
                      Consulta via QR Code • Autenticidade BelaFarma
                    </span>
                  </div>
                )}

                <div className="text-[8px] text-slate-700 text-center pt-2 border-t border-dashed border-slate-200 mt-1">
                  Documento auxiliar de conferência de compra
                </div>
              </div>
            </div>

            {/* Ações da Modal de Cupom */}
            <div className="flex flex-col gap-2.5 mt-4 no-print">
              {/* Botão Principal: Retorno Imediato para Adicionar Itens */}
              <button
                onClick={() => {
                  setCompletedSale(null);
                  focusBarcodeInput();
                }}
                className="w-full py-3.5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-black rounded-2xl text-sm flex items-center justify-center gap-2 shadow-lg shadow-emerald-950/60 transition-all border border-emerald-400/30 active:scale-[0.99] cursor-pointer"
                title="Voltar instantaneamente para a tela de bipagem e adicionar itens"
              >
                <ArrowRight className="w-5 h-5 rotate-180" />
                <span>Voltar ao Caixa / Adicionar Itens [ENTER ou ESC]</span>
              </button>

              <div className="flex gap-2">
                <button
                  onClick={() => {
                    imprimirCupomVenda(completedSale, true);
                    addToast('🖨️ Enviado para impressão térmica!', 'info', 2000);
                  }}
                  className="flex-1 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold rounded-xl text-sm flex items-center justify-center gap-1.5 transition-colors border border-slate-700 cursor-pointer"
                >
                  <Printer className="w-4 h-4 text-emerald-400" />
                  <span>Imprimir (80mm)</span>
                </button>

                {completedSaleFiscalStatus?.nfe_number || completedSaleFiscalStatus?.fiscal_status === 'EMITIDO' || completedSaleFiscalStatus?.fiscal_status === 'CONTINGENCIA' ? (
                  <button
                    onClick={async () => {
                      try {
                        const res = await fetch(`/api/erp/fiscal/danfe/${encodeURIComponent(completedSale.sale_id)}`);
                        if (res.ok) {
                          const json = await res.json();
                          const danfeObj = json.danfe || (json.nfe_number ? json : null);
                          if (danfeObj) {
                            setCompletedSale(null);
                            setActiveDanfeModal(danfeObj);
                            return;
                          }
                        }
                        handleEmitFiscalForSale(completedSale.sale_id);
                      } catch (e) {
                        handleEmitFiscalForSale(completedSale.sale_id);
                      }
                    }}
                    className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white font-black rounded-xl text-sm flex items-center justify-center gap-1.5 shadow-md transition-colors border border-emerald-500/40 cursor-pointer"
                  >
                    <QrCode className="w-4 h-4" />
                    <span>Ver DANFE NFC-e</span>
                  </button>
                ) : (
                  <button
                    onClick={() => handleEmitFiscalForSale(completedSale.sale_id)}
                    disabled={isEmittingFiscal}
                    className="flex-1 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold rounded-xl text-sm flex items-center justify-center gap-1.5 shadow-md transition-colors border border-blue-500/40 cursor-pointer"
                  >
                    {isEmittingFiscal ? <RefreshCw className="w-4 h-4 animate-spin" /> : <QrCode className="w-4 h-4" />}
                    <span>{completedSaleFiscalStatus?.fiscal_status === 'ERRO' ? 'Retentar NFC-e' : 'Emitir NFC-e'}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL 6: HISTÓRICO, CONSULTA EM TABELA & CANCELAMENTO DE VENDAS [F9] */}
      {/* ========================================================================= */}
      {isRecentSalesOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl shadow-2xl max-w-7xl w-full p-4 sm:p-5 max-h-[92vh] flex flex-col animate-in fade-in zoom-in-95 duration-150">
            {/* Cabeçalho do Modal */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-600 mb-3 gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-rose-500/10 text-rose-400 flex items-center justify-center font-bold">
                  <RotateCcw className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-lg font-black text-slate-100 flex items-center gap-2">
                    Consulta & Gestão de Vendas
                    <span className="text-[14px] font-bold px-2 py-0.5 rounded-md bg-slate-800 text-slate-300 border border-slate-700">
                      F9
                    </span>
                  </h3>
                  <p className="text-sm text-slate-200">
                    Histórico detalhado por período, reimpressão de cupons com QR Code, DANFE NFC-e e cancelamento rápido
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={handleSyncPendingDigifarma}
                  disabled={isSyncingDigifarma}
                  className="px-3 py-1.5 rounded-xl bg-sky-950/80 hover:bg-sky-900 border border-sky-800/80 text-sky-300 text-sm font-bold flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer shadow-sm"
                  title="Reprocessar e enviar vendas pendentes para o Digifarma"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isSyncingDigifarma ? 'animate-spin' : ''}`} />
                  <span className="hidden sm:inline">Sincronizar Digifarma</span>
                </button>
                <button
                  onClick={() => {
                    setIsRecentSalesOpen(false);
                    setSaleToCancel(null);
                    setInspectedSaleDetail(null);
                    setItemToCancelInPdv(null);
                    focusBarcodeInput();
                  }}
                  className="p-1.5 rounded-lg text-slate-200 hover:text-white hover:bg-slate-800 transition"
                  title="Fechar (ESC)"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Sub-visão: Detalhes e Itens da Venda Inspecionada */}
            {inspectedSaleDetail ? (
              <div className="flex-1 flex flex-col overflow-hidden animate-in fade-in duration-150">
                <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-600 text-sm">
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setInspectedSaleDetail(null)}
                      className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-sm flex items-center gap-1 transition cursor-pointer"
                    >
                      ← Voltar à tabela de vendas
                    </button>
                    <span className="font-bold text-slate-200">
                      Itens do Cupom #{inspectedSaleDetail.id}
                    </span>
                    <span className={`px-2 py-0.5 rounded-full text-[13px] font-black uppercase ${
                      inspectedSaleDetail.status === 'CANCELADA' ? 'bg-rose-900/60 text-rose-300' : 'bg-emerald-950/60 text-emerald-300'
                    }`}>
                      {inspectedSaleDetail.status}
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => handlePrintSaleReceipt(inspectedSaleDetail)}
                      className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold text-sm flex items-center gap-1 transition cursor-pointer"
                      title="Reimprimir cupom desta venda com QR Code"
                    >
                      <Printer className="w-3.5 h-3.5 text-emerald-400" />
                      Cupom
                    </button>
                    {(inspectedSaleDetail.nfe_number || inspectedSaleDetail.fiscal_status === 'EMITIDO' || inspectedSaleDetail.fiscal_status === 'CONTINGENCIA') && (
                      <button
                        type="button"
                        onClick={() => handleOpenDanfeFromList(inspectedSaleDetail)}
                        className="px-2 py-1 rounded-lg bg-emerald-700/60 hover:bg-emerald-600 text-emerald-100 border border-emerald-600/50 font-bold text-sm flex items-center gap-1 transition cursor-pointer"
                        title="Visualizar / Imprimir DANFE NFC-e"
                      >
                        <QrCode className="w-3.5 h-3.5 text-emerald-300" />
                        DANFE
                      </button>
                    )}
                    <div className="text-right">
                      <span className="text-slate-200 text-[14px]">Total: </span>
                      <span className="font-mono font-bold text-emerald-400">
                        R$ {Number(inspectedSaleDetail.total_value).toFixed(2)}
                      </span>
                      {Number(inspectedSaleDetail.returned_value || 0) > 0 && (
                        <span className="text-[13px] text-rose-400 ml-2 font-mono">
                          (Estornado: R$ {Number(inspectedSaleDetail.returned_value).toFixed(2)})
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="mb-2.5 p-2.5 rounded-xl bg-slate-800/70 border border-slate-700/80 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Truck className={`w-4 h-4 ${inspectedSaleDetail.is_delivery ? 'text-orange-400' : 'text-slate-400'}`} />
                      <span className="font-bold text-slate-200">
                        Atendimento:
                      </span>
                      {inspectedSaleDetail.is_delivery ? (
                        <span className="px-2 py-0.5 rounded-full bg-orange-500/20 text-orange-300 border border-orange-500/40 font-bold">
                          Entrega • {inspectedSaleDetail.delivery_neighborhood || 'Sem bairro'} ({inspectedSaleDetail.delivery_channel || 'WHATSAPP'})
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full bg-slate-700 text-slate-200 border border-slate-600 font-bold">
                          Venda Local (Balcão)
                        </span>
                      )}
                    </div>
                    {inspectedSaleDetail.origin !== 'DIGIFARMA' && !String(inspectedSaleDetail.id).startsWith('DIGI-') && !isEditingSaleDelivery && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditSaleIsDelivery(Boolean(inspectedSaleDetail.is_delivery));
                          setEditSaleNeighborhood(inspectedSaleDetail.delivery_neighborhood || '');
                          setEditSaleChannel(inspectedSaleDetail.delivery_channel || 'WHATSAPP');
                          setIsEditingSaleDelivery(true);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-100 font-bold transition cursor-pointer"
                      >
                        Editar Entrega
                      </button>
                    )}
                  </div>

                  {isEditingSaleDelivery && (
                    <div className="mt-2.5 pt-2.5 border-t border-slate-700/80 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setEditSaleIsDelivery(false)}
                          className={`px-3 py-1 rounded-lg font-bold border transition cursor-pointer ${
                            !editSaleIsDelivery
                              ? 'bg-emerald-600 text-white border-emerald-500'
                              : 'bg-slate-900 text-slate-300 border-slate-700 hover:bg-slate-700'
                          }`}
                        >
                          Venda Local
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditSaleIsDelivery(true)}
                          className={`px-3 py-1 rounded-lg font-bold border transition cursor-pointer ${
                            editSaleIsDelivery
                              ? 'bg-orange-600 text-white border-orange-500'
                              : 'bg-slate-900 text-slate-300 border-slate-700 hover:bg-slate-700'
                          }`}
                        >
                          Entrega
                        </button>
                      </div>

                      {editSaleIsDelivery && (
                        <div className="space-y-2">
                          <div className="flex flex-wrap gap-1.5">
                            {topNeighborhoods.map(bairro => (
                              <button
                                key={bairro}
                                type="button"
                                onClick={() => setEditSaleNeighborhood(bairro)}
                                className={`px-2 py-0.5 rounded-md text-[11px] font-bold border transition cursor-pointer ${
                                  editSaleNeighborhood === bairro
                                    ? 'bg-orange-500 text-white border-orange-400'
                                    : 'bg-slate-900 text-slate-300 border-slate-700 hover:border-orange-500/60'
                                }`}
                              >
                                {bairro}
                              </button>
                            ))}
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              type="text"
                              value={editSaleNeighborhood}
                              onChange={e => setEditSaleNeighborhood(e.target.value)}
                              placeholder="Digite o bairro da entrega..."
                              className="flex-1 min-w-[180px] px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-100 placeholder-slate-400 outline-none focus:border-orange-500"
                            />
                            <select
                              value={editSaleChannel}
                              onChange={e => setEditSaleChannel(e.target.value)}
                              className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-100 outline-none focus:border-orange-500"
                            >
                              <option value="WHATSAPP">WhatsApp</option>
                              <option value="TELEFONE">Telefone</option>
                              <option value="BALCAO">Balcão</option>
                              <option value="IFOOD">iFood / App</option>
                            </select>
                          </div>
                        </div>
                      )}

                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setIsEditingSaleDelivery(false)}
                          disabled={isSavingSaleDelivery}
                          className="px-2.5 py-1 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-200 font-bold cursor-pointer"
                        >
                          Cancelar
                        </button>
                        <button
                          type="button"
                          onClick={handleSaveInspectedSaleDelivery}
                          disabled={isSavingSaleDelivery}
                          className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold cursor-pointer disabled:opacity-50"
                        >
                          {isSavingSaleDelivery ? 'Salvando...' : 'Salvar Entrega'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                  {isLoadingInspectedDetail ? (
                    <div className="text-center py-8 text-slate-300 text-sm">Carregando itens do cupom...</div>
                  ) : inspectedSaleDetail.items?.length === 0 ? (
                    <div className="text-center py-8 text-slate-300 text-sm">Nenhum item encontrado nesta venda.</div>
                  ) : (
                    inspectedSaleDetail.items?.map((it: any, idx: number) => {
                      const isItemCancelled = it.is_cancelled === 1;
                      return (
                        <div
                          key={idx}
                          className={`p-2.5 rounded-xl border flex items-center justify-between gap-3 text-sm ${
                            isItemCancelled
                              ? 'bg-rose-950/20 border-rose-900/40 opacity-70'
                              : 'bg-slate-950 border-slate-600 hover:border-slate-700'
                          }`}
                        >
                          <div className="flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className={`font-bold ${isItemCancelled ? 'line-through text-slate-300' : 'text-slate-200'}`}>
                                {it.product_name}
                              </span>
                              {isItemCancelled && (
                                <span className="px-1.5 py-0.5 rounded text-[12px] font-black uppercase bg-rose-900/60 text-rose-300 border border-rose-700">
                                  Excluído / Devolvido
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-3 text-[13px] text-slate-200 font-mono mt-0.5">
                              <span>EAN: {it.barcode || 'S/N'}</span>
                              <span>{it.quantity} un × R$ {Number(it.unit_price).toFixed(2)}</span>
                              {it.cancellation_reason && (
                                <span className="text-rose-400 italic">Motivo: {it.cancellation_reason}</span>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-3">
                            <span className={`font-mono font-bold ${isItemCancelled ? 'line-through text-slate-300' : 'text-emerald-400'}`}>
                              R$ {Number(it.total_price).toFixed(2)}
                            </span>

                            {!isItemCancelled && inspectedSaleDetail.status !== 'CANCELADA' && (
                              <button
                                type="button"
                                onClick={() => {
                                  setItemToCancelInPdv({ saleId: inspectedSaleDetail.id, item: it });
                                  setItemCancelReasonInPdv('Devolução / Desistência no Balcão');
                                }}
                                className="px-2.5 py-1 rounded-lg bg-rose-950/60 hover:bg-rose-900 text-rose-300 border border-rose-800/80 font-bold text-[14px] flex items-center gap-1 cursor-pointer transition shadow-sm"
                                title="Excluir este item individualmente e devolver estoque (Padrão Digifarma)"
                              >
                                <Trash2 className="w-3 h-3" />
                                Excluir Item
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                {/* Submodal de Confirmação de Exclusão Individual de Item no PDV */}
                {itemToCancelInPdv && (
                  <div className="mt-3 p-3.5 bg-rose-950/50 border border-rose-800 rounded-2xl animate-in fade-in duration-150 space-y-2">
                    <div className="flex items-center justify-between border-b border-rose-900/60 pb-1.5">
                      <span className="text-sm font-black uppercase tracking-wider text-rose-300 flex items-center gap-1.5">
                        <Trash2 className="w-4 h-4 text-rose-400" />
                        Excluir Item: {itemToCancelInPdv.item.product_name}
                      </span>
                      <span className="font-mono text-sm font-bold text-rose-300">
                        R$ {Number(itemToCancelInPdv.item.total_price).toFixed(2)}
                      </span>
                    </div>

                    <div className="text-[14px] text-slate-300">
                      Escolha o motivo da exclusão/devolução:
                    </div>
                    <select
                      value={itemCancelReasonInPdv}
                      onChange={(e) => setItemCancelReasonInPdv(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-xl bg-slate-900 border border-rose-800 text-sm text-slate-100 focus:outline-none focus:border-rose-500"
                    >
                      <option value="Devolução / Desistência no Balcão">Devolução / Desistência no Balcão</option>
                      <option value="Produto Danificado / Avariado">Produto Danificado / Avariado</option>
                      <option value="Erro no Lançamento da Quantidade">Erro no Lançamento da Quantidade</option>
                      <option value="Troca por outro medicamento">Troca por outro medicamento</option>
                      <option value="Outro">Outro Motivo</option>
                    </select>

                    <div className="flex justify-end gap-2 pt-2 border-t border-rose-900/60">
                      <button
                        onClick={() => setItemToCancelInPdv(null)}
                        className="px-3 py-1 rounded-lg text-sm font-bold text-slate-200 hover:bg-slate-800 cursor-pointer"
                      >
                        Cancelar
                      </button>
                      <button
                        onClick={handleConfirmCancelItemInPdv}
                        disabled={isCancellingItemInPdv}
                        className="px-4 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-40 text-white font-black text-sm flex items-center gap-1.5 shadow-md transition cursor-pointer"
                      >
                        {isCancellingItemInPdv ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                        <span>Confirmar Exclusão e Estornar</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="flex-1 flex flex-col min-h-0 space-y-3">
                {/* 1. Barra de Filtros de Período e Busca */}
                <div className="p-3 bg-slate-950/70 border border-slate-600 rounded-2xl flex flex-col gap-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {/* Presets Rápidos de Período */}
                    <div className="flex items-center gap-1.5 bg-slate-900/90 p-1 rounded-xl border border-slate-600">
                      <button
                        type="button"
                        onClick={() => applyPeriodPreset('HOJE')}
                        className={`px-3 py-1 rounded-lg text-sm font-bold transition cursor-pointer ${
                          salesPeriodPreset === 'HOJE'
                            ? 'bg-blue-600 text-white shadow-sm'
                            : 'text-slate-200 hover:text-slate-200 hover:bg-slate-800'
                        }`}
                      >
                        Hoje
                      </button>
                      <button
                        type="button"
                        onClick={() => applyPeriodPreset('ONTEM')}
                        className={`px-3 py-1 rounded-lg text-sm font-bold transition cursor-pointer ${
                          salesPeriodPreset === 'ONTEM'
                            ? 'bg-blue-600 text-white shadow-sm'
                            : 'text-slate-200 hover:text-slate-200 hover:bg-slate-800'
                        }`}
                      >
                        Ontem
                      </button>
                      <button
                        type="button"
                        onClick={() => applyPeriodPreset('7DIAS')}
                        className={`px-3 py-1 rounded-lg text-sm font-bold transition cursor-pointer ${
                          salesPeriodPreset === '7DIAS'
                            ? 'bg-blue-600 text-white shadow-sm'
                            : 'text-slate-200 hover:text-slate-200 hover:bg-slate-800'
                        }`}
                      >
                        7 Dias
                      </button>
                      <button
                        type="button"
                        onClick={() => applyPeriodPreset('MES')}
                        className={`px-3 py-1 rounded-lg text-sm font-bold transition cursor-pointer ${
                          salesPeriodPreset === 'MES'
                            ? 'bg-blue-600 text-white shadow-sm'
                            : 'text-slate-200 hover:text-slate-200 hover:bg-slate-800'
                        }`}
                      >
                        Este Mês
                      </button>
                    </div>

                    {/* Inputs de Data (De / Até) */}
                    <div className="flex items-center gap-2 text-sm">
                      <div className="flex items-center gap-1.5 bg-slate-900 border border-slate-600 px-2.5 py-1 rounded-xl">
                        <span className="text-slate-200 font-bold">De:</span>
                        <input
                          type="date"
                          value={salesStartDate}
                          onChange={(e) => {
                            setSalesStartDate(e.target.value);
                            setSalesPeriodPreset('CUSTOM');
                          }}
                          className="bg-transparent text-slate-200 font-mono text-sm focus:outline-none cursor-pointer"
                        />
                      </div>
                      <div className="flex items-center gap-1.5 bg-slate-900 border border-slate-600 px-2.5 py-1 rounded-xl">
                        <span className="text-slate-200 font-bold">Até:</span>
                        <input
                          type="date"
                          value={salesEndDate}
                          onChange={(e) => {
                            setSalesEndDate(e.target.value);
                            setSalesPeriodPreset('CUSTOM');
                          }}
                          className="bg-transparent text-slate-200 font-mono text-sm focus:outline-none cursor-pointer"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Linha 2 de Filtros: Status, Pagamento, Busca e Botão Atualizar */}
                  <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-850">
                    {/* Status */}
                    <select
                      value={salesStatusFilter}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSalesStatusFilter(val);
                        fetchRecentSales(salesStartDate, salesEndDate, val, salesPaymentFilter);
                      }}
                      className="px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-600 text-sm text-slate-200 font-medium focus:outline-none focus:border-blue-500 cursor-pointer"
                    >
                      <option value="TODOS">Todos os Status</option>
                      <option value="CONCLUIDA">Concluídas</option>
                      <option value="CANCELADA">Canceladas</option>
                    </select>

                    {/* Forma de Pagamento */}
                    <select
                      value={salesPaymentFilter}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSalesPaymentFilter(val);
                        fetchRecentSales(salesStartDate, salesEndDate, salesStatusFilter, val);
                      }}
                      className="px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-600 text-sm text-slate-200 font-medium focus:outline-none focus:border-blue-500 cursor-pointer"
                    >
                      <option value="TODOS">Todos os Pagamentos</option>
                      <option value="DINHEIRO">Dinheiro</option>
                      <option value="CARTAO_DEBITO">Cartão Débito</option>
                      <option value="CARTAO_CREDITO">Cartão Crédito</option>
                      <option value="PIX">PIX</option>
                      <option value="PIX_DIRETO">PIX Direto na Conta</option>
                      <option value="CREDIARIO">Crediário / Convênio</option>
                    </select>

                    {/* Tipo de Atendimento (Todos / Entregas / Venda Local) */}
                    <select
                      value={salesDeliveryFilter}
                      onChange={(e) => {
                        const val = e.target.value as 'TODOS' | 'ENTREGA' | 'LOCAL';
                        setSalesDeliveryFilter(val);
                        fetchRecentSales(salesStartDate, salesEndDate, salesStatusFilter, salesPaymentFilter, val);
                      }}
                      className="px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-600 text-sm text-slate-200 font-medium focus:outline-none focus:border-orange-500 cursor-pointer"
                    >
                      <option value="TODOS">Local + Entregas</option>
                      <option value="ENTREGA">Somente Entregas</option>
                      <option value="LOCAL">Somente Venda Local</option>
                    </select>

                    {/* Busca Rápida */}
                    <div className="flex-1 min-w-[200px] relative">
                      <Search className="w-3.5 h-3.5 text-slate-200 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={salesSearchQuery}
                        onChange={(e) => setSalesSearchQuery(e.target.value)}
                        placeholder="Filtrar por cupom, cliente, vendedor ou CPF..."
                        className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-slate-900 border border-slate-600 text-sm text-slate-200 placeholder-slate-300 focus:outline-none focus:border-blue-500"
                      />
                      {salesSearchQuery && (
                        <button
                          type="button"
                          onClick={() => setSalesSearchQuery('')}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-200 hover:text-white"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>

                    {/* Botão Atualizar */}
                    <button
                      type="button"
                      onClick={() => fetchRecentSales()}
                      disabled={isLoadingRecent}
                      className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold text-sm flex items-center gap-1.5 shadow-sm transition cursor-pointer"
                      title="Aplicar filtros e atualizar vendas"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isLoadingRecent ? 'animate-spin' : ''}`} />
                      <span>Filtrar</span>
                    </button>

                    {/* Botão Painel / Relatório Gerencial de Entregas */}
                    <button
                      type="button"
                      onClick={() => setIsDeliveryAnalyticsOpen(true)}
                      className="px-3 py-1.5 rounded-xl bg-orange-600 hover:bg-orange-500 text-white font-black text-sm flex items-center gap-1.5 shadow-sm transition cursor-pointer"
                      title="Abrir Painel Gerencial Completo de Entregas (Bairros, Picos, Comparativo, Canais e Impressão)"
                    >
                      <Truck className="w-3.5 h-3.5" />
                      <span>Painel de Entregas ({salesSummary.deliveriesCount})</span>
                    </button>
                  </div>
                </div>

                {/* 2. Resumo Totalizador do Período */}
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                  <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-600/80 flex flex-col">
                    <span className="text-[13px] font-black uppercase tracking-wider text-slate-200">Total Faturado</span>
                    <span className="text-lg sm:text-lg font-mono font-black text-emerald-400">
                      R$ {salesSummary.totalFaturado.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </span>
                  </div>

                  <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-600/80 flex flex-col">
                    <span className="text-[13px] font-black uppercase tracking-wider text-slate-200">Vendas Concluídas</span>
                    <span className="text-lg sm:text-lg font-mono font-bold text-slate-200">
                      {salesSummary.concluidasCount} <span className="text-sm text-slate-200 font-normal">de {salesSummary.totalVendas}</span>
                    </span>
                  </div>

                  <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-600/80 flex flex-col">
                    <span className="text-[13px] font-black uppercase tracking-wider text-slate-200">Ticket Médio</span>
                    <span className="text-lg sm:text-lg font-mono font-bold text-blue-400">
                      R$ {salesSummary.ticketMedio.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </span>
                  </div>

                  <div className="p-2.5 rounded-xl bg-slate-950/60 border border-orange-800/60 flex flex-col">
                    <span className="text-[13px] font-black uppercase tracking-wider text-orange-300 flex items-center gap-1">
                      <Truck className="w-3 h-3" /> Entregas
                    </span>
                    <span className="text-lg sm:text-lg font-mono font-bold text-orange-400">
                      {salesSummary.deliveriesCount}{' '}
                      <span className="text-sm font-normal text-orange-300/80">
                        (R$ {salesSummary.deliveriesTotal.toFixed(2)})
                      </span>
                    </span>
                  </div>

                  <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-600/80 flex flex-col">
                    <span className="text-[13px] font-black uppercase tracking-wider text-slate-200">Canceladas</span>
                    <span className="text-lg sm:text-lg font-mono font-bold text-rose-400">
                      {salesSummary.canceladasCount} <span className="text-sm font-normal text-rose-300/70">(R$ {salesSummary.totalCancelado.toFixed(2)})</span>
                    </span>
                  </div>
                </div>

                {/* 3. Tabela de Alta Densidade de Vendas */}
                <div className="flex-1 overflow-x-auto overflow-y-auto min-h-[300px] border border-slate-600 rounded-2xl bg-slate-950/70 shadow-inner">
                  {isLoadingRecent ? (
                    <div className="flex flex-col items-center justify-center py-16 text-slate-200 text-sm gap-2">
                      <RefreshCw className="w-5 h-5 animate-spin text-blue-400" />
                      <span>Carregando vendas do período...</span>
                    </div>
                  ) : filteredSalesList.length === 0 ? (
                    <div className="text-center py-16 text-slate-300 text-sm">
                      Nenhuma venda encontrada para o período e filtros selecionados.
                    </div>
                  ) : (
                    <table className="w-full border-collapse text-left text-sm">
                      <thead className="sticky top-0 z-10 bg-slate-900 border-b border-slate-600 shadow-sm">
                        <tr>
                          <th className="whitespace-nowrap px-3 py-2 text-[14px] font-black uppercase text-slate-200 w-24">
                            Cupom
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-[14px] font-black uppercase text-slate-200 w-32">
                            Data / Hora
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-[14px] font-black uppercase text-slate-200">
                            Cliente / Vendedor
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-[14px] font-black uppercase text-slate-200 text-center w-16">
                            Itens
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-[14px] font-black uppercase text-slate-200 w-36">
                            Pagamento
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-[14px] font-black uppercase text-slate-200 w-48">
                            Situação & Fiscal
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-[14px] font-black uppercase text-slate-200 text-right w-28">
                            Total (R$)
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-[14px] font-black uppercase text-slate-200 text-center w-36">
                            Ações
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-600/50">
                        {filteredSalesList.map((s) => {
                          const isCancelled = s.status === 'CANCELADA';
                          const hasDanfe = s.nfe_number || s.fiscal_status === 'EMITIDO' || s.fiscal_status === 'CONTINGENCIA';

                          return (
                            <tr
                              key={s.id}
                              className={`hover:bg-slate-850/80 transition-colors h-10 ${
                                isCancelled ? 'bg-rose-950/15 text-slate-200' : 'bg-transparent text-slate-200'
                              }`}
                            >
                              {/* Coluna 1: Cupom / ID */}
                              <td className="px-3 py-1.5 whitespace-nowrap">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-mono font-bold text-sm text-slate-200">
                                    #{s.id}
                                  </span>
                                  {s.origin === 'DIGIFARMA' && (
                                    <span className="px-1 py-0.2 rounded text-[12px] font-bold bg-sky-950 text-sky-400 border border-sky-800">
                                      DIGI
                                    </span>
                                  )}
                                  {s.is_delivery && (
                                    <span className="px-1.5 py-0.2 rounded text-[12px] font-black bg-orange-950 text-orange-300 border border-orange-600/60 inline-flex items-center gap-0.5">
                                      <Truck className="w-2.5 h-2.5" />
                                      ENTREGA{s.delivery_neighborhood ? ` • ${s.delivery_neighborhood}` : ''}
                                    </span>
                                  )}
                                </div>
                              </td>

                              {/* Coluna 2: Data / Hora */}
                              <td className="px-3 py-1.5 whitespace-nowrap font-mono text-[14px] text-slate-200">
                                {s.sale_date ? s.sale_date.split('-').reverse().slice(0, 2).join('/') : '--/--'} • {s.sale_time || '--:--'}
                              </td>

                              {/* Coluna 3: Cliente / Vendedor (1 Linha Compacta) */}
                              <td className="px-3 py-1.5">
                                <div className="flex items-center gap-1.5 text-sm truncate max-w-[280px]">
                                  <span className={`font-semibold truncate ${isCancelled ? 'line-through text-slate-300' : 'text-slate-100'}`}>
                                    {s.customer_name || 'Consumidor Final'}
                                  </span>
                                  {(s.seller_name || s.user_name) && (
                                    <span className="text-[14px] text-slate-200 truncate hidden md:inline">
                                      • Vend: {s.seller_name || s.user_name}
                                    </span>
                                  )}
                                  {s.customer_document && (
                                    <span className="text-[13px] text-slate-200 font-mono hidden lg:inline">
                                      • CPF: {s.customer_document}
                                    </span>
                                  )}
                                </div>
                              </td>

                              {/* Coluna 4: Total de Itens */}
                              <td className="px-3 py-1.5 text-center whitespace-nowrap">
                                <span className="inline-block px-2 py-0.5 rounded-md bg-slate-900 border border-slate-600 text-[14px] font-mono font-bold text-slate-300">
                                  {s.total_items || 1} un
                                </span>
                              </td>

                              {/* Coluna 5: Meio de Pagamento */}
                              <td className="px-3 py-1.5 whitespace-nowrap">
                                <span className="text-[14px] text-slate-300 font-medium truncate block max-w-[140px]" title={s.payment_methods || 'Dinheiro'}>
                                  {s.payment_methods || 'Dinheiro'}
                                </span>
                              </td>

                              {/* Coluna 6: Situação & Status Fiscal */}
                              <td className="px-3 py-1.5 whitespace-nowrap">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[13px] font-black uppercase ${
                                      isCancelled
                                        ? 'bg-rose-900/60 text-rose-300 border border-rose-800/80'
                                        : 'bg-emerald-950/60 text-emerald-300 border border-emerald-800/80'
                                    }`}
                                    title={s.cancellation_reason ? `Motivo: ${s.cancellation_reason}` : undefined}
                                  >
                                    {s.status}
                                  </span>

                                  {hasDanfe && (
                                    <span className="px-1.5 py-0.5 rounded text-[13px] font-bold bg-blue-950/70 text-blue-300 border border-blue-800/70">
                                      NFC-e #{s.nfe_number || 'OK'}
                                    </span>
                                  )}

                                  {s.digifarma_sync_status === 'SINCRONIZADO' ? (
                                    <span className="px-1.5 py-0.5 rounded text-[13px] font-bold bg-sky-950/70 text-sky-400 border border-sky-800/70">
                                      Digi #{s.digifarma_venda_id || 'OK'}
                                    </span>
                                  ) : !isCancelled && (
                                    <button
                                      type="button"
                                      title={s.digifarma_sync_error ? `Erro Digifarma: ${s.digifarma_sync_error}` : 'Pendente de envio ao Digifarma (Clique para tentar sincronizar agora)'}
                                      onClick={() => handleSyncSingleSale(s.id)}
                                      className="px-1.5 py-0.5 rounded text-[13px] font-bold bg-amber-950/70 text-amber-300 border border-amber-800/70 hover:bg-amber-900 flex items-center gap-1 cursor-pointer transition-colors"
                                    >
                                      Pendente <RefreshCw className="w-2.5 h-2.5" />
                                    </button>
                                  )}
                                </div>
                              </td>

                              {/* Coluna 7: Valor Total (Alinhado à Direita) */}
                              <td className="px-3 py-1.5 text-right whitespace-nowrap">
                                <span className={`font-mono font-bold text-base ${
                                  isCancelled ? 'line-through text-rose-400/80' : 'text-emerald-400'
                                }`}>
                                  R$ {Number(s.total_value).toFixed(2)}
                                </span>
                              </td>

                              {/* Coluna 8: Ações Enxutas por Ícone com Tooltips */}
                              <td className="px-3 py-1.5 text-center whitespace-nowrap">
                                <div className="inline-flex items-center gap-1">
                                  {/* Ver Itens */}
                                  <button
                                    type="button"
                                    onClick={() => handleInspectSale(s.id)}
                                    className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-sky-400 border border-slate-600 hover:border-slate-700 transition cursor-pointer"
                                    title="Ver itens e exclusão individual (Padrão Digifarma)"
                                  >
                                    <Receipt className="w-3.5 h-3.5" />
                                  </button>

                                  {/* Reimprimir Cupom Térmico */}
                                  <button
                                    type="button"
                                    onClick={() => handlePrintSaleReceipt(s)}
                                    className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-emerald-400 border border-slate-600 hover:border-slate-700 transition cursor-pointer"
                                    title="Reimprimir Cupom / Notinha térmica desta venda (com QR Code)"
                                  >
                                    <Printer className="w-3.5 h-3.5" />
                                  </button>

                                  {/* Abrir DANFE NFC-e */}
                                  {hasDanfe && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenDanfeFromList(s)}
                                      className="p-1.5 rounded-lg bg-emerald-950/60 hover:bg-emerald-900 text-emerald-300 border border-emerald-800/80 transition cursor-pointer"
                                      title={`Visualizar / Imprimir DANFE NFC-e #${s.nfe_number || ''}`}
                                    >
                                      <QrCode className="w-3.5 h-3.5" />
                                    </button>
                                  )}

                                  {/* Cancelar Venda Completa */}
                                  {!isCancelled && (
                                    <button
                                      type="button"
                                      onClick={() => setSaleToCancel(s)}
                                      className="p-1.5 rounded-lg bg-rose-950/60 hover:bg-rose-900 text-rose-300 border border-rose-800/80 transition cursor-pointer"
                                      title="Cancelar toda a venda e estornar estoque completo"
                                    >
                                      <RotateCcw className="w-3.5 h-3.5" />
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
              </div>
            )}

            {/* Submodal de Confirmação de Cancelamento com Regras Fiscais SEFAZ & Digifarma */}
            {saleToCancel && (() => {
              const hasNfce = saleToCancel.fiscal_status === 'EMITIDO' || Boolean(saleToCancel.nfe_number);
              const dataRef = saleToCancel.issued_at ? new Date(saleToCancel.issued_at) : new Date(saleToCancel.created_at);
              const minutosDecorridos = Math.max(0, Math.floor((Date.now() - dataRef.getTime()) / (60 * 1000)));
              const prazoExpirado = minutosDecorridos > 30;
              const minutosRestantes = Math.max(0, 30 - minutosDecorridos);
              const motivoValido = !hasNfce || cancelReason.trim().length >= 15;

              return (
                <div className="mt-3 p-4 bg-rose-950/40 border border-rose-900 rounded-2xl animate-in fade-in duration-150 space-y-3">
                  <div className="flex items-center justify-between border-b border-rose-900/60 pb-2">
                    <h4 className="text-sm font-black uppercase tracking-wider text-rose-300 flex items-center gap-1.5">
                      <AlertCircle className="w-4 h-4 text-rose-400" />
                      Cancelar Venda #{saleToCancel.id} • R$ {Number(saleToCancel.total_value).toFixed(2)}
                    </h4>
                    {hasNfce && (
                      <span className="font-mono text-[13px] bg-rose-900/60 text-rose-200 px-2 py-0.5 rounded border border-rose-700">
                        NFC-e #{saleToCancel.nfe_number}
                      </span>
                    )}
                  </div>

                  {/* Diagnóstico do Prazo Legal da SEFAZ */}
                  {hasNfce && (
                    <div className={`p-2.5 rounded-xl border text-sm flex items-start gap-2 ${
                      prazoExpirado 
                        ? 'bg-amber-950/60 border-amber-800 text-amber-200' 
                        : 'bg-emerald-950/60 border-emerald-800 text-emerald-200'
                    }`}>
                      <Clock className="w-4 h-4 shrink-0 mt-0.5" />
                      <div>
                        {prazoExpirado ? (
                          <>
                            <div className="font-bold text-amber-300">⚠️ Prazo Legal da SEFAZ (30 min) Expirado</div>
                            <div className="text-[14px] text-amber-200/90 mt-0.5">
                              Emitido há <strong>{minutosDecorridos} minutos</strong>. Na SEFAZ MG o cancelamento direto por evento é bloqueado após 30 min. O estorno pode ser lançado internamente ou por NF-e de devolução.
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="font-bold text-emerald-300">✅ Dentro do Prazo Legal SEFAZ (30 minutos)</div>
                            <div className="text-[14px] text-emerald-200/90 mt-0.5">
                              Restam <strong>{minutosRestantes} minutos</strong> para envio do Evento 110111 de Cancelamento síncrono à SEFAZ.
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  )}

                  <div>
                    <div className="flex justify-between items-center mb-1">
                      <label className="text-sm font-bold text-slate-300">
                        Motivo do Cancelamento {hasNfce && <span className="text-rose-400">* (mínimo 15 caracteres)</span>}:
                      </label>
                      {hasNfce && (
                        <span className={`text-[13px] font-mono font-bold ${
                          cancelReason.trim().length >= 15 ? 'text-emerald-400' : 'text-amber-400'
                        }`}>
                          {cancelReason.trim().length} / 15 caracteres
                        </span>
                      )}
                    </div>
                    <input
                      type="text"
                      value={cancelReason}
                      onChange={(e) => setCancelReason(e.target.value)}
                      placeholder="Ex: Desistência da compra pelo consumidor no balcão"
                      autoFocus
                      className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-rose-800 text-sm font-medium text-slate-100 placeholder-slate-300 focus:outline-none focus:border-rose-500"
                    />

                    {/* Atalhos de Motivos Válidos para Agilizar o Balcão */}
                    <div className="flex flex-wrap gap-1.5 mt-2">
                      {[
                        'Desistência da compra pelo cliente no balcão',
                        'Erro no lançamento da quantidade de itens',
                        'Forma de pagamento informada incorretamente',
                        'Produto com embalagem danificada na entrega'
                      ].map(mot => (
                        <button
                          key={mot}
                          type="button"
                          onClick={() => setCancelReason(mot)}
                          className="text-[13px] bg-slate-900 hover:bg-slate-800 text-slate-200 hover:text-slate-200 px-2 py-0.5 rounded border border-rose-900/60"
                        >
                          {mot}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex justify-end gap-2 pt-2 border-t border-rose-900/60">
                    <button
                      onClick={() => {
                        setSaleToCancel(null);
                        setCancelReason('');
                      }}
                      className="px-3 py-1.5 rounded-xl text-sm font-bold text-slate-200 hover:bg-slate-800"
                    >
                      Voltar
                    </button>
                    <button
                      onClick={handleConfirmCancelSale}
                      disabled={isCancelling || (hasNfce && !motivoValido)}
                      className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-40 text-white font-black text-sm flex items-center gap-1.5 shadow-md transition"
                    >
                      {isCancelling ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
                      <span>Confirmar Estorno Completo</span>
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL 7: DANFE NFC-e COM QR CODE SEFAZ */}
      {/* ========================================================================= */}
      {activeDanfeModal && (
        <DanfeNfceModal
          danfe={activeDanfeModal}
          onClose={() => {
            setActiveDanfeModal(null);
            focusBarcodeInput();
          }}
        />
      )}

      {/* ========================================================================= */}
      {/* MODAL 8: CONFIGURAÇÕES FISCAIS & CERTIFICADO A1 */}
      {/* ========================================================================= */}
      {isFiscalSettingsOpen && (
        <FiscalSettingsModal
          isOpen={isFiscalSettingsOpen}
          onClose={() => {
            setIsFiscalSettingsOpen(false);
            focusBarcodeInput();
          }}
        />
      )}

      {/* ========================================================================= */}
      {/* MODAL 9: RECEITAS RETIDAS & CONTROLE ESPECIAL (SNGPC) */}
      {/* ========================================================================= */}
      <ControlledRecipeModal
        isOpen={isControlledRecipeOpen}
        controlledItems={
          controlledItemsInCart.length > 0
            ? controlledItemsInCart
            : (activeControlledItem ? [activeControlledItem] : [])
        }
        initialBuyer={{
          name: customerNameInput || selectedCustomer?.name,
          cpf: customerCpf || selectedCustomer?.cpf,
          phone: selectedCustomer?.phone
        }}
        existingRecipes={controlledRecipesData}
        initialActiveCode={activeControlledItem?.code || null}
        onClose={() => {
          setIsControlledRecipeOpen(false);
          setIsFinishingSale(false);
          setActiveControlledItem(null);
          focusBarcodeInput();
        }}
        onConfirm={(recipesData) => {
          setControlledRecipesData(recipesData);
          setIsControlledRecipeOpen(false);
          setActiveControlledItem(null);
          addToast(`Dados da receita retida vinculados com sucesso (${recipesData.length} ${recipesData.length === 1 ? 'item' : 'itens'})!`, 'success');
          if (isFinishingSale) {
            setIsFinishingSale(false);
            handleConfirmCheckout();
          } else {
            focusBarcodeInput();
          }
        }}
      />

      {/* ========================================================================= */}
      {/* MODAL 9.5: GUIA FARMACÊUTICO & POSOLOGIA (BALCÃO + IA GRADUAL)           */}
      {/* ========================================================================= */}
      <ProductPosologyModal
        isOpen={isPosologyModalOpen}
        initialProduct={posologyTarget}
        operatorName={currentSeller?.name || currentUser?.name || 'Farmacêutico'}
        selectedPaymentMethod={selectedMethod}
        onClose={() => {
          setIsPosologyModalOpen(false);
          setPosologyTarget(null);
          focusBarcodeInput();
        }}
        onAddProductToCart={(prod) => {
          addItemToCart(prod, 1);
          focusBarcodeInput();
        }}
        onPosologyUpdated={(code, rec) => {
          setPosologyStatusMap(prev => ({
            ...prev,
            [code]: rec.is_medication ? 'READY' : 'NON_MED'
          }));
        }}
      />

      {/* ========================================================================= */}
      {/* MODAL 10: IDENTIFICAÇÃO RÁPIDA DO VENDEDOR (CHAVE DE ACESSO DO LOGIN)     */}
      {/* ========================================================================= */}
      {isSellerModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border-2 border-emerald-500/70 rounded-3xl shadow-2xl max-w-sm w-full p-6 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-600 pb-3 mb-4">
              <h3 className="font-black text-base text-white flex items-center gap-2">
                <Key className="w-4 h-4 text-emerald-400" />
                Identificação do Vendedor
              </h3>
              <button 
                onClick={() => {
                  setIsSellerModalOpen(false);
                  setIsPendingCheckout(false);
                  focusBarcodeInput();
                }} 
                className="text-slate-200 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {isSessionExpired && (
              <div className="mb-3.5 p-3 rounded-xl bg-rose-950/70 border border-rose-500/60 flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <div>
                  <p className="text-[14px] font-black uppercase tracking-wider text-rose-300">
                    Sessão de segurança expirada
                  </p>
                  <p className="text-sm text-rose-100/90 mt-0.5 leading-snug">
                    Digite sua chave de acesso abaixo para renovar o terminal e retomar a leitura de produtos imediatamente (seu carrinho não foi perdido).
                  </p>
                </div>
              </div>
            )}

            {currentSeller && (
              <div className="mb-3.5 p-2.5 rounded-xl bg-emerald-950/50 border border-emerald-500/40 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <UserCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                  <div>
                    <p className="text-[13px] text-emerald-300 font-bold uppercase tracking-wider">Vendedor Ativo no Terminal</p>
                    <p className="text-sm font-black text-white">{currentSeller.name}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    handleSetSeller(null);
                    addToast('Vendedor desvinculado do terminal.', 'info');
                  }}
                  className="px-2 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/40 text-rose-300 text-[13px] font-bold border border-rose-400/30 transition-all"
                  title="Desvincular vendedor e exigir nova identificação"
                >
                  Desvincular
                </button>
              </div>
            )}

            <p className="text-sm text-slate-300 mb-3 leading-relaxed">
              Digite a <strong className="text-emerald-400">chave de acesso de login</strong> do vendedor para fixar neste terminal:
            </p>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleIdentifySeller();
              }}
            >
              <div className="relative mb-3">
                <input
                  ref={sellerKeyInputRef}
                  type="password"
                  autoFocus
                  value={sellerKeyInput}
                  onChange={(e) => setSellerKeyInput(e.target.value)}
                  placeholder="Chave de acesso / PIN"
                  className="w-full pl-4 pr-10 py-3 rounded-2xl bg-slate-950 border-2 border-emerald-500/60 text-emerald-300 font-mono text-center text-lg tracking-widest font-black focus:outline-none focus:border-emerald-400 shadow-inner"
                />
                {isIdentifyingSeller && (
                  <div className="absolute right-3 top-3.5">
                    <RefreshCw className="w-5 h-5 text-emerald-400 animate-spin" />
                  </div>
                )}
              </div>

              <div className="mb-4 flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-slate-950/60 border border-slate-600 text-[14px] text-slate-300">
                <span className="text-emerald-400">🔒</span>
                <span>O vendedor permanecerá <strong>fixo</strong> mesmo ao fechar e reabrir o PDV.</span>
              </div>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setIsSellerModalOpen(false);
                    setIsPendingCheckout(false);
                    focusBarcodeInput();
                  }}
                  className="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold transition-all"
                >
                  Cancelar [ESC]
                </button>
                <button
                  type="submit"
                  disabled={isIdentifyingSeller || !sellerKeyInput.trim()}
                  className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-sm font-black transition-all shadow-md flex items-center justify-center gap-1.5"
                >
                  {isIdentifyingSeller ? <RefreshCw className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                  Confirmar [ENTER]
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL 11: VÍNCULO AO DIGIFARMA OU CADASTRO EXPRESSO NO CAIXA              */}
      {/* ========================================================================= */}
      {isUnregisteredModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border-2 border-emerald-500/70 rounded-3xl shadow-2xl max-w-lg w-full p-6 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-600 pb-3 mb-4">
              <h3 className="font-black text-base text-white flex items-center gap-2">
                {unregisteredModalMode === 'link' ? (
                  <>
                    <Link2 className="w-5 h-5 text-blue-400" />
                    Vincular Código a Produto do Digifarma
                  </>
                ) : (
                  <>
                    <Zap className="w-5 h-5 text-amber-400" />
                    Cadastro Expresso no Caixa • Blindagem Fiscal
                  </>
                )}
              </h3>
              <button 
                onClick={() => {
                  setIsUnregisteredModalOpen(false);
                  focusBarcodeInput();
                }} 
                className="text-slate-200 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Abas Alternadoras: Vincular ao Digifarma vs Cadastro Expresso */}
            <div className="flex rounded-xl bg-slate-950 p-1 border border-slate-600 mb-4">
              <button
                type="button"
                onClick={() => {
                  setUnregisteredModalMode('link');
                  setTimeout(() => linkSearchInputRef.current?.focus(), 100);
                }}
                className={`flex-1 py-1.5 px-3 rounded-lg text-sm font-black flex items-center justify-center gap-1.5 transition-all ${
                  unregisteredModalMode === 'link'
                    ? 'bg-blue-600 text-white shadow-md'
                    : 'text-slate-200 hover:text-slate-200'
                }`}
              >
                <Link2 className="w-3.5 h-3.5" />
                Vincular a Produto Existente
              </button>
              <button
                type="button"
                onClick={() => {
                  setUnregisteredModalMode('express');
                  setTimeout(() => unregisteredNameInputRef.current?.focus(), 100);
                }}
                className={`flex-1 py-1.5 px-3 rounded-lg text-sm font-black flex items-center justify-center gap-1.5 transition-all ${
                  unregisteredModalMode === 'express'
                    ? 'bg-emerald-600 text-white shadow-md'
                    : 'text-slate-200 hover:text-slate-200'
                }`}
              >
                <Zap className="w-3.5 h-3.5" />
                Novo Cadastro Expresso
              </button>
            </div>

            {unregisteredModalMode === 'link' ? (
              /* ABA DE VÍNCULO AO DIGIFARMA */
              <div className="space-y-3.5">
                <div className="bg-blue-950/40 border border-blue-600/40 rounded-xl p-3 flex items-start gap-2.5 text-sm text-blue-200/90 leading-relaxed">
                  <AlertCircle className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
                  <div>
                    Código bipado: <strong className="text-white font-mono bg-blue-900/60 px-1.5 py-0.5 rounded border border-blue-700">{unregisteredBarcode}</strong>.
                    <p className="mt-1 text-[14px] text-blue-300">
                      Bipou uma cartela ou item com código diferente? Busque abaixo o produto no Digifarma para associar este EAN permanentemente e aplicar o preço oficial.
                    </p>
                  </div>
                </div>

                <div className="flex gap-2">
                  <div className="flex-1 relative">
                    <Search className="w-4 h-4 text-slate-200 absolute left-3 top-3" />
                    <input
                      ref={linkSearchInputRef}
                      type="text"
                      value={linkSearchQuery}
                      onChange={(e) => {
                        setLinkSearchQuery(e.target.value);
                        searchProductsToLink(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          searchProductsToLink(linkSearchQuery);
                        }
                      }}
                      placeholder="Buscar por nome ou código (ex: dipirona, 106442)..."
                      className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-base font-semibold focus:outline-none focus:border-blue-400"
                    />
                  </div>
                  <div className="flex items-center bg-slate-950 border border-slate-700 rounded-xl px-2">
                    <span className="text-[13px] text-slate-200 font-bold uppercase mr-1">Qtd:</span>
                    <input
                      type="number"
                      min="1"
                      value={unregisteredQuantity}
                      onChange={(e) => setUnregisteredQuantity(Math.max(1, parseInt(e.target.value, 10) || 1))}
                      className="w-12 bg-transparent text-center font-mono font-bold text-slate-200 text-base focus:outline-none"
                    />
                  </div>
                </div>

                {/* Lista de Resultados da Busca */}
                <div className="max-h-60 overflow-y-auto divide-y divide-slate-600 border border-slate-600 rounded-xl bg-slate-950/70">
                  {isLinkSearching ? (
                    <div className="p-4 text-center text-sm text-slate-200 flex items-center justify-center gap-2">
                      <RefreshCw className="w-4 h-4 animate-spin text-blue-400" />
                      Consultando banco de dados...
                    </div>
                  ) : linkSearchResults.length === 0 ? (
                    <div className="p-4 text-center text-sm text-slate-300">
                      {linkSearchQuery.length >= 2 ? 'Nenhum produto encontrado com este termo.' : 'Digite pelo menos 2 letras do nome ou código do produto.'}
                    </div>
                  ) : (
                    linkSearchResults.map((prod) => (
                      <div
                        key={prod.code}
                        className="p-3 hover:bg-slate-800/80 transition-colors flex items-center justify-between gap-3 group"
                      >
                        <div className="min-w-0">
                          <div className="font-bold text-sm text-slate-100 group-hover:text-blue-300 truncate">
                            {prod.name}
                          </div>
                          <div className="text-[13px] font-mono text-slate-200 mt-0.5">
                            Cód: <strong>{prod.code}</strong> | EAN: {prod.barcode || 'S/N'} | Estoque: <span className={prod.stock_qty > 0 ? 'text-emerald-400 font-bold' : 'text-rose-400'}>{prod.stock_qty} un</span>
                          </div>
                        </div>
                        <div className="text-right shrink-0 flex items-center gap-2">
                          <div className="font-mono text-sm font-black text-emerald-400">
                            R$ {resolveProductUnitPrice(prod, selectedMethod).unitPrice.toFixed(2)}
                          </div>
                          <button
                            type="button"
                            disabled={isLinkingBarcode}
                            onClick={() => handleLinkBarcodeToProduct(prod)}
                            className="py-1 px-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-[14px] font-bold shadow transition-all flex items-center gap-1"
                          >
                            {isLinkingBarcode ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Link2 className="w-3 h-3" />}
                            Vincular
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>

                <div className="flex justify-end pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIsUnregisteredModalOpen(false);
                      focusBarcodeInput();
                    }}
                    className="py-2 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold transition-all"
                  >
                    Fechar [ESC]
                  </button>
                </div>
              </div>
            ) : (
              /* ABA DE CADASTRO EXPRESSO INTELIGENTE COM DIGIFARMA */
              <>
                {/* Identificação de Código de Barras vs Sem Código */}
                <div className="mb-3 p-2.5 rounded-xl bg-slate-950/80 border border-slate-600 text-sm flex items-center justify-between">
                  {unregisteredBarcode && !unregisteredBarcode.startsWith('*') ? (
                    <>
                      <div className="flex items-center gap-2">
                        <Barcode className="w-4 h-4 text-emerald-400" />
                        <span className="text-slate-200 font-mono text-[14px]">Código de barras:</span>
                        <span className="text-emerald-300 font-mono font-bold">{unregisteredBarcode}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setUnregisteredBarcode('')}
                        className="text-[13px] text-amber-400 hover:text-amber-300 underline font-medium"
                      >
                        Remover código (tornar sem código)
                      </button>
                    </>
                  ) : (
                    <div className="flex items-center gap-2 text-amber-300 font-semibold text-sm">
                      <Sparkles className="w-4 h-4 text-amber-400 shrink-0" />
                      <span>✨ Produto Sem Código de Barras (Gerado interno e SEFAZ &quot;SEM GTIN&quot;)</span>
                    </div>
                  )}
                </div>

                <form onSubmit={handleConfirmUnregisteredProduct} className="space-y-3">
                  {/* Seleção de Categoria Rápida (Auto-preenche NCM) */}
                  <div>
                    <label className="block text-[14px] font-bold text-slate-200 uppercase mb-1.5 flex items-center justify-between">
                      <span>Categoria Rápida:</span>
                      <span className="text-[13px] font-normal text-slate-300">Auto-preenche tributação e NCM</span>
                    </label>
                    <div className="grid grid-cols-3 gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setUnregisteredCategory('cosmetico');
                          setUnregisteredNcm('33049990');
                        }}
                        className={`py-1.5 px-2 rounded-lg text-[14px] font-bold transition-all border ${
                          unregisteredCategory === 'cosmetico'
                            ? 'bg-purple-950 border-purple-500 text-purple-200 shadow-sm'
                            : 'bg-slate-950 border-slate-600 text-slate-200 hover:text-slate-200'
                        }`}
                      >
                        Cosméticos
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setUnregisteredCategory('acessorio');
                          setUnregisteredNcm('39269090');
                        }}
                        className={`py-1.5 px-2 rounded-lg text-[14px] font-bold transition-all border ${
                          unregisteredCategory === 'acessorio'
                            ? 'bg-blue-950 border-blue-500 text-blue-200 shadow-sm'
                            : 'bg-slate-950 border-slate-600 text-slate-200 hover:text-slate-200'
                        }`}
                      >
                        Acessórios
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setUnregisteredCategory('medicamento');
                          setUnregisteredNcm('30049099');
                        }}
                        className={`py-1.5 px-2 rounded-lg text-[14px] font-bold transition-all border ${
                          unregisteredCategory === 'medicamento'
                            ? 'bg-emerald-950 border-emerald-500 text-emerald-200 shadow-sm'
                            : 'bg-slate-950 border-slate-600 text-slate-200 hover:text-slate-200'
                        }`}
                      >
                        Medicamentos
                      </button>
                    </div>
                  </div>

                  {/* Nome do Produto com limite de 60 caracteres (padrão Digifarma) */}
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-[14px] font-bold text-slate-200 uppercase">
                        Nome / Descrição do Produto:
                      </label>
                      <span className={`text-[13px] font-mono ${unregisteredName.length > 55 ? 'text-amber-400 font-bold' : 'text-slate-300'}`}>
                        {unregisteredName.length}/60 carac. (Digifarma)
                      </span>
                    </div>
                    <input
                      ref={unregisteredNameInputRef}
                      type="text"
                      maxLength={60}
                      value={unregisteredName}
                      onChange={(e) => setUnregisteredName(e.target.value)}
                      placeholder="Ex: Pinça Anatômica Ponta Fina"
                      required
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-base font-semibold focus:outline-none focus:border-amber-400"
                    />
                  </div>

                  {/* Preços e Quantidade */}
                  <div className="grid grid-cols-12 gap-2">
                    <div className="col-span-5">
                      <label className="block text-[13px] font-bold text-emerald-400 uppercase mb-1">
                        Preço Venda (R$)*:
                      </label>
                      <input
                        ref={unregisteredPriceInputRef}
                        type="text"
                        inputMode="decimal"
                        value={unregisteredPrice}
                        onChange={(e) => setUnregisteredPrice(e.target.value)}
                        placeholder="0,00"
                        required
                        className="w-full px-2.5 py-2 rounded-xl bg-slate-950 border-2 border-emerald-500/60 text-emerald-300 font-mono text-lg font-black focus:outline-none focus:border-emerald-400 text-right"
                      />
                    </div>

                    <div className="col-span-4">
                      <label className="block text-[13px] font-bold text-slate-200 uppercase mb-1">
                        Custo (R$):
                      </label>
                      <input
                        ref={unregisteredCostPriceInputRef}
                        type="text"
                        inputMode="decimal"
                        value={unregisteredCostPrice}
                        onChange={(e) => setUnregisteredCostPrice(e.target.value)}
                        placeholder="Opcional"
                        className="w-full px-2.5 py-2 rounded-xl bg-slate-950 border border-slate-700 text-slate-200 font-mono text-base focus:outline-none focus:border-slate-500 text-right"
                      />
                    </div>

                    <div className="col-span-3">
                      <label className="block text-[13px] font-bold text-slate-200 uppercase mb-1">
                        Qtd:
                      </label>
                      <div className="flex items-center bg-slate-950 border border-slate-700 rounded-xl overflow-hidden h-[38px]">
                        <button
                          type="button"
                          onClick={() => setUnregisteredQuantity(prev => Math.max(1, prev - 1))}
                          className="px-2 h-full text-slate-200 hover:text-white hover:bg-slate-800 transition-colors"
                        >
                          <Minus className="w-3 h-3" />
                        </button>
                        <input
                          type="number"
                          min="1"
                          value={unregisteredQuantity}
                          onChange={(e) => setUnregisteredQuantity(Math.max(1, parseInt(e.target.value, 10) || 1))}
                          className="w-full bg-transparent text-center font-mono font-bold text-slate-200 text-sm focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setUnregisteredQuantity(prev => prev + 1)}
                          className="px-2 h-full text-slate-200 hover:text-white hover:bg-slate-800 transition-colors"
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Integração Digifarma & Campos Automáticos */}
                  <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-600 space-y-2">
                    <label className="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={unregisteredSyncDigifarma}
                        onChange={(e) => setUnregisteredSyncDigifarma(e.target.checked)}
                        className="rounded border-slate-700 bg-slate-900 text-emerald-500 focus:ring-0 w-4 h-4 cursor-pointer"
                      />
                      <div className="flex items-center gap-1.5 text-sm font-bold text-slate-200">
                        <Database className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Gravar no Digifarma (Firebird) imediatamente</span>
                      </div>
                    </label>

                    {/* Resumo dos campos que o sistema preenche sozinho no Digifarma */}
                    <div className="text-[14px] text-slate-200 bg-slate-900/80 rounded-lg p-2 border border-slate-600/80 leading-relaxed">
                      <span className="text-emerald-400 font-semibold">⚡ Preenchimento automático: </span>
                      Fornecedor (232 DIVERSOS) • PIS/COFINS (01) • Estoque inicial (1 un) • Comissão (Geral) • Ativo (S) • Tributação (1).
                    </div>

                    {/* Dados Fiscais (NCM / CEST) */}
                    <div className="pt-1 border-t border-slate-600/60">
                      <button
                        type="button"
                        onClick={() => setShowAdvancedFiscal(!showAdvancedFiscal)}
                        className="text-[14px] text-cyan-400 hover:text-cyan-300 font-semibold flex items-center justify-between w-full"
                      >
                        <span>Campos Fiscais (NCM: {unregisteredNcm || '33049990'}{unregisteredCest ? ` / CEST: ${unregisteredCest}` : ''})</span>
                        <span className="text-[13px] text-slate-300">{showAdvancedFiscal ? '▲ Ocultar' : '▼ Personalizar'}</span>
                      </button>

                      {showAdvancedFiscal && (
                        <div className="grid grid-cols-2 gap-2 mt-2 pt-2 border-t border-slate-600/40">
                          <div>
                            <label className="block text-[13px] font-bold text-slate-200 uppercase mb-1">
                              NCM (8 dígitos):
                            </label>
                            <input
                              type="text"
                              maxLength={8}
                              value={unregisteredNcm}
                              onChange={(e) => setUnregisteredNcm(e.target.value.replace(/\D/g, ''))}
                              placeholder="33049990"
                              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 font-mono text-sm focus:outline-none focus:border-cyan-400"
                            />
                          </div>
                          <div>
                            <label className="block text-[13px] font-bold text-slate-200 uppercase mb-1">
                              CEST (7 dígitos - Opcional):
                            </label>
                            <input
                              type="text"
                              maxLength={7}
                              value={unregisteredCest}
                              onChange={(e) => setUnregisteredCest(e.target.value.replace(/\D/g, ''))}
                              placeholder="Opcional"
                              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 font-mono text-sm focus:outline-none focus:border-cyan-400"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setIsUnregisteredModalOpen(false);
                        focusBarcodeInput();
                      }}
                      className="flex-1 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold transition-all"
                    >
                      Cancelar [ESC]
                    </button>
                    <button
                      type="submit"
                      disabled={isSavingUnregistered}
                      className="flex-1 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-sm font-black transition-all shadow-md flex items-center justify-center gap-1.5"
                    >
                      {isSavingUnregistered ? (
                        <>
                          <RefreshCw className="w-4 h-4 animate-spin" />
                          <span>Gravando...</span>
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="w-4 h-4" />
                          <span>Cadastrar & Lançar no Caixa [ENTER]</span>
                        </>
                      )}
                    </button>
                  </div>
                </form>
              </>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL 11: MOVIMENTAÇÕES DE CAIXA (SANGRIA & SUPRIMENTO) [F4] */}
      {/* ========================================================================= */}
      {isCashMovementModalOpen && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-lg w-full p-5 shadow-2xl space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-600 pb-3">
              <div className="flex items-center gap-2">
                <Banknote className="w-5 h-5 text-emerald-400" />
                <h3 className="font-black text-base text-slate-100">Movimentações de Caixa • Sangria & Suprimento [F4]</h3>
              </div>
              <button 
                onClick={() => {
                  setIsCashMovementModalOpen(false);
                  focusBarcodeInput();
                }}
                className="text-slate-200 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Seletor de Tipo */}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMovementType('SANGRIA')}
                className={`py-2.5 px-3 rounded-xl border flex items-center justify-center gap-2 text-sm font-bold transition-all ${
                  movementType === 'SANGRIA'
                    ? 'bg-rose-950/80 border-rose-600 text-rose-300 shadow-lg'
                    : 'bg-slate-950 border-slate-600 text-slate-200 hover:bg-slate-800'
                }`}
              >
                <Minus className="w-4 h-4 text-rose-400" />
                <span>Sangria (Retirada)</span>
              </button>

              <button
                type="button"
                onClick={() => setMovementType('SUPRIMENTO')}
                className={`py-2.5 px-3 rounded-xl border flex items-center justify-center gap-2 text-sm font-bold transition-all ${
                  movementType === 'SUPRIMENTO'
                    ? 'bg-emerald-950/80 border-emerald-600 text-emerald-300 shadow-lg'
                    : 'bg-slate-950 border-slate-600 text-slate-200 hover:bg-slate-800'
                }`}
              >
                <Plus className="w-4 h-4 text-emerald-400" />
                <span>Suprimento (Reforço)</span>
              </button>
            </div>

            {/* Formulário de Lançamento */}
            <div className="space-y-3">
              <div>
                <label className="block text-sm font-bold text-slate-200 mb-1">Valor da Operação (R$):</label>
                <div className="relative">
                  <span className="absolute left-3 top-2.5 text-slate-300 font-mono text-base font-bold">R$</span>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    autoFocus
                    placeholder="0.00"
                    value={movementAmount}
                    onChange={(e) => setMovementAmount(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleConfirmCashMovement();
                      }
                    }}
                    className="w-full pl-10 pr-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-lg font-mono font-black text-slate-100 focus:outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-sm font-bold text-slate-200 mb-1">Motivo / Justificativa:</label>
                <input
                  type="text"
                  placeholder={movementType === 'SANGRIA' ? 'Ex: Recolhimento para cofre / pagamento despesa' : 'Ex: Troco inicial em moedas'}
                  value={movementReason}
                  onChange={(e) => setMovementReason(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-sm text-slate-200 focus:outline-none focus:border-emerald-500"
                />
              </div>

              {/* Sugestões Rápidas de Motivo */}
              <div className="flex flex-wrap gap-1.5 pt-1">
                {(movementType === 'SANGRIA'
                  ? ['Recolhimento Cofre', 'Pagamento Despesa', 'Sangria Periódica', 'Adiantamento']
                  : ['Troco Inicial', 'Aporte de Moedas', 'Suprimento Troco', 'Reforço de Caixa']
                ).map((motivo) => (
                  <button
                    key={motivo}
                    type="button"
                    onClick={() => setMovementReason(motivo)}
                    className="text-[13px] bg-slate-950 hover:bg-slate-800 text-slate-200 hover:text-slate-200 px-2 py-1 rounded-lg border border-slate-600"
                  >
                    {motivo}
                  </button>
                ))}
              </div>
            </div>

            {/* Ações */}
            <div className="flex gap-2 pt-2 border-t border-slate-600">
              <button
                type="button"
                onClick={() => {
                  setIsCashMovementModalOpen(false);
                  focusBarcodeInput();
                }}
                className="flex-1 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold rounded-xl transition"
              >
                Cancelar [ESC]
              </button>
              <button
                type="button"
                disabled={isSavingMovement || !movementAmount}
                onClick={handleConfirmCashMovement}
                className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-sm font-black rounded-xl shadow-md flex items-center justify-center gap-1.5 transition"
              >
                {isSavingMovement ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <Printer className="w-4 h-4" />
                )}
                <span>Confirmar & Imprimir</span>
              </button>
            </div>

            {/* Histórico das Últimas Movimentações do Dia */}
            {recentMovements.length > 0 && (
              <div className="pt-2 border-t border-slate-600/80">
                <span className="text-[14px] font-bold text-slate-200 block mb-1.5">Lançamentos Recentes de Hoje:</span>
                <div className="max-h-28 overflow-y-auto space-y-1 bg-slate-950 p-2 rounded-xl border border-slate-600">
                  {recentMovements.slice(0, 6).map((m: any) => (
                    <div key={m.id} className="flex items-center justify-between text-[14px] font-mono">
                      <div className="flex items-center gap-1.5">
                        <span className={`px-1 py-0.2 rounded font-bold text-[12px] ${
                          m.movement_type === 'SANGRIA' ? 'bg-rose-950 text-rose-300' : 'bg-emerald-950 text-emerald-300'
                        }`}>
                          {m.movement_type}
                        </span>
                        <span className="text-slate-300 font-sans truncate max-w-[170px]">{m.reason || 'Sem motivo'}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-slate-200 font-bold">R$ {Number(m.amount).toFixed(2)}</span>
                        <span className="text-[13px] text-slate-300">{m.created_at ? new Date(m.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : ''}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL 12: ORÇAMENTOS E PRÉ-VENDAS DO BALCÃO [F7] */}
      {/* ========================================================================= */}
      {isPreSaleModalOpen && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl max-w-2xl w-full p-5 shadow-2xl space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-600 pb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-indigo-500/10 text-indigo-400 flex items-center justify-center font-bold">
                  <FileText className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-black text-base text-slate-100">Orçamentos & Pré-Vendas do Balcão [F7]</h3>
                  <p className="text-[14px] text-slate-200">Gere orçamentos rápidos com código curto para faturar no caixa</p>
                </div>
              </div>
              <button 
                onClick={() => {
                  setIsPreSaleModalOpen(false);
                  focusBarcodeInput();
                }}
                className="text-slate-200 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Ação para Salvar o Carrinho Atual como Orçamento */}
            {cart.length > 0 && (
              <div className="bg-gradient-to-r from-indigo-950/60 to-slate-900 border border-indigo-700/60 p-3.5 rounded-2xl flex items-center justify-between gap-3 shadow-md">
                <div>
                  <div className="text-sm font-black text-indigo-200">Salvar carrinho atual como Orçamento</div>
                  <div className="text-[14px] text-indigo-300/80">
                    Gera filipeta térmica com código curto ({cart.length} itens • R$ {totalFinal.toFixed(2)}) para o cliente pagar depois.
                  </div>
                </div>
                <button
                  onClick={handleSaveAsPreSale}
                  className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-black rounded-xl shadow-md transition-all flex items-center gap-1.5 shrink-0"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Salvar & Imprimir</span>
                </button>
              </div>
            )}

            {/* Lista de Orçamentos Abertos */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-slate-200 flex items-center gap-1.5">
                  <span>Orçamentos Aguardando Caixa ({preSalesList.length}):</span>
                </span>
                <button
                  onClick={fetchPreSales}
                  className="text-sm text-indigo-400 hover:text-indigo-300 flex items-center gap-1 font-semibold"
                >
                  <RefreshCw className="w-3 h-3" />
                  Atualizar
                </button>
              </div>

              {isLoadingPreSales ? (
                <div className="py-8 text-center text-slate-300 flex flex-col items-center gap-2">
                  <RefreshCw className="w-6 h-6 animate-spin text-indigo-400" />
                  <span className="text-sm font-medium">Buscando orçamentos...</span>
                </div>
              ) : preSalesList.length === 0 ? (
                <div className="py-8 text-center bg-slate-950 rounded-2xl border border-slate-600 text-slate-300 text-sm">
                  Nenhum orçamento pendente no momento.
                </div>
              ) : (
                <div className="max-h-80 overflow-y-auto space-y-2 pr-1">
                  {preSalesList.map((ps: any) => (
                    <div
                      key={ps.id}
                      className="bg-slate-950 hover:bg-slate-850 p-3 rounded-2xl border border-slate-600 hover:border-indigo-500/70 transition flex items-center justify-between gap-3 shadow-sm group"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-sm font-black bg-indigo-500/20 text-indigo-300 px-2 py-0.5 rounded-md border border-indigo-500/40">
                            CÓDIGO: {ps.short_code || ps.id}
                          </span>
                          <span className="text-sm font-bold text-slate-200">
                            {ps.customer_name || 'Consumidor Balcão'}
                          </span>
                        </div>
                        <div className="text-[14px] text-slate-200 flex items-center gap-2">
                          <span>Vendedor: {ps.seller_name || 'Balcão'}</span>
                          <span>•</span>
                          <span>{ps.items?.length || 0} produto(s)</span>
                          <span>•</span>
                          <span>{new Date(ps.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</span>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <span className="font-mono font-black text-base text-emerald-400 mr-1">
                          R$ {Number(ps.total_value).toFixed(2)}
                        </span>
                        
                        {/* Imprimir Comprovante */}
                        <button
                          type="button"
                          onClick={() => handlePrintExistingQuote(ps)}
                          className="p-2 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white rounded-xl transition"
                          title="Imprimir filipeta térmica deste orçamento"
                        >
                          <Printer className="w-3.5 h-3.5" />
                        </button>

                        {/* Carregar no Caixa */}
                        <button
                          type="button"
                          onClick={() => handleImportPreSale(ps)}
                          className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-black rounded-xl shadow-md flex items-center gap-1.5 transition"
                          title="Carregar itens no carrinho e faturar (Enter)"
                        >
                          <ShoppingCart className="w-3.5 h-3.5" />
                          <span>Carregar no Caixa</span>
                        </button>

                        {/* Cancelar Orçamento */}
                        <button
                          type="button"
                          onClick={() => handleCancelPreSale(ps.short_code || ps.id)}
                          className="p-2 bg-slate-800/80 hover:bg-rose-900/60 text-slate-200 hover:text-rose-300 rounded-xl transition"
                          title="Cancelar e descartar este orçamento"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="pt-2 border-t border-slate-600 flex justify-between items-center text-sm text-slate-200">
              <span>Dica: Digite o código do orçamento (ex: <strong>1001</strong>) no campo principal para carregar direto.</span>
              <button
                type="button"
                onClick={() => {
                  setIsPreSaleModalOpen(false);
                  focusBarcodeInput();
                }}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold rounded-xl"
              >
                Fechar [ESC]
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: EDITAR PREÇO NO PDV (products/cache + Digifarma resiliente) */}
      {priceEditTarget && (
        <div className="fixed inset-0 z-[70] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl shadow-2xl max-w-md w-full p-6 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-start justify-between gap-3 pb-3 border-b border-slate-600 mb-4">
              <div>
                <h3 className="text-base font-black text-slate-100 flex items-center gap-2">
                  <Pencil className="w-4 h-4 text-emerald-400" />
                  Editar preço no PDV
                </h3>
                <p className="text-sm font-bold text-slate-200 mt-2">{priceEditTarget.name}</p>
                <p className="text-[14px] text-slate-200 font-mono mt-0.5">
                  Cód: {priceEditTarget.code}{priceEditTarget.barcode ? ` • EAN: ${priceEditTarget.barcode}` : ''}
                </p>
              </div>
              <button
                type="button"
                disabled={isSavingPriceEdit}
                onClick={() => setPriceEditTarget(null)}
                className="p-1 rounded-lg text-slate-200 hover:text-white hover:bg-slate-800 disabled:opacity-50"
                aria-label="Fechar edição de preço"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-sm font-bold text-slate-300 block mb-1">Preço de venda (R$)</label>
                <input
                  type="text"
                  inputMode="decimal"
                  autoFocus
                  value={priceEditSaleInput}
                  onChange={(e) => setPriceEditSaleInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSavePriceEdit();
                    }
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-base font-mono font-black text-emerald-300 focus:outline-none focus:border-emerald-500"
                />
              </div>
              <div>
                <label className="text-sm font-bold text-slate-300 block mb-1">Preço promocional (R$)</label>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="Sem promoção"
                  value={priceEditPromoInput}
                  onChange={(e) => setPriceEditPromoInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSavePriceEdit();
                    }
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-base font-mono font-black text-amber-300 focus:outline-none focus:border-amber-500"
                />
                <span className="text-[13px] text-slate-300">Em branco ou 0 remove a promoção.</span>
              </div>
            </div>

            <p className="text-[14px] text-slate-200 leading-relaxed mt-4">
              Ao salvar, o preço atualiza no carrinho/busca, em <span className="font-mono">products</span> e no cache local. O espelhamento no Digifarma é tentado na hora; se o Firebird estiver offline, a venda não trava e você recebe um aviso.
            </p>

            <div className="flex items-center justify-end gap-2 pt-5">
              <button
                type="button"
                disabled={isSavingPriceEdit}
                onClick={() => setPriceEditTarget(null)}
                className="px-4 py-2 rounded-xl text-sm font-bold text-slate-200 hover:bg-slate-800 disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={isSavingPriceEdit}
                onClick={handleSavePriceEdit}
                className="px-5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-black text-sm flex items-center gap-1.5 shadow-md shadow-emerald-500/20 transition cursor-pointer"
              >
                {isSavingPriceEdit ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                Salvar preço
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: CENTRAL DE PROMOÇÕES & PREÇOS ESCALONADOS COM VALIDADE */}
      {/* ========================================================================= */}
      {isPromotionsModalOpen && (
        <PromotionsManagementModal
          isOpen={isPromotionsModalOpen}
          onClose={() => {
            setIsPromotionsModalOpen(false);
            focusBarcodeInput();
          }}
          onPromotionUpdated={() => {
            fetchTieredRules();
          }}
        />
      )}

      {/* ========================================================================= */}
      {/* MODAL: INSTALAR EXECUTÁVEL DO PDV NA ÁREA DE TRABALHO                    */}
      {/* ========================================================================= */}
      {isInstallAppModalOpen && (() => {
        const currentHost = typeof window !== 'undefined' ? (window.location.host || '192.168.1.70:3001') : '192.168.1.70:3001';
        
        // Comando autônomo do PowerShell para o Win + R (não depende de download remoto)
        const winRCommand = `powershell -ExecutionPolicy Bypass -Command "$h = '${currentHost}'; $b = @('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe','C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe','C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe','C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1; $w = New-Object -ComObject WScript.Shell; $d = [Environment]::GetFolderPath('Desktop'); $s = $w.CreateShortcut((Join-Path $d 'PDV BelaFarma.lnk')); if ($b) { $s.TargetPath = $b; $s.Arguments = ('--app=http://' + $h + '/?app=pdv --user-data-dir=' + $env:LOCALAPPDATA + '\\BelaFarmaPDV --kiosk-printing --disable-print-preview --start-maximized') } else { $s.TargetPath = ('http://' + $h + '/?app=pdv') }; $s.Description = 'Drogaria Bela Farma - PDV'; $s.Save(); Start-Process (Join-Path $d 'PDV BelaFarma.lnk')"`;

        // Função de cópia universal (compatível com HTTP em rede local)
        const handleCopyCommand = async () => {
          let success = false;
          // 1. Tentar Clipboard API nativa
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
              await navigator.clipboard.writeText(winRCommand);
              success = true;
            } catch (err) {
              console.warn('Falha no clipboard nativo (HTTP), usando fallback execCommand:', err);
            }
          }
          // 2. Fallback universal para HTTP (textarea temporário)
          if (!success) {
            try {
              const textArea = document.createElement('textarea');
              textArea.value = winRCommand;
              textArea.style.position = 'fixed';
              textArea.style.left = '-999999px';
              textArea.style.top = '-999999px';
              textArea.setAttribute('readonly', '');
              document.body.appendChild(textArea);
              textArea.focus();
              textArea.select();
              success = document.execCommand('copy');
              document.body.removeChild(textArea);
            } catch (fallbackErr) {
              console.error('Falha no fallback de cópia:', fallbackErr);
            }
          }

          if (success) {
            setIsCopiedInstallerCmd(true);
            addToast('📋 Comando copiado! Pressione Win + R, aperte Ctrl + V e tecle Enter.', 'success', 5000);
            setTimeout(() => setIsCopiedInstallerCmd(false), 3000);
          } else {
            addToast('Não foi possível copiar automaticamente. Clique na caixa de texto abaixo e pressione Ctrl + C.', 'warning', 6000);
          }
        };

        // Função que gera o arquivo .bat no navegador via Blob (100% garantido sem depender do Nginx)
        const handleDownloadInstallerBlob = () => {
          const batContent = `@echo off
chcp 65001 >nul
title Instalador PDV BelaFarma
color 0A
cls
echo ======================================================================
echo       DROGARIA BELA FARMA - INSTALADOR DO EXECUTAVEL DO PDV
echo ======================================================================
echo.
echo Criando atalho dedicado na Area de Trabalho...

set "TARGET_URL=http://${currentHost}/?app=pdv"
set "USER_DIR=%LOCALAPPDATA%\\BelaFarmaPDV"
set "DESKTOP_DIR=%USERPROFILE%\\Desktop"

if not exist "%USER_DIR%" mkdir "%USER_DIR%"

set "BROWSER_EXE="
if exist "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" (
    set "BROWSER_EXE=%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe"
) else if exist "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" (
    set "BROWSER_EXE=%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe"
) else if exist "%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe" (
    set "BROWSER_EXE=%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe"
) else if exist "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe" (
    set "BROWSER_EXE=%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe"
) else if exist "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe" (
    set "BROWSER_EXE=%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe"
)

set "SHORTCUT_PATH=%DESKTOP_DIR%\\PDV BelaFarma.lnk"

if defined BROWSER_EXE (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('%SHORTCUT_PATH%'); $s.TargetPath = '%BROWSER_EXE%'; $s.Arguments = '--app=\"%TARGET_URL%\" --user-data-dir=\"%USER_DIR%\" --kiosk-printing --disable-print-preview --start-maximized'; $s.Description = 'Drogaria Bela Farma - Frente de Caixa PDV'; $s.Save()"
) else (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('%SHORTCUT_PATH%'); $s.TargetPath = '%TARGET_URL%'; $s.Description = 'Drogaria Bela Farma - Frente de Caixa PDV'; $s.Save()"
)

echo.
echo ======================================================================
echo  [SUCESSO] Atalho 'PDV BelaFarma' criado na sua Area de Trabalho!
echo ======================================================================
echo Abrindo o PDV agora...
start "" "%SHORTCUT_PATH%"
exit
`;
          try {
            const blob = new Blob([batContent], { type: 'application/x-bat;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'INSTALAR_PDV_BelaFarma.bat';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            addToast('📥 Instalador baixado! Dê um duplo clique no arquivo baixado para criar o atalho.', 'success', 5000);
          } catch (e) {
            console.error('Erro ao gerar blob do instalador:', e);
            addToast('Erro ao baixar. Utilize o comando do Win + R abaixo.', 'error', 5000);
          }
        };

        return (
          <div className="fixed inset-0 bg-slate-950/85 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <div className="bg-slate-900 border-2 border-emerald-500/70 rounded-3xl max-w-lg w-full p-6 shadow-2xl space-y-5 animate-in fade-in zoom-in-95 duration-150 text-slate-100">
              <div className="flex items-center justify-between border-b border-slate-600 pb-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-2xl bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 flex items-center justify-center font-bold shadow-inner">
                    <MonitorDown className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="font-black text-base text-white">Instalar PDV na Área de Trabalho</h3>
                    <p className="text-[14px] text-slate-200">Terminal Frente de Caixa dedicado com impressão Bematech</p>
                  </div>
                </div>
                <button 
                  onClick={() => {
                    setIsInstallAppModalOpen(false);
                    focusBarcodeInput();
                  }}
                  className="text-slate-200 hover:text-white transition cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="space-y-4 text-sm">
                {/* Opção 1: Download Direto do Instalador via Blob */}
                <div className="p-4 rounded-2xl bg-slate-950 border border-emerald-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-inner">
                  <div className="space-y-1">
                    <p className="font-black text-emerald-300 text-base flex items-center gap-1.5">
                      <span>1. Baixar Instalador Automático</span>
                      <span className="text-[12px] bg-emerald-500/20 text-emerald-300 px-1.5 py-0.5 rounded font-mono uppercase font-black">Recomendado</span>
                    </p>
                    <p className="text-slate-200 text-[14px] leading-relaxed">
                      Baixa o script oficial. Dê <strong>duplo clique</strong> no arquivo baixado para criar o atalho <strong>PDV BelaFarma</strong> no Desktop na hora.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleDownloadInstallerBlob}
                    className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-sm transition shadow-md flex items-center justify-center gap-2 shrink-0 cursor-pointer active:scale-95"
                  >
                    <Download className="w-4 h-4" />
                    <span>Baixar Instalador</span>
                  </button>
                </div>

                {/* Opção 2: Comando Rápido (Windows + R) */}
                <div className="p-4 rounded-2xl bg-slate-950 border border-slate-600 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-200">2. Ou instale via Windows + R (Sem baixar arquivo):</span>
                    <button
                      type="button"
                      onClick={handleCopyCommand}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[14px] font-bold transition border cursor-pointer ${
                        isCopiedInstallerCmd 
                          ? 'bg-emerald-600 text-white border-emerald-500' 
                          : 'bg-slate-800 hover:bg-slate-700 text-emerald-300 border-emerald-500/40 hover:border-emerald-400'
                      }`}
                    >
                      {isCopiedInstallerCmd ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-white" />
                          <span>Copiado!</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5 text-emerald-400" />
                          <span>Copiar Comando</span>
                        </>
                      )}
                    </button>
                  </div>

                  {/* Caixa com o comando para clique e seleção automática */}
                  <textarea
                    readOnly
                    value={winRCommand}
                    onClick={(e) => {
                      e.currentTarget.select();
                      handleCopyCommand();
                    }}
                    className="w-full bg-slate-900/90 font-mono text-[13px] text-emerald-400/90 p-2.5 rounded-xl border border-slate-600 hover:border-slate-700 resize-none h-16 select-all focus:outline-none focus:border-emerald-500/60 cursor-pointer transition shadow-inner"
                    title="Clique para selecionar e copiar o comando"
                  />

                  <div className="text-[14px] text-slate-200 space-y-1 bg-slate-900/40 p-2.5 rounded-xl border border-slate-600/80">
                    <p className="font-bold text-slate-300">Como executar no Windows:</p>
                    <p>1. Clique em <strong>Copiar Comando</strong> acima.</p>
                    <p>2. No teclado, pressione as teclas <kbd className="bg-slate-800 text-slate-200 px-1.5 py-0.5 rounded font-mono text-[13px]">Win + R</kbd> para abrir o <em>Executar</em>.</p>
                    <p>3. Pressione <kbd className="bg-slate-800 text-slate-200 px-1.5 py-0.5 rounded font-mono text-[13px]">Ctrl + V</kbd> e tecle <kbd className="bg-slate-800 text-slate-200 px-1.5 py-0.5 rounded font-mono text-[13px]">Enter</kbd>.</p>
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/20 text-[14px] text-emerald-200 flex items-start gap-2">
                  <span className="text-emerald-400 mt-0.5 font-bold">💡</span>
                  <span>
                    O atalho criado abrirá o PDV em janela dedicada, <strong>sem barras do navegador</strong>, <strong>sem perder o vendedor</strong> e com impressão direta na Bematech MP-4200 TH.
                  </span>
                </div>
              </div>

              <div className="pt-2 border-t border-slate-600 flex justify-end">
                <button
                  type="button"
                  onClick={() => {
                    setIsInstallAppModalOpen(false);
                    focusBarcodeInput();
                  }}
                  className="px-5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold transition cursor-pointer"
                >
                  Fechar [ESC]
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      <CaderninhoModal
        isOpen={isCaderninhoModalOpen}
        onClose={handleCloseCaderninho}
        cart={cart}
        cartDiscount={totalDiscount}
        cartTotal={totalFinal}
        currentSeller={currentSeller}
        currentUser={currentUser}
        autoPrintCupom={autoPrintCupom}
        isOfflineMode={isOfflineMode}
        onEntryCreated={handleCaderninhoEntryCreated}
        onSummaryUpdated={handleCaderninhoSummaryUpdated}
      />

      <RegisterRejectionModal
        target={rejectTargetItem}
        currentSeller={currentSeller}
        currentUser={currentUser}
        onClose={handleCloseRegisterRejection}
        onConfirmed={handleRejectionConfirmed}
      />

      <DeliveryAnalyticsModal
        isOpen={isDeliveryAnalyticsOpen}
        onClose={() => {
          setIsDeliveryAnalyticsOpen(false);
          focusBarcodeInput();
        }}
        initialStartDate={salesStartDate}
        initialEndDate={salesEndDate}
      />

      <RejectedProductsListModal
        isOpen={isRejectedListOpen}
        onClose={handleCloseRejectedList}
        currentUser={currentSeller || currentUser}
        onSummaryChanged={handleRejectedSummaryChanged}
      />
    </div>
  );
};
