-- ---------------------------------------------------------------------------
-- Permanent assessment deletion
-- ---------------------------------------------------------------------------
-- This migration adds the database half of the irreversible assessment delete:
--
--   1. public.assessment_deletion_cleanup: a service-role-only queue of exact
--      storage objects captured before the assessment rows disappear. Storage
--      cannot join the database transaction, so the server action removes these
--      objects after the commit and can retry failures later without guessing
--      paths.
--   2. public.assessment_deletion_summary(uuid): teacher-readable counts for the
--      destructive confirmation screen.
--   3. public.delete_assessment_hard(uuid, text): one transaction that checks
--      the exact title, deletes every assessment-owned row in dependency order,
--      and leaves unrelated rows untouched.
--
-- The function derives every ID and storage path from the assessment row. It
-- never accepts a table name, row-ID list, count or storage path from a caller.
-- ---------------------------------------------------------------------------

-- 1. Storage cleanup queue ---------------------------------------------------

create table public.assessment_deletion_cleanup (
  id uuid primary key default gen_random_uuid(),
  -- No foreign key on purpose: the queue must outlive the assessment row so a
  -- failed Storage removal can be retried after the database commit.
  assessment_id uuid not null,
  bucket_id text not null check (
    bucket_id in ('assessment-submissions', 'assessment-imports')
  ),
  object_path text not null check (length(btrim(object_path)) > 0),
  status text not null default 'pending' check (
    status in ('pending', 'deleted', 'failed')
  ),
  attempts integer not null default 0 check (attempts >= 0),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint assessment_deletion_cleanup_object_unique
    unique (assessment_id, bucket_id, object_path)
);

create index assessment_deletion_cleanup_assessment_idx
  on public.assessment_deletion_cleanup (assessment_id, status);

alter table public.assessment_deletion_cleanup enable row level security;

-- No policies on purpose. Only the service role (which bypasses RLS) may read
-- or write the queue; teachers go through the server action.
revoke all on public.assessment_deletion_cleanup
  from public, anon, authenticated;
grant select, insert, update, delete
  on public.assessment_deletion_cleanup
  to service_role;

comment on table public.assessment_deletion_cleanup is
  'Exact storage paths captured before an assessment hard delete. Service-role only; retried until every object is removed.';

-- 2. Confirmation-screen counts ---------------------------------------------

create or replace function public.assessment_deletion_summary(
  p_assessment_id uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_sections integer := 0;
  v_questions integer := 0;
  v_attempts integer := 0;
  v_answers integer := 0;
  v_submission_files integer := 0;
  v_imports integer := 0;
  v_import_files integer := 0;
  v_audit_events integer := 0;
begin
  if not public.is_teacher() then
    raise exception 'not_authorized';
  end if;

  if not exists (
    select 1 from public.assessments where id = p_assessment_id
  ) then
    return null;
  end if;

  select count(*)::integer
  into v_sections
  from public.assessment_sections
  where assessment_id = p_assessment_id;

  select count(*)::integer
  into v_questions
  from public.questions q
  join public.assessment_sections s on s.id = q.section_id
  where s.assessment_id = p_assessment_id;

  select count(*)::integer
  into v_attempts
  from public.attempts
  where assessment_id = p_assessment_id;

  select count(*)::integer
  into v_answers
  from public.answers a
  join public.attempts t on t.id = a.attempt_id
  where t.assessment_id = p_assessment_id;

  select count(*)::integer
  into v_submission_files
  from public.answers a
  join public.attempts t on t.id = a.attempt_id
  where t.assessment_id = p_assessment_id
    and a.file_path is not null;

  select count(*)::integer
  into v_imports
  from public.assessment_imports
  where assessment_id = p_assessment_id;

  -- One import record can hold two physical objects (source + answer key), so
  -- count each non-null path separately. The confirmation summary must match
  -- the number of queue rows the delete will create.
  select coalesce(
    sum(
      (case when source_path is not null then 1 else 0 end) +
      (case when answer_path is not null then 1 else 0 end)
    ),
    0
  )::integer
  into v_import_files
  from public.assessment_imports
  where assessment_id = p_assessment_id;

  select count(*)::integer
  into v_audit_events
  from public.assessment_admin_events e
  where e.assessment_id = p_assessment_id
     or (
       e.assessment_id is null
       and e.detail ->> 'import_id' in (
         select i.id::text
         from public.assessment_imports i
         where i.assessment_id = p_assessment_id
       )
     );

  return jsonb_build_object(
    'sections', v_sections,
    'questions', v_questions,
    'attempts', v_attempts,
    'answers', v_answers,
    'submission_files', v_submission_files,
    'imports', v_imports,
    'import_files', v_import_files,
    'audit_events', v_audit_events,
    'uploaded_files', v_submission_files + v_import_files
  );
end;
$$;

comment on function public.assessment_deletion_summary(uuid) is
  'Counts shown before an irreversible assessment delete. Teachers only; never trusts client counts.';

revoke all on function public.assessment_deletion_summary(uuid)
  from public, anon;
grant execute on function public.assessment_deletion_summary(uuid)
  to authenticated, service_role;

-- 3. Irreversible delete -----------------------------------------------------

create or replace function public.delete_assessment_hard(
  p_assessment_id uuid,
  p_confirm_title text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_assessment public.assessments%rowtype;
  v_attempt_ids uuid[] := '{}'::uuid[];
  v_sections integer := 0;
  v_questions integer := 0;
  v_attempts integer := 0;
  v_answers integer := 0;
  v_imports integer := 0;
  v_audit_events integer := 0;
  v_cleanup_paths integer := 0;
begin
  if not public.is_teacher() then
    raise exception 'not_authorized';
  end if;

  -- Lock and re-read immediately before deleting. A stale browser cannot delete
  -- a different assessment that happens to reuse the ID after a race.
  select *
  into v_assessment
  from public.assessments
  where id = p_assessment_id
  for update;

  if not found then
    return jsonb_build_object(
      'deleted', false,
      'reason', 'not_found'
    );
  end if;

  if p_confirm_title is null
     or p_confirm_title <> v_assessment.title_en then
    raise exception 'confirmation_mismatch';
  end if;

  select coalesce(array_agg(id), '{}'::uuid[])
  into v_attempt_ids
  from public.attempts
  where assessment_id = p_assessment_id;

  select count(*)::integer
  into v_sections
  from public.assessment_sections
  where assessment_id = p_assessment_id;

  select count(*)::integer
  into v_questions
  from public.questions q
  join public.assessment_sections s on s.id = q.section_id
  where s.assessment_id = p_assessment_id;

  select count(*)::integer
  into v_attempts
  from public.attempts
  where assessment_id = p_assessment_id;

  select count(*)::integer
  into v_answers
  from public.answers a
  where a.attempt_id = any(v_attempt_ids)
     or a.question_id in (
       select q.id
       from public.questions q
       join public.assessment_sections s on s.id = q.section_id
       where s.assessment_id = p_assessment_id
     );

  select count(*)::integer
  into v_imports
  from public.assessment_imports
  where assessment_id = p_assessment_id;

  select count(*)::integer
  into v_audit_events
  from public.assessment_admin_events e
  where e.assessment_id = p_assessment_id
     or (
       e.assessment_id is null
       and e.detail ->> 'import_id' in (
         select i.id::text
         from public.assessment_imports i
         where i.assessment_id = p_assessment_id
       )
     );

  -- 3a. Capture every storage path while the database still knows it. Paths
  -- come from rows owned by this assessment, never from the caller.

  insert into public.assessment_deletion_cleanup (
    assessment_id,
    bucket_id,
    object_path
  )
  select distinct
    p_assessment_id,
    'assessment-submissions',
    a.file_path
  from public.answers a
  join public.attempts t on t.id = a.attempt_id
  where t.assessment_id = p_assessment_id
    and a.file_path is not null
    and length(btrim(a.file_path)) > 0
  on conflict (assessment_id, bucket_id, object_path) do update
    set status = 'pending',
        last_error = null,
        updated_at = now();

  insert into public.assessment_deletion_cleanup (
    assessment_id,
    bucket_id,
    object_path
  )
  select distinct
    p_assessment_id,
    'assessment-imports',
    paths.path
  from public.assessment_imports i
  cross join lateral (
    values (i.source_path), (i.answer_path)
  ) as paths(path)
  where i.assessment_id = p_assessment_id
    and paths.path is not null
    and length(btrim(paths.path)) > 0
  on conflict (assessment_id, bucket_id, object_path) do update
    set status = 'pending',
        last_error = null,
        updated_at = now();

  -- Also capture unreferenced files in the assessment's own attempt folders and
  -- import folders. This is best-effort: if the storage catalog is not readable
  -- by the function owner, the answer/import paths above still cover every
  -- referenced file and the delete must not fail.
  begin
    insert into public.assessment_deletion_cleanup (
      assessment_id,
      bucket_id,
      object_path
    )
    select distinct
      p_assessment_id,
      'assessment-submissions',
      o.name
    from storage.objects o
    join public.attempts t
      on t.id::text = split_part(o.name, '/', 2)
     and t.student_id::text = split_part(o.name, '/', 1)
    where o.bucket_id = 'assessment-submissions'
      and t.assessment_id = p_assessment_id
    on conflict (assessment_id, bucket_id, object_path) do update
      set status = 'pending',
          last_error = null,
          updated_at = now();
  exception when others then
    null;
  end;

  begin
    insert into public.assessment_deletion_cleanup (
      assessment_id,
      bucket_id,
      object_path
    )
    select distinct
      p_assessment_id,
      'assessment-imports',
      o.name
    from storage.objects o
    join public.assessment_imports i
      on i.id::text = split_part(o.name, '/', 2)
     and i.created_by::text = split_part(o.name, '/', 1)
    where o.bucket_id = 'assessment-imports'
      and i.assessment_id = p_assessment_id
    on conflict (assessment_id, bucket_id, object_path) do update
      set status = 'pending',
          last_error = null,
          updated_at = now();
  exception when others then
    null;
  end;

  select count(*)::integer
  into v_cleanup_paths
  from public.assessment_deletion_cleanup
  where assessment_id = p_assessment_id
    and status in ('pending', 'failed');

  -- 3b. Delete in dependency order. Every statement is scoped by an attempt or
  -- assessment ID derived above; no broad cascade or table name is accepted.
  -- Manual grades and answers go before questions because answers.question_id
  -- is ON DELETE RESTRICT.
  delete from public.manual_grades
  where answer_id in (
    select a.id
    from public.answers a
    where a.attempt_id = any(v_attempt_ids)
       or a.question_id in (
         select q.id
         from public.questions q
         join public.assessment_sections s on s.id = q.section_id
         where s.assessment_id = p_assessment_id
       )
  );

  delete from public.answers a
  where a.attempt_id = any(v_attempt_ids)
     or a.question_id in (
       select q.id
       from public.questions q
       join public.assessment_sections s on s.id = q.section_id
       where s.assessment_id = p_assessment_id
     );

  -- No foreign keys on reporting_admin_events.attempt_id, so this must be an
  -- explicit assessment-scoped delete.
  delete from public.reporting_admin_events
  where attempt_id = any(v_attempt_ids);

  -- The sync log has an ON DELETE CASCADE, but deleting it explicitly keeps the
  -- order visible and testable.
  delete from public.google_sheet_sync_logs
  where attempt_id = any(v_attempt_ids);

  delete from public.attempts
  where assessment_id = p_assessment_id;

  delete from public.question_options
  where question_id in (
    select q.id
    from public.questions q
    join public.assessment_sections s on s.id = q.section_id
    where s.assessment_id = p_assessment_id
  );

  delete from public.matching_pairs
  where question_id in (
    select q.id
    from public.questions q
    join public.assessment_sections s on s.id = q.section_id
    where s.assessment_id = p_assessment_id
  );

  delete from public.questions
  where section_id in (
    select id from public.assessment_sections
    where assessment_id = p_assessment_id
  );

  delete from public.assessment_sections
  where assessment_id = p_assessment_id;

  -- Import audit events are written before an assessment exists, so they have
  -- a null assessment_id and point at the import through detail.import_id.
  -- Remove those connected rows too; unrelated audit rows stay.
  delete from public.assessment_admin_events
  where assessment_id = p_assessment_id
     or (
       assessment_id is null
       and detail ->> 'import_id' in (
         select i.id::text
         from public.assessment_imports i
         where i.assessment_id = p_assessment_id
       )
     );

  delete from public.assessment_imports
  where assessment_id = p_assessment_id;

  delete from public.assessments
  where id = p_assessment_id;

  return jsonb_build_object(
    'deleted', true,
    'assessment_id', p_assessment_id,
    'title_en', v_assessment.title_en,
    'counts', jsonb_build_object(
      'sections', v_sections,
      'questions', v_questions,
      'attempts', v_attempts,
      'answers', v_answers,
      'imports', v_imports,
      'audit_events', v_audit_events
    ),
    'cleanup_paths', v_cleanup_paths
  );
end;
$$;

comment on function public.delete_assessment_hard(uuid, text) is
  'One-transaction irreversible assessment delete. Requires an active staff user and the exact current English title; derives every dependent ID and storage path server-side.';

revoke all on function public.delete_assessment_hard(uuid, text)
  from public, anon;
grant execute on function public.delete_assessment_hard(uuid, text)
  to authenticated, service_role;
