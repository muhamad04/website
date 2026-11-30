import type { QuestionType } from "@/lib/domain/types";
import type { AssessmentErrorCode } from "@/lib/validation/assessments";

/**
 * Pure validation and display helpers for trusted-staff answer edits and answer
 * key corrections. The database repeats every check; these helpers make the
 * server action fail early and keep the review UI in sync with the grader.
 */

export type StaffQuestionShape = {
  id: string;
  type: QuestionType;
  optionIds: string[];
  leftIds: string[];
  rightKeys: string[];
  pairs: Array<{ id: string; rightKey: string }>;
};

export type StaffAnswerInput = {
  response: unknown;
  filePath?: string | null;
  clearFile?: boolean;
};

export type StaffAnswerSanitizeResult =
  | { ok: true; response: Record<string, unknown> }
  | { ok: false; error: AssessmentErrorCode };

const MAX_TEXT = 20000;

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

/** Validates a staff-supplied response against the question's own identifiers. */
export function sanitizeStaffAnswerResponse(
  question: StaffQuestionShape,
  input: unknown,
): StaffAnswerSanitizeResult {
  const response = asObject(input) ?? {};

  switch (question.type) {
    case "multiple_choice": {
      const selected = response.selectedOptionId;

      if (selected === null || selected === undefined || selected === "") {
        return { ok: true, response: {} };
      }

      if (typeof selected !== "string" || !question.optionIds.includes(selected)) {
        return { ok: false, error: "answer_invalid" };
      }

      return { ok: true, response: { selectedOptionId: selected } };
    }

    case "true_false": {
      const value = response.value;

      if (value === null || value === undefined) {
        return { ok: true, response: {} };
      }

      if (typeof value !== "boolean") {
        return { ok: false, error: "answer_invalid" };
      }

      return { ok: true, response: { value } };
    }

    case "matching": {
      if (response.pairs === null || response.pairs === undefined) {
        return { ok: true, response: {} };
      }

      const pairs = asObject(response.pairs);

      if (!pairs) {
        return { ok: false, error: "answer_invalid" };
      }

      const clean: Record<string, string> = {};

      for (const [leftId, rightKey] of Object.entries(pairs)) {
        if (!question.leftIds.includes(leftId)) {
          return { ok: false, error: "answer_invalid" };
        }

        if (typeof rightKey !== "string" || !question.rightKeys.includes(rightKey)) {
          return { ok: false, error: "answer_invalid" };
        }

        clean[leftId] = rightKey;
      }

      return { ok: true, response: Object.keys(clean).length ? { pairs: clean } : {} };
    }

    case "file_upload":
      return { ok: true, response: {} };

    case "short_answer":
    case "rewrite":
    case "find_the_mistake":
    case "essay":
    case "paragraph": {
      const text = response.text;

      if (
        text === null ||
        text === undefined ||
        (typeof text === "string" && text.trim() === "")
      ) {
        return { ok: true, response: {} };
      }

      if (typeof text !== "string") {
        return { ok: false, error: "answer_invalid" };
      }

      if (text.length > MAX_TEXT) {
        return { ok: false, error: "answer_too_long" };
      }

      return { ok: true, response: { text } };
    }

    default:
      return { ok: false, error: "answer_invalid" };
  }
}

export type StaffCorrectAnswerInput = {
  correctOptionId?: string | null;
  correctValue?: boolean | null;
  accepted?: string[] | null;
  caseSensitive?: boolean;
  pairs?: Record<string, string> | null;
};

export type StaffAnswerKeyResult =
  | {
      ok: true;
      correctAnswer: Record<string, unknown> | null;
      correctOptionId: string | null;
    }
  | { ok: false; error: AssessmentErrorCode };

/**
 * Normalises an answer-key correction. Option ids, left pair ids and right
 * keys must belong to the question; arbitrary values are rejected before the
 * RPC is called.
 */
export function buildStaffAnswerKey(
  question: StaffQuestionShape,
  input: StaffCorrectAnswerInput,
): StaffAnswerKeyResult {
  switch (question.type) {
    case "multiple_choice": {
      if (!input.correctOptionId || !question.optionIds.includes(input.correctOptionId)) {
        return { ok: false, error: "answer_key_invalid" };
      }

      return {
        ok: true,
        correctAnswer: null,
        correctOptionId: input.correctOptionId,
      };
    }

    case "true_false": {
      if (typeof input.correctValue !== "boolean") {
        return { ok: false, error: "answer_key_invalid" };
      }

      return {
        ok: true,
        correctAnswer: { value: input.correctValue },
        correctOptionId: null,
      };
    }

    case "short_answer":
    case "rewrite":
    case "find_the_mistake": {
      const accepted = (input.accepted ?? [])
        .map((value) => value.trim())
        .filter((value) => value !== "");

      if (accepted.length === 0 || accepted.length > 20) {
        return { ok: false, error: "answer_key_invalid" };
      }

      return {
        ok: true,
        correctAnswer: {
          accepted,
          caseSensitive: Boolean(input.caseSensitive),
        },
        correctOptionId: null,
      };
    }

    case "matching": {
      const pairs = input.pairs ?? {};
      const clean: Record<string, string> = {};

      for (const [leftId, rightKey] of Object.entries(pairs)) {
        if (!question.leftIds.includes(leftId)) {
          return { ok: false, error: "answer_key_invalid" };
        }

        if (!question.rightKeys.includes(rightKey)) {
          return { ok: false, error: "answer_key_invalid" };
        }

        clean[leftId] = rightKey;
      }

      if (Object.keys(clean).length === 0) {
        return { ok: false, error: "answer_key_invalid" };
      }

      return {
        ok: true,
        correctAnswer: { pairs: clean },
        correctOptionId: null,
      };
    }

    default:
      return { ok: false, error: "answer_key_not_supported" };
  }
}

function readAccepted(value: unknown): {
  accepted: string[];
  caseSensitive: boolean;
} | null {
  const record = asObject(value);

  if (!record || !Array.isArray(record.accepted)) {
    return null;
  }

  const accepted = record.accepted.filter(
    (item): item is string => typeof item === "string" && item.trim() !== "",
  );

  if (accepted.length === 0) {
    return null;
  }

  return { accepted, caseSensitive: record.caseSensitive === true };
}

export type CorrectAnswerQuestion = {
  type: QuestionType;
  correct_answer: unknown;
  options: Array<{ id: string; text_en: string; is_correct: boolean }>;
  pairs: Array<{
    id: string;
    left_text_en: string;
    right_text_en: string;
    right_key: string;
  }>;
};

/** Staff-only, human-readable correct answer. Never rendered to students. */
export function describeCorrectAnswer(question: CorrectAnswerQuestion): string[] {
  if (question.type === "multiple_choice") {
    const correct = question.options.filter((option) => option.is_correct);

    return correct.length > 0
      ? correct.map((option) => option.text_en)
      : ["No correct option set"];
  }

  if (question.type === "true_false") {
    const value = asObject(question.correct_answer)?.value;

    return typeof value === "boolean"
      ? [value ? "True" : "False"]
      : ["No correct value set"];
  }

  if (question.type === "matching") {
    if (question.pairs.length === 0) {
      return ["No matching pairs set"];
    }

    const expected = asObject(asObject(question.correct_answer)?.pairs) ?? {};

    return question.pairs.map((pair) => {
      const rightKey =
        typeof expected[pair.id] === "string"
          ? (expected[pair.id] as string)
          : pair.right_key;
      const right = question.pairs.find(
        (candidate) => candidate.right_key === rightKey,
      );

      return `${pair.left_text_en} → ${right?.right_text_en ?? "Unmapped"}`;
    });
  }

  if (
    question.type === "short_answer" ||
    question.type === "rewrite" ||
    question.type === "find_the_mistake"
  ) {
    const key = readAccepted(question.correct_answer);

    return key
      ? [
          `${key.accepted.join(" / ")}${
            key.caseSensitive ? " (case sensitive)" : ""
          }`,
        ]
      : ["No accepted answers set"];
  }

  return ["Manually graded question"];
}

/** Returns a compact summary for audit history tables. */
export function summarizeAuditValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "—";
  }

  if (typeof value === "string") {
    return value.length > 160 ? `${value.slice(0, 157)}…` : value;
  }

  try {
    const json = JSON.stringify(value);

    return json.length > 160 ? `${json.slice(0, 157)}…` : json;
  } catch {
    return "—";
  }
}
