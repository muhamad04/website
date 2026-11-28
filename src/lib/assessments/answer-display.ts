import type { QuestionType } from "@/lib/domain/types";

/**
 * Pure answer-display helpers. Stored answer payloads differ by question type
 * (option ids, booleans, matching ids, free text), so both the student result
 * page and the teacher grading page use this single translation layer instead
 * of guessing from `response.text` alone.
 */

export type AnswerDisplayOption = {
  text_en: string;
  text_ar?: string | null;
};

export type AnswerDisplayPair = {
  left_en: string;
  left_ar?: string | null;
  right_en: string;
  right_ar?: string | null;
  right_key?: string;
};

export type AnswerDisplay = {
  hasResponse: boolean;
  text: string | null;
  lines: string[];
  fileUrl: string | null;
};

export type AnswerDisplayInput = {
  type: QuestionType;
  response: unknown;
  fileUrl?: string | null;
  options?: ReadonlyMap<string, AnswerDisplayOption>;
  pairs?: ReadonlyMap<string, AnswerDisplayPair>;
};

const WRITTEN_ANSWER_TYPES: ReadonlySet<QuestionType> = new Set([
  "short_answer",
  "rewrite",
  "find_the_mistake",
  "essay",
  "paragraph",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

function readText(response: Record<string, unknown>): string | null {
  const text = response.text;

  return typeof text === "string" && text.trim() !== "" ? text : null;
}

/**
 * Resolves both sides of a matching answer. The lookup may be keyed by pair id
 * or right key; we normalise it so either key resolves to the full pair text.
 */
function resolvePair(
  pairs: ReadonlyMap<string, AnswerDisplayPair> | undefined,
  key: string,
): AnswerDisplayPair | undefined {
  if (!pairs) {
    return undefined;
  }

  const direct = pairs.get(key);

  if (direct) {
    return direct;
  }

  for (const pair of pairs.values()) {
    if (pair.right_key === key) {
      return pair;
    }
  }

  return undefined;
}

function emptyDisplay(): AnswerDisplay {
  return { hasResponse: false, text: null, lines: [], fileUrl: null };
}

export function describeAnswerResponse(
  input: AnswerDisplayInput,
): AnswerDisplay {
  if (input.type === "file_upload") {
    const fileUrl =
      typeof input.fileUrl === "string" && input.fileUrl !== ""
        ? input.fileUrl
        : null;

    return {
      hasResponse: fileUrl !== null,
      text: null,
      lines: [],
      fileUrl,
    };
  }

  const response = asRecord(input.response);

  if (!response) {
    return emptyDisplay();
  }

  if (input.type === "multiple_choice") {
    const selected = response.selectedOptionId;

    if (typeof selected !== "string" || selected === "") {
      return emptyDisplay();
    }

    return {
      hasResponse: true,
      text: input.options?.get(selected)?.text_en ?? selected,
      lines: [],
      fileUrl: null,
    };
  }

  if (input.type === "true_false") {
    const value = response.value;

    if (typeof value !== "boolean") {
      return emptyDisplay();
    }

    return {
      hasResponse: true,
      text: value ? "True" : "False",
      lines: [],
      fileUrl: null,
    };
  }

  if (input.type === "matching") {
    const submitted = asRecord(response.pairs);

    if (!submitted) {
      return emptyDisplay();
    }

    const entries = Object.entries(submitted).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" && entry[1] !== "",
    );

    if (entries.length === 0) {
      return emptyDisplay();
    }

    return {
      hasResponse: true,
      text: null,
      lines: entries.map(([leftId, rightKey]) => {
        const left = resolvePair(input.pairs, leftId);
        const right = resolvePair(input.pairs, rightKey);

        return `${left?.left_en ?? leftId} → ${right?.right_en ?? rightKey}`;
      }),
      fileUrl: null,
    };
  }

  if (WRITTEN_ANSWER_TYPES.has(input.type)) {
    const text = readText(response);

    return {
      hasResponse: text !== null,
      text,
      lines: [],
      fileUrl: null,
    };
  }

  // Unknown question types still fall back to any stored text so a future
  // written-answer type is never misreported as unanswered.
  const text = readText(response);

  return {
    hasResponse: text !== null,
    text,
    lines: [],
    fileUrl: null,
  };
}
