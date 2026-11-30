import { describe, expect, it } from "vitest";
import {
  buildStaffAnswerKey,
  describeCorrectAnswer,
  sanitizeStaffAnswerResponse,
  summarizeAuditValue,
  type StaffQuestionShape,
} from "@/lib/assessments/staff-answers";

const question: StaffQuestionShape = {
  id: "44000000-0000-4000-8000-000000000001",
  type: "multiple_choice",
  optionIds: ["option-a", "option-b"],
  leftIds: ["pair-1", "pair-2"],
  rightKeys: ["right-1", "right-2"],
  pairs: [
    { id: "pair-1", rightKey: "right-1" },
    { id: "pair-2", rightKey: "right-2" },
  ],
};

describe("sanitizeStaffAnswerResponse", () => {
  it("accepts only an option that belongs to the question", () => {
    expect(
      sanitizeStaffAnswerResponse(question, { selectedOptionId: "option-b" }),
    ).toEqual({ ok: true, response: { selectedOptionId: "option-b" } });

    expect(
      sanitizeStaffAnswerResponse(question, { selectedOptionId: "other" }),
    ).toEqual({ ok: false, error: "answer_invalid" });

    expect(
      sanitizeStaffAnswerResponse(question, { selectedOptionId: 3 }),
    ).toEqual({ ok: false, error: "answer_invalid" });
  });

  it("keeps true/false typed correctly and rejects strings", () => {
    const tf = { ...question, type: "true_false" as const };

    expect(sanitizeStaffAnswerResponse(tf, { value: false })).toEqual({
      ok: true,
      response: { value: false },
    });
    expect(sanitizeStaffAnswerResponse(tf, { value: "false" })).toEqual({
      ok: false,
      error: "answer_invalid",
    });
  });

  it("validates every matching left item and right key", () => {
    const matching = { ...question, type: "matching" as const };

    expect(
      sanitizeStaffAnswerResponse(matching, {
        pairs: { "pair-1": "right-2", "pair-2": "right-1" },
      }),
    ).toEqual({
      ok: true,
      response: { pairs: { "pair-1": "right-2", "pair-2": "right-1" } },
    });

    expect(
      sanitizeStaffAnswerResponse(matching, {
        pairs: { "pair-1": "right-2", "unknown": "right-1" },
      }),
    ).toEqual({ ok: false, error: "answer_invalid" });

    expect(
      sanitizeStaffAnswerResponse(matching, {
        pairs: { "pair-1": "unknown-right-key" },
      }),
    ).toEqual({ ok: false, error: "answer_invalid" });
  });

  it("accepts text for every written type and enforces the length cap", () => {
    for (const type of [
      "short_answer",
      "essay",
      "paragraph",
      "rewrite",
      "find_the_mistake",
    ] as const) {
      expect(
        sanitizeStaffAnswerResponse({ ...question, type }, { text: "Answer" }),
      ).toEqual({ ok: true, response: { text: "Answer" } });
    }

    expect(
      sanitizeStaffAnswerResponse(
        { ...question, type: "essay" },
        { text: "x".repeat(20_001) },
      ),
    ).toEqual({ ok: false, error: "answer_too_long" });

    expect(
      sanitizeStaffAnswerResponse(
        { ...question, type: "short_answer" },
        { text: 42 },
      ),
    ).toEqual({ ok: false, error: "answer_invalid" });
  });

  it("clears blank answers without inventing values", () => {
    expect(
      sanitizeStaffAnswerResponse(question, { selectedOptionId: "" }),
    ).toEqual({ ok: true, response: {} });
    expect(
      sanitizeStaffAnswerResponse(
        { ...question, type: "short_answer" },
        { text: "   " },
      ),
    ).toEqual({ ok: true, response: {} });
    expect(
      sanitizeStaffAnswerResponse({ ...question, type: "file_upload" }, {
        file_path: "attacker/path",
      }),
    ).toEqual({ ok: true, response: {} });
  });
});

describe("buildStaffAnswerKey", () => {
  it("requires an option id from the question", () => {
    expect(
      buildStaffAnswerKey(question, { correctOptionId: "option-a" }),
    ).toEqual({
      ok: true,
      correctAnswer: null,
      correctOptionId: "option-a",
    });

    expect(
      buildStaffAnswerKey(question, { correctOptionId: "option-x" }),
    ).toEqual({ ok: false, error: "answer_key_invalid" });
  });

  it("builds true/false, accepted text and matching keys", () => {
    expect(
      buildStaffAnswerKey({ ...question, type: "true_false" }, { correctValue: true }),
    ).toEqual({
      ok: true,
      correctAnswer: { value: true },
      correctOptionId: null,
    });

    expect(
      buildStaffAnswerKey({ ...question, type: "short_answer" }, {
        accepted: ["  Light reaction ", "", "Photosynthesis"],
        caseSensitive: true,
      }),
    ).toEqual({
      ok: true,
      correctAnswer: {
        accepted: ["Light reaction", "Photosynthesis"],
        caseSensitive: true,
      },
      correctOptionId: null,
    });

    expect(
      buildStaffAnswerKey({ ...question, type: "matching" }, {
        pairs: { "pair-1": "right-2", "pair-2": "right-1" },
      }),
    ).toEqual({
      ok: true,
      correctAnswer: {
        pairs: { "pair-1": "right-2", "pair-2": "right-1" },
      },
      correctOptionId: null,
    });
  });

  it("rejects empty accepted lists and foreign pair values", () => {
    expect(
      buildStaffAnswerKey({ ...question, type: "short_answer" }, { accepted: ["  "] }),
    ).toEqual({ ok: false, error: "answer_key_invalid" });

    expect(
      buildStaffAnswerKey({ ...question, type: "matching" }, {
        pairs: { "pair-1": "not-a-right-key" },
      }),
    ).toEqual({ ok: false, error: "answer_key_invalid" });

    expect(
      buildStaffAnswerKey({ ...question, type: "matching" }, { pairs: {} }),
    ).toEqual({ ok: false, error: "answer_key_invalid" });
  });

  it("does not support manual-only question types", () => {
    expect(
      buildStaffAnswerKey({ ...question, type: "essay" }, {}),
    ).toEqual({ ok: false, error: "answer_key_not_supported" });
  });
});

describe("describeCorrectAnswer", () => {
  const options = [
    { id: "a", text_en: "Alpha", is_correct: false },
    { id: "b", text_en: "Beta", is_correct: true },
  ];
  const pairs = [
    {
      id: "pair-1",
      left_text_en: "Left one",
      right_text_en: "Right one",
      right_key: "right-1",
    },
  ];

  it("renders each supported key type for staff only", () => {
    expect(
      describeCorrectAnswer({
        type: "multiple_choice",
        correct_answer: null,
        options,
        pairs,
      }),
    ).toEqual(["Beta"]);

    expect(
      describeCorrectAnswer({
        type: "true_false",
        correct_answer: { value: false },
        options,
        pairs,
      }),
    ).toEqual(["False"]);

    expect(
      describeCorrectAnswer({
        type: "short_answer",
        correct_answer: { accepted: ["one", "two"], caseSensitive: true },
        options,
        pairs,
      }),
    ).toEqual(["one / two (case sensitive)"]);

    expect(
      describeCorrectAnswer({
        type: "matching",
        correct_answer: null,
        options,
        pairs,
      }),
    ).toEqual(["Left one → Right one"]);
  });

  it("reports missing keys without throwing", () => {
    expect(
      describeCorrectAnswer({
        type: "multiple_choice",
        correct_answer: null,
        options: [],
        pairs: [],
      }),
    ).toEqual(["No correct option set"]);

    expect(
      describeCorrectAnswer({
        type: "true_false",
        correct_answer: null,
        options: [],
        pairs: [],
      }),
    ).toEqual(["No correct value set"]);

    expect(
      describeCorrectAnswer({
        type: "essay",
        correct_answer: null,
        options: [],
        pairs: [],
      }),
    ).toEqual(["Manually graded question"]);
  });
});

describe("summarizeAuditValue", () => {
  it("truncates long values and handles empty values", () => {
    expect(summarizeAuditValue(null)).toBe("—");
    expect(summarizeAuditValue({ text: "short" })).toContain("short");
    expect(summarizeAuditValue("x".repeat(200))).toHaveLength(158);
  });
});
