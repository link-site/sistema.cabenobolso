import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  X,
  CreditCard as CreditCardIcon,
  Calendar,
  DollarSign,
  Layers,
  ChevronRight,
  Sparkles,
  ShoppingBag,
  Clock,
  CheckCircle2,
  Info,
  Camera,
  UploadCloud,
  Loader2,
  CheckSquare,
  Square,
  ArrowRight,
  AlertCircle,
  FileImage,
  Tag,
  HardDrive,
  FolderOpen,
  ExternalLink,
  RefreshCw,
  Download,
  Settings,
  Plus,
  Trash2,
} from 'lucide-react';
import {
  CreditCard,
  CardPurchase,
  GoogleDriveSyncConfig,
  DEFAULT_GOOGLE_DRIVE_FOLDER_URL,
  TagItem,
  TransactionType,
} from '../types';
import { useAuth } from '../context/AuthContext';
import {
  formatCurrency,
  MONTH_NAMES,
  YEARS_UP_TO_2030,
  buildClampedDate,
  calculateBillingCycle,
} from '../utils/formatters';
import {
  DriveApiDisabledError,
  DriveAuthExpiredError,
  DriveFileItem,
  downloadDriveFileAsBlob,
  extractDriveFolderId,
  getCurrentCalendarMonthYear,
  getSafeDriveFolderUrl,
  inspectCardMonthFolder,
  listImagesInFolder,
} from '../utils/googleDriveSync';
import {
  DuplicateMatch,
  detectBatchDuplicates,
  findDuplicateCardPurchase,
} from '../utils/purchaseDuplicates';
import { GoogleSignInDriveButton } from './GoogleSignInDriveButton';

const PURCHASE_CATEGORY_TAGS = [
  'Alimentação',
  'Mercado',
  'Farmácia',
  'Transporte',
  'Combustível',
  'Assinaturas',
  'Lazer',
  'Casa',
  'Roupas',
  'Eletrônicos',
  'Saúde',
  'Educação',
  'Outros',
] as const;

const CATEGORY_ALIASES: Record<string, (typeof PURCHASE_CATEGORY_TAGS)[number]> = {
  supermercado: 'Mercado',
  atacado: 'Mercado',
  restaurante: 'Alimentação',
  delivery: 'Alimentação',
  lanchonete: 'Alimentação',
  drogaria: 'Farmácia',
  gasolina: 'Combustível',
  posto: 'Combustível',
  streaming: 'Assinaturas',
  moradia: 'Casa',
  vestuario: 'Roupas',
  moda: 'Roupas',
  tecnologia: 'Eletrônicos',
};

const normalizeCategoryTag = (raw?: string): string => {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'cartão de crédito' || trimmed.toLowerCase() === 'cartao de credito') {
    return '';
  }
  const key = trimmed
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  const exact = PURCHASE_CATEGORY_TAGS.find(
    (tag) =>
      tag
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '') === key
  );
  if (exact) return exact;
  if (CATEGORY_ALIASES[key]) return CATEGORY_ALIASES[key];
  return trimmed;
};

interface ScannedItem {
  id: string;
  name: string;
  amount: number;
  date: string;
  installmentCount: number;
  currentInstallment: number;
  category: string;
  notes: string;
  selected: boolean;
  duplicateMatch?: DuplicateMatch | null;
}

interface AddCardPurchaseModalProps {
  isOpen: boolean;
  onClose: () => void;
  card: CreditCard;
  existingPurchases?: CardPurchase[];
  tags?: TagItem[];
  onAddTag?: (name: string, targetType: TransactionType) => void;
  onDeleteTag?: (id: string) => void;
  onAddPurchase: (params: {
    cardId: string;
    name: string;
    totalAmount: number;
    installmentCount: number;
    currentInstallment?: number;
    installmentAmount?: number;
    purchaseDate: string;
    startBillingDate: string;
    category?: string;
    notes?: string;
  }) => void;
  initialImageFile?: File | null;
  initialShowDrivePicker?: boolean;
  googleDriveConfig?: GoogleDriveSyncConfig;
  onUpdateGoogleDriveConfig?: (updated: Partial<GoogleDriveSyncConfig>) => Promise<void>;
}

export const AddCardPurchaseModal: React.FC<AddCardPurchaseModalProps> = ({
  isOpen,
  onClose,
  card,
  existingPurchases = [],
  tags = [],
  onAddTag,
  onDeleteTag,
  onAddPurchase,
  initialImageFile = null,
  initialShowDrivePicker = false,
  googleDriveConfig,
  onUpdateGoogleDriveConfig,
}) => {
  const {
    user,
    googleAccessToken,
    isConnectingDrive,
    connectGoogleDrive,
    clearGoogleAccessToken,
  } = useAuth();
  const todayStr = useMemo(() => new Date().toISOString().split('T')[0], []);
  const currentCal = useMemo(() => getCurrentCalendarMonthYear(), []);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastSelectedFileRef = useRef<File | null>(null);

  // Form states
  const [name, setName] = useState('');
  const [amountStr, setAmountStr] = useState('');
  // 'installment' = valor da parcela (padrão em extratos/faturas), 'total' = valor total da compra
  const [amountType, setAmountType] = useState<'installment' | 'total'>('installment');
  const [installmentCount, setInstallmentCount] = useState<number>(1);
  const [currentInstallment, setCurrentInstallment] = useState<number>(1);
  const [purchaseDate, setPurchaseDate] = useState(todayStr);

  // Month & Year of the first installment billing
  const [startMonth, setStartMonth] = useState<number>(new Date().getMonth());
  const [startYear, setStartYear] = useState<number>(2026);
  const [notes, setNotes] = useState('');
  const [category, setCategory] = useState('');

  // OCR / Image scan state
  const [isScanning, setIsScanning] = useState(false);
  const [scanStep, setScanStep] = useState('');
  const [scanError, setScanError] = useState('');
  const [scanSuccessMsg, setScanSuccessMsg] = useState('');
  const [scannedItems, setScannedItems] = useState<ScannedItem[] | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // Google Drive inline print picker state
  const [showDrivePicker, setShowDrivePicker] = useState(false);
  const [showDriveSettings, setShowDriveSettings] = useState(false);
  const [driveYear, setDriveYear] = useState<number>(currentCal.year);
  const [driveMonth, setDriveMonth] = useState<number>(currentCal.month);
  const [driveFolderUrlInput, setDriveFolderUrlInput] = useState<string>(
    googleDriveConfig?.rootFolderUrl || DEFAULT_GOOGLE_DRIVE_FOLDER_URL
  );
  const [driveCardFolderInput, setDriveCardFolderInput] = useState<string>(
    googleDriveConfig?.cardFolderNames?.[card.id] || card.name
  );
  const [driveSettingsSaved, setDriveSettingsSaved] = useState(false);
  const [isListingDriveImages, setIsListingDriveImages] = useState(false);
  const [driveImages, setDriveImages] = useState<DriveFileItem[] | null>(null);
  const [driveImagesPath, setDriveImagesPath] = useState('');
  const [driveMissingInfo, setDriveMissingInfo] = useState<{
    level: 'card' | 'year' | 'month';
    folders: DriveFileItem[];
  } | null>(null);
  const [driveNeedsConsent, setDriveNeedsConsent] = useState(false);
  const [driveError, setDriveError] = useState('');
  const [driveEnableApiUrl, setDriveEnableApiUrl] = useState<string | null>(null);
  const [downloadingDriveId, setDownloadingDriveId] = useState<string | null>(null);
  const isFetchingDriveRef = useRef(false);

  // New tag creation state inside category section
  const [isAddingTag, setIsAddingTag] = useState(false);
  const [newTagInput, setNewTagInput] = useState('');
  const [tagInputError, setTagInputError] = useState('');

  // Error feedback
  const [errorMsg, setErrorMsg] = useState('');

  // Handle purchase date change and recalculate billing cycle automatically
  const handlePurchaseDateChange = (newDateStr: string) => {
    setPurchaseDate(newDateStr);
    const { billingYear, billingMonth } = calculateBillingCycle(newDateStr, card.closingDay || 1);
    setStartYear(billingYear);
    setStartMonth(billingMonth);
  };

  // Synchronize initial dates when opening
  useEffect(() => {
    if (isOpen) {
      setName('');
      setAmountStr('');
      setAmountType('installment');
      setInstallmentCount(1);
      setCurrentInstallment(1);
      const initialDate = new Date().toISOString().split('T')[0];
      setPurchaseDate(initialDate);

      // Calculate initial billing month based on purchase date and card closing day
      const { billingYear, billingMonth } = calculateBillingCycle(initialDate, card.closingDay || 1);
      setStartYear(billingYear);
      setStartMonth(billingMonth);
      setNotes('');
      setCategory('');
      setErrorMsg('');
      setScanError('');
      setScanSuccessMsg('');
      setScannedItems(null);
      setIsScanning(false);
      setShowDrivePicker(Boolean(initialShowDrivePicker));
      setShowDriveSettings(false);
      setDriveYear(currentCal.year);
      setDriveMonth(currentCal.month);
      setDriveFolderUrlInput(googleDriveConfig?.rootFolderUrl || DEFAULT_GOOGLE_DRIVE_FOLDER_URL);
      setDriveCardFolderInput(googleDriveConfig?.cardFolderNames?.[card.id] || card.name);
      setDriveSettingsSaved(false);
      setDriveImages(null);
      setDriveImagesPath('');
      setDriveMissingInfo(null);
      setDriveNeedsConsent(false);
      setDriveError('');
      setDriveEnableApiUrl(null);
      setDownloadingDriveId(null);
      isFetchingDriveRef.current = false;
      setIsAddingTag(false);
      setNewTagInput('');
      setTagInputError('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, card.id, card.closingDay, initialShowDrivePicker]);

  const effectiveDriveUrl =
    googleDriveConfig?.rootFolderUrl || driveFolderUrlInput || DEFAULT_GOOGLE_DRIVE_FOLDER_URL;
  const effectiveDriveFolderId = useMemo(
    () => extractDriveFolderId(effectiveDriveUrl),
    [effectiveDriveUrl]
  );
  const effectiveCardFolderLabel = (
    googleDriveConfig?.cardFolderNames?.[card.id] ||
    driveCardFolderInput ||
    card.name
  ).trim();

  // Combined category tags (defaults + custom user tags)
  const allCategoryTags = useMemo(() => {
    const map = new Map<string, { name: string; id?: string; isCustom: boolean }>();
    for (const t of PURCHASE_CATEGORY_TAGS) {
      map.set(t.toLowerCase(), { name: t, isCustom: false });
    }
    for (const t of tags) {
      if (t.targetType === 'gasto' && t.name?.trim()) {
        map.set(t.name.toLowerCase(), { name: t.name.trim(), id: t.id, isCustom: true });
      }
    }
    return Array.from(map.values());
  }, [tags]);

  const handleCreateNewTag = () => {
    const trimmed = newTagInput.trim();
    if (!trimmed) return;
    const exists = allCategoryTags.some((t) => t.name.toLowerCase() === trimmed.toLowerCase());
    if (exists) {
      setTagInputError('Esta categoria já existe.');
      return;
    }
    if (onAddTag) {
      onAddTag(trimmed, 'gasto');
    }
    setCategory(trimmed);
    setNewTagInput('');
    setIsAddingTag(false);
    setTagInputError('');
  };

  const fetchDrivePrints = async (
    tokenOverride?: string,
    yearOverride?: number,
    monthOverride?: number,
    rootUrlOverride?: string,
    cardFolderOverride?: string
  ) => {
    if (isFetchingDriveRef.current) return;
    const token = tokenOverride || googleAccessToken;
    const yr = yearOverride ?? driveYear;
    const mo = monthOverride ?? driveMonth;
    const folderIdToUse = rootUrlOverride
      ? extractDriveFolderId(rootUrlOverride)
      : effectiveDriveFolderId;
    const cardLabelToUse = (cardFolderOverride ?? effectiveCardFolderLabel).trim();

    setDriveError('');
    setDriveEnableApiUrl(null);
    setDriveMissingInfo(null);

    if (!token) {
      setDriveError('Conecte sua conta do Google Drive para listar os prints.');
      return;
    }
    if (!folderIdToUse) {
      setDriveError('Link da pasta do Google Drive inválido. Ajuste nas configurações ao lado.');
      return;
    }

    isFetchingDriveRef.current = true;
    setIsListingDriveImages(true);
    try {
      const inspection = await inspectCardMonthFolder(
        token,
        folderIdToUse,
        cardLabelToUse,
        yr,
        mo
      );
      setDriveImagesPath(inspection.displayPath);

      if (!inspection.exists || !inspection.folderId) {
        setDriveImages([]);
        if (inspection.missingLevel) {
          setDriveMissingInfo({
            level: inspection.missingLevel,
            folders: inspection.availableSubfolders || [],
          });
        }
        return;
      }

      const imgs = await listImagesInFolder(token, inspection.folderId);
      setDriveImages(imgs);
      setDriveNeedsConsent(false);
    } catch (err: any) {
      if (err instanceof DriveApiDisabledError) {
        setDriveEnableApiUrl(err.enableUrl);
      } else if (err instanceof DriveAuthExpiredError) {
        clearGoogleAccessToken();
        if (err.needsConsent) {
          setDriveNeedsConsent(true);
        }
      }
      setDriveError(err?.message || 'Erro ao buscar prints na pasta do Google Drive.');
    } finally {
      isFetchingDriveRef.current = false;
      setIsListingDriveImages(false);
    }
  };

  const handleOpenSpecificDriveFolder = async (folder: DriveFileItem) => {
    if (!googleAccessToken || !driveMissingInfo) return;

    if (driveMissingInfo.level === 'card') {
      setDriveCardFolderInput(folder.name);
      if (onUpdateGoogleDriveConfig) {
        await onUpdateGoogleDriveConfig({
          rootFolderUrl: effectiveDriveUrl,
          cardFolderNames: {
            ...(googleDriveConfig?.cardFolderNames || {}),
            [card.id]: folder.name,
          },
        });
      }
      await fetchDrivePrints(googleAccessToken, driveYear, driveMonth, effectiveDriveUrl, folder.name);
      return;
    }

    if (driveMissingInfo.level === 'year') {
      const parsedYear = parseInt(folder.name.replace(/\D/g, ''), 10);
      if (!isNaN(parsedYear) && parsedYear >= 2020 && parsedYear <= 2035) {
        setDriveYear(parsedYear);
        await fetchDrivePrints(googleAccessToken, parsedYear, driveMonth);
        return;
      }
    }

    // Direct open month folder (or non-numeric folder)
    if (isFetchingDriveRef.current) return;
    isFetchingDriveRef.current = true;
    setIsListingDriveImages(true);
    setDriveError('');
    try {
      const imgs = await listImagesInFolder(googleAccessToken, folder.id);
      setDriveImages(imgs);
      setDriveImagesPath(`${effectiveCardFolderLabel} / ${driveYear} / ${folder.name}`);
      setDriveMissingInfo(null);
    } catch (err: any) {
      if (err instanceof DriveAuthExpiredError) {
        clearGoogleAccessToken();
        if (err.needsConsent) setDriveNeedsConsent(true);
      }
      setDriveError(err?.message || 'Erro ao listar imagens da pasta selecionada.');
    } finally {
      isFetchingDriveRef.current = false;
      setIsListingDriveImages(false);
    }
  };

  const handleConnectDriveAndList = async () => {
    setDriveError('');
    try {
      const token = await connectGoogleDrive(driveNeedsConsent);
      if (token) {
        setDriveNeedsConsent(false);
        await fetchDrivePrints(token, driveYear, driveMonth);
      }
    } catch (err: any) {
      if (err?.code === 'auth/popup-closed-by-user') {
        setDriveError('Conexão cancelada antes de concluir. Tente clicar em "Buscar Prints" novamente.');
      } else if (err?.code === 'auth/popup-blocked') {
        setDriveError('O navegador bloqueou a janela do Google. Permita pop-ups para este site e tente novamente.');
      } else if (err?.code === 'auth/unauthorized-domain') {
        setDriveError('Domínio não autorizado no login Google. Abra o app pelo link principal ou adicione o domínio no Firebase.');
      } else {
        setDriveError(err?.message || 'Não foi possível conectar ao Google Drive.');
      }
    }
  };

  const handleSearchPrintsClick = async () => {
    if (!googleAccessToken) {
      await handleConnectDriveAndList();
      return;
    }
    await fetchDrivePrints();
  };

  const handleReadDriveImage = async (item: DriveFileItem) => {
    if (!googleAccessToken) {
      setDriveError('Sua sessão do Drive expirou. Clique em "Buscar Prints" para conectar novamente.');
      return;
    }
    setDownloadingDriveId(item.id);
    setDriveError('');
    try {
      const blob = await downloadDriveFileAsBlob(googleAccessToken, item.id);
      const file = new File([blob], item.name, { type: item.mimeType || 'image/jpeg' });
      setShowDrivePicker(false);
      await handleImageFile(file);
    } catch (err: any) {
      if (err instanceof DriveAuthExpiredError) {
        clearGoogleAccessToken();
        if (err.needsConsent) setDriveNeedsConsent(true);
      }
      setDriveError(err?.message || 'Não foi possível baixar o print do Drive.');
    } finally {
      setDownloadingDriveId(null);
    }
  };

  const handleSaveDriveFolderSettings = async () => {
    setDriveError('');
    const parsedId = extractDriveFolderId(driveFolderUrlInput);
    if (!parsedId) {
      setDriveError('Link do Google Drive inválido. Cole o endereço completo da pasta.');
      return;
    }
    const cleanUrl = driveFolderUrlInput.trim();
    const cleanCardFolder = driveCardFolderInput.trim() || card.name;
    if (onUpdateGoogleDriveConfig) {
      await onUpdateGoogleDriveConfig({
        rootFolderUrl: cleanUrl,
        cardFolderNames: {
          ...(googleDriveConfig?.cardFolderNames || {}),
          [card.id]: cleanCardFolder,
        },
      });
    }
    setDriveSettingsSaved(true);
    setDriveImages(null);
    setDriveMissingInfo(null);
    setTimeout(() => setDriveSettingsSaved(false), 2500);
    if (googleAccessToken) {
      await fetchDrivePrints(googleAccessToken, driveYear, driveMonth, cleanUrl, cleanCardFolder);
    }
  };

  // Auto-load Drive prints when opening the picker if already connected
  useEffect(() => {
    if (
      isOpen &&
      showDrivePicker &&
      googleAccessToken &&
      driveImages === null &&
      !isFetchingDriveRef.current &&
      !driveError
    ) {
      fetchDrivePrints(googleAccessToken, driveYear, driveMonth);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, showDrivePicker]);

  // Auto-scan screenshot when imported from Google Drive folder
  useEffect(() => {
    if (isOpen && initialImageFile) {
      const timer = setTimeout(() => {
        handleImageFile(initialImageFile);
      }, 80);
      return () => clearTimeout(timer);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialImageFile]);

  // Safe installment count and current installment
  const count = Math.max(1, Math.min(48, installmentCount));
  const currentInst = Math.max(1, Math.min(count, currentInstallment));

  // Numeric amount calculation
  const parsedEnteredAmount = useMemo(() => {
    const clean = amountStr.replace(/[^\d.,]/g, '').replace(',', '.');
    const val = parseFloat(clean);
    return isNaN(val) ? 0 : val;
  }, [amountStr]);

  // Se o valor digitado é da parcela ou o total:
  const { unitInstallmentAmount, computedTotalAmount } = useMemo(() => {
    if (parsedEnteredAmount <= 0) {
      return { unitInstallmentAmount: 0, computedTotalAmount: 0 };
    }
    if (count === 1) {
      return { unitInstallmentAmount: parsedEnteredAmount, computedTotalAmount: parsedEnteredAmount };
    }
    if (amountType === 'installment') {
      // O valor digitado é o da parcela mensal (ex: R$ 56,33)
      return {
        unitInstallmentAmount: parsedEnteredAmount,
        computedTotalAmount: Number((parsedEnteredAmount * count).toFixed(2)),
      };
    } else {
      // O valor digitado é o total da compra
      return {
        unitInstallmentAmount: Number((parsedEnteredAmount / count).toFixed(2)),
        computedTotalAmount: parsedEnteredAmount,
      };
    }
  }, [parsedEnteredAmount, count, amountType]);

  // Installments preview across subsequent months - a partir da parcela atual até a última
  const installmentsPreview = useMemo(() => {
    if (unitInstallmentAmount <= 0) return [];

    const previewList = [];
    const dueDay = parseInt(card.dueDate, 10) || 10;

    for (let c = currentInst; c <= count; c++) {
      const monthOffset = c - currentInst;
      const monthTotal = startMonth + monthOffset;
      const targetYear = startYear + Math.floor(monthTotal / 12);
      const targetMonthIndex = monthTotal % 12;
      const targetDate = buildClampedDate(targetYear, targetMonthIndex, dueDay);

      previewList.push({
        installmentNum: c,
        totalInstallments: count,
        monthName: MONTH_NAMES[targetMonthIndex],
        year: targetYear,
        amount: unitInstallmentAmount,
        billingDate: targetDate,
      });
    }

    return previewList;
  }, [unitInstallmentAmount, count, currentInst, startMonth, startYear, card.dueDate]);

  // Client-side image compressor & reader: redimensiona e comprime em JPEG
  // Garante que o arquivo enviado tenha entre 60KB e 200KB, permitindo upload quase instantâneo mesmo no 3G/4G fora do Google Cloud
  const processImageFile = async (file: File, aggressive = false): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const result = e.target?.result as string;
        if (!result) {
          return reject(new Error('Não foi possível ler o arquivo da imagem.'));
        }

        const img = new Image();
        img.onload = () => {
          try {
            // Em modo padrão: máx 1050px, qualidade 0.72 (~120KB)
            // Em modo agressivo (retry): máx 800px, qualidade 0.60 (~60KB)
            const MAX_DIM = aggressive ? 800 : 1050;
            const QUALITY = aggressive ? 0.60 : 0.72;

            let { width, height } = img;
            if (width > MAX_DIM || height > MAX_DIM) {
              if (width > height) {
                height = Math.round((height * MAX_DIM) / width);
                width = MAX_DIM;
              } else {
                width = Math.round((width * MAX_DIM) / height);
                height = MAX_DIM;
              }
            }

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d', { willReadFrequently: false });
            if (ctx) {
              // Fundo branco no caso de transparência PNG/WebP convertida para JPEG
              ctx.fillStyle = '#FFFFFF';
              ctx.fillRect(0, 0, width, height);
              ctx.drawImage(img, 0, 0, width, height);

              let dataUrl = canvas.toDataURL('image/jpeg', QUALITY);

              // Se por algum motivo ainda ficou > 450KB, faz uma segunda redução para garantir payload leve
              if (dataUrl.length > 450000) {
                const secondCanvas = document.createElement('canvas');
                const secondWidth = Math.round(width * 0.75);
                const secondHeight = Math.round(height * 0.75);
                secondCanvas.width = secondWidth;
                secondCanvas.height = secondHeight;
                const secondCtx = secondCanvas.getContext('2d');
                if (secondCtx) {
                  secondCtx.fillStyle = '#FFFFFF';
                  secondCtx.fillRect(0, 0, secondWidth, secondHeight);
                  secondCtx.drawImage(canvas, 0, 0, secondWidth, secondHeight);
                  dataUrl = secondCanvas.toDataURL('image/jpeg', 0.62);
                }
              }

              resolve(dataUrl);
            } else {
              resolve(result);
            }
          } catch (canvasErr) {
            console.warn('Canvas resize falhou, usando imagem original:', canvasErr);
            resolve(result);
          }
        };

        img.onerror = () => {
          // Se falhou ao abrir como Image (ex: HEIC do iPhone ou formato não suportado diretamente)
          resolve(result);
        };

        img.src = result;
      };

      reader.onerror = () => reject(new Error('Erro ao ler o arquivo selecionado.'));
      reader.readAsDataURL(file);
    });
  };

  // Upload and analyze screenshot with Gemini
  const handleImageFile = async (file: File, isRetry = false) => {
    if (!file.type.startsWith('image/')) {
      setScanError('Por favor, selecione um arquivo de imagem válido (JPEG, PNG, WebP).');
      return;
    }

    lastSelectedFileRef.current = file;
    setIsScanning(true);
    setScanStep(isRetry ? 'Recomprimindo em modo super leve...' : 'Otimizando imagem para envio rápido...');
    setScanError('');
    setScanSuccessMsg('');
    setErrorMsg('');

    // Timeout de 55 segundos para permitir redes móveis e conexões residenciais com margem segura
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 55000);

    try {
      // Garante presença do cookie de autenticação do ambiente Cloud Run em abas ou navegadores externos
      try {
        if (typeof document !== 'undefined' && window.location.hostname.includes('run.app')) {
          document.cookie = `__SECURE-aistudio_auth_flow_may_set_cookies=true; Path=/; Secure; SameSite=None; Partitioned; Max-Age=3600;`;
        }
      } catch {
        // Ignora restrições estritas de storage do navegador
      }

      const base64Image = await processImageFile(file, isRetry);

      setScanStep('Enviando para o servidor seguro...');

      const response = await fetch('/api/scan-card-invoice', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          image: base64Image,
          mimeType: 'image/jpeg',
          defaultYear: startYear || 2026,
        }),
        signal: controller.signal,
      });

      setScanStep('IA Gemini identificando compras no extrato...');

      clearTimeout(timeoutId);

      if (response.redirected && (response.url.includes('__cookie_check') || response.url.includes('auth-bridge') || response.url.includes('ServiceLogin'))) {
        throw new Error('Acesso externo requer validação de cookies da Google Cloud. Abra o app no navegador onde sua conta Google está ativa ou publique a versão final pelo botão "Share".');
      }

      const rawText = await response.text();
      let data: any = null;

      try {
        data = JSON.parse(rawText);
      } catch {
        // Trata respostas HTML ou texto de proxies/Cloud Run/Vercel (ex: 404, 502, 504, 413, cookie check)
        if (rawText.trim().startsWith('<') || (response.headers.get('content-type') || '').includes('text/html')) {
          if (rawText.includes('404') || response.status === 404) {
            if (typeof window !== 'undefined' && window.location.hostname.includes('vercel.app')) {
              throw new Error('A rota /api/scan-card-invoice retornou 404 na Vercel. Atualize o deploy na Vercel com os novos arquivos (api/scan-card-invoice.ts e vercel.json) e adicione GEMINI_API_KEY no painel da Vercel.');
            }
            throw new Error('Servidor da API não encontrado (404). Verifique se o servidor de inteligência artificial está em execução.');
          }
          if (rawText.includes('cookie') || rawText.includes('Action required') || response.status === 302) {
            throw new Error('O navegador bloqueou os cookies de segurança da Google Cloud nesta sessão. Clique em "Tentar Novamente" ou acesse pela URL oficial compartilhada.');
          }
          if (response.status === 504 || response.status === 408) {
            throw new Error('O processamento demorou mais que o esperado pelo servidor. Clique em "Tentar Novamente" para enviar em formato otimizado.');
          }
        }
        if (response.status === 404) {
          if (typeof window !== 'undefined' && window.location.hostname.includes('vercel.app')) {
            throw new Error('A rota /api/scan-card-invoice retornou 404 na Vercel. Atualize o deploy na Vercel com os novos arquivos (api/scan-card-invoice.ts e vercel.json) e adicione GEMINI_API_KEY no painel da Vercel.');
          }
          throw new Error('Servidor da API não encontrado (404).');
        }
        if (response.status === 413) {
          throw new Error('A imagem é muito grande. Recorte apenas a lista de compras e tente novamente.');
        }
        if (
          rawText.toLowerCase().includes('timeout') ||
          rawText.toLowerCase().includes('gateway')
        ) {
          throw new Error('A conexão com o servidor oscilou ou expirou. Por favor, clique em "Tentar Novamente" para enviar em modo ultra-rápido.');
        }
        throw new Error(`Erro na comunicação com o servidor (${response.status || 'sem resposta'}). Por favor, clique em "Tentar Novamente".`);
      }

      if (!response.ok || !data.success) {
        const errorText =
          typeof data?.error === 'object'
            ? data.error.message || JSON.stringify(data.error)
            : data?.error || 'Falha ao ler os dados do print.';
        throw new Error(errorText);
      }

      const purchases = data.purchases || [];

      if (purchases.length === 0) {
        setScanError('Nenhuma compra foi encontrada na imagem. Você pode preencher manualmente abaixo.');
        return;
      }

      if (purchases.length === 1) {
        // Apenas 1 compra: preenche direto o formulário
        const single = purchases[0];
        setName(single.name);
        setAmountStr(single.amount.toFixed(2).replace('.', ','));
        setAmountType('installment');
        setInstallmentCount(single.installmentCount || 1);
        setCurrentInstallment(single.currentInstallment || 1);
        if (single.date) {
          handlePurchaseDateChange(single.date);
        }
        if (single.category) {
          setCategory(normalizeCategoryTag(single.category));
        }
        if (single.notes) {
          setNotes(single.notes);
        }
        const instStatusMsg =
          (single.installmentCount || 1) > 1
            ? (single.currentInstallment || 1) === (single.installmentCount || 1)
              ? `Última parcela (${single.currentInstallment}/${single.installmentCount}) de R$ ${single.amount.toFixed(2).replace('.', ',')} identificada!`
              : `Parcela ${single.currentInstallment || 1}/${single.installmentCount} de R$ ${single.amount.toFixed(2).replace('.', ',')} identificada!`
            : `Valor de R$ ${single.amount.toFixed(2).replace('.', ',')} identificado!`;
        setScanSuccessMsg(`Compra "${single.name}" lida com sucesso! ${instStatusMsg}`);
        setScannedItems(null);
      } else {
        // Múltiplas compras encontradas: detecta duplicidades automaticamente e já desmarca itens repetidos
        const baseItems = purchases.map((p: any, idx: number) => ({
          id: `scan-${idx}-${Date.now()}`,
          name: p.name,
          amount: p.amount,
          date: p.date || todayStr,
          installmentCount: p.installmentCount || 1,
          currentInstallment: p.currentInstallment || 1,
          category: normalizeCategoryTag(p.category),
          notes: p.notes || '',
        }));

        const dupMatches = detectBatchDuplicates(
          baseItems.map((it) => ({
            name: it.name,
            amount: it.amount,
            date: it.date,
            installmentCount: it.installmentCount,
            currentInstallment: it.currentInstallment,
          })),
          existingPurchases,
          card.id,
          card.closingDay || 1
        );

        const items: ScannedItem[] = baseItems.map((it, idx) => ({
          ...it,
          duplicateMatch: dupMatches[idx],
          selected: !dupMatches[idx],
        }));

        const dupCount = items.filter((i) => i.duplicateMatch).length;
        setScannedItems(items);
        setScanSuccessMsg(
          dupCount > 0
            ? `Identificadas ${items.length} compras no print (${dupCount} já ${
                dupCount === 1 ? 'cadastrada foi desmarcada' : 'cadastradas foram desmarcadas'
              } automaticamente).`
            : `Identificadas ${items.length} compras no print! Selecione quais deseja adicionar.`
        );
      }
    } catch (err: any) {
      clearTimeout(timeoutId);
      console.error('Erro ao ler print:', err);
      if (err.name === 'AbortError') {
        setScanError('O envio demorou mais do que o limite da rede e foi cancelado. Clique em "Tentar Novamente" para enviar em formato reduzido.');
      } else {
        setScanError(err.message || 'Erro de comunicação ao ler imagem. Tente novamente.');
      }
    } finally {
      clearTimeout(timeoutId);
      setIsScanning(false);
      setScanStep('');
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  // Toggle selection in multi-item list
  const toggleItemSelection = (id: string) => {
    if (!scannedItems) return;
    setScannedItems((prev) =>
      prev ? prev.map((item) => (item.id === id ? { ...item, selected: !item.selected } : item)) : null
    );
  };

  // Toggle selection (smart: offers selecting only new non-duplicate items when duplicates exist)
  const toggleAllSelection = () => {
    if (!scannedItems) return;
    const hasDuplicates = scannedItems.some((item) => item.duplicateMatch);
    const hasNewItems = scannedItems.some((item) => !item.duplicateMatch);
    const allSelected = scannedItems.every((item) => item.selected);
    const onlyNewSelected =
      hasDuplicates &&
      hasNewItems &&
      scannedItems.every((item) => item.selected === !item.duplicateMatch);

    if (allSelected) {
      setScannedItems((prev) => (prev ? prev.map((item) => ({ ...item, selected: false })) : null));
    } else if (hasDuplicates && hasNewItems && !onlyNewSelected) {
      setScannedItems((prev) =>
        prev ? prev.map((item) => ({ ...item, selected: !item.duplicateMatch })) : null
      );
    } else {
      setScannedItems((prev) => (prev ? prev.map((item) => ({ ...item, selected: true })) : null));
    }
  };

  // Live duplicate check for manual form / single-item OCR scan
  const manualDuplicateMatch = useMemo(() => {
    if (!isOpen || !name.trim() || unitInstallmentAmount <= 0 || existingPurchases.length === 0) {
      return null;
    }
    return findDuplicateCardPurchase(
      {
        name: name.trim(),
        amount: unitInstallmentAmount,
        date: purchaseDate || todayStr,
        installmentCount: count,
        currentInstallment: currentInst,
        billingYear: startYear,
        billingMonth: startMonth,
      },
      existingPurchases,
      card.id,
      card.closingDay || 1
    );
  }, [
    isOpen,
    name,
    unitInstallmentAmount,
    purchaseDate,
    todayStr,
    count,
    currentInst,
    startYear,
    startMonth,
    existingPurchases,
    card.id,
    card.closingDay,
  ]);

  // Atualizar categoria de um item escaneado
  const updateScannedItemCategory = (id: string, nextCategory: string) => {
    setScannedItems((prev) =>
      prev ? prev.map((item) => (item.id === id ? { ...item, category: nextCategory } : item)) : null
    );
  };

  // Preencher formulário com um dos itens da lista
  const handleSelectSingleFromList = (item: ScannedItem) => {
    setName(item.name);
    setAmountStr(item.amount.toFixed(2).replace('.', ','));
    setAmountType('installment');
    setInstallmentCount(item.installmentCount || 1);
    setCurrentInstallment(item.currentInstallment || 1);
    if (item.date) {
      handlePurchaseDateChange(item.date);
    }
    setCategory(normalizeCategoryTag(item.category));
    if (item.notes) {
      setNotes(item.notes);
    }
    setScannedItems(null);
    setScanSuccessMsg(`Compra "${item.name}" carregada no formulário para ajuste.`);
  };

  // Adicionar todas as compras selecionadas de uma só vez
  const handleAddSelectedPurchases = () => {
    if (!scannedItems) return;
    const selected = scannedItems.filter((i) => i.selected);
    if (selected.length === 0) {
      setScanError('Selecione pelo menos uma compra para adicionar.');
      return;
    }

    const dueDay = parseInt(card.dueDate, 10) || 10;

    selected.forEach((item) => {
      const { billingYear, billingMonth } = calculateBillingCycle(item.date, card.closingDay || 1);
      const initialBillingDate = buildClampedDate(billingYear, billingMonth, dueDay);
      const totalCount = Math.max(1, item.installmentCount || 1);
      const currentInst = Math.max(1, Math.min(totalCount, item.currentInstallment || 1));
      const instAmount = item.amount;
      const totalAmt = Number((instAmount * totalCount).toFixed(2));

      onAddPurchase({
        cardId: card.id,
        name: item.name,
        totalAmount: totalAmt,
        installmentCount: totalCount,
        currentInstallment: currentInst,
        installmentAmount: instAmount,
        purchaseDate: item.date,
        startBillingDate: initialBillingDate,
        category: item.category || 'Cartão de crédito',
        notes: item.notes || '',
      });
    });

    onClose();
  };

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();

    if (!name.trim()) {
      setErrorMsg('Informe o nome da compra');
      return;
    }

    if (unitInstallmentAmount <= 0) {
      setErrorMsg('Informe um valor maior que zero');
      return;
    }

    const dueDay = parseInt(card.dueDate, 10) || 10;
    const initialBillingDate = buildClampedDate(startYear, startMonth, dueDay);

    onAddPurchase({
      cardId: card.id,
      name: name.trim(),
      totalAmount: computedTotalAmount,
      installmentCount: count,
      currentInstallment: currentInst,
      installmentAmount: unitInstallmentAmount,
      purchaseDate: purchaseDate || todayStr,
      startBillingDate: initialBillingDate,
      category: category || 'Cartão de crédito',
      notes: notes.trim(),
    });

    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm overflow-y-auto animate-fadeIn">
      <div
        id="modal-adicionar-compras-cartao"
        className="w-full max-w-xl bg-[#0f0f13] border border-zinc-800 rounded-2xl shadow-2xl p-6 text-white my-8 relative"
      >
        {/* Input oculto para upload de foto/print */}
        <input
          type="file"
          ref={fileInputRef}
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files[0]) {
              handleImageFile(e.target.files[0]);
            }
          }}
        />

        {/* Header */}
        <div className="flex items-center justify-between pb-4 border-b border-zinc-800">
          <div className="flex items-center gap-3">
            <div
              className="w-10 h-10 rounded-xl flex items-center justify-center text-white shadow-md"
              style={{ backgroundColor: card.color || '#00ff7f' }}
            >
              <ShoppingBag className="w-5 h-5 text-black" />
            </div>
            <div>
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                Adicionar Compras
              </h3>
              <p className="text-xs text-zinc-400">
                Lançamento no cartão:{' '}
                <span className="font-semibold text-white">{card.name}</span> • Fechamento dia{' '}
                <strong className="text-zinc-200">{card.closingDay || 1}</strong> • Vencimento dia{' '}
                <strong className="text-zinc-200">{card.dueDay || card.dueDate || 10}</strong>
              </p>
            </div>
          </div>

          <button
            id="btn-close-adicionar-compras"
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg bg-zinc-900 text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* OCR / Image Upload Box */}
        <div className="mt-4">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              if (e.dataTransfer.files && e.dataTransfer.files[0]) {
                handleImageFile(e.dataTransfer.files[0]);
              }
            }}
            className={`p-3.5 rounded-2xl border transition-all ${
              isDragging
                ? 'border-[#00ff7f] bg-[#00ff7f]/10'
                : 'border-zinc-800 bg-[#14141a] hover:border-zinc-700'
            }`}
          >
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-3 text-left">
                <div className="w-10 h-10 rounded-xl bg-[#00ff7f]/15 border border-[#00ff7f]/30 flex items-center justify-center text-[#00ff7f] shrink-0">
                  {isScanning ? (
                    <Loader2 className="w-5 h-5 animate-spin" />
                  ) : (
                    <Sparkles className="w-5 h-5" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-white">
                      Importar por Print do Cartão
                    </span>
                    <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-[#00ff7f]/20 text-[#00ff7f] uppercase">
                      IA Gemini
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-400">
                    Envie do dispositivo ou pegue direto da sua pasta do Google Drive. O sistema extrai nome, valor, data e parcelas.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <button
                  id="btn-upload-print-cartao"
                  type="button"
                  disabled={isScanning}
                  onClick={() => fileInputRef.current?.click()}
                  className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-white text-xs font-bold transition-all shadow hover:border-[#00ff7f]/50 disabled:opacity-50 cursor-pointer"
                >
                  {isScanning ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin text-[#00ff7f]" />
                      <span>Lendo print...</span>
                    </>
                  ) : (
                    <>
                      <Camera className="w-4 h-4 text-[#00ff7f]" />
                      <span>Enviar Foto / Print</span>
                    </>
                  )}
                </button>

                <button
                  id="btn-pegar-print-drive"
                  type="button"
                  disabled={isScanning}
                  onClick={() => {
                    setShowDrivePicker((prev) => !prev);
                    setDriveError('');
                  }}
                  className={`flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border text-xs font-bold transition-all shadow disabled:opacity-50 cursor-pointer ${
                    showDrivePicker
                      ? 'bg-[#00ff7f]/15 border-[#00ff7f] text-[#00ff7f]'
                      : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-white hover:border-[#00ff7f]/50'
                  }`}
                >
                  <HardDrive className="w-4 h-4 text-[#00ff7f]" />
                  <span>{showDrivePicker ? 'Ocultar Google Drive' : 'Pegar do Google Drive'}</span>
                </button>
              </div>
            </div>

            {/* Inline Google Drive Print Picker */}
            {showDrivePicker && !isScanning && (
              <div className="mt-3 pt-3 border-t border-zinc-800 space-y-3 animate-fadeIn">
                {/* Connection & Folder bar */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-2.5 rounded-xl bg-[#0d0d12] border border-zinc-800">
                  <div className="min-w-0">
                    <p className="text-[11px] font-bold text-white truncate">
                      {googleAccessToken
                        ? `Drive conectado${user?.email ? ` • ${user.email}` : ''}`
                        : 'Conecte sua conta Google para buscar os prints'}
                    </p>
                    <p className="text-[10px] text-zinc-400 font-mono truncate">
                      {effectiveCardFolderLabel} / {driveYear} / {MONTH_NAMES[driveMonth]}
                    </p>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                    {effectiveDriveFolderId && (
                      <a
                        href={getSafeDriveFolderUrl(effectiveDriveFolderId)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700/70 text-[11px] text-zinc-200 font-semibold flex items-center gap-1 transition-colors"
                        title="Abrir pasta no Google Drive"
                      >
                        <FolderOpen className="w-3 h-3 text-[#00ff7f]" />
                        <span>Abrir Pasta</span>
                        <ExternalLink className="w-2.5 h-2.5 text-zinc-400" />
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowDriveSettings((v) => !v)}
                      className={`p-1.5 rounded-lg border transition-colors cursor-pointer ${
                        showDriveSettings
                          ? 'bg-[#00ff7f]/15 border-[#00ff7f] text-[#00ff7f]'
                          : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-700/70 text-zinc-400 hover:text-white'
                      }`}
                      title="Configurar link ou nome da pasta"
                      aria-label="Configurar pasta do Google Drive"
                    >
                      <Settings className="w-3.5 h-3.5" />
                    </button>
                    {!googleAccessToken && (
                      <GoogleSignInDriveButton
                        onClick={handleConnectDriveAndList}
                        loading={isConnectingDrive}
                        label="Conectar Google"
                        compact
                      />
                    )}
                  </div>
                </div>

                {/* Optional Folder Link & Card Folder Name Settings */}
                {showDriveSettings && (
                  <div className="p-3 rounded-xl bg-[#0d0d12] border border-zinc-800 space-y-2.5">
                    <div>
                      <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-400 mb-1">
                        Link da pasta no Google Drive
                      </label>
                      <input
                        type="url"
                        value={driveFolderUrlInput}
                        onChange={(e) => setDriveFolderUrlInput(e.target.value)}
                        placeholder={DEFAULT_GOOGLE_DRIVE_FOLDER_URL}
                        className="w-full bg-[#16161d] border border-zinc-700 rounded-lg px-2.5 py-1.5 text-[11px] text-white font-mono focus:outline-none focus:border-[#00ff7f]"
                      />
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2 sm:items-end">
                      <div className="flex-1">
                        <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-400 mb-1">
                          Subpasta deste cartão
                        </label>
                        <input
                          type="text"
                          value={driveCardFolderInput}
                          onChange={(e) => setDriveCardFolderInput(e.target.value)}
                          placeholder={card.name}
                          className="w-full bg-[#16161d] border border-zinc-700 rounded-lg px-2.5 py-1.5 text-[11px] text-white focus:outline-none focus:border-[#00ff7f]"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={handleSaveDriveFolderSettings}
                        className="px-3 py-1.5 rounded-lg bg-[#00ff7f] hover:bg-[#10ef80] text-black text-[11px] font-extrabold uppercase tracking-wider cursor-pointer shrink-0"
                      >
                        {driveSettingsSaved ? 'Salvo!' : 'Salvar'}
                      </button>
                    </div>
                  </div>
                )}

                {/* Month / Year selector & search */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  <select
                    aria-label="Mês da pasta no Google Drive"
                    value={driveMonth}
                    onChange={(e) => {
                      const nextMo = Number(e.target.value);
                      setDriveMonth(nextMo);
                      setDriveImages(null);
                      if (googleAccessToken) {
                        fetchDrivePrints(googleAccessToken, driveYear, nextMo);
                      }
                    }}
                    className="bg-[#0d0d12] border border-zinc-700 rounded-xl px-2.5 py-2 text-xs text-white focus:outline-none focus:border-[#00ff7f]"
                  >
                    {MONTH_NAMES.map((m, idx) => (
                      <option key={m} value={idx}>
                        {String(idx + 1).padStart(2, '0')} - {m}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="Ano da pasta no Google Drive"
                    value={driveYear}
                    onChange={(e) => {
                      const nextYr = Number(e.target.value);
                      setDriveYear(nextYr);
                      setDriveImages(null);
                      if (googleAccessToken) {
                        fetchDrivePrints(googleAccessToken, nextYr, driveMonth);
                      }
                    }}
                    className="bg-[#0d0d12] border border-zinc-700 rounded-xl px-2.5 py-2 text-xs text-white focus:outline-none focus:border-[#00ff7f]"
                  >
                    {YEARS_UP_TO_2030.map((y) => (
                      <option key={y} value={y}>
                        {y}
                      </option>
                    ))}
                  </select>

                  <button
                    id="btn-buscar-prints-drive"
                    type="button"
                    disabled={isListingDriveImages || isConnectingDrive}
                    onClick={handleSearchPrintsClick}
                    className="col-span-2 sm:col-span-1 px-3 py-2 rounded-xl bg-[#00ff7f] hover:bg-[#10ef80] text-black text-xs font-extrabold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {isListingDriveImages || isConnectingDrive ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {isConnectingDrive
                        ? 'Conectando...'
                        : isListingDriveImages
                        ? 'Buscando...'
                        : 'Buscar Prints'}
                    </span>
                  </button>
                </div>

                {driveError && (
                  <div className="p-2.5 rounded-xl bg-rose-950/50 border border-rose-500/40 text-[11px] text-rose-200 space-y-2">
                    <div className="flex items-start gap-2">
                      <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                      <span className="leading-relaxed">{driveError}</span>
                    </div>
                    {driveEnableApiUrl && (
                      <div className="pl-5">
                        <a
                          href={driveEnableApiUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#00ff7f] hover:bg-[#10ef80] text-black text-[11px] font-extrabold transition-colors"
                        >
                          <span>Ativar Google Drive API</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>
                    )}
                  </div>
                )}

                {driveImages !== null && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[10px] text-zinc-400">
                      <span className="font-mono truncate">
                        {driveImagesPath} ({driveImages.length}{' '}
                        {driveImages.length === 1 ? 'imagem' : 'imagens'})
                      </span>
                      {(driveYear !== currentCal.year || driveMonth !== currentCal.month) && (
                        <button
                          type="button"
                          onClick={() => {
                            setDriveYear(currentCal.year);
                            setDriveMonth(currentCal.month);
                            if (googleAccessToken) {
                              fetchDrivePrints(googleAccessToken, currentCal.year, currentCal.month);
                            }
                          }}
                          className="text-[#00ff7f] hover:underline font-semibold shrink-0 ml-2 cursor-pointer"
                        >
                          Mês atual
                        </button>
                      )}
                    </div>

                    {driveImages.length === 0 ? (
                      <div className="p-4 rounded-xl bg-[#0d0d12] border border-zinc-800 text-center space-y-2.5">
                        <p className="text-[11px] text-zinc-400">
                          {driveMissingInfo?.level === 'card'
                            ? `Subpasta "${effectiveCardFolderLabel}" não encontrada no Drive.`
                            : driveMissingInfo?.level === 'year'
                            ? `Pasta do ano "${driveYear}" não encontrada dentro de "${effectiveCardFolderLabel}".`
                            : driveMissingInfo?.level === 'month'
                            ? `Pasta do mês "${MONTH_NAMES[driveMonth]}" não encontrada em ${driveYear}.`
                            : 'Nenhum print encontrado nessa pasta do Google Drive.'}
                        </p>
                        {driveMissingInfo && driveMissingInfo.folders.length > 0 && (
                          <div className="space-y-1.5">
                            <p className="text-[10px] text-zinc-500">
                              Pastas encontradas no Drive (clique para abrir):
                            </p>
                            <div className="flex flex-wrap items-center justify-center gap-1.5">
                              {driveMissingInfo.folders.map((folder) => (
                                <button
                                  key={folder.id}
                                  type="button"
                                  onClick={() => handleOpenSpecificDriveFolder(folder)}
                                  className="px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-[#00ff7f]/15 border border-zinc-700 hover:border-[#00ff7f] text-[11px] text-zinc-200 hover:text-[#00ff7f] font-medium flex items-center gap-1 transition-colors cursor-pointer"
                                >
                                  <FolderOpen className="w-3 h-3" />
                                  <span>{folder.name}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="divide-y divide-zinc-800 border border-zinc-800 rounded-xl bg-[#0d0d12] max-h-44 overflow-y-auto">
                        {driveImages.map((img) => (
                          <div
                            key={img.id}
                            className="p-2.5 flex items-center justify-between gap-2"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <FileImage className="w-4 h-4 text-[#00ff7f] shrink-0" />
                              <div className="min-w-0">
                                <p className="text-xs font-semibold text-white truncate">
                                  {img.name}
                                </p>
                                {img.modifiedTime && (
                                  <p className="text-[10px] text-zinc-500">
                                    {new Date(img.modifiedTime).toLocaleString('pt-BR')}
                                  </p>
                                )}
                              </div>
                            </div>

                            <button
                              type="button"
                              disabled={downloadingDriveId === img.id}
                              onClick={() => handleReadDriveImage(img)}
                              className="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-[#00ff7f] text-zinc-100 hover:text-black text-[11px] font-bold flex items-center gap-1 transition-colors cursor-pointer shrink-0 disabled:opacity-50"
                            >
                              {downloadingDriveId === img.id ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Download className="w-3 h-3" />
                              )}
                              <span>Ler Print</span>
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Scanning Progress */}
            {isScanning && (
              <div className="mt-3 pt-3 border-t border-zinc-800 flex items-center gap-2 text-xs text-[#00ff7f] animate-pulse">
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-[#00ff7f]" />
                <span>{scanStep || 'Analisando o histórico de compras com IA...'}</span>
              </div>
            )}

            {/* Error Message */}
            {scanError && (
              <div className="mt-3 pt-3 border-t border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-rose-400">
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
                  <span>{scanError}</span>
                </div>
                {lastSelectedFileRef.current && (
                  <button
                    type="button"
                    onClick={() => {
                      if (lastSelectedFileRef.current) {
                        handleImageFile(lastSelectedFileRef.current, true);
                      }
                    }}
                    className="self-start sm:self-auto px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 font-bold text-[11px] border border-rose-500/40 transition-colors shrink-0 flex items-center gap-1.5"
                    title="Tentar novamente com compressão otimizada para conexões lentas"
                  >
                    <span>Tentar Novamente</span>
                  </button>
                )}
              </div>
            )}

            {/* Success Message */}
            {scanSuccessMsg && !scannedItems && (
              <div className="mt-3 pt-3 border-t border-zinc-800 flex items-center gap-2 text-xs text-[#00ff7f]">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{scanSuccessMsg}</span>
              </div>
            )}
          </div>
        </div>

        {/* Multi-item Scanned Results View (se identificou 2 ou mais compras no print) */}
        {scannedItems && scannedItems.length > 0 ? (
          <div className="mt-5 space-y-4 animate-fadeIn">
            <div className="p-4 rounded-2xl bg-[#14141c] border border-zinc-800">
              <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-white">
                    Compras Detectadas no Print ({scannedItems.length})
                  </span>
                  <span className="text-[10px] text-zinc-400">
                    Selecione as que deseja adicionar:
                  </span>
                </div>
                <button
                  type="button"
                  onClick={toggleAllSelection}
                  className="text-xs font-semibold text-[#00ff7f] hover:underline cursor-pointer shrink-0"
                >
                  {scannedItems.every((i) => i.selected)
                    ? 'Desmarcar Todas'
                    : scannedItems.some((i) => i.duplicateMatch) &&
                      scannedItems.some((i) => !i.duplicateMatch) &&
                      !scannedItems.every((i) => i.selected === !i.duplicateMatch)
                    ? 'Marcar Apenas Novas'
                    : 'Marcar Todas'}
                </button>
              </div>

              {/* Duplicate protection notice */}
              {scannedItems.some((i) => i.duplicateMatch) && (() => {
                const dupCount = scannedItems.filter((i) => i.duplicateMatch).length;
                const newCount = scannedItems.length - dupCount;
                return (
                  <div className="mt-3 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200 flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <span>
                      {newCount === 0 ? (
                        <>
                          <strong>Todas as {dupCount} compras</strong> deste print já estão lançadas neste cartão e foram desmarcadas automaticamente. Marque manualmente apenas se alguma for uma compra diferente.
                        </>
                      ) : (
                        <>
                          <strong>
                            {dupCount} {dupCount === 1 ? 'compra já lançada' : 'compras já lançadas'}
                          </strong>{' '}
                          {dupCount === 1 ? 'foi desmarcada' : 'foram desmarcadas'} automaticamente para evitar duplicidade ({newCount}{' '}
                          {newCount === 1 ? 'nova marcada' : 'novas marcadas'}). Você pode remarcar se for uma compra diferente.
                        </>
                      )}
                    </span>
                  </div>
                );
              })()}

              {/* List of Scanned Purchases */}
              <div className="mt-3 max-h-60 overflow-y-auto space-y-2 pr-1 divide-y divide-zinc-800/60">
                {scannedItems.map((item) => (
                  <div
                    key={item.id}
                    className={`pt-2 first:pt-0 flex items-center justify-between gap-3 p-2.5 rounded-xl transition-colors ${
                      item.duplicateMatch && !item.selected
                        ? 'bg-amber-950/20 border border-amber-500/25 opacity-75'
                        : item.duplicateMatch && item.selected
                        ? 'bg-amber-950/35 border border-amber-500/50'
                        : item.selected
                        ? 'bg-zinc-900/90 border border-zinc-800'
                        : 'opacity-60'
                    }`}
                  >
                    <div className="flex items-center gap-3 overflow-hidden">
                      <button
                        type="button"
                        onClick={() => toggleItemSelection(item.id)}
                        className="text-zinc-400 hover:text-white cursor-pointer"
                      >
                        {item.selected ? (
                          <CheckSquare className="w-4 h-4 text-[#00ff7f]" />
                        ) : (
                          <Square className="w-4 h-4 text-zinc-500" />
                        )}
                      </button>

                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-bold text-white truncate">
                            {item.name}
                          </span>
                          {item.duplicateMatch && (
                            <span
                              title={`Correspondência: ${item.duplicateMatch.existingName} (${formatCurrency(item.duplicateMatch.existingAmount)})`}
                              className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[10px] font-bold shrink-0"
                            >
                              {item.duplicateMatch.reason}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-400 mt-0.5">
                          <span>{item.date}</span>
                          {item.installmentCount > 1 ? (
                            <span
                              className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-bold ${
                                item.currentInstallment === item.installmentCount
                                  ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                                  : item.currentInstallment === 1
                                  ? 'bg-blue-500/20 text-blue-400 border border-blue-500/30'
                                  : 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
                              }`}
                            >
                              Parcela {item.currentInstallment}/{item.installmentCount}
                              {item.currentInstallment === item.installmentCount && ' (Última)'}
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 font-mono text-[10px]">
                              À vista
                            </span>
                          )}
                          <select
                            aria-label={`Categoria de ${item.name}`}
                            value={item.category}
                            onChange={(e) => updateScannedItemCategory(item.id, e.target.value)}
                            className="bg-[#16161d] border border-zinc-800 rounded-md px-1.5 py-0.5 text-[10px] text-zinc-300 focus:outline-none focus:border-[#00ff7f]"
                          >
                            <option value="">Sem categoria</option>
                            {item.category &&
                              !(PURCHASE_CATEGORY_TAGS as readonly string[]).includes(item.category) && (
                                <option value={item.category}>{item.category}</option>
                              )}
                            {PURCHASE_CATEGORY_TAGS.map((tag) => (
                              <option key={tag} value={tag}>
                                {tag}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      <div className="text-right">
                        <span className="font-mono-num font-bold text-sm text-white block">
                          {formatCurrency(item.amount)}
                        </span>
                        {item.installmentCount > 1 && (
                          <span className="text-[10px] text-zinc-400 block font-mono">
                            {item.currentInstallment === item.installmentCount
                              ? 'última parcela'
                              : `por mês (${item.installmentCount}x)`}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        title="Preencher formulário com esta compra"
                        onClick={() => handleSelectSingleFromList(item)}
                        className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-[10px] text-zinc-300 font-semibold"
                      >
                        Editar
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              {/* Total of selected items */}
              <div className="mt-3 pt-3 border-t border-zinc-800 flex items-center justify-between text-xs">
                <span className="text-zinc-400">
                  Selecionadas:{' '}
                  <strong className="text-white">
                    {scannedItems.filter((i) => i.selected).length} de {scannedItems.length}
                  </strong>
                </span>
                <span className="text-zinc-300">
                  Total desta Fatura:{' '}
                  <strong className="text-[#00ff7f] font-mono-num text-sm">
                    {formatCurrency(
                      scannedItems
                        .filter((i) => i.selected)
                        .reduce((sum, item) => sum + item.amount, 0)
                    )}
                  </strong>
                </span>
              </div>
            </div>

            {/* Action Buttons for Batch Add */}
            <div className="flex items-center justify-between pt-2 border-t border-zinc-800">
              <button
                type="button"
                onClick={() => setScannedItems(null)}
                className="px-4 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-300 text-xs font-bold transition-colors"
              >
                Voltar ao Formulário Manual
              </button>

              <button
                id="btn-add-selected-scanned"
                type="button"
                disabled={scannedItems.filter((i) => i.selected).length === 0}
                onClick={handleAddSelectedPurchases}
                className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#00ff7f] hover:bg-[#10ef80] text-black text-xs font-black uppercase tracking-wider transition-all shadow-lg shadow-[#00ff7f]/25 hover:scale-[1.02] cursor-pointer disabled:opacity-40 disabled:hover:scale-100 disabled:cursor-not-allowed"
              >
                <CheckCircle2 className="w-4 h-4 stroke-[3]" />
                <span>
                  {(() => {
                    const countSel = scannedItems.filter((i) => i.selected).length;
                    if (countSel === 0) return 'Nenhuma Nova Selecionada';
                    return `Adicionar ${countSel} ${countSel === 1 ? 'Compra' : 'Compras'} ao Cartão`;
                  })()}
                </span>
              </button>
            </div>
          </div>
        ) : (
          /* Form Body Normal */
          <form onSubmit={handleSubmit} className="mt-5 space-y-4">
            {errorMsg && (
              <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-semibold">
                {errorMsg}
              </div>
            )}

            {/* 1. Nome da Compra */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-zinc-300 mb-1.5">
                Nome da Compra <span className="text-[#00ff7f]">*</span>
              </label>
              <input
                id="input-nome-compra"
                type="text"
                required
                placeholder="Ex: Supermercado Mensal, TV 55', Passagens Aéreas"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setErrorMsg('');
                }}
                className="w-full bg-[#16161d] border border-zinc-700 rounded-xl px-4 py-2.5 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-[#00ff7f] focus:ring-1 focus:ring-[#00ff7f]"
              />
            </div>

            {/* 2. Valor & Tipo de Valor */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <label className="block text-xs font-bold uppercase tracking-wider text-zinc-300">
                  {amountType === 'installment' && count > 1
                    ? 'Valor da Parcela Desta Fatura (R$)'
                    : 'Valor (R$)'}{' '}
                  <span className="text-[#00ff7f]">*</span>
                </label>

                {count > 1 && (
                  <div className="flex items-center gap-1 bg-zinc-900 p-0.5 rounded-lg border border-zinc-800 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setAmountType('installment')}
                      className={`px-2 py-0.5 rounded-md font-medium transition-colors ${
                        amountType === 'installment'
                          ? 'bg-[#00ff7f] text-black font-bold'
                          : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      Valor da Parcela (Extrato)
                    </button>
                    <button
                      type="button"
                      onClick={() => setAmountType('total')}
                      className={`px-2 py-0.5 rounded-md font-medium transition-colors ${
                        amountType === 'total'
                          ? 'bg-[#00ff7f] text-black font-bold'
                          : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      Valor Total da Compra
                    </button>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* Input de Valor */}
                <div className="relative">
                  <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-xs font-bold text-zinc-400">
                    R$
                  </span>
                  <input
                    id="input-valor-compra"
                    type="text"
                    inputMode="decimal"
                    required
                    placeholder="0,00"
                    value={amountStr}
                    onChange={(e) => {
                      setAmountStr(e.target.value);
                      setErrorMsg('');
                    }}
                    className="w-full bg-[#16161d] border border-zinc-700 rounded-xl pl-10 pr-4 py-2.5 text-sm font-mono-num text-white placeholder-zinc-500 focus:outline-none focus:border-[#00ff7f] focus:ring-1 focus:ring-[#00ff7f]"
                  />
                </div>

                {/* Total de Parcelas */}
                <div>
                  <select
                    id="select-parcelas-compra"
                    value={installmentCount}
                    onChange={(e) => {
                      const newCount = parseInt(e.target.value, 10);
                      setInstallmentCount(newCount);
                      if (currentInstallment > newCount) {
                        setCurrentInstallment(newCount);
                      }
                    }}
                    className="w-full bg-[#16161d] border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-white focus:outline-none focus:border-[#00ff7f]"
                  >
                    <option value={1}>1x (À vista)</option>
                    {[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 18, 24, 36, 48].map((n) => (
                      <option key={n} value={n}>
                        {n}x (Parcelado em {n} vezes)
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Qual parcela está nesta fatura? (Apenas quando count > 1) */}
              {count > 1 && (
                <div className="p-3 rounded-xl bg-zinc-900/90 border border-zinc-800 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold text-zinc-300">
                      Qual parcela está nesta fatura?
                    </label>
                    <span className="text-[11px] font-mono text-[#00ff7f] font-bold">
                      Parcela {currentInst} de {count}
                    </span>
                  </div>

                  <select
                    id="select-parcela-atual"
                    value={currentInstallment}
                    onChange={(e) => setCurrentInstallment(parseInt(e.target.value, 10))}
                    className="w-full bg-[#16161d] border border-zinc-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-[#00ff7f]"
                  >
                    {Array.from({ length: count }, (_, i) => i + 1).map((num) => (
                      <option key={num} value={num}>
                        {num === 1
                          ? `Parcela 1 de ${count} (1ª parcela agora, restando mais ${count - 1} parcelas)`
                          : num === count
                          ? `Parcela ${count} de ${count} (Última parcela agora, sem cobranças futuras)`
                          : `Parcela ${num} de ${count} (Parcela atual, restando mais ${count - num} parcelas)`}
                      </option>
                    ))}
                  </select>

                  {/* Dynamic Status Callout Badge */}
                  <div
                    className={`p-2.5 rounded-lg text-[11px] flex items-start gap-2 ${
                      currentInst === count
                        ? 'bg-emerald-500/10 border border-emerald-500/25 text-emerald-300'
                        : currentInst === 1
                        ? 'bg-blue-500/10 border border-blue-500/25 text-blue-300'
                        : 'bg-amber-500/10 border border-amber-500/25 text-amber-300'
                    }`}
                  >
                    <Info className="w-4 h-4 shrink-0 mt-0.5" />
                    <div>
                      {currentInst === count ? (
                        <span>
                          <strong>Última Parcela ({count}/{count}):</strong> Será cobrada apenas nesta fatura de{' '}
                          <strong>{MONTH_NAMES[startMonth]}/{startYear}</strong> no valor de{' '}
                          <strong>{formatCurrency(unitInstallmentAmount)}</strong>. Nenhuma parcela futura será gerada nos próximos meses.
                        </span>
                      ) : currentInst === 1 ? (
                        <span>
                          <strong>1ª Parcela (1/{count}):</strong> Será cobrada a parcela 1 ({formatCurrency(unitInstallmentAmount)}) em{' '}
                          <strong>{MONTH_NAMES[startMonth]}/{startYear}</strong>, e o sistema gerará automaticamente as outras{' '}
                          <strong>{count - 1} parcelas</strong> nos meses subsequentes. Total da compra:{' '}
                          <strong>{formatCurrency(computedTotalAmount)}</strong>.
                        </span>
                      ) : (
                        <span>
                          <strong>Parcela em Andamento ({currentInst}/{count}):</strong> Cobrança da parcela {currentInst} ({formatCurrency(unitInstallmentAmount)}) em{' '}
                          <strong>{MONTH_NAMES[startMonth]}/{startYear}</strong>. O sistema gerará apenas as{' '}
                          <strong>{count - currentInst} parcelas restantes</strong> para os meses futuros (as anteriores já foram quitadas).
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* 3. Data da Compra & Mês Inicial da Parcela */}
            <div className="space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {/* Data da Compra */}
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-zinc-300 mb-1.5">
                    Data da Compra
                  </label>
                  <input
                    id="input-data-compra"
                    type="date"
                    required
                    value={purchaseDate}
                    onChange={(e) => handlePurchaseDateChange(e.target.value)}
                    className="w-full bg-[#16161d] border border-zinc-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-[#00ff7f]"
                  />
                </div>

                {/* Mês da Fatura Atual */}
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-zinc-300 mb-1.5">
                    {count > 1 ? `Mês da Parcela ${currentInst}` : 'Mês da Fatura'}
                  </label>
                  <select
                    id="select-mes-primeira-parcela"
                    value={startMonth}
                    onChange={(e) => setStartMonth(parseInt(e.target.value, 10))}
                    className="w-full bg-[#16161d] border border-zinc-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-[#00ff7f]"
                  >
                    {MONTH_NAMES.map((mName, idx) => (
                      <option key={idx} value={idx}>
                        {mName}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Ano da Fatura */}
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-zinc-300 mb-1.5">
                    Ano da Fatura
                  </label>
                  <select
                    id="select-ano-primeira-parcela"
                    value={startYear}
                    onChange={(e) => setStartYear(parseInt(e.target.value, 10))}
                    className="w-full bg-[#16161d] border border-zinc-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-[#00ff7f]"
                  >
                    {YEARS_UP_TO_2030.map((yr) => (
                      <option key={yr} value={yr}>
                        {yr}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Explicação do Ciclo */}
              <div className="flex items-center gap-2 p-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-[11px] text-zinc-400">
                <Info className="w-3.5 h-3.5 text-[#00ff7f] shrink-0" />
                <span>
                  Ciclo do cartão: fechamento dia <strong className="text-white">{card.closingDay || 1}</strong>.
                  Compras realizadas até dia {card.closingDay || 1} entram no mês da compra; após o fechamento, entram na fatura do mês seguinte.
                </span>
              </div>
            </div>

            {/* 4. Visual Preview: Inclusão das Parcelas geradas */}
            {unitInstallmentAmount > 0 && count > 1 && (
              <div className="p-3.5 rounded-xl bg-[#14141a] border border-zinc-800 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-zinc-300 flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-[#00ff7f]" />
                    {currentInst === count
                      ? `Parcela única a ser cobrada nesta fatura (Última):`
                      : `Distribuição das Parcelas a serem Lançadas (${installmentsPreview.length} fatura${installmentsPreview.length > 1 ? 's' : ''}):`}
                  </span>
                  <span className="text-[11px] font-mono font-bold text-[#00ff7f]">
                    {formatCurrency(unitInstallmentAmount)} / mês
                  </span>
                </div>

                <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1 divide-y divide-zinc-800/60">
                  {installmentsPreview.map((item) => (
                    <div
                      key={item.installmentNum}
                      className="flex items-center justify-between text-xs py-1.5 first:pt-0"
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold font-mono ${
                            item.installmentNum === item.totalInstallments
                              ? 'bg-emerald-500/20 text-emerald-400'
                              : 'bg-zinc-800 text-zinc-300'
                          }`}
                        >
                          {item.installmentNum}/{item.totalInstallments}
                          {item.installmentNum === item.totalInstallments && ' (Final)'}
                        </span>
                        <span className="text-zinc-200">
                          {item.monthName} de {item.year}
                        </span>
                      </div>
                      <span className="font-mono font-bold text-white">
                        {formatCurrency(item.amount)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 5. Categoria */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label className="flex items-center gap-1.5 text-xs font-bold text-zinc-100">
                  <Tag className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Categoria</span>
                </label>
                {category && (
                  <button
                    type="button"
                    onClick={() => setCategory('')}
                    className="text-[11px] text-zinc-400 hover:text-white transition-colors cursor-pointer"
                  >
                    Limpar
                  </button>
                )}
              </div>

              <div
                id="input-categoria-compra"
                role="group"
                aria-label="Categoria"
                className="flex flex-wrap gap-2 items-center"
              >
                {allCategoryTags.map((item) => {
                  const isSelected = category === item.name;
                  return (
                    <div
                      key={item.name}
                      className={`group flex items-center rounded-xl text-xs font-medium border transition-all ${
                        isSelected
                          ? 'bg-[#00ff7f]/15 border-[#00ff7f] text-[#00ff7f] font-semibold shadow-sm shadow-[#00ff7f]/15'
                          : 'bg-[#16161d] border-zinc-800 text-zinc-300 hover:border-zinc-600 hover:text-white'
                      }`}
                    >
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => setCategory(isSelected ? '' : item.name)}
                        className="px-3 py-2 cursor-pointer focus:outline-none"
                      >
                        {item.name}
                      </button>
                      {item.isCustom && item.id && onDeleteTag && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteTag(item.id!);
                            if (category === item.name) setCategory('');
                          }}
                          className="pr-2.5 pl-1 py-2 text-zinc-500 hover:text-rose-400 transition-colors cursor-pointer"
                          title={`Excluir tag "${item.name}"`}
                          aria-label={`Excluir tag ${item.name}`}
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  );
                })}

                {/* Add New Tag button / inline input */}
                {!isAddingTag ? (
                  <button
                    type="button"
                    onClick={() => {
                      setIsAddingTag(true);
                      setTagInputError('');
                    }}
                    className="flex items-center gap-1 px-3.5 py-2 rounded-xl text-xs font-bold bg-zinc-900 hover:bg-zinc-800 text-[#00ff7f] border border-zinc-800 hover:border-[#00ff7f]/40 transition-all cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Nova Tag</span>
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5 p-1.5 rounded-xl bg-[#16161d] border border-zinc-700 w-full sm:w-auto">
                    <input
                      type="text"
                      placeholder="Nome da tag..."
                      value={newTagInput}
                      onChange={(e) => {
                        setNewTagInput(e.target.value);
                        setTagInputError('');
                      }}
                      className="bg-transparent text-xs text-white placeholder-zinc-500 px-2 py-1 focus:outline-none w-36"
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleCreateNewTag();
                        } else if (e.key === 'Escape') {
                          setIsAddingTag(false);
                          setNewTagInput('');
                        }
                      }}
                    />
                    <button
                      type="button"
                      onClick={handleCreateNewTag}
                      className="px-2.5 py-1 rounded-lg bg-[#00ff7f] hover:bg-[#10ef80] text-black font-extrabold text-[11px] cursor-pointer"
                    >
                      Criar
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsAddingTag(false);
                        setNewTagInput('');
                        setTagInputError('');
                      }}
                      className="px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-[11px] cursor-pointer"
                    >
                      Cancelar
                    </button>
                  </div>
                )}
              </div>
              {tagInputError && (
                <p className="text-[10px] text-rose-400 font-medium pl-1">{tagInputError}</p>
              )}
            </div>

            {/* Duplicate warning for manual entry / single-item scan */}
            {manualDuplicateMatch && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/35 text-xs text-amber-200 flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div className="leading-relaxed">
                  <strong className="text-amber-300">Possível duplicidade:</strong>{' '}
                  {manualDuplicateMatch.reason} —{' '}
                  <span className="font-semibold text-white">{manualDuplicateMatch.existingName}</span> (
                  {formatCurrency(manualDuplicateMatch.existingAmount)}). Salve apenas se for uma compra diferente.
                </div>
              </div>
            )}

            {/* Action Buttons */}
            <div className="flex items-center justify-end gap-3 pt-4 border-t border-zinc-800">
              <button
                id="btn-cancel-compra"
                type="button"
                onClick={onClose}
                className="px-4 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-300 text-xs font-bold transition-colors cursor-pointer"
              >
                Cancelar
              </button>
              <button
                id="btn-submit-compra"
                type="submit"
                className="flex items-center gap-2 px-6 py-2.5 rounded-xl bg-[#00ff7f] hover:bg-[#10ef80] text-black text-xs font-black uppercase tracking-wider transition-all shadow-lg shadow-[#00ff7f]/25 hover:scale-[1.02] cursor-pointer"
              >
                <CheckCircle2 className="w-4 h-4 stroke-[3]" />
                <span>{manualDuplicateMatch ? 'Adicionar Mesmo Assim' : 'Adicionar Compras'}</span>
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
