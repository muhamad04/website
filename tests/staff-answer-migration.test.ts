import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  join(
    process.cwd(),
    "supabase/migrations/20261130120000_staff_answer_review.sql",
  ),
  "utf8",
);

const permissionsSql = readFileSync(
  join(
    process.cwd(),
    "supabase/migrations/20261130130000_staff_answer_review_permissions.sql",
  ),
  "utf8",
);

function functionBody(name: string): string {
  const start = sql.indexOf(`function public.${name}`);
  const end = sql.indexOf("end;\n$$;", start);

  return start === -1 ? "" : sql.slice(start, end === -1 ? undefined : end);
}

describe("staff answer review migration", () => {
  it("extends the append-only audit actions for every staff change", () => {
    for (const action of [
      "attempt_answer_viewed",
      "attempt_answer_edited",
      "question_answer_key_changed",
      "attempt_regraded",
      "assessment_attempts_regraded",
      "manual_score_changed",
    ]) {
      expect(sql).toContain(`'${action}'`);
    }

    expect(sql).toMatch(
      /drop constraint if exists assessment_admin_events_action_check/i,
    );
    expect(sql).toMatch(
      /add constraint assessment_admin_events_action_check check/i,
    );
    expect(sql).not.toMatch(
      /create policy[^;]*assessment_admin_events[^;]*for (update|delete)/i,
    );
    expect(sql).not.toMatch(/delete from public\.assessment_admin_events/i);
    expect(sql).not.toMatch(/update public\.assessment_admin_events/i);
  });

  it("adds original-value columns without removing submitted data", () => {
    expect(sql).toMatch(
      /add column if not exists original_response jsonb[\s\S]*?add column if not exists original_file_path text[\s\S]*?add column if not exists original_marks_awarded numeric/i,
    );
    expect(sql).toMatch(
      /add column if not exists staff_edited_at timestamptz[\s\S]*?add column if not exists staff_edited_by uuid/i,
    );
    expect(sql).toMatch(
      /add column if not exists answer_key_updated_at timestamptz[\s\S]*?add column if not exists answer_key_updated_by uuid/i,
    );
    expect(sql).not.toMatch(/drop column .*response/i);
    expect(sql).not.toMatch(/drop column .*correct_answer/i);
  });

  it("keeps students unable to tamper with staff-only columns", () => {
    const body = functionBody("protect_answer_integrity");

    for (const column of [
      "original_response",
      "original_file_path",
      "original_marks_awarded",
      "staff_edited_at",
      "staff_edited_by",
    ]) {
      expect(body).toContain(`new.${column} := null`);
      expect(body).toContain(`new.${column} := old.${column}`);
    }

    expect(body).toMatch(/raise exception 'attempt_not_writable'/);
    expect(body).toMatch(/raise exception 'attempt_expired'/);
    expect(body).toMatch(/raise exception 'invalid_file_path'/);
    expect(body).toMatch(/new\.marks_awarded := old\.marks_awarded/);
  });

  it("grades every automatic question type inside the database", () => {
    const body = functionBody("grade_answer_automatically");

    expect(body).toContain("'multiple_choice'");
    expect(body).toContain("'true_false'");
    expect(body).toContain("'matching'");
    expect(body).toContain("'short_answer'");
    expect(body).toContain("'rewrite'");
    expect(body).toContain("'find_the_mistake'");
    expect(body).toContain("o.is_correct = true");
    expect(body).toContain("v_pair.right_key");
    expect(body).toContain("'accepted'");
    expect(body).toContain("caseSensitive");
  });

  it("recalculates totals without touching the timer or ownership", () => {
    const body = functionBody("recalculate_attempt_totals");

    expect(body).toMatch(/sum\(q\.marks\)/i);
    expect(body).toMatch(/sum\(a\.marks_awarded\)/i);
    expect(body).toMatch(/percentage = round\(/i);
    expect(body).toMatch(/manual_review_status = v_review/i);
    expect(body).not.toMatch(/started_at\s*=/i);
    expect(body).not.toMatch(/submission_reason\s*=/i);
    expect(body).not.toMatch(/student_id\s*=/i);
  });

  it("returns staff-only keys, original answers and audit history", () => {
    const body = functionBody("staff_attempt_review_payload");

    expect(body).toMatch(
      /if not public\.is_teacher\(\) then\s+raise exception 'not_authorized'/i,
    );
    expect(body).toContain("'correct_answer', q.correct_answer");
    expect(body).toContain("'is_correct', o.is_correct");
    expect(body).toContain("'right_key', mp.right_key");
    expect(body).toContain("'original_response', a.original_response");
    expect(body).toContain("'history'");
    expect(body).toContain("'attempt_answer_viewed'");
    expect(body).toContain("'attempt_id', v_attempt.id");
  });

  it("validates edited answers against the question and attempt", () => {
    const body = functionBody("staff_edit_answer");

    expect(body).toMatch(
      /if not public\.is_teacher\(\) then\s+raise exception 'not_authorized'/i,
    );
    expect(body).toMatch(
      /where id = p_attempt_id\s+for update/i,
    );
    expect(body).toContain("'attempt_not_submitted'");
    expect(body).toMatch(
      /join public\.assessment_sections s on s\.id = q\.section_id\s+where q\.id = p_question_id\s+and s\.assessment_id = v_attempt\.assessment_id/i,
    );
    expect(body).toMatch(/raise exception 'question_not_in_attempt'/);
    expect(body).toContain("o.question_id = v_question.id");
    expect(body).toContain("mp.question_id = v_question.id");
    expect(body).toContain("v_pair_key");
    expect(body).toContain("v_pair_value");
    expect(body).toContain("o.id::text = v_selected");
    expect(body).toMatch(
      /v_attempt\.student_id::text \|\| '\/' \|\| v_attempt\.id::text \|\| '\/%'/,
    );
    expect(body).toMatch(/raise exception 'invalid_file_path'/);
    expect(body).toContain("'attempt_answer_edited'");
    expect(body).toContain("'old_response'");
    expect(body).toContain("'new_response'");
    expect(body).toContain("'old_score'");
    expect(body).toContain("'new_score'");
  });

  it("recalculates only automatic marks after an edit", () => {
    const body = functionBody("staff_edit_answer");

    expect(body).toMatch(
      /v_assessment\.grading_mode <> 'manual'[\s\S]*?v_question\.grading_method = 'automatic'/i,
    );
    expect(body).not.toMatch(/v_question\.grading_method = 'manual'[\s\S]*?set marks_awarded/i);
  });

  it("corrects an answer key without regrading by itself", () => {
    const body = functionBody("staff_update_answer_key");

    expect(body).toMatch(
      /if not public\.is_teacher\(\) then\s+raise exception 'not_authorized'/i,
    );
    expect(body).toContain("'multiple_choice'");
    expect(body).toContain("'true_false'");
    expect(body).toContain("'matching'");
    expect(body).toContain("'short_answer'");
    expect(body).toContain("'answer_key_invalid'");
    expect(body).toContain("'question_answer_key_changed'");
    expect(body).toContain("'old_key'");
    expect(body).toContain("'new_key'");
    expect(body).toContain("'old_correct_option_id'");
    expect(body).toContain("'new_correct_option_id'");
    expect(body).not.toContain("regrade_attempt_internal");
    expect(body).not.toContain("recalculate_attempt_totals");
  });

  it("preserves manual marks and feedback when regrading", () => {
    const body = functionBody("regrade_attempt_internal");

    expect(body).toMatch(/q\.grading_method = 'automatic'/i);
    expect(body).toMatch(
      /update public\.answers\s+set marks_awarded = v_marks,\s+is_correct = v_correct,\s+graded_by = p_actor,\s+graded_at = now\(\)/i,
    );
    expect(body).not.toMatch(/feedback_en\s*=/i);
    expect(body).not.toMatch(/feedback_ar\s*=/i);
    expect(body).not.toMatch(/grading_method = 'manual'/i);
    // Regrading recomputes a value; it must never increment an old mark, so
    // repeated regrades are idempotent.
    expect(body).not.toMatch(/marks_awarded\s*=\s*marks_awarded\s*\+/i);
    expect(body).toMatch(/set marks_awarded = v_marks/i);
  });

  it("does not change student-facing visibility or include keys in student data", () => {
    expect(sql).not.toMatch(/create or replace function public\.student_attempt_result/i);
    expect(sql).not.toMatch(/create or replace function public\.student_attempt_payload/i);
    expect(sql).not.toMatch(/create or replace function public\.get_student_assessment_payload/i);
  });

  it("scopes a full regrade to one assessment and audits the count", () => {
    const body = functionBody("staff_regrade_all_attempts");

    expect(body).toMatch(
      /where at\.assessment_id = p_assessment_id\s+and at\.status in \('submitted', 'grading', 'graded'\)/i,
    );
    expect(body).toContain("'assessment_attempts_regraded'");
    expect(body).toContain("'attempt_count', v_count");
    expect(body).toContain("'attempt_ids', to_jsonb(v_ids)");
    expect(body).toMatch(
      /if not public\.is_teacher\(\) then\s+raise exception 'not_authorized'/i,
    );
  });

  it("regrades only attempts that answered the corrected question", () => {
    const body = functionBody("staff_regrade_question_attempts");

    expect(body).toMatch(
      /if not public\.is_teacher\(\) then\s+raise exception 'not_authorized'/i,
    );
    expect(body).toMatch(
      /where a\.question_id = v_question\.id\s+and at\.assessment_id = v_assessment_id/i,
    );
    expect(body).toContain("'scope', 'affected_question'");
    expect(body).toContain("'attempt_count', v_count");
    expect(body).toContain("'attempt_ids', to_jsonb(v_ids)");
    expect(body).not.toContain("p_assessment_id");
  });

  it("captures the effective old matching key before replacing it", () => {
    const body = functionBody("staff_update_answer_key");

    expect(body).toContain("v_old_key := v_question.correct_answer");
    expect(body).toContain("jsonb_object_agg(mp.id::text, mp.right_key::text)");
    expect(body).toContain("'old_key', v_old_key");
  });

  it("records old and new scores for every bulk regrade", () => {
    for (const name of [
      "staff_regrade_all_attempts",
      "staff_regrade_question_attempts",
    ]) {
      const body = functionBody(name);

      expect(body).toContain("'old_score', v_old_score");
      expect(body).toContain("'new_score', (v_result ->> 'score')::numeric");
      expect(body).toContain("'changes', v_changes");
    }
  });

  it("rejects traversal and unsafe replacement file names", () => {
    const body = functionBody("staff_edit_answer");

    expect(body).toContain("p_file_path like '%..%'");
    expect(body).toContain("position(chr(92) in p_file_path) > 0");
    expect(body).toContain("'^[A-Za-z0-9][A-Za-z0-9._-]*$'");
  });

  it("accepts the first accepted answer when the accepted array is empty", () => {
    const body = functionBody("staff_update_answer_key");

    expect(body).toContain(
      "coalesce(array_length(v_accepted, 1), 0) < 20",
    );
    expect(body).not.toContain("and array_length(v_accepted, 1) < 20");
  });

  it("rejects oversized audit reasons inside the database", () => {
    for (const name of [
      "staff_edit_answer",
      "staff_update_answer_key",
      "staff_regrade_attempt",
      "staff_regrade_all_attempts",
      "staff_regrade_question_attempts",
    ]) {
      expect(functionBody(name)).toContain("raise exception 'reason_invalid'");
    }
  });

  it("limits execution to authenticated staff and the service role", () => {
    for (const name of [
      "staff_attempt_review_payload",
      "staff_edit_answer",
      "staff_update_answer_key",
      "staff_answer_key_impact",
      "staff_regrade_attempt",
      "staff_regrade_all_attempts",
      "staff_regrade_question_attempts",
    ]) {
      expect(sql).toMatch(
        new RegExp(`grant execute on function public\\.${name}\\([^)]*\\)\\s+to authenticated, service_role`, "i"),
      );
    }

    expect(sql).toMatch(
      /revoke all on function public\.staff_edit_answer\([^)]*\) from public, anon/i,
    );
    expect(sql).toMatch(
      /revoke all on function public\.staff_regrade_all_attempts\([^)]*\) from public, anon/i,
    );
  });

  it("closes internal grading helpers to every client role", () => {
    for (const name of [
      "answer_text_normalize",
      "grade_answer_automatically",
      "recalculate_attempt_totals",
      "regrade_attempt_internal",
    ]) {
      expect(permissionsSql).toMatch(
        new RegExp(
          `revoke all on function public\\.${name}\\([^)]*\\)\\s+from public, anon, authenticated`,
          "i",
        ),
      );
    }
  });
});
