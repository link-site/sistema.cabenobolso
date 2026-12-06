import { CardPurchase } from '../types';
import {
  calculateBillingCycle,
  formatDateDisplay,
  parseDateMonthYear,
} from './formatters';

export interface DuplicateCandidate {
  name: string;
  amount: number; // valor da parcela (ou valor à vista)
  date: string; // YYYY-MM-DD (data da compra)
  installmentCount: number;
  currentInstallment: number;
  billingYear?: number;
  billingMonth?: number; // 0-indexed
}

export interface DuplicateMatch {
  existingId: string;
  existingName: string;
  existingAmount: number;
  existingDate: string;
  reason: string;
}

const STATEMENT_PREFIX_REGEX =
  /^(?:mp\s*\*|mercpago\s*\*|mercadopago\s*\*|pag\s*\*|pagseguro\s*\*|pg\s*\*|dl\s*\*|ec\s*\*|ifd\s*\*|ifood\s*\*|ebn\s*\*|payu\s*\*|compra\s+)/i;

const TRAILING_INSTALLMENT_REGEX = /\b(?:parc(?:ela)?\.?\s*)?\d{1,2}\s*[/\\-]\s*\d{1,2}\b/gi;

const STOP_WORDS = new Set([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'em',
  'com',
  'para',
  'por',
  'ltda',
  'eireli',
  'me',
  'epp',
  'sa',
  's',
  'a',
  'br',
  'brasil',
  'loja',
  'lojas',
  'comercio',
  'servicos',
  'pagamento',
  'compra',
]);

export function normalizeMerchantName(raw: string): string {
  return (raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(STATEMENT_PREFIX_REGEX, '')
    .replace(TRAILING_INSTALLMENT_REGEX, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getSignificantTokens(normalized: string): string[] {
  return normalized
    .split(' ')
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t) && !/^\d+$/.test(t));
}

export function areMerchantNamesSimilar(nameA: string, nameB: string): boolean {
  const normA = normalizeMerchantName(nameA);
  const normB = normalizeMerchantName(nameB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  if (normA.length >= 4 && normB.length >= 4) {
    if (normA.includes(normB) || normB.includes(normA)) return true;
  }

  const compactA = normA.replace(/\s+/g, '');
  const compactB = normB.replace(/\s+/g, '');
  if (compactA.length >= 5 && compactB.length >= 5) {
    if (compactA === compactB || compactA.includes(compactB) || compactB.includes(compactA)) {
      return true;
    }
  }

  const tokensA = getSignificantTokens(normA);
  const tokensB = getSignificantTokens(normB);
  if (tokensA.length === 0 || tokensB.length === 0) return false;

  const setB = new Set(tokensB);
  let overlap = 0;
  let hasStrongMatch = false;

  for (const tA of tokensA) {
    if (setB.has(tA)) {
      overlap++;
      if (tA.length >= 5) hasStrongMatch = true;
      continue;
    }
    const partial = tokensB.some(
      (tB) => tA.length >= 4 && tB.length >= 4 && (tA.includes(tB) || tB.includes(tA))
    );
    if (partial) {
      overlap++;
      if (tA.length >= 5) hasStrongMatch = true;
    }
  }

  const minLen = Math.min(tokensA.length, tokensB.length);
  if (overlap / minLen >= 0.5) return true;
  if (hasStrongMatch && minLen <= 2) return true;

  return false;
}

function parseIsoDateUtcMs(dateStr?: string): number | null {
  if (!dateStr) return null;
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  return Date.UTC(year, month, day);
}

function daysBetween(dateA?: string, dateB?: string): number | null {
  const msA = parseIsoDateUtcMs(dateA);
  const msB = parseIsoDateUtcMs(dateB);
  if (msA === null || msB === null) return null;
  return Math.abs(Math.round((msA - msB) / 86400000));
}

function amountsMatch(a: number, b: number, tolerance = 0.05): boolean {
  if (!isFinite(a) || !isFinite(b) || a <= 0 || b <= 0) return false;
  return Math.abs(a - b) <= tolerance;
}

/**
 * Checks whether a single candidate purchase already exists on the same card.
 * Handles:
 *  - Exact installment already launched (including auto-generated future installments like 2/6, 3/6...)
 *  - Same installment group with matching purchaseDate (±3 days) even if OCR misread the installment number
 *  - One-time purchase on the same date (±2 days) with matching amount and similar merchant name
 *  - Statement line matching an existing installment on the same billing month (if OCR dropped the x/y badge)
 */
export function findDuplicateCardPurchase(
  candidate: DuplicateCandidate,
  existingPurchases: CardPurchase[],
  cardId: string,
  closingDay: number,
  excludedIds?: Set<string>
): DuplicateMatch | null {
  if (!candidate.name?.trim() || !(candidate.amount > 0)) return null;

  const candTotal = Math.max(1, candidate.installmentCount || 1);
  const candCurrent = Math.max(1, Math.min(candTotal, candidate.currentInstallment || 1));

  const candCycle =
    candidate.billingYear !== undefined && candidate.billingMonth !== undefined
      ? { billingYear: candidate.billingYear, billingMonth: candidate.billingMonth }
      : candidate.date
      ? calculateBillingCycle(candidate.date, closingDay || 1)
      : null;

  const sameCard = existingPurchases.filter(
    (p) => p.cardId === cardId && (!excludedIds || !excludedIds.has(p.id))
  );

  // Pass 1: Installment purchases (highest precision)
  if (candTotal > 1) {
    for (const p of sameCard) {
      const pTotal = Math.max(1, p.installmentCount || 1);
      if (pTotal !== candTotal) continue;
      if (!amountsMatch(p.installmentAmount, candidate.amount)) continue;
      if (!areMerchantNamesSimilar(p.name, candidate.name)) continue;

      if (p.currentInstallment === candCurrent) {
        return {
          existingId: p.id,
          existingName: p.name,
          existingAmount: p.installmentAmount,
          existingDate: p.purchaseDate || p.billingDate,
          reason: `Parcela ${p.currentInstallment}/${pTotal} já lançada`,
        };
      }

      const diff = daysBetween(p.purchaseDate, candidate.date);
      if (diff !== null && diff <= 3) {
        return {
          existingId: p.id,
          existingName: p.name,
          existingAmount: p.installmentAmount,
          existingDate: p.purchaseDate || p.billingDate,
          reason: `Parcelamento ${pTotal}x já lançado`,
        };
      }
    }

    // Fallback: same billing month + similar name + same installment amount (even if installment count differed slightly)
    if (candCycle) {
      for (const p of sameCard) {
        if (!p.billingDate) continue;
        if (!amountsMatch(p.installmentAmount, candidate.amount)) continue;
        if (!areMerchantNamesSimilar(p.name, candidate.name)) continue;
        const parsedBilling = parseDateMonthYear(p.billingDate);
        if (
          parsedBilling.year === candCycle.billingYear &&
          parsedBilling.month === candCycle.billingMonth
        ) {
          return {
            existingId: p.id,
            existingName: p.name,
            existingAmount: p.installmentAmount,
            existingDate: p.purchaseDate || p.billingDate,
            reason:
              (p.installmentCount || 1) > 1
                ? `Parcela ${p.currentInstallment}/${p.installmentCount} já lançada nesta fatura`
                : 'Já lançada nesta fatura',
          };
        }
      }
    }

    return null;
  }

  // Pass 2: One-time (à vista) purchase matching exact/nearby purchaseDate (±2 days)
  for (const p of sameCard) {
    const pTotal = Math.max(1, p.installmentCount || 1);
    const compareAmt = pTotal === 1 ? p.totalAmount || p.installmentAmount : p.installmentAmount;
    if (!amountsMatch(compareAmt, candidate.amount)) continue;
    if (!areMerchantNamesSimilar(p.name, candidate.name)) continue;

    const diff = daysBetween(p.purchaseDate, candidate.date);
    if (diff !== null && diff <= 2) {
      return {
        existingId: p.id,
        existingName: p.name,
        existingAmount: compareAmt,
        existingDate: p.purchaseDate || p.billingDate,
        reason: `Já lançada em ${formatDateDisplay(p.purchaseDate || p.billingDate)}`,
      };
    }
  }

  // Pass 3: OCR dropped the x/y installment label, but an existing installment already sits in this exact billing cycle
  if (candCycle) {
    for (const p of sameCard) {
      if ((p.installmentCount || 1) <= 1 || !p.billingDate) continue;
      if (!amountsMatch(p.installmentAmount, candidate.amount)) continue;
      if (!areMerchantNamesSimilar(p.name, candidate.name)) continue;
      const parsedBilling = parseDateMonthYear(p.billingDate);
      if (
        parsedBilling.year === candCycle.billingYear &&
        parsedBilling.month === candCycle.billingMonth
      ) {
        return {
          existingId: p.id,
          existingName: p.name,
          existingAmount: p.installmentAmount,
          existingDate: p.purchaseDate || p.billingDate,
          reason: `Parcela ${p.currentInstallment}/${p.installmentCount} já lançada nesta fatura`,
        };
      }
    }
  }

  return null;
}

/**
 * Checks a batch of scanned purchases against existing card purchases, consuming each matched
 * existing one-time row once so genuinely repeated purchases on the same day aren't all suppressed.
 */
export function detectBatchDuplicates(
  candidates: DuplicateCandidate[],
  existingPurchases: CardPurchase[],
  cardId: string,
  closingDay: number
): (DuplicateMatch | null)[] {
  const consumedIds = new Set<string>();
  return candidates.map((cand) => {
    const match = findDuplicateCardPurchase(
      cand,
      existingPurchases,
      cardId,
      closingDay,
      consumedIds
    );
    if (match) {
      consumedIds.add(match.existingId);
    }
    return match;
  });
}
