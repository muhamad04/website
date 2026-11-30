import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaffQuestionShape } from "@/lib/assessments/staff-answers";

const IDS = {
  assessment: "22000000-0000-4000-8000-000000000001",
  otherAssessment: "22000000-0000-4000-8000-000000000099",
  attempt: "66000000-0000-4000-8000-000000000001",
  student: "33000000-0000-4000-8000-000000000011",
  question: "44000000-0000-4000-8000-000000000001",
  section: "55000000-0000-4000-8000-000000000001",
};

const state = vi.hoisted(() => ({
  actor: { id: "33000000-0000-4000-8000-000000000011", role: "teacher" } as {
    id: string;
    role: string;
  } | null,
  attempt: null as {
    id: string;
    assessment_id: string;
    student_id: string;
    status: string;
  } | null,
  assessment: null as { id: string } | null,
  question: null as (StaffQuestionShape & { assessmentId: string }) | null,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  rpcResult: {
    data: {} as unknown,
    error: null as { message: string } | null,
  },
  uploads: [] as unknown[],
  syncCalls: [] as string[],
  uploadResult: { ok: true, path: "student/attempt/file.pdf" } as
    | { ok: true; path: string }
    | { ok: false; error: string },
  removals: [] as string[],
}));

vi.mock("next/cache", () => ({
  revalidatePath: () => undefined,
}));

vi.mock("next/server", () => ({
  after: (callback: () => unknown) => {
    void callback();
  },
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
  getStaffQuestionForEdit: async () => state.question,
  getAssessmentDetail: async () => null,
  getTeacherAssessmentById: async () => null,
}));

vi.mock("@/lib/data/resources", () => ({
  gradeExists: async () => true,
}));

vi.mock("@/lib/reporting/sync", () => ({
  requestAttemptSync: async (attemptId: string) => {
    state.syncCalls.push(attemptId);
  },
}));

vi.mock("@/lib/assessments/storage", () => ({
  uploadStaffReplacementFile: async (input: unknown) => {
    state.uploads.push(input);
    return state.uploadResult;
  },
  removeSubmissionObject: async (path: string) => {
    state.removals.push(path);
  },
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    from(table: string) {
      const builder = {
        select: () => builder,
        eq: () => builder,
        maybeSingle: async () => ({
          data: table === "attempts" ? state.attempt : state.assessment,
          error: null,
        }),
      };

      return builder;
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ name, args });
      return state.rpcResult;
    },
  }),
}));

import {
  editAttemptAnswerAction,
  regradeAffectedAttemptsAction,
  regradeAllAttemptsAction,
  regradeAttemptAction,
  replaceAttemptAnswerFileAction,
  updateAnswerKeyAction,
} from "@/app/(app)/teacher/assessments/actions";

const OPTION_A = "77000000-0000-4000-8000-000000000001";
const OPTION_B = "77000000-0000-4000-8000-000000000002";
const PAIR_1 = "88000000-0000-4000-8000-000000000001";
const PAIR_2 = "88000000-0000-4000-8000-000000000002";
const RIGHT_1 = "99000000-0000-4000-8000-000000000001";
const RIGHT_2 = "99000000-0000-4000-8000-000000000002";

const questionShape: StaffQuestionShape & { assessmentId: string } = {
  id: IDS.question,
  assessmentId: IDS.assessment,
  type: "multiple_choice",
  optionIds: [OPTION_A, OPTION_B],
  leftIds: [PAIR_1, PAIR_2],
  rightKeys: [RIGHT_1, RIGHT_2],
  pairs: [
    { id: PAIR_1, rightKey: RIGHT_1 },
    { id: PAIR_2, rightKey: RIGHT_2 },
  ],
};

beforeEach(() => {
  state.actor = {
    id: "33000000-0000-4000-8000-000000000011",
    role: "teacher",
  };
  state.attempt = {
    id: IDS.attempt,
    assessment_id: IDS.assessment,
    student_id: IDS.student,
    status: "graded",
  };
  state.assessment = { id: IDS.assessment };
  state.question = { ...questionShape };
  state.rpcCalls = [];
  state.rpcResult = {
    data: {
      attempt_id: IDS.attempt,
      assessment_id: IDS.assessment,
      score: 2,
      max_score: 5,
      percentage: 40,
    },
    error: null,
  };
  state.uploads = [];
  state.syncCalls = [];
  state.uploadResult = { ok: true, path: "student/attempt/file.pdf" };
  state.removals = [];
});

describe("editAttemptAnswerAction", () => {
  it("rejects a question that belongs to another assessment", async () => {
    state.question = {
      ...questionShape,
      assessmentId: IDS.otherAssessment,
    };

    const result = await editAttemptAnswerAction({
      attempt_id: IDS.attempt,
      question_id: IDS.question,
      response: { selectedOptionId: "77000000-0000-4000-8000-000000000099" },
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("answer_invalid");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("rejects an option id that is not part of the question", async () => {
    const result = await editAttemptAnswerAction({
      attempt_id: IDS.attempt,
      question_id: IDS.question,
      response: { selectedOptionId: "option-from-another-question" },
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("answer_invalid");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("edits a submitted MC answer through the scoped RPC", async () => {
    const result = await editAttemptAnswerAction({
      attempt_id: IDS.attempt,
      question_id: IDS.question,
      response: { selectedOptionId: OPTION_B, file_path: "attacker/path" },
      reason: "Typo in the option",
    });

    expect(result.ok).toBe(true);
    expect(state.rpcCalls).toEqual([
      {
        name: "staff_edit_answer",
        args: {
          p_attempt_id: IDS.attempt,
          p_question_id: IDS.question,
          p_response: { selectedOptionId: OPTION_B },
          p_file_path: null,
          p_clear_file: false,
          p_reason: "Typo in the option",
        },
      },
    ]);
    expect(state.syncCalls).toEqual([IDS.attempt]);
  });

  it("rejects edits while the attempt is still in progress", async () => {
    state.attempt = { ...state.attempt!, status: "in_progress" };

    const result = await editAttemptAnswerAction({
      attempt_id: IDS.attempt,
      question_id: IDS.question,
      response: { selectedOptionId: OPTION_A },
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("attempt_not_submitted");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("requires a teacher session", async () => {
    state.actor = null;

    await expect(
      editAttemptAnswerAction({
        attempt_id: IDS.attempt,
        question_id: IDS.question,
        response: { selectedOptionId: OPTION_A },
      }),
    ).rejects.toThrow("redirect:/login");
  });
});

describe("replaceAttemptAnswerFileAction", () => {
  async function form(overrides: Record<string, string | File> = {}) {
    const data = new FormData();
    data.set("attempt_id", IDS.attempt);
    data.set("question_id", IDS.question);

    for (const [key, value] of Object.entries(overrides)) {
      data.set(key, value);
    }

    return data;
  }

  it("requires a file or an explicit removal", async () => {
    state.question = { ...questionShape, type: "file_upload" };

    const result = await replaceAttemptAnswerFileAction(await form());

    expect(result.ok).toBe(false);
    expect(result.error).toBe("file_required");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("rejects file replacement for a non-file question", async () => {
    const file = new File(["data"], "answer.pdf", {
      type: "application/pdf",
    });
    const result = await replaceAttemptAnswerFileAction(
      await form({ file }),
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe("answer_invalid");
    expect(state.uploads).toHaveLength(0);
  });

  it("uploads a verified replacement and passes only the server path", async () => {
    state.question = { ...questionShape, type: "file_upload" };
    const file = new File(["data"], "answer.pdf", {
      type: "application/pdf",
    });
    const result = await replaceAttemptAnswerFileAction(await form({ file }));

    expect(result.ok).toBe(true);
    expect(result.filePath).toBe("student/attempt/file.pdf");
    expect(state.uploads).toHaveLength(1);
    expect(state.rpcCalls[0]).toEqual({
      name: "staff_edit_answer",
      args: {
        p_attempt_id: IDS.attempt,
        p_question_id: IDS.question,
        p_response: {},
        p_file_path: "student/attempt/file.pdf",
        p_clear_file: false,
        p_reason: null,
      },
    });
  });

  it("removes a file without deleting the stored object from the audit trail", async () => {
    state.question = { ...questionShape, type: "file_upload" };
    const result = await replaceAttemptAnswerFileAction(
      await form({ remove: "true" }),
    );

    expect(result.ok).toBe(true);
    expect(state.uploads).toHaveLength(0);
    expect(state.rpcCalls[0].args).toMatchObject({
      p_file_path: null,
      p_clear_file: true,
    });
    expect(state.removals).toHaveLength(0);
  });

  it("rejects disallowed file types before uploading", async () => {
    state.question = { ...questionShape, type: "file_upload" };
    const file = new File(["data"], "answer.exe", {
      type: "application/x-msdownload",
    });
    const result = await replaceAttemptAnswerFileAction(await form({ file }));

    expect(result.ok).toBe(false);
    expect(result.error).toBe("file_type_invalid");
    expect(state.uploads).toHaveLength(0);
  });
});

describe("updateAnswerKeyAction", () => {
  it("validates and saves an MC key", async () => {
    const result = await updateAnswerKeyAction({
      question_id: IDS.question,
      correct_option_id: OPTION_B,
      reason: "Wrong option marked",
    });

    expect(result.ok).toBe(true);
    expect(state.rpcCalls).toEqual([
      {
        name: "staff_update_answer_key",
        args: {
          p_question_id: IDS.question,
          p_correct_answer: null,
          p_correct_option_id: OPTION_B,
          p_reason: "Wrong option marked",
        },
      },
    ]);
  });

  it("rejects a correct option from another question", async () => {
    const result = await updateAnswerKeyAction({
      question_id: IDS.question,
      correct_option_id: "77000000-0000-4000-8000-000000000099",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("answer_key_invalid");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("rejects an unsupported question type before writing", async () => {
    state.question = { ...questionShape, type: "essay" };

    const result = await updateAnswerKeyAction({
      question_id: IDS.question,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("answer_key_not_supported");
    expect(state.rpcCalls).toHaveLength(0);
  });
});

describe("regrade actions", () => {
  it("regrades one attempt through the scoped RPC", async () => {
    const result = await regradeAttemptAction({
      attempt_id: IDS.attempt,
      reason: "Key corrected",
    });

    expect(result.ok).toBe(true);
    expect(state.rpcCalls).toEqual([
      {
        name: "staff_regrade_attempt",
        args: { p_attempt_id: IDS.attempt, p_reason: "Key corrected" },
      },
    ]);
    expect(state.syncCalls).toEqual([IDS.attempt]);
  });

  it("requires explicit confirmation for a full regrade", async () => {
    const result = await regradeAllAttemptsAction({
      assessment_id: IDS.assessment,
      confirmed: false,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("validation_failed");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("regrades only the selected assessment", async () => {
    state.rpcResult = {
      data: {
        assessment_id: IDS.assessment,
        attempt_count: 3,
        attempt_ids: [
          IDS.attempt,
          "66000000-0000-4000-8000-000000000002",
          "66000000-0000-4000-8000-000000000003",
        ],
      },
      error: null,
    };

    const result = await regradeAllAttemptsAction({
      assessment_id: IDS.assessment,
      confirmed: true,
      reason: "Answer key corrected",
    });

    expect(result.ok).toBe(true);
    expect(result.attemptCount).toBe(3);
    expect(state.syncCalls).toEqual([
      IDS.attempt,
      "66000000-0000-4000-8000-000000000002",
      "66000000-0000-4000-8000-000000000003",
    ]);
    expect(state.rpcCalls).toEqual([
      {
        name: "staff_regrade_all_attempts",
        args: {
          p_assessment_id: IDS.assessment,
          p_reason: "Answer key corrected",
        },
      },
    ]);
  });

  it("rejects an assessment that does not exist", async () => {
    state.assessment = null;

    const result = await regradeAllAttemptsAction({
      assessment_id: IDS.assessment,
      confirmed: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("not_found");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("requires explicit confirmation for a key-scoped regrade", async () => {
    const result = await regradeAffectedAttemptsAction({
      question_id: IDS.question,
      confirmed: false,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("validation_failed");
    expect(state.rpcCalls).toHaveLength(0);
  });

  it("regrades only attempts that answered the corrected question", async () => {
    const secondAttempt = "66000000-0000-4000-8000-000000000002";
    state.rpcResult = {
      data: {
        assessment_id: IDS.assessment,
        question_id: IDS.question,
        attempt_count: 2,
        attempt_ids: [IDS.attempt, secondAttempt],
      },
      error: null,
    };

    const result = await regradeAffectedAttemptsAction({
      question_id: IDS.question,
      confirmed: true,
      reason: "Accepted answer corrected",
    });

    expect(result.ok).toBe(true);
    expect(result.attemptCount).toBe(2);
    expect(state.syncCalls).toEqual([IDS.attempt, secondAttempt]);
    expect(state.rpcCalls).toEqual([
      {
        name: "staff_regrade_question_attempts",
        args: {
          p_question_id: IDS.question,
          p_reason: "Accepted answer corrected",
        },
      },
    ]);
  });

  it("rejects a question that does not exist", async () => {
    state.question = null;

    const result = await regradeAffectedAttemptsAction({
      question_id: IDS.question,
      confirmed: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("question_not_found");
    expect(state.rpcCalls).toHaveLength(0);
  });
});
