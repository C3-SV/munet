import { isAdminRole } from '../utils/rbac.utils';
import { supabaseAdmin } from '../lib/supabase';
import type { AuthMembership } from '../types/auth-context';

// Resultado compacto de joins para construir contexto de memberships.
type MembershipRow = {
  id: string;
  user_id: string;
  event_id: string;
  role: string;
  committee_id: string | null;
  participant_code: string;
  account_status: string;
  created_at: string | null;
  events:
    | {
        id: string;
        name: string;
        slug: string;
        status: string;
        deleted_at: string | null;
      }
    | {
        id: string;
        name: string;
        slug: string;
        status: string;
        deleted_at: string | null;
      }[]
    | null;
  committees:
    | {
        id: string;
        name: string;
        code: string;
        deleted_at?: string | null;
      }
    | {
        id: string;
        name: string;
        code: string;
        deleted_at?: string | null;
      }[]
    | null;
};

// Helper para normalizar relaciones one-to-one/one-to-many de Supabase.
const firstItem = <T>(value: T | T[] | null | undefined): T | null => {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }

  return value ?? null;
};

// Busca el usuario interno MUNET por auth.uid() de Supabase.
export const getUserBySupabaseAuthId = async (supabaseAuthUserId: string) => {
  const { data: user, error } = await supabaseAdmin
    .from('users')
    .select('id, supabase_auth_user_id, email')
    .eq('supabase_auth_user_id', supabaseAuthUserId)
    .maybeSingle();

  if (error) throw new Error(error.message);

  return user;
};

export const getAuthContextBySupabaseAuthId = async (supabaseAuthUserId: string) => {
  const { data, error } = await supabaseAdmin.rpc(
    'get_auth_context_by_supabase_auth_user_id',
    { p_supabase_auth_user_id: supabaseAuthUserId }
  );

  if (error?.code === 'PGRST202') {
    const user = await getUserBySupabaseAuthId(supabaseAuthUserId);
    if (!user) return null;
    return { user, memberships: await getMembershipsByUserId(user.id) };
  }

  if (error) throw new Error(error.message);

  const row = (Array.isArray(data) ? data[0] : data) as
    | { id: string; supabase_auth_user_id: string; email: string | null; memberships: MembershipRow[] | null }
    | null;

  if (!row) return null;

  return {
    user: { id: row.id, supabase_auth_user_id: row.supabase_auth_user_id, email: row.email },
    memberships: mapMembershipRows(row.memberships ?? []),
  };
};

const mapMembershipRows = (rows: MembershipRow[]) => rows
  .map((row) => {
    const event = firstItem(row.events);
    const committee = firstItem(row.committees);
    const visibleCommittee = committee?.deleted_at ? null : committee;

    if (!event || event.deleted_at) {
      return null;
    }

    // Un evento archivado sale del selector de participantes y moderadores;
    // los administradores lo siguen viendo para consultarlo o reabrirlo.
    if (event.status === 'ARCHIVED' && !isAdminRole(row.role)) {
      return null;
    }

    return {
      id: row.id,
      userId: row.user_id,
      eventId: row.event_id,
      eventName: event.name ?? 'Evento',
      eventSlug: event.slug ?? '',
      eventStatus: event.status ?? 'UNKNOWN',
      role: row.role,
      committeeId: row.committee_id,
      committeeName: visibleCommittee?.name ?? null,
      committeeCode: visibleCommittee?.code ?? null,
      participantCode: row.participant_code,
      accountStatus: row.account_status,
      createdAt: row.created_at ?? null,
    } satisfies AuthMembership;
  })
  .filter((membership): membership is AuthMembership => Boolean(membership));

// Devuelve memberships activas y no eliminadas para construir sesión frontend.
export const getMembershipsByUserId = async (userId: string) => {
  const { data, error } = await supabaseAdmin
    .from('event_memberships')
    .select(
      `
        id,
        user_id,
        event_id,
        role,
        committee_id,
        participant_code,
        account_status,
        created_at,
        events (
          id,
          name,
          slug,
          status,
          deleted_at
        ),
        committees (
          id,
          name,
          code,
          deleted_at
        )
      `
    )
    .eq('user_id', userId)
    .eq('account_status', 'ACTIVE')
    .is('deleted_at', null);

  if (error) {
    throw new Error(error.message);
  }

  return mapMembershipRows((data ?? []) as MembershipRow[]);
};

