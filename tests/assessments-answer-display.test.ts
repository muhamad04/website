import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AnswerResponseContent } from "@/components/assessments/answer-response-content";
import {
  describeAnswerResponse,
  type AnswerDisplayOption,
  type AnswerDisplayPair,
} from "@/lib/assessments/answer-display";
import type { QuestionType } from "@/lib/domain/types";

const options = new Map<string, AnswerDisplayOption>([
  ["option-a", { text_en: "The first choice" }],
  ["option-b", { text_en: "The second choice" }],
]);

const pairs = new Map<string, AnswerDisplayPair>([
  [
    "pair-1",
    {
      left_en: "Photosynthesis",
      right_en: "Plants make food",
      right_key: "right-1",
    },
  ],
  [
    "pair-2",
    {
      left_en: "Respiration",
      right_en: "Cells release energy",
      right_key: "right-2",
    },
  ],
]);

function display(
  type: QuestionType,
  response: unknown,
  extra: {
    fileUrl?: string | null;
    options?: Map<string, AnswerDisplayOption>;
    pairs?: Map<string, AnswerDisplayPair>;
  } = {},
) {
  return describeAnswerResponse({ type, response, ...extra });
}

describe("answer display helper", () => {
  it("resolves a multiple-choice option id to its English text", () => {
    expect(display("multiple_choice", { selectedOptionId: "option-b" }, { options }))
      .toEqual({
        hasResponse: true,
        text: "The second choice",
        lines: [],
        fileUrl: null,
      });
  });

  it("displays true/false values as True or False", () => {
    expect(display("true_false", { value: true })).toEqual({
      hasResponse: true,
      text: "True",
      lines: [],
      fileUrl: null,
    });
    expect(display("true_false", { value: false })).toEqual({
      hasResponse: true,
      text: "False",
      lines: [],
      fileUrl: null,
    });
  });

  it.each<[QuestionType, string]>([
    ["rewrite", "She goes to school every day."],
    ["find_the_mistake", "went"],
    ["short_answer", "Photosynthesis"],
    ["essay", "A full essay answer."],
    ["paragraph", "A focused paragraph answer."],
  ])("displays the written %s answer", (type, text) => {
    expect(display(type, { text })).toEqual({
      hasResponse: true,
      text,
      lines: [],
      fileUrl: null,
    });
  });

  it("resolves matching pair ids and right keys to the stored text", () => {
    const result = display(
      "matching",
      { pairs: { "pair-1": "right-2", "pair-2": "right-1" } },
      { pairs },
    );

    expect(result.hasResponse).toBe(true);
    expect(result.text).toBeNull();
    expect(result.lines).toEqual([
      "Photosynthesis → Cells release energy",
      "Respiration → Plants make food",
    ]);
    expect(result.lines.join(" ")).not.toContain("pair-1");
    expect(result.lines.join(" ")).not.toContain("right-2");
  });

  it("preserves the file URL for a file upload", () => {
    const fileUrl = "https://storage.example/submissions/attempt/file.pdf";

    expect(display("file_upload", {}, { fileUrl })).toEqual({
      hasResponse: true,
      text: null,
      lines: [],
      fileUrl,
    });
  });

  it("reports an empty response as unanswered without hard-coding display copy", () => {
    for (const type of [
      "multiple_choice",
      "true_false",
      "matching",
      "short_answer",
      "rewrite",
      "find_the_mistake",
      "essay",
      "paragraph",
      "file_upload",
    ] as QuestionType[]) {
      const result = display(type, {});

      expect(result.hasResponse).toBe(false);
      expect(result.text).toBeNull();
      expect(result.lines).toEqual([]);
      expect(result.fileUrl).toBeNull();
      expect(JSON.stringify(result)).not.toContain("Not answered");
    }
  });

  it("treats an unknown or deleted option id as answered and shows the raw id", () => {
    const result = display(
      "multiple_choice",
      { selectedOptionId: "deleted-option-id" },
      { options },
    );

    expect(result.hasResponse).toBe(true);
    expect(result.text).toBe("deleted-option-id");
    expect(result.text).not.toBe("Not answered");
  });

  it("treats whitespace-only written answers as unanswered", () => {
    expect(display("essay", { text: "   \n  " })).toEqual({
      hasResponse: false,
      text: null,
      lines: [],
      fileUrl: null,
    });
  });

  it("falls back to raw matching ids when a deleted pair cannot be resolved", () => {
    expect(
      display("matching", { pairs: { "deleted-left": "deleted-right" } }),
    ).toEqual({
      hasResponse: true,
      text: null,
      lines: ["deleted-left → deleted-right"],
      fileUrl: null,
    });
  });
});

describe("answer display rendering", () => {
  it("shows Not answered only when the response is empty", () => {
    const emptyMarkup = renderToStaticMarkup(
      createElement(AnswerResponseContent, {
        display: display("multiple_choice", {}),
        emptyLabel: "Not answered",
        fileLabel: "Uploaded file",
      }),
    );
    const answeredMarkup = renderToStaticMarkup(
      createElement(AnswerResponseContent, {
        display: display(
          "multiple_choice",
          { selectedOptionId: "option-a" },
          { options },
        ),
        emptyLabel: "Not answered",
        fileLabel: "Uploaded file",
      }),
    );

    expect(emptyMarkup).toContain("Not answered");
    expect(answeredMarkup).toContain("The first choice");
    expect(answeredMarkup).not.toContain("Not answered");
  });
});
