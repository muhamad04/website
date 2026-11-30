"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Bi } from "@/components/bilingual";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Label, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import {
  editAttemptAnswerAction,
  regradeAffectedAttemptsAction,
  regradeAllAttemptsAction,
  regradeAttemptAction,
  replaceAttemptAnswerFileAction,
  updateAnswerKeyAction,
} from "@/app/(app)/teacher/assessments/actions";
import {
  assessmentErrorCopy,
  assessmentsUi,
} from "@/lib/i18n/assessments";
import type { AssessmentErrorCode } from "@/lib/validation/assessments";
import type { GradingMethod, QuestionType } from "@/lib/domain/types";

/**
 * Trusted-staff answer and answer-key editors. Every mutation is re-authorised
 * and re-validated on the server; this component only shapes the request and
 * keeps the reviewer on the page.
 */

export type StaffReviewAnswerValue = {
  id: string;
  response: Record<string, unknown>;
  file_path: string | null;
  file_url: string | null;
  marks_awarded: number | null;
  feedback_en: string | null;
  original_response: Record<string, unknown> | null;
  original_file_path: string | null;
  original_file_url: string | null;
  original_marks_awarded: number | null;
  staff_edited_at: string | null;
};

export type StaffReviewQuestionValue = {
  id: string;
  type: QuestionType;
  prompt: string;
  marks: number;
  gradingMethod: GradingMethod;
  correctAnswer: unknown;
  options: Array<{
    id: string;
    label: string;
    text_en: string;
    is_correct: boolean;
  }>;
  pairs: Array<{
    id: string;
    left_text_en: string;
    right_text_en: string;
    right_key: string;
  }>;
  answer: StaffReviewAnswerValue | null;
  keyChanged: boolean;
  impact?: {
    completedAttempts: number;
    affectedAttempts: number;
    attempts: Array<{
      id: string;
      attemptNumber: number;
      studentName: string;
      hasAnswer: boolean;
    }>;
  };
};

const WRITTEN: ReadonlySet<QuestionType> = new Set([
  "short_answer",
  "essay",
  "paragraph",
  "rewrite",
  "find_the_mistake",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function answerText(response: Record<string, unknown> | null | undefined): string {
  const text = response?.text;

  return typeof text === "string" ? text : "";
}

function matchingAnswer(
  response: Record<string, unknown> | null | undefined,
): Record<string, string> {
  const pairs = asRecord(response?.pairs);
  const clean: Record<string, string> = {};

  if (pairs) {
    for (const [leftId, rightKey] of Object.entries(pairs)) {
      if (typeof rightKey === "string") {
        clean[leftId] = rightKey;
      }
    }
  }

  return clean;
}

function currentKeyValue(question: StaffReviewQuestionValue) {
  const key = asRecord(question.correctAnswer);

  if (question.type === "multiple_choice") {
    return {
      optionId: question.options.find((option) => option.is_correct)?.id ?? "",
    };
  }

  if (question.type === "true_false") {
    return {
      value: typeof key?.value === "boolean" ? key.value : null,
    };
  }

  if (
    question.type === "short_answer" ||
    question.type === "rewrite" ||
    question.type === "find_the_mistake"
  ) {
    const accepted = Array.isArray(key?.accepted)
      ? key.accepted.filter((item): item is string => typeof item === "string")
      : [];

    return {
      accepted: accepted.join("\n"),
      caseSensitive: key?.caseSensitive === true,
    };
  }

  if (question.type === "matching") {
    const expected = asRecord(key?.pairs);
    const pairs: Record<string, string> = {};

    for (const pair of question.pairs) {
      const value = expected?.[pair.id];

      pairs[pair.id] = typeof value === "string" ? value : pair.right_key;
    }

    return { pairs };
  }

  return {};
}

function ErrorLine({ error }: { error: AssessmentErrorCode | null }) {
  if (!error) {
    return null;
  }

  return (
    <Alert variant="error">
      <Bi en={assessmentErrorCopy[error].en} ar={assessmentErrorCopy[error].en} />
    </Alert>
  );
}

export function StaffAnswerEditor({
  attemptId,
  question,
}: {
  attemptId: string;
  question: StaffReviewQuestionValue;
}) {
  const router = useRouter();
  const answer = question.answer;
  const [text, setText] = useState(() => answerText(answer?.response));
  const [selectedOption, setSelectedOption] = useState(() => {
    const value = answer?.response?.selectedOptionId;

    return typeof value === "string" ? value : "";
  });
  const [trueFalse, setTrueFalse] = useState(() => {
    const value = answer?.response?.value;

    return typeof value === "boolean" ? String(value) : "";
  });
  const [matching, setMatching] = useState<Record<string, string>>(() =>
    matchingAnswer(answer?.response),
  );
  const [file, setFile] = useState<File | null>(null);
  const [removeFile, setRemoveFile] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<AssessmentErrorCode | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();

  const rightOptions = question.pairs.filter(
    (pair, index, all) =>
      all.findIndex((candidate) => candidate.right_key === pair.right_key) ===
      index,
  );

  const buildResponse = (): Record<string, unknown> => {
    if (question.type === "multiple_choice") {
      return selectedOption ? { selectedOptionId: selectedOption } : {};
    }

    if (question.type === "true_false") {
      return trueFalse === "" ? {} : { value: trueFalse === "true" };
    }

    if (question.type === "matching") {
      const clean = Object.fromEntries(
        Object.entries(matching).filter(([, rightKey]) => rightKey !== ""),
      );

      return Object.keys(clean).length > 0 ? { pairs: clean } : {};
    }

    if (question.type === "file_upload") {
      return {};
    }

    return text.trim() === "" ? {} : { text };
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setSaved(false);

    startTransition(async () => {
      let outcome;

      if (question.type === "file_upload") {
        const formData = new FormData();
        formData.set("attempt_id", attemptId);
        formData.set("question_id", question.id);
        formData.set("reason", reason);

        if (removeFile) {
          formData.set("remove", "true");
          outcome = await replaceAttemptAnswerFileAction(formData);
        } else if (file) {
          formData.set("file", file);
          outcome = await replaceAttemptAnswerFileAction(formData);
        } else {
          setError("file_required");
          return;
        }
      } else {
        outcome = await editAttemptAnswerAction({
          attempt_id: attemptId,
          question_id: question.id,
          response: buildResponse(),
          reason,
        });
      }

      if (!outcome.ok) {
        setError(outcome.error ?? "unknown");
        return;
      }

      setSaved(true);
      setFile(null);
      setRemoveFile(false);
      router.refresh();
    });
  };

  return (
    <form onSubmit={submit} className="mt-3 space-y-3" noValidate>
      <ErrorLine error={error} />
      {saved ? (
        <Alert variant="success">
          <Bi
            en={assessmentsUi.results.answerSaved.en}
            ar={assessmentsUi.results.answerSaved.en}
          />
        </Alert>
      ) : null}

      {question.type === "multiple_choice" ? (
        <Label className="flex-col items-stretch gap-1">
          <Bi
            en={assessmentsUi.results.currentAnswer.en}
            ar={assessmentsUi.results.currentAnswer.en}
          />
          <Select
            value={selectedOption}
            onChange={(event) => setSelectedOption(event.target.value)}
          >
            <option value="">—</option>
            {question.options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}. {option.text_en}
              </option>
            ))}
          </Select>
        </Label>
      ) : null}

      {question.type === "true_false" ? (
        <Label className="flex-col items-stretch gap-1">
          <Bi
            en={assessmentsUi.results.currentAnswer.en}
            ar={assessmentsUi.results.currentAnswer.en}
          />
          <Select
            value={trueFalse}
            onChange={(event) => setTrueFalse(event.target.value)}
          >
            <option value="">—</option>
            <option value="true">{assessmentsUi.results.trueOption.en}</option>
            <option value="false">{assessmentsUi.results.falseOption.en}</option>
          </Select>
        </Label>
      ) : null}

      {question.type === "matching" ? (
        <div className="space-y-2">
          <p className="text-xs font-semibold text-foreground">
            <Bi
              en={assessmentsUi.results.currentAnswer.en}
              ar={assessmentsUi.results.currentAnswer.en}
            />
          </p>
          {question.pairs.map((pair) => (
            <div key={pair.id} className="grid gap-2 sm:grid-cols-2">
              <span className="self-center text-sm text-foreground">
                {pair.left_text_en}
              </span>
              <Select
                value={matching[pair.id] ?? ""}
                onChange={(event) =>
                  setMatching((previous) => ({
                    ...previous,
                    [pair.id]: event.target.value,
                  }))
                }
                aria-label={pair.left_text_en}
              >
                <option value="">—</option>
                {rightOptions.map((right) => (
                  <option key={right.right_key} value={right.right_key}>
                    {right.right_text_en}
                  </option>
                ))}
              </Select>
            </div>
          ))}
        </div>
      ) : null}

      {WRITTEN.has(question.type) ? (
        <Label className="flex-col items-stretch gap-1">
          <Bi
            en={assessmentsUi.results.currentAnswer.en}
            ar={assessmentsUi.results.currentAnswer.en}
          />
          <Textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            className="min-h-28"
          />
        </Label>
      ) : null}

      {question.type === "file_upload" ? (
        <div className="space-y-2">
          <p className="text-xs font-semibold text-foreground">
            <Bi
              en={assessmentsUi.results.fileReplace.en}
              ar={assessmentsUi.results.fileReplace.en}
            />
          </p>
          <Input
            type="file"
            accept="application/pdf,image/jpeg,image/png,image/webp"
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
          {answer?.file_path ? (
            <label className="flex items-center gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={removeFile}
                onChange={(event) => setRemoveFile(event.target.checked)}
              />
              <Bi
                en={assessmentsUi.results.fileRemove.en}
                ar={assessmentsUi.results.fileRemove.en}
              />
            </label>
          ) : null}
        </div>
      ) : null}

      <Label className="flex-col items-stretch gap-1">
        <Bi
          en={assessmentsUi.results.reasonLabel.en}
          ar={assessmentsUi.results.reasonLabel.en}
        />
        <Input
          value={reason}
          maxLength={500}
          onChange={(event) => setReason(event.target.value)}
        />
        <span className="text-xs font-normal text-muted-foreground">
          <Bi
            en={assessmentsUi.results.reasonHint.en}
            ar={assessmentsUi.results.reasonHint.en}
          />
        </span>
      </Label>

      <Button type="submit" size="sm" disabled={pending}>
        <Bi
          en={assessmentsUi.results.saveAnswer.en}
          ar={assessmentsUi.results.saveAnswer.en}
        />
      </Button>
    </form>
  );
}

export function StaffAnswerKeyEditor({
  assessmentId,
  question,
}: {
  assessmentId: string;
  question: StaffReviewQuestionValue;
}) {
  const router = useRouter();
  const initial = currentKeyValue(question);
  const [optionId, setOptionId] = useState(
    "optionId" in initial ? (initial.optionId as string) : "",
  );
  const [value, setValue] = useState(
    "value" in initial && initial.value !== null
      ? String(initial.value)
      : "",
  );
  const [accepted, setAccepted] = useState(
    "accepted" in initial ? (initial.accepted as string) : "",
  );
  const [caseSensitive, setCaseSensitive] = useState(
    "caseSensitive" in initial ? Boolean(initial.caseSensitive) : false,
  );
  const [pairs, setPairs] = useState<Record<string, string>>(
    "pairs" in initial ? (initial.pairs as Record<string, string>) : {},
  );
  const [reason, setReason] = useState("");
  const [error, setError] = useState<AssessmentErrorCode | null>(null);
  const [result, setResult] = useState<{
    affectedAttempts: number;
    completedAttempts: number;
  } | null>(null);
  const [pending, startTransition] = useTransition();

  if (question.type === "essay" || question.type === "paragraph") {
    return null;
  }

  if (question.type === "file_upload") {
    return null;
  }

  const rightOptions = question.pairs.filter(
    (pair, index, all) =>
      all.findIndex((candidate) => candidate.right_key === pair.right_key) ===
      index,
  );

  const regradeAffected =
    result?.affectedAttempts ?? question.impact?.affectedAttempts ?? 0;
  const regradeCompleted =
    result?.completedAttempts ?? question.impact?.completedAttempts ?? 0;
  const showRegradeControls =
    result !== null ||
    (question.keyChanged && regradeCompleted > 0);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setResult(null);

    startTransition(async () => {
      const outcome = await updateAnswerKeyAction({
        question_id: question.id,
        correct_option_id:
          question.type === "multiple_choice" ? optionId : undefined,
        correct_value:
          question.type === "true_false" && value !== ""
            ? value === "true"
            : undefined,
        accepted:
          question.type === "short_answer" ||
          question.type === "rewrite" ||
          question.type === "find_the_mistake"
            ? accepted
                .split("\n")
                .map((line) => line.trim())
                .filter((line) => line !== "")
            : undefined,
        case_sensitive: caseSensitive,
        pairs: question.type === "matching" ? pairs : undefined,
        reason,
      });

      if (!outcome.ok) {
        setError(outcome.error ?? "unknown");
        return;
      }

      setResult({
        affectedAttempts: outcome.affectedAttempts ?? 0,
        completedAttempts: outcome.completedAttempts ?? 0,
      });
      router.refresh();
    });
  };

  return (
    <form onSubmit={submit} className="mt-3 space-y-3" noValidate>
      <Alert variant="info">
        <Bi
          en={assessmentsUi.results.keyWarning.en}
          ar={assessmentsUi.results.keyWarning.en}
        />
      </Alert>

      {question.impact ? (
        <div className="rounded-lg border border-border/70 bg-background/60 p-3 text-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <Bi
              en={assessmentsUi.results.affectedAttempts.en}
              ar={assessmentsUi.results.affectedAttempts.en}
            />
            : {question.impact.affectedAttempts} /{" "}
            {question.impact.completedAttempts}
          </p>
          {question.impact.attempts.length > 0 ? (
            <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
              {question.impact.attempts.slice(0, 20).map((attempt) => (
                <li key={attempt.id}>
                  #{attempt.attemptNumber} · {attempt.studentName}
                  {attempt.hasAnswer ? "" : " · no answer"}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <ErrorLine error={error} />

      {result ? (
        <Alert variant="success">
          <Bi
            en={`${assessmentsUi.results.keySaved.en} ${result.completedAttempts} ${assessmentsUi.results.completedAttempts.en}, ${result.affectedAttempts} ${assessmentsUi.results.affectedAttempts.en}.`}
            ar={`${assessmentsUi.results.keySaved.en} ${result.completedAttempts} ${assessmentsUi.results.completedAttempts.en}, ${result.affectedAttempts} ${assessmentsUi.results.affectedAttempts.en}.`}
          />
        </Alert>
      ) : null}

      {question.type === "multiple_choice" ? (
        <Label className="flex-col items-stretch gap-1">
          <Bi
            en={assessmentsUi.results.correctAnswer.en}
            ar={assessmentsUi.results.correctAnswer.en}
          />
          <Select
            value={optionId}
            onChange={(event) => setOptionId(event.target.value)}
            required
          >
            <option value="">—</option>
            {question.options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}. {option.text_en}
              </option>
            ))}
          </Select>
        </Label>
      ) : null}

      {question.type === "true_false" ? (
        <Label className="flex-col items-stretch gap-1">
          <Bi
            en={assessmentsUi.results.correctAnswer.en}
            ar={assessmentsUi.results.correctAnswer.en}
          />
          <Select
            value={value}
            onChange={(event) => setValue(event.target.value)}
            required
          >
            <option value="">—</option>
            <option value="true">{assessmentsUi.results.trueOption.en}</option>
            <option value="false">{assessmentsUi.results.falseOption.en}</option>
          </Select>
        </Label>
      ) : null}

      {question.type === "short_answer" ||
      question.type === "rewrite" ||
      question.type === "find_the_mistake" ? (
        <div className="space-y-2">
          <Label className="flex-col items-stretch gap-1">
            <Bi
              en={assessmentsUi.results.acceptedAnswers.en}
              ar={assessmentsUi.results.acceptedAnswers.en}
            />
            <Textarea
              value={accepted}
              onChange={(event) => setAccepted(event.target.value)}
              className="min-h-24"
            />
            <span className="text-xs font-normal text-muted-foreground">
              <Bi
                en={assessmentsUi.results.acceptedHint.en}
                ar={assessmentsUi.results.acceptedHint.en}
              />
            </span>
          </Label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              checked={caseSensitive}
              onChange={(event) => setCaseSensitive(event.target.checked)}
            />
            <Bi
              en={assessmentsUi.results.caseSensitive.en}
              ar={assessmentsUi.results.caseSensitive.en}
            />
          </label>
        </div>
      ) : null}

      {question.type === "matching" ? (
        <div className="space-y-2">
          <p className="text-xs font-semibold text-foreground">
            <Bi
              en={assessmentsUi.results.matchingKey.en}
              ar={assessmentsUi.results.matchingKey.en}
            />
          </p>
          {question.pairs.map((pair) => (
            <div key={pair.id} className="grid gap-2 sm:grid-cols-2">
              <span className="self-center text-sm text-foreground">
                {pair.left_text_en}
              </span>
              <Select
                value={pairs[pair.id] ?? ""}
                onChange={(event) =>
                  setPairs((previous) => ({
                    ...previous,
                    [pair.id]: event.target.value,
                  }))
                }
                aria-label={pair.left_text_en}
              >
                <option value="">—</option>
                {rightOptions.map((right) => (
                  <option key={right.right_key} value={right.right_key}>
                    {right.right_text_en}
                  </option>
                ))}
              </Select>
            </div>
          ))}
        </div>
      ) : null}

      <Label className="flex-col items-stretch gap-1">
        <Bi
          en={assessmentsUi.results.reasonLabel.en}
          ar={assessmentsUi.results.reasonLabel.en}
        />
        <Input
          value={reason}
          maxLength={500}
          onChange={(event) => setReason(event.target.value)}
        />
      </Label>

      <Button type="submit" size="sm" variant="secondary" disabled={pending}>
        <Bi
          en={assessmentsUi.results.saveKey.en}
          ar={assessmentsUi.results.saveKey.en}
        />
      </Button>

      {showRegradeControls ? (
        <div className="space-y-3">
          {regradeAffected > 0 ? (
            <RegradeAffectedAttemptsControl
              questionId={question.id}
              affectedAttempts={regradeAffected}
            />
          ) : null}
          <RegradeAllAttemptsControl
            assessmentId={assessmentId}
            completedAttempts={regradeCompleted}
          />
        </div>
      ) : null}
    </form>
  );
}

export function RegradeAffectedAttemptsControl({
  questionId,
  affectedAttempts,
}: {
  questionId: string;
  affectedAttempts: number;
}) {
  const router = useRouter();
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<AssessmentErrorCode | null>(null);
  const [saved, setSaved] = useState<number | null>(null);
  const [pending, startTransition] = useTransition();

  const submit = () => {
    setError(null);
    setSaved(null);

    startTransition(async () => {
      const outcome = await regradeAffectedAttemptsAction({
        question_id: questionId,
        confirmed: true,
        reason,
      });

      if (!outcome.ok) {
        setError(outcome.error ?? "unknown");
        return;
      }

      setSaved(outcome.attemptCount ?? 0);
      router.refresh();
    });
  };

  return (
    <div className="space-y-3 rounded-lg border border-border/70 bg-background/60 p-3">
      <p className="text-sm font-semibold text-foreground">
        <Bi
          en={assessmentsUi.results.regradeAffected.en}
          ar={assessmentsUi.results.regradeAffected.en}
        />
        : {affectedAttempts}
      </p>
      <ErrorLine error={error} />
      {saved !== null ? (
        <Alert variant="success">
          <Bi
            en={`${assessmentsUi.results.regradedAffected.en} (${saved})`}
            ar={`${assessmentsUi.results.regradedAffected.en} (${saved})`}
          />
        </Alert>
      ) : null}
      <Label className="flex-col items-stretch gap-1">
        <Bi
          en={assessmentsUi.results.reasonLabel.en}
          ar={assessmentsUi.results.reasonLabel.en}
        />
        <Input
          value={reason}
          maxLength={500}
          onChange={(event) => setReason(event.target.value)}
        />
      </Label>
      <label className="flex items-start gap-2 text-sm text-foreground">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
          className="mt-1"
        />
        <Bi
          en={assessmentsUi.results.regradeConfirm.en}
          ar={assessmentsUi.results.regradeConfirm.en}
        />
      </label>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={submit}
        disabled={pending || !confirmed}
      >
        <Bi
          en={assessmentsUi.results.regradeAffected.en}
          ar={assessmentsUi.results.regradeAffected.en}
        />
      </Button>
    </div>
  );
}

export function RegradeAttemptControl({ attemptId }: { attemptId: string }) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<AssessmentErrorCode | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();

  const submit = () => {
    setError(null);
    setSaved(false);

    startTransition(async () => {
      const outcome = await regradeAttemptAction({
        attempt_id: attemptId,
        reason,
      });

      if (!outcome.ok) {
        setError(outcome.error ?? "unknown");
        return;
      }

      setSaved(true);
      router.refresh();
    });
  };

  return (
    <div className="space-y-3">
      <Alert variant="info">
        <Bi
          en={assessmentsUi.results.regradeWarning.en}
          ar={assessmentsUi.results.regradeWarning.en}
        />
      </Alert>
      <ErrorLine error={error} />
      {saved ? (
        <Alert variant="success">
          <Bi
            en={assessmentsUi.results.regraded.en}
            ar={assessmentsUi.results.regraded.en}
          />
        </Alert>
      ) : null}
      <Label className="flex-col items-stretch gap-1">
        <Bi
          en={assessmentsUi.results.reasonLabel.en}
          ar={assessmentsUi.results.reasonLabel.en}
        />
        <Input
          value={reason}
          maxLength={500}
          onChange={(event) => setReason(event.target.value)}
        />
      </Label>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={submit}
        disabled={pending}
      >
        <Bi
          en={assessmentsUi.results.regradeAttempt.en}
          ar={assessmentsUi.results.regradeAttempt.en}
        />
      </Button>
    </div>
  );
}

export function RegradeAllAttemptsControl({
  assessmentId,
  completedAttempts,
}: {
  assessmentId: string;
  completedAttempts?: number;
}) {
  const router = useRouter();
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<AssessmentErrorCode | null>(null);
  const [saved, setSaved] = useState<number | null>(null);
  const [pending, startTransition] = useTransition();

  const submit = () => {
    setError(null);
    setSaved(null);

    startTransition(async () => {
      const outcome = await regradeAllAttemptsAction({
        assessment_id: assessmentId,
        confirmed: true,
        reason,
      });

      if (!outcome.ok) {
        setError(outcome.error ?? "unknown");
        return;
      }

      setSaved(outcome.attemptCount ?? 0);
      router.refresh();
    });
  };

  return (
    <div className="space-y-3 rounded-lg border border-border/70 bg-background/60 p-3">
      <Alert variant="info">
        <Bi
          en={assessmentsUi.results.regradeWarning.en}
          ar={assessmentsUi.results.regradeWarning.en}
        />
      </Alert>
      {typeof completedAttempts === "number" ? (
        <p className="text-xs text-muted-foreground">
          {completedAttempts} {assessmentsUi.results.completedAttempts.en}
        </p>
      ) : null}
      <ErrorLine error={error} />
      {saved !== null ? (
        <Alert variant="success">
          <Bi
            en={`${assessmentsUi.results.regradedAll.en} (${saved})`}
            ar={`${assessmentsUi.results.regradedAll.en} (${saved})`}
          />
        </Alert>
      ) : null}
      <Label className="flex-col items-stretch gap-1">
        <Bi
          en={assessmentsUi.results.reasonLabel.en}
          ar={assessmentsUi.results.reasonLabel.en}
        />
        <Input
          value={reason}
          maxLength={500}
          onChange={(event) => setReason(event.target.value)}
        />
      </Label>
      <label className="flex items-start gap-2 text-sm text-foreground">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
          className="mt-1"
        />
        <Bi
          en={assessmentsUi.results.regradeConfirm.en}
          ar={assessmentsUi.results.regradeConfirm.en}
        />
      </label>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={submit}
        disabled={pending || !confirmed}
      >
        <Bi
          en={assessmentsUi.results.regradeAll.en}
          ar={assessmentsUi.results.regradeAll.en}
        />
      </Button>
    </div>
  );
}
