import { supabaseAdmin } from '../lib/supabase';
import type { AuthMembership } from '../types/auth-context';
import type {
  DmConversationLatestMessage,
  DmConversationRow,
  DmMembershipRecord,
  DmMessageRow,
} from '../types/dm.types';
import { logAudit } from '../utils/audit.logger';
import {
  DM_CONVERSATION_SELECT,
  DM_MEMBERSHIP_SELECT,
  mapDmConversation,
  mapDmMessage,
  mapDmParticipant,
} from '../utils/dm.utils';
import { normalize } from '../utils/posts.utils';

// Único valor de dm_message_status_enum que representa un mensaje eliminado (enum: VISIBLE, DELETED).
const DELETED_DM_MESSAGE_STATUS = 'DELETED';

// Centraliza auditoria de borrado de mensajes directos.
const logDmMessageDeletionAudit = async (params: {
  eventId: string;
  membership: AuthMembership;
  messageId: string;
  outcome: 'SUCCESS' | 'FAILURE';
  reason: string;
}) => {
  await logAudit({
    eventId: params.eventId,
    membership: params.membership,
    actionType: 'DELETE_DM_MESSAGE',
    entityType: 'DM_MESSAGE',
    entityId: params.messageId,
    outcome: params.outcome,
    reason: params.reason,
  });
};

// Valida que la membership pertenezca a la conversacion y que siga activa.
const findConversationForMembership = async (params: {
  conversationId: string;
  eventId: string;
  membershipId: string;
}) => {
  const { data: conversation, error } = await supabaseAdmin
    .from('dm_conversations')
    .select('id, event_id, participant_a_membership_id, participant_b_membership_id, status')
    .eq('id', params.conversationId)
    .eq('event_id', params.eventId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  if (!conversation) {
    // 404 si conversación no existe en este evento.
    return {
      allowed: false as const,
      status: 404,
      error: 'Conversacion no encontrada',
    };
  }

  const isParticipant =
    conversation.participant_a_membership_id === params.membershipId ||
    conversation.participant_b_membership_id === params.membershipId;

  if (!isParticipant) {
    // Evita que miembros externos lean/escriban conversaciones ajenas.
    return {
      allowed: false as const,
      status: 403,
      error: 'No perteneces a esta conversacion',
    };
  }

  if (conversation.status !== 'ACTIVE') {
    return {
      allowed: false as const,
      status: 403,
      error: 'La conversacion no esta activa',
    };
  }

  return {
    allowed: true as const,
    conversation,
  };
};

// Mensajes recibidos sin leer por conversación (de la contraparte, visibles, aún sin read_at).
// Si la consulta falla, la lista de conversaciones sigue funcionando sin contadores.
export const loadUnreadCountsByConversation = async (
  conversationIds: string[],
  membershipId: string
) => {
  const counts = new Map<string, number>();

  if (conversationIds.length === 0) {
    return counts;
  }

  const { data, error } = await supabaseAdmin
    .from('dm_messages')
    .select('conversation_id')
    .in('conversation_id', conversationIds)
    .neq('author_membership_id', membershipId)
    .eq('status', 'VISIBLE')
    .is('read_at', null)
    .is('deleted_at', null);

  if (error) {
    console.error('No se pudo contar los mensajes sin leer:', error.message);
    return counts;
  }

  ((data ?? []) as { conversation_id: string }[]).forEach((row) => {
    counts.set(row.conversation_id, (counts.get(row.conversation_id) ?? 0) + 1);
  });

  return counts;
};

// Obtiene el ultimo mensaje visible por conversacion para armar previews.
const loadLatestMessagesByConversation = async (conversationIds: string[]) => {
  if (conversationIds.length === 0) {
    return new Map<string, DmConversationLatestMessage>();
  }

  const { data, error } = await supabaseAdmin
    .from('dm_messages')
    .select('id, conversation_id, author_membership_id, content, created_at')
    .in('conversation_id', conversationIds)
    .eq('status', 'VISIBLE')
    .is('deleted_at', null)
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(error.message);
  }

  const latestByConversation = new Map<string, DmConversationLatestMessage>();

  ((data ?? []) as DmConversationLatestMessage[]).forEach((message) => {
    if (!latestByConversation.has(message.conversation_id)) {
      latestByConversation.set(message.conversation_id, message);
    }
  });

  return latestByConversation;
};

const loadDmConversationSummaries = async (params: {
  eventId: string;
  membershipId: string;
  conversationIds: string[];
}) => {
  if (params.conversationIds.length === 0) {
    return new Map<string, { latestMessage?: DmConversationLatestMessage; unreadCount: number }>();
  }

  const { data, error } = await supabaseAdmin.rpc('get_dm_conversation_summaries', {
    p_event_id: params.eventId,
    p_membership_id: params.membershipId,
    p_conversation_ids: params.conversationIds,
  });

  if (error?.code === 'PGRST202') {
    const [latestMessages, unreadCounts] = await Promise.all([
      loadLatestMessagesByConversation(params.conversationIds),
      loadUnreadCountsByConversation(params.conversationIds, params.membershipId),
    ]);

    return new Map(params.conversationIds.map((id) => [id, {
      latestMessage: latestMessages.get(id),
      unreadCount: unreadCounts.get(id) ?? 0,
    }]));
  }

  if (error) {
    throw new Error(error.message);
  }

  const summaries = new Map<string, { latestMessage?: DmConversationLatestMessage; unreadCount: number }>();
  ((data ?? []) as {
    conversation_id: string;
    unread_count: number;
    last_message_id: string | null;
    last_message_author_membership_id: string | null;
    last_message_content: string | null;
    last_message_at: string | null;
  }[]).forEach((row) => {
    summaries.set(row.conversation_id, {
      latestMessage: row.last_message_id ? {
        id: row.last_message_id,
        conversation_id: row.conversation_id,
        author_membership_id: row.last_message_author_membership_id!,
        content: row.last_message_content!,
        created_at: row.last_message_at!,
      } : undefined,
      unreadCount: row.unread_count,
    });
  });

  return summaries;
};

// Lista conversaciones DM del usuario en el evento activo.
export const listDmConversations = async (params: {
  eventId: string;
  membership: AuthMembership;
}) => {
  const { data, error } = await supabaseAdmin
    .from('dm_conversations')
    .select(DM_CONVERSATION_SELECT)
    .eq('event_id', params.eventId)
    .eq('status', 'ACTIVE')
    .or(
      `participant_a_membership_id.eq.${params.membership.id},participant_b_membership_id.eq.${params.membership.id}`
    )
    .order('last_message_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(error.message);
  }

  const conversations = (data ?? []) as DmConversationRow[];
  const conversationIds = conversations.map((conversation) => conversation.id);
  const summaries = await loadDmConversationSummaries({
    eventId: params.eventId,
    membershipId: params.membership.id,
    conversationIds,
  });

  return {
    status: 200,
    body: {
      conversations: conversations.map((conversation) =>
        mapDmConversation(
          conversation,
          params.membership.id,
          summaries.get(conversation.id)?.latestMessage,
          summaries.get(conversation.id)?.unreadCount ?? 0
        )
      ),
    },
  };
};

// Busca participantes para iniciar chat filtrando por texto libre.
export const searchDmParticipants = async (params: {
  eventId: string;
  membership: AuthMembership;
  query?: string;
}) => {
  const normalizedQuery = normalize(params.query);

  const participants: ReturnType<typeof mapDmParticipant>[] = [];
  const batchSize = 500;
  for (let from = 0; participants.length < 20; from += batchSize) {
    const { data, error } = await supabaseAdmin
      .from('event_memberships')
      .select(DM_MEMBERSHIP_SELECT)
      .eq('event_id', params.eventId)
      .eq('account_status', 'ACTIVE')
      .is('deleted_at', null)
      .neq('id', params.membership.id)
      .order('id', { ascending: true })
      .range(from, from + batchSize - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as DmMembershipRecord[];
    participants.push(...rows.map(mapDmParticipant).filter((participant) => {
      if (!normalizedQuery) {
        return true;
      }

      const searchable = normalize(
        `${participant.name} ${participant.committee} ${participant.role} ${participant.delegationName ?? ''} ${participant.institutionName ?? ''}`
      );
      // Índice simple en memoria para búsqueda flexible sin query compleja.

      return searchable.includes(normalizedQuery);
    }).slice(0, 20 - participants.length));
    if (rows.length < batchSize) break;
  }

  return {
    status: 200,
    body: {
      participants,
    },
  };
};

// Reutiliza conversacion existente entre dos memberships o crea una nueva.
export const createOrReuseDmConversation = async (params: {
  eventId: string;
  membership: AuthMembership;
  targetMembershipId?: string;
}) => {
  const targetMembershipId = params.targetMembershipId?.trim();

  if (!targetMembershipId) {
    return {
      status: 400,
      body: { error: 'targetMembershipId es requerido' },
    };
  }

  if (targetMembershipId === params.membership.id) {
    // Bloqueo explícito de auto-conversaciones.
    return {
      status: 400,
      body: { error: 'No puedes iniciar una conversacion contigo mismo' },
    };
  }

  const { data: target, error: targetError } = await supabaseAdmin
    .from('event_memberships')
    .select('id, event_id, account_status')
    .eq('id', targetMembershipId)
    .eq('event_id', params.eventId)
    .is('deleted_at', null)
    .maybeSingle();

  if (targetError) {
    throw new Error(targetError.message);
  }

  if (!target || target.account_status !== 'ACTIVE') {
    return {
      status: 404,
      body: { error: 'Participante no encontrado en este evento' },
    };
  }

  const { data: existing, error: existingError } = await supabaseAdmin
    .from('dm_conversations')
    .select(DM_CONVERSATION_SELECT)
    .eq('event_id', params.eventId)
    .eq('status', 'ACTIVE')
    .or(
      `participant_a_membership_id.eq.${params.membership.id},participant_b_membership_id.eq.${params.membership.id}`
    )
    .order('created_at', { ascending: true });

  if (existingError) {
    throw new Error(existingError.message);
  }

  const existingConversation = ((existing ?? []) as DmConversationRow[]).find(
    (conversation) =>
      (conversation.participant_a_membership_id === params.membership.id &&
        conversation.participant_b_membership_id === targetMembershipId) ||
      (conversation.participant_a_membership_id === targetMembershipId &&
        conversation.participant_b_membership_id === params.membership.id)
  );

  if (existingConversation) {
    // Reuso evita duplicar conversaciones entre el mismo par de participantes.
    return {
      status: 200,
      body: {
        conversation: mapDmConversation(existingConversation, params.membership.id),
      },
    };
  }

  const { data: inserted, error: insertError } = await supabaseAdmin
    .from('dm_conversations')
    .insert({
      event_id: params.eventId,
      participant_a_membership_id: params.membership.id,
      participant_b_membership_id: targetMembershipId,
      created_by_membership_id: params.membership.id,
      status: 'ACTIVE',
    })
    .select(DM_CONVERSATION_SELECT)
    .single();

  if (insertError || !inserted) {
    return {
      status: 400,
      body: { error: insertError?.message ?? 'No se pudo crear la conversacion' },
    };
  }

  await logAudit({
    eventId: params.eventId,
    membership: params.membership,
    actionType: 'CREATE_CONVERSATION',
    entityType: 'DM_CONVERSATION',
    entityId: inserted.id,
    outcome: 'SUCCESS',
    reason: `Conversacion creada con participante ${targetMembershipId}`,
  });

  return {
    status: 201,
    body: {
      conversation: mapDmConversation(inserted as DmConversationRow, params.membership.id),
    },
  };
};

// Lista mensajes visibles de una conversacion validando pertenencia.
export const listDmMessages = async (params: {
  eventId: string;
  membership: AuthMembership;
  conversationId: string;
}) => {
  const access = await findConversationForMembership({
    conversationId: params.conversationId,
    eventId: params.eventId,
    membershipId: params.membership.id,
  });

  if (!access.allowed) {
    return {
      status: access.status,
      body: { error: access.error },
    };
  }

  const { data, error } = await supabaseAdmin
    .from('dm_messages')
    .select('id, event_id, conversation_id, author_membership_id, content, status, created_at, read_at, edited_at')
    .eq('conversation_id', params.conversationId)
    .eq('event_id', params.eventId)
    .eq('status', 'VISIBLE')
    .is('deleted_at', null)
    .order('created_at', { ascending: true });

  if (error) {
    throw new Error(error.message);
  }

  return {
    status: 200,
    body: {
      messages: ((data ?? []) as DmMessageRow[]).map(mapDmMessage),
    },
  };
};

// Crea mensaje directo y actualiza marcador de ultimo mensaje.
export const createDmMessage = async (params: {
  eventId: string;
  membership: AuthMembership;
  conversationId: string;
  content?: string;
}) => {
  const content = params.content?.trim();

  if (!content) {
    // Mensaje vacío no aporta valor y ensucia auditoría/historial.
    return {
      status: 400,
      body: { error: 'El mensaje no puede estar vacio' },
    };
  }

  const access = await findConversationForMembership({
    conversationId: params.conversationId,
    eventId: params.eventId,
    membershipId: params.membership.id,
  });

  if (!access.allowed) {
    return {
      status: access.status,
      body: { error: access.error },
    };
  }

  const { data: inserted, error } = await supabaseAdmin
    .from('dm_messages')
    .insert({
      event_id: params.eventId,
      conversation_id: params.conversationId,
      author_membership_id: params.membership.id,
      content,
      status: 'VISIBLE',
      updated_at: new Date().toISOString(),
      updated_by_membership_id: params.membership.id,
    })
    .select('id, event_id, conversation_id, author_membership_id, content, status, created_at, read_at, edited_at')
    .single();

  if (error || !inserted) {
    return {
      status: 400,
      body: { error: error?.message ?? 'No se pudo enviar el mensaje' },
    };
  }

  await supabaseAdmin
    .from('dm_conversations')
    .update({ last_message_at: inserted.created_at })
    .eq('id', params.conversationId)
    .eq('event_id', params.eventId);
  // last_message_at facilita ordenar inbox por actividad reciente.

  await logAudit({
    eventId: params.eventId,
    membership: params.membership,
    actionType: 'SEND_DM_MESSAGE',
    entityType: 'DM_MESSAGE',
    entityId: inserted.id,
    outcome: 'SUCCESS',
    reason: `Mensaje enviado en conversacion ${params.conversationId}`,
  });

  return {
    status: 201,
    body: {
      message: mapDmMessage(inserted as DmMessageRow),
    },
  };
};

// Soft delete de mensaje DM, permitido solo al autor del mensaje.
export const deleteDmMessage = async (params: {
  eventId: string;
  membership: AuthMembership;
  conversationId: string;
  messageId: string;
}) => {
  const access = await findConversationForMembership({
    conversationId: params.conversationId,
    eventId: params.eventId,
    membershipId: params.membership.id,
  });

  if (!access.allowed) {
    return {
      status: access.status,
      body: { error: access.error },
    };
  }

  const { data: message, error: messageError } = await supabaseAdmin
    .from('dm_messages')
    .select('id, event_id, conversation_id, author_membership_id, status')
    .eq('id', params.messageId)
    .eq('conversation_id', params.conversationId)
    .eq('event_id', params.eventId)
    .is('deleted_at', null)
    .maybeSingle();

  if (messageError) {
    throw new Error(messageError.message);
  }

  if (!message) {
    return {
      status: 404,
      body: { error: 'Mensaje no encontrado' },
    };
  }

  if (message.author_membership_id !== params.membership.id) {
    // Eliminación restringida al autor para evitar moderación inesperada en DM.
    await logDmMessageDeletionAudit({
      eventId: params.eventId,
      membership: params.membership,
      messageId: params.messageId,
      outcome: 'FAILURE',
      reason: 'Intento de eliminar un mensaje ajeno',
    });

    return {
      status: 403,
      body: { error: 'Solo puedes eliminar tus propios mensajes' },
    };
  }

  if (message.status !== 'VISIBLE') {
    return {
      status: 200,
      body: { success: true },
    };
  }

  const deletedAt = new Date().toISOString();
  const { error: updateError } = await supabaseAdmin
    .from('dm_messages')
    .update({
      status: DELETED_DM_MESSAGE_STATUS,
      updated_at: deletedAt,
      updated_by_membership_id: params.membership.id,
      deleted_at: deletedAt,
      deleted_by_membership_id: params.membership.id,
    })
    .eq('id', params.messageId)
    .eq('event_id', params.eventId);

  if (updateError) {
    await logDmMessageDeletionAudit({
      eventId: params.eventId,
      membership: params.membership,
      messageId: params.messageId,
      outcome: 'FAILURE',
      reason: updateError.message,
    });

    return {
      status: 500,
      body: { error: 'No se pudo eliminar el mensaje' },
    };
  }

  await logDmMessageDeletionAudit({
    eventId: params.eventId,
    membership: params.membership,
    messageId: params.messageId,
    outcome: 'SUCCESS',
    reason: `Mensaje eliminado por su autor con status ${DELETED_DM_MESSAGE_STATUS}`,
  });

  return {
    status: 200,
    body: { success: true },
  };
};

// Marca como leídos los mensajes que la otra persona envió en esta conversación.
// Solo cambia los mensajes de la contraparte que siguen sin leer; nunca los propios. La pantalla
// lo pide cuando la persona tiene la conversación abierta y visible, para no marcar como leído
// un mensaje solo por haberlo recibido.
export const markDmConversationRead = async (params: {
  eventId: string;
  membership: AuthMembership;
  conversationId: string;
}) => {
  const access = await findConversationForMembership({
    conversationId: params.conversationId,
    eventId: params.eventId,
    membershipId: params.membership.id,
  });

  if (!access.allowed) {
    return {
      status: access.status,
      body: { error: access.error },
    };
  }

  const readAt = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from('dm_messages')
    .update({ read_at: readAt })
    .eq('conversation_id', params.conversationId)
    .eq('event_id', params.eventId)
    .neq('author_membership_id', params.membership.id)
    .eq('status', 'VISIBLE')
    .is('read_at', null)
    .is('deleted_at', null)
    .select('id');

  if (error) {
    throw new Error(error.message);
  }

  return {
    status: 200,
    body: {
      readCount: (data ?? []).length,
      readAt: (data ?? []).length > 0 ? readAt : null,
    },
  };
};

// Edita el contenido de un mensaje propio. Conserva su posición en la conversación (created_at no
// cambia) y deja constancia en edited_at. No se editan mensajes ajenos ni eliminados.
export const editDmMessage = async (params: {
  eventId: string;
  membership: AuthMembership;
  conversationId: string;
  messageId: string;
  content?: string;
}) => {
  const content = typeof params.content === 'string' ? params.content.trim() : '';

  if (!content) {
    return { status: 400, body: { error: 'El mensaje no puede estar vacio' } };
  }

  const access = await findConversationForMembership({
    conversationId: params.conversationId,
    eventId: params.eventId,
    membershipId: params.membership.id,
  });

  if (!access.allowed) {
    return { status: access.status, body: { error: access.error } };
  }

  const { data: message, error: messageError } = await supabaseAdmin
    .from('dm_messages')
    .select('id, author_membership_id, content, status')
    .eq('id', params.messageId)
    .eq('conversation_id', params.conversationId)
    .eq('event_id', params.eventId)
    .is('deleted_at', null)
    .maybeSingle();

  if (messageError) {
    throw new Error(messageError.message);
  }

  if (!message || message.status !== 'VISIBLE') {
    return { status: 404, body: { error: 'Mensaje no encontrado' } };
  }

  if (message.author_membership_id !== params.membership.id) {
    return { status: 403, body: { error: 'Solo puedes editar tus propios mensajes' } };
  }

  if (message.content === content) {
    // Sin cambios: no se marca como editado.
    return { status: 200, body: { message: mapDmMessage(message as DmMessageRow) } };
  }

  const editedAt = new Date().toISOString();
  const { data: updated, error } = await supabaseAdmin
    .from('dm_messages')
    .update({
      content,
      edited_at: editedAt,
      updated_at: editedAt,
      updated_by_membership_id: params.membership.id,
    })
    .eq('id', params.messageId)
    .eq('author_membership_id', params.membership.id)
    .select('id, event_id, conversation_id, author_membership_id, content, status, created_at, read_at, edited_at')
    .single();

  if (error || !updated) {
    return { status: 400, body: { error: error?.message ?? 'No se pudo editar el mensaje' } };
  }

  await logAudit({
    eventId: params.eventId,
    membership: params.membership,
    actionType: 'EDIT_DM_MESSAGE',
    entityType: 'DM_MESSAGE',
    entityId: params.messageId,
    outcome: 'SUCCESS',
    reason: `Mensaje editado en conversacion ${params.conversationId}`,
  });

  return { status: 200, body: { message: mapDmMessage(updated as DmMessageRow) } };
};
