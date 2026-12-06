import { useState, useEffect, useRef } from 'react';
import {
  collection,
  onSnapshot,
  doc,
  addDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  getDocs,
  query,
  where,
  setDoc,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { useAuth } from '../context/AuthContext';
import {
  Transaction,
  TagItem,
  CreditCard,
  CardPurchase,
  MarketItem,
  MarketPriceSearchRecord,
  TelegramBotConfig,
  GoogleDriveSyncConfig,
  DEFAULT_GOOGLE_DRIVE_FOLDER_URL,
} from '../types';
import {
  DEFAULT_TAGS,
  INITIAL_TRANSACTIONS,
  INITIAL_CARDS,
  INITIAL_CARD_PURCHASES,
  DEFAULT_MARKET_ITEMS,
  INITIAL_MARKET_SEARCHES,
} from './initialData';
import { buildClampedDate, parseDateMonthYear } from '../utils/formatters';
import { isCardTransaction, getCardInvoiceForMonthYear } from '../utils/creditCardSync';

const LOCAL_STORAGE_KEYS = {
  TRANSACTIONS: 'cabe_no_bolso_transactions_v1',
  TAGS: 'cabe_no_bolso_tags_v1',
  CARDS: 'cabe_no_bolso_cards_v1',
  CARD_PURCHASES: 'cabe_no_bolso_card_purchases_v1',
  MARKET_ITEMS: 'cabe_no_bolso_market_items_v1',
  MARKET_SEARCHES: 'cabe_no_bolso_market_searches_v1',
  TELEGRAM: 'cabe_no_bolso_telegram_v1',
  GOOGLE_DRIVE: 'cabe_no_bolso_google_drive_v1',
};

const DEFAULT_GOOGLE_DRIVE_CONFIG: GoogleDriveSyncConfig = {
  rootFolderUrl: DEFAULT_GOOGLE_DRIVE_FOLDER_URL,
  enabled: false,
  scheduleTime: '23:00',
  alwaysCurrentMonth: true,
  autoCreateMissingFolders: true,
  cardFolderNames: {},
  lastPushByCard: {},
};

export function useFirestoreFinance() {
  const { user } = useAuth();

  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [tags, setTags] = useState<TagItem[]>([]);
  const [cards, setCards] = useState<CreditCard[]>([]);
  const [cardPurchases, setCardPurchases] = useState<CardPurchase[]>([]);
  const [marketItems, setMarketItems] = useState<MarketItem[]>([]);
  const [marketSearches, setMarketSearches] = useState<MarketPriceSearchRecord[]>([]);

  const [telegramConfig, setTelegramConfig] = useState<TelegramBotConfig>(() => {
    try {
      const saved = localStorage.getItem(LOCAL_STORAGE_KEYS.TELEGRAM);
      if (saved) return JSON.parse(saved);
    } catch (e) {
      // ignore
    }
    return {
      botToken: '',
      chatId: '',
      enabled: false,
      autoPolling: true,
    };
  });

  const [googleDriveConfig, setGoogleDriveConfig] = useState<GoogleDriveSyncConfig>(() => {
    try {
      const saved = localStorage.getItem(LOCAL_STORAGE_KEYS.GOOGLE_DRIVE);
      if (saved) {
        return { ...DEFAULT_GOOGLE_DRIVE_CONFIG, ...JSON.parse(saved) };
      }
    } catch {
      // ignore
    }
    return DEFAULT_GOOGLE_DRIVE_CONFIG;
  });

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [hasInitializedFirestore, setHasInitializedFirestore] = useState<boolean>(false);

  // Carrega configuração salva no servidor se disponível
  useEffect(() => {
    fetch('/api/telegram/config')
      .then((res) => res.json())
      .then((data) => {
        if (data.success && data.config) {
          setTelegramConfig((prev) => {
            const hasServerToken = Boolean(data.config.botToken && data.config.botToken.trim());
            const hasPrevToken = Boolean(prev.botToken && prev.botToken.trim());

            if (hasServerToken) {
              return {
                ...prev,
                ...data.config,
              };
            } else if (hasPrevToken) {
              // Restaura a configuração do cliente no servidor para iniciar a escuta
              fetch('/api/telegram/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(prev),
              }).catch(() => {});
              return prev;
            }
            return {
              ...prev,
              ...data.config,
            };
          });
        }
      })
      .catch(() => {});
  }, []);

  // References to keep track of unsubscriptions
  const unsubscribesRef = useRef<(() => void)[]>([]);

  useEffect(() => {
    // Clean up previous listeners
    unsubscribesRef.current.forEach((unsub) => unsub());
    unsubscribesRef.current = [];

    if (!user) {
      // Offline / LocalStorage fallback if not logged in
      try {
        const savedTx = localStorage.getItem(LOCAL_STORAGE_KEYS.TRANSACTIONS);
        const savedTags = localStorage.getItem(LOCAL_STORAGE_KEYS.TAGS);
        const savedCards = localStorage.getItem(LOCAL_STORAGE_KEYS.CARDS);
        const savedPurchases = localStorage.getItem(LOCAL_STORAGE_KEYS.CARD_PURCHASES);
        const savedMarket = localStorage.getItem(LOCAL_STORAGE_KEYS.MARKET_ITEMS);
        const savedSearches = localStorage.getItem(LOCAL_STORAGE_KEYS.MARKET_SEARCHES);
        const savedTelegram = localStorage.getItem(LOCAL_STORAGE_KEYS.TELEGRAM);

        setTransactions(savedTx ? JSON.parse(savedTx) : INITIAL_TRANSACTIONS);
        setTags(savedTags ? JSON.parse(savedTags) : DEFAULT_TAGS);
        setCards(savedCards ? JSON.parse(savedCards) : INITIAL_CARDS);
        setCardPurchases(savedPurchases ? JSON.parse(savedPurchases) : INITIAL_CARD_PURCHASES);
        const parsedMarket = savedMarket ? JSON.parse(savedMarket) : null;
        setMarketItems(parsedMarket && parsedMarket.length > 0 ? parsedMarket : DEFAULT_MARKET_ITEMS);
        const parsedSearches = savedSearches ? JSON.parse(savedSearches) : null;
        setMarketSearches(parsedSearches && parsedSearches.length > 0 ? parsedSearches : INITIAL_MARKET_SEARCHES);
        if (savedTelegram) {
          try {
            setTelegramConfig(JSON.parse(savedTelegram));
          } catch (e) {}
        }
      } catch (err) {
        console.error('Failed to load local storage:', err);
        setTransactions(INITIAL_TRANSACTIONS);
        setTags(DEFAULT_TAGS);
        setCards(INITIAL_CARDS);
        setCardPurchases(INITIAL_CARD_PURCHASES);
        setMarketItems(DEFAULT_MARKET_ITEMS);
        setMarketSearches(INITIAL_MARKET_SEARCHES);
      }
      setIsLoading(false);
      return;
    }

    // Authenticated with Firebase: Set up real-time listeners on Firestore
    setIsLoading(true);
    const userId = user.uid;

    const txColRef = collection(db, 'users', userId, 'transactions');
    const cardsColRef = collection(db, 'users', userId, 'cards');
    const tagsColRef = collection(db, 'users', userId, 'tags');
    const purchasesColRef = collection(db, 'users', userId, 'card_purchases');
    const marketColRef = collection(db, 'users', userId, 'market_items');
    const marketSearchesColRef = collection(db, 'users', userId, 'market_searches');

    // First check if user data needs initial bootstrap/seed
    const bootstrapUserData = async () => {
      try {
        const txSnap = await getDocs(txColRef);
        const cardsSnap = await getDocs(cardsColRef);
        const tagsSnap = await getDocs(tagsColRef);
        const purchasesSnap = await getDocs(purchasesColRef);

        if (tagsSnap.empty && txSnap.empty && cardsSnap.empty) {
          // Initialize fresh user in Firestore with default starter data
          const batch = writeBatch(db);

          // Seed default tags
          DEFAULT_TAGS.forEach((tag) => {
            const newDoc = doc(tagsColRef);
            batch.set(newDoc, {
              name: tag.name,
              targetType: tag.targetType,
              createdAt: new Date().toISOString(),
            });
          });

          // Seed starter transactions
          INITIAL_TRANSACTIONS.forEach((tx) => {
            const newDoc = doc(txColRef);
            batch.set(newDoc, {
              name: tx.name,
              amount: tx.amount,
              type: tx.type,
              tag: tx.tag,
              date: tx.date,
              status: tx.status,
              createdAt: new Date().toISOString(),
            });
          });

          // Seed starter cards
          INITIAL_CARDS.forEach((c) => {
            const newDoc = doc(cardsColRef);
            batch.set(newDoc, {
              name: c.name,
              currentInvoice: c.currentInvoice,
              limit: c.limit,
              dueDate: c.dueDate,
              tag: c.tag || 'Cartão de crédito',
              paidThisMonth: c.paidThisMonth || false,
              createdAt: new Date().toISOString(),
            });
          });

          // Seed starter card purchases
          INITIAL_CARD_PURCHASES.forEach((cp) => {
            const newDoc = doc(purchasesColRef);
            batch.set(newDoc, {
              cardId: cp.cardId,
              name: cp.name,
              totalAmount: cp.totalAmount,
              installmentAmount: cp.installmentAmount,
              installmentCount: cp.installmentCount,
              currentInstallment: cp.currentInstallment,
              purchaseDate: cp.purchaseDate,
              billingDate: cp.billingDate,
              purchaseGroupId: cp.purchaseGroupId,
              createdAt: new Date().toISOString(),
            });
          });

          await batch.commit();
        }
      } catch (e) {
        console.error('Error during user initial Firestore seed:', e);
      } finally {
        setHasInitializedFirestore(true);
      }
    };

    bootstrapUserData();

    // Listen to Transactions
    const unsubTx = onSnapshot(
      txColRef,
      (snapshot) => {
        const loaded: Transaction[] = snapshot.docs.map((docSnap) => {
          const data = docSnap.data();
          return {
            id: docSnap.id,
            name: data.name || '',
            amount: Number(data.amount) || 0,
            type: data.type === 'salario' ? 'salario' : 'gasto',
            tag: data.tag || 'Geral',
            date: data.date || new Date().toISOString().split('T')[0],
            status: data.status || (data.type === 'salario' ? 'Recebido' : 'Pago'),
            notes: data.notes,
            cardId: data.cardId || undefined,
          };
        });
        setTransactions(loaded);
        setIsLoading(false);
      },
      (error) => {
        console.error('Firestore Transactions listener error:', error);
        setIsLoading(false);
      }
    );

    // Listen to Cards
    const unsubCards = onSnapshot(
      cardsColRef,
      (snapshot) => {
        const loaded: CreditCard[] = snapshot.docs.map((docSnap) => {
          const data = docSnap.data();
          let dueDay = Number(data.dueDay);
          if (!dueDay) {
            if (data.dueDate && typeof data.dueDate === 'string' && data.dueDate.includes('-')) {
              dueDay = parseInt(data.dueDate.split('-')[2], 10);
            } else {
              dueDay = parseInt(data.dueDate, 10) || 10;
            }
          }
          const closingDay = Number(data.closingDay) || 1;

          return {
            id: docSnap.id,
            name: data.name || 'Cartão',
            currentInvoice: Number(data.currentInvoice) || 0,
            limit: Number(data.limit) || 0,
            dueDate: data.dueDate ? String(data.dueDate) : String(dueDay),
            dueDay: dueDay || 10,
            closingDay: closingDay || 1,
            tag: data.tag || 'Cartão de crédito',
            color: data.color || '#8a05be',
            paidThisMonth: !!data.paidThisMonth,
          };
        });
        setCards(loaded);
      },
      (error) => {
        console.error('Firestore Cards listener error:', error);
      }
    );

    // Listen to Card Purchases
    const unsubPurchases = onSnapshot(
      purchasesColRef,
      (snapshot) => {
        const loaded: CardPurchase[] = snapshot.docs.map((docSnap) => {
          const data = docSnap.data();
          return {
            id: docSnap.id,
            cardId: data.cardId || '',
            name: data.name || '',
            totalAmount: Number(data.totalAmount) || 0,
            installmentAmount: Number(data.installmentAmount) || 0,
            installmentCount: Number(data.installmentCount) || 1,
            currentInstallment: Number(data.currentInstallment) || 1,
            purchaseDate: data.purchaseDate || new Date().toISOString().split('T')[0],
            billingDate: data.billingDate || new Date().toISOString().split('T')[0],
            purchaseGroupId: data.purchaseGroupId || docSnap.id,
            category: data.category,
            notes: data.notes,
          };
        });
        setCardPurchases(loaded);
      },
      (error) => {
        console.error('Firestore Card Purchases listener error:', error);
      }
    );

    // Listen to Tags
    const unsubTags = onSnapshot(
      tagsColRef,
      (snapshot) => {
        const loaded: TagItem[] = snapshot.docs.map((docSnap) => {
          const data = docSnap.data();
          return {
            id: docSnap.id,
            name: data.name || '',
            targetType: data.targetType === 'salario' ? 'salario' : 'gasto',
          };
        });
        setTags(loaded.length > 0 ? loaded : DEFAULT_TAGS);
      },
      (error) => {
        console.error('Firestore Tags listener error:', error);
      }
    );

    // Listen to Market Items
    const unsubMarket = onSnapshot(
      marketColRef,
      (snapshot) => {
        const loaded: MarketItem[] = snapshot.docs.map((docSnap) => {
          const data = docSnap.data();
          return {
            id: docSnap.id,
            name: data.name || '',
            category: data.category || '',
            createdAt: data.createdAt || new Date().toISOString(),
            lowestPrice: data.lowestPrice !== undefined ? data.lowestPrice : undefined,
            cheapestSupermarket: data.cheapestSupermarket !== undefined ? data.cheapestSupermarket : undefined,
            comparisons: data.comparisons !== undefined ? data.comparisons : undefined,
          };
        });
        setMarketItems(loaded);
      },
      (error) => {
        console.error('Firestore Market Items listener error:', error);
      }
    );

    // Listen to Market Price Searches History
    const unsubMarketSearches = onSnapshot(
      marketSearchesColRef,
      (snapshot) => {
        if (!snapshot.empty) {
          const loaded: MarketPriceSearchRecord[] = snapshot.docs.map((docSnap) => {
            const data = docSnap.data();
            return {
              id: docSnap.id,
              itemId: data.itemId,
              itemName: data.itemName || '',
              category: data.category || 'Geral',
              timestamp: data.timestamp || new Date().toISOString(),
              date: data.date || '',
              time: data.time || '',
              lowestPrice: Number(data.lowestPrice) || 0,
              cheapestSupermarket: data.cheapestSupermarket || '',
              highestPrice: Number(data.highestPrice) || 0,
              mostExpensiveSupermarket: data.mostExpensiveSupermarket || '',
              priceSpread: Number(data.priceSpread) || 0,
              variationPercentage: Number(data.variationPercentage) || 0,
              averagePrice: Number(data.averagePrice) || 0,
              comparisons: Array.isArray(data.comparisons) ? data.comparisons : [],
              source: data.source,
            };
          });
          loaded.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
          setMarketSearches(loaded);
        } else {
          setMarketSearches(INITIAL_MARKET_SEARCHES);
        }
      },
      (error) => {
        console.error('Firestore Market Searches listener error:', error);
      }
    );

    // Listen to Telegram Settings
    const telegramSettingsRef = doc(db, 'users', userId, 'settings', 'telegram');
    const unsubTelegram = onSnapshot(
      telegramSettingsRef,
      (docSnap) => {
        if (docSnap.exists()) {
          const tData = docSnap.data() as TelegramBotConfig;
          if (tData && tData.botToken) {
            setTelegramConfig(tData);
            try {
              localStorage.setItem(LOCAL_STORAGE_KEYS.TELEGRAM, JSON.stringify(tData));
            } catch {}
            // Sincroniza com backend para manter polling ativo
            fetch('/api/telegram/config', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(tData),
            }).catch(() => {});
          }
        }
      },
      (error) => {
        console.warn('Firestore Telegram settings listener error:', error);
      }
    );

    // Listen to Google Drive Automation Settings (non-secret folder link & 23:00 schedule)
    const driveSettingsRef = doc(db, 'users', userId, 'settings', 'googleDrive');
    const unsubDrive = onSnapshot(
      driveSettingsRef,
      (docSnap) => {
        if (docSnap.exists()) {
          const dData = docSnap.data() as Partial<GoogleDriveSyncConfig>;
          const merged: GoogleDriveSyncConfig = {
            ...DEFAULT_GOOGLE_DRIVE_CONFIG,
            ...dData,
            cardFolderNames: {
              ...DEFAULT_GOOGLE_DRIVE_CONFIG.cardFolderNames,
              ...(dData.cardFolderNames || {}),
            },
            lastPushByCard: {
              ...(dData.lastPushByCard || {}),
            },
          };
          setGoogleDriveConfig(merged);
          try {
            localStorage.setItem(LOCAL_STORAGE_KEYS.GOOGLE_DRIVE, JSON.stringify(merged));
          } catch {
            // ignore
          }
        }
      },
      (error) => {
        console.warn('Firestore Google Drive settings listener error:', error);
      }
    );

    unsubscribesRef.current = [
      unsubTx,
      unsubCards,
      unsubPurchases,
      unsubTags,
      unsubMarket,
      unsubMarketSearches,
      unsubTelegram,
      unsubDrive,
    ];

    return () => {
      unsubscribesRef.current.forEach((unsub) => unsub());
    };
  }, [user]);

  // Sync to local storage as safety backup
  useEffect(() => {
    if (!user) {
      localStorage.setItem(LOCAL_STORAGE_KEYS.TRANSACTIONS, JSON.stringify(transactions));
      localStorage.setItem(LOCAL_STORAGE_KEYS.TAGS, JSON.stringify(tags));
      localStorage.setItem(LOCAL_STORAGE_KEYS.CARDS, JSON.stringify(cards));
      localStorage.setItem(LOCAL_STORAGE_KEYS.CARD_PURCHASES, JSON.stringify(cardPurchases));
      localStorage.setItem(LOCAL_STORAGE_KEYS.MARKET_ITEMS, JSON.stringify(marketItems));
      localStorage.setItem(LOCAL_STORAGE_KEYS.MARKET_SEARCHES, JSON.stringify(marketSearches));
      localStorage.setItem(LOCAL_STORAGE_KEYS.TELEGRAM, JSON.stringify(telegramConfig));
      localStorage.setItem(LOCAL_STORAGE_KEYS.GOOGLE_DRIVE, JSON.stringify(googleDriveConfig));
    }
  }, [transactions, tags, cards, cardPurchases, marketItems, marketSearches, telegramConfig, googleDriveConfig, user]);

  // Sincronização automática para o Bot Telegram ter acesso total ao Orçamento e Cartões
  useEffect(() => {
    if (transactions.length > 0 || cards.length > 0 || cardPurchases.length > 0) {
      const timer = setTimeout(() => {
        fetch('/api/telegram/sync-data', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transactions, cards, cardPurchases }),
        }).catch((err) => console.warn('[Telegram Sync] Falha ao sincronizar dados com o bot:', err));
      }, 400);
      return () => clearTimeout(timer);
    }
  }, [transactions, cards, cardPurchases]);

  const updateTelegramConfig = async (newConfig: Partial<TelegramBotConfig>) => {
    const updated: TelegramBotConfig = {
      ...telegramConfig,
      ...newConfig,
    };
    setTelegramConfig(updated);
    try {
      localStorage.setItem(LOCAL_STORAGE_KEYS.TELEGRAM, JSON.stringify(updated));
    } catch (e) {}

    try {
      const res = await fetch('/api/telegram/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updated),
      });
      const data = await res.json();
      if (data.success && data.config) {
        setTelegramConfig(data.config);
        try {
          localStorage.setItem(LOCAL_STORAGE_KEYS.TELEGRAM, JSON.stringify(data.config));
        } catch (e) {}
      }
    } catch (err) {
      console.warn('[Telegram] Erro ao sincronizar config com backend:', err);
    }

    if (user) {
      try {
        const settingsRef = doc(db, 'users', user.uid, 'settings', 'telegram');
        await setDoc(settingsRef, updated, { merge: true });
      } catch (err) {
        console.warn('Erro ao salvar config telegram no Firestore:', err);
      }
    }
  };

  const updateGoogleDriveConfig = async (newConfig: Partial<GoogleDriveSyncConfig>) => {
    const merged: GoogleDriveSyncConfig = {
      ...googleDriveConfig,
      ...newConfig,
      cardFolderNames:
        newConfig.cardFolderNames !== undefined
          ? { ...(googleDriveConfig.cardFolderNames || {}), ...newConfig.cardFolderNames }
          : googleDriveConfig.cardFolderNames || {},
      lastPushByCard:
        newConfig.lastPushByCard !== undefined
          ? { ...(googleDriveConfig.lastPushByCard || {}), ...newConfig.lastPushByCard }
          : googleDriveConfig.lastPushByCard || {},
    };
    setGoogleDriveConfig(merged);
    try {
      localStorage.setItem(LOCAL_STORAGE_KEYS.GOOGLE_DRIVE, JSON.stringify(merged));
    } catch {
      // ignore
    }

    if (user) {
      try {
        const settingsRef = doc(db, 'users', user.uid, 'settings', 'googleDrive');
        await setDoc(settingsRef, merged, { merge: true });
      } catch (err) {
        console.warn('Erro ao salvar config do Google Drive no Firestore:', err);
      }
    }
  };

  // Transaction Actions
  const addTransaction = async (transaction: Omit<Transaction, 'id'>) => {
    if (!user) {
      const newTx: Transaction = {
        ...transaction,
        id: `tx-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      };
      setTransactions((prev) => [newTx, ...prev]);
      return;
    }

    setIsSyncing(true);
    try {
      const txColRef = collection(db, 'users', user.uid, 'transactions');
      await addDoc(txColRef, {
        name: transaction.name,
        amount: Number(transaction.amount) || 0,
        type: transaction.type,
        tag: transaction.tag,
        date: transaction.date,
        status: transaction.status,
        notes: transaction.notes || '',
        cardId: transaction.cardId || null,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error('Error adding transaction to Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const addTransactionsBatch = async (items: Omit<Transaction, 'id'>[]) => {
    if (items.length === 0) return;
    if (!user) {
      const generated: Transaction[] = items.map((t, idx) => ({
        ...t,
        id: `tx-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`,
      }));
      setTransactions((prev) => [...generated, ...prev]);
      return;
    }

    setIsSyncing(true);
    try {
      const txColRef = collection(db, 'users', user.uid, 'transactions');
      const batch = writeBatch(db);
      items.forEach((tx) => {
        const newDoc = doc(txColRef);
        batch.set(newDoc, {
          name: tx.name,
          amount: Number(tx.amount) || 0,
          type: tx.type,
          tag: tx.tag,
          date: tx.date,
          status: tx.status,
          notes: tx.notes || '',
          cardId: tx.cardId || null,
          createdAt: new Date().toISOString(),
        });
      });
      await batch.commit();
    } catch (err) {
      console.error('Error adding batch transactions to Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const updateTransaction = async (id: string, updated: Partial<Transaction>) => {
    if (!user) {
      setTransactions((prev) =>
        prev.map((item) => (item.id === id ? { ...item, ...updated } : item))
      );
      return;
    }

    setIsSyncing(true);
    try {
      const docRef = doc(db, 'users', user.uid, 'transactions', id);
      await updateDoc(docRef, updated);
    } catch (err) {
      console.error('Error updating transaction in Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const updateTransactionWithReplication = async (
    id: string,
    updated: Omit<Transaction, 'id'>,
    replicateMonths: { year: number; month: number }[] = [],
    originalName?: string
  ) => {
    const day = parseInt(updated.date.split('-')[2] || '15', 10);
    const searchName = (originalName || updated.name).trim().toLowerCase();

    if (!user) {
      setTransactions((prev) => {
        let currentList = prev.map((item) =>
          item.id === id ? { ...item, ...updated } : item
        );

        replicateMonths.forEach(({ year, month }, idx) => {
          const targetDateStr = buildClampedDate(year, month, day);
          const existingMatchIndex = currentList.findIndex((item) => {
            if (item.id === id) return false;
            const itemDate = item.date.split('-');
            const iYear = parseInt(itemDate[0], 10);
            const iMonth = parseInt(itemDate[1], 10) - 1;
            return (
              iYear === year &&
              iMonth === month &&
              item.type === updated.type &&
              item.name.trim().toLowerCase() === searchName
            );
          });

          if (existingMatchIndex >= 0) {
            currentList[existingMatchIndex] = {
              ...currentList[existingMatchIndex],
              name: updated.name,
              amount: updated.amount,
              tag: updated.tag,
              date: targetDateStr,
            };
          } else {
            currentList.push({
              id: `tx-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`,
              name: updated.name,
              amount: updated.amount,
              type: updated.type,
              tag: updated.tag,
              date: targetDateStr,
              status: updated.type === 'salario' ? 'Não Recebido' : 'Não pago',
            });
          }
        });

        return currentList;
      });
      return;
    }

    setIsSyncing(true);
    try {
      const txColRef = collection(db, 'users', user.uid, 'transactions');
      const batch = writeBatch(db);

      // 1. Update the base transaction
      const baseDocRef = doc(db, 'users', user.uid, 'transactions', id);
      batch.update(baseDocRef, {
        name: updated.name,
        amount: Number(updated.amount) || 0,
        type: updated.type,
        tag: updated.tag,
        date: updated.date,
        status: updated.status,
      });

      // 2. Replicate to other chosen months
      replicateMonths.forEach(({ year, month }) => {
        const targetDateStr = buildClampedDate(year, month, day);
        const existingMatch = transactions.find((item) => {
          if (item.id === id) return false;
          const itemDate = item.date.split('-');
          const iYear = parseInt(itemDate[0], 10);
          const iMonth = parseInt(itemDate[1], 10) - 1;
          return (
            iYear === year &&
            iMonth === month &&
            item.type === updated.type &&
            item.name.trim().toLowerCase() === searchName
          );
        });

        if (existingMatch) {
          const matchDocRef = doc(db, 'users', user.uid, 'transactions', existingMatch.id);
          batch.update(matchDocRef, {
            name: updated.name,
            amount: Number(updated.amount) || 0,
            tag: updated.tag,
            date: targetDateStr,
          });
        } else {
          const newDoc = doc(txColRef);
          batch.set(newDoc, {
            name: updated.name,
            amount: Number(updated.amount) || 0,
            type: updated.type,
            tag: updated.tag,
            date: targetDateStr,
            status: updated.type === 'salario' ? 'Não Recebido' : 'Não pago',
            createdAt: new Date().toISOString(),
          });
        }
      });

      await batch.commit();
    } catch (err) {
      console.error('Error updating transaction with replication:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const deleteTransaction = async (id: string) => {
    if (!user) {
      setTransactions((prev) => prev.filter((item) => item.id !== id));
      return;
    }

    setIsSyncing(true);
    try {
      const docRef = doc(db, 'users', user.uid, 'transactions', id);
      await deleteDoc(docRef);
    } catch (err) {
      console.error('Error deleting transaction in Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const toggleTransactionStatus = async (id: string) => {
    const item = transactions.find((t) => t.id === id);
    if (!item) return;

    const nextStatus =
      item.type === 'salario'
        ? item.status === 'Recebido'
          ? 'Não Recebido'
          : 'Recebido'
        : item.status === 'Pago'
        ? 'Não pago'
        : 'Pago';

    await updateTransaction(id, { status: nextStatus });
  };

  // Tag Actions
  const addTag = async (name: string, targetType: 'salario' | 'gasto') => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const exists = tags.some(
      (t) => t.name.toLowerCase() === trimmed.toLowerCase() && t.targetType === targetType
    );
    if (exists) return;

    if (!user) {
      const newTag: TagItem = {
        id: `tag-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        name: trimmed,
        targetType,
      };
      setTags((prev) => [...prev, newTag]);
      return;
    }

    setIsSyncing(true);
    try {
      const tagColRef = collection(db, 'users', user.uid, 'tags');
      await addDoc(tagColRef, {
        name: trimmed,
        targetType,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error('Error adding tag to Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const deleteTag = async (id: string) => {
    if (!user) {
      setTags((prev) => prev.filter((t) => t.id !== id));
      return;
    }

    setIsSyncing(true);
    try {
      const docRef = doc(db, 'users', user.uid, 'tags', id);
      await deleteDoc(docRef);
    } catch (err) {
      console.error('Error deleting tag in Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  // Card Actions
  const addCard = async (card: Omit<CreditCard, 'id' | 'tag'>) => {
    if (!user) {
      const newCard: CreditCard = {
        ...card,
        id: `card-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        tag: 'Cartão de crédito',
        paidThisMonth: false,
      };
      setCards((prev) => [...prev, newCard]);
      return;
    }

    setIsSyncing(true);
    try {
      const cardsColRef = collection(db, 'users', user.uid, 'cards');
      const dueDayNum = Number(card.dueDay) || (card.dueDate && !isNaN(Number(card.dueDate)) ? Number(card.dueDate) : 10);
      const closingDayNum = Number(card.closingDay) || 1;

      await addDoc(cardsColRef, {
        name: card.name,
        currentInvoice: Number(card.currentInvoice) || 0,
        limit: Number(card.limit) || 0,
        dueDate: String(dueDayNum),
        dueDay: dueDayNum,
        closingDay: closingDayNum,
        color: card.color || '#8a05be',
        tag: 'Cartão de crédito',
        paidThisMonth: false,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error('Error adding card to Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const syncCardInvoicesWithTransactions = async (
    targetCardId: string,
    providedCards?: CreditCard[],
    providedPurchases?: CardPurchase[],
    customCardUpdates?: Partial<CreditCard>
  ) => {
    const currentCards = providedCards || cards;
    const currentPurchases = providedPurchases || cardPurchases;
    const rawTarget = currentCards.find((c) => c.id === targetCardId);
    if (!rawTarget) return;

    const targetCard: CreditCard = customCardUpdates
      ? { ...rawTarget, ...customCardUpdates }
      : rawTarget;

    // Localiza todas as movimentações associadas a este cartão (pelo cardId ou pela tag/nome)
    const matchingTxs = transactions.filter((tx) => isCardTransaction(tx, targetCard));
    if (matchingTxs.length === 0) return;

    const updatesToApply: { id: string; amount: number; cardId: string; name?: string }[] = [];

    matchingTxs.forEach((tx) => {
      const { year, month } = parseDateMonthYear(tx.date);
      const expectedAmount = getCardInvoiceForMonthYear(targetCard, currentPurchases, year, month);
      const needsAmountUpdate = Math.abs(tx.amount - expectedAmount) > 0.001;
      const needsCardId = tx.cardId !== targetCard.id;
      const needsNameUpdate =
        Boolean(customCardUpdates?.name) &&
        tx.name.toLowerCase().startsWith('fatura ') &&
        tx.name !== `Fatura ${targetCard.name}`;

      if (needsAmountUpdate || needsCardId || needsNameUpdate) {
        updatesToApply.push({
          id: tx.id,
          amount: expectedAmount > 0 ? expectedAmount : 0,
          cardId: targetCard.id,
          ...(needsNameUpdate ? { name: `Fatura ${targetCard.name}` } : {}),
        });
      }
    });

    if (updatesToApply.length === 0) return;

    // Atualização otimista no estado local
    setTransactions((prev) =>
      prev.map((item) => {
        const up = updatesToApply.find((u) => u.id === item.id);
        if (up) {
          return {
            ...item,
            amount: up.amount,
            cardId: up.cardId,
            ...(up.name ? { name: up.name } : {}),
          };
        }
        return item;
      })
    );

    // Persiste no Firestore se o usuário estiver autenticado
    if (user) {
      try {
        const batch = writeBatch(db);
        updatesToApply.forEach((up) => {
          const docRef = doc(db, 'users', user.uid, 'transactions', up.id);
          const updateData: any = {
            amount: up.amount,
            cardId: up.cardId,
          };
          if (up.name) {
            updateData.name = up.name;
          }
          batch.update(docRef, updateData);
        });
        await batch.commit();
      } catch (err) {
        console.error('Erro ao sincronizar faturas do cartão nas movimentações do mês:', err);
      }
    }
  };

  const updateCard = async (id: string, updated: Partial<CreditCard>) => {
    setCards((prev) =>
      prev.map((card) => (card.id === id ? { ...card, ...updated } : card))
    );

    // Sincroniza imediatamente o novo valor com as movimentações do mês
    await syncCardInvoicesWithTransactions(id, undefined, undefined, updated);

    if (!user) return;

    setIsSyncing(true);
    try {
      const docRef = doc(db, 'users', user.uid, 'cards', id);
      await updateDoc(docRef, updated);
    } catch (err) {
      console.error('Error updating card in Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const deleteCard = async (id: string) => {
    // Optimistic local state update
    setCards((prev) => prev.filter((c) => c.id !== id));
    setCardPurchases((prev) => prev.filter((p) => p.cardId !== id));

    if (!user) return;

    setIsSyncing(true);
    try {
      const docRef = doc(db, 'users', user.uid, 'cards', id);
      await deleteDoc(docRef);

      // Cascade delete card_purchases for this card
      const purchasesColRef = collection(db, 'users', user.uid, 'card_purchases');
      const q = query(purchasesColRef, where('cardId', '==', id));
      const qSnap = await getDocs(q);
      const batchDeletes = qSnap.docs.map((d) => deleteDoc(d.ref));
      await Promise.all(batchDeletes);
    } catch (err) {
      console.error('Error deleting card in Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const toggleCardPaid = async (id: string) => {
    const card = cards.find((c) => c.id === id);
    if (!card) return;

    await updateCard(id, { paidThisMonth: !card.paidThisMonth });
  };

  // Card Purchase Actions
  const addCardPurchaseWithInstallments = async (params: {
    cardId: string;
    name: string;
    totalAmount: number;
    installmentCount: number;
    currentInstallment?: number;
    installmentAmount?: number;
    purchaseDate: string; // YYYY-MM-DD
    startBillingDate: string; // YYYY-MM-DD
    category?: string;
    notes?: string;
  }) => {
    const {
      cardId,
      name,
      totalAmount,
      installmentCount,
      currentInstallment = 1,
      installmentAmount: customInstallmentAmount,
      purchaseDate,
      startBillingDate,
      category,
      notes,
    } = params;

    const count = Math.max(1, Math.min(60, installmentCount || 1));
    const startInst = Math.max(1, Math.min(count, currentInstallment || 1));

    // Determina valor da parcela e valor total
    let instAmount: number;
    let computedTotal: number;

    if (customInstallmentAmount && customInstallmentAmount > 0) {
      instAmount = customInstallmentAmount;
      computedTotal = Number((customInstallmentAmount * count).toFixed(2));
    } else {
      instAmount = Math.floor((totalAmount / count) * 100) / 100;
      computedTotal = totalAmount;
    }

    const remainder = Math.round((computedTotal - instAmount * count) * 100) / 100;
    const purchaseGroupId = `grp-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

    // Parse start date (mês da fatura atual sendo importada ou iniciada)
    const [startYearStr, startMonthStr, startDayStr] = startBillingDate.split('-');
    const startYear = parseInt(startYearStr, 10);
    const startMonth = parseInt(startMonthStr, 10) - 1;
    const startDay = parseInt(startDayStr, 10) || 10;

    const newPurchasesData: Omit<CardPurchase, 'id'>[] = [];

    // IMPORTANTE:
    // Começamos a gerar faturas a partir de 'startInst' até 'count'!
    // Se a compra está na Parcela 3/3 (última parcela):
    //   startInst = 3, count = 3 -> gera APENAS a parcela 3 de 3 no mês atual (Outubro).
    //   Nenhuma parcela futura (Novembro, Dezembro) é criada, e não gera faturas passadas!
    // Se a compra é nova (Parcela 1/3):
    //   startInst = 1, count = 3 -> gera parcela 1 (Outubro), parcela 2 (Novembro) e parcela 3 (Dezembro).
    // Se a compra está na Parcela 2/4:
    //   startInst = 2, count = 4 -> gera parcela 2 (Outubro), parcela 3 (Novembro) e parcela 4 (Dezembro).
    for (let c = startInst; c <= count; c++) {
      const monthOffset = c - startInst;
      const targetMonthTotal = startMonth + monthOffset;
      const targetYear = startYear + Math.floor(targetMonthTotal / 12);
      const targetMonth = targetMonthTotal % 12;
      const targetBillingDate = buildClampedDate(targetYear, targetMonth, startDay);

      // Centavos de ajuste de arredondamento na parcela 1 se ela fizer parte da geração
      const thisInstallmentAmount =
        c === 1 ? Number((instAmount + remainder).toFixed(2)) : instAmount;

      newPurchasesData.push({
        cardId,
        name: name.trim(),
        totalAmount: computedTotal,
        installmentAmount: thisInstallmentAmount,
        installmentCount: count,
        currentInstallment: c,
        purchaseDate,
        billingDate: targetBillingDate,
        purchaseGroupId,
        category: category || 'Cartão de crédito',
        notes: notes || '',
      });
    }

    const createdPurchases: CardPurchase[] = newPurchasesData.map((item, idx) => ({
      ...item,
      id: `cp-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`,
    }));
    const allPurchases = [...cardPurchases, ...createdPurchases];
    setCardPurchases(allPurchases);

    // Sincroniza faturas incluídas no orçamento com o novo total
    await syncCardInvoicesWithTransactions(cardId, cards, allPurchases);

    if (!user) return;

    setIsSyncing(true);
    try {
      const purchasesColRef = collection(db, 'users', user.uid, 'card_purchases');
      const batch = writeBatch(db);

      newPurchasesData.forEach((item) => {
        const newDoc = doc(purchasesColRef);
        batch.set(newDoc, {
          ...item,
          createdAt: new Date().toISOString(),
        });
      });

      await batch.commit();
    } catch (err) {
      console.error('Error adding card purchase with installments to Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const deleteCardPurchase = async (id: string) => {
    const targetPurchase = cardPurchases.find((p) => p.id === id);
    const remaining = cardPurchases.filter((p) => p.id !== id);
    setCardPurchases(remaining);

    if (targetPurchase) {
      await syncCardInvoicesWithTransactions(targetPurchase.cardId, cards, remaining);
    }

    if (!user) return;

    setIsSyncing(true);
    try {
      const docRef = doc(db, 'users', user.uid, 'card_purchases', id);
      await deleteDoc(docRef);
    } catch (err) {
      console.error('Error deleting card purchase in Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const deleteCardPurchaseGroup = async (purchaseGroupId: string) => {
    const groupPurchase = cardPurchases.find((p) => p.purchaseGroupId === purchaseGroupId);
    const remaining = cardPurchases.filter((p) => p.purchaseGroupId !== purchaseGroupId);
    setCardPurchases(remaining);

    if (groupPurchase) {
      await syncCardInvoicesWithTransactions(groupPurchase.cardId, cards, remaining);
    }

    if (!user) return;

    setIsSyncing(true);
    try {
      const purchasesColRef = collection(db, 'users', user.uid, 'card_purchases');
      const snapshot = await getDocs(purchasesColRef);
      const batch = writeBatch(db);

      snapshot.forEach((docSnap) => {
        const data = docSnap.data();
        if (data.purchaseGroupId === purchaseGroupId) {
          batch.delete(docSnap.ref);
        }
      });

      await batch.commit();
    } catch (err) {
      console.error('Error deleting card purchase group in Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const updateCardPurchase = async (id: string, updated: Partial<CardPurchase>) => {
    const targetPurchase = cardPurchases.find((p) => p.id === id);
    const updatedList = cardPurchases.map((p) => (p.id === id ? { ...p, ...updated } : p));
    setCardPurchases(updatedList);

    const targetCardId = updated.cardId || targetPurchase?.cardId;
    if (targetCardId) {
      await syncCardInvoicesWithTransactions(targetCardId, cards, updatedList);
    }

    if (!user) return;

    setIsSyncing(true);
    try {
      const docRef = doc(db, 'users', user.uid, 'card_purchases', id);
      await updateDoc(docRef, updated);
    } catch (err) {
      console.error('Error updating card purchase in Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const updateCardPurchaseGroup = async (
    purchaseGroupId: string,
    updates: {
      name?: string;
      category?: string;
      installmentAmount?: number;
      totalAmount?: number;
      purchaseDate?: string;
    }
  ) => {
    const groupPurchase = cardPurchases.find((p) => p.purchaseGroupId === purchaseGroupId);
    const updatedList = cardPurchases.map((p) => {
      if (p.purchaseGroupId !== purchaseGroupId) return p;
      return {
        ...p,
        name: updates.name !== undefined ? updates.name : p.name,
        category: updates.category !== undefined ? updates.category : p.category,
        installmentAmount:
          updates.installmentAmount !== undefined
            ? updates.installmentAmount
            : p.installmentAmount,
        totalAmount:
          updates.totalAmount !== undefined ? updates.totalAmount : p.totalAmount,
        purchaseDate:
          updates.purchaseDate !== undefined ? updates.purchaseDate : p.purchaseDate,
      };
    });
    setCardPurchases(updatedList);

    if (groupPurchase?.cardId) {
      await syncCardInvoicesWithTransactions(groupPurchase.cardId, cards, updatedList);
    }

    if (!user) return;

    setIsSyncing(true);
    try {
      const purchasesColRef = collection(db, 'users', user.uid, 'card_purchases');
      const snapshot = await getDocs(purchasesColRef);
      const batch = writeBatch(db);

      snapshot.forEach((docSnap) => {
        const data = docSnap.data();
        if (data.purchaseGroupId === purchaseGroupId) {
          const docUpdate: any = {};
          if (updates.name !== undefined) docUpdate.name = updates.name;
          if (updates.category !== undefined) docUpdate.category = updates.category;
          if (updates.installmentAmount !== undefined)
            docUpdate.installmentAmount = updates.installmentAmount;
          if (updates.totalAmount !== undefined)
            docUpdate.totalAmount = updates.totalAmount;
          if (updates.purchaseDate !== undefined)
            docUpdate.purchaseDate = updates.purchaseDate;

          batch.update(docSnap.ref, docUpdate);
        }
      });

      await batch.commit();
    } catch (err) {
      console.error('Error updating card purchase group in Firestore:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  const resetToDefault = async () => {
    if (!user) {
      setTransactions(INITIAL_TRANSACTIONS);
      setTags(DEFAULT_TAGS);
      setCards(INITIAL_CARDS);
      setCardPurchases(INITIAL_CARD_PURCHASES);
      setMarketItems(DEFAULT_MARKET_ITEMS);
      return;
    }

    // Reset user data in Firestore
    setIsSyncing(true);
    try {
      const userId = user.uid;
      const txColRef = collection(db, 'users', userId, 'transactions');
      const cardsColRef = collection(db, 'users', userId, 'cards');
      const tagsColRef = collection(db, 'users', userId, 'tags');
      const purchasesColRef = collection(db, 'users', userId, 'card_purchases');
      const marketColRef = collection(db, 'users', userId, 'market_items');

      const [txSnap, cardsSnap, tagsSnap, purchasesSnap, marketSnap] = await Promise.all([
        getDocs(txColRef),
        getDocs(cardsColRef),
        getDocs(tagsColRef),
        getDocs(purchasesColRef),
        getDocs(marketColRef),
      ]);

      const batch = writeBatch(db);
      txSnap.forEach((d) => batch.delete(d.ref));
      cardsSnap.forEach((d) => batch.delete(d.ref));
      tagsSnap.forEach((d) => batch.delete(d.ref));
      purchasesSnap.forEach((d) => batch.delete(d.ref));
      marketSnap.forEach((d) => batch.delete(d.ref));

      // Re-seed initial data
      DEFAULT_TAGS.forEach((t) => {
        const ref = doc(tagsColRef);
        batch.set(ref, {
          name: t.name,
          targetType: t.targetType,
          createdAt: new Date().toISOString(),
        });
      });

      INITIAL_TRANSACTIONS.forEach((tx) => {
        const ref = doc(txColRef);
        batch.set(ref, {
          name: tx.name,
          amount: tx.amount,
          type: tx.type,
          tag: tx.tag,
          date: tx.date,
          status: tx.status,
          createdAt: new Date().toISOString(),
        });
      });

      INITIAL_CARDS.forEach((c) => {
        const ref = doc(cardsColRef);
        batch.set(ref, {
          name: c.name,
          currentInvoice: c.currentInvoice,
          limit: c.limit,
          dueDate: c.dueDate,
          tag: c.tag || 'Cartão de crédito',
          paidThisMonth: c.paidThisMonth || false,
          createdAt: new Date().toISOString(),
        });
      });

      INITIAL_CARD_PURCHASES.forEach((cp) => {
        const ref = doc(purchasesColRef);
        batch.set(ref, {
          cardId: cp.cardId,
          name: cp.name,
          totalAmount: cp.totalAmount,
          installmentAmount: cp.installmentAmount,
          installmentCount: cp.installmentCount,
          currentInstallment: cp.currentInstallment,
          purchaseDate: cp.purchaseDate,
          billingDate: cp.billingDate,
          purchaseGroupId: cp.purchaseGroupId,
          createdAt: new Date().toISOString(),
        });
      });

      DEFAULT_MARKET_ITEMS.forEach((m) => {
        const ref = doc(marketColRef);
        batch.set(ref, {
          name: m.name,
          category: m.category,
          lowestPrice: m.lowestPrice,
          cheapestSupermarket: m.cheapestSupermarket,
          comparisons: m.comparisons,
          createdAt: new Date().toISOString(),
        });
      });

      await batch.commit();
    } catch (e) {
      console.error('Error resetting Firestore data:', e);
    } finally {
      setIsSyncing(false);
    }
  };

  const addMarketItem = async (item: Omit<MarketItem, 'id' | 'createdAt'>) => {
    if (!user) {
      const newItem: MarketItem = {
        ...item,
        id: `market-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        createdAt: new Date().toISOString(),
      };
      setMarketItems((prev) => [newItem, ...prev]);
      return newItem;
    }

    setIsSyncing(true);
    try {
      const colRef = collection(db, 'users', user.uid, 'market_items');
      const docRef = await addDoc(colRef, {
        name: item.name,
        category: item.category,
        createdAt: new Date().toISOString(),
        lowestPrice: item.lowestPrice !== undefined ? item.lowestPrice : null,
        cheapestSupermarket: item.cheapestSupermarket !== undefined ? item.cheapestSupermarket : null,
        comparisons: item.comparisons !== undefined ? item.comparisons : null,
      });
      return {
        ...item,
        id: docRef.id,
        createdAt: new Date().toISOString(),
      };
    } catch (e) {
      console.error('Error adding market item:', e);
      throw e;
    } finally {
      setIsSyncing(false);
    }
  };

  const updateMarketItem = async (id: string, updates: Partial<MarketItem>) => {
    if (!user) {
      setMarketItems((prev) =>
        prev.map((it) => (it.id === id ? { ...it, ...updates } : it))
      );
      return;
    }

    setIsSyncing(true);
    try {
      const docRef = doc(db, 'users', user.uid, 'market_items', id);
      const cleanUpdates: any = {};
      if (updates.name !== undefined) cleanUpdates.name = updates.name;
      if (updates.category !== undefined) cleanUpdates.category = updates.category;
      if (updates.lowestPrice !== undefined) cleanUpdates.lowestPrice = updates.lowestPrice;
      if (updates.cheapestSupermarket !== undefined) cleanUpdates.cheapestSupermarket = updates.cheapestSupermarket;
      if (updates.comparisons !== undefined) cleanUpdates.comparisons = updates.comparisons;

      await updateDoc(docRef, cleanUpdates);
    } catch (e) {
      console.error('Error updating market item:', e);
      throw e;
    } finally {
      setIsSyncing(false);
    }
  };

  const deleteMarketItem = async (id: string) => {
    if (!user) {
      setMarketItems((prev) => prev.filter((it) => it.id !== id));
      return;
    }

    setIsSyncing(true);
    try {
      const docRef = doc(db, 'users', user.uid, 'market_items', id);
      await deleteDoc(docRef);
    } catch (e) {
      console.error('Error deleting market item:', e);
      throw e;
    } finally {
      setIsSyncing(false);
    }
  };

  // Market Search History Actions
  const addMarketSearchRecord = async (record: Omit<MarketPriceSearchRecord, 'id'>) => {
    const newId = `search-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const fullRecord: MarketPriceSearchRecord = {
      ...record,
      id: newId,
    };

    setMarketSearches((prev) => [fullRecord, ...prev]);

    try {
      const updated = [fullRecord, ...marketSearches];
      localStorage.setItem(LOCAL_STORAGE_KEYS.MARKET_SEARCHES, JSON.stringify(updated.slice(0, 100)));
    } catch (e) {
      console.warn('LocalStorage error saving market search:', e);
    }

    if (user) {
      try {
        const colRef = collection(db, 'users', user.uid, 'market_searches');
        await addDoc(colRef, fullRecord);
      } catch (err) {
        console.error('Error saving market search to firestore:', err);
      }
    }
    return newId;
  };

  const clearMarketSearches = async () => {
    setMarketSearches([]);
    localStorage.removeItem(LOCAL_STORAGE_KEYS.MARKET_SEARCHES);

    if (user) {
      try {
        const colRef = collection(db, 'users', user.uid, 'market_searches');
        const snap = await getDocs(colRef);
        const batch = writeBatch(db);
        snap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
      } catch (err) {
        console.error('Error clearing market searches in firestore:', err);
      }
    }
  };


  return {
    transactions,
    tags,
    cards,
    cardPurchases,
    marketItems,
    marketSearches,
    telegramConfig,
    updateTelegramConfig,
    googleDriveConfig,
    updateGoogleDriveConfig,

    isLoading,
    isSyncing,
    addTransaction,
    addTransactionsBatch,
    updateTransaction,
    updateTransactionWithReplication,
    deleteTransaction,
    toggleTransactionStatus,
    addTag,
    deleteTag,
    addCard,
    updateCard,
    deleteCard,
    toggleCardPaid,
    addCardPurchaseWithInstallments,
    deleteCardPurchase,
    deleteCardPurchaseGroup,
    updateCardPurchase,
    updateCardPurchaseGroup,
    syncCardInvoicesWithTransactions,
    resetToDefault,
    addMarketItem,
    updateMarketItem,
    deleteMarketItem,
    addMarketSearchRecord,
    clearMarketSearches,

  };
}
