import { describe, it, expect } from 'vitest';
import {
  constantTimeEqual,
  extractBasicPassword,
  verifyBearerSecret,
  verifyPostmarkWebhookAuth,
  validatePostmarkPayload,
} from '../../supabase/functions/_shared/auth';

describe('supabase/functions/_shared/auth.ts – Edge Function säkerhet (SE-005, SE-006)', () => {
  it('constantTimeEqual jämför säkert inkl. prefix och olika längder', () => {
    expect(constantTimeEqual('secret-123', 'secret-123')).toBe(true);
    expect(constantTimeEqual('secret-123', 'secret-124')).toBe(false);
    expect(constantTimeEqual('abc', 'abcdef')).toBe(false);
    expect(constantTimeEqual('abcdef', 'abc')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(false);
    expect(constantTimeEqual('abc', '')).toBe(false);
    expect(constantTimeEqual('', 'abc')).toBe(false);
  });

  describe('SE-005: verifyBearerSecret (send-reminders)', () => {
    it('nekar fail-closed med 503 om hemlighet saknas eller är tom', () => {
      expect(verifyBearerSecret(new Headers({ Authorization: 'Bearer undefined' }), undefined)).toEqual({
        ok: false,
        status: 503,
        error: 'Webhook/Cron secret is not configured',
      });
      expect(verifyBearerSecret({ authorization: 'Bearer   ' }, '   ')).toEqual({
        ok: false,
        status: 503,
        error: 'Webhook/Cron secret is not configured',
      });
    });

    it('nekar saknad/ogiltig/felaktig Authorization-header med 401 och godtar exakt match', () => {
      expect(verifyBearerSecret({}, 'top-secret')).toEqual({ ok: false, status: 401, error: 'Unauthorized' });
      expect(verifyBearerSecret({ 'x-other': '1', Authorization: 'Basic abc' }, 'top-secret')).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });
      expect(
        verifyBearerSecret({ authorization: 123 as unknown as string }, 'top-secret')
      ).toEqual({ ok: false, status: 401, error: 'Unauthorized' });
      expect(verifyBearerSecret({ Authorization: 'prefix Bearer top-secret' }, 'top-secret')).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });
      expect(verifyBearerSecret({ Authorization: 'Bearer top-secret extra' }, 'top-secret')).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });
      expect(verifyBearerSecret({ Authorization: 'Bearer wrong' }, 'top-secret')).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });
      expect(verifyBearerSecret(new Headers({ Authorization: 'Bearer top-secret' }), 'top-secret')).toEqual({
        ok: true,
      });
      expect(
        verifyBearerSecret({ 'x-unrelated': 'foo', authorization: '  bearer   top-secret  ' }, 'top-secret')
      ).toEqual({
        ok: true,
      });
    });
  });

  describe('SE-006: verifyPostmarkWebhookAuth (webhook_incoming_email)', () => {
    it('nekar fail-closed med 503 om POSTMARK_WEBHOOK_SECRET saknas', () => {
      expect(verifyPostmarkWebhookAuth({}, undefined)).toEqual({
        ok: false,
        status: 503,
        error: 'Postmark webhook secret is not configured',
      });
      expect(verifyPostmarkWebhookAuth({}, '  ')).toEqual({
        ok: false,
        status: 503,
        error: 'Postmark webhook secret is not configured',
      });
    });

    it('godtar X-Postmark-Webhook-Secret, Bearer och Basic Auth med exakt hemlighet', () => {
      const secret = 'pm-inbound-secret-99';

      expect(verifyPostmarkWebhookAuth({ 'X-Postmark-Webhook-Secret': `  ${secret}  ` }, secret)).toEqual({
        ok: true,
      });
      expect(verifyPostmarkWebhookAuth({ authorization: `  Bearer   ${secret}  ` }, secret)).toEqual({ ok: true });

      const basicValid = Buffer.from(`postmark:${secret}`).toString('base64');
      expect(verifyPostmarkWebhookAuth({ Authorization: `  Basic   ${basicValid}  ` }, secret)).toEqual({ ok: true });

      // Negativa fall
      expect(verifyPostmarkWebhookAuth({}, secret)).toEqual({ ok: false, status: 401, error: 'Unauthorized' });
      expect(verifyPostmarkWebhookAuth({ 'x-postmark-webhook-secret': 'wrong' }, secret)).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });
      expect(verifyPostmarkWebhookAuth({ Authorization: `prefix Basic ${basicValid}` }, secret)).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });
      expect(verifyPostmarkWebhookAuth({ Authorization: `Basic ${basicValid} extra` }, secret)).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });
      expect(verifyPostmarkWebhookAuth({ Authorization: 'Bearer wrong' }, secret)).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });

      const basicWrongPass = Buffer.from('postmark:wrong').toString('base64');
      expect(verifyPostmarkWebhookAuth({ Authorization: `Basic ${basicWrongPass}` }, secret)).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });

      const basicNoColon = Buffer.from(secret).toString('base64');
      expect(verifyPostmarkWebhookAuth({ Authorization: `Basic ${basicNoColon}` }, secret)).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });

      // Utan kolon med 1-teckens prefix får inte matcha secret via slice(1)
      const basicPrefixedNoColon = Buffer.from(`x${secret}`).toString('base64');
      expect(verifyPostmarkWebhookAuth({ Authorization: `Basic ${basicPrefixedNoColon}` }, secret)).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });

      expect(extractBasicPassword(null)).toBeNull();
      expect(extractBasicPassword('Bearer foo')).toBeNull();
      expect(extractBasicPassword('Basic !!!not-base64!!!')).toBeNull();

      expect(verifyPostmarkWebhookAuth({ Authorization: 'Basic !!!not-base64!!!' }, secret)).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });
      expect(verifyPostmarkWebhookAuth({ Authorization: 'Digest xyz' }, secret)).toEqual({
        ok: false,
        status: 401,
        error: 'Unauthorized',
      });
    });
  });

  describe('SE-006: validatePostmarkPayload', () => {
    it('avvisar ogiltiga payload-typer och saknad avsändare med 400', () => {
      expect(validatePostmarkPayload(null)).toEqual({ ok: false, status: 400, error: 'Invalid webhook payload' });
      expect(validatePostmarkPayload([])).toEqual({ ok: false, status: 400, error: 'Invalid webhook payload' });
      expect(validatePostmarkPayload('str')).toEqual({ ok: false, status: 400, error: 'Invalid webhook payload' });
      expect(validatePostmarkPayload({ Subject: 'Hej' })).toEqual({
        ok: false,
        status: 400,
        error: 'Missing sender address',
      });
      expect(validatePostmarkPayload({ From: '   ', ReplyTo: '   ' })).toEqual({
        ok: false,
        status: 400,
        error: 'Missing sender address',
      });
    });

    it('normaliserar giltiga Postmark-fält inkl. trimning och fallbacks', () => {
      expect(
        validatePostmarkPayload({
          From: ' kund@example.test ',
          To: ' support@smartekonomi.nu ',
          Subject: ' Hjälp ',
          TextBody: 'Hej kundtjänst!',
        })
      ).toEqual({
        ok: true,
        fromEmail: 'kund@example.test',
        toEmail: 'support@smartekonomi.nu',
        subject: 'Hjälp',
        body: 'Hej kundtjänst!',
      });

      expect(
        validatePostmarkPayload({
          ReplyTo: '  reply@example.test  ',
          OriginalRecipient: '  info@smartekonomi.nu  ',
          HtmlBody: '<p>HTML-innehåll</p>',
        })
      ).toEqual({
        ok: true,
        fromEmail: 'reply@example.test',
        toEmail: 'info@smartekonomi.nu',
        subject: 'Ingen ämnesrad',
        body: '<p>HTML-innehåll</p>',
      });

      expect(
        validatePostmarkPayload({
          From: 'a@b.se',
          Subject: '   ',
          TextBody: '   ',
          HtmlBody: '   ',
        })
      ).toEqual({
        ok: true,
        fromEmail: 'a@b.se',
        toEmail: 'okand@mottagare.se',
        subject: 'Ingen ämnesrad',
        body: '(Tomt meddelande)',
      });
    });
  });
});
