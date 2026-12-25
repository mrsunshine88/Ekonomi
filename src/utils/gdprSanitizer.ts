/**
 * Strikt allowlist-sanering av localStorage vid GDPR-export (SE-038).
 * Förhindrar ovillkorligt att levande auth-tokens (sb-*-auth-token, JWT, refresh_token)
 * eller känsliga sessionsnycklar någonsin hamnar i Min_Data_GDPR.xlsx.
 */

export const ALLOWED_GDPR_LOCAL_STORAGE_KEYS: ReadonlySet<string> = new Set([
  'myPagesActiveTab',
  'chat_notifications',
  'smartEkonomi_welcomeSeen',
  'smartEkonomi_selectedMonth',
  'theme',
]);

const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /access_token/i,
  /refresh_token/i,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

export function isAllowedGdprStorageKey(key: string): boolean {
  return ALLOWED_GDPR_LOCAL_STORAGE_KEYS.has(key);
}

export function containsSensitiveTokenData(value: string): boolean {
  return SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

export function sanitizeLocalStorageForGdpr(
  entries: Record<string, string>
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (!isAllowedGdprStorageKey(key)) {
      continue;
    }
    if (typeof value !== 'string' || containsSensitiveTokenData(value)) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}
