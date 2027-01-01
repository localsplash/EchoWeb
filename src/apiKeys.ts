import type express from 'express';
import path from 'path';
import { z } from 'zod';
import type { AppConfig } from './config';
import {
  IdentityUnavailableError,
  identityRequest,
  type PlatformSession,
} from './platformSession';

/**
 * Personal API keys. Identity stores them and decides what each may reach;
 * Echo gives the scopes their meaning and keeps no copy. A key is bound to one
 * messaging number, so a program holding it cannot text from another business.
 */
export const SCOPES = ['messages:read', 'messages:send'] as const;
export type Scope = (typeof SCOPES)[number];

const activeKey = z.object({
  active: z.literal(true),
  key: z.object({
    iApiKeyId: z.number().int().positive(),
    name: z.string(),
    scopes: z.array(z.string()),
  }),
  user: z.object({ iUserId: z.number().int().positive() }),
  tenant: z.object({ name: z.string() }),
  phoneNumber: z.string().regex(/^\+1[2-9]\d{9}$/),
});
export interface ApiCaller {
  iApiKeyId: number;
  iUserId: number;
  keyName: string;
  scopes: string[];
  businessName: string;
  iBusinessNumber: number;
}

/** Current authority of a key, read from Identity on every request. */
export async function resolveApiKey(
  config: AppConfig,
  key: string,
): Promise<ApiCaller | null> {
  if (!/^ak_[0-9a-f]{64}$/.test(key)) return null;
  const body = await identityRequest(config, '/api/keys/introspect', {
    key,
    appOrigin: new URL(config.APP_BASE_URL).origin,
  });
  if (body?.active === false) return null;
  const parsed = activeKey.safeParse(body);
  if (!parsed.success)
    throw new IdentityUnavailableError(
      'Identity returned an invalid API key contract',
    );
  const { key: record, user, tenant, phoneNumber } = parsed.data;
  return {
    iApiKeyId: record.iApiKeyId,
    iUserId: user.iUserId,
    keyName: record.name,
    scopes: record.scopes,
    businessName: tenant.name,
    iBusinessNumber: Number(phoneNumber.slice(2)),
  };
}

/** Identity's key endpoints, called as the signed-in person. */
async function identityKeys(
  config: AppConfig,
  session: PlatformSession,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<{ status: number; data: unknown }> {
  let response: Response;
  try {
    response = await fetch(new URL(path, config.IDENTITY_BASE_URL), {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.sSessionId}`,
        ...(config.IDENTITY_CLIENT_SECRET
          ? { 'X-Id-Client-Secret': config.IDENTITY_CLIENT_SECRET }
          : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
  } catch {
    throw new IdentityUnavailableError('Identity is unavailable');
  }
  const data = await response.json().catch(() => null);
  if (response.status >= 500 || !data)
    throw new IdentityUnavailableError('Identity is unavailable');
  return { status: response.status, data };
}

const createInput = z.object({
  name: z.string().trim().min(1).max(100),
  businessNumber: z.string().regex(/^\d{10}$/),
  access: z.enum(['read', 'read-send']),
});

/** The page and its same-origin endpoints, for every signed-in person. */
export function registerApiKeyManagement(
  app: express.Express,
  publicDir: string,
  loadConfig: () => AppConfig,
  resolveSession: (req: express.Request) => Promise<PlatformSession | null>,
): void {
  app.get('/api-keys', async (req, res) => {
    if (!(await resolveSession(req))) return res.redirect('/');
    return res.sendFile(path.join(publicDir, 'api-keys.html'));
  });
  app.get('/api/keys', async (req, res) => {
    const session = await resolveSession(req);
    if (!session) return res.status(401).json({ error: 'Not logged in' });
    const result = await identityKeys(loadConfig(), session, 'GET', '/api/keys');
    return res.status(result.status).json(result.data);
  });
  app.post('/api/keys', async (req, res) => {
    const session = await resolveSession(req);
    if (!session) return res.status(401).json({ error: 'Not logged in' });
    const input = createInput.safeParse(req.body);
    if (!input.success)
      return res
        .status(400)
        .json({ error: 'Give the key a name, a number and its access' });
    const business = session.businesses.find(
      (b) => String(b.iBusinessNumber) === input.data.businessNumber,
    );
    if (!business)
      return res.status(403).json({ error: 'That number is not available to you' });
    const result = await identityKeys(loadConfig(), session, 'POST', '/api/keys', {
      name: input.data.name,
      iPhoneNumberId: business.iPhoneNumberId,
      scopes: input.data.access === 'read' ? ['messages:read'] : [...SCOPES],
    });
    // The one response that carries the key itself.
    res.set('Cache-Control', 'no-store');
    return res.status(result.status).json(result.data);
  });
  app.delete('/api/keys/:id', async (req, res) => {
    const session = await resolveSession(req);
    if (!session) return res.status(401).json({ error: 'Not logged in' });
    if (!/^[1-9]\d{0,15}$/.test(req.params.id))
      return res.status(404).json({ error: 'API key not found' });
    const result = await identityKeys(
      loadConfig(),
      session,
      'DELETE',
      `/api/keys/${req.params.id}`,
    );
    return res.status(result.status).json(result.data);
  });
}
