-- ---------------------------------------------------------------------------
-- Staff answer review: close internal grading helpers to client roles
-- ---------------------------------------------------------------------------
-- Supabase grants EXECUTE on new functions to authenticated and service_role by
-- default. The staff answer review migration revoked only from public and anon,
-- so authenticated users (including students) could still call the internal
-- helpers directly through PostgREST:
--   * grade_answer_automatically(uuid, jsonb, text) returns correctness for a
--     supplied response and can be used to probe answer keys.
--   * recalculate_attempt_totals(uuid, uuid) and regrade_attempt_internal(uuid,
--     uuid) can rewrite attempt totals or automatic marks for any attempt.
-- They are only called from SECURITY DEFINER staff RPCs, which run with the
-- owner's privileges, so revoking client access does not affect them.
--
-- This migration changes no data.

revoke all on function public.answer_text_normalize(text, boolean)
  from public, anon, authenticated;
revoke all on function public.grade_answer_automatically(uuid, jsonb, text)
  from public, anon, authenticated;
revoke all on function public.recalculate_attempt_totals(uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.regrade_attempt_internal(uuid, uuid)
  from public, anon, authenticated;

comment on function public.grade_answer_automatically(uuid, jsonb, text) is
  'Internal automatic marking helper. Not executable by client roles.';
comment on function public.recalculate_attempt_totals(uuid, uuid) is
  'Internal attempt total recalculation. Not executable by client roles.';
comment on function public.regrade_attempt_internal(uuid, uuid) is
  'Internal automatic regrade. Not executable by client roles.';
