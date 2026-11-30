import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  join(
    process.cwd(),
    "supabase/migrations/20261129120000_assessment_hard_delete.sql",
  ),
  "utf8",
);

describe("assessment hard-delete migration", () => {
  it("adds a service-role-only cleanup queue that survives the assessment row", () => {
    expect(sql).toMatch(
      /create table public\.assessment_deletion_cleanup/i,
    );
    expect(sql).toMatch(
      /assessment_id uuid not null,[\s\S]*?bucket_id text not null[\s\S]*?object_path text not null/i,
    );
    expect(sql).toMatch(
      /alter table public\.assessment_deletion_cleanup enable row level security/i,
    );
    expect(sql).toMatch(
      /revoke all on public\.assessment_deletion_cleanup\s+from public, anon, authenticated/i,
    );
    expect(sql).toMatch(
      /grant select, insert, update, delete\s+on public\.assessment_deletion_cleanup\s+to service_role/i,
    );
  });

  it("keeps the summary teacher-only and server-derived", () => {
    expect(sql).toMatch(
      /create or replace function public\.assessment_deletion_summary\(/i,
    );
    expect(sql).toMatch(
      /if not public\.is_teacher\(\) then\s+raise exception 'not_authorized'/i,
    );
    expect(sql).toContain("'attempts', v_attempts");
    expect(sql).toContain("'answers', v_answers");
    expect(sql).toContain("'submission_files', v_submission_files");
    expect(sql).toContain("'audit_events', v_audit_events");
  });

  it("counts every submission, import source and import answer file separately", () => {
    // A single import row can own two objects: source_path and answer_path.
    // The summary must count both so it matches the cleanup queue.
    expect(sql).toMatch(
      /sum\(\s*\(case when source_path is not null then 1 else 0 end\)\s*\+\s*\(case when answer_path is not null then 1 else 0 end\)\s*\)/i,
    );
    expect(sql).toContain("'import_files', v_import_files");
    expect(sql).toContain(
      "'uploaded_files', v_submission_files + v_import_files",
    );
    expect(sql).not.toMatch(
      /where assessment_id = p_assessment_id\s+and \(source_path is not null or answer_path is not null\)/i,
    );
  });

  it("re-checks staff authorization, the row and the exact title", () => {
    expect(sql).toMatch(
      /create or replace function public\.delete_assessment_hard\(/i,
    );
    expect(sql).toMatch(/security definer/i);
    expect(sql).toMatch(
      /if not public\.is_teacher\(\) then\s+raise exception 'not_authorized'/i,
    );
    expect(sql).toMatch(
      /from public\.assessments\s+where id = p_assessment_id\s+for update/i,
    );
    expect(sql).toMatch(
      /p_confirm_title <> v_assessment\.title_en[\s\S]*?raise exception 'confirmation_mismatch'/i,
    );
  });

  it("captures every referenced storage path before deleting rows", () => {
    expect(sql).toMatch(
      /insert into public\.assessment_deletion_cleanup[\s\S]*?a\.file_path/i,
    );
    expect(sql).toMatch(
      /insert into public\.assessment_deletion_cleanup[\s\S]*?i\.source_path[\s\S]*?i\.answer_path/i,
    );
    expect(sql).toMatch(
      /from storage\.objects o[\s\S]*?join public\.attempts t[\s\S]*?t\.assessment_id = p_assessment_id/i,
    );
    expect(sql).toMatch(
      /from storage\.objects o[\s\S]*?join public\.assessment_imports i[\s\S]*?i\.assessment_id = p_assessment_id/i,
    );
  });

  it("deletes every assessment-owned table in dependency order", () => {
    const deletes = [
      "delete from public.manual_grades",
      "delete from public.answers",
      "delete from public.reporting_admin_events",
      "delete from public.google_sheet_sync_logs",
      "delete from public.attempts",
      "delete from public.question_options",
      "delete from public.matching_pairs",
      "delete from public.questions",
      "delete from public.assessment_sections",
      "delete from public.assessment_admin_events",
      "delete from public.assessment_imports",
      "delete from public.assessments",
    ];

    let previous = -1;

    for (const statement of deletes) {
      const index = sql.toLowerCase().indexOf(statement);

      expect(index, `${statement} should exist`).toBeGreaterThan(-1);
      expect(index, `${statement} should be in dependency order`).toBeGreaterThan(
        previous,
      );
      previous = index;
    }
  });

  it("scopes every delete to the selected assessment or its attempts", () => {
    expect(sql).toMatch(
      /delete from public\.answers a\s+where a\.attempt_id = any\(v_attempt_ids\)\s+or a\.question_id in/i,
    );
    expect(sql).toMatch(
      /delete from public\.attempts\s+where assessment_id = p_assessment_id/i,
    );
    expect(sql).toMatch(
      /delete from public\.questions\s+where section_id in \(\s+select id from public\.assessment_sections\s+where assessment_id = p_assessment_id/i,
    );
    expect(sql).toMatch(
      /delete from public\.assessments\s+where id = p_assessment_id/i,
    );
    expect(sql).toMatch(
      /delete from public\.assessment_admin_events\s+where assessment_id = p_assessment_id/i,
    );
    expect(sql).toMatch(
      /delete from public\.assessment_admin_events[\s\S]*?detail ->> 'import_id'[\s\S]*?where i\.assessment_id = p_assessment_id/i,
    );
    expect(sql).toMatch(
      /delete from public\.assessment_imports\s+where assessment_id = p_assessment_id/i,
    );
  });

  it("removes attempts in every status and questions of every type", () => {
    const attemptsDelete =
      sql.match(/delete from public\.attempts[\s\S]*?;/i)?.[0] ?? "";
    expect(attemptsDelete).toContain("where assessment_id = p_assessment_id");
    expect(attemptsDelete).not.toMatch(/\bstatus\b/i);

    const questionsDelete =
      sql.match(/delete from public\.questions[\s\S]*?;/i)?.[0] ?? "";
    expect(questionsDelete).toContain("where section_id in");
    expect(questionsDelete).not.toMatch(/\btype\b/i);
  });

  it("removes attempt reporting references before the attempts", () => {
    expect(sql).toMatch(
      /delete from public\.reporting_admin_events\s+where attempt_id = any\(v_attempt_ids\)/i,
    );
    expect(sql).toMatch(
      /delete from public\.google_sheet_sync_logs\s+where attempt_id = any\(v_attempt_ids\)/i,
    );
  });

  it("never deletes an assessment without an ID predicate", () => {
    expect(sql).not.toMatch(/delete from public\.assessments\s*;/i);
  });

  it("never deletes unrelated staff, student, grade, class or resource data", () => {
    expect(sql).not.toMatch(/delete from public\.profiles/i);
    expect(sql).not.toMatch(/delete from public\.grades/i);
    expect(sql).not.toMatch(/delete from public\.classes/i);
    expect(sql).not.toMatch(/delete from public\.resources/i);
    expect(sql).not.toMatch(/delete from public\.resource_categories/i);
    expect(sql).not.toMatch(/delete from public\.reporting_settings/i);
    expect(sql).not.toMatch(/delete from public\.login_throttle_events/i);
  });

  it("grants the delete RPC only to authenticated staff and the service role", () => {
    expect(sql).toMatch(
      /revoke all on function public\.delete_assessment_hard\(uuid, text\)\s+from public, anon/i,
    );
    expect(sql).toMatch(
      /grant execute on function public\.delete_assessment_hard\(uuid, text\)\s+to authenticated, service_role/i,
    );
  });
});
