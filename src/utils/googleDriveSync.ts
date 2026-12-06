import { CardPurchase, CreditCard } from '../types';
import { MONTH_NAMES, MONTH_ABBR, formatDateDisplay, parseDateMonthYear } from './formatters';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

export class DriveAuthExpiredError extends Error {
  needsConsent: boolean;
  constructor(
    message = 'Sua sessão do Google Drive expirou. Conecte sua conta Google novamente.',
    needsConsent = false
  ) {
    super(message);
    this.name = 'DriveAuthExpiredError';
    this.needsConsent = needsConsent;
  }
}

export class DriveApiDisabledError extends Error {
  enableUrl: string;
  constructor(enableUrl: string) {
    super(
      'A API do Google Drive ainda não foi ativada no seu projeto Google Cloud. Clique em "Ativar Google Drive API", aguarde 1 minuto e clique em "Buscar Prints" novamente.'
    );
    this.name = 'DriveApiDisabledError';
    this.enableUrl = enableUrl;
  }
}

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
  thumbnailLink?: string;
}

export interface ResolvedFolderResult {
  folderId: string;
  folderUrl: string;
  resolvedPath: string;
  cardFolderName: string;
  yearFolderName: string;
  monthFolderName: string;
  createdFolders: string[];
}

export interface DeduplicatedPurchase {
  id: string;
  groupId: string;
  name: string;
  purchaseDate: string;
  firstBillingDate: string;
  category: string;
  installmentCount: number;
  installmentAmount: number;
  totalAmount: number;
  notes: string;
}

export function getLocalDateKey(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getCurrentCalendarMonthYear(date: Date = new Date()): {
  year: number;
  month: number;
  monthName: string;
} {
  const year = date.getFullYear();
  const month = date.getMonth();
  return {
    year,
    month,
    monthName: MONTH_NAMES[month],
  };
}

export function normalizeFolderName(value: string): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugifyFileName(value: string): string {
  return normalizeFolderName(value)
    .replace(/[^a-z0-9\s]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

export function extractDriveFolderId(urlOrId: string): string | null {
  const raw = (urlOrId || '').trim();
  if (!raw) return null;

  // Match https://drive.google.com/drive/folders/<ID> or /u/0/folders/<ID>
  const foldersMatch = raw.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (foldersMatch?.[1]) return foldersMatch[1];

  // Match ?id=<ID>
  const queryMatch = raw.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (queryMatch?.[1]) return queryMatch[1];

  // Raw Drive ID
  if (/^[a-zA-Z0-9_-]{10,}$/.test(raw)) return raw;

  return null;
}

export function getSafeDriveFolderUrl(folderId: string): string {
  const safeId = folderId.replace(/[^a-zA-Z0-9_-]/g, '');
  return `https://drive.google.com/drive/folders/${safeId}`;
}

function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function driveFetch(
  url: string,
  accessToken: string,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', `Bearer ${accessToken}`);

  const response = await fetch(url, { ...init, headers });

  if (response.status === 401) {
    throw new DriveAuthExpiredError();
  }

  return response;
}

async function listChildFolders(
  accessToken: string,
  parentId: string
): Promise<DriveFileItem[]> {
  const safeParent = escapeDriveQueryValue(parentId);
  const q = `mimeType = '${FOLDER_MIME_TYPE}' and '${safeParent}' in parents and trashed = false`;
  const params = new URLSearchParams({
    q,
    fields: 'files(id, name, mimeType, webViewLink)',
    pageSize: '100',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });

  const res = await driveFetch(`${DRIVE_API_BASE}/files?${params.toString()}`, accessToken);
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const rawMsg: string = errBody?.error?.message || '';
    const errReason: string = errBody?.error?.errors?.[0]?.reason || '';
    const errStatus: string = errBody?.error?.status || '';
    const combined = `${rawMsg} ${errReason} ${errStatus}`.toLowerCase();

    if (
      res.status === 403 &&
      (combined.includes('insufficient') ||
        combined.includes('scope') ||
        combined.includes('access_token_scope_insufficient'))
    ) {
      throw new DriveAuthExpiredError(
        'Permissão do Google Drive não autorizada. Clique em "Buscar Prints" novamente e marque a caixa de acesso ao Google Drive na tela do Google.',
        true
      );
    }
    if (res.status === 404) {
      throw new Error('Pasta do Google Drive não encontrada. Verifique se o link está correto e compartilhado com a sua conta Google.');
    }
    if (
      res.status === 403 &&
      (combined.includes('has not been used in project') ||
        combined.includes('accessnotconfigured') ||
        combined.includes('it is disabled'))
    ) {
      const urlMatch = rawMsg.match(
        /https:\/\/console\.(?:developers|cloud)\.google\.com\/apis\/(?:api|library)\/drive\.googleapis\.com[^\s"']*/i
      );
      const enableUrl =
        urlMatch?.[0] ||
        'https://console.cloud.google.com/apis/library/drive.googleapis.com?project=106809008802';
      throw new DriveApiDisabledError(enableUrl);
    }
    if (res.status === 403) {
      throw new Error(
        rawMsg
          ? `Sem permissão no Google Drive: ${rawMsg}`
          : 'Sem permissão para acessar esta pasta do Google Drive. Verifique se você está conectado na conta certa.'
      );
    }
    throw new Error(rawMsg || `Erro ao listar pastas do Google Drive (${res.status}).`);
  }

  const data = await res.json();
  return Array.isArray(data.files) ? data.files : [];
}

async function createSubfolder(
  accessToken: string,
  parentId: string,
  name: string
): Promise<DriveFileItem> {
  const res = await driveFetch(
    `${DRIVE_API_BASE}/files?fields=id,name,mimeType,webViewLink&supportsAllDrives=true`,
    accessToken,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME_TYPE,
        parents: [parentId],
      }),
    }
  );

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody?.error?.message || `Não foi possível criar a pasta "${name}" no Drive.`);
  }

  return res.json();
}

function matchCardFolder(folders: DriveFileItem[], targetCardName: string): DriveFileItem | null {
  const normTarget = normalizeFolderName(targetCardName);
  const stripCardWord = (s: string) => s.replace(/\bcartao\b/g, '').replace(/\s+/g, ' ').trim();
  const cleanTarget = stripCardWord(normTarget);

  // 1. Exact normalized match
  const exact = folders.find((f) => normalizeFolderName(f.name) === normTarget);
  if (exact) return exact;

  // 2. Exact match ignoring word "cartão"
  const cleanExact = folders.find((f) => stripCardWord(normalizeFolderName(f.name)) === cleanTarget);
  if (cleanExact) return cleanExact;

  // 3. Partial containment match (e.g. "Cartão Atacadão" <-> "Atacadão")
  const partial = folders.find((f) => {
    const nf = stripCardWord(normalizeFolderName(f.name));
    return nf.length > 2 && cleanTarget.length > 2 && (nf.includes(cleanTarget) || cleanTarget.includes(nf));
  });
  return partial || null;
}

function matchYearFolder(folders: DriveFileItem[], year: number): DriveFileItem | null {
  const yearStr = String(year);
  return (
    folders.find((f) => normalizeFolderName(f.name) === yearStr) ||
    folders.find((f) => f.name.includes(yearStr)) ||
    null
  );
}

function matchMonthFolder(folders: DriveFileItem[], monthIndex: number): DriveFileItem | null {
  const fullNorm = normalizeFolderName(MONTH_NAMES[monthIndex]); // e.g. 'dezembro', 'marco'
  const abbrNorm = normalizeFolderName(MONTH_ABBR[monthIndex]); // e.g. 'dez', 'mar'
  const num1 = String(monthIndex + 1); // '12' or '1'
  const num2 = String(monthIndex + 1).padStart(2, '0'); // '12' or '01'

  // 1. Exact full month name (e.g. "Dezembro", "dezembro", "Março")
  const exact = folders.find((f) => normalizeFolderName(f.name) === fullNorm);
  if (exact) return exact;

  // 2. Number + month name or month name + year (e.g. "12 - Dezembro", "12. Dezembro", "Dezembro 2026")
  const containsFull = folders.find((f) => {
    const nf = normalizeFolderName(f.name);
    return nf.includes(fullNorm);
  });
  if (containsFull) return containsFull;

  // 3. Pure numeric month ("12", "01", "1")
  const numeric = folders.find((f) => {
    const nf = normalizeFolderName(f.name);
    return nf === num2 || nf === num1;
  });
  if (numeric) return numeric;

  // 4. Abbreviation with optional number/year ("Dez", "12 Dez", "Dez 2026")
  const abbrMatch = folders.find((f) => {
    const tokens = normalizeFolderName(f.name).split(/[^a-z0-9]+/).filter(Boolean);
    return tokens.includes(abbrNorm);
  });
  return abbrMatch || null;
}

/**
 * Inspects whether Card / Year / Month folders already exist without mutating Drive.
 */
export async function inspectCardMonthFolder(
  accessToken: string,
  rootFolderId: string,
  cardFolderLabel: string,
  year: number,
  monthIndex: number
): Promise<{
  exists: boolean;
  folderId: string | null;
  folderUrl: string | null;
  displayPath: string;
  missingFolders: string[];
  missingLevel?: 'card' | 'year' | 'month';
  availableSubfolders?: DriveFileItem[];
}> {
  const monthLabel = MONTH_NAMES[monthIndex];
  const yearLabel = String(year);
  const missingFolders: string[] = [];

  const rootChildren = await listChildFolders(accessToken, rootFolderId);
  const cardFolder = matchCardFolder(rootChildren, cardFolderLabel);
  if (!cardFolder) {
    return {
      exists: false,
      folderId: null,
      folderUrl: null,
      displayPath: `${cardFolderLabel} / ${yearLabel} / ${monthLabel}`,
      missingFolders: [cardFolderLabel, yearLabel, monthLabel],
      missingLevel: 'card',
      availableSubfolders: rootChildren,
    };
  }

  const cardChildren = await listChildFolders(accessToken, cardFolder.id);
  const yearFolder = matchYearFolder(cardChildren, year);
  if (!yearFolder) {
    return {
      exists: false,
      folderId: null,
      folderUrl: null,
      displayPath: `${cardFolder.name} / ${yearLabel} / ${monthLabel}`,
      missingFolders: [yearLabel, monthLabel],
      missingLevel: 'year',
      availableSubfolders: cardChildren,
    };
  }

  const yearChildren = await listChildFolders(accessToken, yearFolder.id);
  const monthFolder = matchMonthFolder(yearChildren, monthIndex);
  if (!monthFolder) {
    return {
      exists: false,
      folderId: null,
      folderUrl: null,
      displayPath: `${cardFolder.name} / ${yearFolder.name} / ${monthLabel}`,
      missingFolders: [monthLabel],
      missingLevel: 'month',
      availableSubfolders: yearChildren,
    };
  }

  return {
    exists: true,
    folderId: monthFolder.id,
    folderUrl: getSafeDriveFolderUrl(monthFolder.id),
    displayPath: `${cardFolder.name} / ${yearFolder.name} / ${monthFolder.name}`,
    missingFolders,
  };
}

/**
 * Resolves Root -> Card -> Year -> Month, creating missing subfolders when allowed.
 */
export async function resolveCardMonthFolder(
  accessToken: string,
  rootFolderId: string,
  cardFolderLabel: string,
  year: number,
  monthIndex: number,
  autoCreateMissing: boolean
): Promise<ResolvedFolderResult> {
  const createdFolders: string[] = [];
  const yearLabel = String(year);
  const monthLabel = MONTH_NAMES[monthIndex];

  // 1. Card folder
  const rootChildren = await listChildFolders(accessToken, rootFolderId);
  let cardFolder = matchCardFolder(rootChildren, cardFolderLabel);
  if (!cardFolder) {
    if (!autoCreateMissing) {
      throw new Error(`Pasta do cartão "${cardFolderLabel}" não encontrada no Google Drive.`);
    }
    cardFolder = await createSubfolder(accessToken, rootFolderId, cardFolderLabel.trim());
    createdFolders.push(cardFolder.name);
  }

  // 2. Year folder
  const cardChildren = await listChildFolders(accessToken, cardFolder.id);
  let yearFolder = matchYearFolder(cardChildren, year);
  if (!yearFolder) {
    if (!autoCreateMissing) {
      throw new Error(`Pasta do ano "${yearLabel}" não encontrada dentro de "${cardFolder.name}".`);
    }
    yearFolder = await createSubfolder(accessToken, cardFolder.id, yearLabel);
    createdFolders.push(`${cardFolder.name}/${yearFolder.name}`);
  }

  // 3. Month folder
  const yearChildren = await listChildFolders(accessToken, yearFolder.id);
  let monthFolder = matchMonthFolder(yearChildren, monthIndex);
  if (!monthFolder) {
    if (!autoCreateMissing) {
      throw new Error(
        `Pasta do mês "${monthLabel}" não encontrada dentro de "${cardFolder.name} / ${yearFolder.name}".`
      );
    }
    monthFolder = await createSubfolder(accessToken, yearFolder.id, monthLabel);
    createdFolders.push(`${cardFolder.name}/${yearFolder.name}/${monthFolder.name}`);
  }

  return {
    folderId: monthFolder.id,
    folderUrl: getSafeDriveFolderUrl(monthFolder.id),
    resolvedPath: `${cardFolder.name} / ${yearFolder.name} / ${monthFolder.name}`,
    cardFolderName: cardFolder.name,
    yearFolderName: yearFolder.name,
    monthFolderName: monthFolder.name,
    createdFolders,
  };
}

/**
 * Finds an existing non-trashed file with exact name in a folder.
 */
export async function findFileInFolder(
  accessToken: string,
  folderId: string,
  fileName: string
): Promise<DriveFileItem | null> {
  const safeParent = escapeDriveQueryValue(folderId);
  const safeName = escapeDriveQueryValue(fileName);
  const q = `name = '${safeName}' and '${safeParent}' in parents and trashed = false`;
  const params = new URLSearchParams({
    q,
    fields: 'files(id, name, mimeType, modifiedTime, webViewLink)',
    pageSize: '5',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });

  const res = await driveFetch(`${DRIVE_API_BASE}/files?${params.toString()}`, accessToken);
  if (!res.ok) return null;
  const data = await res.json();
  return Array.isArray(data.files) && data.files.length > 0 ? data.files[0] : null;
}

/**
 * Lists image files (prints/screenshots) inside a Drive folder.
 */
export async function listImagesInFolder(
  accessToken: string,
  folderId: string
): Promise<DriveFileItem[]> {
  const safeParent = escapeDriveQueryValue(folderId);
  const q = `mimeType contains 'image/' and '${safeParent}' in parents and trashed = false`;
  const params = new URLSearchParams({
    q,
    orderBy: 'modifiedTime desc',
    fields: 'files(id, name, mimeType, modifiedTime, size, webViewLink, thumbnailLink)',
    pageSize: '50',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });

  const res = await driveFetch(`${DRIVE_API_BASE}/files?${params.toString()}`, accessToken);
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody?.error?.message || 'Erro ao buscar imagens na pasta do Google Drive.');
  }
  const data = await res.json();
  return Array.isArray(data.files) ? data.files : [];
}

/**
 * Downloads a Drive file as a Blob (for importing screenshots via OCR).
 */
export async function downloadDriveFileAsBlob(
  accessToken: string,
  fileId: string
): Promise<Blob> {
  const safeId = encodeURIComponent(fileId);
  const res = await driveFetch(
    `${DRIVE_API_BASE}/files/${safeId}?alt=media&supportsAllDrives=true`,
    accessToken
  );
  if (!res.ok) {
    throw new Error('Não foi possível baixar o arquivo do Google Drive.');
  }
  return res.blob();
}

/**
 * Creates or updates a file in Google Drive using multipart upload.
 */
export async function uploadBlobToDrive(
  accessToken: string,
  folderId: string,
  fileName: string,
  blob: Blob,
  mimeType: string,
  existingFileId?: string | null
): Promise<DriveFileItem> {
  const metadata: Record<string, unknown> = existingFileId
    ? { name: fileName, mimeType }
    : { name: fileName, mimeType, parents: [folderId] };

  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', blob, fileName);

  const url = existingFileId
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingFileId)}?uploadType=multipart&fields=id,name,mimeType,webViewLink,modifiedTime&supportsAllDrives=true`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,mimeType,webViewLink,modifiedTime&supportsAllDrives=true`;

  const res = await driveFetch(url, accessToken, {
    method: existingFileId ? 'PATCH' : 'POST',
    body: form,
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody?.error?.message || `Falha ao enviar "${fileName}" para o Google Drive.`);
  }

  return res.json();
}

/**
 * Filters a card's purchases by the PURCHASE DATE's calendar month & year,
 * deduplicating installment rows that share the same purchaseGroupId.
 */
export function getCardPurchasesForPurchaseMonth(
  allPurchases: CardPurchase[],
  cardId: string,
  year: number,
  monthIndex: number
): DeduplicatedPurchase[] {
  const matching = allPurchases.filter((p) => {
    if (p.cardId !== cardId) return false;
    const refDate = p.purchaseDate || p.billingDate;
    if (!refDate) return false;
    const parsed = parseDateMonthYear(refDate);
    return parsed.year === year && parsed.month === monthIndex;
  });

  // Group by purchaseGroupId so a 6x purchase bought in Dec appears once with its total & installment summary
  const byGroup = new Map<string, CardPurchase[]>();
  for (const item of matching) {
    const key = item.purchaseGroupId || item.id;
    const list = byGroup.get(key) || [];
    list.push(item);
    byGroup.set(key, list);
  }

  const deduped: DeduplicatedPurchase[] = [];
  for (const [groupId, items] of byGroup.entries()) {
    items.sort((a, b) => a.currentInstallment - b.currentInstallment);
    const first = items[0];
    const installmentCount = Math.max(1, first.installmentCount || 1);
    const installmentAmount = Number(first.installmentAmount) || 0;
    const totalAmount =
      Number(first.totalAmount) > 0
        ? Number(first.totalAmount)
        : Number((installmentAmount * installmentCount).toFixed(2));

    deduped.push({
      id: first.id,
      groupId,
      name: first.name,
      purchaseDate: first.purchaseDate || first.billingDate,
      firstBillingDate: first.billingDate,
      category: first.category || 'Cartão de crédito',
      installmentCount,
      installmentAmount,
      totalAmount,
      notes: first.notes || '',
    });
  }

  deduped.sort((a, b) => b.purchaseDate.localeCompare(a.purchaseDate) || a.name.localeCompare(b.name));
  return deduped;
}

export function buildCardMonthCsvFileName(cardName: string, year: number, monthIndex: number): string {
  const cardSlug = slugifyFileName(cardName) || 'cartao';
  const monthNum = String(monthIndex + 1).padStart(2, '0');
  const monthSlug = slugifyFileName(MONTH_NAMES[monthIndex]);
  return `compras-${cardSlug}-${year}-${monthNum}-${monthSlug}.csv`;
}

function escapeCsvCell(value: string): string {
  // Neutralize spreadsheet formula prefixes (=, +, -, @) for security when opened in Excel/Sheets
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (safe.includes(';') || safe.includes('"') || safe.includes('\n')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatNumberPtBr(val: number): string {
  return (Number(val) || 0).toFixed(2).replace('.', ',');
}

export function buildCardMonthCsvBlob(
  card: CreditCard,
  year: number,
  monthIndex: number,
  purchases: DeduplicatedPurchase[]
): Blob {
  const monthName = MONTH_NAMES[monthIndex];
  const generatedAt = new Date().toLocaleString('pt-BR');
  const totalSum = purchases.reduce((acc, p) => acc + p.totalAmount, 0);
  const totalInstallmentSum = purchases.reduce((acc, p) => acc + p.installmentAmount, 0);

  const lines: string[] = [
    `Cartão;${escapeCsvCell(card.name)};Mês/Ano;${escapeCsvCell(`${monthName}/${year}`)};Atualizado em;${escapeCsvCell(generatedAt)}`,
    '',
    'Data da Compra;Estabelecimento / Compra;Categoria;Parcelas;Valor da Parcela (R$);Valor Total (R$);Vencimento Fatura;Observações',
  ];

  for (const p of purchases) {
    const parcelaLabel = p.installmentCount > 1 ? `${p.installmentCount}x` : 'À vista';
    lines.push(
      [
        escapeCsvCell(formatDateDisplay(p.purchaseDate)),
        escapeCsvCell(p.name),
        escapeCsvCell(p.category),
        escapeCsvCell(parcelaLabel),
        formatNumberPtBr(p.installmentAmount),
        formatNumberPtBr(p.totalAmount),
        escapeCsvCell(formatDateDisplay(p.firstBillingDate)),
        escapeCsvCell(p.notes),
      ].join(';')
    );
  }

  lines.push('');
  lines.push(
    [
      'TOTAL',
      `${purchases.length} ${purchases.length === 1 ? 'compra' : 'compras'}`,
      '',
      '',
      formatNumberPtBr(totalInstallmentSum),
      formatNumberPtBr(totalSum),
      '',
      '',
    ].join(';')
  );

  // UTF-8 BOM so accents render properly in Excel / Google Sheets
  const csvContent = '\uFEFF' + lines.join('\r\n');
  return new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
}

export async function pushCardMonthToDrive(params: {
  accessToken: string;
  rootFolderUrl: string;
  card: CreditCard;
  customCardFolderName?: string;
  allPurchases: CardPurchase[];
  year: number;
  monthIndex: number;
  autoCreateMissingFolders: boolean;
  optionalPrintFile?: File | null;
}): Promise<{
  folder: ResolvedFolderResult;
  fileName: string;
  fileUrl?: string;
  wasUpdated: boolean;
  purchaseCount: number;
  totalAmount: number;
  uploadedPrintName?: string;
}> {
  const rootFolderId = extractDriveFolderId(params.rootFolderUrl);
  if (!rootFolderId) {
    throw new Error('Link da pasta do Google Drive inválido. Verifique nas configurações.');
  }

  const cardFolderLabel = (params.customCardFolderName || params.card.name).trim();
  const folder = await resolveCardMonthFolder(
    params.accessToken,
    rootFolderId,
    cardFolderLabel,
    params.year,
    params.monthIndex,
    params.autoCreateMissingFolders
  );

  const monthPurchases = getCardPurchasesForPurchaseMonth(
    params.allPurchases,
    params.card.id,
    params.year,
    params.monthIndex
  );
  const totalAmount = monthPurchases.reduce((acc, p) => acc + p.totalAmount, 0);

  const fileName = buildCardMonthCsvFileName(params.card.name, params.year, params.monthIndex);
  const existing = await findFileInFolder(params.accessToken, folder.folderId, fileName);
  const csvBlob = buildCardMonthCsvBlob(params.card, params.year, params.monthIndex, monthPurchases);

  const uploaded = await uploadBlobToDrive(
    params.accessToken,
    folder.folderId,
    fileName,
    csvBlob,
    'text/csv',
    existing?.id || null
  );

  let uploadedPrintName: string | undefined;
  if (params.optionalPrintFile) {
    const file = params.optionalPrintFile;
    const ext = file.name.includes('.') ? file.name.split('.').pop()?.toLowerCase() || 'jpg' : 'jpg';
    const safeExt = ext.replace(/[^a-z0-9]/g, '') || 'jpg';
    const dateStamp = getLocalDateKey();
    const timeStamp = new Date().toTimeString().slice(0, 5).replace(':', 'h');
    const printFileName = `print-${slugifyFileName(params.card.name)}-${dateStamp}-${timeStamp}.${safeExt}`;
    await uploadBlobToDrive(
      params.accessToken,
      folder.folderId,
      printFileName,
      file,
      file.type || 'image/jpeg',
      null
    );
    uploadedPrintName = printFileName;
  }

  return {
    folder,
    fileName: uploaded.name || fileName,
    fileUrl: uploaded.webViewLink || folder.folderUrl,
    wasUpdated: Boolean(existing),
    purchaseCount: monthPurchases.length,
    totalAmount,
    uploadedPrintName,
  };
}
