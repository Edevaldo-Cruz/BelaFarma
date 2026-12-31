
export enum OrderStatus {
  PENDENTE = 'Pendente',
  ATRASADO = 'Atrasado',
  CANCELADO = 'Cancelado',
  ENTREGUE = 'Entregue',
  DEVOLVIDO = 'Devolvido'
}

export enum PaymentMethod {
  BOLETO = 'Boleto',
  PIX = 'Pix',
  CARTAO = 'Cartão de Crédito',
  TRANSFERENCIA = 'Transferência Bancária'
}

export enum UserRole {
  ADM = 'Administrador',
  OPERADOR = 'Operador'
}

export enum ProductType {
  GENERICO = 'Genérico',
  SIMILAR = 'Similar',
  PERFUMARIA = 'Perfumaria',
  MARCA = 'Marca (Referência)'
}

export interface Installment {
  id: string;
  value: number;
  dueDate: string;
}

export interface OrderItem {
  id?: string | number;
  codigo?: string | number;
  codigoProduto?: string | number;
  ean?: string;
  codigoBarras?: string;
  descricao: string;
  quantidade: number;
  quantidadeSolicitada?: number;
  quantidadeAtendida?: number;
  quantidadeCorte?: number;
  precoUnitario: number;
  valorST?: number;
  desconto?: number;
  subtotal: number;
  status?: string; // 'Atendido', 'Corte', 'Não Atendido', 'Pendente'
}

export interface Order {
  id: string;
  orderDate: string;
  distributor: string;
  seller: string;
  totalValue: number;
  arrivalForecast: string;
  status: OrderStatus;
  paymentMonth: string;
  invoiceNumber: string;
  paymentMethod: PaymentMethod;
  receiptDate?: string;
  notes?: string;
  installments?: Installment[];
  items?: OrderItem[];
  boletoFile?: File;
  isFogueteAmarelo?: boolean; // Flag para identificar pedidos Foguete Amarelo
}

export interface ProductShortage {
  id: string;
  productName: string;
  type: ProductType;
  clientInquiry: boolean;
  notes?: string;
  createdAt: string;
  userName: string;
  purchased?: boolean;
  ordered?: boolean;
  source?: string;
  cobertoPorEquivalente?: boolean;
  equivalenteInfo?: {
    coberto: boolean;
    grupoNome?: string | null;
    saldoGrupo: number;
    equivalentesComEstoque: Array<{
      produtoId: number;
      descricao: string;
      laboratorio?: string | null;
      categoriaId?: number;
      saldo: number;
    }>;
  } | null;
}

export interface CashClosingRecord {
  id: string;
  date: string;
  totalSales: number;
  initialCash: number;
  receivedExtra: number;
  totalDigital: number;
  totalInDrawer: number;
  difference: number;
  safeDeposit: number;
  expenses: number;
  pixDirect: number;
  credit: number;
  credit_installments?: number;
  debit: number;
  pix: number;
  userName: string;
  totalCrediario: number;
  card_grid_json?: string;
  crediarioList: Array<{ id: string, client: string, val: number, customerId?: string }>;
  creditReceipts?: Array<{ id: string, date: string, customer: string, val: number, description?: string }>;
}

export interface SafeEntry {
  id: string;
  date: string;
  description: string;
  type: 'Entrada' | 'Saída';
  value: number;
  userName: string;
}

export interface DailyRecordEntry {

  id: string;

  date: string;

  expenses: Array<{ id: string, desc: string, val: number }>;

  nonRegistered: Array<{ id: string, desc: string, val: number }>;

  pixDiretoList?: Array<{ id: string, desc: string, val: number }>;

  crediarioList?: Array<{ id: string, client: string, val: number, customerId?: string }>;
  
  creditReceipts?: Array<{ id: string, date: string, customer: string, val: number, description?: string }>;

  sangrias?: Array<{ id: string, desc: string, val: number }>;

  userName: string;

  lancado?: boolean; // Flag to indicate if this record has been processed in cash closing

}



export interface CrediarioRecord {

  id: string;

  date: string;

  client: string;

  value: number;

  userName: string;

}

export enum UserJobRole {
  COMPRADOR = 'Comprador(a)',
  CAIXA = 'Operador(a) de Caixa',
  FARMACEUTICO = 'Farmacêutico(a)',
  FINANCEIRO = 'Financeiro',
  BALCONISTA = 'Balconista / Vendedor(a)',
  GERENTE = 'Gerente',
  OUTRO = 'Outro'
}

export interface User {
  id: string;
  name: string;
  role: UserRole;
  jobRole?: UserJobRole | string;
  phone?: string;
  accessKey: string;
}

export interface SystemLog {
  id: string;
  timestamp: string;
  userName: string;
  userId: string;
  action: string; // Criou, Editou, Excluiu, Finalizou
  category: 'Pedidos' | 'Faltas' | 'Financeiro' | 'Cofre' | 'Usuários' | 'Sistema' | 'Tarefas' | 'Estoque';
  details: string;
}

export interface Presentation {
  label: string;
  adult: string;
  pediatric: string;
}

export interface PrescriptionRequirement {
  required: boolean;
  color: string;
  description: string;
}

export interface MedicationInfo {
  name: string;
  activeIngredient: string;
  indication: string;
  presentations: Presentation[];
  prescriptionRequirement: PrescriptionRequirement;
  restrictions: string[];
  contraindications: string;
}

export enum BoletoStatus {
  PENDENTE = 'Pendente',
  PAGO = 'Pago',
  VENCIDO = 'Vencido',
}

export interface Boleto {
  id: string;
  order_id?: string; // Made optional
  supplierName?: string; // New field for free-text supplier
  due_date: string;
  value: number;
  status: BoletoStatus;
  installment_number: number;
  invoice_number?: string;
  barcode?: string;
  bank_code?: string;
  bank_name?: string;
  convenio_key?: string;
  created_at?: string;
}

export interface BoletoSupplierMemory {
  id: number;
  convenio_key: string;
  bank_code?: string;
  bank_name?: string;
  supplier_name: string;
  last_used_at: string;
  use_count: number;
}

export interface MonthlyLimit {
  month: number;
  year: number;
  limit: number;
}

export interface Task {
  id: string;
  title: string;
  description?: string;
  assignedUser: string; // User ID or 'all_users'
  creator: string; // User ID
  priority: 'Muito Urgente' | 'Urgente' | 'Normal' | 'Sem Prioridade';
  status: 'A Fazer' | 'Em Progresso' | 'Concluída' | 'Pausada' | 'Cancelada';
  dueDate: string; // ISO string
  creationDate: string; // ISO string
  color: string; // e.g., 'red', 'orange', 'blue', 'gray'
  
  // Recurrence fields
  recurrence?: { // Optional recurrence object
    type: 'none' | 'daily' | 'weekly' | 'monthly' | 'annually';
    interval?: number; // e.g., every 2 weeks, every 3 months
    daysOfWeek?: number[]; // For weekly recurrence: 0=Sunday, 1=Monday...
    dayOfMonth?: number; // For monthly recurrence
    monthOfYear?: number; // For annually recurrence
    endDate?: string; // ISO string, when recurrence stops
  };
  recurrenceId?: string; // To group tasks generated from the same recurrence rule
  originalDueDate?: string; // Store original due date for recurring tasks if it shifts

  // Annotations
  annotations?: {
    timestamp: string;
    text: string;
    userName: string;
  }[];

  // Admin notification fields
  needsAdminAttention?: boolean; // Flag if user reported a problem
  adminAttentionMessage?: string; // Message from user if reported a problem
  adminResolutionMessage?: string; // NEW: Official response from the creator
  hasAdminResponse?: boolean; // NEW: Flag to notify the requester that there is a reply
}

export interface FixedAccount {
  id: string;
  name: string;
  value: number;
  dueDay: number;
  isActive: boolean;
}

export interface FixedAccountPayment {
  id: string;
  fixedAccountId: string;
  fixedAccountName: string;
  value: number;
  dueDate: string; // YYYY-MM-DD
  month: string; // YYYY-MM
  status: 'Pendente' | 'Pago';
  paidAt?: string; // YYYY-MM-DD
  notes?: string;
  isDynamic?: boolean;
  dynamicDetails?: any;
}

// CRM Module Types
export interface Customer {
  id: string;
  name: string;           // Required identifier
  nickname?: string;
  cpf?: string;
  phone?: string;
  email?: string;
  address?: string;
  notes?: string;
  creditLimit?: number;   // Credit limit for crediário
  dueDay?: number;        // Due day for payment (1-31)
  birthDate?: string;     // Data de nascimento (YYYY-MM-DD)
  createdAt: string;
  updatedAt: string;
}

export interface CustomerDebt {
  id: string;
  customerId: string;
  customerName?: string;  // Populated via JOIN for display
  customerNickname?: string;
  purchaseDate: string;
  description?: string;
  totalValue: number;
  status: 'Pendente' | 'Pago' | 'Atrasado';
  paidAt?: string;
  userName: string;
}

export interface DebtorReport {
  id: string;
  name: string;
  nickname?: string;
  phone?: string;
  dueDay?: number;
  debtCount: number;
  totalOwed: number;
  hasOverdue: number;  // 0 or 1
}

export interface Bug {
  id: string;
  title: string;
  description?: string;
  reporter: string; // User ID
  priority: 'Crítico' | 'Alto' | 'Médio' | 'Baixo';
  status: 'Aberto' | 'Em Análise' | 'Resolvido' | 'Fechado';
  category?: 'Interface' | 'Funcionalidade' | 'Performance' | 'Dados' | 'Outro';
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string; // User ID who resolved
  resolutionNotes?: string;
  screenshots?: string[];
}

export interface FlyeringTask {
  id: string;
  type: 'polyline' | 'polygon';
  coordinates: number[][]; // Array de [lat, lng]
  assignedUserId: string;
  status: 'Pendente' | 'Em Andamento' | 'Concluído';
  color: string; // Cor hexadecimal atribuída ao usuário
  createdAt: string;
  createdBy: string;
  description?: string;
  area?: string; // Nome da área (opcional)
}

// ============================================================================
// SISTEMA FOGUETE AMARELO - Interfaces
// ============================================================================

export interface Invoice {
  id: string;
  invoice_number: string;
  supplier_name: string;
  issue_date: string;
  total_value: number;
  is_foguete_amarelo: boolean;
  payment_due_date?: string;
  status: 'Ativa' | 'Quitada' | 'Cancelada';
  created_at: string;
  created_by: string;
  notes?: string;
}

export interface InvoiceItem {
  id: string;
  invoice_id: string;
  product_code: string;
  product_name: string;
  quantity: number;
  unit_cost: number;
  total_cost: number;
  quantity_sold: number;
  quantity_remaining: number;
}

export interface Sale {
  id: string;
  sale_date: string;
  sale_time: string;
  total_value: number;
  payment_method: string;
  customer_id?: string;
  user_id: string;
  status: 'Finalizada' | 'Cancelada';
  created_at: string;
  cancelled_at?: string;
  cancellation_reason?: string;
}

export interface SaleItem {
  id: string;
  sale_id: string;
  product_code: string;
  product_name: string;
  quantity: number;
  unit_price: number;
  total_price: number;
  unit_cost: number;
  total_cost: number;
  profit: number;
  invoice_item_id?: string;
  is_foguete_amarelo: boolean;
}

export interface FogueteAmareloPayment {
  id: string;
  invoice_id: string;
  invoice_number: string;
  sale_id?: string;
  payment_date: string;
  value: number;
  status: 'Pendente' | 'Pago' | 'Cancelado';
  created_at: string;
  notes?: string;
}

export interface AccountPayable {
  id: string;
  type: 'Nota Fiscal' | 'Boleto' | 'Conta Fixa';
  reference_id?: string;
  supplier_name: string;
  description?: string;
  due_date: string;
  original_value: number;
  amortized_value: number;
  remaining_value: number;
  status: 'Pendente' | 'Pago' | 'Vencido';
  is_foguete_amarelo: boolean;
  created_at: string;
  paid_at?: string;
  payment_method?: string;
  notes?: string;
}

export interface FogueteAmareloDashboard {
  id: string;
  invoice_number: string;
  supplier_name: string;
  issue_date: string;
  payment_due_date: string;
  original_value: number;
  amortized_value: number;
  remaining_value: number;
  percentual_amortizado: number;
  total_pagamentos: number;
  total_pago_antecipado: number;
  dias_ate_vencimento: number;
}

export interface ConsignadoSupplier {
  id: string;
  name: string;
  contact?: string;
  pixKey?: string;
  createdAt: string;
  totalDebt?: number;
  totalStockValue?: number;
  productCount?: number;
}

export interface ConsignadoProduct {
  id: string;
  supplierId: string;
  name: string;
  costPrice: number;
  salePrice: number;
  currentStock: number;
  soldQty: number;
  status: 'Ativo' | 'Inativo' | 'Devolvido';
}

// ============================================================================
// MÓDULO iFOOD - Interfaces
// ============================================================================

export interface iFoodSale {
  id: string;
  sale_date: string;
  gross_value: number;
  operator_fee_percent: number;
  operator_fee_value: number;
  net_value: number;
  payment_due_date: string;
  status: 'Pendente' | 'Recebido';
  received_at?: string;
  description?: string;
  daily_record_id?: string;
  checking_account_id?: string;
  user_name: string;
  created_at: string;
}

export interface iFoodDashboard {
  totalPending: number;
  pendingCount: number;
  totalReceived: number;
  receivedCount: number;
  dueSoon: iFoodSale[];
  dueToday: iFoodSale[];
  overdue: iFoodSale[];
}

export interface iFoodNotification {
  type: 'due_today' | 'overdue';
  message: string;
  sale: iFoodSale;
  daysLate?: number;
}

export type View = 'dashboard' | 'belinha-pdv' | 'erp-vendas' | 'controlled-medications' | 'erp-produtos' | 'erp-express-products' | 'erp-rejected-products' | 'erp-promocoes' | 'erp-nfe' | 'fiscal-contabil' | 'nfce-contingency' | 'belaped' | 'bela-promocoes' | 'promocoes-whatsapp' | 'central-compras' | 'triagem-faltas' | 'deliveries' | 'orders' | 'financial' | 'settings' | 'about' | 'users' | 'shortages' | 'medication-search' | 'cash-closing' | 'safe' | 'daily-records' | 'daily-records-history' | 'logs' | 'checking-account' | 'contas-a-pagar' | 'days-in-debt' | 'crediario-report' | 'task-management' | 'fixed-accounts' | 'customers' | 'debtors-report' | 'backups' | 'invoices' | 'foguete-amarelo' | 'sales' | 'consignados' | 'ifood-control' | 'notifications' | 'messaging-center' | 'ai-portal' | 'financial-health' | 'caixa-provisoes' | 'radio-manager' | 'whatsapp-crm' | 'labels' | 'compras-live' | 'suppliers' | 'whatsapp-vendas' | 'sales-report' | 'critical-stock' | 'ruptura-critica' | 'system-watcher' | 'purchase-calendar' | 'inventario' | 'price-manager' | 'levantamento-proffer' | 'pricing-simulator' | 'agenda' | 'anvisa-alerts' | 'notes' | 'card-machines' | 'bank-conciliation' | 'bank-divergence-alerts' | 'perdas-avarias' | 'temperature-map' | 'team-schedule' | 'time-clock' | 'escala-5x2' | 'reposicao-tabela' | 'liquidacao-caixa' | 'belafarma-ia';

export interface FiscalAuditIssue {
  id?: number;
  closing_id: string;
  product_code: string;
  barcode: string;
  product_name: string;
  issue_type: string;
  detalhe: string;
  impacto_valor: number;
  vendas_count?: number;
  status?: 'PENDENTE' | 'CORRIGIDO' | 'IGNORADO';
}

export interface PgdasBucketItem {
  campo: string;
  deducoes: string;
  valor: number;
  percentual: number;
}

export interface TaxClosingReport {
  closingId: string;
  competencia: string;
  faturamentoBruto: number;
  totalCancelamentos: number;
  faturamentoLiquido: number;
  rbt12: number;
  faixaSimples: number;
  aliquotaEfetiva: number;
  aliquotaManualInformada: boolean;
  segregacao: {
    monofasicoComSt: number;
    apenasSt: number;
    apenasMonofasico: number;
    tributadaIntegral: number;
    indeterminadaPendente: number;
    percentualMonofasicoSt: number;
  };
  das: {
    valorSemSegregacao: number;
    valorComSegregacao: number;
    economiaTributariaMes: number;
    percentualEconomia: number;
  };
  guiaPgdas: PgdasBucketItem[];
  estatisticas: {
    totalVendas: number;
    totalItens: number;
    totalCanceladas: number;
    totalInconsistencias: number;
  };
  inconsistenciasCadastrais: FiscalAuditIssue[];
}

export interface TemperatureRecord {
  id: string;
  record_date: string; // YYYY-MM-DD
  turn: 'manha' | 'tarde';
  record_time: string; // HH:mm
  loja_temp_atual: number | null;
  loja_temp_min: number | null;
  loja_temp_max: number | null;
  loja_umid_atual: number | null;
  loja_umid_min: number | null;
  loja_umid_max: number | null;
  almo_temp_atual: number | null;
  almo_temp_min: number | null;
  almo_temp_max: number | null;
  almo_umid_atual: number | null;
  almo_umid_min: number | null;
  almo_umid_max: number | null;
  is_sunday: number;
  status: 'registrado' | 'fechado';
  manual_override: number;
  notes?: string;
  created_at?: string;
  updated_at?: string;
}

export interface TemperatureConfig {
  farmaceutico_nome: string;
  farmaceutico_crf: string;
  termometro_modelo: string;
  termometro_certificado: string;
  printed_months?: string[];
}

export type MotivoPerda = 'Vencido' | 'Avariado' | 'Furto/Roubo' | 'Uso Interno/Descarte';

export interface ItemLotePerda {
  id?: string;
  lote_id?: string;
  produto_id?: string | number;
  codigo_barras: string;
  descricao: string;
  quantidade: number;
  motivo: MotivoPerda;
  preco_custo: number;
  preco_venda: number;
  saldo_anterior_digifarma?: number;
  saldo_baixado_digifarma?: number;
  observacao?: string;
  is_controlado?: boolean;
  is_antibiotico?: boolean;
  is_especial?: boolean;
  tipo_especial?: string;
  status_baixa?: 'sucesso' | 'ignorado_especial' | 'falha' | 'nao_encontrado';
  mensagem_baixa?: string;
}

export interface LotePerda {
  id: string;
  data_hora: string;
  usuario_id?: string;
  usuario_nome: string;
  total_itens: number;
  total_custo: number;
  total_venda: number;
  observacao_geral?: string;
  itens?: ItemLotePerda[];
}

export interface CardMachineReceivable {
  id: string;
  closing_id?: string;
  sale_date: string;
  expected_payment_date: string;
  modality: 'Débito' | 'Crédito à Vista' | 'Crédito Parcelado' | 'Crédito' | string;
  brand: 'Visa' | 'Master' | 'Elo' | 'Outros' | string;
  machine_name?: 'M1' | 'M2' | string;
  is_weekend_accumulated?: number;
  gross_value: number;
  net_deposited_value?: number | null;
  fee_value?: number | null;
  fee_percent?: number | null;
  status: 'Pendente' | 'Conferido';
  reconciled_at?: string | null;
  reconciled_by?: string | null;
  notes?: string | null;
  created_at: string;
}

export type CardBrand = 'Visa' | 'Master' | 'Elo' | 'Outros';
export type CardModality = 'Débito' | 'Crédito à Vista' | 'Crédito Parcelado';
export type CardMachineType = 'M1' | 'M2';

export interface CardMachineGridValues {
  m1_debit: number;
  m1_credit: number;
  m1_installments: number;
  m2_debit: number;
  m2_credit: number;
  m2_installments: number;
}

export type CardMachineGridState = Record<CardBrand, CardMachineGridValues>;

export interface ConsolidatedBrandGroup {
  groupKey: string;
  brand: string;
  modality: string;
  totalGross: number;
  m1Gross: number;
  m2Gross: number;
  items: CardMachineReceivable[];
}

export interface CardMachineDashboard {
  totalGross: number;
  totalNet: number;
  totalFees: number;
  avgFeePercent: number;
  totalPendingCount: number;
  totalReconciledCount: number;
  byModality: {
    [modality: string]: {
      gross: number;
      net: number;
      fee: number;
      avgFeePercent: number;
      count: number;
    };
  };
  byBrand?: {
    [brand: string]: {
      gross: number;
      net: number;
      fee: number;
      avgFeePercent: number;
      count: number;
    };
  };
}

export interface FeeAuditItem {
  id: string;
  sale_date: string;
  expected_payment_date: string;
  modality: string;
  brand: string;
  gross_value: number;
  net_deposited_value: number;
  fee_value: number;
  fee_percent: number;
  reconciled_at?: string | null;
  notes?: string | null;
}

export interface FeeAuditData {
  overallAvgFeePercent: number;
  totalGrossReconciled: number;
  totalNetReconciled: number;
  totalFeesPaid: number;
  byModality: Record<string, {
    gross: number;
    net: number;
    fee: number;
    avgFeePercent: number;
    count: number;
  }>;
  byBrand: Record<string, {
    gross: number;
    net: number;
    fee: number;
    avgFeePercent: number;
    count: number;
  }>;
  dailyTrend: Array<{
    date: string;
    gross: number;
    fee: number;
    feePercent: number;
  }>;
  recentAudits: FeeAuditItem[];
}

export interface WeekendAccumulatedGroup {
  payment_date: string;
  sales_dates: string[];
  totalGross: number;
  items: CardMachineReceivable[];
}

export type AppointmentCategory = 'Geral' | 'Reunião' | 'Cliente' | 'Fornecedor' | 'Serviço Farmacêutico' | 'Pessoal' | 'Lembrete' | 'Entrega' | 'Outros';
export type AppointmentStatus = 'Pendente' | 'Confirmado' | 'Concluído' | 'Cancelado';
export type AppointmentVisibility = 'Public' | 'Private';
export type RecurrenceType = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface Appointment {
  id: string;
  title: string;
  description?: string;
  startDate: string; // ISO string
  endDate: string;   // ISO string
  allDay: boolean;
  category: AppointmentCategory;
  color: string;
  status: AppointmentStatus;
  visibility: AppointmentVisibility;
  createdById: string;
  createdByName: string;
  assignedToId?: string;
  assignedToName?: string;
  customerId?: string;
  customerName?: string;
  supplierId?: string;
  supplierName?: string;
  location?: string;
  recurrence: RecurrenceType;
  recurrenceEndDate?: string;
  reminderMinutes: number; // ex: 0, 10, 15, 30, 60, 1440
  createdAt: string;
  updatedAt?: string;
}


// ============================================================================
// SISTEMA DE MENSAGENS WHATSAPP - Interfaces
// ============================================================================

export interface MessageTemplate {
  id: string;
  type: 'cobranca' | 'aniversario' | 'promocao' | 'boas_vindas' | string;
  name: string;
  content: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MessageLog {
  id: string;
  phone: string;
  type: string;
  status: 'enviado' | 'erro';
  customerName?: string;
  customerId?: string;
  campaignId?: string;
  errorMessage?: string;
  sentAt: string;
}

export interface MessageCampaign {
  id: string;
  name: string;
  description?: string;
  messageContent: string;
  targetCustomerIds: string;
  status: 'rascunho' | 'enviando' | 'enviada';
  sentCount: number;
  failedCount: number;
  totalCount: number;
  createdAt: string;
  executedAt?: string;
}

export interface MessageSchedule {
  id: string;
  type: string;
  description?: string;
  hour: number;
  minute: number;
  isEnabled: boolean;
  lastRun?: string;
  createdAt: string;
}

export type DeliveryStatus = 'Pendente' | 'Em Rota' | 'Entregue' | 'Nao_Fechado' | 'Cancelado';

export interface ProductIdentified {
  name: string;
  quantity?: string;
  price?: number;
  status: 'accepted' | 'rejected';
  rejection_reason?: string | null;
}

export interface ChatMessage {
  id: string;
  fromMe: boolean;
  sender: string;
  text: string;
  time: string;
}

export interface Delivery {
  id: string;
  phone: string;
  customer_name?: string;
  wa_name?: string;
  delivery_address?: string;
  neighborhood?: string;
  items?: string;
  total_amount: number;
  payment_method?: string;
  status: DeliveryStatus;
  sale_closed?: number; // 1 = Fechado, 0 = Não Fechado
  unclosed_reason?: string; // Preço Alto, Falta de Estoque, Sem Resposta, etc.
  last_message_id?: string;
  notes?: string;
  created_at: string;
  updated_at: string;
  // Audit & Review fields (M1)
  review_status?: string; // 'pending' | 'reviewed' | 'dismissed'
  is_new_customer?: number; // 1 = Novo cliente, 0 = Cliente recorrente
  is_repeat_customer?: number;
  first_response_time_seconds?: number;
  conversation_date?: string;
  chat_duration_seconds?: number;
  chat_message_count?: number;
  discussed_products_json?: string;
  rejection_details_json?: string;
  reviewed_by?: string;
  reviewed_at?: string;
  products_identified?: ProductIdentified[];
  chat_messages?: ChatMessage[];
  digifarma_cliente_id?: number | null;
}

export interface DeliveryAnalyticsData {
  geoAnalytics: Array<{
    neighborhood: string;
    count: number;
    closedCount: number;
    totalAmount: number;
    avgTicket: number;
  }>;
  topSoldProducts: Array<{
    product_name: string;
    count: number;
  }>;
  topLostProducts: Array<{
    product_name: string;
    count: number;
    reason: string;
  }>;
  customerLoyalty: {
    newCustomersCount: number;
    repeatCustomersCount: number;
    loyaltyRate: number;
    topCustomers: Array<{
      phone: string;
      name: string;
      orderCount: number;
      totalSpent: number;
    }>;
  };
  slaAnalytics: {
    avgFirstResponseSeconds: number;
    under1Min: number;
    oneToFiveMin: number;
    fiveToFifteenMin: number;
    over15Min: number;
  };
  peakHours: Array<{
    hour: number;
    label: string;
    count: number;
  }>;
  peakDays: Array<{
    day: string;
    dayIndex: number;
    count: number;
  }>;
  funnel: {
    totalConversations: number;
    quotesGenerated: number;
    salesClosed: number;
    conversionRate: number;
  };
}

export interface DeliveryMetrics {
  totalContacts: number;
  closedSalesCount: number;
  closedSalesAmount: number;
  unclosedSalesCount: number;
  unclosedSalesAmount: number;
  conversionRate: number;
  averageTicket: number;
  byPaymentMethod: Record<string, number>;
  byStatus: {
    Pendente: number;
    'Em Rota': number;
    Entregue: number;
    Nao_Fechado: number;
    Cancelado: number;
  };
  byUnclosedReason: Record<string, number>;
}

export interface PendingReview {
  id: string;
  phone: string;
  customer_name?: string;
  wa_name?: string;
  delivery_address?: string;
  items?: string;
  total_amount: number;
  payment_method?: string;
  status: DeliveryStatus;
  sale_closed?: number;
  unclosed_reason?: string;
  last_message_id?: string;
  notes?: string;
  created_at: string;
  updated_at: string;
  review_status?: string;
  is_new_customer?: number;
  chat_duration_seconds?: number;
  chat_message_count?: number;
  discussed_products_json?: string;
  rejection_details_json?: string;
  reviewed_by?: string;
  reviewed_at?: string;
}

export interface ProductRejection {
  id?: number;
  delivery_id?: number | string;
  phone?: string;
  product_name: string;
  reason: string;
  notes?: string;
  created_at?: string;
}

export interface RejectionMetrics {
  total_rejections: number;
  by_reason: Record<string, number>;
  by_product: Array<{
    product_name: string;
    count: number;
    main_reason: string;
  }>;
}

export interface AnvisaAlert {
  id: string;
  numero_resolucao: string;
  data_publicacao: string;
  nome_produto: string;
  fabricante?: string;
  principio_ativo?: string;
  motivo: string;
  tipo_acao?: string;
  lote?: string;
  ean?: string;
  fonte_url?: string;
  criado_em?: string;
  verificado?: number;
  tem_estoque_manual?: number | null;
  temEstoque?: boolean;
  saldoEstoque?: number;
  produtoEncontradoEstoque?: string;
  origemEstoque?: string;
}

export type NoteVisibility = 'private' | 'admin' | 'public';

export interface Note {
  id: string;
  title: string;
  content: string;
  author_id: string;
  author_name: string;
  visibility: NoteVisibility;
  allow_edit: boolean;
  is_pinned: boolean;
  category: string;
  color?: string;
  created_at: string;
  updated_at: string;
  last_edited_by?: string;
}

// ============================================================================
// CENTRAL DE COMPRAS - INTERFACES & TIPOS (M1 - M6)
// ============================================================================

export type CentralComprasTab = 
  | 'dashboard'
  | 'mineracao'
  | 'equivalentes'
  | 'cotacoes'
  | 'aprovacao'
  | 'pedidos'
  | 'representantes'
  | 'whatsapp';

export interface ProdutoEquivalenteItem {
  vinculo_id?: string;
  produto_id: number;
  ean?: string | null;
  descricao: string;
  laboratorio?: string | null;
  categoria_id?: number;
  manual_override?: number;
  saldo: number;
  est_minimo?: number;
  custo_unitario?: number;
  ultima_compra_valor?: number;
  vmd_ponderado?: number;
}

export interface GrupoEquivalente {
  grupoId: string;
  nomeGrupo: string;
  principioAtivo: string;
  dosagem?: string;
  unidadesEmbalagem?: number;
  formaFarmaceutica?: string;
  chaveCanonica?: string | null;
  origem?: string;
  saldoTotal: number;
  estMinimoTotal: number;
  emRuptura: boolean;
  menorUltimaCompra: number;
  mediaUltimaCompra: number;
  quantidadeProdutos: number;
  produtos: ProdutoEquivalenteItem[];
}

export interface GrupoEquivalenteResumo {
  id: string;
  nome: string;
  saldoTotal: number;
  estMinimoTotal: number;
  emRuptura: boolean;
  menorUltimaCompra: number;
  mediaUltimaCompra: number;
  quantidadeProdutos: number;
  produtos?: ProdutoEquivalenteItem[];
}

export interface EstoqueMinimoProduto {
  produtoId: number;
  descricao: string;
  ean: string;
  apresentacao?: string;
  saldo: number;
  estMinimoCalculado: number;
  estMaximoCalculado?: number;
  pedidoMinimo?: number;
  demanda15d?: number;
  demanda30d: number;
  vmdPonderado: number;
  vendas30d?: number;
  vendas31_60d?: number;
  vendas61_90d?: number;
  cicloVida?: 'CRESCIMENTO' | 'ESTAVEL' | 'DECLINIO' | 'LANCAMENTO' | 'SEM_GIRO';
  statusRuptura: 'RUPTURA' | 'ABAIXO_MINIMO' | 'NORMAL' | 'EXCESSO';
  curvaAbc: string;
  custoUnitario: number;
  ultimaCompraValor?: number;
  ultimaCompraData?: string;
  sincronizadoDigifarma?: number;
  sugeridoReposicao: number;
  saldoEquivalentes?: number;
  grupoEquivalenteNome?: string;
  grupoEquivalenteId?: string;
  estMinimoConsolidado?: number;
  diasDuracaoEstoque?: number;
  dataPrevisaoEsgotamento?: string;
  atualizadoEm?: string;
}

export interface OportunidadeMinerada {
  id: string;
  fornecedorId?: string;
  fornecedorNome: string;
  representanteNome?: string;
  telefone?: string;
  produtoNome: string;
  ean?: string;
  precoOfertado: number;
  bonificacaoTexto?: string;
  precoLiquidoEfetivo: number;
  precoUltCompraDigifarma?: number | null;
  ultimoFornecedor?: string | null;
  dataUltCompra?: string | null;
  notaFiscalUltCompra?: string | null;
  embalagemUltCompra?: string | null;
  precoTotalNota?: number | null;
  economiaPercentual?: number | null;
  status: 'Aprovado_Radar' | 'Descartado_Preco_Maior' | 'Oportunidade_Sem_Historico' | string;
  dataMensagem?: string;
  textoOriginal?: string;
  createdAt: string;
  estoqueAtual?: number;
  estoqueMinimo?: number;
  emRuptura?: boolean;
  qtdMinima?: number;
  faixasPreco?: Array<{
    qtdMinima: number;
    preco: number;
    descontoPercentual?: number;
  }> | null;
  economiaValor?: number;
  scoreRelevancia?: number;
  grupoEquivalente?: GrupoEquivalenteResumo | null;
  justificativa?: {
    badge: string;
    cor: 'red' | 'amber' | 'emerald' | 'blue' | 'slate' | string;
    texto: string;
  };
  // Fase 6 (Issue #36): situação anti-duplicidade (Fase 4, janela de 14 dias).
  duplicidade_status?: 'em_transito' | 'recem_chegado' | 'livre' | 'sem_ean' | 'indisponivel' | null;
  duplicidade_match_tipo?: 'ean_exato' | 'equivalente' | 'regra_ja_pedido' | null;
  duplicidade_distribuidora?: string | null;
  duplicidade_data?: string | null;
  duplicidade_numero_pedido?: string | number | null;
  duplicidade_numero_nf?: string | null;
  duplicidade_data_chegada?: string | null;
  duplicidade_motivo?: string | null;
  duplicidade_coberto?: boolean;
}

export interface CotacaoItem {
  id?: string;
  cotacaoId?: string;
  produtoId: number;
  descricao: string;
  ean?: string;
  quantidade: number;
  precoUnitarioEstimado?: number;
}

export interface CotacaoResposta {
  id: string;
  cotacaoId: string;
  fornecedorId?: string;
  fornecedorNome: string;
  precoLiquido: number;
  prazoDias: number;
  condicaoPagamento: string;
  bonificacaoTexto?: string;
  pontualidadeScore: number;
  taxaQuebraPercent: number;
  scorePreco: number;
  scorePrazo: number;
  scoreHistorico: number;
  scoreTotal: number;
  posicaoRanking: number;
  vencedor: boolean;
  pedidoMinimoAtingido: boolean;
  valorTotalCotado?: number;
  motivoQuebra?: string;
  createdAt: string;
}

export interface Cotacao {
  id: string;
  titulo: string;
  status: 'aberta' | 'em_analise' | 'finalizada' | 'cancelada';
  dataAbertura: string;
  criadoPor: string;
  observacoes?: string;
  itens?: CotacaoItem[];
  respostas?: CotacaoResposta[];
}

export interface FilaAprovacaoItem {
  id: string;
  tipo: 'cotacao' | 'pedido' | 'notificacao' | string;
  destinatarioTelefone: string;
  destinatarioNome: string;
  fornecedorId?: string;
  fornecedorNome: string;
  mensagemTexto: string;
  dadosContexto?: any;
  status: 'pendente' | 'aprovado' | 'rejeitado' | 'enviado' | 'editado_enviado';
  notificadoAdmin: number;
  adminNotificadoEm?: string;
  aprovadoPor?: string;
  aprovadoEm?: string;
  rejeitadoMotivo?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PedidoItemDetalhe {
  id?: string;
  codigoDigifarma?: number;
  ean?: string;
  descricao: string;
  quantidade: number;
  precoUnitario: number;
  bonificacao?: string;
  descontoPercentual?: number;
  subtotal: number;
}

export interface PedidoCompraFormal {
  id: string;
  numeroPedido: string;
  cotacaoId?: string;
  fornecedorId?: string;
  distribuidora: string;
  representante?: string;
  telefone?: string;
  itens: PedidoItemDetalhe[];
  valorTotal: number;
  condicaoPagamento: string;
  previsaoEntrega?: string;
  mesReferencia: number;
  anoReferencia: number;
  boletosJson?: Array<{ parcela: number; valor: number; vencimento: string; dias: number }>;
  textoFormatado?: string;
  status: 'Pendente_Aprovacao' | 'Aprovado' | 'Enviado' | 'Cancelado' | string;
  integradoContasPagar?: number;
  motivoCancelamento?: string;
  createdAt: string;
  enviadoAt?: string;
}

export interface FornecedorMeta {
  id: string;
  distribuidora: string;
  representante: string;
  telefone: string;
  prazosHabituais?: string[];
  pedidoMinimo?: number;
  categoriasAtendidas?: string[];
  scorePontualidade: number;
  taxaQuebraPercent: number;
  totalPedidosRealizados: number;
  ultimaInteracao?: string;
  observacoes?: string;
}

export interface OrcamentoResumo {
  mes: number;
  ano: number;
  limiteMensal: number;
  comprometido: number;
  disponivel: number;
  percentualUtilizado: number;
  pedidosMes?: any[];
  boletosProjetados?: Array<{ vencimento: string; valor: number; fornecedor?: string }>;
}

export interface MovimentacaoExtrato {
  id: string;
  data: string;
  tipo: 'CREDITO_INICIAL' | 'DEBITO_PEDIDO' | 'ESTORNO_CANCELAMENTO';
  tipoFormatado: string;
  numeroPedido: string;
  distribuidora: string;
  representante?: string;
  telefone?: string;
  descricao: string;
  condicaoPagamento?: string;
  previsaoEntrega?: string;
  valor: number;
  valorMovimento: number;
  saldoApos: number;
  status: string;
  isDebito: boolean;
  isCredito: boolean;
  isEstorno: boolean;
  itens?: PedidoItemDetalhe[];
  boletos?: Array<{ parcela: number; valor: number; vencimento: string; dias: number }>;
  textoFormatado?: string;
  motivoCancelamento?: string;
}

export interface BoletoExtratoMes {
  id: string;
  orderId?: string;
  numeroPedido: string;
  distribuidora: string;
  vencimento: string;
  valor: number;
  status: string;
}

export interface ExtratoOrcamentarioResponse {
  mes: number;
  ano: number;
  limiteMensal: number;
  totalComprometido: number;
  totalEstornado: number;
  saldoDisponivel: number;
  percentualUtilizado: number;
  totalPedidosAtivos: number;
  totalPedidosCancelados: number;
  movimentacoes: MovimentacaoExtrato[];
  boletosMes: BoletoExtratoMes[];
  totalBoletosMes: number;
  distribuidoras: string[];
}

// Declarações globais de compilação injetadas pelo Vite
declare global {
  const __APP_VERSION__: string;
  const __COMMIT_HASH__: string;
  const __COMMIT_MESSAGE__: string;
  const __BUILD_TIME__: string;
  const __RECENT_COMMITS__: Array<{ hash: string; date: string; message: string }>;
}

export interface ReplenishmentItem {
  id: string;
  codigo: string;
  produto: string;
  apresentacao: string;
  saldo: number;
  estMin: number;
  saldoEquiv: number;
  totalVenda: number;
  media: number;
  ciclo: number;
  curvaAbc: string;
  lucroObtido: number;
  pedir: number;
  ultimaCompra: string;
  ultimoPrLiquido: number;
  valorTotalEstimado: number; // pedir * ultimoPrLiquido
  fabricante: string;
  categoria: string;
  codBarras: string;
  codBarrasHospitalar?: string;
  ultimoFornecedor?: string;
}

export interface ReplenishmentAnalysis {
  id: string;
  title: string;
  createdAt: string;
  totalItems: number;
  totalPedir: number;
  totalValor: number;
  items: ReplenishmentItem[];
}
