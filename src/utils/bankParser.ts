import type { HouseholdImportRule } from '../types';
import { normalizeLearningString } from './normalization';

export interface ParsedBankRow {
  originalIndex: number;
  date: string;
  rawDescription: string;
  normalizedDescription: string;
  amount: number;
  isIncoming: boolean;
  confidenceScore: number;

  matchLevel: 'confirmed' | 'new_discovery' | 'needs_review' | 'no_match' | 'already_imported';
  matchedVia: string;
  aliasMatched?: string;
  historicalMin?: number;
  historicalMax?: number;
  isAmountNormal?: boolean;

  suggestedAccountId: string | null;
  selectedAccountId: string | null;
  isSuggestedBill: boolean;
  selectedAsBill: boolean;

  suggestedUserId: string | null;
  selectedUserId: string | null;
  isSuggestedIncome: boolean;
  selectedAsIncome: boolean;

  isRecognized: boolean;
}

export interface BankParseResult {
  suggestedIncomes: ParsedBankRow[];
  suggestedBills: ParsedBankRow[];
  otherTransactions: ParsedBankRow[];
  summary: {
    suggestedIncomesCount: number;
    suggestedCount: number;
    recognizedSuggestedCount: number;
    otherCount: number;
    unknownCount: number;
  };
}

export function parseBankAmount(rawAmount: string | number | boolean | null | undefined): number {
  if (typeof rawAmount === 'number') {
    return Number.isFinite(rawAmount) ? Math.round(rawAmount * 100) / 100 : NaN;
  }
  if (typeof rawAmount !== 'string') {
    return NaN;
  }

  const isNegative = /[-−–]/.test(rawAmount);
  const cleaned = rawAmount.replace(/[^0-9.,]/g, '');

  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');
  let numericStr: string;

  if (hasComma && hasDot) {
    numericStr = /,\d+$/.test(cleaned)
      ? cleaned.replace(/\./g, '').replace(',', '.')
      : cleaned.replace(/,/g, '');
  } else if (hasComma) {
    const parts = cleaned.split(',');
    numericStr = parts.length > 2 ? parts.join('') : cleaned.replace(',', '.');
  } else {
    const parts = cleaned.split('.');
    numericStr = parts.length > 2 ? parts.join('') : cleaned;
  }

  const rounded = Math.round(parseFloat(numericStr) * 100) / 100;
  return isNegative ? -rounded : rounded;
}

export function parseBankDate(rawDate: string | number | boolean | null | undefined): string {
  if (rawDate === null || rawDate === undefined || typeof rawDate === 'boolean') {
    return '';
  }

  const trimmedDate = typeof rawDate === 'string' ? rawDate.trim() : String(rawDate);
  const serial = typeof rawDate === 'number'
    ? rawDate
    : (/^\d{5}(\.\d+)?$/.test(trimmedDate) ? Number(trimmedDate) : NaN);

  if (serial >= 60 && serial <= 100000) {
    const utcMs = Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000;
    const d = new Date(utcMs);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  return trimmedDate;
}

export function normalizeBankString(str: string): string {
  const normalized = normalizeLearningString(str);
  if (!normalized) {
    return str.toUpperCase().trim().replace(/\s+/g, ' ');
  }
  return normalized;
}

export function parseBankData(
  jsonData: (string | number | boolean | null)[][],
  rules: HouseholdImportRule[],
  householdAccounts: { id: string; name: string }[],
  householdProfiles: { id: string; display_name?: string; email?: string }[] = [],
  knownBills: { accountId: string; defaultAmount: number; name: string }[] = [],
  knownIncomes: { userId: string; amount: number; name: string; payDate?: string }[] = []
): BankParseResult {
  const SYSTEM_BILLS_ALL = [
    'NETFLIX', 'HBO MAX', 'DISNEY', 'VIAPLAY', 'STORYTEL', 'BOOKBEAT', 'SPOTIFY',
    'FOLKSAM', 'IF', 'LÄNSFÖRSÄKRINGAR', 'HEDVIG',
    'CSN', 'SBAB', 'SANTANDER',
    'FORTUM', 'EON', 'VATTENFALL', 'SKELLEFTEÅ KRAFT', 'MÄLARENERGI', 'GÖTEBORG ENERGI', 'ÖRESUNDSKRAFT',
    'UNIONEN', 'KOMMUNAL', 'IF METALL', 'AKAVIA', 'VISION', 'ST',
    'TRANSPORTSTYRELSEN', 'EASYPARK', 'PARKSTER', 'CARPAY', 'VOLVO FINANS',
    'KLARNA', 'RESURS', 'SVEA BANK', 'IKANO', 'COLLECTOR', 'ANYFIN',
    'TELIA', 'TELE2', 'TRE', 'HALLON', 'VIMLA', 'BAHNHOF',
    'GOOGLE ONE', 'AMAZON', 'AUDIBLE'
  ];

  const SYSTEM_ALIASES: Record<string, string> = {
    'HBOMAX': 'HBO MAX',
    'GOOGLEONE': 'GOOGLE ONE',
    'GOOGLE': 'GOOGLE ONE',
    'LF FINANS': 'LÄNSFÖRSÄKRINGAR',
    'LF HYPOTEK': 'LÄNSFÖRSÄKRINGAR'
  };

  const MATCH_LEVEL_ORDER: Record<ParsedBankRow['matchLevel'], number> = {
    confirmed: 0,
    new_discovery: 1,
    needs_review: 2,
    no_match: 3,
    already_imported: 4
  };

  // 1. Detect Columns (reset per candidate row to avoid metadata leakage - SE-064)
  let dateIdx = 0;
  let descIdx = 1;
  let amountIdx = 2;
  let headerRowIdx = 0;

  for (const [i, row] of jsonData.slice(0, 20).entries()) {
    if (!row) continue;

    let rowDateIdx = -1;
    let rowDescIdx = -1;
    let rowAmountIdx = -1;

    for (const [j, cellVal] of row.entries()) {
      const cell = String(cellVal).toLowerCase();
      if (cell.includes('datum')) rowDateIdx = j;
      if (cell.includes('beskrivning') || cell.includes('text') || cell.includes('mottagare') || cell.includes('transaktion')) rowDescIdx = j;
      if (cell.includes('belopp') || cell.includes('summa') || cell.includes('kredit') || cell.includes('insättning') || cell.includes('uttag') || cell.includes('amount')) rowAmountIdx = j;
    }

    if (rowDateIdx !== -1 && rowDescIdx !== -1 && rowAmountIdx !== -1) {
      dateIdx = rowDateIdx;
      descIdx = rowDescIdx;
      amountIdx = rowAmountIdx;
      headerRowIdx = i;
      break;
    }
  }

  // Track already-known counts so legitimate identical transactions in the same file are not over-marked (EM-24)
  const remainingKnownIncomeCounts = new Map<string, number>();
  for (const inc of knownIncomes) {
    const key = `${inc.name.trim()}|${inc.payDate || ''}|${inc.amount}`;
    remainingKnownIncomeCounts.set(key, (remainingKnownIncomeCounts.get(key) || 0) + 1);
  }

  const parsedRows: ParsedBankRow[] = [];
  let unknownCount = 0;
  let recognizedSuggestedCount = 0;

  for (const [offset, row] of jsonData.slice(headerRowIdx + 1).entries()) {
    const i = headerRowIdx + 1 + offset;
    if (!row) continue;

    const rawDate = row[dateIdx];
    const rawDesc = row[descIdx];
    const rawAmount = row[amountIdx];

    if (!rawDesc) continue;

    const rawAmountNum = parseBankAmount(rawAmount);
    let isIncoming: boolean;
    if (rawAmountNum > 0) {
      isIncoming = true;
    } else if (rawAmountNum < 0) {
      isIncoming = false;
    } else {
      continue;
    }

    const amount = Math.abs(rawAmountNum);
    const trimmedDesc = String(rawDesc).trim();
    const hasAutogiro = trimmedDesc.toUpperCase().includes('AUTOGIRO');
    const normalized = normalizeBankString(trimmedDesc);
    const dateStr = parseBankDate(rawDate);

    // Check if already imported
    let alreadyBill = false;
    let alreadyIncome = false;
    if (!isIncoming) {
      alreadyBill = knownBills.some(b => b.name === trimmedDesc);
    } else {
      const incKey = `${trimmedDesc}|${dateStr}|${amount}`;
      const existingCount = remainingKnownIncomeCounts.get(incKey) || 0;
      if (existingCount > 0) {
        alreadyIncome = true;
        remainingKnownIncomeCounts.set(incKey, existingCount - 1);
      }
    }
    const isAlreadyImported = alreadyBill || alreadyIncome;

    let matchLevel: ParsedBankRow['matchLevel'] = isAlreadyImported ? 'already_imported' : 'no_match';
    let matchedVia = isAlreadyImported ? 'Finns redan i appen' : 'Ingen regel hittades';
    let aliasMatched: string | undefined;
    let isRecognized = isAlreadyImported;
    let suggestedAccount: string | null = null;
    let suggestedUser: string | null = null;
    let isSuggestedBill = false;
    let isSuggestedIncome = false;
    let highestConfidence = 0;

    // Check normalized aliases
    let searchString = normalized;
    const tokens = normalized.split(' ');
    for (const [alias, realName] of Object.entries(SYSTEM_ALIASES)) {
      if (searchString.includes(alias)) {
        searchString = realName;
        aliasMatched = `${alias} → ${realName}`;
        break;
      }
    }

    // 1. Household memory (unidirectional match with min length 3 - SE-047)
    let matchedRule: HouseholdImportRule | null = null;
    if (!isAlreadyImported) {
      for (const rule of rules) {
        const ruleKey = rule.search_string.trim().toUpperCase();
        if (ruleKey.length < 3) continue;
        if (!searchString.includes(ruleKey)) continue;
        if ((rule.is_bill && isIncoming) || (!rule.is_bill && !isIncoming)) {
          continue;
        }

        if (rule.usage_count > highestConfidence) {
          highestConfidence = rule.usage_count;
          matchedRule = rule;
        }
      }
    }

    if (matchedRule) {
      matchLevel = 'confirmed';
      matchedVia = `Tidigare import (${matchedRule.usage_count} gånger)`;
      isRecognized = true;
      const targetType = matchedRule.rule_target_type as string;
      if (matchedRule.is_bill && (targetType === 'ACCOUNT' || targetType === 'SYSTEM')) {
        isSuggestedBill = true;
        suggestedAccount = targetType === 'ACCOUNT' ? matchedRule.target_id : null;
      } else if (!matchedRule.is_bill && (targetType === 'USER' || targetType === 'SYSTEM')) {
        isSuggestedIncome = true;
        suggestedUser = targetType === 'USER' ? matchedRule.target_id : null;
      }
    } else if (!isAlreadyImported) {
      // 2. SYSTEM_BILLS (prefer exact match before token match so "IF METALL" does not match "IF")
      if (!isIncoming) {
        const sysMatch = SYSTEM_BILLS_ALL.find(sb => searchString === sb) || SYSTEM_BILLS_ALL.find(sb => tokens.includes(sb));
        if (sysMatch) {
          matchLevel = 'new_discovery';
          matchedVia = `SYSTEM-regel ${sysMatch}`;
          isSuggestedBill = true;
          isRecognized = true;
        }
      }

      // 3. Text patterns
      if (matchLevel === 'no_match') {
        if (isIncoming) {
          if (searchString.includes('LÖN') || searchString.includes('SALARY') || searchString.includes('LON') || searchString.includes('UTBETALNING') || searchString.includes('BARNBDR')) {
            isSuggestedIncome = true;
            matchLevel = 'needs_review';
            matchedVia = 'Textanalys (Lön/Utbetalning/Bidrag)';
          }
        } else {
          for (const acc of householdAccounts) {
            const accNameUpper = acc.name.trim().toUpperCase();
            if (accNameUpper.length > 0 && searchString.includes(accNameUpper)) {
              suggestedAccount = acc.id;
              isSuggestedBill = true;
              matchLevel = 'needs_review';
              matchedVia = `Textanalys (Kontonamn: ${acc.name})`;
              break;
            }
          }
          if (hasAutogiro) {
            isSuggestedBill = true;
            matchLevel = 'needs_review';
            matchedVia = 'Textanalys (Autogiro)';
          }
        }
      }
    }

    // Default target fallback
    if (!isIncoming && !suggestedAccount && isSuggestedBill && householdAccounts.length > 0) {
      suggestedAccount = householdAccounts[0].id;
    }
    if (isIncoming && !suggestedUser && isSuggestedIncome && householdProfiles.length > 0) {
      suggestedUser = householdProfiles[0].id;
    }

    if (!isRecognized) {
      unknownCount++;
    } else if (isSuggestedBill || isSuggestedIncome) {
      recognizedSuggestedCount++;
    }

    // Per-bill / per-income anomaly bounds (SE-064)
    let historicalMin: number | undefined;
    let historicalMax: number | undefined;
    let isAmountNormal = true;

    if (matchedRule) {
      const ruleKey = matchedRule.search_string.trim().toUpperCase();
      if (isSuggestedBill) {
        const matchingBills = knownBills.filter(b => normalizeBankString(b.name).includes(ruleKey));
        const avg = matchingBills.reduce((sum, b) => sum + b.defaultAmount, 0) / matchingBills.length;
        if (avg > 0) {
          historicalMin = Math.round(avg * 0.85);
          historicalMax = Math.round(avg * 1.15);
          if (amount < historicalMin || amount > historicalMax) {
            isAmountNormal = false;
          }
        }
      } else {
        const userIncomes = knownIncomes.filter(inc => inc.userId === suggestedUser);
        const nameMatched = userIncomes.filter(inc => normalizeBankString(inc.name).includes(ruleKey));
        const baseline = nameMatched.length > 0 ? nameMatched : userIncomes;
        const avg = baseline.reduce((sum, inc) => sum + inc.amount, 0) / baseline.length;
        if (avg > 0) {
          historicalMin = Math.round(avg * 0.85);
          historicalMax = Math.round(avg * 1.15);
          if (amount < historicalMin || amount > historicalMax) {
            isAmountNormal = false;
          }
        }
      }
    }

    parsedRows.push({
      originalIndex: i,
      date: dateStr,
      rawDescription: trimmedDesc,
      normalizedDescription: searchString,
      amount,
      isIncoming,
      confidenceScore: highestConfidence,

      matchLevel,
      matchedVia,
      aliasMatched,
      historicalMin,
      historicalMax,
      isAmountNormal,

      suggestedAccountId: suggestedAccount,
      selectedAccountId: suggestedAccount,
      isSuggestedBill: isSuggestedBill || alreadyBill,
      selectedAsBill: isSuggestedBill && (matchLevel === 'confirmed' || matchLevel === 'new_discovery'),

      suggestedUserId: suggestedUser,
      selectedUserId: suggestedUser,
      isSuggestedIncome: isSuggestedIncome || alreadyIncome,
      selectedAsIncome: isSuggestedIncome && matchLevel === 'confirmed',

      isRecognized
    });
  }

  const suggestedIncomes = parsedRows
    .filter(r => r.isSuggestedIncome)
    .sort((a, b) => MATCH_LEVEL_ORDER[a.matchLevel] - MATCH_LEVEL_ORDER[b.matchLevel]);

  const suggestedBills = parsedRows
    .filter(r => r.isSuggestedBill)
    .sort((a, b) => MATCH_LEVEL_ORDER[a.matchLevel] - MATCH_LEVEL_ORDER[b.matchLevel]);

  const otherTransactions = parsedRows
    .filter(r => !r.isSuggestedBill && !r.isSuggestedIncome)
    .sort((a, b) => b.amount - a.amount);

  return {
    suggestedIncomes,
    suggestedBills,
    otherTransactions,
    summary: {
      suggestedIncomesCount: suggestedIncomes.length,
      suggestedCount: suggestedBills.length,
      recognizedSuggestedCount,
      otherCount: otherTransactions.length,
      unknownCount
    }
  };
}
