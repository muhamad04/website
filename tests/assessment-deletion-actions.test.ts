import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssessmentCleanupResult } from "@/lib/domain/types";

const IDS = {
  assessment: "44000000-0000-4000-8000-000000000001",
  otherAssessment: "44000000-0000-4000-8000-000000000099",
};

const state = vi.hoisted(() => ({
  actor: { id: "33000000-0000-4000-8000-000000000011", role: "teacher" } as {
    id: string;
    role: string;
  } | null,
  existing: null as { id: string; title_en: string; type: string } | null,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  rpcResult: {
    data: { deleted: true } as unknown,
    error: null as { message: string } | null,
  },
  cleanup: {
    found: true,
    removed: 0,
    pending: 0,
    failed: 0,
    complete: true,
  } as AssessmentCleanupResult,
  cleanupCalls: [] as string[],
}));

vi.mock("next/cache", () => ({
  revalidatePath: () => undefined,
}));

vi.mock("next/server", () => ({
  after: () => undefined,
}));

vi.mock("@/lib/auth/dal", () => ({
  requireTeacher: async () => {
    if (!state.actor) {
      throw new Error("redirect:/login");
    }

    return { id: state.actor.id, role: state.actor.role };
  },
}));

vi.mock("@/lib/data/assessments", () => ({
  getTeacherAssessmentById: async () => state.existing,
  getAssessmentDetail: async () => null,
}));

vi.mock("@/lib/data/resources", () => ({
  gradeExists: async () => true,
}));

vi.mock("@/lib/reporting/sync", () => ({
  requestAttemptSync: async () => undefined,
}));

vi.mock("@/lib/assessments/deletion", () => ({
  processAssessmentDeletionCleanup: async (assessmentId: string) => {
    state.cleanupCalls.push(assessmentId);
    return state.cleanup;
  },
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ name, args });
      return state.rpcResult;
    },
  }),
}));

import {
  deleteAssessmentAction,
  retryAssessmentCleanupAction,
} from "@/app/(app)/teacher/assessments/actions";

const EXISTING = {
  id: IDS.assessment,
  title_en: "Algebra final",
  type: "exam",
};

beforeEach(() => {
  state.actor = {
    id: "33000000-0000-4000-8000-000000000011",
    role: "teacher",
  };
  state.existing = { ...EXISTING };
  state.rpcCalls = [];
  state.rpcResult = { data: { deleted: true }, error: null };
  state.cleanup = {
    found: true,
    removed: 0,
    pending: 0,
    failed: 0,
    complete: true,
  };
  state.cleanupCalls = [];
});

describe("deleteAssessmentAction", () => {
  it("rejects a mismatched title before touching the database", async () => {
    const result = await deleteAssessmentAction({
      assessment_id: IDS.assessment,
      confirmation: "algebra final",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("confirmation_mismatch");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("deletes only the selected assessment through the scoped RPC", async () => {
    const result = await deleteAssessmentAction({
      assessment_id: IDS.assessment,
      confirmation: "Algebra final",
    });

    expect(result.ok).toBe(true);
    expect(result.deleted).toBe(true);
    expect(state.rpcCalls).toEqual([
      {
        name: "delete_assessment_hard",
        args: {
          p_assessment_id: IDS.assessment,
          p_confirm_title: "Algebra final",
        },
      },
    ]);
    expect(state.cleanupCalls).toEqual([IDS.assessment]);
  });

  it("strips client-supplied paths and counts instead of trusting them", async () => {
    await deleteAssessmentAction({
      assessment_id: IDS.assessment,
      confirmation: "Algebra final",
      file_paths: ["someone-else/attempt/secret.pdf"],
      counts: { attempts: 0 },
      table: "profiles",
    });

    expect(state.rpcCalls).toHaveLength(1);
    expect(state.rpcCalls[0].args).toEqual({
      p_assessment_id: IDS.assessment,
      p_confirm_title: "Algebra final",
    });
  });

  it("reports incomplete file cleanup after a successful database delete", async () => {
    state.cleanup = {
      found: true,
      removed: 2,
      pending: 1,
      failed: 0,
      complete: false,
    };

    const result = await deleteAssessmentAction({
      assessment_id: IDS.assessment,
      confirmation: "Algebra final",
    });

    expect(result.ok).toBe(true);
    expect(result.deleted).toBe(true);
    expect(result.cleanup).toEqual({
      removed: 2,
      pending: 1,
      failed: 0,
      complete: false,
    });
  });

  it("maps a server-side authorization failure to forbidden", async () => {
    state.rpcResult = {
      data: null,
      error: { message: "not_authorized" },
    };

    const result = await deleteAssessmentAction({
      assessment_id: IDS.assessment,
      confirmation: "Algebra final",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("forbidden");
  });

  it("returns not-found for an unknown assessment with no cleanup queue", async () => {
    state.existing = null;
    state.cleanup = {
      found: false,
      removed: 0,
      pending: 0,
      failed: 0,
      complete: true,
    };

    const result = await deleteAssessmentAction({
      assessment_id: IDS.otherAssessment,
      confirmation: "Anything",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("not_found");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("reports an unreadable cleanup queue instead of a false not-found", async () => {
    state.existing = null;
    state.cleanup = {
      found: false,
      removed: 0,
      pending: 0,
      failed: 0,
      complete: false,
    };

    const result = await deleteAssessmentAction({
      assessment_id: IDS.assessment,
      confirmation: "Algebra final",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("cleanup_incomplete");
    expect(result.cleanup?.complete).toBe(false);
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("makes repeated deletion idempotent and retries its cleanup queue", async () => {
    state.existing = null;
    state.cleanup = {
      found: true,
      removed: 1,
      pending: 0,
      failed: 0,
      complete: true,
    };

    const result = await deleteAssessmentAction({
      assessment_id: IDS.assessment,
      confirmation: "Algebra final",
    });

    expect(result.ok).toBe(true);
    expect(result.deleted).toBe(true);
    expect(result.alreadyDeleted).toBe(true);
    expect(state.cleanupCalls).toEqual([IDS.assessment]);
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("does not allow a student session to reach the RPC", async () => {
    state.actor = null;

    await expect(
      deleteAssessmentAction({
        assessment_id: IDS.assessment,
        confirmation: "Algebra final",
      }),
    ).rejects.toThrow("redirect:/login");

    expect(state.rpcCalls).toHaveLength(0);
  });
});

describe("retryAssessmentCleanupAction", () => {
  it("processes only the requested assessment's cleanup queue", async () => {
    const result = await retryAssessmentCleanupAction({
      assessment_id: IDS.assessment,
    });

    expect(result.ok).toBe(true);
    expect(state.cleanupCalls).toEqual([IDS.assessment]);
  });

  it("returns a clear incomplete-cleanup error when files remain", async () => {
    state.cleanup = {
      found: true,
      removed: 0,
      pending: 2,
      failed: 2,
      complete: false,
    };

    const result = await retryAssessmentCleanupAction({
      assessment_id: IDS.assessment,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("cleanup_incomplete");
    expect(result.cleanup).toEqual({
      removed: 0,
      pending: 2,
      failed: 2,
      complete: false,
    });
  });

  it("requires a staff session", async () => {
    state.actor = null;

    await expect(
      retryAssessmentCleanupAction({ assessment_id: IDS.assessment }),
    ).rejects.toThrow("redirect:/login");

    expect(state.cleanupCalls).toHaveLength(0);
  });
});
