import { getAdminFirestore } from '../lib/firebase-admin.js';
import {
  processTelegramQuery,
  type FinanceDataSnapshot,
} from '../../src/utils/telegramBotEngine.js';

export const config = {
  maxDuration: 30,
};

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from: { id: number; first_name: string; last_name?: string; username?: string };
    chat: { id: number; type: string };
    date: number;
    text?: string;
  };
}

const REPLY_KEYBOARD = {
  keyboard: [
    [{ text: '💰 Valor Disponível' }, { text: '💳 Cartões' }],
    [{ text: '📊 Resumo do Mês' }, { text: '📅 Salários' }],
    [{ text: '❓ Ajuda' }],
  ],
  resize_keyboard: true,
  one_time_keyboard: false,
};

async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string
): Promise<boolean> {
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'Markdown',
          reply_markup: REPLY_KEYBOARD,
        }),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

export default async function handler(req: any, res: any) {
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const update: TelegramUpdate = req.body;

    if (!update.message?.text || !update.message?.chat?.id) {
      return res.status(200).json({ ok: true });
    }

    const chatId = String(update.message.chat.id);
    const messageText = update.message.text;
    const senderName = [
      update.message.from.first_name,
      update.message.from.last_name,
    ]
      .filter(Boolean)
      .join(' ');

    const db = getAdminFirestore();

    // Look up user by chatId in the index collection
    const indexDoc = await db
      .collection('telegram_chat_index')
      .doc(chatId)
      .get();

    if (!indexDoc.exists) {
      return res.status(200).json({ ok: true });
    }

    const indexData = indexDoc.data()!;
    const { userId, botToken } = indexData;

    if (!userId || !botToken) {
      return res.status(200).json({ ok: true });
    }

    // Verify bot is still enabled
    const configDoc = await db
      .doc(`users/${userId}/settings/telegram`)
      .get();

    if (!configDoc.exists || !configDoc.data()?.enabled) {
      return res.status(200).json({ ok: true });
    }

    // Load user's finance data directly from Firestore
    const [txSnap, cardsSnap, purchasesSnap] = await Promise.all([
      db.collection('users').doc(userId).collection('transactions').get(),
      db.collection('users').doc(userId).collection('cards').get(),
      db.collection('users').doc(userId).collection('card_purchases').get(),
    ]);

    const transactions = txSnap.docs.map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        name: d.name || '',
        amount: Number(d.amount) || 0,
        type: d.type === 'salario' ? ('salario' as const) : ('gasto' as const),
        tag: d.tag || 'Geral',
        date: d.date || new Date().toISOString().split('T')[0],
        status: d.status || (d.type === 'salario' ? 'Recebido' : 'Pago'),
        notes: d.notes,
        cardId: d.cardId || undefined,
      };
    });

    const cards = cardsSnap.docs.map((doc) => {
      const d = doc.data();
      let dueDay = Number(d.dueDay);
      if (!dueDay) {
        dueDay =
          d.dueDate && typeof d.dueDate === 'string' && d.dueDate.includes('-')
            ? parseInt(d.dueDate.split('-')[2], 10)
            : parseInt(d.dueDate, 10) || 10;
      }
      return {
        id: doc.id,
        name: d.name || 'Cartão',
        currentInvoice: Number(d.currentInvoice) || 0,
        limit: Number(d.limit) || 0,
        dueDate: d.dueDate ? String(d.dueDate) : String(dueDay),
        dueDay: dueDay || 10,
        closingDay: Number(d.closingDay) || 1,
        tag: d.tag || 'Cartão de crédito',
        color: d.color || '#8a05be',
        paidThisMonth: !!d.paidThisMonth,
      };
    });

    const cardPurchases = purchasesSnap.docs.map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        cardId: d.cardId || '',
        name: d.name || '',
        totalAmount: Number(d.totalAmount) || 0,
        installmentAmount: Number(d.installmentAmount) || 0,
        installmentCount: Number(d.installmentCount) || 1,
        currentInstallment: Number(d.currentInstallment) || 1,
        purchaseDate:
          d.purchaseDate || new Date().toISOString().split('T')[0],
        billingDate: d.billingDate || new Date().toISOString().split('T')[0],
        purchaseGroupId: d.purchaseGroupId || doc.id,
        category: d.category,
        notes: d.notes,
      };
    });

    const snapshot: FinanceDataSnapshot = {
      transactions,
      cards,
      cardPurchases,
      userName: senderName,
    };

    const result = processTelegramQuery(messageText, snapshot);

    await sendTelegramMessage(botToken, chatId, result.text);

    // Log the interaction (fire-and-forget)
    const logsRef = db
      .collection('users')
      .doc(userId)
      .collection('telegram_logs');

    const now = new Date().toISOString();
    logsRef
      .add({ timestamp: now, type: 'in', message: messageText, from: senderName })
      .catch(() => {});
    logsRef
      .add({
        timestamp: now,
        type: 'out',
        message: result.text.substring(0, 500),
        from: 'bot',
      })
      .catch(() => {});

    return res.status(200).json({ ok: true });
  } catch (error: any) {
    console.error('Telegram webhook error:', error?.message || error);
    // Always return 200 so Telegram doesn't retry
    return res.status(200).json({ ok: true });
  }
}
