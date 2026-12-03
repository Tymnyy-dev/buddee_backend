import {createHash, createHmac, timingSafeEqual} from 'node:crypto';
import type {Actor} from '../domain/request.js';

/** Narrows values to non-null, non-array objects. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const credentials = new Map<string, Actor>();
const driverIds = new Set<string>();
const configuredActors: unknown = JSON.parse(process.env.APP_ACTORS ?? '[]');
if (!Array.isArray(configuredActors)) {
  throw new Error('APP_ACTORS must be a JSON array');
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

const replayKey = process.env.REPLAY_DRIVER_KEY;
if (replayKey && !/^[a-f0-9]{64}$/.test(replayKey)) {
  throw new Error('REPLAY_DRIVER_KEY must be a 32-byte lowercase hex key');
}

const dashboardToken = process.env.DASHBOARD_TOKEN;
if (dashboardToken && !/^[A-Za-z0-9_-]{24,}$/.test(dashboardToken)) {
  throw new Error(
    'DASHBOARD_TOKEN must contain at least 24 URL-safe characters',
  );
}
const serviceToken = process.env.SERVICE_TOKEN;
if (serviceToken && !/^[A-Za-z0-9_-]{24,}$/.test(serviceToken)) {
  throw new Error('SERVICE_TOKEN must contain at least 24 URL-safe characters');
}
if (serviceToken && serviceToken === dashboardToken) {
  throw new Error('SERVICE_TOKEN must differ from DASHBOARD_TOKEN');
}
const serviceKey = serviceToken
  ? Buffer.from(digest(serviceToken), 'hex')
  : undefined;
const dashboardKey = dashboardToken
  ? Buffer.from(digest(dashboardToken), 'hex')
  : undefined;

for (const entry of configuredActors as unknown[]) {
  const {id, role, token} = isRecord(entry) ? entry : {};
  // Existing .env files may still contain passenger accounts.
  if (role === 'passenger') {
    continue;
  }
  if (
    typeof id !== 'string' ||
    !id.trim() ||
    id.length > 80 ||
    /^replay-driver-\d+$/.test(id) ||
    role !== 'driver' ||
    typeof token !== 'string' ||
    !/^[A-Za-z0-9_-]{24,}$/.test(token)
  ) {
    throw new Error('Invalid actor in APP_ACTORS');
  }
  const key = digest(token);
  if (credentials.has(key) || driverIds.has(id)) {
    throw new Error('Duplicate driver or token');
  }
  driverIds.add(id);
  credentials.set(key, {id, role});
}

if (serviceKey && credentials.has(serviceKey.toString('hex'))) {
  throw new Error('SERVICE_TOKEN must differ from every driver token');
}

/** Checks whether a device account is configured. */
export function configuredDriver(id: string) {
  return driverIds.has(id);
}

/** Проверяет токен водителя из конфигурации или подпись токена исторического водителя. */
export function authenticate(authorization: string | undefined) {
  const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(authorization ?? '')?.[1];
  if (!token) {
    return undefined;
  }
  const configured = credentials.get(digest(token));
  if (configured || !replayKey) {
    return configured;
  }

  const replay = /^(replay-driver-\d{1,19})_([a-f0-9]{64})$/.exec(token);
  const [, id, signature] = replay ?? [];
  if (!id || !signature) {
    return undefined;
  }
  const expected = createHmac('sha256', Buffer.from(replayKey, 'hex'))
    .update(id)
    .digest();
  if (timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
    return {id, role: 'driver', historical: true} satisfies Actor;
  }
}

/**
 * Проверяет общий сервисный токен в заголовке `Authorization`. Он даёт доступ
 * от имени любого водителя, поэтому принимается только из заголовка.
 */
export function serviceAuthorized(authorization: string | undefined) {
  const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(authorization ?? '')?.[1];
  return (
    serviceKey !== undefined &&
    token !== undefined &&
    timingSafeEqual(Buffer.from(digest(token), 'hex'), serviceKey)
  );
}

/** Checks the supplied token against the dashboard credential. */
export function dashboardAuthorized(token: unknown) {
  return (
    dashboardKey !== undefined &&
    typeof token === 'string' &&
    timingSafeEqual(Buffer.from(digest(token), 'hex'), dashboardKey)
  );
}

/** Whether a dashboard credential is available. */
export const dashboardConfigured = dashboardKey !== undefined;
