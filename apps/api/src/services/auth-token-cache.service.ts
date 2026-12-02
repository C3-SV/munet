import { createHash } from 'node:crypto';

// Caché corta de la validación del token (supabase.auth.getUser). Solo guarda el usuario de Auth:
// la membresía y el rol se siguen consultando en cada solicitud (requireAuth).
// Es por instancia: en serverless cada instancia tiene la suya, así que la ganancia es por ráfaga.

type GetUserResult = { data: { user: { id?: string } | null }; error: unknown };
type FetchUser<R extends GetUserResult> = (token: string) => Promise<R>;

const DEFAULT_TTL_MS = 15000;
const MAX_TTL_MS = 20000;
const MAX_ENTRIES = 500;
// Margen antes de que el JWT venza: nunca se sirve un usuario de un token ya expirado.
const EXPIRY_MARGIN_MS = 2000;

// AUTH_TOKEN_CACHE_TTL_MS=0 apaga la caché; valores inválidos usan el predeterminado.
export const resolveTtlMs = (raw: string | undefined) => {
  if (raw === undefined || raw.trim() === '') return DEFAULT_TTL_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_TTL_MS;
  return Math.min(value, MAX_TTL_MS);
};

// Lee `exp` (ms) del payload del JWT sin verificarlo: la verificación la hace Supabase en getUser.
const readExpiryMs = (token: string) => {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
};

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
};

export const createAuthTokenCache = (options: { now?: () => number; ttlMs?: number } = {}) => {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? resolveTtlMs(process.env.AUTH_TOKEN_CACHE_TTL_MS);
  const entries = new Map<string, { result: GetUserResult; expiresAt: number; userId: string }>();
  const inflight = new Map<string, Promise<GetUserResult>>();
  // Sube con cada invalidación: una consulta en vuelo que empezó antes no puede guardar su resultado.
  let epoch = 0;

  const getCachedAuthUser = async <R extends GetUserResult>(token: string, fetchUser: FetchUser<R>): Promise<R> => {
    const expiryMs = ttlMs > 0 ? readExpiryMs(token) : null;

    // Sin caché o sin `exp` legible: se valida siempre contra Auth.
    if (expiryMs === null) return fetchUser(token);

    const key = createHash('sha256').update(token).digest('hex');
    const hit = entries.get(key);

    if (hit && hit.expiresAt > now()) return hit.result as R;
    entries.delete(key);

    const pending = inflight.get(key);
    if (pending) return pending as Promise<R>;

    const startEpoch = epoch;
    const request = fetchUser(token)
      .then((result) => {
        const userId = result.data?.user?.id;
        const expiresAt = Math.min(now() + ttlMs, expiryMs - EXPIRY_MARGIN_MS);

        // Nunca se guardan errores ni usuarios vacíos.
        if (!result.error && userId && expiresAt > now() && startEpoch === epoch) {
          if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
          entries.set(key, { result: deepFreeze(structuredClone(result)), expiresAt, userId });
        }

        return result;
      })
      .finally(() => inflight.delete(key));

    inflight.set(key, request);
    return request as Promise<R>;
  };

  // Al bloquear a un usuario se descartan sus tokens guardados y las consultas en vuelo.
  const invalidateAuthUser = (supabaseAuthUserId: string) => {
    epoch += 1;
    for (const [key, entry] of entries) {
      if (entry.userId === supabaseAuthUserId) entries.delete(key);
    }
  };

  const clear = () => {
    epoch += 1;
    entries.clear();
    inflight.clear();
  };

  return { getCachedAuthUser, invalidateAuthUser, clear, size: () => entries.size };
};

const defaultCache = createAuthTokenCache();

export const getCachedAuthUser = defaultCache.getCachedAuthUser;
export const invalidateAuthUser = defaultCache.invalidateAuthUser;
export const clearAuthTokenCache = defaultCache.clear;
