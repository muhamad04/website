-- ---------------------------------------------------------------------------
-- Trusted-staff answer review, answer editing, answer-key correction, regrading
-- ---------------------------------------------------------------------------
-- Teachers and administrators are trusted global staff. They may inspect every
-- completed attempt, correct a submitted answer, correct an answer key and
-- regrade automatic marks. Every write appends an assessment_admin_events row;
-- that table remains append-only (no update or delete policy).
--
-- This migration is additive and is NOT applied automatically.

-- 1. Audit actions -----------------------------------------------------------

alter table public.assessment_admin_events
  drop constraint if exists assessment_admin_events_action_check;

alter table public.assessment_admin_events
  add constraint assessment_admin_events_action_check check (
    action in (
      'created',
      'updated',
      'published',
      'unpublished',
      'deleted',
      'section_created',
      'section_updated',
      'section_deleted',
      'sections_reordered',
      'question_created',
      'question_updated',
      'question_deleted',
      'question_moved',
      'questions_reordered',
      'attempt_graded',
      'attempt_auto_submitted',
      'attempt_answer_viewed',
      'attempt_answer_edited',
      'question_answer_key_changed',
      'attempt_regraded',
      'assessment_attempts_regraded',
      'manual_score_changed',
      'import_started',
      'import_draft_created',
      'import_draft_edited',
      'import_published'
    )
  );

-- 2. Original-value columns --------------------------------------------------
-- The first staff edit copies the submitted value into these columns, so the
-- staff review page can show both the original and the current answer without
-- parsing the audit log on every request. The audit log still stores the old
-- and new value for every edit.

alter table public.answers
  add column if not exists original_response jsonb,
  add column if not exists original_file_path text,
  add column if not exists original_marks_awarded numeric(6, 2)
    check (original_marks_awarded is null or original_marks_awarded >= 0),
  add column if not exists staff_edited_at timestamptz,
  add column if not exists staff_edited_by uuid references public.profiles (id)
    on delete set null;

alter table public.questions
  add column if not exists answer_key_updated_at timestamptz,
  add column if not exists answer_key_updated_by uuid references public.profiles (id)
    on delete set null;

comment on column public.answers.original_response is
  'Student response before the first trusted-staff edit. Audit history keeps every value.';
comment on column public.answers.original_file_path is
  'Student file path before the first trusted-staff edit.';
comment on column public.answers.original_marks_awarded is
  'Marks awarded before the first trusted-staff answer edit.';

-- Students must never be able to seed or alter staff-only audit columns. The
-- existing student trigger already rewrites grading fields; extend it with the
-- new columns for INSERT and UPDATE.
create or replace function public.protect_answer_integrity()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt_id uuid;
  v_expires_at timestamptz;
  v_last_heartbeat_at timestamptz;
  v_started_at timestamptz;
  v_strict boolean;
  v_allow_resume boolean;
  v_heartbeat_timeout integer;
begin
  if public.is_privileged() or (select auth.uid()) is null then
    return new;
  end if;

  v_attempt_id := case when tg_op = 'UPDATE' then old.attempt_id else new.attempt_id end;

  select a.expires_at,
         a.last_heartbeat_at,
         a.started_at,
         asm.strict_exam_mode,
         asm.allow_resume_after_connection_loss,
         asm.heartbeat_timeout_seconds
  into v_expires_at,
       v_last_heartbeat_at,
       v_started_at,
       v_strict,
       v_allow_resume,
       v_heartbeat_timeout
  from public.attempts a
  join public.assessments asm on asm.id = a.assessment_id
  where a.id = v_attempt_id
    and a.student_id = (select auth.uid())
    and a.status = 'in_progress';

  if v_expires_at is null then
    raise exception 'attempt_not_writable';
  end if;

  if now() > v_expires_at then
    raise exception 'attempt_expired';
  end if;

  if v_strict
     and not v_allow_resume
     and coalesce(v_last_heartbeat_at, v_started_at)
       < now() - make_interval(secs => v_heartbeat_timeout) then
    raise exception 'attempt_stale';
  end if;

  if new.file_path is not null
     and new.file_path not like ((select auth.uid())::text || '/' || v_attempt_id::text || '/%') then
    raise exception 'invalid_file_path';
  end if;

  if tg_op = 'INSERT' then
    new.attempt_id := v_attempt_id;
    new.marks_awarded := null;
    new.is_correct := null;
    new.feedback_en := null;
    new.feedback_ar := null;
    new.graded_by := null;
    new.graded_at := null;
    new.original_response := null;
    new.original_file_path := null;
    new.original_marks_awarded := null;
    new.staff_edited_at := null;
    new.staff_edited_by := null;
    return new;
  end if;

  new.attempt_id := old.attempt_id;
  new.question_id := old.question_id;
  new.marks_awarded := old.marks_awarded;
  new.is_correct := old.is_correct;
  new.feedback_en := old.feedback_en;
  new.feedback_ar := old.feedback_ar;
  new.graded_by := old.graded_by;
  new.graded_at := old.graded_at;
  new.original_response := old.original_response;
  new.original_file_path := old.original_file_path;
  new.original_marks_awarded := old.original_marks_awarded;
  new.staff_edited_at := old.staff_edited_at;
  new.staff_edited_by := old.staff_edited_by;

  return new;
end;
$$;

comment on function public.protect_answer_integrity() is
  'Student answer rules, including strict-exam staleness and staff-only audit columns.';

-- 3. Pure automatic grading in SQL ------------------------------------------
-- One authority for marks after an answer edit or regrade. TypeScript keeps the
-- same rules for submission-time grading; this function is used inside the
-- trusted RPCs so an edit and its rescore happen in one transaction.

create or replace function public.answer_text_normalize(
  p_value text,
  p_case_sensitive boolean default false
)
returns text
language sql
immutable
set search_path = public
as $$
  select case
    when coalesce(p_case_sensitive, false) then
      btrim(regexp_replace(coalesce(p_value, ''), '[[:space:]]+', ' ', 'g'))
    else
      lower(btrim(regexp_replace(coalesce(p_value, ''), '[[:space:]]+', ' ', 'g')))
  end;
$$;

create or replace function public.grade_answer_automatically(
  p_question_id uuid,
  p_response jsonb,
  p_file_path text default null
)
returns table (
  is_correct boolean,
  marks_awarded numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_question public.questions%rowtype;
  v_selected text;
  v_text text;
  v_pairs jsonb;
  v_expected text;
  v_correct boolean;
  v_case_sensitive boolean;
  v_pair public.matching_pairs%rowtype;
  v_pair_count integer;
begin
  select * into v_question
  from public.questions
  where id = p_question_id;

  if not found or v_question.grading_method <> 'automatic' then
    return query select null::boolean, null::numeric;
    return;
  end if;

  if p_response is null or jsonb_typeof(p_response) <> 'object' then
    p_response := '{}'::jsonb;
  end if;

  if v_question.type = 'multiple_choice' then
    v_selected := p_response ->> 'selectedOptionId';

    if v_selected is null or v_selected = '' then
      return query select null::boolean, null::numeric;
      return;
    end if;

    select exists (
      select 1
      from public.question_options o
      where o.question_id = v_question.id
        and o.id::text = v_selected
        and o.is_correct = true
    )
    into v_correct;

    return query
      select v_correct, case when v_correct then v_question.marks else 0 end;
    return;
  end if;

  if v_question.type = 'true_false' then
    if coalesce(jsonb_typeof(p_response -> 'value'), 'missing') <> 'boolean'
       or v_question.correct_answer is null
       or coalesce(jsonb_typeof(v_question.correct_answer -> 'value'), 'missing') <> 'boolean' then
      return query select null::boolean, null::numeric;
      return;
    end if;

    v_correct := (p_response ->> 'value')::boolean
      = (v_question.correct_answer ->> 'value')::boolean;

    return query
      select v_correct, case when v_correct then v_question.marks else 0 end;
    return;
  end if;

  if v_question.type = 'matching' then
    select count(*)::integer into v_pair_count
    from public.matching_pairs
    where question_id = v_question.id;

    if v_pair_count = 0 then
      return query select null::boolean, null::numeric;
      return;
    end if;

    v_pairs := p_response -> 'pairs';

    if v_pairs is null or jsonb_typeof(v_pairs) <> 'object' then
      v_pairs := '{}'::jsonb;
    end if;

    v_correct := true;

    for v_pair in
      select * from public.matching_pairs where question_id = v_question.id
    loop
      v_expected := v_pair.right_key::text;

      if v_question.correct_answer is not null
         and jsonb_typeof(v_question.correct_answer -> 'pairs') = 'object'
         and (v_question.correct_answer -> 'pairs') ? v_pair.id::text then
        v_expected := v_question.correct_answer -> 'pairs' ->> v_pair.id::text;
      end if;

      if coalesce(v_pairs ->> v_pair.id::text, '') <> coalesce(v_expected, '') then
        v_correct := false;
      end if;
    end loop;

    return query
      select v_correct, case when v_correct then v_question.marks else 0 end;
    return;
  end if;

  if v_question.type in ('short_answer', 'rewrite', 'find_the_mistake') then
    v_text := p_response ->> 'text';

    if v_text is null or btrim(v_text) = ''
       or v_question.correct_answer is null
       or coalesce(jsonb_typeof(v_question.correct_answer -> 'accepted'), 'missing') <> 'array' then
      return query select null::boolean, null::numeric;
      return;
    end if;

    v_case_sensitive := coalesce(
      (v_question.correct_answer ->> 'caseSensitive')::boolean,
      false
    );

    select exists (
      select 1
      from jsonb_array_elements_text(v_question.correct_answer -> 'accepted') as accepted(value)
      where public.answer_text_normalize(accepted.value, v_case_sensitive)
        = public.answer_text_normalize(v_text, v_case_sensitive)
    )
    into v_correct;

    return query
      select v_correct, case when v_correct then v_question.marks else 0 end;
    return;
  end if;

  return query select null::boolean, null::numeric;
end;
$$;

comment on function public.grade_answer_automatically(uuid, jsonb, text) is
  'Automatic marks for one question and response. Keys and options are read inside the database.';

-- 4. Attempt totals ----------------------------------------------------------
-- Recomputes score, percentage and review status from the stored answers. It
-- never touches the timer, submission reason or attempt ownership.

create or replace function public.recalculate_attempt_totals(
  p_attempt_id uuid,
  p_actor uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.attempts%rowtype;
  v_assessment public.assessments%rowtype;
  v_score numeric(7, 2);
  v_max_score numeric(7, 2);
  v_pending boolean;
  v_has_manual boolean;
  v_status public.attempt_status;
  v_review public.manual_review_status;
begin
  select * into v_attempt
  from public.attempts
  where id = p_attempt_id
  for update;

  if not found then
    raise exception 'attempt_not_found';
  end if;

  select * into v_assessment
  from public.assessments
  where id = v_attempt.assessment_id;

  select coalesce(sum(q.marks), 0)::numeric(7, 2)
  into v_max_score
  from public.questions q
  join public.assessment_sections s on s.id = q.section_id
  where s.assessment_id = v_attempt.assessment_id;

  if v_max_score <= 0 then
    raise exception 'assessment_has_no_marks';
  end if;

  select coalesce(sum(a.marks_awarded), 0)::numeric(7, 2)
  into v_score
  from public.answers a
  where a.attempt_id = p_attempt_id;

  select exists (
    select 1
    from public.questions q
    join public.assessment_sections s on s.id = q.section_id
    where s.assessment_id = v_attempt.assessment_id
      and (q.grading_method = 'manual' or v_assessment.grading_mode = 'manual')
  )
  into v_has_manual;

  select exists (
    select 1
    from public.questions q
    join public.assessment_sections s on s.id = q.section_id
    where s.assessment_id = v_attempt.assessment_id
      and (q.grading_method = 'manual' or v_assessment.grading_mode = 'manual')
      and exists (
        select 1
        from public.answers a
        where a.attempt_id = p_attempt_id
          and a.question_id = q.id
      )
      and not exists (
        select 1
        from public.answers a
        where a.attempt_id = p_attempt_id
          and a.question_id = q.id
          and a.marks_awarded is not null
      )
  )
  into v_pending;

  v_status := case when v_pending then 'grading' else 'graded' end;
  v_review := case
    when v_pending then 'pending'
    when v_has_manual then 'completed'
    else 'not_required'
  end;

  update public.attempts
  set status = v_status,
      manual_review_status = v_review,
      score = v_score,
      max_score = v_max_score,
      percentage = round((v_score / v_max_score) * 100, 2),
      graded_at = case when v_pending then null else now() end,
      graded_by = case when v_pending then null else p_actor end
  where id = p_attempt_id;

  return jsonb_build_object(
    'attempt_id', p_attempt_id,
    'status', v_status,
    'manual_review_status', v_review,
    'score', v_score,
    'max_score', v_max_score,
    'percentage', round((v_score / v_max_score) * 100, 2),
    'pending_review', v_pending
  );
end;
$$;

-- 5. Regrade one attempt (internal) -----------------------------------------
-- Automatic questions are rescored from the stored keys and answers. Manual
-- marks are left exactly as they are, so a regrade never silently changes a
-- teacher's manual grade.

create or replace function public.regrade_attempt_internal(
  p_attempt_id uuid,
  p_actor uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.attempts%rowtype;
  v_assessment public.assessments%rowtype;
  v_answer record;
  v_correct boolean;
  v_marks numeric(6, 2);
begin
  select * into v_attempt
  from public.attempts
  where id = p_attempt_id
  for update;

  if not found then
    raise exception 'attempt_not_found';
  end if;

  if v_attempt.status not in ('submitted', 'grading', 'graded') then
    raise exception 'attempt_not_submitted';
  end if;

  select * into v_assessment
  from public.assessments
  where id = v_attempt.assessment_id;

  if v_assessment.grading_mode <> 'manual' then
    for v_answer in
      select a.id, a.question_id, a.response, a.file_path
      from public.answers a
      join public.questions q on q.id = a.question_id
      join public.assessment_sections s on s.id = q.section_id
      where a.attempt_id = p_attempt_id
        and s.assessment_id = v_attempt.assessment_id
        and q.grading_method = 'automatic'
    loop
      select g.is_correct, g.marks_awarded
      into v_correct, v_marks
      from public.grade_answer_automatically(
        v_answer.question_id,
        v_answer.response,
        v_answer.file_path
      ) as g;

      if v_correct is not null then
        update public.answers
        set marks_awarded = v_marks,
            is_correct = v_correct,
            graded_by = p_actor,
            graded_at = now()
        where id = v_answer.id;
      end if;
    end loop;
  end if;

  return public.recalculate_attempt_totals(p_attempt_id, p_actor);
end;
$$;

-- 6. Staff review payload ----------------------------------------------------
-- The single staff-visible read path. It returns answer keys, evidence of key
-- changes, edit history and every answer for a completed attempt, and records
-- that the answers were viewed. Students are rejected by the teacher check.

create or replace function public.staff_attempt_review_payload(p_attempt_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_attempt public.attempts%rowtype;
  v_assessment public.assessments%rowtype;
  v_student public.profiles%rowtype;
begin
  if not public.is_teacher() then
    raise exception 'not_authorized';
  end if;

  select * into v_attempt
  from public.attempts
  where id = p_attempt_id;

  if not found then
    raise exception 'attempt_not_found';
  end if;

  select * into v_assessment
  from public.assessments
  where id = v_attempt.assessment_id;

  select * into v_student
  from public.profiles
  where id = v_attempt.student_id;

  insert into public.assessment_admin_events (
    assessment_id,
    actor_id,
    action,
    detail
  )
  values (
    v_attempt.assessment_id,
    v_uid,
    'attempt_answer_viewed',
    jsonb_build_object(
      'attempt_id', v_attempt.id,
      'student_id', v_attempt.student_id
    )
  );

  return jsonb_build_object(
    'attempt', jsonb_build_object(
      'id', v_attempt.id,
      'assessment_id', v_attempt.assessment_id,
      'student_id', v_attempt.student_id,
      'attempt_number', v_attempt.attempt_number,
      'status', v_attempt.status,
      'started_at', v_attempt.started_at,
      'expires_at', v_attempt.expires_at,
      'submitted_at', v_attempt.submitted_at,
      'submission_reason', v_attempt.submission_reason,
      'score', v_attempt.score,
      'max_score', v_attempt.max_score,
      'percentage', v_attempt.percentage,
      'manual_review_status', v_attempt.manual_review_status,
      'graded_at', v_attempt.graded_at,
      'graded_by', v_attempt.graded_by
    ),
    'assessment', jsonb_build_object(
      'id', v_assessment.id,
      'title_en', v_assessment.title_en,
      'title_ar', v_assessment.title_ar,
      'type', v_assessment.type,
      'grading_mode', v_assessment.grading_mode,
      'results_visibility', v_assessment.results_visibility,
      'strict_exam_mode', v_assessment.strict_exam_mode
    ),
    'student', jsonb_build_object(
      'id', v_student.id,
      'full_name_en', v_student.full_name_en,
      'full_name_ar', v_student.full_name_ar,
      'student_number', v_student.student_number
    ),
    'sections', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'id', s.id,
            'kind', s.kind,
            'title_en', s.title_en,
            'instructions_en', s.instructions_en,
            'passage_en', s.passage_en,
            'dialogue_lines', s.dialogue_lines,
            'position', s.position,
            'questions', coalesce(
              (
                select jsonb_agg(
                  jsonb_build_object(
                    'id', q.id,
                    'type', q.type,
                    'prompt_en', q.prompt_en,
                    'help_text_en', q.help_text_en,
                    'topic_en', q.topic_en,
                    'min_words', q.min_words,
                    'max_words', q.max_words,
                    'rubric_en', q.rubric_en,
                    'marks', q.marks,
                    'position', q.position,
                    'grading_method', q.grading_method,
                    'correct_answer', q.correct_answer,
                    'answer_key_updated_at', q.answer_key_updated_at,
                    'answer_key_updated_by', q.answer_key_updated_by,
                    'options', coalesce(
                      (
                        select jsonb_agg(
                          jsonb_build_object(
                            'id', o.id,
                            'label', o.label,
                            'text_en', o.text_en,
                            'is_correct', o.is_correct,
                            'position', o.position
                          )
                          order by o.position
                        )
                        from public.question_options o
                        where o.question_id = q.id
                      ),
                      '[]'::jsonb
                    ),
                    'pairs', coalesce(
                      (
                        select jsonb_agg(
                          jsonb_build_object(
                            'id', mp.id,
                            'left_text_en', mp.left_text_en,
                            'right_text_en', mp.right_text_en,
                            'right_key', mp.right_key,
                            'position', mp.position
                          )
                          order by mp.position
                        )
                        from public.matching_pairs mp
                        where mp.question_id = q.id
                      ),
                      '[]'::jsonb
                    ),
                    'answer', case
                      when a.id is null then null
                      else jsonb_build_object(
                        'id', a.id,
                        'response', a.response,
                        'file_path', a.file_path,
                        'marks_awarded', a.marks_awarded,
                        'is_correct', a.is_correct,
                        'feedback_en', a.feedback_en,
                        'feedback_ar', a.feedback_ar,
                        'graded_by', a.graded_by,
                        'graded_at', a.graded_at,
                        'original_response', a.original_response,
                        'original_file_path', a.original_file_path,
                        'original_marks_awarded', a.original_marks_awarded,
                        'staff_edited_at', a.staff_edited_at,
                        'staff_edited_by', a.staff_edited_by
                      )
                    end
                  )
                  order by q.position
                )
                from public.questions q
                left join public.answers a
                  on a.question_id = q.id
                 and a.attempt_id = v_attempt.id
                where q.section_id = s.id
              ),
              '[]'::jsonb
            )
          )
          order by s.position
        )
        from public.assessment_sections s
        where s.assessment_id = v_attempt.assessment_id
      ),
      '[]'::jsonb
    ),
    'history', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'id', e.id,
            'action', e.action,
            'actor_id', e.actor_id,
            'actor_name', (
              select p.full_name_en from public.profiles p where p.id = e.actor_id
            ),
            'detail', e.detail,
            'created_at', e.created_at
          )
          order by e.created_at desc
        )
        from (
          select *
          from public.assessment_admin_events e
          where e.assessment_id = v_attempt.assessment_id
            and (
              e.detail ->> 'attempt_id' = v_attempt.id::text
              or e.action = 'question_answer_key_changed'
            )
          order by e.created_at desc
          limit 200
        ) e
      ),
      '[]'::jsonb
    )
  );
end;
$$;

-- 7. Edit a submitted answer -------------------------------------------------
-- The response is validated against the question's own options, left items and
-- right keys. Question ids from another assessment and arbitrary paths are
-- rejected. Automatic marks are recalculated; manual marks are never touched.

create or replace function public.staff_edit_answer(
  p_attempt_id uuid,
  p_question_id uuid,
  p_response jsonb default '{}'::jsonb,
  p_file_path text default null,
  p_clear_file boolean default false,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_attempt public.attempts%rowtype;
  v_assessment public.assessments%rowtype;
  v_question public.questions%rowtype;
  v_answer public.answers%rowtype;
  v_has_answer boolean := false;
  v_response jsonb := '{}'::jsonb;
  v_file_path text;
  v_old_response jsonb := '{}'::jsonb;
  v_old_file_path text;
  v_old_marks numeric(6, 2);
  v_selected text;
  v_pairs jsonb;
  v_clean_pairs jsonb := '{}'::jsonb;
  v_text text;
  v_pair_key text;
  v_pair_value text;
  v_correct boolean;
  v_marks numeric(6, 2);
  v_totals jsonb;
begin
  if not public.is_teacher() then
    raise exception 'not_authorized';
  end if;

  if length(coalesce(p_reason, '')) > 500 then
    raise exception 'reason_invalid';
  end if;

  select * into v_attempt
  from public.attempts
  where id = p_attempt_id
  for update;

  if not found then
    raise exception 'attempt_not_found';
  end if;

  if v_attempt.status not in ('submitted', 'grading', 'graded') then
    raise exception 'attempt_not_submitted';
  end if;

  select q.* into v_question
  from public.questions q
  join public.assessment_sections s on s.id = q.section_id
  where q.id = p_question_id
    and s.assessment_id = v_attempt.assessment_id;

  if not found then
    raise exception 'question_not_in_attempt';
  end if;

  select * into v_assessment
  from public.assessments
  where id = v_attempt.assessment_id;

  if p_response is null then
    p_response := '{}'::jsonb;
  end if;

  if jsonb_typeof(p_response) <> 'object' then
    raise exception 'invalid_answer_response';
  end if;

  if v_question.type = 'multiple_choice' then
    v_selected := p_response ->> 'selectedOptionId';

    if v_selected is not null and v_selected <> '' then
      if not exists (
        select 1
        from public.question_options o
        where o.question_id = v_question.id
          and o.id::text = v_selected
      ) then
        raise exception 'invalid_answer_response';
      end if;

      v_response := jsonb_build_object('selectedOptionId', v_selected);
    end if;
  elsif v_question.type = 'true_false' then
    if jsonb_typeof(p_response -> 'value') = 'boolean' then
      v_response := jsonb_build_object('value', p_response -> 'value');
    elsif p_response ? 'value' then
      raise exception 'invalid_answer_response';
    end if;
  elsif v_question.type = 'matching' then
    v_pairs := p_response -> 'pairs';

    if v_pairs is not null and jsonb_typeof(v_pairs) <> 'object' then
      raise exception 'invalid_answer_response';
    end if;

    if v_pairs is not null then
      for v_pair_key, v_pair_value in
        select * from jsonb_each_text(v_pairs)
      loop
        if not exists (
          select 1
          from public.matching_pairs mp
          where mp.question_id = v_question.id
            and mp.id::text = v_pair_key
        ) then
          raise exception 'invalid_answer_response';
        end if;

        if not exists (
          select 1
          from public.matching_pairs mp
          where mp.question_id = v_question.id
            and mp.right_key::text = v_pair_value
        ) then
          raise exception 'invalid_answer_response';
        end if;

        v_clean_pairs := v_clean_pairs
          || jsonb_build_object(v_pair_key, v_pair_value);
      end loop;
    end if;

    if v_clean_pairs <> '{}'::jsonb then
      v_response := jsonb_build_object('pairs', v_clean_pairs);
    end if;
  elsif v_question.type in (
    'short_answer', 'essay', 'paragraph', 'rewrite', 'find_the_mistake'
  ) then
    v_text := p_response ->> 'text';

    if v_text is not null and btrim(v_text) <> '' then
      if length(v_text) > 20000 then
        raise exception 'answer_too_long';
      end if;

      v_response := jsonb_build_object('text', v_text);
    elsif p_response ? 'text' and v_text is not null then
      v_response := '{}'::jsonb;
    end if;
  elsif v_question.type = 'file_upload' then
    v_response := '{}'::jsonb;
  else
    raise exception 'invalid_answer_response';
  end if;

  if v_question.type = 'file_upload' then
    if coalesce(p_clear_file, false) then
      v_file_path := null;
    elsif p_file_path is not null and btrim(p_file_path) <> '' then
      if p_file_path not like (
        v_attempt.student_id::text || '/' || v_attempt.id::text || '/%'
      )
         or p_file_path like '%..%'
         or position(chr(92) in p_file_path) > 0
         or substring(
              p_file_path
              from length(
                v_attempt.student_id::text || '/' || v_attempt.id::text || '/'
              ) + 1
            ) !~ '^[A-Za-z0-9][A-Za-z0-9._-]*$' then
        raise exception 'invalid_file_path';
      end if;

      v_file_path := p_file_path;
    end if;
  else
    v_file_path := null;
  end if;

  select * into v_answer
  from public.answers
  where attempt_id = p_attempt_id
    and question_id = v_question.id
  for update;

  v_has_answer := found;

  if v_has_answer then
    v_old_response := coalesce(v_answer.response, '{}'::jsonb);
    v_old_file_path := v_answer.file_path;
    v_old_marks := v_answer.marks_awarded;

    if v_question.type = 'file_upload' and not coalesce(p_clear_file, false)
       and (p_file_path is null or btrim(p_file_path) = '') then
      v_file_path := v_answer.file_path;
    end if;
  else
    v_old_response := '{}'::jsonb;
    v_old_file_path := null;
    v_old_marks := null;
  end if;

  if v_has_answer then
    update public.answers
    set response = v_response,
        file_path = v_file_path,
        original_response = case
          when staff_edited_at is null then v_old_response
          else original_response
        end,
        original_file_path = case
          when staff_edited_at is null then v_old_file_path
          else original_file_path
        end,
        original_marks_awarded = case
          when staff_edited_at is null then v_old_marks
          else original_marks_awarded
        end,
        staff_edited_at = now(),
        staff_edited_by = v_uid
    where id = v_answer.id;
  else
    insert into public.answers (
      attempt_id,
      question_id,
      response,
      file_path,
      original_response,
      original_file_path,
      original_marks_awarded,
      staff_edited_at,
      staff_edited_by
    )
    values (
      p_attempt_id,
      v_question.id,
      v_response,
      v_file_path,
      '{}'::jsonb,
      null,
      null,
      now(),
      v_uid
    )
    returning * into v_answer;
  end if;

  if v_assessment.grading_mode <> 'manual'
     and v_question.grading_method = 'automatic' then
    select g.is_correct, g.marks_awarded
    into v_correct, v_marks
    from public.grade_answer_automatically(
      v_question.id,
      v_response,
      v_file_path
    ) as g;

    if v_correct is not null then
      update public.answers
      set marks_awarded = v_marks,
          is_correct = v_correct,
          graded_by = v_uid,
          graded_at = now()
      where id = v_answer.id;
    else
      update public.answers
      set marks_awarded = null,
          is_correct = null,
          graded_by = null,
          graded_at = null
      where id = v_answer.id;
    end if;
  end if;

  v_totals := public.recalculate_attempt_totals(p_attempt_id, v_uid);

  insert into public.assessment_admin_events (
    assessment_id,
    actor_id,
    action,
    detail
  )
  values (
    v_attempt.assessment_id,
    v_uid,
    'attempt_answer_edited',
    jsonb_build_object(
      'attempt_id', v_attempt.id,
      'student_id', v_attempt.student_id,
      'question_id', v_question.id,
      'answer_id', v_answer.id,
      'old_response', v_old_response,
      'new_response', v_response,
      'old_file_path', v_old_file_path,
      'new_file_path', v_file_path,
      'old_score', v_old_marks,
      'new_score', (
        select a.marks_awarded from public.answers a where a.id = v_answer.id
      ),
      'reason', nullif(btrim(coalesce(p_reason, '')), '')
    )
  );

  return v_totals || jsonb_build_object(
    'answer_id', v_answer.id,
    'question_id', v_question.id,
    'response', v_response,
    'file_path', v_file_path,
    'marks_awarded', (
      select a.marks_awarded from public.answers a where a.id = v_answer.id
    ),
    'is_correct', (
      select a.is_correct from public.answers a where a.id = v_answer.id
    )
  );
end;
$$;

-- 8. Correct an answer key ---------------------------------------------------
-- The key change is atomic with its audit event and does not regrade anything
-- by itself. The UI must show the affected attempts and ask for confirmation
-- before calling staff_regrade_attempt or staff_regrade_all_attempts.

create or replace function public.staff_update_answer_key(
  p_question_id uuid,
  p_correct_answer jsonb default null,
  p_correct_option_id uuid default null,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_question public.questions%rowtype;
  v_assessment_id uuid;
  v_old_option uuid;
  v_new_key jsonb;
  v_pairs jsonb;
  v_clean_pairs jsonb := '{}'::jsonb;
  v_pair_key text;
  v_pair_value text;
  v_accepted text[] := array[]::text[];
  v_item text;
  v_case_sensitive boolean := false;
  v_affected integer;
  v_completed integer;
  v_old_key jsonb;
begin
  if not public.is_teacher() then
    raise exception 'not_authorized';
  end if;

  if length(coalesce(p_reason, '')) > 500 then
    raise exception 'reason_invalid';
  end if;

  select q.* into v_question
  from public.questions q
  where q.id = p_question_id
  for update;

  if not found then
    raise exception 'question_not_found';
  end if;

  select s.assessment_id into v_assessment_id
  from public.assessment_sections s
  where s.id = v_question.section_id;

  select o.id into v_old_option
  from public.question_options o
  where o.question_id = v_question.id
    and o.is_correct = true
  limit 1;

  v_old_key := v_question.correct_answer;

  -- Matching questions may store their key only on matching_pairs. Capture the
  -- effective old key so the audit row records what the teacher actually
  -- replaced, not just a null override.
  if v_question.type = 'matching'
     and (
       v_old_key is null
       or jsonb_typeof(v_old_key -> 'pairs') <> 'object'
     ) then
    select jsonb_build_object(
      'pairs',
      coalesce(jsonb_object_agg(mp.id::text, mp.right_key::text), '{}'::jsonb)
    )
    into v_old_key
    from public.matching_pairs mp
    where mp.question_id = v_question.id;
  end if;

  if v_question.type = 'multiple_choice' then
    if p_correct_option_id is null or not exists (
      select 1
      from public.question_options o
      where o.question_id = v_question.id
        and o.id = p_correct_option_id
    ) then
      raise exception 'answer_key_invalid';
    end if;

    update public.question_options
    set is_correct = (id = p_correct_option_id)
    where question_id = v_question.id;

    v_new_key := null;
  elsif v_question.type = 'true_false' then
    if p_correct_answer is null
       or coalesce(jsonb_typeof(p_correct_answer -> 'value'), 'missing') <> 'boolean' then
      raise exception 'answer_key_invalid';
    end if;

    v_new_key := jsonb_build_object('value', p_correct_answer -> 'value');
  elsif v_question.type in ('short_answer', 'rewrite', 'find_the_mistake') then
    if p_correct_answer is null
       or coalesce(jsonb_typeof(p_correct_answer -> 'accepted'), 'missing') <> 'array' then
      raise exception 'answer_key_invalid';
    end if;

    for v_item in
      select value
      from jsonb_array_elements_text(p_correct_answer -> 'accepted')
    loop
      if btrim(v_item) <> '' and coalesce(array_length(v_accepted, 1), 0) < 20 then
        v_accepted := array_append(v_accepted, btrim(v_item));
      end if;
    end loop;

    if coalesce(array_length(v_accepted, 1), 0) = 0 then
      raise exception 'answer_key_invalid';
    end if;

    if jsonb_typeof(p_correct_answer -> 'caseSensitive') = 'boolean' then
      v_case_sensitive := (p_correct_answer ->> 'caseSensitive')::boolean;
    end if;

    v_new_key := jsonb_build_object(
      'accepted', to_jsonb(v_accepted),
      'caseSensitive', v_case_sensitive
    );
  elsif v_question.type = 'matching' then
    if p_correct_answer is null
       or coalesce(jsonb_typeof(p_correct_answer -> 'pairs'), 'missing') <> 'object' then
      raise exception 'answer_key_invalid';
    end if;

    v_pairs := p_correct_answer -> 'pairs';

    for v_pair_key, v_pair_value in
      select * from jsonb_each_text(v_pairs)
    loop
      if not exists (
        select 1
        from public.matching_pairs mp
        where mp.question_id = v_question.id
          and mp.id::text = v_pair_key
      ) then
        raise exception 'answer_key_invalid';
      end if;

      if not exists (
        select 1
        from public.matching_pairs mp
        where mp.question_id = v_question.id
          and mp.right_key::text = v_pair_value
      ) then
        raise exception 'answer_key_invalid';
      end if;

      v_clean_pairs := v_clean_pairs
        || jsonb_build_object(v_pair_key, v_pair_value);
    end loop;

    v_new_key := case
      when v_clean_pairs = '{}'::jsonb then null
      else jsonb_build_object('pairs', v_clean_pairs)
    end;
  else
    raise exception 'answer_key_not_supported';
  end if;

  update public.questions
  set correct_answer = v_new_key,
      answer_key_updated_at = now(),
      answer_key_updated_by = v_uid
  where id = v_question.id;

  select count(distinct a.attempt_id)::integer
  into v_affected
  from public.answers a
  join public.attempts at on at.id = a.attempt_id
  where a.question_id = v_question.id
    and at.status in ('submitted', 'grading', 'graded');

  select count(*)::integer
  into v_completed
  from public.attempts at
  where at.assessment_id = v_assessment_id
    and at.status in ('submitted', 'grading', 'graded');

  insert into public.assessment_admin_events (
    assessment_id,
    actor_id,
    action,
    detail
  )
  values (
    v_assessment_id,
    v_uid,
    'question_answer_key_changed',
    jsonb_build_object(
      'question_id', v_question.id,
      'old_key', v_old_key,
      'new_key', v_new_key,
      'old_correct_option_id', v_old_option,
      'new_correct_option_id', p_correct_option_id,
      'affected_attempts', v_affected,
      'reason', nullif(btrim(coalesce(p_reason, '')), '')
    )
  );

  return jsonb_build_object(
    'question_id', v_question.id,
    'assessment_id', v_assessment_id,
    'correct_answer', v_new_key,
    'correct_option_id', p_correct_option_id,
    'affected_attempts', v_affected,
    'completed_attempts', v_completed
  );
end;
$$;

-- 9. Answer-key impact -------------------------------------------------------
-- Shows which completed attempts can be affected before the teacher confirms a
-- regrade. Also returns the answer-key change history for this question.

create or replace function public.staff_answer_key_impact(p_question_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_question public.questions%rowtype;
  v_assessment_id uuid;
begin
  if not public.is_teacher() then
    raise exception 'not_authorized';
  end if;

  select q.* into v_question
  from public.questions q
  where q.id = p_question_id;

  if not found then
    raise exception 'question_not_found';
  end if;

  select s.assessment_id into v_assessment_id
  from public.assessment_sections s
  where s.id = v_question.section_id;

  return jsonb_build_object(
    'question_id', v_question.id,
    'assessment_id', v_assessment_id,
    'completed_attempts', (
      select count(*)::integer
      from public.attempts at
      where at.assessment_id = v_assessment_id
        and at.status in ('submitted', 'grading', 'graded')
    ),
    'affected_attempts', (
      select count(distinct a.attempt_id)::integer
      from public.answers a
      join public.attempts at on at.id = a.attempt_id
      where a.question_id = v_question.id
        and at.status in ('submitted', 'grading', 'graded')
    ),
    'attempts', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'id', at.id,
            'attempt_number', at.attempt_number,
            'student_name', p.full_name_en,
            'submitted_at', at.submitted_at,
            'score', at.score,
            'max_score', at.max_score,
            'has_answer', exists (
              select 1 from public.answers a
              where a.attempt_id = at.id
                and a.question_id = v_question.id
            )
          )
          order by at.submitted_at desc
        )
        from public.attempts at
        join public.profiles p on p.id = at.student_id
        where at.assessment_id = v_assessment_id
          and at.status in ('submitted', 'grading', 'graded')
      ),
      '[]'::jsonb
    ),
    'history', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'id', e.id,
            'action', e.action,
            'actor_id', e.actor_id,
            'actor_name', (
              select p.full_name_en from public.profiles p where p.id = e.actor_id
            ),
            'detail', e.detail,
            'created_at', e.created_at
          )
          order by e.created_at desc
        )
        from (
          select *
          from public.assessment_admin_events e
          where e.assessment_id = v_assessment_id
            and e.action = 'question_answer_key_changed'
            and e.detail ->> 'question_id' = v_question.id::text
          order by e.created_at desc
          limit 20
        ) e
      ),
      '[]'::jsonb
    )
  );
end;
$$;

-- 10. Regrade one attempt ----------------------------------------------------

create or replace function public.staff_regrade_attempt(
  p_attempt_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_attempt public.attempts%rowtype;
  v_old_score numeric(7, 2);
  v_result jsonb;
begin
  if not public.is_teacher() then
    raise exception 'not_authorized';
  end if;

  if length(coalesce(p_reason, '')) > 500 then
    raise exception 'reason_invalid';
  end if;

  select * into v_attempt
  from public.attempts
  where id = p_attempt_id
  for update;

  if not found then
    raise exception 'attempt_not_found';
  end if;

  if v_attempt.status not in ('submitted', 'grading', 'graded') then
    raise exception 'attempt_not_submitted';
  end if;

  v_old_score := v_attempt.score;
  v_result := public.regrade_attempt_internal(p_attempt_id, v_uid);

  insert into public.assessment_admin_events (
    assessment_id,
    actor_id,
    action,
    detail
  )
  values (
    v_attempt.assessment_id,
    v_uid,
    'attempt_regraded',
    jsonb_build_object(
      'attempt_id', v_attempt.id,
      'student_id', v_attempt.student_id,
      'old_score', v_old_score,
      'new_score', (v_result ->> 'score')::numeric,
      'old_max_score', v_attempt.max_score,
      'new_max_score', (v_result ->> 'max_score')::numeric,
      'reason', nullif(btrim(coalesce(p_reason, '')), '')
    )
  );

  return v_result || jsonb_build_object(
    'attempt_id', v_attempt.id,
    'assessment_id', v_attempt.assessment_id
  );
end;
$$;

-- 11. Regrade every completed attempt for one assessment ---------------------
-- Only the selected assessment is touched. Each attempt is locked and rescored
-- in this transaction; repeated calls produce the same scores.

create or replace function public.staff_regrade_all_attempts(
  p_assessment_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_assessment public.assessments%rowtype;
  v_attempt record;
  v_result jsonb;
  v_ids uuid[] := array[]::uuid[];
  v_count integer := 0;
  v_old_score numeric(7, 2);
  v_changes jsonb := '[]'::jsonb;
begin
  if not public.is_teacher() then
    raise exception 'not_authorized';
  end if;

  if length(coalesce(p_reason, '')) > 500 then
    raise exception 'reason_invalid';
  end if;

  select * into v_assessment
  from public.assessments
  where id = p_assessment_id;

  if not found then
    raise exception 'assessment_not_found';
  end if;

  for v_attempt in
    select at.id
    from public.attempts at
    where at.assessment_id = p_assessment_id
      and at.status in ('submitted', 'grading', 'graded')
    order by at.submitted_at nulls last, at.started_at
  loop
    select at.score into v_old_score
    from public.attempts at
    where at.id = v_attempt.id;

    v_result := public.regrade_attempt_internal(v_attempt.id, v_uid);
    v_changes := v_changes || jsonb_build_array(
      jsonb_build_object(
        'attempt_id', v_attempt.id,
        'old_score', v_old_score,
        'new_score', (v_result ->> 'score')::numeric
      )
    );
    v_ids := array_append(v_ids, v_attempt.id);
    v_count := v_count + 1;
  end loop;

  insert into public.assessment_admin_events (
    assessment_id,
    actor_id,
    action,
    detail
  )
  values (
    p_assessment_id,
    v_uid,
    'assessment_attempts_regraded',
    jsonb_build_object(
      'attempt_count', v_count,
      'attempt_ids', to_jsonb(v_ids),
      'changes', v_changes,
      'reason', nullif(btrim(coalesce(p_reason, '')), '')
    )
  );

  return jsonb_build_object(
    'assessment_id', p_assessment_id,
    'attempt_count', v_count,
    'attempt_ids', to_jsonb(v_ids)
  );
end;
$$;

-- 11b. Regrade only the attempts that answered one corrected question --------

create or replace function public.staff_regrade_question_attempts(
  p_question_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_question public.questions%rowtype;
  v_assessment_id uuid;
  v_attempt record;
  v_result jsonb;
  v_ids uuid[] := array[]::uuid[];
  v_count integer := 0;
  v_old_score numeric(7, 2);
  v_changes jsonb := '[]'::jsonb;
begin
  if not public.is_teacher() then
    raise exception 'not_authorized';
  end if;

  if length(coalesce(p_reason, '')) > 500 then
    raise exception 'reason_invalid';
  end if;

  select q.* into v_question
  from public.questions q
  where q.id = p_question_id
  for update;

  if not found then
    raise exception 'question_not_found';
  end if;

  select s.assessment_id into v_assessment_id
  from public.assessment_sections s
  where s.id = v_question.section_id;

  for v_attempt in
    select distinct at.id
    from public.answers a
    join public.attempts at on at.id = a.attempt_id
    where a.question_id = v_question.id
      and at.assessment_id = v_assessment_id
      and at.status in ('submitted', 'grading', 'graded')
    order by at.id
  loop
    select at.score into v_old_score
    from public.attempts at
    where at.id = v_attempt.id;

    v_result := public.regrade_attempt_internal(v_attempt.id, v_uid);
    v_changes := v_changes || jsonb_build_array(
      jsonb_build_object(
        'attempt_id', v_attempt.id,
        'old_score', v_old_score,
        'new_score', (v_result ->> 'score')::numeric
      )
    );
    v_ids := array_append(v_ids, v_attempt.id);
    v_count := v_count + 1;
  end loop;

  insert into public.assessment_admin_events (
    assessment_id,
    actor_id,
    action,
    detail
  )
  values (
    v_assessment_id,
    v_uid,
    'assessment_attempts_regraded',
    jsonb_build_object(
      'question_id', v_question.id,
      'attempt_count', v_count,
      'attempt_ids', to_jsonb(v_ids),
      'changes', v_changes,
      'scope', 'affected_question',
      'reason', nullif(btrim(coalesce(p_reason, '')), '')
    )
  );

  return jsonb_build_object(
    'assessment_id', v_assessment_id,
    'question_id', v_question.id,
    'attempt_count', v_count,
    'attempt_ids', to_jsonb(v_ids)
  );
end;
$$;

-- 12. Permissions ------------------------------------------------------------

revoke all on function public.answer_text_normalize(text, boolean) from public, anon;
revoke all on function public.grade_answer_automatically(uuid, jsonb, text) from public, anon;
revoke all on function public.recalculate_attempt_totals(uuid, uuid) from public, anon;
revoke all on function public.regrade_attempt_internal(uuid, uuid) from public, anon;
revoke all on function public.staff_attempt_review_payload(uuid) from public, anon;
revoke all on function public.staff_edit_answer(uuid, uuid, jsonb, text, boolean, text) from public, anon;
revoke all on function public.staff_update_answer_key(uuid, jsonb, uuid, text) from public, anon;
revoke all on function public.staff_answer_key_impact(uuid) from public, anon;
revoke all on function public.staff_regrade_attempt(uuid, text) from public, anon;
revoke all on function public.staff_regrade_all_attempts(uuid, text) from public, anon;
revoke all on function public.staff_regrade_question_attempts(uuid, text) from public, anon;

grant execute on function public.staff_attempt_review_payload(uuid)
  to authenticated, service_role;
grant execute on function public.staff_edit_answer(uuid, uuid, jsonb, text, boolean, text)
  to authenticated, service_role;
grant execute on function public.staff_update_answer_key(uuid, jsonb, uuid, text)
  to authenticated, service_role;
grant execute on function public.staff_answer_key_impact(uuid)
  to authenticated, service_role;
grant execute on function public.staff_regrade_attempt(uuid, text)
  to authenticated, service_role;
grant execute on function public.staff_regrade_all_attempts(uuid, text)
  to authenticated, service_role;
grant execute on function public.staff_regrade_question_attempts(uuid, text)
  to authenticated, service_role;

comment on function public.staff_attempt_review_payload(uuid) is
  'Staff-only review payload with answer keys and audit history. Records an attempt_answer_viewed event.';
comment on function public.staff_edit_answer(uuid, uuid, jsonb, text, boolean, text) is
  'Staff-only submitted-answer edit with shape validation, automatic rescoring and append-only audit.';
comment on function public.staff_update_answer_key(uuid, jsonb, uuid, text) is
  'Staff-only answer-key correction with shape validation and append-only audit. Does not regrade by itself.';
comment on function public.staff_regrade_attempt(uuid, text) is
  'Staff-only automatic regrade of one completed attempt. Manual marks are preserved.';
comment on function public.staff_regrade_all_attempts(uuid, text) is
  'Staff-only automatic regrade of every completed attempt in the selected assessment. Manual marks are preserved.';
comment on function public.staff_regrade_question_attempts(uuid, text) is
  'Staff-only automatic regrade of completed attempts that answered one corrected question. Manual marks are preserved.';
