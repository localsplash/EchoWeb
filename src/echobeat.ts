/**
 * EchoBeat: the temporary, deliberately simple front door.
 *
 * There is no Identity here. A client opens `/<their tracking number>` — the
 * 11-digit number is the whole credential, shared privately — and gets the
 * ordinary Echo messaging view bound to that number. `/admin` takes one shared
 * password and lists every client number, plus the numbers that received
 * messages without being on the client list.
 *
 * The messaging routes in app.ts are unchanged: this module resolves the
 * number in the URL to the same session object Identity used to supply, strips
 * the prefix, and lets the request carry on.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type mysql from 'mysql2/promise';
import type { AppConfig } from './config';
import type { PlatformSession } from './platformSession';
import { ActivityLog, describeDevice, type ActivityEvent } from './activityLog';

export interface Client {
  businessName: string;
  /** 11 digits, as shared with the client and used in their link. */
  trackingNumber: string;
  forwardToNumber: string;
}

/**
 * The Bandwidth numbers from ECHOBEAT_BANDWIDTH_NUMBERS, as 11 digits. Each is
 * a client of its own, so its page exists without the client list; a row for
 * it in the list (with a forward_to_number) takes precedence.
 */
export function bandwidthClients(setting: string): Client[] {
  return [...numberSet(setting)].map((trackingNumber) => ({
    businessName: `Bandwidth ${trackingNumber.replace(/^1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3')}`,
    trackingNumber,
    forwardToNumber: '',
  }));
}

export interface EchoBeatRequestState {
  session: PlatformSession;
  admin: boolean;
  /** On the client list, as opposed to a number only an admin may open. */
  known: boolean;
}

type EchoBeatRequest = express.Request & { echoBeat?: EchoBeatRequestState };

const HEADER = ['business_name', 'ct_tychron_number', 'forward_to_number'];
const US_NUMBER = /^1\d{10}$/;

// ─── Client list ──────────────────────────────────────────────────────────────

/** RFC 4180 fields: quotes, doubled quotes, commas and newlines inside quotes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const input = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === '\t') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim()));
}

/** Parse and validate a client list. Any error rejects the whole file. */
export function parseClients(text: string): {
  clients: Client[];
  errors: string[];
} {
  const rows = parseCsv(text);
  const errors: string[] = [];
  if (!rows.length) return { clients: [], errors: ['The file is empty'] };
  const header = rows[0].map((cell) => cell.trim().toLowerCase());
  const columns = HEADER.map((name) => header.indexOf(name));
  if (columns.some((index) => index < 0))
    return {
      clients: [],
      errors: [`The first row must name the columns ${HEADER.join(', ')}`],
    };
  const clients: Client[] = [];
  const seen = new Set<string>();
  rows.slice(1).forEach((cells, index) => {
    const line = index + 2;
    const [businessName, trackingNumber, forwardToNumber] = columns.map(
      (column) => (cells[column] ?? '').trim(),
    );
    const problems: string[] = [];
    if (!businessName) problems.push('business_name is blank');
    if (businessName.length > 100)
      problems.push('business_name is over 100 characters');
    if (!US_NUMBER.test(trackingNumber))
      problems.push('ct_tychron_number is not 11 digits starting with 1');
    if (!US_NUMBER.test(forwardToNumber))
      problems.push('forward_to_number is not 11 digits starting with 1');
    if (seen.has(trackingNumber))
      problems.push('ct_tychron_number repeats an earlier row');
    if (problems.length) {
      if (errors.length < 20) errors.push(`Row ${line}: ${problems.join('; ')}`);
      else if (errors.length === 20) errors.push('…and more');
      return;
    }
    seen.add(trackingNumber);
    clients.push({ businessName, trackingNumber, forwardToNumber });
  });
  // An alert sent to a tracking number would arrive as a new lead there, and be
  // announced again: a loop.
  const tracking = new Set(clients.map((client) => client.trackingNumber));
  clients.forEach((client, index) => {
    if (tracking.has(client.forwardToNumber) && errors.length < 20)
      errors.push(
        `Row ${index + 2}: forward_to_number ${client.forwardToNumber} is a tracking number on this list`,
      );
  });
  if (!errors.length && !clients.length) errors.push('The file has no client rows');
  return { clients: errors.length ? [] : clients, errors };
}

/**
 * The client list, held in memory and kept in one CSV file on a volume.
 *
 * Beside it, `clients.json` holds the same list already validated, for
 * EchoService's forwarding, which reads the volume and never parses the CSV.
 * It is rewritten with every upload, and at start when it is missing or older
 * than the CSV.
 */
export class ClientStore {
  private byNumber = new Map<string, Client>();
  /** Clients that exist without the list: the Bandwidth numbers. Never in clients.json. */
  private builtIn = new Map<string, Client>();
  loadedAt: string | null = null;
  fault: string | null = null;
  readonly jsonFile: string;

  constructor(private readonly file: string) {
    this.jsonFile = path.join(path.dirname(file), 'clients.json');
    this.load();
  }

  private writeJson(clients: Client[], savedAt: string): void {
    const temporary = `${this.jsonFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ savedAt, clients }), { mode: 0o600 });
    fs.renameSync(temporary, this.jsonFile);
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.file)) {
        this.fault = 'No client list has been loaded yet';
        return;
      }
      const { clients, errors } = parseClients(fs.readFileSync(this.file, 'utf8'));
      if (errors.length) {
        this.fault = `The stored client list is invalid: ${errors[0]}`;
        return;
      }
      const mtime = fs.statSync(this.file).mtime;
      this.set(clients, mtime);
      if (!fs.existsSync(this.jsonFile) || fs.statSync(this.jsonFile).mtimeMs < mtime.getTime())
        this.writeJson(clients, mtime.toISOString());
    } catch (error) {
      this.fault = `The client list could not be read: ${(error as Error).message}`;
    }
  }

  private set(clients: Client[], at: Date): void {
    this.byNumber = new Map(clients.map((client) => [client.trackingNumber, client]));
    this.loadedAt = at.toISOString();
    this.fault = null;
  }

  /** Validate, then replace the stored file and the list in memory. */
  replace(text: string): { count: number; errors: string[] } {
    const { clients, errors } = parseClients(text);
    if (errors.length) return { count: 0, errors };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, text, { mode: 0o600 });
    fs.renameSync(temporary, this.file);
    const now = new Date();
    this.set(clients, now);
    this.writeJson(clients, now.toISOString());
    return { count: clients.length, errors: [] };
  }

  setBuiltIn(clients: Client[]): void {
    this.builtIn = new Map(clients.map((client) => [client.trackingNumber, client]));
  }

  /** By tracking number, as 11 digits or as the 10 digits after the leading 1. */
  get(trackingNumber: string): Client | undefined {
    const key = /^\d{10}$/.test(trackingNumber) ? `1${trackingNumber}` : trackingNumber;
    return this.byNumber.get(key) ?? this.builtIn.get(key);
  }

  all(): Client[] {
    return [
      ...this.byNumber.values(),
      ...[...this.builtIn.values()].filter((client) => !this.byNumber.has(client.trackingNumber)),
    ];
  }
}

// ─── Admin sign-in ────────────────────────────────────────────────────────────

const ADMIN_COOKIE = 'echobeat_admin';
const ADMIN_TTL_SECONDS = 12 * 60 * 60;
const LOGIN_WINDOW_MS = 5 * 60_000;
const LOGIN_MAX_FAILURES = 20;

/** Derived from the password, so changing it signs every admin out. */
function adminKey(password: string): Buffer {
  return crypto.createHash('sha256').update(`echobeat-admin\n${password}`).digest();
}

function sign(password: string, expires: number): string {
  return crypto.createHmac('sha256', adminKey(password)).update(String(expires)).digest('hex');
}

function sameText(a: string, b: string): boolean {
  const left = crypto.createHash('sha256').update(a).digest();
  const right = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(left, right);
}

export function isAdmin(req: express.Request, password: string): boolean {
  if (!password) return false;
  const value = req.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${ADMIN_COOKIE}=`))
    ?.slice(ADMIN_COOKIE.length + 1);
  const match = /^(\d{10,13})\.([0-9a-f]{64})$/.exec(value ?? '');
  if (!match) return false;
  const expires = Number(match[1]);
  return expires > Date.now() / 1000 && sameText(match[2], sign(password, expires));
}

function adminCookie(password: string | null): string {
  if (!password)
    return `${ADMIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
  const expires = Math.floor(Date.now() / 1000) + ADMIN_TTL_SECONDS;
  return `${ADMIN_COOKIE}=${expires}.${sign(password, expires)}; Path=/; Max-Age=${ADMIN_TTL_SECONDS}; HttpOnly; SameSite=Lax; Secure`;
}

// ─── Protected client pages ─────────────────────────────────────────────────
//
// A few numbers (ECHOBEAT_PROTECTED_NUMBERS) ask for a password
// before anything under /<number> answers: the page, its API and its media.
// The same pattern as /admin: a signed, expiring cookie per number, and a
// throttle that stops checking after too many wrong attempts.

const PAGE_COOKIE = 'echobeat_page_';
const PAGE_TTL_SECONDS = 12 * 60 * 60;
const PAGE_LOGIN_WINDOW_MS = 15 * 60_000;
const PAGE_LOGIN_MAX_FAILURES = 10;

/** 11-digit numbers from a comma-separated setting. */
export function numberSet(setting: string): Set<string> {
  const out = new Set<string>();
  for (const raw of setting.split(/[\s,;]+/)) {
    const digits = raw.replace(/\D/g, '');
    const number = digits.length === 10 ? `1${digits}` : digits;
    if (US_NUMBER.test(number)) out.add(number);
  }
  return out;
}

/** Keyed by the number and the credentials: changing either signs everyone out. */
function pageSign(number: string, password: string, expires: number): string {
  const key = crypto.createHash('sha256').update(`echobeat-page\n${number}\n${password}`).digest();
  return crypto.createHmac('sha256', key).update(String(expires)).digest('hex');
}

export function isPageSignedIn(req: express.Request, number: string, password: string): boolean {
  if (!password) return false;
  const name = `${PAGE_COOKIE}${number}=`;
  const value = req.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(name))
    ?.slice(name.length);
  const match = /^(\d{10,13})\.([0-9a-f]{64})$/.exec(value ?? '');
  if (!match) return false;
  const expires = Number(match[1]);
  return expires > Date.now() / 1000 && sameText(match[2], pageSign(number, password, expires));
}

function pageCookie(number: string, password: string): string {
  const expires = Math.floor(Date.now() / 1000) + PAGE_TTL_SECONDS;
  return `${PAGE_COOKIE}${number}=${expires}.${pageSign(number, password, expires)}; Path=/; Max-Age=${PAGE_TTL_SECONDS}; HttpOnly; SameSite=Lax; Secure`;
}

/** `link` is the number as it appears in the URL; digits only, so safe in HTML. */
function pageLoginForm(link: string, error: string): string {
  const message = error === 'wait'
    ? 'Too many attempts. Try again in a few minutes.'
    : error ? 'That password is not right.' : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Sign in</title>
<style>body{font:16px/1.5 system-ui,sans-serif;color:#0f172a;background:#f8fafc;margin:0;display:grid;place-items:center;min-height:100vh}
form{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:2rem;width:min(22rem,90vw)}
h1{font-size:1.125rem;margin:0 0 1.25rem}label{display:block;font-size:.875rem;font-weight:600;margin:.75rem 0 .375rem}
input{width:100%;box-sizing:border-box;font:inherit;padding:.5rem .75rem;border:1px solid #cbd5e1;border-radius:8px}
button{margin-top:1.25rem;width:100%;font:inherit;font-weight:600;color:#fff;background:#2563eb;border:0;border-radius:8px;padding:.625rem;cursor:pointer}
p{color:#b91c1c;font-size:.875rem;margin:.75rem 0 0;min-height:1.25rem}</style></head>
<body><form method="post" action="/${link}/login"><h1>Sign in to see your messages</h1>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
<button type="submit">Sign in</button><p role="alert">${message}</p></form></body></html>`;
}

// ─── Routes ───────────────────────────────────────────────────────────────────

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;color:#0f172a;background:#f8fafc;margin:0;
display:grid;place-items:center;min-height:100vh}main{max-width:26rem;padding:2rem;text-align:center}
h1{font-size:1.25rem;margin:0 0 .5rem}p{color:#475569;margin:0}</style></head>
<body><main><h1>${title}</h1><p>${body}</p></main></html>`;
}

/** What a number's session looks like to the messaging routes in app.ts. */
function sessionFor(businessNumber: number, name: string): PlatformSession {
  return {
    sSessionId: 'echobeat',
    iUserId: 0,
    iOrgId: null,
    iTenantId: null,
    iBusinessNumber: businessNumber,
    role: 'USER',
    bIsSuperAdmin: false,
    email: null,
    displayName: name,
    orgName: name,
    businesses: [],
  };
}

/** The messaging paths a number's page may use; everything else is 404. */
const ALLOWED = [
  /^\/$/,
  /^\/api\/me$/,
  /^\/api\/business-phones$/,
  /^\/api\/conversations(\/|$)/,
  /^\/api\/drafts\//,
  /^\/media\//,
];

interface MessageStats extends mysql.RowDataPacket {
  iBusinessNumber: number;
  total: number;
  inbound: number;
  unread: number;
  spam?: number;
  lastAt: Date | null;
}

/** MySQL's "no such table": the EchoBeat spam tables are not there yet. */
function isMissingTable(error: unknown): boolean {
  const e = error as { code?: string; errno?: number };
  return e?.code === 'ER_NO_SUCH_TABLE' || e?.errno === 1146;
}

export function registerEchoBeat(
  app: express.Express,
  db: mysql.Pool,
  config: () => AppConfig,
): { guard: express.RequestHandler; clients: ClientStore; activity: ActivityLog } {
  const clients = new ClientStore(config().ECHOBEAT_CLIENTS_FILE);
  const activity = new ActivityLog(path.join(path.dirname(config().ECHOBEAT_CLIENTS_FILE), 'activity'));
  /** Where a request came from. req.ip is the visitor once 'trust proxy' is set. */
  const visitor = (req: express.Request): Pick<ActivityEvent, 'ip' | 'device' | 'userAgent'> => {
    const userAgent = String(req.get('User-Agent') ?? '').slice(0, 400);
    return { ip: req.ip || req.socket.remoteAddress || '', device: describeDevice(userAgent), userAgent };
  };
  const eleven = (raw: string) => (/^\d{10}$/.test(raw) ? `1${raw}` : raw);
  const bandwidth = bandwidthClients(config().ECHOBEAT_BANDWIDTH_NUMBERS);
  const onBandwidth = new Set(bandwidth.map((client) => client.trackingNumber));
  clients.setBuiltIn(bandwidth);
  const publicDir = path.join(__dirname, '..', 'public');
  const password = () => config().ECHOBEAT_ADMIN_PASSWORD;
  const failures = { count: 0, resetAt: 0 };
  const protectedNumbers = numberSet(config().ECHOBEAT_PROTECTED_NUMBERS);
  /** Wrong page sign-ins, per number. */
  const pageFailures = new Map<string, { count: number; resetAt: number }>();

  app.use((_req, res, next) => {
    // Private links: keep them out of search engines, and out of the Referer
    // sent to other sites. (`same-origin`, not `no-referrer`, which would
    // also blank the Origin header the sign-in form is checked against.)
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.set('Referrer-Policy', 'same-origin');
    next();
  });

  app.get('/', (_req, res) => {
    res.send(page('EchoBeat', 'Open the link you were sent to see your messages.'));
  });

  // ── Admin ────────────────────────────────────────────────────────────────────

  const requireAdmin: express.RequestHandler = (req, res, next) => {
    if (isAdmin(req, password())) return next();
    res.status(401).json({ error: 'Admin sign-in required' });
  };

  app.get('/admin', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const admin = isAdmin(req, password());
    if (admin) activity.record({ kind: 'admin.open', actor: 'admin', ...visitor(req) });
    res.sendFile(path.join(publicDir, admin ? 'echobeat-admin.html' : 'echobeat-login.html'));
  });

  app.post('/admin/login', (req, res) => {
    const now = Date.now();
    if (now > failures.resetAt) Object.assign(failures, { count: 0, resetAt: now + LOGIN_WINDOW_MS });
    if (failures.count >= LOGIN_MAX_FAILURES) {
      activity.record({ kind: 'admin.login_failed', actor: 'visitor', detail: 'too many attempts: refused without checking', ...visitor(req) });
      return res.redirect('/admin?error=wait');
    }
    const supplied = String(req.body?.password ?? '');
    if (!password() || !sameText(supplied, password())) {
      failures.count += 1;
      activity.record({ kind: 'admin.login_failed', actor: 'visitor', detail: 'wrong password', ...visitor(req) });
      return res.redirect('/admin?error=1');
    }
    activity.record({ kind: 'admin.login', actor: 'admin', ...visitor(req) });
    res.append('Set-Cookie', adminCookie(password()));
    res.redirect('/admin');
  });

  app.post('/admin/logout', (req, res) => {
    if (isAdmin(req, password())) activity.record({ kind: 'admin.logout', actor: 'admin', ...visitor(req) });
    res.append('Set-Cookie', adminCookie(null));
    res.redirect('/admin');
  });

  /**
   * Every change made from /admin, written once the answer is known. Only which
   * fields changed is kept, never their values (keys and passwords among them).
   */
  const CHANGES: Array<[string, RegExp, (req: express.Request) => string]> = [
    ['PUT', /^\/admin\/api\/tychron$/, (req) => `Tychron setup changed: ${Object.keys(req.body ?? {}).join(', ') || 'nothing'}`],
    ['PUT', /^\/admin\/api\/spam$/, (req) => `Spam settings changed: ${Object.keys(req.body ?? {}).join(', ') || 'nothing'}${typeof req.body?.enabled === 'boolean' ? ` (spam check ${req.body.enabled ? 'on' : 'off'})` : ''}`],
    ['POST', /^\/admin\/api\/spam\/test$/, () => 'Tried the spam check on a sample message'],
    ['POST', /^\/admin\/api\/clients$/, (_req) => 'Replaced the client list'],
    ['PUT', /^\/admin\/api\/forwarding$/, (req) => `Forwarding mode set to ${String(req.body?.mode ?? '?').slice(0, 20)}`],
    ['POST', /^\/admin\/api\/forwarding\/\d+\/retry$/, (req) => `Retried forwarding message ${req.path.split('/')[4]}`],
    ['PUT', /^\/admin\/api\/formfills$/, (req) => `Form fill forwarding mode set to ${String(req.body?.mode ?? '?').slice(0, 20)}`],
    ['POST', /^\/admin\/api\/formfills\/\d+\/retry$/, (req) => `Retried form fill ${req.path.split('/')[4]}`],
    ['PUT', /^\/admin\/api\/vibesite-formfills$/, (req) => `VibeSite form fill forwarding mode set to ${String(req.body?.mode ?? '?').slice(0, 20)}`],
    ['POST', /^\/admin\/api\/vibesite-formfills\/\d+\/retry$/, (req) => `Retried VibeSite form fill ${req.path.split('/')[4]}`],
    ['POST', /^\/admin\/api\/spam-number$/, (req) => `Sender ${String(req.body?.from ?? '').replace(/\D/g, '').slice(0, 11)} marked ${req.body?.spam ? 'spam' : 'not spam'}`],
    ['POST', /^\/admin\/api\/replay$/, (req) => (req.body?.includeRejected ? 'Processed refused messages' : 'Retried unprocessed messages')],
  ];
  app.use('/admin/api', (req, res, next) => {
    const change = CHANGES.find(([method, route]) => method === req.method && route.test(req.originalUrl.split('?')[0]));
    if (!change || !isAdmin(req, password())) return next();
    res.on('finish', () => {
      let detail = change[2](req);
      if (change[1].source.includes('clients') && typeof res.locals.clientCount === 'number')
        detail += ` (${res.locals.clientCount} numbers)`;
      const number = change[1].source.includes('spam-number') ? eleven(String(req.body?.number ?? '')) : undefined;
      activity.record({
        kind: 'admin.change', actor: 'admin', detail, status: res.statusCode,
        ...(number ? { number, name: clients.get(number)?.businessName } : {}),
        ...visitor(req),
      });
    });
    next();
  });

  /** The activity log, newest first; `before` pages back. */
  app.get('/admin/api/activity', requireAdmin, async (req, res, next) => {
    try {
      const kinds = String(req.query.kinds ?? '').split(',').map((kind) => kind.trim()).filter(Boolean);
      const result = await activity.query({
        before: typeof req.query.before === 'string' ? req.query.before : undefined,
        limit: Number(req.query.limit) || 200,
        kinds,
        hideAdmin: req.query.hideAdmin === '1',
        search: typeof req.query.q === 'string' ? req.query.q : '',
      });
      res.set('Cache-Control', 'no-store');
      res.json({ ...result, health: { written: activity.written, failures: activity.failures, lastError: activity.lastError } });
    } catch (error) {
      next(error);
    }
  });

  app.get('/admin/api/overview', requireAdmin, async (_req, res, next) => {
    try {
      // Unread leaves out spam; spam counts inbound messages from flagged
      // senders. Without the spam tables, the counts are as before.
      let rows: MessageStats[];
      try {
        [rows] = await db.query<MessageStats[]>(
          `SELECT m.iBusinessNumber,
                  COUNT(*) AS total,
                  SUM(m.bInbound = 1) AS inbound,
                  SUM(m.bInbound = 1 AND m.bIsRead = 0 AND COALESCE(s.bSpam, 0) = 0) AS unread,
                  SUM(m.bInbound = 1 AND COALESCE(s.bSpam, 0) = 1) AS spam,
                  MAX(m.dtCreated) AS lastAt
             FROM sms_tbl_Message m
             LEFT JOIN echobeat_tbl_SpamNumber s
               ON s.iBusinessNumber = m.iBusinessNumber AND s.iCustomerNumber = m.iCustomerNumber
            GROUP BY m.iBusinessNumber`,
        );
      } catch (error) {
        if (!isMissingTable(error)) throw error;
        [rows] = await db.query<MessageStats[]>(
          `SELECT iBusinessNumber,
                  COUNT(*) AS total,
                  SUM(bInbound = 1) AS inbound,
                  SUM(bInbound = 1 AND bIsRead = 0) AS unread,
                  MAX(dtCreated) AS lastAt
             FROM sms_tbl_Message
            GROUP BY iBusinessNumber`,
        );
      }
      const stats = new Map(rows.map((row) => [Number(row.iBusinessNumber), row]));
      const shape = (row?: MessageStats) => ({
        total: Number(row?.total ?? 0),
        inbound: Number(row?.inbound ?? 0),
        unread: Number(row?.unread ?? 0),
        spam: Number(row?.spam ?? 0),
        lastAt: row?.lastAt ?? null,
      });
      const known = new Set<number>();
      const list = clients.all().map((client) => {
        const number = Number(client.trackingNumber.slice(1));
        known.add(number);
        return {
          ...client,
          carrier: onBandwidth.has(client.trackingNumber) ? 'Bandwidth' : 'Tychron',
          ...shape(stats.get(number)),
          lastOpened: activity.lastOpened(client.trackingNumber),
        };
      });
      const unknown = rows
        .filter((row) => !known.has(Number(row.iBusinessNumber)))
        .map((row) => {
          const digits = String(row.iBusinessNumber);
          return {
            // Stored numbers are 10 digits; show and link them as the
            // 11-digit form the client list uses.
            number: digits.length === 10 ? `1${digits}` : digits,
            ...shape(row),
            lastOpened: activity.lastOpened(digits.length === 10 ? `1${digits}` : digits),
          };
        })
        .sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')));
      res.set('Cache-Control', 'no-store');
      res.json({
        clients: list,
        unknown,
        clientList: { count: list.length, loadedAt: clients.loadedAt, fault: clients.fault },
      });
    } catch (error) {
      next(error);
    }
  });

  /**
   * Every spam message across all numbers, newest first: inbound messages from
   * senders flagged for the number they wrote to. This is what each client sees
   * as spam, gathered in one place.
   */
  app.get('/admin/api/spam-messages', requireAdmin, async (req, res, next) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000);
    try {
      const [rows] = await db.query<mysql.RowDataPacket[]>(
        `SELECT m.iMessageId, m.iBusinessNumber, m.iCustomerNumber, m.text, m.dtCreated, m.bIsRead,
                (SELECT COUNT(*) FROM sms_tbl_Media md WHERE md.iMessageId = m.iMessageId) AS mediaCount,
                s.sSource AS flaggedBy, s.dtUpdated AS flaggedAt
           FROM sms_tbl_Message m
           JOIN echobeat_tbl_SpamNumber s
             ON s.iBusinessNumber = m.iBusinessNumber AND s.iCustomerNumber = m.iCustomerNumber AND s.bSpam = 1
          WHERE m.bInbound = 1
          ORDER BY m.dtCreated DESC, m.iMessageId DESC
          LIMIT ${limit}`,
      );
      const eleven = (n: unknown) => {
        const digits = String(n);
        return digits.length === 10 ? `1${digits}` : digits;
      };
      res.set('Cache-Control', 'no-store');
      res.json({
        ready: true,
        limit,
        items: rows.map((row) => {
          const number = eleven(row.iBusinessNumber);
          return {
            iMessageId: Number(row.iMessageId),
            number,
            businessName: clients.get(number)?.businessName ?? null,
            from: eleven(row.iCustomerNumber),
            text: row.text ?? '',
            mediaCount: Number(row.mediaCount ?? 0),
            at: row.dtCreated,
            read: Number(row.bIsRead) === 1,
            flaggedBy: row.flaggedBy,
            flaggedAt: row.flaggedAt,
          };
        }),
      });
    } catch (error) {
      if (isMissingTable(error)) return res.json({ ready: false, limit, items: [] });
      next(error);
    }
  });

  /** An admin's decision on a sender for one number: {number, from, spam}. */
  app.post('/admin/api/spam-number', requireAdmin, async (req, res) => {
    const number = String(req.body?.number ?? '');
    const from = String(req.body?.from ?? '').replace(/\D/g, '');
    const spam = req.body?.spam;
    if (!/^\d{10,11}$/.test(number) || !/^\d{10,11}$/.test(from) || (spam !== true && spam !== false))
      return res.status(400).json({ error: 'number, from and spam (true or false) are required' });
    try {
      const response = await fetch(
        new URL(`/api/conversations/${from}/spam`, config().ECHO_SERVICE_BASE_URL),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ spam, businessNumber: Number(US_NUMBER.test(number) ? number.slice(1) : number) }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      res.status(response.status).json(await response.json());
    } catch {
      res.status(502).json({ error: 'EchoService did not answer' });
    }
  });

  /** Spam check settings and counts, kept by EchoService. */
  const spamProxy = (method: 'GET' | 'PUT' | 'POST', target: string): express.RequestHandler =>
    async (req, res) => {
      try {
        const response = await fetch(new URL(target, config().ECHO_SERVICE_BASE_URL), {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: method === 'GET' ? undefined : JSON.stringify(req.body ?? {}),
          signal: AbortSignal.timeout(30_000),
        });
        res.set('Cache-Control', 'no-store');
        res.status(response.status).json(await response.json());
      } catch {
        res.status(502).json({ error: 'EchoService did not answer' });
      }
    };
  app.get('/admin/api/spam', requireAdmin, spamProxy('GET', '/api/echobeat/spam'));
  app.put('/admin/api/spam', requireAdmin, spamProxy('PUT', '/api/echobeat/spam'));
  app.post('/admin/api/spam/test', requireAdmin, spamProxy('POST', '/api/echobeat/spam/test'));

  /** Forwarding: mode, recent forwards and Retry, kept by EchoService. */
  const forwardingProxy =
    (method: 'GET' | 'PUT' | 'POST', target: (req: express.Request) => string): express.RequestHandler =>
    async (req, res) => {
      try {
        const response = await fetch(new URL(target(req), config().ECHO_SERVICE_BASE_URL), {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: method === 'PUT' ? JSON.stringify({ mode: req.body?.mode }) : method === 'POST' ? '{}' : undefined,
          signal: AbortSignal.timeout(30_000),
        });
        res.set('Cache-Control', 'no-store');
        res.status(response.status).json(await response.json());
      } catch {
        res.status(502).json({ error: 'EchoService did not answer' });
      }
    };
  app.get('/admin/api/forwarding', requireAdmin, forwardingProxy('GET', () => '/api/echobeat/forwarding'));
  app.put('/admin/api/forwarding', requireAdmin, forwardingProxy('PUT', () => '/api/echobeat/forwarding'));
  app.post(
    '/admin/api/forwarding/:messageId/retry',
    requireAdmin,
    (req, res, next) => {
      if (!/^\d{1,18}$/.test(String(req.params.messageId)))
        return res.status(400).json({ error: 'messageId must be a number' });
      next();
    },
    forwardingProxy('POST', (req) => `/api/echobeat/forwarding/${req.params.messageId}/retry`),
  );

  /** Duda form fills: every submission received, its mode and Retry, kept by EchoService. */
  app.get('/admin/api/formfills', requireAdmin, forwardingProxy('GET', () => '/api/echobeat/formfills'));
  app.put('/admin/api/formfills', requireAdmin, forwardingProxy('PUT', () => '/api/echobeat/formfills'));
  app.post(
    '/admin/api/formfills/:id/retry',
    requireAdmin,
    (req, res, next) => {
      if (!/^\d{1,18}$/.test(String(req.params.id))) return res.status(400).json({ error: 'id must be a number' });
      next();
    },
    forwardingProxy('POST', (req) => `/api/echobeat/formfills/${req.params.id}/retry`),
  );

  /** VibeSite form fills: the same, apart from Duda's in every way. */
  app.get('/admin/api/vibesite-formfills', requireAdmin, forwardingProxy('GET', () => '/api/echobeat/vibesite-formfills'));
  app.put('/admin/api/vibesite-formfills', requireAdmin, forwardingProxy('PUT', () => '/api/echobeat/vibesite-formfills'));
  app.post(
    '/admin/api/vibesite-formfills/:id/retry',
    requireAdmin,
    (req, res, next) => {
      if (!/^\d{1,18}$/.test(String(req.params.id))) return res.status(400).json({ error: 'id must be a number' });
      next();
    },
    forwardingProxy('POST', (req) => `/api/echobeat/vibesite-formfills/${req.params.id}/retry`),
  );

  /** EchoService's own account of what the carrier delivered. */
  app.get('/admin/api/inbound', requireAdmin, async (_req, res) => {
    try {
      const response = await fetch(
        new URL('/api/echobeat/inbound', config().ECHO_SERVICE_BASE_URL),
        { signal: AbortSignal.timeout(10_000) },
      );
      res.status(response.status).json(await response.json());
    } catch {
      res.status(502).json({ error: 'EchoService did not answer' });
    }
  });

  app.post('/admin/api/replay', requireAdmin, async (req, res) => {
    try {
      const response = await fetch(
        new URL('/api/echobeat/replay', config().ECHO_SERVICE_BASE_URL),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ includeRejected: Boolean(req.body?.includeRejected) }),
          signal: AbortSignal.timeout(120_000),
        },
      );
      res.status(response.status).json(await response.json());
    } catch {
      res.status(502).json({ error: 'EchoService did not answer' });
    }
  });

  /**
   * Bandwidth: the numbers, whether EchoService has the account, when
   * Bandwidth last called, and the two addresses it posts to (on the same
   * legacy host as Tychron's).
   */
  app.get('/admin/api/bandwidth', requireAdmin, async (_req, res) => {
    try {
      const response = await fetch(
        new URL('/api/echobeat/bandwidth', config().ECHO_SERVICE_BASE_URL),
        { signal: AbortSignal.timeout(10_000) },
      );
      const data = (await response.json()) as { callbacks?: Record<string, string> };
      const legacy = config().ECHOBEAT_TYCHRON_CALLBACK_URL.trim();
      const host = legacy ? new URL(legacy).origin : config().APP_BASE_URL.replace(/\/+$/, '');
      res.set('Cache-Control', 'no-store');
      res.status(response.status).json({
        ...data,
        callbackUrls: Object.fromEntries(
          Object.entries(data.callbacks ?? {}).map(([key, route]) => [key, `${host}${route}`]),
        ),
      });
    } catch {
      res.status(502).json({ error: 'EchoService did not answer' });
    }
  });

  /** Tychron setup: stored by EchoService, with the addresses Tychron must call. */
  app.get('/admin/api/tychron', requireAdmin, async (_req, res) => {
    try {
      const response = await fetch(
        new URL('/api/echobeat/tychron', config().ECHO_SERVICE_BASE_URL),
        { signal: AbortSignal.timeout(10_000) },
      );
      const data = (await response.json()) as Record<string, unknown>;
      const base = config().APP_BASE_URL.replace(/\/+$/, '');
      res.set('Cache-Control', 'no-store');
      res.status(response.status).json({
        ...data,
        // One address for SMS and MMS: the payload says which it is.
        callbackUrl:
          config().ECHOBEAT_TYCHRON_CALLBACK_URL.trim() ||
          `${base}/Messaging/WebhookHandlers/MobileMessages`,
      });
    } catch {
      res.status(502).json({ error: 'EchoService did not answer' });
    }
  });

  app.put('/admin/api/tychron', requireAdmin, async (req, res) => {
    try {
      const body: Record<string, string> = {};
      for (const key of ['apiToken', 'webhookUser', 'webhookPass', 'smsUrl', 'mmsUrl'])
        if (typeof req.body?.[key] === 'string') body[key] = req.body[key];
      const response = await fetch(
        new URL('/api/echobeat/tychron', config().ECHO_SERVICE_BASE_URL),
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        },
      );
      res.status(response.status).json(await response.json());
    } catch {
      res.status(502).json({ error: 'EchoService did not answer' });
    }
  });

  app.post(
    '/admin/api/clients',
    requireAdmin,
    express.text({ type: () => true, limit: '2mb' }),
    (req, res) => {
      const result = clients.replace(typeof req.body === 'string' ? req.body : '');
      res.locals.clientCount = result.count;
      if (result.errors.length) return res.status(400).json(result);
      res.json(result);
    },
  );

  app.use('/admin', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // ── /<number>/… ──────────────────────────────────────────────────────────────

  app.use((req: EchoBeatRequest, res, next) => {
    const match = /^\/(\d{1,15})(?=\/|$)/.exec(req.path);
    if (!match) return next();
    const admin = isAdmin(req, password());
    const client = clients.get(match[1]);
    // Unknown numbers answer exactly as a mistyped link does.
    if (!client && !admin) {
      // Logged only for page loads, so a guessed link shows up once, not per asset.
      if (req.method === 'GET' && /^\/\d{1,15}\/?$/.test(req.path))
        activity.record({ kind: 'link.unknown', actor: 'visitor', number: eleven(match[1]), ...visitor(req) });
      return res
        .status(404)
        .send(page('Not found', 'This link is not recognised. Check it with the person who sent it to you.'));
    }

    // A protected page: nothing under it answers without the page sign-in
    // (or an admin's).
    const number = eleven(match[1]);
    if (protectedNumbers.has(number) && !admin) {
      const pass = config().ECHOBEAT_PAGE_PASSWORD;
      const rest = req.path.slice(match[0].length) || '/';
      res.set('Cache-Control', 'no-store');
      if (req.method === 'POST' && rest === '/login') {
        const now = Date.now();
        const tally = pageFailures.get(number) ?? { count: 0, resetAt: 0 };
        if (now > tally.resetAt) Object.assign(tally, { count: 0, resetAt: now + PAGE_LOGIN_WINDOW_MS });
        pageFailures.set(number, tally);
        if (tally.count >= PAGE_LOGIN_MAX_FAILURES) {
          activity.record({ kind: 'page.login_failed', actor: 'visitor', number, detail: 'too many attempts: refused without checking', ...visitor(req) });
          return res.redirect(`/${match[1]}?error=wait`);
        }
        // Compared in constant time; a blank setting never matches.
        const passOk = sameText(String(req.body?.password ?? ''), pass);
        if (!pass || !passOk) {
          tally.count += 1;
          activity.record({ kind: 'page.login_failed', actor: 'visitor', number, detail: pass ? 'wrong password' : 'no page password is configured', ...visitor(req) });
          return res.redirect(`/${match[1]}?error=1`);
        }
        activity.record({ kind: 'page.login', actor: 'client', number, ...visitor(req) });
        res.append('Set-Cookie', pageCookie(number, pass));
        return res.redirect(`/${match[1]}`);
      }
      if (!isPageSignedIn(req, number, pass)) {
        if (req.method === 'GET' && rest === '/')
          return res.status(401).send(pageLoginForm(match[1], String(req.query.error ?? '')));
        return res.status(401).json({ error: 'Sign-in required' });
      }
    }

    const businessNumber = US_NUMBER.test(match[1])
      ? Number(match[1].slice(1))
      : Number(match[1]);
    req.echoBeat = {
      session: sessionFor(businessNumber, client?.businessName ?? `Unlisted number ${match[1]}`),
      admin,
      known: Boolean(client),
    };
    req.url = req.url.slice(match[0].length) || '/';
    if (!req.url.startsWith('/')) req.url = `/${req.url}`;

    if (!ALLOWED.some((pattern) => pattern.test(req.path)))
      return res.status(404).json({ error: 'Not found' });
    res.set('Cache-Control', 'no-store');

    // This system exists so that no message goes missing: nothing is deleted
    // from here. (Removing an attachment from an unsent draft is not that.)
    if (req.method === 'DELETE' && !req.path.startsWith('/api/drafts/'))
      return res.status(403).json({ error: 'Deleting messages is turned off' });

    if (req.method === 'GET' && req.path === '/api/business-phones')
      return res.json({
        item: {
          iBusinessNumber: businessNumber,
          displayName: req.echoBeat.session.displayName,
        },
      });

    const who = {
      actor: admin ? ('admin' as const) : ('client' as const),
      number: eleven(match[1]),
      name: client?.businessName ?? 'Unlisted number',
    };
    // Served here, not by the static handler, which would redirect a link
    // without a trailing slash. A page load is a visit; its 30-second
    // refreshes are API calls and are not logged.
    if (req.method === 'GET' && req.path === '/') {
      activity.record({ kind: 'page.open', ...who, ...visitor(req) });
      return res.sendFile(path.join(publicDir, 'index.html'));
    }

    const send = /^\/api\/conversations\/([^/]+)\/send$/.exec(req.path);
    const spam = /^\/api\/conversations\/([^/]+)\/spam$/.exec(req.path);
    if (req.method === 'POST' && (send || spam)) {
      const customer = String((send ?? spam)![1]).replace(/\D/g, '').slice(0, 11);
      const spamValue = req.body?.spam;
      res.on('finish', () => {
        if (send)
          activity.record({ kind: 'message.send', ...who, detail: `to ${customer}${Array.isArray(req.body?.draftMediaIds) && req.body.draftMediaIds.length ? ' with attachment' : ''}`, status: res.statusCode, ...visitor(req) });
        else if (spamValue === true || spamValue === false)
          activity.record({ kind: spamValue ? 'spam.mark' : 'spam.clear', ...who, detail: `sender ${customer}`, status: res.statusCode, ...visitor(req) });
      });
    }

    // An admin looking in on a client must not clear the client's unread marks.
    if (admin && client && req.method === 'POST' && /^\/api\/conversations\/[^/]+\/read$/.test(req.path))
      return res.json({ ok: true, skipped: 'admin view' });

    next();
  });

  /** Mounted after the static files: nothing else is reachable without a number. */
  const guard: express.RequestHandler = (req: EchoBeatRequest, res, next) => {
    if (req.echoBeat) return next();
    res.status(404).send(page('Not found', 'There is nothing at this address.'));
  };

  return { guard, clients, activity };
}

export function echoBeatSession(req: express.Request): PlatformSession | null {
  return (req as EchoBeatRequest).echoBeat?.session ?? null;
}

/** Browser config: point the page's API and media requests at its own number. */
export function echoBeatConfigScript(): string {
  return `(function(){
  var m=location.pathname.match(/^\\/(\\d{1,15})(?:\\/|$)/);var base=m?'/'+m[1]:'';
  window.ECHO_CONFIG={MEDIA_BASE_URL:base+'/media',UISP_PLUGIN_URL:'',PUSHER_KEY:'',PUSHER_CLUSTER:'',ECHOBEAT:true};
  var send=window.fetch;
  window.fetch=function(input,init){
    if(typeof input==='string'&&input.indexOf('/api/')===0)input=base+input;
    return send.call(this,input,init);
  };
  document.documentElement.classList.add('echobeat');
})();`;
}
