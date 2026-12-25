import type { Account } from '../types';

export const TOP_TOTAL_LOCK = 'top_total_lock';
export const TOP_TOTAL_ONLY_ACTION = 'top_total_only';

export type ParsedPaymentId =
  | { kind: 'top_total' }
  | { kind: 'transfer'; personId: string; sharedId: string }
  | { kind: 'swish'; fromId: string; toId: string }
  | { kind: 'unknown' };

export function buildTransferPaymentId(personId: string, sharedId: string): string {
  return `transfer_${personId}_${sharedId}`;
}

export function buildSwishPaymentId(fromId: string, toId: string): string {
  if (fromId === 'andreas' && toId === 'helena') return 'swish_andreas_helena';
  if (fromId === 'helena' && toId === 'andreas') return 'swish_helena_andreas';
  return `swish_${fromId}_to_${toId}`;
}

function matchAccountPair(rest: string, knownAccountIds: string[], separator: string): [string, string] | null {
  for (const first of knownAccountIds) {
    const prefix = `${first}${separator}`;
    if (!rest.startsWith(prefix)) continue;
    const second = rest.slice(prefix.length);
    if (knownAccountIds.includes(second)) {
      return [first, second];
    }
  }
  return null;
}

export function parsePaymentId(paymentId: string, knownAccountIds: string[]): ParsedPaymentId {
  if (paymentId === TOP_TOTAL_LOCK) {
    return { kind: 'top_total' };
  }

  if (paymentId.startsWith('transfer_')) {
    const rest = paymentId.slice('transfer_'.length);
    const matched = matchAccountPair(rest, knownAccountIds, '_');
    if (matched) {
      return { kind: 'transfer', personId: matched[0], sharedId: matched[1] };
    }
    const splitIdx = rest.indexOf('_');
    if (splitIdx > 0 && splitIdx < rest.length - 1) {
      return {
        kind: 'transfer',
        personId: rest.slice(0, splitIdx),
        sharedId: rest.slice(splitIdx + 1)
      };
    }
    return { kind: 'unknown' };
  }

  if (paymentId.startsWith('swish_')) {
    const rest = paymentId.slice('swish_'.length);
    const matchedTo = matchAccountPair(rest, knownAccountIds, '_to_');
    if (matchedTo) {
      return { kind: 'swish', fromId: matchedTo[0], toId: matchedTo[1] };
    }
    const toIdx = rest.indexOf('_to_');
    if (toIdx > 0 && toIdx + 4 < rest.length) {
      return {
        kind: 'swish',
        fromId: rest.slice(0, toIdx),
        toId: rest.slice(toIdx + 4)
      };
    }
    const matchedLegacy = matchAccountPair(rest, knownAccountIds, '_');
    if (matchedLegacy) {
      return { kind: 'swish', fromId: matchedLegacy[0], toId: matchedLegacy[1] };
    }
    const splitIdx = rest.indexOf('_');
    if (splitIdx > 0 && splitIdx < rest.length - 1) {
      return {
        kind: 'swish',
        fromId: rest.slice(0, splitIdx),
        toId: rest.slice(splitIdx + 1)
      };
    }
    return { kind: 'unknown' };
  }

  return { kind: 'unknown' };
}

function getAffectedAccountIds(parsed: ParsedPaymentId, knownIds: string[]): string[] {
  if (parsed.kind === 'top_total') return knownIds;
  if (parsed.kind === 'transfer') return [parsed.personId, parsed.sharedId];
  if (parsed.kind === 'swish') return [parsed.fromId, parsed.toId];
  return [];
}

export function getLockedAccountIds(
  handledPayments: Record<string, boolean> | undefined,
  accounts: Pick<Account, 'id'>[]
): Set<string> {
  const locked = new Set<string>();
  if (!handledPayments) return locked;
  const knownIds = accounts.map(a => a.id);

  for (const [paymentId, isHandled] of Object.entries(handledPayments)) {
    if (!isHandled) continue;
    const parsed = parsePaymentId(paymentId, knownIds);
    for (const id of getAffectedAccountIds(parsed, knownIds)) {
      locked.add(id);
    }
  }
  return locked;
}

export function getPaymentIdsToUnlock(
  handledPayments: Record<string, boolean> | undefined,
  accountId: string,
  accounts: Pick<Account, 'id'>[]
): string[] {
  if (!handledPayments) return [];
  const knownIds = accounts.map(a => a.id);
  const toUnlock: string[] = [];

  for (const [paymentId, isHandled] of Object.entries(handledPayments)) {
    if (!isHandled) continue;
    const parsed = parsePaymentId(paymentId, knownIds);
    if (parsed.kind === 'top_total' || getAffectedAccountIds(parsed, knownIds).includes(accountId)) {
      toUnlock.push(paymentId);
    }
  }
  return toUnlock;
}

export function remapPaymentId(
  paymentId: string,
  idMap: Map<string, string>,
  knownAccountIds: string[]
): string {
  const parsed = parsePaymentId(paymentId, knownAccountIds);
  if (parsed.kind === 'transfer') {
    const newPerson = idMap.get(parsed.personId) ?? parsed.personId;
    const newShared = idMap.get(parsed.sharedId) ?? parsed.sharedId;
    return buildTransferPaymentId(newPerson, newShared);
  }
  if (parsed.kind === 'swish') {
    const newFrom = idMap.get(parsed.fromId) ?? parsed.fromId;
    const newTo = idMap.get(parsed.toId) ?? parsed.toId;
    return buildSwishPaymentId(newFrom, newTo);
  }
  return paymentId;
}
