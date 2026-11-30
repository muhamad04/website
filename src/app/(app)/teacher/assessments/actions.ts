"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { requireTeacher } from "@/lib/auth/dal";
import {
  getAssessmentDetail,
  getTeacherAssessmentById,
} from "@/lib/data/assessments";
import { gradeExists } from "@/lib/data/resources";
import type { AssessmentAdminAction } from "@/lib/domain/types";
import { createClient } from "@/lib/supabase/server";
import {
  answerKeyForQuestion,
  assessmentIdSchema,
  createAssessmentSchema,
  createQuestionSchema,
  createSectionSchema,
  deleteAssessmentSchema,
  deleteSectionSchema,
  fieldErrorsFrom,
  gradeAttemptSchema,
  isWritingType,
  moveQuestionSchema,
  questionIdSchema,
  reorderQuestionsSchema,
  reorderSectionsSchema,
  setAssessmentPublishedSchema,
  updateAssessmentSchema,
  updateQuestionSchema,
  updateSectionSchema,
  isManualOnlyType,
  type AssessmentActionResult,
  type AssessmentErrorCode,
} from "@/lib/validation/assessments";
import { requestAttemptSync } from "@/lib/reporting/sync";
import { resolveStrictSettings } from "@/lib/assessments/strict";
import { processAssessmentDeletionCleanup } from "@/lib/assessments/deletion";
import type { AssessmentCleanupResult } from "@/lib/domain/types";

/**
 * Assessment authoring actions. Every entry point begins with requireTeacher(),
 * validates with zod and re-reads the owning assessment before writing. The
 * browser never supplies a trusted grade, and answer keys are only written
 * here, never returned.
 */

function fail(
  error: AssessmentErrorCode,
  extra: Partial<AssessmentActionResult> = {},
): AssessmentActionResult {
  return { ok: false, error, ...extra };
}

function revalidateAssessmentSurfaces(assessmentId?: string): void {
  revalidatePath("/teacher/assessments");
  revalidatePath("/teacher");
  revalidatePath("/student/assessments");
  revalidatePath("/student");

  if (assessmentId) {
    revalidatePath(`/teacher/assessments/${assessmentId}`);
    revalidatePath(`/teacher/assessments/${assessmentId}/results`);
    revalidatePath(`/student/assessments/${assessmentId}`);
  }
}

/**
 * Storage cleanup must never turn a committed database deletion into a 500.
 * The queue remains available for the retry action.
 */
async function runAssessmentCleanup(
  assessmentId: string,
): Promise<AssessmentCleanupResult> {
  try {
    return await processAssessmentDeletionCleanup(assessmentId);
  } catch (error) {
    console.error(
      "assessment cleanup failed unexpectedly",
      error instanceof Error ? error.message : "unknown error",
    );
    return {
      found: false,
      removed: 0,
      pending: 0,
      failed: 0,
      complete: false,
    };
  }
}

async function logAssessmentEvent(
  actorId: string,
  assessmentId: string | null,
  action: AssessmentAdminAction,
  detail: Record<string, unknown> = {},
): Promise<void> {
  const supabase = await createClient();
  const { error } = await supabase.from("assessment_admin_events").insert({
    assessment_id: assessmentId,
    actor_id: actorId,
    action,
    detail,
  });

  if (error) {
    // Auditing must not turn a successful authoring action into a failure.
    console.error("assessment event log failed", error.message);
  }
}

function mapWriteError(message: string): AssessmentErrorCode {
  if (message.includes("assessments_attempt_rules_check")) {
    return "retake_invalid";
  }
  if (message.includes("assessments_availability_check")) {
    return "availability_invalid";
  }
  if (message.includes("question_options_label_unique")) {
    return "question_options_invalid";
  }
  if (message.includes("row-level security")) {
    return "forbidden";
  }
  return "unknown";
}

function optionLabel(index: number): string {
  return String.fromCharCode(65 + index);
}

/**
 * Word-count guidance and rubrics only apply to essay/paragraph questions.
 * Other types clear them so a type change cannot leave stale guidance.
 */
function writingFieldsForQuestion(data: {
  type: string;
  topic_en?: string;
  min_words?: number;
  max_words?: number;
  rubric_en?: string;
}): {
  topic_en: string | null;
  min_words: number | null;
  max_words: number | null;
  rubric_en: string | null;
} {
  if (!isWritingType(data.type)) {
    return {
      topic_en: null,
      min_words: null,
      max_words: null,
      rubric_en: null,
    };
  }

  return {
    topic_en: data.topic_en ?? null,
    min_words: data.min_words ?? null,
    max_words: data.max_words ?? null,
    rubric_en: data.rubric_en ?? null,
  };
}

type SectionContentInput = {
  kind: "standard" | "reading_passage" | "dialogue";
  passage_en?: string;
  vocabulary_en?: string;
  source_en?: string;
  dialogue_lines: Array<{ speaker: string; text: string }>;
};

/**
 * Content columns are written only for the matching group kind. A standard
 * section clears them, so switching a group back cannot leave stale passage
 * text attached to unrelated questions. Arabic columns are never touched.
 */
function sectionContentWrite(data: SectionContentInput): {
  kind: SectionContentInput["kind"];
  passage_en: string | null;
  vocabulary_en: string | null;
  source_en: string | null;
  dialogue_lines: Array<{ speaker: string; text: string }>;
} {
  if (data.kind === "reading_passage") {
    return {
      kind: data.kind,
      passage_en: data.passage_en ?? null,
      vocabulary_en: data.vocabulary_en ?? null,
      source_en: data.source_en ?? null,
      dialogue_lines: [],
    };
  }

  if (data.kind === "dialogue") {
    return {
      kind: data.kind,
      passage_en: null,
      vocabulary_en: null,
      source_en: data.source_en ?? null,
      dialogue_lines: data.dialogue_lines.map((line) => ({
        speaker: line.speaker,
        text: line.text,
      })),
    };
  }

  return {
    kind: "standard",
    passage_en: null,
    vocabulary_en: null,
    source_en: null,
    dialogue_lines: [],
  };
}

/* -------------------------------------------------------------------------- */
/* Assessments                                                                */
/* -------------------------------------------------------------------------- */

export async function createAssessmentAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = createAssessmentSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed", {
      fieldErrors: fieldErrorsFrom(parsed.error.issues),
    });
  }

  const data = parsed.data;

  if (!(await gradeExists(data.grade_id))) {
    return fail("grade_not_found", {
      fieldErrors: { grade_id: "grade_not_found" },
    });
  }

  const supabase = await createClient();
  const strictSettings = resolveStrictSettings(data.type, data);
  const { data: created, error } = await supabase
    .from("assessments")
    .insert({
      grade_id: data.grade_id,
      type: data.type,
      title_en: data.title_en,
      // Assessments are authored in English only now, but the legacy column is
      // still NOT NULL. New rows mirror the English title; updates below omit
      // the Arabic column so existing Arabic data is never overwritten.
      title_ar: data.title_en,
      instructions_en: data.instructions_en ?? null,
      time_limit_minutes: data.time_limit_minutes,
      results_visibility: data.results_visibility,
      grading_mode: data.grading_mode,
      allow_retakes: data.allow_retakes,
      max_attempts: data.allow_retakes ? data.max_attempts : 1,
      available_from: data.available_from ?? null,
      available_until: data.available_until ?? null,
      is_published: data.is_published,
      ...strictSettings,
      created_by: staff.id,
    })
    .select("id")
    .single();

  if (error || !created) {
    console.error("assessment insert failed", error?.message ?? "no data");
    return fail(mapWriteError(error?.message ?? ""));
  }

  await logAssessmentEvent(staff.id, created.id, "created", {
    title_en: data.title_en,
    type: data.type,
    grade_id: data.grade_id,
  });
  revalidateAssessmentSurfaces(created.id);

  return { ok: true, assessmentId: created.id };
}

export async function updateAssessmentAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = updateAssessmentSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed", {
      fieldErrors: fieldErrorsFrom(parsed.error.issues),
    });
  }

  const data = parsed.data;
  const existing = await getTeacherAssessmentById(data.assessment_id);

  if (!existing) {
    return fail("not_found");
  }

  if (!(await gradeExists(data.grade_id))) {
    return fail("grade_not_found", {
      fieldErrors: { grade_id: "grade_not_found" },
    });
  }

  const supabase = await createClient();
  const strictSettings = resolveStrictSettings(data.type, data);
  const { error } = await supabase
    .from("assessments")
    .update({
      grade_id: data.grade_id,
      type: data.type,
      title_en: data.title_en,
      instructions_en: data.instructions_en ?? null,
      time_limit_minutes: data.time_limit_minutes,
      results_visibility: data.results_visibility,
      grading_mode: data.grading_mode,
      allow_retakes: data.allow_retakes,
      max_attempts: data.allow_retakes ? data.max_attempts : 1,
      available_from: data.available_from ?? null,
      available_until: data.available_until ?? null,
      is_published: data.is_published,
      ...strictSettings,
    })
    .eq("id", data.assessment_id);

  if (error) {
    console.error("assessment update failed", error.message);
    return fail(mapWriteError(error.message));
  }

  await logAssessmentEvent(staff.id, data.assessment_id, "updated", {
    title_en: data.title_en,
    type: data.type,
  });
  revalidateAssessmentSurfaces(data.assessment_id);

  return { ok: true, assessmentId: data.assessment_id };
}

export async function setAssessmentPublishedAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = setAssessmentPublishedSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed", {
      fieldErrors: fieldErrorsFrom(parsed.error.issues),
    });
  }

  const publish = parsed.data.is_published === "true";
  const existing = await getTeacherAssessmentById(parsed.data.assessment_id);

  if (!existing) {
    return fail("not_found");
  }

  if (publish) {
    const detail = await getAssessmentDetail(existing.id);

    if (!detail || detail.questionCount === 0) {
      return fail("assessment_no_questions");
    }

    if (detail.totalMarks <= 0) {
      return fail("assessment_no_gradable_questions");
    }
  }

  const supabase = await createClient();
  const { error } = await supabase
    .from("assessments")
    .update({ is_published: publish })
    .eq("id", existing.id);

  if (error) {
    console.error("assessment publish failed", error.message);
    return fail(mapWriteError(error.message));
  }

  await logAssessmentEvent(
    staff.id,
    existing.id,
    publish ? "published" : "unpublished",
    { title_en: existing.title_en },
  );

  if (publish) {
    const { data: importMarker } = await supabase
      .from("assessment_admin_events")
      .select("id")
      .eq("assessment_id", existing.id)
      .eq("action", "import_draft_created")
      .limit(1);

    if (importMarker && importMarker.length > 0) {
      await logAssessmentEvent(staff.id, existing.id, "import_published", {
        imported: true,
      });
    }
  }

  revalidateAssessmentSurfaces(existing.id);

  return { ok: true, assessmentId: existing.id };
}

export async function deleteAssessmentAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = deleteAssessmentSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed", {
      fieldErrors: fieldErrorsFrom(parsed.error.issues),
    });
  }

  // Re-read immediately before deletion. The RPC locks the row and re-checks
  // the exact title again, so a stale tab cannot delete a changed assessment.
  const existing = await getTeacherAssessmentById(parsed.data.assessment_id);

  if (!existing) {
    // A repeated request is safe: process any queue rows left by the first
    // request instead of failing noisily.
    const cleanup = await runAssessmentCleanup(parsed.data.assessment_id);

    if (cleanup.found) {
      revalidateAssessmentSurfaces(parsed.data.assessment_id);
      return {
        ok: true,
        assessmentId: parsed.data.assessment_id,
        deleted: true,
        alreadyDeleted: true,
        cleanup: {
          removed: cleanup.removed,
          pending: cleanup.pending,
          failed: cleanup.failed,
          complete: cleanup.complete,
        },
      };
    }

    // The assessment is gone but the cleanup queue could not be read. Report
    // that honestly instead of claiming a clean not-found.
    if (!cleanup.complete) {
      return {
        ok: false,
        error: "cleanup_incomplete",
        assessmentId: parsed.data.assessment_id,
        cleanup: {
          removed: cleanup.removed,
          pending: cleanup.pending,
          failed: cleanup.failed,
          complete: cleanup.complete,
        },
      };
    }

    return fail("not_found");
  }

  if (parsed.data.confirmation.trim() !== existing.title_en.trim()) {
    return fail("confirmation_mismatch");
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("delete_assessment_hard", {
    p_assessment_id: existing.id,
    // Send the database's exact title after the trimmed comparison above. This
    // also handles legacy titles that were stored with surrounding whitespace.
    p_confirm_title: existing.title_en,
  });

  if (error) {
    console.error("assessment hard delete failed", error.message);

    if (error.message.includes("confirmation_mismatch")) {
      return fail("confirmation_mismatch");
    }
    if (error.message.includes("not_authorized")) {
      return fail("forbidden");
    }
    if (error.message.includes("not_found")) {
      return fail("not_found");
    }

    return fail(mapWriteError(error.message));
  }

  const result = data as { deleted?: boolean; reason?: string } | null;

  if (!result?.deleted) {
    if (result?.reason === "not_found") {
      const cleanup = await runAssessmentCleanup(existing.id);
      revalidateAssessmentSurfaces(existing.id);
      return {
        ok: true,
        assessmentId: existing.id,
        deleted: true,
        alreadyDeleted: true,
        cleanup: {
          removed: cleanup.removed,
          pending: cleanup.pending,
          failed: cleanup.failed,
          complete: cleanup.complete,
        },
      };
    }

    return fail("unknown");
  }

  // The database commit is final. Storage cannot join that transaction, so the
  // queue is processed now and any failure is reported instead of pretending
  // the assessment still exists.
  const cleanup = await runAssessmentCleanup(existing.id);

  console.info("assessment permanently deleted", {
    assessmentId: existing.id,
    actorId: staff.id,
  });

  revalidateAssessmentSurfaces(existing.id);

  return {
    ok: true,
    assessmentId: existing.id,
    deleted: true,
    cleanup: {
      removed: cleanup.removed,
      pending: cleanup.pending,
      failed: cleanup.failed,
      complete: cleanup.complete,
    },
  };
}

/**
 * Retries Storage removal for an assessment whose database rows are already
 * gone. It accepts only an assessment ID and can touch only queue rows the
 * delete RPC created for that ID.
 */
export async function retryAssessmentCleanupAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  await requireTeacher();
  const parsed = assessmentIdSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed", {
      fieldErrors: fieldErrorsFrom(parsed.error.issues),
    });
  }

  const cleanup = await runAssessmentCleanup(parsed.data.assessment_id);
  revalidateAssessmentSurfaces(parsed.data.assessment_id);

  if (!cleanup.complete) {
    return {
      ok: false,
      error: "cleanup_incomplete",
      assessmentId: parsed.data.assessment_id,
      cleanup: {
        removed: cleanup.removed,
        pending: cleanup.pending,
        failed: cleanup.failed,
        complete: cleanup.complete,
      },
    };
  }

  return {
    ok: true,
    assessmentId: parsed.data.assessment_id,
    deleted: true,
    alreadyDeleted: true,
    cleanup: {
      removed: cleanup.removed,
      pending: cleanup.pending,
      failed: cleanup.failed,
      complete: true,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Sections                                                                   */
/* -------------------------------------------------------------------------- */

export async function createSectionAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = createSectionSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed", {
      fieldErrors: fieldErrorsFrom(parsed.error.issues),
    });
  }

  const assessment = await getTeacherAssessmentById(parsed.data.assessment_id);

  if (!assessment) {
    return fail("not_found");
  }

  const supabase = await createClient();
  const { data: last } = await supabase
    .from("assessment_sections")
    .select("position")
    .eq("assessment_id", assessment.id)
    .order("position", { ascending: false })
    .limit(1)
    .maybeSingle();

  const position = last ? Number(last.position) + 1 : 0;

  const { data: created, error } = await supabase
    .from("assessment_sections")
    .insert({
      assessment_id: assessment.id,
      title_en: parsed.data.title_en,
      // Legacy NOT NULL column: mirror the English title for new sections.
      // Section updates omit it, preserving any Arabic already stored.
      title_ar: parsed.data.title_en,
      instructions_en: parsed.data.instructions_en ?? null,
      ...sectionContentWrite(parsed.data),
      position,
    })
    .select("id")
    .single();

  if (error || !created) {
    console.error("section insert failed", error?.message ?? "no data");
    return fail(mapWriteError(error?.message ?? ""));
  }

  await logAssessmentEvent(staff.id, assessment.id, "section_created", {
    section_id: created.id,
    title_en: parsed.data.title_en,
    kind: parsed.data.kind,
  });
  revalidateAssessmentSurfaces(assessment.id);

  return { ok: true, assessmentId: assessment.id, sectionId: created.id };
}

export async function updateSectionAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = updateSectionSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed", {
      fieldErrors: fieldErrorsFrom(parsed.error.issues),
    });
  }

  const supabase = await createClient();
  const { data: section } = await supabase
    .from("assessment_sections")
    .select("id, assessment_id")
    .eq("id", parsed.data.section_id)
    .maybeSingle();

  if (!section) {
    return fail("section_not_found");
  }

  const { error } = await supabase
    .from("assessment_sections")
    .update({
      title_en: parsed.data.title_en,
      instructions_en: parsed.data.instructions_en ?? null,
      ...sectionContentWrite(parsed.data),
    })
    .eq("id", section.id);

  if (error) {
    console.error("section update failed", error.message);
    return fail(mapWriteError(error.message));
  }

  await logAssessmentEvent(staff.id, section.assessment_id, "section_updated", {
    section_id: section.id,
    title_en: parsed.data.title_en,
    kind: parsed.data.kind,
  });
  revalidateAssessmentSurfaces(section.assessment_id);

  return { ok: true, assessmentId: section.assessment_id, sectionId: section.id };
}

export async function deleteSectionAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = deleteSectionSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed");
  }

  const supabase = await createClient();
  const { data: section } = await supabase
    .from("assessment_sections")
    .select("id, assessment_id, title_en, kind")
    .eq("id", parsed.data.section_id)
    .maybeSingle();

  if (!section) {
    return fail("section_not_found");
  }

  const { data: questionRows } = await supabase
    .from("questions")
    .select("id")
    .eq("section_id", section.id)
    .order("position", { ascending: true });
  const questionIds = ((questionRows ?? []) as Array<{ id: string }>).map(
    (row) => row.id,
  );

  const moveTo = parsed.data.move_questions_to_section_id ?? null;
  let movedCount = 0;

  if (moveTo) {
    if (moveTo === section.id) {
      return fail("section_has_questions");
    }

    const { data: target } = await supabase
      .from("assessment_sections")
      .select("id, assessment_id")
      .eq("id", moveTo)
      .maybeSingle();

    if (!target || target.assessment_id !== section.assessment_id) {
      return fail("section_not_found");
    }

    const { data: last } = await supabase
      .from("questions")
      .select("position")
      .eq("section_id", target.id)
      .order("position", { ascending: false })
      .limit(1)
      .maybeSingle();

    let nextPosition = last ? Number(last.position) + 1 : 0;

    for (const questionId of questionIds) {
      const { error: moveError } = await supabase
        .from("questions")
        .update({ section_id: target.id, position: nextPosition })
        .eq("id", questionId);

      if (moveError) {
        console.error("section question move failed", moveError.message);
        return fail(mapWriteError(moveError.message));
      }

      nextPosition += 1;
      movedCount += 1;
    }
  } else if (questionIds.length > 0) {
    const { count } = await supabase
      .from("answers")
      .select("id", { count: "exact", head: true })
      .in("question_id", questionIds);

    if ((count ?? 0) > 0) {
      return fail("section_has_answers");
    }
  }

  const { error } = await supabase
    .from("assessment_sections")
    .delete()
    .eq("id", section.id);

  if (error) {
    console.error("section delete failed", error.message);
    return fail(
      error.message.includes("answers") ? "section_has_answers" : mapWriteError(error.message),
    );
  }

  await logAssessmentEvent(staff.id, section.assessment_id, "section_deleted", {
    section_id: section.id,
    title_en: section.title_en,
    kind: section.kind,
    moved_questions: movedCount,
    move_to_section_id: moveTo,
  });
  revalidateAssessmentSurfaces(section.assessment_id);

  return { ok: true, assessmentId: section.assessment_id };
}

export async function reorderSectionsAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = reorderSectionsSchema.safeParse(input);

  if (!parsed.success) {
    return fail("invalid_order");
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("reorder_assessment_sections", {
    p_assessment_id: parsed.data.assessment_id,
    p_section_ids: parsed.data.section_ids,
  });

  if (error) {
    console.error("section reorder failed", error.message);
    return fail("invalid_order");
  }

  await logAssessmentEvent(staff.id, parsed.data.assessment_id, "sections_reordered", {
    section_ids: parsed.data.section_ids,
  });
  revalidateAssessmentSurfaces(parsed.data.assessment_id);

  return { ok: true, assessmentId: parsed.data.assessment_id };
}

/* -------------------------------------------------------------------------- */
/* Questions                                                                  */
/* -------------------------------------------------------------------------- */

async function assertQuestionGradingRules(
  assessmentId: string,
  gradingMethod: "automatic" | "manual",
  type: string,
): Promise<AssessmentErrorCode | null> {
  const detail = await getAssessmentDetail(assessmentId);

  if (!detail) {
    return "not_found";
  }

  if (detail.grading_mode === "automatic" && gradingMethod !== "automatic") {
    return "automatic_grading_not_supported";
  }

  if (detail.grading_mode === "manual" && gradingMethod !== "manual") {
    return "grading_method_requires_manual";
  }

  if (isManualOnlyType(type) && gradingMethod !== "manual") {
    return "grading_method_requires_manual";
  }

  return null;
}

async function insertQuestionChildren(
  supabase: Awaited<ReturnType<typeof createClient>>,
  questionId: string,
  input: {
    type: string;
    options?: Array<{ text_en: string }>;
    correct_index?: number;
    pairs?: Array<{
      left_text_en: string;
      right_text_en: string;
    }>;
  },
): Promise<string | null> {
  if (input.type === "multiple_choice") {
    const rows = (input.options ?? []).map((option, index) => ({
      question_id: questionId,
      label: optionLabel(index),
      text_en: option.text_en,
      is_correct: index === input.correct_index,
      position: index,
    }));

    const { error } = await supabase.from("question_options").insert(rows);
    if (error) return error.message;
  }

  if (input.type === "matching") {
    const rows = (input.pairs ?? []).map((pair, index) => ({
      question_id: questionId,
      left_text_en: pair.left_text_en,
      right_text_en: pair.right_text_en,
      position: index,
    }));

    const { error } = await supabase.from("matching_pairs").insert(rows);
    if (error) return error.message;
  }

  return null;
}

export async function createQuestionAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = createQuestionSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed", {
      fieldErrors: fieldErrorsFrom(parsed.error.issues),
    });
  }

  const data = parsed.data;
  const supabase = await createClient();
  const { data: section } = await supabase
    .from("assessment_sections")
    .select("id, assessment_id")
    .eq("id", data.section_id)
    .maybeSingle();

  if (!section) {
    return fail("section_not_found", {
      fieldErrors: { section_id: "section_not_found" },
    });
  }

  const ruleError = await assertQuestionGradingRules(
    section.assessment_id,
    data.grading_method,
    data.type,
  );

  if (ruleError) {
    return fail(ruleError, { fieldErrors: { grading_method: ruleError } });
  }

  const { data: last } = await supabase
    .from("questions")
    .select("position")
    .eq("section_id", section.id)
    .order("position", { ascending: false })
    .limit(1)
    .maybeSingle();

  const position = last ? Number(last.position) + 1 : 0;

  const { data: created, error } = await supabase
    .from("questions")
    .insert({
      section_id: section.id,
      type: data.type,
      prompt_en: data.prompt_en,
      help_text_en: data.help_text_en ?? null,
      marks: data.marks,
      is_required: data.is_required,
      position,
      correct_answer: answerKeyForQuestion(data),
      grading_method: data.grading_method,
      explanation_en: data.explanation_en ?? null,
      ...writingFieldsForQuestion(data),
    })
    .select("id")
    .single();

  if (error || !created) {
    console.error("question insert failed", error?.message ?? "no data");
    return fail(mapWriteError(error?.message ?? ""));
  }

  const childError = await insertQuestionChildren(supabase, created.id, data);

  if (childError) {
    console.error("question children insert failed", childError);
    await supabase.from("questions").delete().eq("id", created.id);
    return fail(mapWriteError(childError));
  }

  await logAssessmentEvent(staff.id, section.assessment_id, "question_created", {
    question_id: created.id,
    section_id: section.id,
    type: data.type,
  });
  revalidateAssessmentSurfaces(section.assessment_id);

  return {
    ok: true,
    assessmentId: section.assessment_id,
    sectionId: section.id,
    questionId: created.id,
  };
}

export async function updateQuestionAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = updateQuestionSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed", {
      fieldErrors: fieldErrorsFrom(parsed.error.issues),
    });
  }

  const data = parsed.data;
  const supabase = await createClient();
  const { data: question } = await supabase
    .from("questions")
    .select("id, section_id, type, section:assessment_sections!inner ( id, assessment_id )")
    .eq("id", data.question_id)
    .maybeSingle();

  if (!question) {
    return fail("question_not_found");
  }

  const section = question.section as unknown as {
    id: string;
    assessment_id: string;
  } | null;

  if (!section) {
    return fail("section_not_found");
  }

  const { count: answerCount } = await supabase
    .from("answers")
    .select("id", { count: "exact", head: true })
    .eq("question_id", question.id);

  const hasAnswers = (answerCount ?? 0) > 0;

  if (hasAnswers && question.type !== data.type) {
    return fail("question_has_answers");
  }

  const ruleError = await assertQuestionGradingRules(
    section.assessment_id,
    data.grading_method,
    data.type,
  );

  if (ruleError) {
    return fail(ruleError, { fieldErrors: { grading_method: ruleError } });
  }

  const { error } = await supabase
    .from("questions")
    .update({
      type: data.type,
      prompt_en: data.prompt_en,
      help_text_en: data.help_text_en ?? null,
      marks: data.marks,
      is_required: data.is_required,
      correct_answer: answerKeyForQuestion(data),
      grading_method: data.grading_method,
      explanation_en: data.explanation_en ?? null,
      ...writingFieldsForQuestion(data),
    })
    .eq("id", question.id);

  if (error) {
    console.error("question update failed", error.message);
    return fail(mapWriteError(error.message));
  }

  const replacesChoices =
    data.type === "multiple_choice" || data.type === "matching";

  if (!hasAnswers && replacesChoices) {
    await supabase.from("question_options").delete().eq("question_id", question.id);
    await supabase.from("matching_pairs").delete().eq("question_id", question.id);
    const childError = await insertQuestionChildren(
      supabase,
      question.id,
      data,
    );

    if (childError) {
      console.error("question children update failed", childError);
      return fail(mapWriteError(childError));
    }
  }

  await logAssessmentEvent(
    staff.id,
    section.assessment_id,
    "question_updated",
    {
      question_id: question.id,
      section_id: section.id,
      type: data.type,
    },
  );
  revalidateAssessmentSurfaces(section.assessment_id);

  return {
    ok: true,
    assessmentId: section.assessment_id,
    sectionId: section.id,
    questionId: question.id,
  };
}

export async function deleteQuestionAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = questionIdSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed");
  }

  const supabase = await createClient();
  const { data: question } = await supabase
    .from("questions")
    .select("id, section_id, type, section:assessment_sections!inner ( assessment_id )")
    .eq("id", parsed.data.question_id)
    .maybeSingle();

  if (!question) {
    return fail("question_not_found");
  }

  const section = question.section as unknown as { assessment_id: string } | null;

  const { count } = await supabase
    .from("answers")
    .select("id", { count: "exact", head: true })
    .eq("question_id", question.id);

  if ((count ?? 0) > 0) {
    return fail("question_has_answers");
  }

  const { error } = await supabase
    .from("questions")
    .delete()
    .eq("id", question.id);

  if (error) {
    console.error("question delete failed", error.message);
    return fail(
      error.message.includes("answers") ? "question_has_answers" : mapWriteError(error.message),
    );
  }

  await logAssessmentEvent(
    staff.id,
    section?.assessment_id ?? null,
    "question_deleted",
    { question_id: question.id, section_id: question.section_id, type: question.type },
  );
  revalidateAssessmentSurfaces(section?.assessment_id);

  return { ok: true, assessmentId: section?.assessment_id };
}

export async function reorderQuestionsAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = reorderQuestionsSchema.safeParse(input);

  if (!parsed.success) {
    return fail("invalid_order");
  }

  const supabase = await createClient();
  const { data: section } = await supabase
    .from("assessment_sections")
    .select("id, assessment_id")
    .eq("id", parsed.data.section_id)
    .maybeSingle();

  if (!section) {
    return fail("section_not_found");
  }

  const { error } = await supabase.rpc("reorder_section_questions", {
    p_section_id: parsed.data.section_id,
    p_question_ids: parsed.data.question_ids,
  });

  if (error) {
    console.error("question reorder failed", error.message);
    return fail("invalid_order");
  }

  await logAssessmentEvent(
    staff.id,
    section.assessment_id,
    "questions_reordered",
    {
      section_id: section.id,
      question_ids: parsed.data.question_ids,
    },
  );
  revalidateAssessmentSurfaces(section.assessment_id);

  return { ok: true, assessmentId: section.assessment_id, sectionId: section.id };
}

export async function moveQuestionAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = moveQuestionSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed");
  }

  const supabase = await createClient();
  const { data: question } = await supabase
    .from("questions")
    .select(
      "id, section_id, section:assessment_sections!inner ( id, assessment_id )",
    )
    .eq("id", parsed.data.question_id)
    .maybeSingle();

  if (!question) {
    return fail("question_not_found");
  }

  const source = question.section as unknown as {
    id: string;
    assessment_id: string;
  } | null;

  if (!source) {
    return fail("section_not_found");
  }

  if (source.id === parsed.data.section_id) {
    return {
      ok: true,
      assessmentId: source.assessment_id,
      sectionId: source.id,
      questionId: question.id,
    };
  }

  const { data: target } = await supabase
    .from("assessment_sections")
    .select("id, assessment_id")
    .eq("id", parsed.data.section_id)
    .maybeSingle();

  if (!target || target.assessment_id !== source.assessment_id) {
    return fail("section_not_found");
  }

  const { data: last } = await supabase
    .from("questions")
    .select("position")
    .eq("section_id", target.id)
    .order("position", { ascending: false })
    .limit(1)
    .maybeSingle();

  const position = last ? Number(last.position) + 1 : 0;
  const { error } = await supabase
    .from("questions")
    .update({ section_id: target.id, position })
    .eq("id", question.id);

  if (error) {
    console.error("question move failed", error.message);
    return fail(mapWriteError(error.message));
  }

  await logAssessmentEvent(staff.id, source.assessment_id, "question_moved", {
    question_id: question.id,
    from_section_id: source.id,
    to_section_id: target.id,
  });
  revalidateAssessmentSurfaces(source.assessment_id);

  return {
    ok: true,
    assessmentId: source.assessment_id,
    sectionId: target.id,
    questionId: question.id,
  };
}

/* -------------------------------------------------------------------------- */
/* Manual grading                                                             */
/* -------------------------------------------------------------------------- */

export async function gradeAttemptAction(
  input: unknown,
): Promise<AssessmentActionResult> {
  const staff = await requireTeacher();
  const parsed = gradeAttemptSchema.safeParse(input);

  if (!parsed.success) {
    return fail("validation_failed", {
      fieldErrors: fieldErrorsFrom(parsed.error.issues),
    });
  }

  const supabase = await createClient();
  const { data: attempt } = await supabase
    .from("attempts")
    .select("id, assessment_id, status")
    .eq("id", parsed.data.attempt_id)
    .maybeSingle();

  if (!attempt) {
    return fail("attempt_not_found");
  }

  if (attempt.status !== "grading" && attempt.status !== "graded") {
    return fail("attempt_not_submitted");
  }

  const { error } = await supabase.rpc("teacher_grade_attempt", {
    p_attempt_id: parsed.data.attempt_id,
    p_grades: parsed.data.grades.map((grade) => ({
      answer_id: grade.answer_id,
      marks_awarded: grade.marks_awarded,
      feedback_en: grade.feedback_en ?? "",
      feedback_ar: grade.feedback_ar ?? "",
    })),
  });

  if (error) {
    console.error("teacher_grade_attempt failed", error.message);
    if (error.message.includes("invalid_marks")) {
      return fail("question_marks_invalid");
    }
    if (error.message.includes("attempt_not_submitted")) {
      return fail("attempt_not_submitted");
    }
    if (error.message.includes("not_authorized")) {
      return fail("forbidden");
    }
    return fail("unknown");
  }

  await logAssessmentEvent(staff.id, attempt.assessment_id, "attempt_graded", {
    attempt_id: attempt.id,
    answers: parsed.data.grades.length,
  });
  revalidateAssessmentSurfaces(attempt.assessment_id);
  revalidatePath(
    `/teacher/assessments/${attempt.assessment_id}/results/${attempt.id}`,
  );
  revalidatePath(`/student/assessments/${attempt.assessment_id}`);

  try {
    after(() => requestAttemptSync(attempt.id));
  } catch {
    // Outside a request scope; the admin retry action can sync it later.
  }

  return {
    ok: true,
    assessmentId: attempt.assessment_id,
    attemptId: attempt.id,
  };
}
