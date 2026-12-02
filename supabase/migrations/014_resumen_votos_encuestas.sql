-- 014 · Resumen de votos de encuestas en PostgreSQL.
-- La API autoriza las publicaciones de las que provienen los IDs de encuestas.

begin;

create or replace function public.get_poll_vote_summaries(
  p_event_id uuid,
  p_membership_id uuid,
  p_poll_ids uuid[]
)
returns table (
  poll_id uuid,
  total_votes bigint,
  votes_by_option jsonb,
  selected_option_id uuid
)
language sql
stable
security invoker
set search_path = ''
as $$
  with scoped_votes as (
    select v.poll_id, v.option_id, v.voter_membership_id, v.voted_at, v.id
      from public.poll_votes v
      join public.polls p on p.id = v.poll_id
     where p.event_id = p_event_id
       and p.id = any(p_poll_ids)
  ), option_counts as (
    select v.poll_id, v.option_id, count(*) as votes
      from scoped_votes v
     group by v.poll_id, v.option_id
  ), summaries as (
    select c.poll_id,
           sum(c.votes)::bigint as total_votes,
           jsonb_object_agg(c.option_id::text, c.votes) as votes_by_option
      from option_counts c
     group by c.poll_id
  ), own_votes as (
    select distinct on (v.poll_id) v.poll_id, v.option_id
      from scoped_votes v
     where v.voter_membership_id = p_membership_id
     order by v.poll_id, v.voted_at desc nulls last, v.id desc
  )
  select s.poll_id, s.total_votes, s.votes_by_option, own.option_id
    from summaries s
    left join own_votes own on own.poll_id = s.poll_id;
$$;

revoke all on function public.get_poll_vote_summaries(uuid, uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.get_poll_vote_summaries(uuid, uuid, uuid[]) to service_role;

commit;

notify pgrst, 'reload schema';

-- VERIFICACIÓN (solo lectura): debe devolver true, false, false.
--   select has_function_privilege('service_role', 'public.get_poll_vote_summaries(uuid,uuid,uuid[])', 'EXECUTE'),
--          has_function_privilege('anon', 'public.get_poll_vote_summaries(uuid,uuid,uuid[])', 'EXECUTE'),
--          has_function_privilege('authenticated', 'public.get_poll_vote_summaries(uuid,uuid,uuid[])', 'EXECUTE');
--
-- DESHACER:
--   drop function if exists public.get_poll_vote_summaries(uuid, uuid, uuid[]);
--   notify pgrst, 'reload schema';
