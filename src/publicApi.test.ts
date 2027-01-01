import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import YAML from 'yamljs';
import { buildApp } from './app';
import { loadConfig, setConfigForTesting, type AppConfig } from './config';
import { REQUESTS_PER_MINUTE, SENDS_PER_MINUTE } from './publicApi';

const db = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('./db', () => ({ getDb: () => db }));

const origin = 'https://echo.x.tld';
const session = 'a'.repeat(64);
const key = `ak_${'1'.repeat(64)}`;
const readOnly = `ak_${'2'.repeat(64)}`;
const scopes: Record<string, string[]> = {
  [key]: ['messages:read', 'messages:send'],
  [readOnly]: ['messages:read'],
};
let calls: { url: URL; method: string; body: any; headers: any }[];
let echo: (url: URL, body: any) => { status?: number; data: unknown };
const toEcho = () => calls.filter((c) => c.url.hostname === 'echo-service');
/** Moves the clock without letting the settings snapshot expire. */
function advance(ms: number) {
  const config = loadConfig();
  vi.setSystemTime(Date.now() + ms);
  setConfigForTesting(config);
}
const bearer = (k = key) => ({ Authorization: `Bearer ${k}` });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T12:00:10Z') });
  vi.stubEnv('LOG_LEVEL', 'silent');
  setConfigForTesting({
    APP_BASE_URL: origin,
    IDENTITY_BASE_URL: 'https://identity.x.tld',
    IDENTITY_CLIENT_SECRET: 'trusted-server',
    ECHO_SERVICE_BASE_URL: 'http://echo-service:3000',
    MEDIA_INTERNAL_BASE_URL: 'http://echo-media:8082',
  } as AppConfig);
  db.query.mockReset();
  calls = [];
  echo = () => ({ data: { ok: true, iMessageId: 41, items: [], hasMore: false } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | string, init: RequestInit = {}) => {
      const url = new URL(input);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method: init.method ?? 'GET', body, headers: init.headers });
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status });
      if (url.hostname === 'echo-service') {
        const { data, status } = echo(url, body);
        return json(data, status);
      }
      if (url.hostname === 'echo-media')
        return new Response('png', { headers: { 'Content-Type': 'image/png' } });
      if (url.pathname === '/api/keys/introspect')
        return json(
          scopes[body.key]
            ? {
                active: true,
                key: { iApiKeyId: body.key === key ? 1 : 2, name: 'Clawdy', scopes: scopes[body.key] },
                user: { iUserId: 91, email: null, displayName: null },
                tenant: { iTenantId: 11, name: 'First office' },
                phoneNumber: '+17145550001',
              }
            : { active: false },
        );
      if (url.pathname === '/api/sessions/introspect')
        return json({
          active: true,
          user: { iUserId: 91, email: null, displayName: null, superAdmin: false },
          tenants: [{ iTenantId: 11, name: 'First office', slug: 'first', role: 'USER', bEnabled: true }],
          numbers: [
            { iPhoneNumberId: 5, iTenantId: 11, phoneNumber: '+17145550001', label: '', bVoice: true, bMessaging: true, bEnabled: true, accessPolicy: 'TENANT_MEMBERS', iVersion: 1 },
          ],
          selectedTenantId: 11,
        });
      if (url.pathname === '/api/keys' && init.method === 'POST')
        return json({ iApiKeyId: 1, key }, 201);
      return json({ keys: [] });
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('API key authentication', () => {
  it('accepts only an active key in the Authorization header', async () => {
    const app = buildApp();
    for (const headers of [
      {},
      bearer('ak_nonsense'),
      bearer(`ak_${'9'.repeat(64)}`),
      bearer(session),
      { Cookie: `__Host-echo_platform_session=${session}` },
    ]) {
      const response = await request(app).get('/api/v1/messages').set(headers);
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('unauthorized');
    }
    expect(toEcho()).toHaveLength(0);
    const me = await request(app).get('/api/v1/me').set(bearer());
    expect(me.body).toEqual({
      number: '+17145550001',
      business: 'First office',
      key: { name: 'Clawdy', scopes: scopes[key] },
    });
    expect(calls.at(-1)?.body).toEqual({ key, appOrigin: origin });
  });
  it('does not open the browser API to keys, or relax its same-origin rule', async () => {
    const app = buildApp();
    expect((await request(app).get('/api/conversations').set(bearer())).status).toBe(401);
    expect(
      (await request(app).post('/api/conversations/7145550009/send').set(bearer()).send({ text: 'x' })).status,
    ).toBe(403);
  });
  it('keeps a read-only key from sending or marking read', async () => {
    const app = buildApp();
    for (const [path, body] of [
      ['/api/v1/messages', { to: '7145550009', text: 'hi' }],
      ['/api/v1/conversations/7145550009/read', {}],
    ] as const) {
      const response = await request(app).post(path).set(bearer(readOnly)).send(body);
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('missing_scope');
    }
    expect(toEcho()).toHaveLength(0);
  });
  it('limits requests per key', async () => {
    const app = buildApp();
    for (let i = 0; i < REQUESTS_PER_MINUTE; i++)
      await request(app).get('/api/v1/me').set(bearer());
    const limited = await request(app).get('/api/v1/me').set(bearer());
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('50');
    expect((await request(app).get('/api/v1/me').set(bearer(readOnly))).status).toBe(200);
  });
});

describe('reading', () => {
  it('reads only the key’s number and presents a stable shape', async () => {
    echo = () => ({
      data: {
        hasMore: true,
        items: [
          {
            iMessageId: 8, sMessageId: 'carrier-id', bInbound: 1, iBusinessNumber: 7145550001, iCustomerNumber: 7145550009,
            text: null, dtCreated: '2027-01-01T10:00:00.000Z', eMessageEventTypeID: 1, bIsRead: 0, errorDescription: null,
            media: [{ uidMediaId: 'm', displayName: 'a b.png', contentType: 'image/png', iContentLength: 3, bObtained: 1, storagePath: '7145550001/7145550009/8/a b.png' }],
          },
          {
            iMessageId: 9, bInbound: 0, iCustomerNumber: 7145550009, text: 'yo', dtCreated: '2027-01-01T10:01:00.000Z',
            eMessageEventTypeID: 8, bIsRead: 0, errorDescription: 'blocked', media: [],
          },
        ],
      },
    });
    const response = await request(buildApp())
      .get('/api/v1/messages?contact=(714)%20555-0009&after=7&businessNumber=7145550002')
      .set(bearer());
    expect(Object.fromEntries(toEcho()[0].url.searchParams)).toEqual({
      customer: '7145550009', after: '7', businessNumber: '7145550001',
    });
    expect(response.body).toEqual({
      hasMore: true,
      items: [
        {
          id: 8, direction: 'inbound', contact: '+17145550009', text: '', status: 'received', error: null, read: false,
          createdAt: '2027-01-01T10:00:00.000Z',
          media: [{ id: 'm', name: 'a b.png', contentType: 'image/png', url: '/api/v1/media/7145550001/7145550009/8/a%20b.png' }],
        },
        {
          id: 9, direction: 'outbound', contact: '+17145550009', text: 'yo', status: 'failed', error: 'blocked', read: null,
          createdAt: '2027-01-01T10:01:00.000Z', media: [],
        },
      ],
    });
  });
  it('filters conversations and passes on not-found and invalid filters', async () => {
    const app = buildApp();
    echo = () => ({
      data: {
        items: [
          { iCustomerNumber: 7145550009, lastAt: 't', lastText: 'hi', lastEventType: 1, unreadCount: '2' },
          { iCustomerNumber: 7145550008, lastAt: 't', lastText: 'ok', lastEventType: 4, unreadCount: '0' },
        ],
      },
    });
    const response = await request(app).get('/api/v1/conversations?unread=true').set(bearer());
    expect(response.body).toEqual({
      hasMore: false,
      items: [{ contact: '+17145550009', unreadCount: 2, lastMessageAt: 't', lastMessagePreview: 'hi', lastMessageStatus: 'received' }],
    });
    echo = () => ({ status: 404, data: { error: 'Message not found' } });
    expect((await request(app).get('/api/v1/messages/77').set(bearer())).body.error.code).toBe('not_found');
    echo = () => ({ status: 400, data: { error: 'limit must be 1 to 100' } });
    const invalid = await request(app).get('/api/v1/messages?limit=999').set(bearer());
    expect([invalid.status, invalid.body.error.message]).toEqual([400, 'limit must be 1 to 100']);
    expect((await request(app).get('/api/v1/nothing').set(bearer())).status).toBe(404);
  });
  it('serves only attachments owned by the key’s number', async () => {
    const app = buildApp();
    db.query.mockResolvedValueOnce([[{ id: 'm' }]]).mockResolvedValueOnce([[]]);
    const file = await request(app).get('/api/v1/media/7145550001/x/a%20b.png').set(bearer());
    expect(file.status).toBe(200);
    expect(db.query.mock.calls[0][1].slice(0, 2)).toEqual([7145550001, '/7145550001/x/a b.png']);
    expect((await request(app).get('/api/v1/media/7145550002/x/a.png').set(bearer())).status).toBe(404);
    expect((await request(app).get('/api/v1/media/7145550001/x/a.png')).status).toBe(401);
  });
});

describe('sending', () => {
  const send = (app: ReturnType<typeof buildApp>, body: object, idempotency?: string) => {
    const call = request(app).post('/api/v1/messages').set(bearer());
    return (idempotency ? call.set('Idempotency-Key', idempotency) : call).send(body);
  };
  it('sends from the key’s number without a browser Origin', async () => {
    const response = await send(buildApp(), { to: '+1 714-555-0009', text: ' hi ' });
    expect(response.status).toBe(202);
    expect(response.body).toEqual({ id: 41, status: 'sending', from: '+17145550001', to: '+17145550009', text: 'hi' });
    expect(toEcho()[0].url.pathname).toBe('/api/conversations/7145550009/send');
    expect(toEcho()[0].body).toEqual({ text: 'hi', businessNumber: 7145550001 });
  });
  it('refuses anything that is not one clear recipient and text', async () => {
    const app = buildApp();
    for (const body of [
      { to: '55501', text: 'x' },
      { to: '+447911123456', text: 'x' },
      { to: '17145550009999', text: 'x' },
      { to: '7145550001', text: 'x' },
      { to: '7145550009', text: '  ' },
      { to: '7145550009', text: 'x'.repeat(1601) },
      { to: '7145550009', text: 'x', from: '7145550002' },
      { to: ['7145550009'], text: 'x' },
    ])
      expect((await send(app, body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    const malformed = await request(app).post('/api/v1/messages').set(bearer()).set('Content-Type', 'application/json').send('{');
    expect([malformed.status, malformed.body.error.code]).toEqual([400, 'invalid_request']);
    expect(toEcho()).toHaveLength(0);
  });
  it('sends once per Idempotency-Key, also for simultaneous retries', async () => {
    const app = buildApp();
    const body = { to: '7145550009', text: 'hi' };
    const [a, b] = await Promise.all([send(app, body, 'k1'), send(app, body, 'k1')]);
    const c = await send(app, { ...body, to: '+17145550009' }, 'k1');
    expect([a.body, b.body]).toEqual([c.body, c.body]);
    expect(toEcho()).toHaveLength(1);
    expect((await send(app, { ...body, text: 'other' }, 'k1')).status).toBe(422);
    expect((await send(app, body, 'k2')).status).toBe(202);
    expect(toEcho()).toHaveLength(2);
    advance(25 * 60 * 60 * 1000);
    await send(app, body, 'k1');
    expect(toEcho()).toHaveLength(3);
  });
  it('separates a refusal from an unknown outcome, and never retries either', async () => {
    const app = buildApp();
    echo = () => ({ data: { ok: false, carrierRejected: true, details: { type: 'bad-number' } } });
    const refused = await send(app, { to: '7145550009', text: 'hi' }, 'r');
    expect([refused.status, refused.body.error.code, refused.body.error.details]).toEqual([502, 'send_rejected', { type: 'bad-number' }]);
    echo = () => ({ data: { ok: false, details: 'connect ECONNREFUSED 10.0.0.5' } });
    const unknown = await send(app, { to: '7145550009', text: 'hi' }, 'u');
    expect(unknown.body.error.code).toBe('send_unconfirmed');
    expect(JSON.stringify(unknown.body)).not.toContain('10.0.0.5');
    echo = () => { throw new TypeError('fetch failed'); };
    expect((await send(app, { to: '7145550009', text: 'hi' }, 'f')).body.error.code).toBe('send_unconfirmed');
    await send(app, { to: '7145550009', text: 'hi' }, 'f');
    expect(toEcho()).toHaveLength(3);
  });
  it('limits sends, not replays of an earlier send', async () => {
    const app = buildApp();
    const body = { to: '7145550009', text: 'hi' };
    for (let i = 0; i < SENDS_PER_MINUTE; i++)
      expect((await send(app, body, `n${i}`)).status).toBe(202);
    expect((await send(app, body, 'one-more')).status).toBe(429);
    expect((await send(app, body, 'n0')).status).toBe(202);
    advance(60_000);
    expect((await send(app, body, 'one-more')).status).toBe(202);
  });
});

describe('managing keys', () => {
  const cookie = { Cookie: `__Host-echo_platform_session=${session}` };
  it('lets an ordinary member create a key for their own number only', async () => {
    const app = buildApp();
    const create = (body: object, headers: object = { ...cookie, Origin: origin }) =>
      request(app).post('/api/keys').set(headers).send(body);
    const input = { name: 'Clawdy', businessNumber: '7145550001', access: 'read-send' };
    expect((await create(input, cookie)).status).toBe(403);
    expect((await create(input, { Origin: origin })).status).toBe(401);
    expect((await create({ ...input, businessNumber: '7145550002' })).status).toBe(403);
    expect((await create({ ...input, access: 'everything' })).status).toBe(400);
    const created = await create(input);
    expect(created.status).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const call = calls.at(-1)!;
    expect(call.headers.Authorization).toBe(`Bearer ${session}`);
    expect(call.body).toEqual({ name: 'Clawdy', iPhoneNumberId: 5, scopes: ['messages:read', 'messages:send'] });
  });
  it('shows the page to members and sends others to sign in', async () => {
    const app = buildApp();
    expect((await request(app).get('/api-keys').set(cookie)).text).toContain('Create a key');
    expect((await request(app).get('/api-keys')).status).toBe(302);
  });
  it('publishes the contract and the skill without a key', async () => {
    const app = buildApp();
    const contract = await request(app).get('/api/v1/openapi.yaml').buffer(true).parse((res, done) => {
      let text = ''; res.on('data', (c) => (text += c)); res.on('end', () => done(null, text));
    });
    expect(Object.keys(YAML.parse(contract.body).paths)).toContain('/messages');
    expect((await request(app).get('/skills/echo-sms/SKILL.md')).status).toBe(200);
  });
});
