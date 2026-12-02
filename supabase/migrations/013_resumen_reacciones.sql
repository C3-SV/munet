-- 013 · Resumen de reacciones en PostgreSQL (depende de la migración 006).
-- Los IDs de publicaciones y la membresía provienen de la autorización de la API.

begin;

create or replace function public.get_post_reaction_summaries(
  p_event_id uuid,
  p_membership_id uuid,
  p_post_ids uuid[]
)
returns table (
  post_id uuid,
  like_count bigint,
  love_count bigint,
  laugh_count bigint,
  clap_count bigint,
  my_reaction text
)
language sql
stable
security invoker
set search_path = ''
as $$
  select r.post_id,
         count(*) filter (where r.reaction = 'LIKE'),
         count(*) filter (where r.reaction = 'LOVE'),
         count(*) filter (where r.reaction = 'LAUGH'),
         count(*) filter (where r.reaction = 'CLAP'),
         max(r.reaction::text) filter (where r.membership_id = p_membership_id)
    from public.post_reactions r
   where r.event_id = p_event_id
     and r.post_id = any(p_post_ids)
     and r.reaction in ('LIKE', 'LOVE', 'LAUGH', 'CLAP')
   group by r.post_id;
$$;

revoke all on function public.get_post_reaction_summaries(uuid, uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.get_post_reaction_summaries(uuid, uuid, uuid[]) to service_role;

commit;

notify pgrst, 'reload schema';

-- VERIFICACIÓN (solo lectura): debe devolver true, false, false.
--   select has_function_privilege('service_role', 'public.get_post_reaction_summaries(uuid,uuid,uuid[])', 'EXECUTE'),
--          has_function_privilege('anon', 'public.get_post_reaction_summaries(uuid,uuid,uuid[])', 'EXECUTE'),
--          has_function_privilege('authenticated', 'public.get_post_reaction_summaries(uuid,uuid,uuid[])', 'EXECUTE');
--
-- DESHACER:
--   drop function if exists public.get_post_reaction_summaries(uuid, uuid, uuid[]);
--   notify pgrst, 'reload schema';
