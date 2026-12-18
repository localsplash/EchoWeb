/**
 * EchoBeat: who opened which page, and what admins changed.
 *
 * One JSON line per event in `activity-YYYY-MM.ndjson` under the data volume,
 * appended and never rotated away: retention is unlimited by decision. Writing
 * is fire-and-forget: a full disk or a bad file must never stop a page from
 * loading, so a failure is counted and shown in /admin instead.
 */
import fs from 'node:fs';
import path from 'node:path';

export type ActivityKind =
  | 'page.open' // a client page (/<number>) was loaded
  | 'link.unknown' // /<number> for a number that is not on the list
  | 'message.send' // a reply was sent from a client page
  | 'spam.mark' // a sender was marked as spam from a client page
  | 'spam.clear' // a sender was marked "not spam" from a client page
  | 'page.login' // signed in to a protected client page
  | 'page.login_failed'
  | 'admin.open' // the signed-in /admin page was loaded
  | 'admin.login'
  | 'admin.login_failed'
  | 'admin.logout'
  | 'admin.change'; // a setting or list changed from /admin

export interface ActivityEvent {
  at: string;
  kind: ActivityKind;
  /** Who: a client on their link, an admin, or someone not signed in. */
  actor: 'client' | 'admin' | 'visitor';
  /** The 11-digit number the event concerns, if any. */
  number?: string;
  name?: string;
  ip: string;
  device: string;
  userAgent: string;
  /** What happened, in a few words. Never message text or secrets. */
  detail?: string;
  status?: number;
}

/** A short "iPhone · Safari" from a user agent; good enough to tell visits apart. */
export function describeDevice(userAgent: string): string {
  const ua = userAgent || '';
  if (!ua) return 'Unknown';
  if (/bot|crawler|spider|preview|curl|wget|python|node-fetch|headless/i.test(ua)) return 'Bot or script';
  const os = /iPad/.test(ua) ? 'iPad'
    : /iPhone/.test(ua) ? 'iPhone'
    : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'Mac'
    : /CrOS/.test(ua) ? 'Chromebook'
    : /Linux/.test(ua) ? 'Linux'
    : 'Other';
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS/.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'Other';
  return `${os} · ${browser}`;
}

export interface ActivityQuery {
  /** Only events strictly older than this ISO time (paging). */
  before?: string;
  limit?: number;
  kinds?: string[];
  hideAdmin?: boolean;
  search?: string;
}

const FILE = /^activity-(\d{4}-\d{2})\.ndjson$/;

const open = new Set<ActivityLog>();

export class ActivityLog {
  /** Wait for every log's pending writes: for tests that remove the folder. */
  static flushAll(): Promise<void[]> {
    return Promise.all([...open].map((log) => log.flush()));
  }

  readonly dir: string;
  private chain: Promise<void> = Promise.resolve();
  private lastOpen = new Map<string, string>();
  /** Unknown-link entries already written this minute, to blunt link guessing. */
  private recentUnknown = new Map<string, number>();
  written = 0;
  failures = 0;
  lastError: string | null = null;

  constructor(dir: string) {
    this.dir = dir;
    open.add(this);
    this.indexLastOpens();
  }

  private files(): string[] {
    try {
      return fs.readdirSync(this.dir).filter((name) => FILE.test(name)).sort();
    } catch {
      return [];
    }
  }

  /** When each number's page was last opened by someone other than an admin. */
  private indexLastOpens(): void {
    for (const name of this.files()) {
      try {
        for (const line of fs.readFileSync(path.join(this.dir, name), 'utf8').split('\n')) {
          if (!line.includes('"page.open"') || line.includes('"actor":"admin"')) continue;
          try {
            const event = JSON.parse(line) as ActivityEvent;
            if (event.number) this.lastOpen.set(event.number, event.at);
          } catch { /* a torn line after a crash */ }
        }
      } catch (error) {
        this.lastError = (error as Error).message;
      }
    }
  }

  lastOpened(number: string): string | null {
    return this.lastOpen.get(number) ?? null;
  }

  record(event: Omit<ActivityEvent, 'at'> & { at?: string }): void {
    const entry: ActivityEvent = { ...event, at: event.at ?? new Date().toISOString() };
    if (entry.kind === 'link.unknown') {
      const key = `${entry.ip}|${entry.number}`;
      const now = Date.now();
      if ((this.recentUnknown.get(key) ?? 0) > now - 60_000) return;
      this.recentUnknown.set(key, now);
      if (this.recentUnknown.size > 5_000) this.recentUnknown.clear();
    }
    if (entry.kind === 'page.open' && entry.actor !== 'admin' && entry.number)
      this.lastOpen.set(entry.number, entry.at);
    const file = path.join(this.dir, `activity-${entry.at.slice(0, 7)}.ndjson`);
    const line = `${JSON.stringify(entry)}\n`;
    this.chain = this.chain
      .then(async () => {
        await fs.promises.mkdir(this.dir, { recursive: true });
        await fs.promises.appendFile(file, line, { mode: 0o600 });
        this.written += 1;
      })
      .catch((error: Error) => {
        this.failures += 1;
        this.lastError = error.message;
      });
  }

  /** Wait for pending writes (tests, and a read straight after a write). */
  flush(): Promise<void> {
    return this.chain;
  }

  /** Newest first, reading month files backwards until the page is full. */
  async query(options: ActivityQuery = {}): Promise<{ items: ActivityEvent[]; more: boolean }> {
    await this.flush();
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
    const kinds = options.kinds?.length ? new Set(options.kinds) : null;
    const search = (options.search ?? '').trim().toLowerCase();
    const digits = search.replace(/\D/g, '');
    const matches = (event: ActivityEvent) => {
      if (options.before && event.at >= options.before) return false;
      if (kinds && !kinds.has(event.kind)) return false;
      if (options.hideAdmin && event.actor === 'admin') return false;
      if (!search) return true;
      return (
        (event.name ?? '').toLowerCase().includes(search) ||
        event.ip.toLowerCase().includes(search) ||
        (event.detail ?? '').toLowerCase().includes(search) ||
        Boolean(digits && digits.length >= 3 && (event.number ?? '').includes(digits))
      );
    };
    const items: ActivityEvent[] = [];
    const files = this.files().reverse();
    for (const name of files) {
      if (options.before && name.slice(9, 16) > options.before.slice(0, 7)) continue;
      let text: string;
      try {
        text = await fs.promises.readFile(path.join(this.dir, name), 'utf8');
      } catch {
        continue;
      }
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) continue;
        let event: ActivityEvent;
        try {
          event = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        if (!matches(event)) continue;
        if (items.length === limit) return { items, more: true };
        items.push(event);
      }
    }
    return { items, more: false };
  }
}
