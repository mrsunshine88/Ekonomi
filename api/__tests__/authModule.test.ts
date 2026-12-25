import { describe, it, expect, vi } from 'vitest';
import {
  SUPERADMIN_EMAIL,
  isValidUuid,
  timingSafeEqualStr,
  extractBearerToken,
  verifyCronSecret,
  verifyInternalPushSecret,
  getAllowedOrigins,
  applyStrictCors,
  authenticateRequest,
  verifyHouseholdMembership,
  verifySystemAdmin,
} from '../_auth.js';

describe('api/_auth.js – komplett säkerhets- & mutationssvit', () => {
  it('exponerar exakt SUPERADMIN_EMAIL', () => {
    expect(SUPERADMIN_EMAIL).toBe('apersson508@gmail.com');
  });

  it('isValidUuid validerar UUID-format strikt (inkl. start/slut-ankare)', () => {
    expect(isValidUuid('11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(isValidUuid('  AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE  ')).toBe(true);
    expect(isValidUuid('prefix-11111111-1111-4111-8111-111111111111')).toBe(false);
    expect(isValidUuid('11111111-1111-4111-8111-111111111111-suffix')).toBe(false);
    expect(isValidUuid('not-a-uuid')).toBe(false);
    expect(isValidUuid('')).toBe(false);
    expect(isValidUuid(null as unknown as string)).toBe(false);
    expect(isValidUuid(123 as unknown as string)).toBe(false);
    expect(isValidUuid('11111111-1111-4111-8111-11111111111g')).toBe(false);
  });

  it('timingSafeEqualStr jämför konstanttids-säkert och nekar tomma/felaktiga värden', () => {
    expect(timingSafeEqualStr('secret-abc', 'secret-abc')).toBe(true);
    expect(timingSafeEqualStr('secret-abc', 'secret-abd')).toBe(false);
    expect(timingSafeEqualStr('short', 'short-longer')).toBe(false);
    expect(timingSafeEqualStr('short-longer', 'short')).toBe(false);
    expect(timingSafeEqualStr('', '')).toBe(false);
    expect(timingSafeEqualStr('a', '')).toBe(false);
    expect(timingSafeEqualStr('', 'a')).toBe(false);
    expect(timingSafeEqualStr(null as unknown as string, 'a')).toBe(false);
    expect(timingSafeEqualStr('a', undefined as unknown as string)).toBe(false);
    expect(timingSafeEqualStr('aa', 'åa')).toBe(false);
  });

  it('extractBearerToken hanterar case-insensitivity, whitespace, skräpprefix och ogiltiga headers', () => {
    expect(extractBearerToken({ authorization: 'Bearer my-jwt-token' })).toBe('my-jwt-token');
    expect(extractBearerToken({ Authorization: '  bearer   spaced-token  ' })).toBe('spaced-token');
    expect(extractBearerToken({ authorization: 'prefix Bearer my-jwt-token' })).toBeNull();
    expect(extractBearerToken({ authorization: 'Bearer tok extra' })).toBeNull();
    expect(extractBearerToken({ authorization: 'Bearer tok\nextra' })).toBeNull();
    expect(extractBearerToken({ authorization: 'Basic abc123' })).toBeNull();
    expect(extractBearerToken({ authorization: 'Bearer   ' })).toBeNull();
    expect(extractBearerToken({ authorization: '' })).toBeNull();
    expect(extractBearerToken({ authorization: 123 as unknown as string })).toBeNull();
    expect(extractBearerToken('not-an-object' as unknown as Record<string, string>)).toBeNull();
    expect(extractBearerToken({})).toBeNull();
    expect(extractBearerToken(null as unknown as Record<string, string>)).toBeNull();
  });

  it('verifyCronSecret är strikt fail-closed (503 vid saknad/tom secret, 401 vid mismatch)', () => {
    expect(verifyCronSecret({ authorization: 'Bearer undefined' }, undefined)).toEqual({
      ok: false,
      status: 503,
      error: 'Cron secret is not configured',
    });
    expect(verifyCronSecret({ authorization: 'Bearer ' }, '')).toEqual({
      ok: false,
      status: 503,
      error: 'Cron secret is not configured',
    });
    expect(verifyCronSecret({ authorization: 'Bearer    ' }, '   ')).toEqual({
      ok: false,
      status: 503,
      error: 'Cron secret is not configured',
    });
    expect(verifyCronSecret({}, 'real-secret')).toEqual({
      ok: false,
      status: 401,
      error: 'Unauthorized',
    });
    expect(verifyCronSecret({ authorization: 'Bearer wrong' }, 'real-secret')).toEqual({
      ok: false,
      status: 401,
      error: 'Unauthorized',
    });
    expect(verifyCronSecret({ authorization: 'Bearer real-secret' }, 'real-secret')).toEqual({
      ok: true,
    });
  });

  it('verifyInternalPushSecret validerar X-Internal-Push-Secret fail-closed och konstanttids-säkert', () => {
    expect(verifyInternalPushSecret(null as unknown as Record<string, string>, 'secret-1')).toBe(false);
    expect(verifyInternalPushSecret({ 'x-internal-push-secret': 'secret-1' }, undefined)).toBe(false);
    expect(verifyInternalPushSecret({ 'x-internal-push-secret': 'secret-1' }, '')).toBe(false);
    expect(verifyInternalPushSecret({ 'x-internal-push-secret': 'secret-1' }, '   ')).toBe(false);
    expect(verifyInternalPushSecret({ 'x-internal-push-secret': '   ' }, '   ')).toBe(false);
    expect(verifyInternalPushSecret({}, 'secret-1')).toBe(false);
    expect(verifyInternalPushSecret({ 'x-internal-push-secret': 123 as unknown as string }, 'secret-1')).toBe(false);
    expect(verifyInternalPushSecret({ 'x-internal-push-secret': 'wrong' }, 'secret-1')).toBe(false);
    expect(verifyInternalPushSecret({ 'x-internal-push-secret': '  secret-1  ' }, 'secret-1')).toBe(true);
    expect(verifyInternalPushSecret({ 'X-Internal-Push-Secret': 'secret-1' }, '  secret-1  ')).toBe(true);
  });

  it('getAllowedOrigins inkluderar produktionsdomäner, giltig APP_URL och localhost enbart utanför prod', () => {
    const devOrigins = getAllowedOrigins({
      APP_URL: '  https://staging.smartekonomi.nu/some-path  ',
      NODE_ENV: 'development',
    });
    expect(devOrigins.has('https://www.smartekonomi.nu')).toBe(true);
    expect(devOrigins.has('https://smartekonomi.nu')).toBe(true);
    expect(devOrigins.has('https://staging.smartekonomi.nu')).toBe(true);
    expect(devOrigins.has('http://localhost:5173')).toBe(true);
    expect(devOrigins.has('http://127.0.0.1:5173')).toBe(true);

    const prodOrigins = getAllowedOrigins({
      VERCEL_ENV: 'production',
      APP_URL: 'http://custom.smartekonomi.nu',
    });
    expect(prodOrigins.has('http://custom.smartekonomi.nu')).toBe(true);
    expect(prodOrigins.has('http://localhost:5173')).toBe(false);
    expect(prodOrigins.has('http://127.0.0.1:5173')).toBe(false);

    const nodeProdOrigins = getAllowedOrigins({
      NODE_ENV: 'production',
      APP_URL: 'ftp://files.smartekonomi.nu',
    });
    expect(nodeProdOrigins.has('http://localhost:5173')).toBe(false);
    expect(nodeProdOrigins.has('ftp://files.smartekonomi.nu')).toBe(false);
    expect(nodeProdOrigins.size).toBe(2);

    const blankAppUrl = getAllowedOrigins({
      NODE_ENV: 'production',
      APP_URL: '   ',
    });
    expect(blankAppUrl.size).toBe(2);

    const malformedOrigins = getAllowedOrigins({
      NODE_ENV: 'production',
      APP_URL: 'not a valid url',
    });
    expect(malformedOrigins.size).toBe(2);

    const nonStringAppUrl = getAllowedOrigins({
      NODE_ENV: 'production',
      APP_URL: { toString: () => 'https://evil-coerced.example' } as unknown as string,
    });
    expect(nonStringAppUrl.has('https://evil-coerced.example')).toBe(false);
    expect(nonStringAppUrl.size).toBe(2);

    const nullEnv = getAllowedOrigins(null as unknown as NodeJS.ProcessEnv);
    expect(nullEnv.has('http://localhost:5173')).toBe(true);
  });

  it('applyStrictCors sätter strikta headers för tillåten origin och blockerar främmande', () => {
    const makeRes = () => {
      const headers: Record<string, string> = {};
      return {
        headers,
        setHeader: (k: string, v: string) => {
          headers[k] = v;
        },
      };
    };

    const resNullReq = makeRes();
    expect(applyStrictCors(null, resNullReq, { NODE_ENV: 'production' })).toBe(true);
    expect(resNullReq.headers.Vary).toBe('Origin');

    const resNoHeaders = makeRes();
    expect(applyStrictCors({}, resNoHeaders, { NODE_ENV: 'production' })).toBe(true);

    const resBlankOrigin = makeRes();
    expect(applyStrictCors({ headers: { Origin: '   ' } }, resBlankOrigin, { NODE_ENV: 'production' })).toBe(true);
    expect(resBlankOrigin.headers['Access-Control-Allow-Origin']).toBeUndefined();

    const resAllowed = makeRes();
    expect(
      applyStrictCors({ headers: { Origin: 'https://www.smartekonomi.nu' } }, resAllowed, { NODE_ENV: 'production' })
    ).toBe(true);
    expect(resAllowed.headers['Access-Control-Allow-Origin']).toBe('https://www.smartekonomi.nu');
    expect(resAllowed.headers['Access-Control-Allow-Methods']).toBe('POST, OPTIONS');
    expect(resAllowed.headers['Access-Control-Allow-Headers']).toBe('Authorization, Content-Type');

    const resEvil = makeRes();
    expect(
      applyStrictCors({ headers: { origin: 'https://evil.example' } }, resEvil, { NODE_ENV: 'production' })
    ).toBe(false);
    expect(resEvil.headers['Access-Control-Allow-Origin']).toBeUndefined();
  });

  it('authenticateRequest verifierar JWT via supabase.auth.getUser', async () => {
    const getUser = vi.fn();
    const supabase = { auth: { getUser } };

    expect(await authenticateRequest(supabase, null)).toEqual({
      ok: false,
      status: 401,
      error: 'Autentisering krävs. Ladda om sidan och logga in igen.',
    });
    expect(await authenticateRequest(supabase, { headers: {} })).toEqual({
      ok: false,
      status: 401,
      error: 'Autentisering krävs. Ladda om sidan och logga in igen.',
    });
    expect(getUser).not.toHaveBeenCalled();

    getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: 'bad' } });
    expect(await authenticateRequest(supabase, { headers: { authorization: 'Bearer bad' } })).toEqual({
      ok: false,
      status: 401,
      error: 'Ogiltig eller utgången session. Ladda om sidan och logga in igen.',
    });

    getUser.mockResolvedValueOnce({ data: null, error: null });
    expect(await authenticateRequest(supabase, { headers: { authorization: 'Bearer nulldata' } })).toEqual({
      ok: false,
      status: 401,
      error: 'Ogiltig eller utgången session. Ladda om sidan och logga in igen.',
    });

    getUser.mockResolvedValueOnce({ data: { user: {} }, error: null });
    expect(await authenticateRequest(supabase, { headers: { authorization: 'Bearer noid' } })).toEqual({
      ok: false,
      status: 401,
      error: 'Ogiltig eller utgången session. Ladda om sidan och logga in igen.',
    });

    const validUser = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'u@example.test' };
    getUser.mockResolvedValueOnce({ data: { user: validUser }, error: null });
    expect(await authenticateRequest(supabase, { headers: { authorization: 'Bearer good' } })).toEqual({
      ok: true,
      user: validUser,
    });
    expect(getUser).toHaveBeenCalledWith('good');
  });

  it('verifyHouseholdMembership kontrollerar UUID, DB-fel och exakt hushållsmatchning', async () => {
    const maybeSingle = vi.fn();
    const eq = vi.fn(() => ({ maybeSingle }));
    const select = vi.fn(() => ({ eq }));
    const from = vi.fn(() => ({ select }));
    const supabase = { from };

    const badUuid = await verifyHouseholdMembership(supabase, 'u1', 'bad-uuid');
    expect(badUuid).toEqual({ ok: false, status: 400, error: 'Ogiltigt householdId.' });
    expect(from).not.toHaveBeenCalled();

    const hhId = '11111111-1111-4111-8111-111111111111';
    maybeSingle.mockResolvedValueOnce({ data: null, error: { message: 'db down' } });
    expect(await verifyHouseholdMembership(supabase, 'u1', hhId)).toEqual({
      ok: false,
      status: 500,
      error: 'Kunde inte verifiera hushållsbehörighet.',
    });
    expect(from).toHaveBeenCalledWith('profiles');
    expect(select).toHaveBeenCalledWith('household_id, role');
    expect(eq).toHaveBeenCalledWith('id', 'u1');

    maybeSingle.mockResolvedValueOnce({ data: { household_id: '22222222-2222-4222-8222-222222222222' }, error: null });
    expect(await verifyHouseholdMembership(supabase, 'u1', hhId)).toEqual({
      ok: false,
      status: 403,
      error: 'Åtkomst nekad till angivet hushåll.',
    });

    maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    expect(await verifyHouseholdMembership(supabase, 'u1', hhId)).toEqual({
      ok: false,
      status: 403,
      error: 'Åtkomst nekad till angivet hushåll.',
    });

    const profile = { household_id: hhId, role: 'owner' };
    maybeSingle.mockResolvedValueOnce({ data: profile, error: null });
    expect(await verifyHouseholdMembership(supabase, 'u1', hhId)).toEqual({ ok: true, profile });
  });

  it('verifySystemAdmin kontrollerar superadmin, system_admins-tabellen och fail-closed vid DB-fel', async () => {
    const maybeSingle = vi.fn();
    const eq = vi.fn(() => ({ maybeSingle }));
    const select = vi.fn(() => ({ eq }));
    const from = vi.fn(() => ({ select }));
    const supabase = { from };

    expect(await verifySystemAdmin(supabase, null)).toEqual({ ok: false, status: 401, error: 'Autentisering krävs.' });
    expect(await verifySystemAdmin(supabase, { email: SUPERADMIN_EMAIL })).toEqual({
      ok: false,
      status: 401,
      error: 'Autentisering krävs.',
    });

    expect(await verifySystemAdmin(supabase, { id: 'sa-1', email: SUPERADMIN_EMAIL })).toEqual({ ok: true });
    expect(await verifySystemAdmin(supabase, { id: 'sa-2', email: 'APersson508@GMAIL.COM' })).toEqual({ ok: true });
    expect(from).not.toHaveBeenCalled();

    // Användare utan email-sträng går vidare till system_admins-slagning utan krasch
    maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    expect(await verifySystemAdmin(supabase, { id: 'no-email-user' })).toEqual({
      ok: false,
      status: 403,
      error: 'Endast systemadministratörer har åtkomst.',
    });

    maybeSingle.mockResolvedValueOnce({ data: null, error: { message: 'timeout' } });
    expect(await verifySystemAdmin(supabase, { id: 'u-1', email: 'u@example.test' })).toEqual({
      ok: false,
      status: 500,
      error: 'Kunde inte verifiera administratörsbehörighet.',
    });
    expect(from).toHaveBeenCalledWith('system_admins');
    expect(select).toHaveBeenCalledWith('user_id');
    expect(eq).toHaveBeenCalledWith('user_id', 'u-1');

    maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    expect(await verifySystemAdmin(supabase, { id: 'u-1', email: 'u@example.test' })).toEqual({
      ok: false,
      status: 403,
      error: 'Endast systemadministratörer har åtkomst.',
    });

    maybeSingle.mockResolvedValueOnce({ data: { user_id: 'a-1' }, error: null });
    expect(await verifySystemAdmin(supabase, { id: 'a-1', email: 'admin@example.test' })).toEqual({ ok: true });
  });
});
