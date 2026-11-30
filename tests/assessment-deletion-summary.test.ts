import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  data: null as unknown,
  error: null as { message: string } | null,
  calls: [] as Array<{ name: string; args: Record<string, unknown> }>,
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.calls.push({ name, args });
      return { data: state.data, error: state.error };
    },
  }),
}));

import { getAssessmentDeletionSummary } from "@/lib/data/assessments";

const ASSESSMENT = "44000000-0000-4000-8000-000000000001";

beforeEach(() => {
  state.data = null;
  state.error = null;
  state.calls = [];
});

describe("getAssessmentDeletionSummary", () => {
  it("maps server-derived snake_case counts", async () => {
    state.data = {
      sections: 2,
      questions: 9,
      attempts: 12,
      answers: 41,
      submission_files: 3,
      imports: 1,
      import_files: 2,
      audit_events: 7,
      uploaded_files: 5,
    };

    const summary = await getAssessmentDeletionSummary(ASSESSMENT);

    expect(state.calls).toEqual([
      {
        name: "assessment_deletion_summary",
        args: { p_assessment_id: ASSESSMENT },
      },
    ]);
    expect(summary).toEqual({
      sections: 2,
      questions: 9,
      attempts: 12,
      answers: 41,
      submissionFiles: 3,
      imports: 1,
      importFiles: 2,
      auditEvents: 7,
      uploadedFiles: 5,
    });
  });

  it("returns null when the assessment is gone", async () => {
    state.data = null;

    await expect(getAssessmentDeletionSummary(ASSESSMENT)).resolves.toBeNull();
  });

  it("returns null instead of trusting malformed counts", async () => {
    state.data = {
      sections: "not-a-number",
      questions: -1,
      attempts: 2,
    };

    const summary = await getAssessmentDeletionSummary(ASSESSMENT);

    expect(summary?.sections).toBe(0);
    expect(summary?.questions).toBe(0);
    expect(summary?.attempts).toBe(2);
  });

  it("returns null on an RPC error", async () => {
    state.error = { message: "not_authorized" };

    await expect(getAssessmentDeletionSummary(ASSESSMENT)).resolves.toBeNull();
  });
});
