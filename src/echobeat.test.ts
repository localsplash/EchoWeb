import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { buildApp } from './app';
import { loadEnv, setConfigForTesting, type AppConfig } from './config';
import { parseClients } from './echobeat';
import { ActivityLog } from './activityLog';

const fake = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
vi.mock('./db', () => ({
  getDb: () => ({ query: async () => [fake.rows] }),
}));

const origin = 'https://echobeat.x.tld';
const CSV = [
  'business_name,ct_tychron_number,forward_to_number',
  '"Acme Plumbing, Inc.",12025550101,12025550901',
  'Second Shop,12025550102,12025550902',
].join('\n');

let dir: string;
let calls: Array<{ url: URL; method: string; body: Record<string, unknown> | null }>;

function start(overrides: Partial<AppConfig> = {}) {
  vi.stubEnv('LOG_LEVEL', 'silent');
  vi.stubEnv('SETTINGS_SOURCE', 'env');
  setConfigForTesting({
    ...loadEnv(),
    ECHOBEAT_ADMIN_PASSWORD: 'open sesame',
    ECHOBEAT_CLIENTS_FILE: path.join(dir, 'clients.csv'),
    ECHO_SERVICE_BASE_URL: 'http://echo-service.test',
    APP_BASE_URL: origin,
    ...overrides,
  } as AppConfig);
  return buildApp();
}

async function signIn(app: ReturnType<typeof buildApp>): Promise<string> {
  const response = await request(app)
    .post('/admin/login')
    .set('Origin', origin)
    .type('form')
    .send({ password: 'open sesame' });
  return String(response.headers['set-cookie']).split(';')[0];
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'echobeat-web-'));
  fs.writeFileSync(path.join(dir, 'clients.csv'), CSV);
  fake.rows = [];
  calls = [];
  vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
    calls.push({
      url: new URL(String(input)),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return new Response(JSON.stringify({ items: [] }), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  // Activity is written in the background; let it land before removing the folder.
  await ActivityLog.flushAll();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('client list', () => {
  it('reads quoted names and rejects the whole file on any bad row', () => {
    expect(parseClients(CSV)).toEqual({
      errors: [],
      clients: [
        { businessName: 'Acme Plumbing, Inc.', trackingNumber: '12025550101', forwardToNumber: '12025550901' },
        { businessName: 'Second Shop', trackingNumber: '12025550102', forwardToNumber: '12025550902' },
      ],
    });
    const bad = parseClients(`${CSV}\nShort,2025550103,12025550903\nRepeat,12025550101,12025550904\n${'x'.repeat(101)},12025550105,12025550905`);
    expect(bad.clients).toEqual([]);
    expect(bad.errors).toEqual([
      'Row 4: ct_tychron_number is not 11 digits starting with 1',
      'Row 5: ct_tychron_number repeats an earlier row',
      'Row 6: business_name is over 100 characters',
    ]);
    expect(parseClients('name,number\nA,1').errors[0]).toMatch(/first row must name the columns/);
  });

  it('refuses a forward_to_number that is a tracking number on the list, which would loop', () => {
    const looped = parseClients(`${CSV}\nThird,12025550103,12025550101`);
    expect(looped.clients).toEqual([]);
    expect(looped.errors).toEqual(['Row 4: forward_to_number 12025550101 is a tracking number on this list']);
  });

  it('keeps clients.json beside the CSV for EchoService, written at start and on every upload', async () => {
    const app = start();
    const json = () => JSON.parse(fs.readFileSync(path.join(dir, 'clients.json'), 'utf8'));
    expect(json().clients).toEqual(parseClients(CSV).clients);
    expect(json().savedAt).toEqual(expect.any(String));

    const cookie = await signIn(app);
    await request(app)
      .post('/admin/api/clients')
      .set('Origin', origin)
      .set('Cookie', cookie)
      .set('Content-Type', 'text/csv')
      .send('business_name,ct_tychron_number,forward_to_number\nNew Client,12025550300,12025550301');
    expect(json().clients).toEqual([
      { businessName: 'New Client', trackingNumber: '12025550300', forwardToNumber: '12025550301' },
    ]);
    // A rejected upload leaves both files as they were.
    await request(app)
      .post('/admin/api/clients')
      .set('Origin', origin)
      .set('Cookie', cookie)
      .set('Content-Type', 'text/csv')
      .send('business_name,ct_tychron_number,forward_to_number\nBad,123,456');
    expect(json().clients[0].trackingNumber).toBe('12025550300');
  });
});

describe('a client link', () => {
  it('opens the messaging view for a listed number and proxies with that business number', async () => {
    const app = start();
    const page = await request(app).get('/12025550101');
    expect(page.status).toBe(200);
    expect(page.text).toContain('id="businessName"');

    const list = await request(app).get('/12025550101/api/conversations');
    expect(list.status).toBe(200);
    expect(calls[0].url.href).toBe('http://echo-service.test/api/conversations?businessNumber=2025550101');

    const name = await request(app).get('/12025550101/api/business-phones');
    expect(name.body.item.displayName).toBe('Acme Plumbing, Inc.');

    await request(app)
      .post('/12025550102/api/conversations/3105550000/send')
      .set('Origin', origin)
      .send({ text: 'hello', businessNumber: 9999999999 });
    expect(calls[1].url.pathname).toBe('/api/conversations/3105550000/send');
    expect(calls[1].body).toEqual({ text: 'hello', draftMediaIds: [], businessNumber: 2025550102 });
  });

  it('opens with the 10-digit number too, as the forwarding alert links it', async () => {
    const app = start();
    const page = await request(app).get('/2025550101');
    expect(page.status).toBe(200);
    expect((await request(app).get('/2025550101/api/business-phones')).body.item.displayName).toBe('Acme Plumbing, Inc.');
    await request(app).get('/2025550101/api/conversations');
    expect(calls[0].url.href).toBe('http://echo-service.test/api/conversations?businessNumber=2025550101');
    expect((await request(app).get('/2025550199')).status).toBe(404);
  });

  it('answers an unlisted number, and anything without a number, as not found', async () => {
    const app = start();
    expect((await request(app).get('/12025550199')).status).toBe(404);
    expect((await request(app).get('/12025550199/api/conversations')).status).toBe(404);
    for (const route of ['/api/conversations', '/api/me', '/settings', '/auth/identity', '/choose-business', '/api/carrier-applications'])
      expect((await request(app).get(route)).status, route).toBe(404);
    expect((await request(app).get('/12025550101/api/carrier-applications')).status).toBe(404);
    expect((await request(app).get('/12025550101/settings')).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('lets the client mark a sender as spam or not spam, and nothing else', async () => {
    const app = start();
    const marked = await request(app)
      .post('/12025550101/api/conversations/3105550000/spam')
      .set('Origin', origin)
      .send({ spam: true, businessNumber: 9999999999 });
    expect(marked.status).toBe(200);
    expect(calls[0].url.href).toBe('http://echo-service.test/api/conversations/3105550000/spam');
    expect(calls[0].body).toEqual({ spam: true, businessNumber: 2025550101 });
    await request(app).post('/12025550101/api/conversations/3105550000/spam').set('Origin', origin).send({ spam: false });
    expect(calls[1].body).toEqual({ spam: false, businessNumber: 2025550101 });
    const bad = await request(app).post('/12025550101/api/conversations/3105550000/spam').set('Origin', origin).send({ spam: 'yes' });
    expect(bad.status).toBe(400);
    expect((await request(app).post('/12025550199/api/conversations/3105550000/spam').set('Origin', origin).send({ spam: true })).status).toBe(404);
    expect(calls).toHaveLength(2);
  });

  it('never deletes messages or conversations', async () => {
    const app = start();
    const gone = await request(app).delete('/12025550101/api/conversations/3105550000').set('Origin', origin);
    expect(gone.status).toBe(403);
    expect((await request(app).delete('/12025550101/api/messages/5').set('Origin', origin)).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe('/admin', () => {
  it('needs the password, and a wrong one gets nothing', async () => {
    const app = start();
    expect((await request(app).get('/admin')).text).toContain('name="password"');
    expect((await request(app).get('/admin/api/overview')).status).toBe(401);
    const wrong = await request(app).post('/admin/login').set('Origin', origin).type('form').send({ password: 'nope' });
    expect(wrong.headers.location).toBe('/admin?error=1');
    expect(wrong.headers['set-cookie']).toBeUndefined();
    expect((await request(app).get('/admin/api/overview').set('Cookie', 'echobeat_admin=9999999999.' + 'a'.repeat(64))).status).toBe(401);
  });

  it('lists every client number and, separately, numbers outside the list that got messages', async () => {
    const app = start();
    const cookie = await signIn(app);
    fake.rows = [
      { iBusinessNumber: 2025550101, total: 5, inbound: 4, unread: 2, spam: 1, lastAt: '2026-12-17T10:00:00.000Z' },
      { iBusinessNumber: 2025550777, total: 1, inbound: 1, unread: 1, lastAt: '2026-12-17T11:00:00.000Z' },
    ];
    expect((await request(app).get('/admin').set('Cookie', cookie)).text).toContain('Unlisted numbers');
    const overview = await request(app).get('/admin/api/overview').set('Cookie', cookie);
    expect(overview.body.clients).toEqual([
      { businessName: 'Acme Plumbing, Inc.', trackingNumber: '12025550101', forwardToNumber: '12025550901', carrier: 'Tychron', total: 5, inbound: 4, unread: 2, spam: 1, lastAt: '2026-12-17T10:00:00.000Z', lastOpened: null },
      { businessName: 'Second Shop', trackingNumber: '12025550102', forwardToNumber: '12025550902', carrier: 'Tychron', total: 0, inbound: 0, unread: 0, spam: 0, lastAt: null, lastOpened: null },
    ]);
    expect(overview.body.unknown).toEqual([
      { number: '12025550777', total: 1, inbound: 1, unread: 1, spam: 0, lastAt: '2026-12-17T11:00:00.000Z', lastOpened: null },
    ]);
  });

  it('lets an admin open an unlisted number, and look at a client without marking it read', async () => {
    const app = start();
    const cookie = await signIn(app);
    const unlisted = await request(app).get('/12025550777/api/conversations').set('Cookie', cookie);
    expect(unlisted.status).toBe(200);
    expect(calls[0].url.searchParams.get('businessNumber')).toBe('2025550777');

    const peek = await request(app).post('/12025550101/api/conversations/3105550000/read').set('Origin', origin).set('Cookie', cookie);
    expect(peek.body).toEqual({ ok: true, skipped: 'admin view' });
    expect(calls).toHaveLength(1);
    // The client's own visit does mark it read.
    await request(app).post('/12025550101/api/conversations/3105550000/read').set('Origin', origin);
    expect(calls[1].url.pathname).toBe('/api/conversations/3105550000/read');
  });

  it('reads and saves the Tychron setup through EchoService, for admins only', async () => {
    const app = start();
    expect((await request(app).get('/admin/api/tychron')).status).toBe(401);
    expect((await request(app).put('/admin/api/tychron').set('Origin', origin).send({ apiToken: 'x' })).status).toBe(401);
    expect(calls).toEqual([]);

    const cookie = await signIn(app);
    const shown = await request(app).get('/admin/api/tychron').set('Cookie', cookie);
    expect(calls[0].url.href).toBe('http://echo-service.test/api/echobeat/tychron');
    expect(shown.body.callbackUrl).toBe('https://echobeat.x.tld/Messaging/WebhookHandlers/MobileMessages');

    await request(app)
      .put('/admin/api/tychron')
      .set('Origin', origin)
      .set('Cookie', cookie)
      .send({ apiToken: 'new-token', webhookUser: '', smsUrl: 7, somethingElse: 'ignored' });
    expect(calls[1].method).toBe('PUT');
    // Only known text fields travel on; an empty string means "clear".
    expect(calls[1].body).toEqual({ apiToken: 'new-token', webhookUser: '' });
  });

  it('reads, saves and tests the spam check settings through EchoService, for admins only', async () => {
    const app = start();
    expect((await request(app).get('/admin/api/spam')).status).toBe(401);
    expect((await request(app).put('/admin/api/spam').set('Origin', origin).send({ enabled: false })).status).toBe(401);
    expect(calls).toEqual([]);
    const cookie = await signIn(app);
    await request(app).get('/admin/api/spam').set('Cookie', cookie);
    await request(app).put('/admin/api/spam').set('Origin', origin).set('Cookie', cookie).send({ enabled: false, model: 'gemini-x' });
    await request(app).post('/admin/api/spam/test').set('Origin', origin).set('Cookie', cookie).send({ text: 'Buy SEO' });
    expect(calls.map((c) => [c.method, c.url.pathname, c.body])).toEqual([
      ['GET', '/api/echobeat/spam', null],
      ['PUT', '/api/echobeat/spam', { enabled: false, model: 'gemini-x' }],
      ['POST', '/api/echobeat/spam/test', { text: 'Buy SEO' }],
    ]);
  });

  it('lists every spam message across numbers, with client names, for admins only', async () => {
    const app = start();
    expect((await request(app).get('/admin/api/spam-messages')).status).toBe(401);
    const cookie = await signIn(app);
    fake.rows = [
      { iMessageId: 9, iBusinessNumber: 2025550101, iCustomerNumber: 3105550000, text: 'Get SEO now', dtCreated: '2026-12-18T10:00:00.000Z', bIsRead: 0, mediaCount: 0, flaggedBy: 'model', flaggedAt: '2026-12-18T10:00:01.000Z' },
      { iMessageId: 7, iBusinessNumber: 2025550777, iCustomerNumber: 3105550001, text: null, dtCreated: '2026-12-18T09:00:00.000Z', bIsRead: 1, mediaCount: 2, flaggedBy: 'manual', flaggedAt: '2026-12-18T09:30:00.000Z' },
    ];
    const list = await request(app).get('/admin/api/spam-messages').set('Cookie', cookie);
    expect(list.body).toEqual({
      ready: true,
      limit: 500,
      items: [
        { iMessageId: 9, number: '12025550101', businessName: 'Acme Plumbing, Inc.', from: '13105550000', text: 'Get SEO now', mediaCount: 0, at: '2026-12-18T10:00:00.000Z', read: false, flaggedBy: 'model', flaggedAt: '2026-12-18T10:00:01.000Z' },
        { iMessageId: 7, number: '12025550777', businessName: null, from: '13105550001', text: '', mediaCount: 2, at: '2026-12-18T09:00:00.000Z', read: true, flaggedBy: 'manual', flaggedAt: '2026-12-18T09:30:00.000Z' },
      ],
    });
  });

  it('reads and sets forwarding, and retries a forward, through EchoService, for admins only', async () => {
    const app = start();
    expect((await request(app).get('/admin/api/forwarding')).status).toBe(401);
    expect((await request(app).put('/admin/api/forwarding').set('Origin', origin).send({ mode: 'on' })).status).toBe(401);
    expect((await request(app).post('/admin/api/forwarding/5/retry').set('Origin', origin)).status).toBe(401);
    expect(calls).toEqual([]);
    const cookie = await signIn(app);
    await request(app).get('/admin/api/forwarding').set('Cookie', cookie);
    await request(app).put('/admin/api/forwarding').set('Origin', origin).set('Cookie', cookie).send({ mode: 'on', other: 1 });
    await request(app).post('/admin/api/forwarding/5/retry').set('Origin', origin).set('Cookie', cookie);
    expect((await request(app).post('/admin/api/forwarding/x/retry').set('Origin', origin).set('Cookie', cookie)).status).toBe(400);
    expect(calls.map((c) => [c.method, c.url.pathname, c.body])).toEqual([
      ['GET', '/api/echobeat/forwarding', null],
      ['PUT', '/api/echobeat/forwarding', { mode: 'on' }],
      ['POST', '/api/echobeat/forwarding/5/retry', {}],
    ]);
  });

  it('reads and sets form fill forwarding, and retries a form fill, through EchoService, for admins only', async () => {
    const app = start();
    expect((await request(app).get('/admin/api/formfills')).status).toBe(401);
    expect((await request(app).put('/admin/api/formfills').set('Origin', origin).send({ mode: 'on' })).status).toBe(401);
    expect((await request(app).post('/admin/api/formfills/5/retry').set('Origin', origin)).status).toBe(401);
    expect(calls).toEqual([]);
    const cookie = await signIn(app);
    await request(app).get('/admin/api/formfills').set('Cookie', cookie);
    await request(app).put('/admin/api/formfills').set('Origin', origin).set('Cookie', cookie).send({ mode: 'dry-run', other: 1 });
    await request(app).post('/admin/api/formfills/5/retry').set('Origin', origin).set('Cookie', cookie);
    expect((await request(app).post('/admin/api/formfills/x/retry').set('Origin', origin).set('Cookie', cookie)).status).toBe(400);
    expect(calls.map((c) => [c.method, c.url.pathname, c.body])).toEqual([
      ['GET', '/api/echobeat/formfills', null],
      ['PUT', '/api/echobeat/formfills', { mode: 'dry-run' }],
      ['POST', '/api/echobeat/formfills/5/retry', {}],
    ]);
  });

  it('keeps VibeSite form fills apart from Duda ones, for admins only', async () => {
    const app = start();
    const path = '/admin/api/vibesite-formfills';
    expect((await request(app).get(path)).status).toBe(401);
    expect((await request(app).put(path).set('Origin', origin).send({ mode: 'on' })).status).toBe(401);
    expect((await request(app).post(`${path}/5/retry`).set('Origin', origin)).status).toBe(401);
    expect(calls).toEqual([]);
    const cookie = await signIn(app);
    await request(app).get(path).set('Cookie', cookie);
    await request(app).put(path).set('Origin', origin).set('Cookie', cookie).send({ mode: 'dry-run', other: 1 });
    await request(app).post(`${path}/5/retry`).set('Origin', origin).set('Cookie', cookie);
    expect((await request(app).post(`${path}/x/retry`).set('Origin', origin).set('Cookie', cookie)).status).toBe(400);
    expect(calls.map((c) => [c.method, c.url.pathname, c.body])).toEqual([
      ['GET', '/api/echobeat/vibesite-formfills', null],
      ['PUT', '/api/echobeat/vibesite-formfills', { mode: 'dry-run' }],
      ['POST', '/api/echobeat/vibesite-formfills/5/retry', {}],
    ]);
  });

  it('lets an admin clear a sender for one number', async () => {
    const app = start();
    const post = (body: object, cookie?: string) => {
      const r = request(app).post('/admin/api/spam-number').set('Origin', origin);
      return (cookie ? r.set('Cookie', cookie) : r).send(body);
    };
    expect((await post({ number: '12025550101', from: '13105550000', spam: false })).status).toBe(401);
    const cookie = await signIn(app);
    expect((await post({ number: '12025550101', from: '13105550000', spam: 'no' }, cookie)).status).toBe(400);
    expect((await post({ number: 'x', from: '13105550000', spam: false }, cookie)).status).toBe(400);
    expect(calls).toEqual([]);
    await post({ number: '12025550101', from: '13105550000', spam: false }, cookie);
    expect(calls[0].url.href).toBe('http://echo-service.test/api/conversations/13105550000/spam');
    expect(calls[0].body).toEqual({ spam: false, businessNumber: 2025550101 });
  });

  it('replaces the client list from an uploaded CSV, keeping the old one when the new one is invalid', async () => {
    const app = start();
    const cookie = await signIn(app);
    const upload = (text: string) =>
      request(app).post('/admin/api/clients').set('Origin', origin).set('Cookie', cookie).set('Content-Type', 'text/csv').send(text);
    const rejected = await upload('business_name,ct_tychron_number,forward_to_number\nBad,123,456');
    expect(rejected.status).toBe(400);
    expect((await request(app).get('/12025550101')).status).toBe(200);

    const accepted = await upload('business_name\tct_tychron_number\tforward_to_number\nNew Client\t12025550300\t12025550301');
    expect(accepted.body).toEqual({ count: 1, errors: [] });
    expect((await request(app).get('/12025550300')).status).toBe(200);
    expect((await request(app).get('/12025550101')).status).toBe(404);
    expect((await request(app).post('/admin/api/clients').set('Origin', origin).send('x')).status).toBe(401);
  });
});

describe('the Bandwidth numbers', () => {
  const numbers = { ECHOBEAT_BANDWIDTH_NUMBERS: '18776356225, 9512214111' };

  it('each has its own page without the client list, and never reaches clients.json', async () => {
    const app = start(numbers);
    const page = await request(app).get('/18776356225/');
    expect(page.status).toBe(200);
    const phone = await request(app).get('/19512214111/api/business-phones');
    expect(phone.body.item).toEqual({ iBusinessNumber: 9512214111, displayName: 'Bandwidth (951) 221-4111' });
    await request(app).get('/18776356225/api/conversations');
    expect(calls.at(-1)?.url.searchParams.get('businessNumber')).toBe('8776356225');
    // Not a Bandwidth number, not listed: still a mistyped link.
    expect((await request(app).get('/18005550000/')).status).toBe(404);
    // Forwarding reads clients.json; a Bandwidth number is forwarded only once
    // the client list gives it a forward-to number.
    const json = JSON.parse(fs.readFileSync(path.join(dir, 'clients.json'), 'utf8'));
    expect(json.clients.map((client: { trackingNumber: string }) => client.trackingNumber)).toEqual(['12025550101', '12025550102']);
  });

  it('are listed in /admin as Bandwidth clients, and a client-list row for one wins', async () => {
    fs.writeFileSync(path.join(dir, 'clients.csv'), `${CSV}\nToll Free Leads,18776356225,12025550903`);
    const app = start(numbers);
    const cookie = await signIn(app);
    const overview = await request(app).get('/admin/api/overview').set('Cookie', cookie);
    const rows = overview.body.clients.map((row: Record<string, string>) => [row.businessName, row.trackingNumber, row.carrier]);
    expect(rows).toEqual([
      ['Acme Plumbing, Inc.', '12025550101', 'Tychron'],
      ['Second Shop', '12025550102', 'Tychron'],
      ['Toll Free Leads', '18776356225', 'Bandwidth'],
      ['Bandwidth (951) 221-4111', '19512214111', 'Bandwidth'],
    ]);
  });

  it('/admin shows the addresses Bandwidth posts to, on the legacy host', async () => {
    const app = start({
      ...numbers,
      ECHOBEAT_TYCHRON_CALLBACK_URL: 'https://mobileapi.localsplash.com/Messaging/WebhookHandlers/MobileMessages',
    });
    const cookie = await signIn(app);
    vi.stubGlobal('fetch', async (input: URL | string) => {
      calls.push({ url: new URL(String(input)), method: 'GET', body: null });
      return new Response(JSON.stringify({
        numbers: ['18776356225', '19512214111'],
        callbacks: {
          inbound: '/Messaging/WebhookHandlers/BandwidthMessages',
          status: '/Messaging/WebhookHandlers/BandwidthDeliveryReceipts',
        },
      }), { headers: { 'Content-Type': 'application/json' } });
    });
    expect((await request(app).get('/admin/api/bandwidth')).status).toBe(401);
    const status = await request(app).get('/admin/api/bandwidth').set('Cookie', cookie);
    expect(calls.at(-1)?.url.pathname).toBe('/api/echobeat/bandwidth');
    expect(status.body.callbackUrls).toEqual({
      inbound: 'https://mobileapi.localsplash.com/Messaging/WebhookHandlers/BandwidthMessages',
      status: 'https://mobileapi.localsplash.com/Messaging/WebhookHandlers/BandwidthDeliveryReceipts',
    });
  });
});

describe('activity log', () => {
  const activity = async (app: ReturnType<typeof buildApp>, cookie: string, query = '') =>
    (await request(app).get(`/admin/api/activity${query}`).set('Cookie', cookie)).body;
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

  it('records client page opens with the visitor address from the proxy, and not the 30-second refreshes', async () => {
    const app = start();
    await request(app).get('/12025550101').set('X-Forwarded-For', '203.0.113.7').set('User-Agent', iphone);
    await request(app).get('/2025550101').set('X-Forwarded-For', '203.0.113.8');
    await request(app).get('/12025550101/api/conversations').set('X-Forwarded-For', '203.0.113.7');
    const cookie = await signIn(app);
    const log = await activity(app, cookie, '?kinds=page.open');
    expect(log.items.map((e: { number: string; ip: string; actor: string; device: string; name: string }) => [e.number, e.ip, e.actor, e.device, e.name])).toEqual([
      ['12025550101', '203.0.113.8', 'client', 'Unknown', 'Acme Plumbing, Inc.'],
      ['12025550101', '203.0.113.7', 'client', 'iPhone · Safari', 'Acme Plumbing, Inc.'],
    ]);
    const overview = await request(app).get('/admin/api/overview').set('Cookie', cookie);
    expect(overview.body.clients[0].lastOpened).toBe(log.items[0].at);
    expect(overview.body.clients[1].lastOpened).toBeNull();
  });

  it('labels an admin looking at a client page as the admin, and does not count it as the client opening it', async () => {
    const app = start();
    const cookie = await signIn(app);
    await request(app).get('/12025550102').set('Cookie', cookie);
    const log = await activity(app, cookie, '?kinds=page.open');
    expect(log.items).toHaveLength(1);
    expect(log.items[0].actor).toBe('admin');
    expect((await activity(app, cookie, '?kinds=page.open&hideAdmin=1')).items).toEqual([]);
    const overview = await request(app).get('/admin/api/overview').set('Cookie', cookie);
    expect(overview.body.clients[1].lastOpened).toBeNull();
  });

  it('records unknown links once a minute per visitor, failed and good sign-ins, and sign-out', async () => {
    const app = start();
    for (let i = 0; i < 3; i++) await request(app).get('/12025550199').set('X-Forwarded-For', '198.51.100.9');
    await request(app).get('/12025550199/app.js').set('X-Forwarded-For', '198.51.100.9');
    await request(app).post('/admin/login').set('Origin', origin).type('form').send({ password: 'nope' });
    const cookie = await signIn(app);
    await request(app).post('/admin/logout').set('Origin', origin).set('Cookie', cookie);
    const again = await signIn(app);
    const kinds = (await activity(app, again)).items.map((e: { kind: string }) => e.kind).reverse();
    expect(kinds).toEqual(['link.unknown', 'admin.login_failed', 'admin.login', 'admin.logout', 'admin.login']);
    const unknown = (await activity(app, again, '?kinds=link.unknown')).items[0];
    expect([unknown.number, unknown.ip, unknown.actor]).toEqual(['12025550199', '198.51.100.9', 'visitor']);
  });

  it('records messages sent and spam decisions from a client page, without the message text', async () => {
    const app = start();
    await request(app).post('/12025550101/api/conversations/3105550000/send').set('Origin', origin).send({ text: 'private words' });
    await request(app).post('/12025550101/api/conversations/3105550000/spam').set('Origin', origin).send({ spam: true });
    await request(app).post('/12025550101/api/conversations/3105550000/spam').set('Origin', origin).send({ spam: false });
    const cookie = await signIn(app);
    const log = await activity(app, cookie, '?kinds=message.send,spam.mark,spam.clear');
    expect(log.items.map((e: { kind: string; detail: string; status: number }) => [e.kind, e.detail, e.status])).toEqual([
      ['spam.clear', 'sender 3105550000', 200],
      ['spam.mark', 'sender 3105550000', 200],
      ['message.send', 'to 3105550000', 200],
    ]);
    expect(JSON.stringify(log)).not.toContain('private words');
  });

  it('records admin changes by field name only, never the values', async () => {
    const app = start();
    const cookie = await signIn(app);
    await request(app).put('/admin/api/tychron').set('Origin', origin).set('Cookie', cookie).send({ apiToken: 'secret-token-123', webhookPass: 'hunter2' });
    await request(app).post('/admin/api/clients').set('Origin', origin).set('Cookie', cookie).set('Content-Type', 'text/csv')
      .send('business_name,ct_tychron_number,forward_to_number\nNew Client,12025550300,12025550301');
    await request(app).put('/admin/api/tychron').set('Origin', origin).send({ apiToken: 'not signed in' });
    const log = await activity(app, cookie, '?kinds=admin.change');
    expect(log.items.map((e: { detail: string }) => e.detail)).toEqual([
      'Replaced the client list (1 numbers)',
      'Tychron setup changed: apiToken, webhookPass',
    ]);
    expect(JSON.stringify(log)).not.toMatch(/secret-token-123|hunter2/);
    // Search finds by business name, number or IP.
    expect((await activity(app, cookie, '?q=2025550101')).items).toEqual([]);
    expect((await activity(app, cookie, '?q=tychron')).items).toHaveLength(1);
  });

  it('is admin only, and survives a restart', async () => {
    const app = start();
    expect((await request(app).get('/admin/api/activity')).status).toBe(401);
    await request(app).get('/12025550101');
    // The write is fire-and-forget; reading the log waits for it.
    await activity(app, await signIn(app));
    const restarted = start();
    const cookie = await signIn(restarted);
    const overview = await request(restarted).get('/admin/api/overview').set('Cookie', cookie);
    expect(overview.body.clients[0].lastOpened).not.toBeNull();
  });
});

describe('a protected page', () => {
  const settings = {
    ECHOBEAT_BANDWIDTH_NUMBERS: '18776356225,19512214111',
    ECHOBEAT_PROTECTED_NUMBERS: '18776356225,19512214111',
    ECHOBEAT_PAGE_PASSWORD: 'a long random password',
  };
  const signInTo = (app: ReturnType<typeof buildApp>, link: string, password: string) =>
    request(app).post(`/${link}/login`).set('Origin', origin).type('form').send({ password });
  const cookieOf = (response: request.Response) => String(response.headers['set-cookie'] ?? '').split(';')[0];

  it('answers nothing under it without the sign-in: page, API and media', async () => {
    const app = start(settings);
    const page = await request(app).get('/18776356225');
    expect(page.status).toBe(401);
    expect(page.text).toContain('name="password"');
    expect(page.text).not.toContain('username');
    expect(page.text).toContain('action="/18776356225/login"');
    for (const route of ['/18776356225/api/conversations', '/18776356225/api/business-phones', '/18776356225/media/x.jpg', '/8776356225/api/conversations'])
      expect((await request(app).get(route)).status).toBe(401);
    expect((await request(app).post('/18776356225/api/conversations/2025550100/send').set('Origin', origin).send({ text: 'hi' })).status).toBe(401);
    expect(calls).toHaveLength(0);
    // Other client pages are unchanged.
    expect((await request(app).get('/12025550101/api/conversations')).status).toBe(200);
  });

  it('signs in with the password, for that page only', async () => {
    const app = start(settings);
    const wrong = await signInTo(app, '18776356225', 'nope');
    expect(wrong.headers.location).toBe('/18776356225?error=1');
    expect(wrong.headers['set-cookie']).toBeUndefined();

    const right = await signInTo(app, '18776356225', settings.ECHOBEAT_PAGE_PASSWORD);
    expect(right.headers.location).toBe('/18776356225');
    expect(String(right.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Lax; Secure/);
    const cookie = cookieOf(right);
    expect((await request(app).get('/18776356225/api/conversations').set('Cookie', cookie)).status).toBe(200);
    expect((await request(app).get('/18776356225').set('Cookie', cookie)).status).toBe(200);
    // Not the other protected page, and not with a tampered cookie.
    expect((await request(app).get('/19512214111/api/conversations').set('Cookie', cookie)).status).toBe(401);
    const tampered = cookie.replace(/[0-9a-f]$/, (c) => (c === 'a' ? 'b' : 'a'));
    expect((await request(app).get('/18776356225/api/conversations').set('Cookie', tampered)).status).toBe(401);
    // Changing the password signs everyone out.
    const changed = start({ ...settings, ECHOBEAT_PAGE_PASSWORD: 'a new password' });
    expect((await request(changed).get('/18776356225/api/conversations').set('Cookie', cookie)).status).toBe(401);
  });

  it('stops checking after 10 wrong attempts on that page', async () => {
    const app = start(settings);
    for (let i = 0; i < 10; i++) await signInTo(app, '19512214111', `guess ${i}`);
    const blocked = await signInTo(app, '19512214111', settings.ECHOBEAT_PAGE_PASSWORD);
    expect(blocked.headers.location).toBe('/19512214111?error=wait');
    expect(blocked.headers['set-cookie']).toBeUndefined();
    // The other page is not affected.
    expect(cookieOf(await signInTo(app, '18776356225', settings.ECHOBEAT_PAGE_PASSWORD))).toMatch(/^echobeat_page_18776356225=/);
  });

  it('with no password configured, nobody signs in; an admin still opens it', async () => {
    const app = start({ ...settings, ECHOBEAT_PAGE_PASSWORD: '' });
    expect((await signInTo(app, '18776356225', '')).headers['set-cookie']).toBeUndefined();
    expect((await signInTo(app, '18776356225', 'anything')).headers.location).toBe('/18776356225?error=1');
    const admin = await signIn(app);
    expect((await request(app).get('/18776356225/api/conversations').set('Cookie', admin)).status).toBe(200);
  });
});
