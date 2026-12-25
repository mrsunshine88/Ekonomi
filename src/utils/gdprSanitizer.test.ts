import { describe, it, expect } from 'vitest';
import {
  ALLOWED_GDPR_LOCAL_STORAGE_KEYS,
  isAllowedGdprStorageKey,
  containsSensitiveTokenData,
  sanitizeLocalStorageForGdpr,
} from './gdprSanitizer';

describe('src/utils/gdprSanitizer.ts (SE-038)', () => {
  it('tillåter enbart explicit allowlistade ofarliga UI-nycklar', () => {
    expect(ALLOWED_GDPR_LOCAL_STORAGE_KEYS.size).toBe(5);
    expect(isAllowedGdprStorageKey('myPagesActiveTab')).toBe(true);
    expect(isAllowedGdprStorageKey('chat_notifications')).toBe(true);
    expect(isAllowedGdprStorageKey('smartEkonomi_welcomeSeen')).toBe(true);
    expect(isAllowedGdprStorageKey('smartEkonomi_selectedMonth')).toBe(true);
    expect(isAllowedGdprStorageKey('theme')).toBe(true);

    expect(isAllowedGdprStorageKey('')).toBe(false);
    expect(isAllowedGdprStorageKey('sb-radulzfekkupfxclruzk-auth-token')).toBe(false);
    expect(isAllowedGdprStorageKey('sb-isolated-auth-token')).toBe(false);
    expect(isAllowedGdprStorageKey('visitor_session_id')).toBe(false);
    expect(isAllowedGdprStorageKey('arbitrary_key')).toBe(false);
  });

  it('detekterar JWT-, access_token- och refresh_token-mönster i värden', () => {
    expect(containsSensitiveTokenData('{"access_token":"abc"}')).toBe(true);
    expect(containsSensitiveTokenData('{"REFRESH_TOKEN":"xyz"}')).toBe(true);
    expect(containsSensitiveTokenData('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig')).toBe(true);
    // Kort sträng som inte uppfyller JWT-segmentlängd (>=10 på andra segmentet)
    expect(containsSensitiveTokenData('eyJ0123456789.short')).toBe(false);
    expect(containsSensitiveTokenData('profile')).toBe(false);
    expect(containsSensitiveTokenData('2026-04')).toBe(false);
  });

  it('filtrerar bort både otillåtna nycklar och allowlistade nycklar med känsliga token-värden', () => {
    const result = sanitizeLocalStorageForGdpr({
      myPagesActiveTab: 'household',
      chat_notifications: 'true',
      theme: '{"access_token":"leaked"}',
      smartEkonomi_welcomeSeen: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig',
      'sb-test-auth-token': '{"access_token":"a","refresh_token":"b"}',
      custom_unknown: 'hello',
      smartEkonomi_selectedMonth: 123 as unknown as string,
    });

    expect(result).toEqual({
      myPagesActiveTab: 'household',
      chat_notifications: 'true',
    });
  });
});
