import { supabaseAdmin } from '../lib/supabase';
import type { AuthMembership } from '../types/auth-context';
import type { WallRecord } from '../types/posts.types';
import { canAccessCommitteeWall, canPublishInAnnouncements } from '../utils/rbac.utils';
import { buildWallSlug, getWallKind } from '../utils/walls.utils';

// DTO final de muro consumido por frontend/sidebar/feed.
export type WallView = {
  id: string;
  eventId: string;
  name: string;
  wallType: string;
  kind: 'general' | 'announcements' | 'committee' | 'other';
  slug: string;
  committeeId: string | null;
  committeeName: string | null;
  committeeCode: string | null;
  canAccess: boolean;
  canPublish: boolean;
};

// Normaliza relaciones retornadas por Supabase.
const firstItem = <T>(value: T | T[] | null | undefined): T | null => {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }

  return value ?? null;
};

const WALLS_CACHE_TTL_MS = 15000;
const wallsCache = new Map<string, { expiresAt: number; promise: Promise<WallRecord[]> }>();

export const clearWallsCache = () => wallsCache.clear();

// Carga muros activos/no eliminados de un evento. Con `cached: true` (solo rutas de lectura)
// reutiliza ~15 s el resultado de esta instancia; escrituras y autorizaciones leen en fresco.
// El acceso por membresía se calcula siempre aparte (mapWallForMembership): no se cachea.
export const loadWallsByEvent = (eventId: string, options: { cached?: boolean } = {}): Promise<WallRecord[]> => {
  if (!options.cached) return queryWallsByEvent(eventId);

  const hit = wallsCache.get(eventId);
  if (hit && hit.expiresAt > Date.now()) return hit.promise;

  const promise = queryWallsByEvent(eventId);
  const entry = { expiresAt: Date.now() + WALLS_CACHE_TTL_MS, promise };
  wallsCache.set(eventId, entry);
  // Un error no se queda guardado: la siguiente lectura reintenta.
  promise.catch(() => {
    if (wallsCache.get(eventId) === entry) wallsCache.delete(eventId);
  });
  return promise;
};

const queryWallsByEvent = async (eventId: string): Promise<WallRecord[]> => {
  const { data: walls, error } = await supabaseAdmin
    .from('walls')
    .select(
      `
        id,
        event_id,
        name,
        wall_type,
        committee_id,
        deleted_at,
        committees (
          name,
          code,
          deleted_at
        )
      `
    )
    .eq('status', 'ACTIVE')
    .eq('event_id', eventId)
    .is('deleted_at', null);

  if (error) {
    throw new Error(error.message);
  }

  return ((walls ?? []) as unknown as WallRecord[]).filter((wall) => {
    if (wall.committee_id === null) {
      return true;
    }

    const committee = firstItem(wall.committees);
    return !committee?.deleted_at;
  });
};

// Enriquecer un muro con permisos efectivos para la membership dada.
export const mapWallForMembership = (
  wall: WallRecord,
  membership: AuthMembership
): WallView => {
  const committee = firstItem(wall.committees);
  const kind = getWallKind(wall);
  const canAccess = canAccessCommitteeWall({
    role: membership.role,
    membershipCommitteeId: membership.committeeId,
    wallCommitteeId: wall.committee_id,
  });
  const canPublish =
    kind === 'announcements' ? canPublishInAnnouncements(membership.role) : canAccess;

  return {
    id: wall.id,
    eventId: wall.event_id,
    name: wall.name,
    wallType: wall.wall_type,
    kind,
    slug: buildWallSlug(wall),
    committeeId: wall.committee_id,
    committeeName: committee?.name ?? null,
    committeeCode: committee?.code ?? null,
    canAccess,
    canPublish,
  };
};
