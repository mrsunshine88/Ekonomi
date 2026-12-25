/**
 * Runtime-agnostiska säkerhetsfunktioner för Supabase Edge Functions (Deno & Node/Vitest).
 * Använder endast standard Web API (TextEncoder, atob) utan Node- eller Deno-specifika importer.
 */

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length === 0) {
    return false;
  }
  const encoder = new TextEncoder();
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  if (bytesA.length !== bytesB.length) {
    return false;
  }
  let diff = 0;
  for (const [i, byteA] of bytesA.entries()) {
    diff |= byteA ^ bytesB[i];
  }
  return diff === 0;
}

function getHeaderValue(
  headers: Headers | Record<string, string | undefined>,
  name: string
): string | null {
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name);
  }
  const record = headers as Record<string, string | undefined>;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower && typeof v === 'string') {
      return v;
    }
  }
  return null;
}

const BEARER_REGEX = /^Bearer\s+(\S+)$/i;
const BASIC_REGEX = /^Basic\s+(\S+)$/i;

function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) {
    return null;
  }
  const match = BEARER_REGEX.exec(authHeader.trim());
  return match ? match[1] : null;
}

export function extractBasicPassword(authHeader: string | null): string | null {
  if (!authHeader) {
    return null;
  }
  const match = BASIC_REGEX.exec(authHeader.trim());
  if (!match) {
    return null;
  }
  const token = match[1];
  try {
    const decoded = atob(token);
    const colonIdx = decoded.indexOf(':');
    return colonIdx !== -1 ? decoded.slice(colonIdx + 1) : null;
  } catch {
    return null;
  }
}

export type AuthCheckResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string };

/**
 * Fail-closed verifiering av Bearer-hemlighet (används av send-reminders Edge Function).
 */
export function verifyBearerSecret(
  headers: Headers | Record<string, string | undefined>,
  expectedSecret: string | undefined
): AuthCheckResult {
  if (typeof expectedSecret !== 'string' || expectedSecret.trim().length === 0) {
    return { ok: false, status: 503, error: 'Webhook/Cron secret is not configured' };
  }

  const provided = extractBearerToken(getHeaderValue(headers, 'authorization'));
  if (!provided || !constantTimeEqual(provided, expectedSecret)) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  return { ok: true };
}

/**
 * Fail-closed verifiering av Postmark Inbound Webhook.
 * Stöder:
 *  - X-Postmark-Webhook-Secret: <secret>
 *  - Authorization: Bearer <secret>
 *  - Authorization: Basic <base64(user:secret)> (standard i Postmark Inbound Webhook URL)
 */
export function verifyPostmarkWebhookAuth(
  headers: Headers | Record<string, string | undefined>,
  expectedSecret: string | undefined
): AuthCheckResult {
  if (typeof expectedSecret !== 'string' || expectedSecret.trim().length === 0) {
    return { ok: false, status: 503, error: 'Postmark webhook secret is not configured' };
  }

  const headerSecret = getHeaderValue(headers, 'x-postmark-webhook-secret');
  if (headerSecret && constantTimeEqual(headerSecret.trim(), expectedSecret)) {
    return { ok: true };
  }

  const authHeader = getHeaderValue(headers, 'authorization');
  const bearerToken = extractBearerToken(authHeader);
  if (bearerToken && constantTimeEqual(bearerToken, expectedSecret)) {
    return { ok: true };
  }

  const basicPassword = extractBasicPassword(authHeader);
  if (basicPassword && constantTimeEqual(basicPassword, expectedSecret)) {
    return { ok: true };
  }

  return { ok: false, status: 401, error: 'Unauthorized' };
}

export type PostmarkPayloadResult =
  | {
      ok: true;
      fromEmail: string;
      toEmail: string;
      subject: string;
      body: string;
    }
  | { ok: false; status: 400; error: string };

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Validerar inkommande Postmark-payload strikt innan databasen skrivs.
 */
export function validatePostmarkPayload(payload: unknown): PostmarkPayloadResult {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, status: 400, error: 'Invalid webhook payload' };
  }

  const p = payload as Record<string, unknown>;
  const fromRaw = readTrimmedString(p.From) || readTrimmedString(p.ReplyTo);
  if (fromRaw.length === 0) {
    return { ok: false, status: 400, error: 'Missing sender address' };
  }

  const toRaw = readTrimmedString(p.To) || readTrimmedString(p.OriginalRecipient);
  const subjectRaw = readTrimmedString(p.Subject);
  const textBody = readTrimmedString(p.TextBody).length > 0 ? (p.TextBody as string) : '';
  const htmlBody = readTrimmedString(p.HtmlBody).length > 0 ? (p.HtmlBody as string) : '';

  return {
    ok: true,
    fromEmail: fromRaw,
    toEmail: toRaw.length > 0 ? toRaw : 'okand@mottagare.se',
    subject: subjectRaw.length > 0 ? subjectRaw : 'Ingen ämnesrad',
    body: textBody || htmlBody || '(Tomt meddelande)',
  };
}
