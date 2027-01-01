import crypto from 'crypto';
import express from 'express';
import type mysql from 'mysql2/promise';
import path from 'path';
import { z } from 'zod';
import { resolveApiKey, type ApiCaller, type Scope } from './apiKeys';
import type { AppConfig } from './config';
import { registerMediaRoute } from './media';
import { IdentityUnavailableError } from './platformSession';
import { SettingsUnavailableError } from './settings';

/**
 * /api/v1: messaging for programs, authenticated by a personal API key.
 *
 * Only the Authorization header is read, never a cookie, so a browser cannot be
 * tricked into calling it and the same-origin rule that protects the browser
 * API does not apply. The number comes from the key, never from the request.
 * The contract is openapi.v1.yaml; fields may be added to it, not changed.
 */
export const REQUESTS_PER_MINUTE = 120;
export const SENDS_PER_MINUTE = 30;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TEXT = 1600;

class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

// ── Shapes ───────────────────────────────────────────────────────────────────

interface StoredMedia {
  uidMediaId: string;
  displayName: string | null;
  contentType: string | null;
  iContentLength: number;
  bObtained: number | boolean;
  storagePath: string | null;
}
interface StoredMessage {
  iMessageId: number;
  bInbound: number | boolean;
  iCustomerNumber: number;
  text: string | null;
  dtCreated: string;
  eMessageEventTypeID: number;
  bIsRead: number | boolean;
  errorDescription: string | null;
  media: StoredMedia[];
}
const STATUS: Record<number, string> = {
  1: 'received',
  2: 'sending',
  4: 'delivered',
  8: 'failed',
};
const e164 = (number: number | string) => `+1${number}`;

function messageView(m: StoredMessage) {
  const inbound = Boolean(m.bInbound);
  return {
    id: m.iMessageId,
    direction: inbound ? 'inbound' : 'outbound',
    contact: e164(m.iCustomerNumber),
    text: m.text ?? '',
    status: STATUS[m.eMessageEventTypeID] ?? 'unknown',
    error: m.eMessageEventTypeID === 8 ? (m.errorDescription ?? 'Failed') : null,
    read: inbound ? Boolean(m.bIsRead) : null,
    createdAt: m.dtCreated,
    media: m.media.map((file) => ({
      id: file.uidMediaId,
      name: file.displayName,
      contentType: file.contentType,
      // Null until Echo has fetched the file from the carrier.
      url:
        file.bObtained && file.storagePath
          ? `/api/v1/media/${file.storagePath.replace(/^\//, '').split('/').map(encodeURIComponent).join('/')}`
          : null,
    })),
  };
}

/** A US/Canada number in any common spelling, as ten digits. */
function phoneNumber(value: unknown, field: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  const digits = raw.replace(/[\s().-]/g, '').replace(/^\+?1(?=\d{10}$)/, '');
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(digits))
    throw new ApiError(
      400,
      'invalid_request',
      `${field} must be a US or Canadian phone number, such as +17145550100`,
    );
  return digits;
}

// ── Limits and idempotency (per process, like the single web container) ──────

class RateLimiter {
  private counts = new Map<number, { minute: number; used: number }>();
  constructor(private perMinute: number) {}
  take(keyId: number): void {
    const now = Date.now();
    const minute = Math.floor(now / 60_000);
    const entry = this.counts.get(keyId);
    const used = entry?.minute === minute ? entry.used : 0;
    if (used >= this.perMinute)
      throw new ApiError(
        429,
        'rate_limited',
        `Limit of ${this.perMinute} per minute reached; wait ${Math.ceil(((minute + 1) * 60_000 - now) / 1000)} seconds`,
      );
    this.counts.set(keyId, { minute, used: used + 1 });
  }
}

interface SendResult {
  status: number;
  body: unknown;
}
/** Remembers each send by its key, so a retry returns the first outcome. */
class SendMemory {
  private sends = new Map<
    string,
    { at: number; fingerprint: string; result: Promise<SendResult> }
  >();
  run(
    id: string,
    fingerprint: string,
    send: () => Promise<SendResult>,
  ): Promise<SendResult> {
    const now = Date.now();
    // Insertion order is age order, so expired entries are all at the front.
    for (const [key, entry] of this.sends) {
      if (now - entry.at < IDEMPOTENCY_TTL_MS) break;
      this.sends.delete(key);
    }
    const earlier = this.sends.get(id);
    if (earlier) {
      if (earlier.fingerprint !== fingerprint)
        throw new ApiError(
          422,
          'idempotency_mismatch',
          'This Idempotency-Key was already used for a different message',
        );
      return earlier.result;
    }
    const result = send();
    this.sends.set(id, { at: now, fingerprint, result });
    return result;
  }
}

// ── Routes ───────────────────────────────────────────────────────────────────

const sendInput = z
  .object({
    to: z.string(),
    text: z.string().trim().min(1).max(MAX_TEXT),
  })
  .strict();
const idempotencyKey = z.string().regex(/^[\x21-\x7e]{1,128}$/);

export function registerPublicApi(
  app: express.Express,
  db: mysql.Pool,
  loadConfig: () => AppConfig,
  logger: {
    info: (obj: object, msg: string) => void;
    error: (obj: unknown) => void;
  },
): void {
  const api = express.Router();
  const requests = new RateLimiter(REQUESTS_PER_MINUTE);
  const sends = new RateLimiter(SENDS_PER_MINUTE);
  const memory = new SendMemory();
  const caller = (res: express.Response): ApiCaller => res.locals.apiCaller;

  async function echoService(
    res: express.Response,
    method: 'GET' | 'POST',
    target: string,
    values: Record<string, unknown> = {},
    timeout = 30_000,
  ) {
    const url = new URL(target, loadConfig().ECHO_SERVICE_BASE_URL);
    // Last, so nothing in the request can replace the key's own number.
    const input = { ...values, businessNumber: caller(res).iBusinessNumber };
    if (method === 'GET')
      for (const [name, value] of Object.entries(input))
        if (value !== undefined) url.searchParams.set(name, String(value));
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(input),
      signal: AbortSignal.timeout(timeout),
    });
    const data = await response.json();
    if (response.status === 400)
      throw new ApiError(400, 'invalid_request', data.error);
    if (response.status === 404)
      throw new ApiError(404, 'not_found', data.error ?? 'Not found');
    if (!response.ok) throw new Error(`EchoService answered ${response.status}`);
    return data;
  }

  const scope =
    (needed: Scope): express.RequestHandler =>
    (_req, res, next) => {
      if (!caller(res).scopes.includes(needed))
        throw new ApiError(
          403,
          'missing_scope',
          `This API key does not have ${needed} access`,
        );
      next();
    };

  api.get('/openapi.yaml', (_req, res) => {
    res.type('text/yaml');
    res.sendFile(path.join(__dirname, '..', 'openapi.v1.yaml'));
  });

  api.use(async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const key = /^Bearer (\S+)$/.exec(req.get('Authorization') ?? '')?.[1];
    const found = key ? await resolveApiKey(loadConfig(), key) : null;
    if (!found)
      throw new ApiError(
        401,
        'unauthorized',
        'Send a valid API key as "Authorization: Bearer ak_..."',
      );
    res.locals.apiCaller = found;
    requests.take(found.iApiKeyId);
    next();
  });

  api.get('/me', (_req, res) => {
    const { keyName, scopes, businessName, iBusinessNumber } = caller(res);
    res.json({
      number: e164(iBusinessNumber),
      business: businessName,
      key: { name: keyName, scopes },
    });
  });

  api.get('/conversations', scope('messages:read'), async (req, res) => {
    const limit = Number(req.query.limit ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new ApiError(400, 'invalid_request', 'limit must be 1 to 100');
    const { items } = (await echoService(res, 'GET', '/api/conversations')) as {
      items: {
        iCustomerNumber: number;
        lastAt: string;
        lastText: string;
        lastEventType: number;
        unreadCount: number | string;
      }[];
    };
    const matching = items.filter(
      (c) => req.query.unread !== 'true' || Number(c.unreadCount) > 0,
    );
    res.json({
      items: matching.slice(0, limit).map((c) => ({
        contact: e164(c.iCustomerNumber),
        unreadCount: Number(c.unreadCount),
        lastMessageAt: c.lastAt,
        lastMessagePreview: c.lastText,
        lastMessageStatus: STATUS[Number(c.lastEventType)] ?? 'unknown',
      })),
      hasMore: matching.length > limit,
    });
  });

  api.post(
    '/conversations/:contact/read',
    scope('messages:send'),
    async (req, res) => {
      const contact = phoneNumber(req.params.contact, 'contact');
      await echoService(res, 'POST', `/api/conversations/${contact}/read`);
      res.json({ contact: e164(contact), read: true });
    },
  );

  api.get('/messages', scope('messages:read'), async (req, res) => {
    const { contact, after, before, direction, unread, limit } = req.query;
    const { items, hasMore } = (await echoService(res, 'GET', '/api/messages', {
      customer:
        contact === undefined ? undefined : phoneNumber(contact, 'contact'),
      after,
      before,
      direction,
      unread,
      limit,
    })) as { items: StoredMessage[]; hasMore: boolean };
    res.json({ items: items.map(messageView), hasMore });
  });

  api.get('/messages/:id', scope('messages:read'), async (req, res) => {
    const id = String(req.params.id);
    if (!/^\d{1,15}$/.test(id))
      throw new ApiError(404, 'not_found', 'Message not found');
    const { item } = (await echoService(res, 'GET', `/api/messages/${id}`)) as {
      item: StoredMessage;
    };
    res.json(messageView(item));
  });

  api.post('/messages', scope('messages:send'), async (req, res) => {
    const input = sendInput.safeParse(req.body);
    if (!input.success)
      throw new ApiError(
        400,
        'invalid_request',
        `Send {"to": "+17145550100", "text": "..."} with 1 to ${MAX_TEXT} characters of text`,
      );
    const to = phoneNumber(input.data.to, 'to');
    const { text } = input.data;
    const { iApiKeyId, iUserId, iBusinessNumber } = caller(res);
    if (to === String(iBusinessNumber))
      throw new ApiError(400, 'invalid_request', 'to is this key’s own number');
    const header = req.get('Idempotency-Key');
    if (header !== undefined && !idempotencyKey.safeParse(header).success)
      throw new ApiError(
        400,
        'invalid_request',
        'Idempotency-Key must be 1 to 128 printable characters',
      );

    const send = async (): Promise<SendResult> => {
      let data;
      try {
        data = await echoService(
          res,
          'POST',
          `/api/conversations/${to}/send`,
          { text },
          60_000,
        );
      } catch (error) {
        logger.error(error);
        data = { ok: false };
      }
      logger.info(
        { iApiKeyId, iUserId, iMessageId: data.iMessageId, ok: data.ok },
        'API send',
      );
      if (data.ok)
        return {
          status: 202,
          body: {
            id: data.iMessageId ?? null,
            status: 'sending',
            from: e164(iBusinessNumber),
            to: e164(to),
            text,
          },
        };
      return {
        status: 502,
        body: {
          error: data.carrierRejected
            ? {
                code: 'send_rejected',
                message: 'The carrier refused the message; it was not sent',
                details: data.details,
              }
            : {
                code: 'send_unconfirmed',
                message:
                  'The message may or may not have been sent. Do not resend it without checking with a person.',
              },
        },
      };
    };
    // Taken inside, so a retry that only replays an earlier outcome is free.
    const limited = () => {
      sends.take(iApiKeyId);
      return send();
    };
    const result = await (header
      ? memory.run(
          `${iApiKeyId}:${header}`,
          crypto.createHash('sha256').update(`${to}\n${text}`).digest('hex'),
          limited,
        )
      : limited());
    res.status(result.status).json(result.body);
  });

  api.use('/media', scope('messages:read'));
  registerMediaRoute(
    api,
    db,
    loadConfig,
    async (_req, res) => caller(res),
    '/api/v1/media',
  );

  api.use(() => {
    throw new ApiError(404, 'not_found', 'No such API endpoint');
  });
  api.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      if (res.headersSent) return next(err);
      const reply = (status: number, code: string, message: string) =>
        res.status(status).json({ error: { code, message } });
      if (err instanceof ApiError) {
        if (err.status === 429)
          res.set('Retry-After', String(60 - (Math.floor(Date.now() / 1000) % 60)));
        return reply(err.status, err.code, err.message);
      }
      logger.error(err);
      if (
        err instanceof IdentityUnavailableError ||
        err instanceof SettingsUnavailableError
      )
        return reply(503, 'unavailable', 'Echo is temporarily unavailable');
      return reply(502, 'unavailable', 'Echo could not complete the request');
    },
  );
  app.use('/api/v1', api);
}
