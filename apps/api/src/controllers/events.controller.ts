import type { Request, Response } from 'express';
import { supabaseAdmin } from '../lib/supabase';
import { loadWallsByEvent, mapWallForMembership } from '../services/walls.service';
import { listParticipantDirectory, parseParticipantDirectoryQuery } from '../services/participant-directory.service';
import { isAdminRole } from '../utils/rbac.utils';

// Resuelve la membership del usuario para el evento solicitado.
const resolveMembershipForEvent = (req: Request, eventId: string) =>
  req.auth?.memberships.find((membership) => membership.eventId === eventId) ?? null;
// Usamos memberships del token para evitar roundtrip extra solo para validacion de pertenencia.

// Lista muros del evento y agrega flags de acceso/publicación según RBAC.
export const listEventWalls = async (req: Request, res: Response) => {
  try {
    const eventId = String(req.params.eventId);
    const membership = resolveMembershipForEvent(req, eventId);

    if (!membership) {
      // El usuario autenticado existe, pero no tiene membership en este evento.
      return res.status(403).json({ error: 'No perteneces a este evento' });
    }

    const { data: event } = await supabaseAdmin
      .from('events')
      .select('id, name, slug')
      .eq('id', eventId)
      .is('deleted_at', null)
      .maybeSingle();
    // Si el evento fue soft-deleted, se comporta como inexistente para clientes.

    if (!event) {
      // Evita exponer muros de eventos inexistentes o eliminados lógicamente.
      return res.status(404).json({ error: 'Evento no encontrado' });
    }

    const walls = await loadWallsByEvent(eventId, { cached: true });
    // mapWallForMembership aplica canAccess/canPublish por rol+comité.
    // Solo se devuelven los muros accesibles: un delegado no ve los comités ajenos; un admin ve todos.
    const wallViews = walls
      .map((wall) => mapWallForMembership(wall, membership))
      .filter((wall) => wall.canAccess);

    return res.json({
      event,
      membership: {
        id: membership.id,
        role: membership.role,
        committeeId: membership.committeeId,
      },
      walls: wallViews,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'No se pudieron cargar los muros' });
  }
};

// Lista comités del evento con marcador canAccess para UI.
export const listEventCommittees = async (req: Request, res: Response) => {
  try {
    const eventId = String(req.params.eventId);
    const membership = resolveMembershipForEvent(req, eventId);

    if (!membership) {
      // Guard RBAC por pertenencia al evento antes de listar metadatos.
      return res.status(403).json({ error: 'No perteneces a este evento' });
    }

    const { data: committees, error } = await supabaseAdmin
      .from('committees')
      .select('id, event_id, name, code, description, status, sort_order')
      .eq('event_id', eventId)
      .is('deleted_at', null)
      .order('sort_order', { ascending: true })
      .order('name', { ascending: true });
    // Orden dual: primero prioridad funcional, luego nombre para estabilidad visual.

    if (error) {
      throw new Error(error.message);
    }

    return res.json({
      committees: (committees ?? []).map((committee) => ({
        ...committee,
        // UI usa canAccess para atenuar/bloquear navegación, backend sigue siendo fuente de verdad.
        canAccess:
          isAdminRole(membership.role) || committee.id === membership.committeeId,
      })),
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'No se pudieron cargar los comites' });
  }
};

// GET /events/:eventId/participants -> directorio paginado (W02).
// Solo para membresias activas del evento de la ruta. Nunca devuelve codigo de
// participante, correo ni datos de administracion.
export const listEventParticipants = async (req: Request, res: Response) => {
  try {
    const eventId = String(req.params.eventId);
    const membership = resolveMembershipForEvent(req, eventId);

    if (!membership || membership.accountStatus !== 'ACTIVE') {
      return res.status(403).json({ error: 'No perteneces a este evento' });
    }

    const headerEventId = req.header('x-event-id');
    if (headerEventId !== undefined && headerEventId.trim() !== eventId) {
      return res.status(400).json({ error: 'x-event-id no coincide con el evento de la ruta' });
    }

    const parsed = parseParticipantDirectoryQuery(req.query);
    if (!parsed.ok) {
      return res.status(400).json({ error: parsed.error });
    }

    const result = await listParticipantDirectory({ eventId, query: parsed.value });
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'No se pudieron cargar los participantes' });
  }
};
