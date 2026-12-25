import { describe, it, expect } from 'vitest';
import {
  normalizeBankString,
  parseBankAmount,
  parseBankData,
  parseBankDate
} from './bankParser';
import { normalizeLearningString } from './normalization';
import type { HouseholdImportRule } from '../types';

describe('bankParser & normalization', () => {
  it('should correctly identify incoming salaries based on text', () => {
    const rawData = [
      ['Datum', 'Beskrivning', 'Belopp', 'Saldo'],
      ['2026-06-25', 'LÖN', '25000,00', '35000,00'],
    ];

    const result = parseBankData(rawData, [], [], [], [], []);
    
    expect(result.suggestedIncomes.length).toBe(1);
    expect(result.suggestedIncomes[0].amount).toBe(25000);
    expect(result.suggestedIncomes[0].isIncoming).toBe(true);
    expect(result.suggestedIncomes[0].matchLevel).toBe('needs_review');
  });

  it('should correctly map SYSTEM_BILLS', () => {
    const rawData = [
      ['Datum', 'Beskrivning', 'Belopp', 'Saldo'],
      ['2026-06-20', 'NETFLIX.COM', '-109,00', '10000,00'],
    ];

    const result = parseBankData(rawData, [], [], [], [], []);
    
    expect(result.suggestedBills.length).toBe(1);
    expect(result.suggestedBills[0].amount).toBe(109);
    expect(result.suggestedBills[0].isIncoming).toBe(false);
    expect(result.suggestedBills[0].matchLevel).toBe('new_discovery');
    expect(result.suggestedBills[0].normalizedDescription).toBe('NETFLIX');
  });

  it('should prioritize household import rules over system rules', () => {
    const rawData = [
      ['Datum', 'Beskrivning', 'Belopp', 'Saldo'],
      ['2026-06-20', 'HBO MAX', '-89.00', '10000.00'],
    ];

    const rules: HouseholdImportRule[] = [{
      id: 'r1',
      household_id: 'hh1',
      search_string: 'HBO MAX',
      target_id: 'acc1',
      rule_target_type: 'ACCOUNT',
      is_bill: true,
      rule_type: 'USER',
      usage_count: 5,
      matched_examples: [],
      last_seen_at: '2026-06-20'
    }];

    const result = parseBankData(rawData, rules, [{id: 'acc1', name: 'Mitt konto'}], [], [], []);
    
    expect(result.suggestedBills.length).toBe(1);
    expect(result.suggestedBills[0].matchLevel).toBe('confirmed');
    expect(result.suggestedBills[0].suggestedAccountId).toBe('acc1');
    expect(result.suggestedBills[0].amount).toBe(89);
  });
  
  it('should ignore already imported bills', () => {
    const rawData = [
      ['Datum', 'Beskrivning', 'Belopp'],
      ['2026-06-20', 'NETFLIX', '-109.00'],
    ];
    
    const knownBills = [{ accountId: 'acc1', defaultAmount: 109, name: 'NETFLIX' }];
    
    const result = parseBankData(rawData, [], [], [], knownBills, []);
    
    expect(result.suggestedBills.length).toBe(1);
    expect(result.suggestedBills[0].matchLevel).toBe('already_imported');
  });

  it('SE-036: parses international dot decimals, Swedish comma decimals, thousands separators, and Unicode minus signs', () => {
    const rawData = [
      ['Datum', 'Beskrivning', 'Belopp'],
      ['2026-06-20', 'SPOTIFY', '-149.00'],
      ['2026-06-21', 'TELIA', '−250,50'],   // Unicode minus U+2212
      ['2026-06-22', 'FORTUM', '–1 234,56 kr'], // En-dash U+2013 + space thousands
      ['2026-06-23', 'KLARNA', '-1,250.75'], // US comma thousands + dot decimal
      ['2026-06-24', 'SBAB', '-1.250,25'],   // EU dot thousands + comma decimal
      ['2026-06-25', 'LÖN', '32 500,00'],
    ];
    const result = parseBankData(rawData, [], [{ id: 'acc1', name: 'Huskonto' }], [{ id: 'u1', display_name: 'Anna' }], [], []);
    const byDesc = new Map(result.suggestedBills.map(r => [r.rawDescription, r]));
    expect(byDesc.get('SPOTIFY')?.amount).toBe(149);
    expect(byDesc.get('SPOTIFY')?.isIncoming).toBe(false);
    expect(byDesc.get('TELIA')?.amount).toBe(250.5);
    expect(byDesc.get('TELIA')?.isIncoming).toBe(false);
    expect(byDesc.get('FORTUM')?.amount).toBe(1234.56);
    expect(byDesc.get('FORTUM')?.isIncoming).toBe(false);
    expect(byDesc.get('KLARNA')?.amount).toBe(1250.75);
    expect(byDesc.get('SBAB')?.amount).toBe(1250.25);
    expect(result.suggestedIncomes[0].amount).toBe(32500);
  });

  it('SE-046: converts Excel serial date numbers (including leap years) into YYYY-MM-DD', () => {
    // 46123 = 2026-04-11, 45351 = 2024-02-29 (leap day)
    const rawData = [
      ['Datum', 'Beskrivning', 'Belopp'],
      [46123, 'LÖN APRIL', 25000],
      [45351, 'LÖN SKOTTÅR', 26000],
      ['2026-05-25', 'LÖN MAJ', 27000],
      ['', 'LÖN TOM', 1000]
    ];
    const result = parseBankData(rawData, [], [], [{ id: 'u1', display_name: 'Anna' }], [], []);
    const byDesc = new Map(result.suggestedIncomes.map(r => [r.rawDescription, r]));
    expect(byDesc.get('LÖN APRIL')?.date).toBe('2026-04-11');
    expect(byDesc.get('LÖN SKOTTÅR')?.date).toBe('2024-02-29');
    expect(byDesc.get('LÖN MAJ')?.date).toBe('2026-05-25');
    expect(byDesc.get('LÖN TOM')?.date).toBe('');
  });

  it('SE-047: uses unidirectional matching with min length 3 and handles SYSTEM rule_target_type', () => {
    const rules: HouseholdImportRule[] = [
      {
        id: 'r_ica',
        household_id: 'hh1',
        search_string: 'ICA FÖRSÄKRING',
        target_id: 'acc1',
        rule_target_type: 'ACCOUNT',
        is_bill: true,
        rule_type: 'USER',
        usage_count: 5,
        matched_examples: [],
        last_seen_at: '2026-06-01'
      },
      {
        id: 'r_short',
        household_id: 'hh1',
        search_string: 'AB',
        target_id: 'acc1',
        rule_target_type: 'ACCOUNT',
        is_bill: true,
        rule_type: 'USER',
        usage_count: 10,
        matched_examples: [],
        last_seen_at: '2026-06-01'
      },
      {
        id: 'r_sys',
        household_id: 'hh1',
        search_string: 'BYGGMAX FAKTURA',
        target_id: null as unknown as string,
        rule_target_type: 'SYSTEM' as unknown as 'ACCOUNT',
        is_bill: true,
        rule_type: 'SYSTEM',
        usage_count: 3,
        matched_examples: [],
        last_seen_at: '2026-06-01'
      }
    ];
    const rawData = [
      ['Datum', 'Beskrivning', 'Belopp'],
      ['2026-06-01', 'ICA', '-350,00'],
      ['2026-06-02', 'BYGGMAX FAKTURA 123', '-890,00'],
      ['2026-06-03', 'KABELSHOPPEN', '-99,00']
    ];
    const result = parseBankData(rawData, rules, [{ id: 'acc1', name: 'Huskonto' }], [], [], []);
    // "ICA" must NOT match "ICA FÖRSÄKRING", "KABELSHOPPEN" must NOT match "AB"
    expect(result.otherTransactions.some(r => r.rawDescription === 'ICA')).toBe(true);
    expect(result.otherTransactions.some(r => r.rawDescription === 'KABELSHOPPEN')).toBe(true);
    // "BYGGMAX FAKTURA 123" MUST match SYSTEM rule and land in suggestedBills!
    const bygg = result.suggestedBills.find(r => r.rawDescription === 'BYGGMAX FAKTURA 123');
    expect(bygg).toBeDefined();
    expect(bygg?.isSuggestedBill).toBe(true);
    expect(bygg?.suggestedAccountId).toBe('acc1');
  });

  it('SE-048: normalization preserves TELECOM/WELCOME/INCOME/ABONNEMANG and detects AUTOGIRO before stripping', () => {
    expect(normalizeLearningString('TELECOM ABONNEMANG AB')).toBe('TELECOM ABONNEMANG');
    expect(normalizeLearningString('WELCOME INCOME.COM')).toBe('WELCOME INCOME');
    expect(normalizeLearningString('TELIA AUTOGIRO')).toBe('TELIA');

    const rawData = [
      ['Datum', 'Beskrivning', 'Belopp'],
      ['2026-06-15', 'OKÄND LEVERANTÖR AUTOGIRO', '-450,00']
    ];
    const result = parseBankData(rawData, [], [{ id: 'acc1', name: 'Huskonto' }], [], [], []);
    expect(result.suggestedBills).toHaveLength(1);
    expect(result.suggestedBills[0].matchLevel).toBe('needs_review');
    expect(result.suggestedBills[0].matchedVia).toBe('Textanalys (Autogiro)');
  });

  it('SE-064: resets header column indices per row and computes anomaly bounds per matched bill (not whole account)', () => {
    const rawData = [
      ['Exportdatum: 2026-06-30', 'Konto: Huskonto', ''],
      ['Valuta: SEK', 'Period: Juni', ''],
      ['Transaktionsdatum', 'Text', 'Belopp'],
      ['2026-06-20', 'NETFLIX', '-169,00']
    ];
    const rules: HouseholdImportRule[] = [{
      id: 'r_nf',
      household_id: 'hh1',
      search_string: 'NETFLIX',
      target_id: 'acc1',
      rule_target_type: 'ACCOUNT',
      is_bill: true,
      rule_type: 'USER',
      usage_count: 5,
      matched_examples: [],
      last_seen_at: '2026-06-01'
    }];
    // Same account has Hyra 12000 kr and Netflix 169 kr — Netflix 169 kr MUST be normal (not compared against 6085 avg!)
    const knownBills = [
      { accountId: 'acc1', defaultAmount: 12000, name: 'Hyra' },
      { accountId: 'acc1', defaultAmount: 169, name: 'Netflix Abonnemang' }
    ];
    const result = parseBankData(rawData, rules, [{ id: 'acc1', name: 'Huskonto' }], [], knownBills, []);
    expect(result.suggestedBills).toHaveLength(1);
    expect(result.suggestedBills[0].date).toBe('2026-06-20');
    expect(result.suggestedBills[0].isAmountNormal).toBe(true);
    expect(result.suggestedBills[0].historicalMin).toBe(Math.round(169 * 0.85));
    expect(result.suggestedBills[0].historicalMax).toBe(Math.round(169 * 1.15));
  });

  it('SE-070 & EM-24: handles normalized aliases cleanly and distinguishes duplicate file re-import from two legitimate identical transactions', () => {
    const rawData = [
      ['Datum', 'Beskrivning', 'Belopp'],
      ['2026-06-10', 'NETFLIX.COM', '-169,00'],
      ['2026-06-10', 'NETFLIX*', '-169,00'],
      ['2026-06-15', 'HBOMAX', '-109,00'],
      ['2026-06-25', 'LÖN EXTRA', '1500,00'],
      ['2026-06-25', 'LÖN EXTRA', '1500,00']
    ];
    // One 'LÖN EXTRA' 1500 on 2026-06-25 already exists in DB -> first row is already_imported, second identical row in same file is legitimate (NOT falsely marked already_imported!)
    const knownIncomes = [{ userId: 'u1', amount: 1500, name: 'LÖN EXTRA', payDate: '2026-06-25' }];
    const result = parseBankData(rawData, [], [{ id: 'acc1', name: 'Huskonto' }], [{ id: 'u1', display_name: 'Anna' }], [], knownIncomes);

    const hbo = result.suggestedBills.find(r => r.rawDescription === 'HBOMAX');
    expect(hbo?.normalizedDescription).toBe('HBO MAX');
    expect(hbo?.aliasMatched).toBe('HBOMAX → HBO MAX');

    const extraIncomes = result.suggestedIncomes.filter(r => r.rawDescription === 'LÖN EXTRA');
    expect(extraIncomes).toHaveLength(2);
    expect(extraIncomes.filter(r => r.matchLevel === 'already_imported')).toHaveLength(1);
    expect(extraIncomes.filter(r => r.matchLevel !== 'already_imported')).toHaveLength(1);
  });

  it('covers all parseBankAmount, parseBankDate, normalizeLearningString, and normalizeBankString boundary cases', () => {
    // normalizeLearningString boundaries
    expect(normalizeLearningString('')).toBeNull();
    expect(normalizeLearningString('AB')).toBeNull();
    expect(normalizeLearningString('A B')).toBe('A B');
    expect(normalizeLearningString('  ab  aktiebolag sverige bg pg kortköp korttransaktion överföring swish betalning konto inc llc .com  ')).toBeNull();
    expect(normalizeLearningString('ÖVERFÖRING ÅÄÖ-99!!')).toBe('ÅÄÖ 99');
    expect(normalizeLearningString('AB.COM')).toBeNull();
    // Preserves space when removing .COM between tokens, collapses multiple spaces, and does NOT strip .COM inside a word
    expect(normalizeLearningString('NETFLIX.COM*SE')).toBe('NETFLIX SE');
    expect(normalizeLearningString('TELIA   MOBIL')).toBe('TELIA MOBIL');
    expect(normalizeLearningString('FOO.COMX')).toBe('FOO COMX');

    // normalizeBankString boundaries
    expect(normalizeBankString('')).toBe('');
    expect(normalizeBankString('  ab  ')).toBe('AB');
    expect(normalizeBankString('  A   .  ')).toBe('A .');

    // parseBankAmount boundaries
    expect(parseBankAmount(123.456)).toBe(123.46);
    expect(parseBankAmount(-0.125)).toBe(-0.12);
    expect(parseBankAmount(Infinity)).toBeNaN();
    expect(parseBankAmount(NaN)).toBeNaN();
    expect(parseBankAmount(true)).toBeNaN();
    expect(parseBankAmount(null)).toBeNaN();
    expect(parseBankAmount(undefined)).toBeNaN();
    expect(parseBankAmount('   ')).toBeNaN();
    expect(parseBankAmount('abc')).toBeNaN();
    expect(parseBankAmount('...')).toBeNaN();
    expect(parseBankAmount('1,234,567')).toBe(1234567);
    expect(parseBankAmount('1.234.567')).toBe(1234567);
    expect(parseBankAmount('100')).toBe(100);
    expect(parseBankAmount('-100')).toBe(-100);
    expect(parseBankAmount('−100.5')).toBe(-100.5);
    expect(parseBankAmount('–100,25')).toBe(-100.25);

    // parseBankDate boundaries
    expect(parseBankDate(null)).toBe('');
    expect(parseBankDate(undefined)).toBe('');
    expect(parseBankDate('')).toBe('');
    expect(parseBankDate(true)).toBe('');
    expect(parseBankDate(59)).toBe('59');
    expect(parseBankDate(60)).toBe('1900-02-28');
    expect(parseBankDate(46025)).toBe('2026-01-03');
    expect(parseBankDate(100000)).toBe('2173-10-14');
    expect(parseBankDate(100001)).toBe('100001');
    expect(parseBankDate(Infinity)).toBe('Infinity');
    expect(parseBankDate('  46123  ')).toBe('2026-04-11');
    expect(parseBankDate('46123.75')).toBe('2026-04-11');
    expect(parseBankDate('100')).toBe('100');
    expect(parseBankDate('+46123')).toBe('+46123');
    expect(parseBankDate('46123e0')).toBe('46123e0');
    expect(parseBankDate('046123')).toBe('046123');
    expect(parseBankDate('146123')).toBe('146123');
    expect(parseBankDate('461231')).toBe('461231');
    expect(parseBankDate('x46123')).toBe('x46123');
    expect(parseBankDate('46123x')).toBe('46123x');
    expect(parseBankDate('  2026-01-05  ')).toBe('2026-01-05');
  });

  it('covers header detection variants with non-default column orders, fallback, rule priorities, text patterns, anomalies, sorting, and summary counts', () => {
    // 3-argument call exercises all default empty arrays (income + confirmed bill kills ["Stryker was here"] defaults!)
    const minimalRules: HouseholdImportRule[] = [
      { id: 'r_m', household_id: 'hh1', search_string: 'ELBOLAG', target_id: 'acc1', rule_target_type: 'ACCOUNT', is_bill: true, rule_type: 'USER', usage_count: 1, matched_examples: [], last_seen_at: '' },
      { id: 'r_mi', household_id: 'hh1', search_string: 'SYSINC', target_id: 'wrong_u', rule_target_type: 'SYSTEM' as unknown as 'USER', is_bill: false, rule_type: 'SYSTEM', usage_count: 1, matched_examples: [], last_seen_at: '' }
    ];
    const minimalRes = parseBankData(
      [
        ['Datum', 'Beskrivning', 'Belopp'],
        ['2026-06-01', 'ELBOLAG', -500],
        ['2026-06-02', 'SYSINC', 1000]
      ],
      minimalRules,
      []
    );
    expect(minimalRes.suggestedBills).toHaveLength(1);
    expect(minimalRes.suggestedBills[0].originalIndex).toBe(1);
    expect(minimalRes.suggestedIncomes).toHaveLength(1);
    expect(minimalRes.suggestedIncomes[0].originalIndex).toBe(2);
    expect(minimalRes.suggestedIncomes[0].suggestedUserId).toBeNull();
    expect(minimalRes.suggestedIncomes[0].historicalMin).toBeUndefined();

    // Header fallback when no header matches + empty/null/zero/NaN rows + sorting otherTransactions descending
    const fallbackRows: (string | number | boolean | null)[][] = [
      ['ColA', 'ColB', 'ColC'],
      ['2026-06-01', '  SPOTIFY  ', -119],
      [],
      null as unknown as (string | number | boolean | null)[],
      ['2026-06-02', '', -50],
      ['2026-06-03', 'ZERO', 0],
      ['2026-06-04', 'BADAMT', 'n/a'],
      ['2026-06-05', 'OTHER SMALL', -100],
      ['2026-06-06', 'OTHER BIG', -500]
    ];
    const fbRes = parseBankData(fallbackRows, [], [], [], [], []);
    expect(fbRes.suggestedBills).toHaveLength(1);
    expect(fbRes.suggestedBills[0].originalIndex).toBe(1);
    expect(fbRes.suggestedBills[0].rawDescription).toBe('SPOTIFY');
    expect(fbRes.otherTransactions.map(r => r.amount)).toEqual([500, 100]);
    expect(fbRes.otherTransactions[0].originalIndex).toBe(8);
    expect(fbRes.otherTransactions[1].originalIndex).toBe(7);
    expect(fbRes.otherTransactions[0].matchedVia).toBe('Ingen regel hittades');
    expect(fbRes.summary).toEqual({
      suggestedIncomesCount: 0,
      suggestedCount: 1,
      recognizedSuggestedCount: 1,
      otherCount: 2,
      unknownCount: 2
    });

    // Non-default column order [Saldo, Belopp, Beskrivning, Datum] + partial metadata rows (missing 1 of 3 cols)
    const reversedHeaders: Array<[string, string, string]> = [
      ['DATUM', 'Beskrivning', 'Belopp'],
      ['datum', 'Text', 'Summa'],
      ['Datum', 'Mottagare', 'Kredit'],
      ['Datum', 'Transaktion', 'Insättning'],
      ['Datum', 'Text', 'Uttag'],
      ['Datum', 'Text', 'Amount']
    ];
    for (const [dH, descH, amtH] of reversedHeaders) {
      const resH = parseBankData(
        [
          null as unknown as (string | number | boolean | null)[],
          [null, 'Belopp only', '', ''],
          ['', 'Belopp', 'Datum', ''],      // missing desc
          ['', 'Belopp', '', 'Text'],       // missing date
          ['', '', 'Datum', 'Text'],        // missing amount
          ['Saldo', amtH, descH, dH],
          ['1000', '-169,00', 'NETFLIX', '2026-06-01']
        ],
        [],
        []
      );
      expect(resH.suggestedBills).toHaveLength(1);
      expect(resH.suggestedBills[0].date).toBe('2026-06-01');
      expect(resH.suggestedBills[0].amount).toBe(169);
    }

    // Header at index 19 IS detected (non-default order); header at index 20 is NOT detected (falls back to 0,1,2)
    const headerAt19: (string | number | boolean | null)[][] = Array.from({ length: 19 }, () => ['x', 'y', 'z', 'w']);
    headerAt19.push(['Saldo', 'Belopp', 'Text', 'Datum'], ['999', '-169', 'NETFLIX', '2026-06-19']);
    const res19 = parseBankData(headerAt19, [], []);
    expect(res19.suggestedBills).toHaveLength(1);
    expect(res19.suggestedBills[0].date).toBe('2026-06-19');

    const headerAt20: (string | number | boolean | null)[][] = Array.from({ length: 20 }, () => ['x', 'y', 'z', 'w']);
    headerAt20.push(['Saldo', 'Belopp', 'Text', 'Datum'], ['2026-06-20', 'NETFLIX', -169, 'extra']);
    const res20 = parseBankData(headerAt20, [], []);
    expect(res20.suggestedBills).toHaveLength(1);
    expect(res20.suggestedBills[0].date).toBe('2026-06-20');

    // Rules: min length 3 (exact 3 works!), trimmed search_string, direction mismatch, tiebreak (> keeps first),
    // USER income rule, SYSTEM income rule, unknown target_type (ignored), anomaly exact boundary checks!
    const rules: HouseholdImportRule[] = [
      { id: 'r_len3', household_id: 'hh1', search_string: '  EL3  ', target_id: 'acc1', rule_target_type: 'ACCOUNT', is_bill: true, rule_type: 'USER', usage_count: 2, matched_examples: [], last_seen_at: '' },
      { id: 'r_low', household_id: 'hh1', search_string: 'VATTENFALL', target_id: 'acc1', rule_target_type: 'ACCOUNT', is_bill: true, rule_type: 'USER', usage_count: 2, matched_examples: [], last_seen_at: '' },
      { id: 'r_high', household_id: 'hh1', search_string: 'VATTENFALL', target_id: 'acc2', rule_target_type: 'ACCOUNT', is_bill: true, rule_type: 'USER', usage_count: 5, matched_examples: [], last_seen_at: '' },
      { id: 'r_tie', household_id: 'hh1', search_string: 'VATTENFALL', target_id: 'acc1', rule_target_type: 'ACCOUNT', is_bill: true, rule_type: 'USER', usage_count: 5, matched_examples: [], last_seen_at: '' },
      { id: 'r_zero', household_id: 'hh1', search_string: 'ZEROBILL', target_id: 'acc1', rule_target_type: 'ACCOUNT', is_bill: true, rule_type: 'USER', usage_count: 2, matched_examples: [], last_seen_at: '' },
      { id: 'r_unknown_type', household_id: 'hh1', search_string: 'WEIRDRULE', target_id: 'acc1', rule_target_type: 'UNKNOWN' as unknown as 'ACCOUNT', is_bill: true, rule_type: 'USER', usage_count: 2, matched_examples: [], last_seen_at: '' },
      { id: 'r_unknown_inc', household_id: 'hh1', search_string: 'WEIRDINC', target_id: 'u1', rule_target_type: 'UNKNOWN' as unknown as 'USER', is_bill: false, rule_type: 'USER', usage_count: 2, matched_examples: [], last_seen_at: '' },
      { id: 'r_already', household_id: 'hh1', search_string: 'ALREADYBILL', target_id: 'acc1', rule_target_type: 'ACCOUNT', is_bill: true, rule_type: 'USER', usage_count: 8, matched_examples: [], last_seen_at: '' },
      { id: 'r_sys_bill_wrong', household_id: 'hh1', search_string: 'SYSBILL', target_id: 'wrong_acc', rule_target_type: 'SYSTEM' as unknown as 'ACCOUNT', is_bill: true, rule_type: 'SYSTEM', usage_count: 3, matched_examples: [], last_seen_at: '' },
      { id: 'r_inc', household_id: 'hh1', search_string: 'ARBETSGIVARE', target_id: 'u2', rule_target_type: 'USER', is_bill: false, rule_type: 'USER', usage_count: 4, matched_examples: [], last_seen_at: '' },
      { id: 'r_sys_inc', household_id: 'hh1', search_string: 'BIDRAGET', target_id: 'wrong_user', rule_target_type: 'SYSTEM' as unknown as 'USER', is_bill: false, rule_type: 'SYSTEM', usage_count: 1, matched_examples: [], last_seen_at: '' },
      { id: 'r_inc_zero', household_id: 'hh1', search_string: 'ZEROINC', target_id: 'u3', rule_target_type: 'USER', is_bill: false, rule_type: 'USER', usage_count: 1, matched_examples: [], last_seen_at: '' },
      { id: 'r_dir', household_id: 'hh1', search_string: 'DIRECTIONTEST', target_id: 'acc1', rule_target_type: 'ACCOUNT', is_bill: true, rule_type: 'USER', usage_count: 9, matched_examples: [], last_seen_at: '' },
      { id: 'r_dir2', household_id: 'hh1', search_string: 'DIRECTIONOUT', target_id: 'u1', rule_target_type: 'USER', is_bill: false, rule_type: 'USER', usage_count: 9, matched_examples: [], last_seen_at: '' }
    ];

    const accounts = [
      { id: 'acc1', name: 'Huskonto' },
      { id: 'acc2', name: '  Matkonto  ' },
      { id: 'acc_empty', name: '   ' }
    ];
    const profiles = [
      { id: 'u1', display_name: 'Anna' },
      { id: 'u2', display_name: 'Erik' },
      { id: 'u3', display_name: 'Zero' }
    ];
    const knownBills = [
      { accountId: 'acc2', defaultAmount: 800, name: 'Vattenfall El A' },
      { accountId: 'acc2', defaultAmount: 1200, name: 'Vattenfall El B' }, // avg = 1000 (2 bills kills / -> *!)
      { accountId: 'acc1', defaultAmount: 500, name: 'EL3 Energi' },       // tests trimmed ruleKey in anomaly match!
      { accountId: 'acc1', defaultAmount: 0, name: 'ZeroBill' },
      { accountId: 'acc1', defaultAmount: 200, name: 'ALREADYBILL' }
    ];
    const knownIncomes = [
      { userId: 'u2', amount: 25000, name: 'Arbetsgivare Lön 1', payDate: '2026-04-25' },
      { userId: 'u2', amount: 35000, name: 'Arbetsgivare Lön 2', payDate: '2026-05-25' }, // avg = 30000 (min 25500, max 34500)
      { userId: 'u2', amount: 500, name: 'Annan Bonus', payDate: '2026-05-25' },           // excluded by nameMatched filter!
      { userId: 'u1', amount: 1500, name: 'Annan A', payDate: '2026-05-25' },
      { userId: 'u1', amount: 2500, name: 'Annan B', payDate: '2026-05-25' }, // avg = 2000 (min 1700, max 2300)
      { userId: 'u3', amount: 0, name: 'ZeroInc' },
      { userId: 'u4', amount: 500, name: '  DUPINC  ' },
      { userId: 'u4', amount: 500, name: 'DUPINC' } // 2 identical known incomes without payDate
    ];

    // Put needs_review & already_imported BEFORE confirmed & new_discovery so sort comparators are strictly tested!
    const complexRows: (string | number | boolean | null)[][] = [
      ['Datum', 'Beskrivning', 'Belopp'],
      ['2026-06-10', 'MATKONTO ÖVERF', -2000],           // needs_review bill (account name with spaces trimmed!)
      ['2026-06-10', 'ALREADYBILL', -200],               // already_imported bill (must NOT be overridden by r_already!)
      ['2026-06-06', 'SALARY MAY', 28000],               // needs_review income
      ['', 'DUPINC', 500],                               // already_imported income #1 (no payDate)
      ['', 'DUPINC', 500],                               // already_imported income #2 (verifies count increment!)
      ['2026-06-13', 'KORTKÖP NETFLIX 123', -169],       // new_discovery via token match!
      ['2026-06-13', 'NETFLIX AUTOGIRO', -169],          // new_discovery MUST NOT be overwritten by AUTOGIRO text pattern!
      ['2026-06-13', 'NETFLIX REFUND', 169],             // incoming NETFLIX MUST NOT trigger SYSTEM_BILLS!
      ['2026-06-01', 'SYSBILL OK', -300],                // SYSTEM bill ignores wrong_acc -> fallback acc1!
      ['2026-06-01', 'VATTENFALL LOW', -849],            // confirmed bill: 849 < 850 -> anomaly
      ['2026-06-01', 'VATTENFALL MIN', -850],            // confirmed bill: 850 === min -> normal
      ['2026-06-01', 'VATTENFALL MAX', -1150],           // confirmed bill: 1150 === max -> normal
      ['2026-06-01', 'VATTENFALL HIGH', -1151],          // confirmed bill: 1151 > 1150 -> anomaly
      ['2026-06-01', 'EL3 AB', -500],                    // confirmed bill: exact 3-char ruleKey + trimmed anomaly bounds
      ['2026-06-01', 'ZEROBILL', -100],                  // confirmed bill: avg === 0 -> no bounds
      ['2026-06-01', 'WEIRDRULE', -100],                 // confirmed unknown bill target_type -> lands in other
      ['2026-06-01', 'WEIRDINC', 100],                   // confirmed unknown income target_type -> lands in other
      ['2026-06-02', 'ARBETSGIVARE LOW', 25499],         // confirmed income: < 25500 -> anomaly
      ['2026-06-02', 'ARBETSGIVARE MIN', 25500],         // confirmed income: === 25500 -> normal
      ['2026-06-02', 'ARBETSGIVARE MAX', 34500],         // confirmed income: === 34500 -> normal
      ['2026-06-02', 'ARBETSGIVARE HIGH', 34501],        // confirmed income: > 34500 -> anomaly
      ['2026-06-03', 'BIDRAGET JUNI', 1250],             // SYSTEM income -> fallback u1 (ignores wrong_user!), baseline userIncomes (avg 2000) -> anomaly
      ['2026-06-03', 'ZEROINC', 100],                    // confirmed income: avg === 0 -> no bounds
      ['2026-06-04', 'DIRECTIONTEST', 100],              // direction mismatch -> other
      ['2026-06-05', 'DIRECTIONOUT', -100],              // direction mismatch -> other
      ['2026-06-07', 'LON EXTRA', 5000],                 // text pattern LON
      ['2026-06-08', 'UTBETALNING FK', 3000],            // text pattern UTBETALNING
      ['2026-06-09', 'BARNBDR', 1250],                   // text pattern BARNBDR
      ['2026-06-11', 'LF FINANS', -300],                 // alias LF FINANS -> LÄNSFÖRSÄKRINGAR
      ['2026-06-12', 'GOOGLE', -29],                     // alias GOOGLE -> GOOGLE ONE
      ['2026-06-14', 'RANDOM CAFE', -45]                 // truly unknown -> other (empty acc name must NOT match!)
    ];

    const res = parseBankData(complexRows, rules, accounts, profiles, knownBills, knownIncomes);

    const byBill = new Map(res.suggestedBills.map(r => [r.rawDescription, r]));
    const byInc = new Map(res.suggestedIncomes.map(r => [r.rawDescription, r]));

    expect(byBill.get('VATTENFALL LOW')?.suggestedAccountId).toBe('acc2'); // r_high won over r_low and kept tie against r_tie!
    expect(byBill.get('VATTENFALL LOW')?.confidenceScore).toBe(5);
    expect(byBill.get('VATTENFALL LOW')?.matchedVia).toBe('Tidigare import (5 gånger)');
    expect(byBill.get('VATTENFALL LOW')?.isAmountNormal).toBe(false);
    expect(byBill.get('VATTENFALL MIN')?.isAmountNormal).toBe(true);
    expect(byBill.get('VATTENFALL MAX')?.isAmountNormal).toBe(true);
    expect(byBill.get('VATTENFALL HIGH')?.isAmountNormal).toBe(false);
    expect(byBill.get('VATTENFALL LOW')?.historicalMin).toBe(850);
    expect(byBill.get('VATTENFALL LOW')?.historicalMax).toBe(1150);
    expect(byBill.get('VATTENFALL LOW')?.selectedAsBill).toBe(true);
    expect(byBill.get('EL3 AB')?.matchLevel).toBe('confirmed');
    expect(byBill.get('EL3 AB')?.historicalMin).toBe(425);
    expect(byBill.get('SYSBILL OK')?.suggestedAccountId).toBe('acc1');
    expect(byBill.get('ZEROBILL')?.historicalMin).toBeUndefined();
    expect(byBill.get('ALREADYBILL')?.matchLevel).toBe('already_imported');
    expect(byBill.get('ALREADYBILL')?.matchedVia).toBe('Finns redan i appen');
    expect(byBill.get('ALREADYBILL')?.selectedAsBill).toBe(false);
    expect(byBill.get('KORTKÖP NETFLIX 123')?.matchedVia).toBe('SYSTEM-regel NETFLIX');
    expect(byBill.get('KORTKÖP NETFLIX 123')?.selectedAsBill).toBe(true);
    expect(byBill.get('NETFLIX AUTOGIRO')?.matchLevel).toBe('new_discovery');
    expect(byBill.get('NETFLIX AUTOGIRO')?.matchedVia).toBe('SYSTEM-regel NETFLIX');

    expect(byInc.get('ARBETSGIVARE LOW')?.suggestedUserId).toBe('u2');
    expect(byInc.get('ARBETSGIVARE LOW')?.isAmountNormal).toBe(false);
    expect(byInc.get('ARBETSGIVARE MIN')?.isAmountNormal).toBe(true);
    expect(byInc.get('ARBETSGIVARE MAX')?.isAmountNormal).toBe(true);
    expect(byInc.get('ARBETSGIVARE HIGH')?.isAmountNormal).toBe(false);
    expect(byInc.get('ARBETSGIVARE LOW')?.historicalMin).toBe(25500);
    expect(byInc.get('ARBETSGIVARE LOW')?.historicalMax).toBe(34500);
    expect(byInc.get('ARBETSGIVARE LOW')?.selectedAsIncome).toBe(true);
    expect(byInc.get('BIDRAGET JUNI')?.suggestedUserId).toBe('u1');
    expect(byInc.get('BIDRAGET JUNI')?.isAmountNormal).toBe(false);
    expect(byInc.get('BIDRAGET JUNI')?.historicalMin).toBe(1700);
    expect(byInc.get('BIDRAGET JUNI')?.historicalMax).toBe(2300);
    expect(byInc.get('ZEROINC')?.historicalMin).toBeUndefined();
    expect(byInc.get('SALARY MAY')?.selectedAsIncome).toBe(false);
    expect(byInc.get('SALARY MAY')?.matchedVia).toBe('Textanalys (Lön/Utbetalning/Bidrag)');

    // Both DUPINC rows marked already_imported with selectedAsIncome = false
    const dupIncs = res.suggestedIncomes.filter(r => r.rawDescription === 'DUPINC');
    expect(dupIncs).toHaveLength(2);
    expect(dupIncs.every(r => r.matchLevel === 'already_imported' && !r.selectedAsIncome)).toBe(true);

    const mat = byBill.get('MATKONTO ÖVERF')!;
    expect(mat.suggestedAccountId).toBe('acc2');
    expect(mat.matchedVia).toBe('Textanalys (Kontonamn:   Matkonto  )');
    expect(mat.selectedAsBill).toBe(false);

    const lf = byBill.get('LF FINANS')!;
    expect(lf.aliasMatched).toBe('LF FINANS → LÄNSFÖRSÄKRINGAR');
    expect(lf.matchLevel).toBe('new_discovery');
    expect(lf.suggestedAccountId).toBe('acc1');

    const goog = byBill.get('GOOGLE')!;
    expect(goog.aliasMatched).toBe('GOOGLE → GOOGLE ONE');
    expect(goog.matchLevel).toBe('new_discovery');

    // Verify exact sorting order: confirmed -> new_discovery -> needs_review -> already_imported
    const billLevels = res.suggestedBills.map(r => r.matchLevel);
    expect(billLevels[0]).toBe('confirmed');
    expect(billLevels[billLevels.length - 1]).toBe('already_imported');
    expect(billLevels.indexOf('confirmed')).toBeLessThan(billLevels.indexOf('new_discovery'));
    expect(billLevels.indexOf('new_discovery')).toBeLessThan(billLevels.indexOf('needs_review'));
    expect(billLevels.indexOf('needs_review')).toBeLessThan(billLevels.indexOf('already_imported'));

    const incLevels = res.suggestedIncomes.map(r => r.matchLevel);
    expect(incLevels[0]).toBe('confirmed');
    expect(incLevels[incLevels.length - 1]).toBe('already_imported');
    expect(incLevels.indexOf('confirmed')).toBeLessThan(incLevels.indexOf('needs_review'));
    expect(incLevels.indexOf('needs_review')).toBeLessThan(incLevels.indexOf('already_imported'));

    // WEIRDRULE, WEIRDINC & NETFLIX REFUND land in otherTransactions
    expect(res.otherTransactions.some(r => r.rawDescription === 'WEIRDRULE')).toBe(true);
    expect(res.otherTransactions.some(r => r.rawDescription === 'WEIRDINC')).toBe(true);
    expect(res.otherTransactions.some(r => r.rawDescription === 'NETFLIX REFUND')).toBe(true);
    expect(res.otherTransactions.some(r => r.rawDescription === 'RANDOM CAFE')).toBe(true);
    expect(res.summary.recognizedSuggestedCount).toBe(17);
    expect(res.summary.unknownCount).toBe(9);

    // Check exact text-matched incomes & direction-mismatch others
    expect(res.suggestedIncomes.map(r => r.rawDescription)).toEqual(
      expect.arrayContaining(['SALARY MAY', 'LON EXTRA', 'UTBETALNING FK', 'BARNBDR'])
    );
    expect(res.otherTransactions.map(r => r.rawDescription)).toEqual(
      expect.arrayContaining(['DIRECTIONTEST', 'DIRECTIONOUT'])
    );
  });

  it('recognizes every catalogued system bill and system alias cleanly', () => {
    const allCatalogBills = [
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
    const rows: (string | number | boolean | null)[][] = [
      ['Datum', 'Beskrivning', 'Belopp'],
      ...allCatalogBills.map(name => ['2026-06-01', name, -100]),
      ['2026-06-01', 'GOOGLEONE', -29],
      ['2026-06-01', 'LF HYPOTEK', -500]
    ];
    const res = parseBankData(rows, [], [{ id: 'acc1', name: 'Huskonto' }], [], [], []);
    expect(res.suggestedBills).toHaveLength(allCatalogBills.length + 2);
    for (const name of allCatalogBills) {
      const hit = res.suggestedBills.find(r => r.rawDescription === name);
      expect(hit?.matchLevel).toBe('new_discovery');
      expect(hit?.matchedVia).toBe(`SYSTEM-regel ${name}`);
    }
    expect(res.suggestedBills.find(r => r.rawDescription === 'GOOGLEONE')?.aliasMatched).toBe('GOOGLEONE → GOOGLE ONE');
    expect(res.suggestedBills.find(r => r.rawDescription === 'LF HYPOTEK')?.aliasMatched).toBe('LF HYPOTEK → LÄNSFÖRSÄKRINGAR');
  });
});
