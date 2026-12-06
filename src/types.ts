export type MenuTab = 'dashboard' | 'orcamento' | 'cartoes' | 'relatorios' | 'mercado' | 'investimento' | 'telegram';

export interface TelegramBotConfig {
  botToken: string;
  chatId: string;
  enabled: boolean;
  botUsername?: string;
  botFirstName?: string;
  autoPolling?: boolean;
  lastConnectedAt?: string;
  lastSyncAt?: string;
}

export interface TelegramLogItem {
  id: string;
  timestamp: string;
  type: 'in' | 'out' | 'info' | 'error';
  message: string;
  from?: string;
}

export type TransactionType = 'salario' | 'gasto';

export type SalaryStatus = 'Não Recebido' | 'Recebido';
export type ExpenseStatus = 'Não pago' | 'Pago';

export interface Transaction {
  id: string;
  type: TransactionType;
  name: string;
  amount: number; // in Reais, e.g. 1500.50
  tag: string;
  date: string; // YYYY-MM-DD
  status: SalaryStatus | ExpenseStatus;
  notes?: string;
  cardId?: string; // ID do cartão de crédito quando a movimentação for uma fatura
}

export interface TagItem {
  id: string;
  name: string;
  targetType: TransactionType; // 'salario' or 'gasto'
}

export interface CreditCard {
  id: string;
  name: string;
  currentInvoice: number; // Valor da fatura
  limit: number; // Limite do cartão
  dueDate: string; // Day of month or YYYY-MM-DD
  dueDay?: number; // Dia do vencimento (1 a 31)
  closingDay?: number; // Dia do fechamento (1 a 31)
  tag: string; // Always "Cartão de crédito"
  color?: string;
  paidThisMonth?: boolean;
}

export interface CardPurchase {
  id: string;
  cardId: string;
  name: string; // Nome da compra
  totalAmount: number; // Valor total da compra
  installmentAmount: number; // Valor de cada parcela
  installmentCount: number; // Total de parcelas (ex: 3)
  currentInstallment: number; // Parcela atual (ex: 1, 2, 3)
  purchaseDate: string; // Data da compra YYYY-MM-DD
  billingDate: string; // Mês/data de vencimento da parcela YYYY-MM-DD
  purchaseGroupId: string; // ID comum para agrupar todas as parcelas
  category?: string;
  notes?: string;
}

export type SortField = 'name' | 'amount' | 'tag' | 'date';
export type SortDirection = 'asc' | 'desc';

export interface SortConfig {
  field: SortField;
  direction: SortDirection;
}

export interface AuthorizedEmail {
  id: string; // Normalized lowercase email
  email: string;
  role: 'admin' | 'user';
  addedBy: string;
  createdAt: string;
  notes?: string;
}

export const MASTER_ADMIN_EMAIL = 'sousaleidiane242025@gmail.com';

export interface MarketItemComparison {
  supermarket: string;
  productName: string;
  price: number;
  isAvailable: boolean;
  badge?: string;
  originalPrice?: number;
}

export interface MarketItem {
  id: string;
  name: string;
  category: string;
  createdAt: string;
  lowestPrice?: number;
  cheapestSupermarket?: string;
  highestPrice?: number;
  mostExpensiveSupermarket?: string;
  priceSpread?: number;
  variationPercentage?: number;
  lastSearchTimestamp?: string;
  lastSearchDate?: string;
  lastSearchTime?: string;
  comparisons?: MarketItemComparison[];
}

export interface MarketPriceSearchRecord {
  id: string;
  itemId?: string;
  itemName: string;
  category: string;
  timestamp: string; // ISO String
  date: string; // "DD/MM/YYYY"
  time: string; // "HH:mm:ss"
  lowestPrice: number;
  cheapestSupermarket: string;
  highestPrice: number;
  mostExpensiveSupermarket: string;
  priceSpread: number; // Diferença em R$ entre maior e menor preço
  variationPercentage: number; // Percentual de variação ((maior - menor) / menor) * 100
  averagePrice: number;
  comparisons: MarketItemComparison[];
  source?: string;
}

export const DEFAULT_GOOGLE_DRIVE_FOLDER_URL =
  'https://drive.google.com/drive/folders/1VNRVfaAX5XfBuVwUYZ1RKUj6bntXox4v';

export interface GoogleDriveCardLastPush {
  cardId: string;
  cardName: string;
  folderPath: string;
  folderId?: string;
  folderUrl?: string;
  targetYear: number;
  targetMonth: number; // 0-indexed (0 = Janeiro, 11 = Dezembro)
  purchaseCount: number;
  totalAmount: number;
  fileName?: string;
  pushedAt: string; // ISO string
  pushedDateKey: string; // YYYY-MM-DD
  mode: 'auto' | 'manual' | 'print';
}

export interface GoogleDriveSyncConfig {
  rootFolderUrl: string;
  enabled: boolean;
  scheduleTime: string; // HH:mm (ex: '23:00')
  alwaysCurrentMonth: boolean;
  autoCreateMissingFolders: boolean;
  cardFolderNames?: Record<string, string>;
  lastPushByCard?: Record<string, GoogleDriveCardLastPush>;
  lastDailyPushDate?: string; // YYYY-MM-DD
}
