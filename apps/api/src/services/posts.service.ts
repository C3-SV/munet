import type { AuthMembership } from '../types/auth-context';
import { supabaseAdmin } from '../lib/supabase';
import { POST_SELECT, type PostRow } from '../types/posts.types';
import { logAudit } from '../utils/audit.logger';
import { findWallBySlug, mapPost } from '../utils/posts.utils';
import { isAdminRole } from '../utils/rbac.utils';
import { MAX_ATTACHMENTS_PER_POST, validateAttachmentSet } from '../utils/attachments.utils';
import type { ReactionSummary } from '../utils/reactions.utils';
import {
  abortClaim,
  attachAttachmentsToPosts,
  attachClaimedUpload,
  claimUploadForPost,
  completeClaim,
  type ClaimedUpload,
} from './attachments.service';
import { attachReactions } from './reactions.service';
import { loadWallsByEvent, mapWallForMembership } from './walls.service';

type PollStatus = 'OPEN' | 'CLOSED';
type PostType = 'TEXT' | 'POLL';

type PollRow = {
  id: string;
  post_id: string;
  event_id: string;
  wall_id: string;
  author_membership_id: string;
  question: string;
  status: PollStatus;
  closed_at: string | null;
  closed_by_membership_id: string | null;
};

type PollOptionRow = {
  id: string;
  poll_id: string;
  option_text: string;
  sort_order: number;
};

type PollVoteRow = {
  poll_id: string;
  option_id: string;
  voter_membership_id: string;
};

type PollVoteSummary = {
  poll_id: string;
  total_votes: number;
  votes_by_option: Record<string, number>;
  selected_option_id: string | null;
};

type PollView = {
  id: string;
  status: PollStatus;
  isClosed: boolean;
  totalVotes: number;
  canVote: boolean;
  canClose: boolean;
  options: {
    id: string;
    text: string;
    votes: number;
    percentage: number;
    isSelectedByMe: boolean;
  }[];
};

type NormalizedPost = ReturnType<typeof mapPost> & {
  canDelete: boolean;
  postType: PostType;
  poll: PollView | null;
  commentCount: number;
  reactions?: ReactionSummary;
};

// Normaliza el tipo de post para soportar valores legacy sin romper la API.
const normalizePostType = (value: string | null | undefined): PostType => {
  const normalized = (value ?? '').trim().toUpperCase();
  return normalized === 'POLL' ? 'POLL' : 'TEXT';
};

// Limpia opciones vacias/duplicadas para encuestas antes de persistir.
const normalizePollOptions = (rawOptions: string[] | undefined) => {
  const options = (rawOptions ?? [])
    .map((option) => option.trim())
    .filter((option) => option.length > 0);

  const seen = new Set<string>();
  const unique: string[] = [];

  options.forEach((option) => {
    const key = option.toLowerCase();
    // Dedupe case-insensitive para evitar opciones semánticamente duplicadas.
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(option);
    }
  });

  return unique;
};

// Arma el shape final de post con permisos de borrado para el usuario actual.
const normalizePost = (post: PostRow, membership: AuthMembership): NormalizedPost => {
  const isAdmin = isAdminRole(membership.role);
  const mapped = mapPost(post);

  return {
    ...mapped,
    postType: normalizePostType(post.post_type),
    poll: null,
    commentCount: 0,
    canDelete: isAdmin || post.author_membership_id === membership.id,
  };
};

// Wrapper de auditoria para acciones especificas de encuestas.
const logPollAudit = async (params: {
  eventId: string;
  membership: AuthMembership;
  pollId: string;
  actionType: 'POLL_CREATED' | 'POLL_CLOSED';
  outcome: 'SUCCESS' | 'FAILURE';
  reason: string;
}) => {
  await logAudit({
    eventId: params.eventId,
    membership: params.membership,
    actionType: params.actionType,
    entityType: 'POLL',
    entityId: params.pollId,
    outcome: params.outcome,
    reason: params.reason,
  });
};

// Añade el total de comentarios visibles de cada post con una sola consulta por lote.
const attachCommentCounts = async <T extends { id: string }>(params: { posts: T[]; eventId: string }) => {
  if (params.posts.length === 0) {
    return params.posts.map((post) => ({ ...post, commentCount: 0 }));
  }

  const { data, error } = await supabaseAdmin
    .from('post_comments')
    .select('post_id')
    .eq('event_id', params.eventId)
    .eq('status', 'VISIBLE')
    .is('deleted_at', null)
    .in('post_id', params.posts.map((post) => post.id));

  if (error) {
    throw new Error(error.message);
  }

  const counts = new Map<string, number>();
  ((data ?? []) as { post_id: string }[]).forEach((row) => {
    counts.set(row.post_id, (counts.get(row.post_id) ?? 0) + 1);
  });

  return params.posts.map((post) => ({ ...post, commentCount: counts.get(post.id) ?? 0 }));
};

const loadPollVoteSummaries = async (params: { pollIds: string[]; eventId: string; membershipId: string }) => {
  const { data, error } = await supabaseAdmin.rpc('get_poll_vote_summaries', {
    p_event_id: params.eventId,
    p_membership_id: params.membershipId,
    p_poll_ids: params.pollIds,
  });

  if (!error) {
    return new Map(((data ?? []) as PollVoteSummary[]).map((summary) => [summary.poll_id, summary]));
  }
  if (error.code !== 'PGRST202') {
    throw new Error(error.message);
  }

  const { data: votes, error: votesError } = await supabaseAdmin.from('poll_votes')
    .select('poll_id, option_id, voter_membership_id').in('poll_id', params.pollIds);
  if (votesError) {
    throw new Error(votesError.message);
  }

  const summaries = new Map<string, PollVoteSummary>();
  for (const vote of (votes ?? []) as PollVoteRow[]) {
    const summary = summaries.get(vote.poll_id) ?? {
      poll_id: vote.poll_id, total_votes: 0, votes_by_option: {}, selected_option_id: null,
    };
    summary.total_votes += 1;
    summary.votes_by_option[vote.option_id] = (summary.votes_by_option[vote.option_id] ?? 0) + 1;
    if (summary.selected_option_id === null && vote.voter_membership_id === params.membershipId) {
      summary.selected_option_id = vote.option_id;
    }
    summaries.set(vote.poll_id, summary);
  }
  return summaries;
};

// Enriquece posts tipo encuesta con opciones, votos y estado del voto propio.
const attachPollDataToPosts = async (params: {
  posts: NormalizedPost[];
  sourcePosts: PostRow[];
  eventId: string;
  membership: AuthMembership;
}) => {
  const pollPostIds = params.sourcePosts
    .filter((post) => normalizePostType(post.post_type) === 'POLL')
    .map((post) => post.id);

  if (pollPostIds.length === 0) {
    // Early return evita queries extras cuando el muro solo tiene posts TEXT.
    return params.posts;
  }

  const { data: pollsData, error: pollsError } = await supabaseAdmin
    .from('polls')
    .select(
      'id, post_id, event_id, wall_id, author_membership_id, question, status, closed_at, closed_by_membership_id'
    )
    .eq('event_id', params.eventId)
    .in('post_id', pollPostIds);

  if (pollsError) {
    throw new Error(pollsError.message);
  }

  const polls = (pollsData ?? []) as PollRow[];

  if (polls.length === 0) {
    return params.posts;
  }

  const pollIds = polls.map((poll) => poll.id);

  // Opciones y votos son independientes entre sí: se piden a la vez.
  const [{ data: optionsData, error: optionsError }, summaries] = await Promise.all([
    supabaseAdmin
      .from('poll_options')
      .select('id, poll_id, option_text, sort_order')
      .in('poll_id', pollIds)
      .order('sort_order', { ascending: true }),
    loadPollVoteSummaries({ pollIds, eventId: params.eventId, membershipId: params.membership.id }),
  ]);

  if (optionsError) {
    throw new Error(optionsError.message);
  }

  const options = (optionsData ?? []) as PollOptionRow[];

  const pollByPostId = new Map<string, PollRow>();
  polls.forEach((poll) => {
    pollByPostId.set(poll.post_id, poll);
  });

  const optionsByPollId = new Map<string, PollOptionRow[]>();
  options.forEach((option) => {
    const list = optionsByPollId.get(option.poll_id) ?? [];
    list.push(option);
    optionsByPollId.set(option.poll_id, list);
  });

  return params.posts.map((post) => {
    if (post.postType !== 'POLL') {
      return post;
    }

    const poll = pollByPostId.get(post.id);

    if (!poll) {
      return post;
    }

    const pollOptions = optionsByPollId.get(poll.id) ?? [];
    const votes = summaries.get(poll.id);
    const totalVotes = votes?.total_votes ?? 0;

    const pollView: PollView = {
      id: poll.id,
      status: poll.status,
      isClosed: poll.status === 'CLOSED',
      totalVotes,
      canVote: poll.status === 'OPEN' && !post.isDeleted,
      canClose:
        poll.status === 'OPEN' &&
        poll.author_membership_id === params.membership.id &&
        !post.isDeleted,
      options: pollOptions.map((option) => {
        const votesCount = votes?.votes_by_option[option.id] ?? 0;
        const percentage = totalVotes > 0 ? Math.round((votesCount / totalVotes) * 100) : 0;

        return {
          id: option.id,
          text: option.option_text,
          votes: votesCount,
          percentage,
          isSelectedByMe: votes?.selected_option_id === option.id,
        };
      }),
    };

    return {
      ...post,
      poll: pollView,
    };
  });
};

// Carga un post puntual y lo devuelve en el mismo formato del feed.
const buildPostResponseById = async (params: {
  postId: string;
  eventId: string;
  membership: AuthMembership;
}) => {
  const { data: post, error } = await supabaseAdmin
    .from('posts')
    .select(POST_SELECT)
    .eq('id', params.postId)
    .eq('event_id', params.eventId)
    .eq('status', 'VISIBLE')
    .is('deleted_at', null)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  if (!post) {
    // Caller decide respuesta 404; aquí solo normalizamos null.
    return null;
  }

  const mapped = normalizePost(post as PostRow, params.membership);
  const [withPoll] = await attachPollDataToPosts({
    posts: [mapped],
    sourcePosts: [post as PostRow],
    eventId: params.eventId,
    membership: params.membership,
  });
  const [withCounts] = await attachCommentCounts({ posts: [withPoll], eventId: params.eventId });
  const [enriched] = await attachAttachmentsToPosts({
    posts: [withCounts],
    eventId: params.eventId,
    membershipId: params.membership.id,
  });

  return enriched;
};

// Resuelve y valida contexto de acceso a un post dentro del evento activo.
const resolvePostContext = async (params: {
  postId: string;
  eventId: string;
  membership: AuthMembership;
}) => {
  const { data: post, error: postError } = await supabaseAdmin
    .from('posts')
    .select('id, event_id, wall_id, status, author_membership_id, post_type')
    .eq('id', params.postId)
    .is('deleted_at', null)
    .maybeSingle();

  if (postError) {
    throw new Error(postError.message);
  }

  // Un post oculto por moderacion no existe para el participante: no se opera sobre el.
  if (!post || post.event_id !== params.eventId || post.status === 'HIDDEN') {
    // Evita operar posts fuera del evento activo enviado por header.
    return {
      allowed: false as const,
      status: 404,
      body: { error: 'Post no encontrado en este evento' },
    };
  }

  const walls = await loadWallsByEvent(params.eventId);
  const matchedWall = walls.find((wall) => wall.id === post.wall_id);

  if (!matchedWall) {
    return {
      allowed: false as const,
      status: 404,
      body: { error: 'Muro no encontrado' },
    };
  }

  const wallView = mapWallForMembership(matchedWall, params.membership);

  if (!wallView.canAccess) {
    // Front puede mostrar muro atenuado, pero backend bloquea operación real.
    return {
      allowed: false as const,
      status: 403,
      body: { error: 'No tienes acceso a este post' },
    };
  }

  return {
    allowed: true as const,
    post: {
      id: post.id as string,
      eventId: post.event_id as string,
      wallId: post.wall_id as string,
      status: post.status as string,
      authorMembershipId: post.author_membership_id as string,
      postType: normalizePostType(post.post_type as string),
    },
  };
};

// Busca la encuesta asociada a un post de tipo POLL.
const loadPollByPost = async (params: { postId: string; eventId: string }) => {
  const { data: poll, error } = await supabaseAdmin
    .from('polls')
    .select(
      'id, post_id, event_id, wall_id, author_membership_id, question, status, closed_at, closed_by_membership_id'
    )
    .eq('post_id', params.postId)
    .eq('event_id', params.eventId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return (poll as PollRow | null) ?? null;
};

const DEFAULT_FEED_LIMIT = 50;

// Lista posts por muro aplicando RBAC, soft delete y enriquecimiento de encuestas.
export const getPostsByWall = async (params: {
  muro?: string;
  eventId: string;
  membership: AuthMembership;
  limit?: number;
}) => {
  const muro = params.muro ?? 'general';
  const limit = params.limit ?? DEFAULT_FEED_LIMIT;

  const walls = await loadWallsByEvent(params.eventId, { cached: true });
  const matchedWall = findWallBySlug(walls, muro);

  if (!matchedWall) {
    return {
      status: 404,
      body: { error: 'Muro no encontrado' },
    };
  }

  const wallView = mapWallForMembership(matchedWall, params.membership);

  if (!wallView.canAccess) {
    return {
      status: 403,
      body: { error: 'No tienes acceso a este muro', wall: wallView },
    };
  }

  const { data: posts, error: postsError } = await supabaseAdmin
    .from('posts')
    .select(POST_SELECT)
    .eq('event_id', params.eventId)
    .eq('wall_id', matchedWall.id)
    .eq('status', 'VISIBLE')
    .is('deleted_at', null)
    // Los fijados conservan prioridad aunque existan publicaciones mas recientes.
    .order('is_pinned', { ascending: false })
    .order('pinned_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    // Una fila extra indica si quedan más sin cargarlas.
    .limit(limit + 1);

  if (postsError) {
    throw new Error(postsError.message);
  }

  const fetched = ((posts ?? []) as PostRow[]).filter((post) => post.status === 'VISIBLE');
  const hasMore = fetched.length > limit;
  const sourcePosts = fetched.slice(0, limit);

  const normalizedPosts = sourcePosts.map((post) => normalizePost(post, params.membership));

  // Dos ramas en paralelo (no más, para no multiplicar la concurrencia sobre la base):
  // A) encuestas y conteo de comentarios; B) reacciones y adjuntos. Los campos no se solapan.
  const [withPollsAndCounts, withReactionsAndAttachments] = await Promise.all([
    attachPollDataToPosts({
      posts: normalizedPosts,
      sourcePosts,
      eventId: params.eventId,
      membership: params.membership,
    }).then((postsWithPolls) => attachCommentCounts({ posts: postsWithPolls, eventId: params.eventId })),
    // Las reacciones solo existen en los canales; en avisos no se consultan.
    (wallView.kind === 'announcements'
      ? Promise.resolve(normalizedPosts)
      : attachReactions({
          posts: normalizedPosts,
          eventId: params.eventId,
          membershipId: params.membership.id,
        })
    ).then((postsWithReactions) =>
      attachAttachmentsToPosts({
        posts: postsWithReactions,
        eventId: params.eventId,
        membershipId: params.membership.id,
      })
    ),
  ]);

  const extrasById = new Map(withReactionsAndAttachments.map((post) => [post.id, post]));
  const postsWithAttachments = withPollsAndCounts.map((post) => ({ ...extrasById.get(post.id), ...post }));

  return {
    status: 200,
    body: {
      wall: wallView,
      posts: postsWithAttachments,
      hasMore,
    },
  };
};

// Crea publicaciones de texto o encuesta validando permisos del muro destino.
// Identificadores de subida del cuerpo: `upload_ids` (varios) o `upload_id` (uno, clientes
// anteriores). Valida cantidad y repetidos; el formato de cada id lo valida el reclamo.
const normalizeUploadIds = (payload: {
  uploadIds?: unknown;
  uploadId?: unknown;
}): { ids: unknown[] } | { error: string } => {
  let ids: unknown[] = [];

  if (payload.uploadIds !== undefined && payload.uploadIds !== null) {
    if (!Array.isArray(payload.uploadIds)) {
      return { error: 'upload_ids debe ser una lista' };
    }

    ids = payload.uploadIds;
  } else if (payload.uploadId !== undefined && payload.uploadId !== null) {
    ids = [payload.uploadId];
  }

  if (ids.length > MAX_ATTACHMENTS_PER_POST) {
    return { error: `Una publicación admite hasta ${MAX_ATTACHMENTS_PER_POST} archivos.` };
  }

  if (new Set(ids.map((id) => String(id))).size !== ids.length) {
    return { error: 'upload_ids no puede repetir una subida' };
  }

  return { ids };
};

export const createPostService = async (payload: {
  muro?: string;
  content?: string;
  postType?: string;
  pollOptions?: string[];
  // Intentos de subida iniciados con POST /posts/attachments/init (adjuntos opcionales, hasta 12).
  uploadIds?: unknown;
  // Un solo intento (clientes anteriores a los adjuntos múltiples).
  uploadId?: unknown;
  eventId: string;
  membership: AuthMembership;
}) => {
  const { muro = 'general', content, membership, eventId } = payload;
  const postType = normalizePostType(payload.postType);

  if (!content?.trim()) {
    return {
      status: 400,
      body: { error: 'El contenido es obligatorio' },
    };
  }

  const pollOptions = normalizePollOptions(payload.pollOptions);

  if (postType === 'POLL') {
    if (pollOptions.length < 2) {
      return {
        status: 400,
        body: { error: 'Una encuesta debe tener al menos 2 opciones validas' },
      };
    }

    if (pollOptions.length > 10) {
      // Límite para mantener UI legible y payloads acotados.
      return {
        status: 400,
        body: { error: 'Una encuesta puede tener maximo 10 opciones' },
      };
    }
  }

  const walls = await loadWallsByEvent(eventId);
  const matchedWall = findWallBySlug(walls, String(muro));

  if (!matchedWall) {
    return {
      status: 404,
      body: { error: 'Muro no encontrado' },
    };
  }

  const wallView = mapWallForMembership(matchedWall, membership);

  if (!wallView.canAccess) {
    return {
      status: 403,
      body: { error: 'No tienes acceso a este muro' },
    };
  }

  if (!wallView.canPublish) {
    // Distingue entre acceso de lectura al muro y permiso de publicación.
    return {
      status: 403,
      body: { error: 'No tienes permisos para publicar en este muro' },
    };
  }

  // Adjuntos: se reclama cada intento, se verifica el objeto y se copia a su ruta final ANTES de
  // crear el post. Así nunca existe una referencia a un objeto que no está.
  const uploadIds = normalizeUploadIds(payload);

  if ('error' in uploadIds) {
    return { status: 400, body: { error: uploadIds.error } };
  }

  const claims: ClaimedUpload[] = [];

  if (uploadIds.ids.length > 0) {
    // Los archivos son independientes: se reclaman a la vez para no sumar sus esperas.
    const settled = await Promise.allSettled(
      uploadIds.ids.map((uploadId) =>
        claimUploadForPost({ eventId, membership, wallId: matchedWall.id, uploadId })
      )
    );

    const claimed = settled.flatMap((entry) =>
      entry.status === 'fulfilled' && entry.value.kind === 'claimed' ? [entry.value.claim] : []
    );
    const failed = settled.find(
      (entry) => entry.status === 'rejected' || (entry.status === 'fulfilled' && entry.value.kind !== 'claimed')
    );

    if (failed) {
      // Un archivo falló: los que sí se reclamaron se devuelven para que el cliente reintente.
      await Promise.all(claimed.map((claim) => abortClaim(claim)));

      if (failed.status === 'rejected') {
        throw failed.reason;
      }

      if (failed.value.kind === 'replay') {
        // Reintento del cliente tras un corte: devuelve el post ya creado en vez de duplicarlo.
        const existing = await buildPostResponseById({ postId: failed.value.postId, eventId, membership });

        return existing
          ? { status: 200, body: { post: existing } }
          : { status: 404, body: { error: 'Post no encontrado' } };
      }

      return failed.value.kind === 'error'
        ? failed.value.result
        : { status: 400, body: { error: 'No se pudieron procesar los archivos' } };
    }

    // Cantidades y tamaño total, con el tipo real de cada archivo ya verificado.
    const setCheck = validateAttachmentSet(claimed.map((claim) => ({ mimeType: claim.mimeType, size: claim.size })));

    if (!setCheck.ok) {
      await Promise.all(claimed.map((claim) => abortClaim(claim)));
      return { status: 400, body: { error: setCheck.error } };
    }

    // Se conserva el orden en que la persona los eligió.
    claims.push(...claimed);
  }

  const abortAttachment = async () => {
    await Promise.all(claims.map((claim) => abortClaim(claim)));
  };

  const { data: insertedPost, error: insertError } = await supabaseAdmin
    .from('posts')
    .insert({
      event_id: eventId,
      wall_id: matchedWall.id,
      author_membership_id: membership.id,
      created_by_membership_id: membership.id,
      updated_by_membership_id: membership.id,
      post_type: postType,
      content: content.trim(),
    })
    .select(POST_SELECT)
    .single();

  if (insertError || !insertedPost) {
    await abortAttachment();
    return {
      status: 400,
      body: { error: insertError?.message ?? 'No se pudo crear el post' },
    };
  }

  for (const [position, claim] of claims.entries()) {
    const attachError = await attachClaimedUpload({ claim, postId: insertedPost.id, membership, position });

    if (attachError) {
      // Compensación: sin adjuntos completos no hay post. Se borra el post (sus filas de adjuntos
      // caen en cascada) y los objetos finales, y se liberan los intentos.
      await supabaseAdmin.from('posts').delete().eq('id', insertedPost.id);
      await abortAttachment();
      return {
        status: 400,
        body: { error: 'No se pudo guardar el adjunto. Intenta de nuevo.' },
      };
    }
  }

  if (postType === 'TEXT') {
    await logAudit({
      eventId,
      membership,
      actionType: 'CREATE_POST',
      entityType: 'POST',
      entityId: insertedPost.id,
      outcome: 'SUCCESS',
      reason: `Post de texto creado en muro ${matchedWall.id}`,
    });
  }

  if (postType === 'POLL') {
    const { data: pollData, error: pollError } = await supabaseAdmin
      .from('polls')
      .insert({
        event_id: eventId,
        wall_id: matchedWall.id,
        post_id: insertedPost.id,
        author_membership_id: membership.id,
        question: content.trim(),
        status: 'OPEN',
      })
      .select('id, post_id')
      .single();

    if (pollError || !pollData) {
      // Rollback manual del post para no dejar publicación huérfana sin encuesta.
      await supabaseAdmin.from('posts').delete().eq('id', insertedPost.id);
      await abortAttachment();
      return {
        status: 400,
        body: { error: pollError?.message ?? 'No se pudo crear la encuesta' },
      };
    }

    const optionsPayload = pollOptions.map((optionText, index) => ({
      poll_id: pollData.id,
      option_text: optionText,
      sort_order: index,
    }));

    const { error: optionsError } = await supabaseAdmin
      .from('poll_options')
      .insert(optionsPayload);

    if (optionsError) {
      // Si fallan opciones, revertimos poll y post para mantener consistencia.
      await supabaseAdmin.from('polls').delete().eq('id', pollData.id);
      await supabaseAdmin.from('posts').delete().eq('id', insertedPost.id);
      await abortAttachment();
      return {
        status: 400,
        body: { error: optionsError.message ?? 'No se pudieron crear las opciones de la encuesta' },
      };
    }

    await logPollAudit({
      eventId,
      membership,
      pollId: pollData.id,
      actionType: 'POLL_CREATED',
      outcome: 'SUCCESS',
      reason: `Encuesta creada en muro ${matchedWall.id} para post ${insertedPost.id}`,
    });
  }

  // El post y los adjuntos ya existen: se cierran los intentos y se limpian los objetos temporales.
  await Promise.all(claims.map((claim) => completeClaim(claim, insertedPost.id)));

  const post = await buildPostResponseById({
    postId: insertedPost.id,
    eventId,
    membership,
  });

  if (!post) {
    return {
      status: 404,
      body: { error: 'Post no encontrado' },
    };
  }

  return {
    status: 201,
    body: {
      post,
    },
  };
};

// Registra o reemplaza el voto de un usuario en una encuesta abierta.
export const voteOnPollService = async (params: {
  postId: string;
  eventId: string;
  membership: AuthMembership;
  optionId?: string;
}) => {
  const optionId = params.optionId?.trim();

  if (!optionId) {
    // option_id es el identificador mínimo para registrar/reemplazar voto.
    return {
      status: 400,
      body: { error: 'option_id es requerido' },
    };
  }

  const access = await resolvePostContext(params);

  if (!access.allowed) {
    return access;
  }

  if (access.post.status === 'DELETED') {
    return {
      status: 400,
      body: { error: 'No puedes votar en una publicacion eliminada' },
    };
  }

  if (access.post.postType !== 'POLL') {
    return {
      status: 400,
      body: { error: 'Este post no es una encuesta' },
    };
  }

  const poll = await loadPollByPost({
    postId: params.postId,
    eventId: params.eventId,
  });

  if (!poll) {
    return {
      status: 404,
      body: { error: 'Encuesta no encontrada' },
    };
  }

  if (poll.status !== 'OPEN') {
    // Encuestas cerradas bloquean nuevos votos y cambios de voto.
    return {
      status: 400,
      body: { error: 'La encuesta esta cerrada' },
    };
  }

  const { data: option, error: optionError } = await supabaseAdmin
    .from('poll_options')
    .select('id')
    .eq('id', optionId)
    .eq('poll_id', poll.id)
    .maybeSingle();

  if (optionError) {
    throw new Error(optionError.message);
  }

  if (!option) {
    return {
      status: 404,
      body: { error: 'Opcion de encuesta no encontrada' },
    };
  }

  const { data: existingVotes, error: existingVotesError } = await supabaseAdmin
    .from('poll_votes')
    .select('id')
    .eq('poll_id', poll.id)
    .eq('voter_membership_id', params.membership.id)
    .order('voted_at', { ascending: false });

  if (existingVotesError) {
    throw new Error(existingVotesError.message);
  }

  const latestVoteId = existingVotes?.[0]?.id ?? null;
  const staleVoteIds = (existingVotes ?? []).slice(1).map((vote) => vote.id);
  // Si por datos legacy hay duplicados, conservamos el más reciente y limpiamos resto.

  if (latestVoteId) {
    const { error: updateVoteError } = await supabaseAdmin
      .from('poll_votes')
      .update({
        option_id: optionId,
        voted_at: new Date().toISOString(),
      })
      .eq('id', latestVoteId);

    if (updateVoteError) {
      return {
        status: 400,
        body: { error: updateVoteError.message ?? 'No se pudo registrar el voto' },
      };
    }

    if (staleVoteIds.length > 0) {
      const { error: cleanupError } = await supabaseAdmin
        .from('poll_votes')
        .delete()
        .in('id', staleVoteIds);

      if (cleanupError) {
        throw new Error(cleanupError.message);
      }
    }
  } else {
    const { error: insertVoteError } = await supabaseAdmin.from('poll_votes').insert({
      poll_id: poll.id,
      option_id: optionId,
      voter_membership_id: params.membership.id,
      voted_at: new Date().toISOString(),
    });

    if (insertVoteError) {
      return {
        status: 400,
        body: { error: insertVoteError.message ?? 'No se pudo registrar el voto' },
      };
    }
  }

  await logAudit({
    eventId: params.eventId,
    membership: params.membership,
    actionType: 'POLL_VOTE',
    entityType: 'POLL_VOTE',
    entityId: poll.id,
    outcome: 'SUCCESS',
    reason: `Voto registrado en encuesta ${poll.id} opcion ${optionId}`,
  });

  const post = await buildPostResponseById({
    postId: params.postId,
    eventId: params.eventId,
    membership: params.membership,
  });

  if (!post) {
    return {
      status: 404,
      body: { error: 'Post no encontrado' },
    };
  }

  return {
    status: 200,
    body: { post },
  };
};

// Permite cerrar encuesta solo a su autor y audita exito/fallo.
export const closePollService = async (params: {
  postId: string;
  eventId: string;
  membership: AuthMembership;
}) => {
  const access = await resolvePostContext(params);

  if (!access.allowed) {
    return access;
  }

  if (access.post.postType !== 'POLL') {
    return {
      status: 400,
      body: { error: 'Este post no es una encuesta' },
    };
  }

  const poll = await loadPollByPost({
    postId: params.postId,
    eventId: params.eventId,
  });

  if (!poll) {
    return {
      status: 404,
      body: { error: 'Encuesta no encontrada' },
    };
  }

  if (poll.author_membership_id !== params.membership.id) {
    // Requisito RF: solo autor puede cerrar su encuesta.
    await logPollAudit({
      eventId: params.eventId,
      membership: params.membership,
      pollId: poll.id,
      actionType: 'POLL_CLOSED',
      outcome: 'FAILURE',
      reason: 'Intento de cierre sin ser autor de la encuesta',
    });

    return {
      status: 403,
      body: { error: 'Solo el creador puede cerrar esta encuesta' },
    };
  }

  if (poll.status === 'CLOSED') {
    const post = await buildPostResponseById({
      postId: params.postId,
      eventId: params.eventId,
      membership: params.membership,
    });

    if (!post) {
      return {
        status: 404,
        body: { error: 'Post no encontrado' },
      };
    }

    return {
      status: 200,
      body: { post },
    };
  }

  const { error: updateError } = await supabaseAdmin
    .from('polls')
    .update({
      status: 'CLOSED',
      closed_at: new Date().toISOString(),
      closed_by_membership_id: params.membership.id,
    })
    .eq('id', poll.id);

  if (updateError) {
    await logPollAudit({
      eventId: params.eventId,
      membership: params.membership,
      pollId: poll.id,
      actionType: 'POLL_CLOSED',
      outcome: 'FAILURE',
      reason: updateError.message,
    });

    return {
      status: 400,
      body: { error: updateError.message ?? 'No se pudo cerrar la encuesta' },
    };
  }

  await logPollAudit({
    eventId: params.eventId,
    membership: params.membership,
    pollId: poll.id,
    actionType: 'POLL_CLOSED',
    outcome: 'SUCCESS',
    reason: `Encuesta cerrada para post ${params.postId}`,
  });

  const post = await buildPostResponseById({
    postId: params.postId,
    eventId: params.eventId,
    membership: params.membership,
  });

  if (!post) {
    return {
      status: 404,
      body: { error: 'Post no encontrado' },
    };
  }

  return {
    status: 200,
    body: { post },
  };
};

// Soft delete de post con regla autor/admin y mensaje visible para UI.
export const deletePostService = async (params: {
  postId: string;
  eventId: string;
  membership: AuthMembership;
}) => {
  const { data: post, error: postError } = await supabaseAdmin
    .from('posts')
    .select('id, event_id, wall_id, author_membership_id, status')
    .eq('id', params.postId)
    .is('deleted_at', null)
    .maybeSingle();

  if (postError) {
    throw new Error(postError.message);
  }

  // Un post oculto por moderacion no se borra desde la ruta de participante; lo gestiona moderacion.
  if (!post || post.event_id !== params.eventId || post.status === 'HIDDEN') {
    return {
      status: 404,
      body: { error: 'Post no encontrado en este evento' },
    };
  }

  const walls = await loadWallsByEvent(params.eventId);
  const matchedWall = walls.find((wall) => wall.id === post.wall_id);

  if (!matchedWall) {
    return {
      status: 404,
      body: { error: 'Muro no encontrado' },
    };
  }

  const wallView = mapWallForMembership(matchedWall, params.membership);

  if (!wallView.canAccess) {
    return {
      status: 403,
      body: { error: 'No tienes acceso a este post' },
    };
  }

  const isAdmin = isAdminRole(params.membership.role);
  const isAuthor = post.author_membership_id === params.membership.id;

  if (!isAdmin && !isAuthor) {
    // Soft delete permitido solo a autor o roles administrativos.
    return {
      status: 403,
      body: { error: 'No tienes permisos para eliminar esta publicacion' },
    };
  }

  const deletedByActorType = isAuthor ? 'AUTHOR' : 'ADMIN';

  const { data: updatedPost, error: updateError } = await supabaseAdmin
    .from('posts')
    .update({
      status: 'DELETED',
      deleted_by_membership_id: deletedByActorType,
      // Quién borró (uuid); deleted_by_membership_id solo guarda el tipo de actor (AUTHOR/ADMIN).
      deleted_by_membership_uuid: params.membership.id,
      deleted_at: new Date().toISOString(),
      updated_by_membership_id: params.membership.id,
    })
    .eq('id', post.id)
    .select(POST_SELECT)
    .single();

  if (updateError || !updatedPost) {
    return {
      status: 400,
      body: { error: updateError?.message ?? 'No se pudo eliminar el post' },
    };
  }

  await logAudit({
    eventId: params.eventId,
    membership: params.membership,
    actionType: 'DELETE_POST',
    entityType: 'POST',
    entityId: post.id,
    outcome: 'SUCCESS',
    reason: `Post eliminado por ${deletedByActorType} en muro ${post.wall_id}`,
  });

  const [postWithPoll] = await attachPollDataToPosts({
    posts: [normalizePost(updatedPost as PostRow, params.membership)],
    sourcePosts: [updatedPost as PostRow],
    eventId: params.eventId,
    membership: params.membership,
  });

  return {
    status: 200,
    body: {
      // Un post eliminado no sirve su adjunto.
      post: { ...postWithPoll, attachment: null },
    },
  };
};
