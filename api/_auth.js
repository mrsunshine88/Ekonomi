import { timingSafeEqual } from 'node:crypto';

export const SUPERADMIN_EMAIL = 'apersson508@gmail.com';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

/**
 * Constant-time string comparison using node:crypto timingSafeEqual.
 * Never leaks secret content via timing side-channels.
 */
export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Extracts a Bearer token from HTTP headers (case-insensitive).
 */
export function extractBearerToken(headers) {
  if (!headers) {
    return null;
  }
  const raw = headers.authorization ?? headers.Authorization;
  if (typeof raw !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match ? match[1] : null;
}

/**
 * Fail-closed CRON_SECRET verification.
 * Rejects unconfigured/blank secrets (503) and mismatched tokens (401).
 */
export function verifyCronSecret(headers, expectedSecret) {
  if (typeof expectedSecret !== 'string' || expectedSecret.trim().length === 0) {
    return { ok: false, status: 503, error: 'Cron secret is not configured' };
  }
  const provided = extractBearerToken(headers);
  if (!provided || !timingSafeEqualStr(provided, expectedSecret)) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  return { ok: true };
}

/**
 * Server-to-server internal push authentication (e.g. Supabase Edge Function -> /api/send-push).
 * Uses constant-time comparison on X-Internal-Push-Secret and fails closed if unconfigured.
 */
export function verifyInternalPushSecret(headers, expectedSecret) {
  if (!headers || typeof expectedSecret !== 'string') {
    return false;
  }
  const raw = headers['x-internal-push-secret'] ?? headers['X-Internal-Push-Secret'];
  if (typeof raw !== 'string') {
    return false;
  }
  return timingSafeEqualStr(raw.trim(), expectedSecret.trim());
}

/**
 * Returns the explicit allowlist of origins permitted to call browser-facing API endpoints.
 */
export function getAllowedOrigins(env = process.env) {
  const origins = new Set([
    'https://www.smartekonomi.nu',
    'https://smartekonomi.nu',
  ]);

  const safeEnv = env || {};
  if (typeof safeEnv.APP_URL === 'string') {
    try {
      const parsed = new URL(safeEnv.APP_URL);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed APP_URL
    }
  }

  const isProd = safeEnv.VERCEL_ENV === 'production' || safeEnv.NODE_ENV === 'production';
  if (!isProd) {
    origins.add('http://localhost:5173');
    origins.add('http://127.0.0.1:5173');
  }

  return origins;
}

/**
 * Applies strict origin-allowlisted CORS headers without ever combining '*' with credentials.
 */
export function applyStrictCors(req, res, env = process.env) {
  res.setHeader('Vary', 'Origin');
  const headers = req && req.headers ? req.headers : {};
  const origin = headers.origin ?? headers.Origin;

  if (typeof origin !== 'string' || origin.trim().length === 0) {
    return true;
  }

  const allowed = getAllowedOrigins(env);
  if (!allowed.has(origin)) {
    return false;
  }

  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  return true;
}

/**
 * Verifies a Supabase JWT from Authorization: Bearer <token>.
 */
export async function authenticateRequest(supabase, req) {
  const token = extractBearerToken(req ? req.headers : null);
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: 'Autentisering krävs. Ladda om sidan och logga in igen.',
    };
  }

  const { data, error } = await supabase.auth.getUser(token);
  const user = data ? data.user : null;
  if (error || !user || !user.id) {
    return {
      ok: false,
      status: 401,
      error: 'Ogiltig eller utgången session. Ladda om sidan och logga in igen.',
    };
  }

  return { ok: true, user };
}

/**
 * Verifies that authenticated userId is a member of householdId.
 */
export async function verifyHouseholdMembership(supabase, userId, householdId) {
  if (!isValidUuid(householdId)) {
    return { ok: false, status: 400, error: 'Ogiltigt householdId.' };
  }

  const { data: profile, error } = await supabase
    .from('profiles')
    .select('household_id, role')
    .eq('id', userId)
    .maybeSingle();

  if (error) {
    return { ok: false, status: 500, error: 'Kunde inte verifiera hushållsbehörighet.' };
  }

  if (!profile || profile.household_id !== householdId) {
    return { ok: false, status: 403, error: 'Åtkomst nekad till angivet hushåll.' };
  }

  return { ok: true, profile };
}

/**
 * Verifies that authenticated user is a system administrator.
 */
export async function verifySystemAdmin(supabase, user) {
  if (!user || !user.id) {
    return { ok: false, status: 401, error: 'Autentisering krävs.' };
  }

  if (typeof user.email === 'string' && user.email.toLowerCase() === SUPERADMIN_EMAIL) {
    return { ok: true };
  }

  const { data, error } = await supabase
    .from('system_admins')
    .select('user_id')
    .eq('user_id', user.id)
    .maybeSingle();

  if (error) {
    return { ok: false, status: 500, error: 'Kunde inte verifiera administratörsbehörighet.' };
  }

  if (!data) {
    return { ok: false, status: 403, error: 'Endast systemadministratörer har åtkomst.' };
  }

  return { ok: true };
}
