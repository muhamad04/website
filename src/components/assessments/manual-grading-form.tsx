"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Bi } from "@/components/bilingual";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { AnswerResponseContent } from "@/components/assessments/answer-response-content";
import { gradeAttemptAction } from "@/app/(app)/teacher/assessments/actions";
import {
  assessmentErrorCopy,
  assessmentsUi,
} from "@/lib/i18n/assessments";
import type { AssessmentErrorCode } from "@/lib/validation/assessments";

export type GradingRow = {
  answer_id: string;
  prompt_en: string;
  prompt_ar: string | null;
  topic_en: string | null;
  min_words: number | null;
  max_words: number | null;
  rubric_en: string | null;
  marks: number;
  marks_awarded: number | null;
  feedback_en: string | null;
  feedback_ar: string | null;
  has_response: boolean;
  response_text: string | null;
  response_lines: string[];
  file_url: string | null;
  file_name: string | null;
};

export function ManualGradingForm({
  attemptId,
  rows,
}: {
  attemptId: string;
  rows: GradingRow[];
}) {
  const router = useRouter();
  const [values, setValues] = useState(() =>
    rows.map((row) => ({
      answer_id: row.answer_id,
      marks_awarded:
        row.marks_awarded === null ? "" : String(row.marks_awarded),
      feedback_en: row.feedback_en ?? "",
      feedback_ar: row.feedback_ar ?? "",
      max: row.marks,
    })),
  );
  const [error, setError] = useState<AssessmentErrorCode | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();

  const update = (
    index: number,
    key: "marks_awarded" | "feedback_en" | "feedback_ar",
    value: string,
  ) => {
    setSaved(false);
    setValues((previous) =>
      previous.map((row, rowIndex) =>
        rowIndex === index ? { ...row, [key]: value } : row,
      ),
    );
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setSaved(false);

    const grades = values
      .filter((row) => row.marks_awarded.trim() !== "")
      .map((row) => ({
        answer_id: row.answer_id,
        marks_awarded: row.marks_awarded,
        feedback_en: row.feedback_en,
        feedback_ar: row.feedback_ar,
      }));

    if (grades.length === 0) {
      setError("question_marks_invalid");
      return;
    }

    startTransition(async () => {
      const outcome = await gradeAttemptAction({
        attempt_id: attemptId,
        grades,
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
    <form onSubmit={submit} className="space-y-4" noValidate>
      {error ? (
        <Alert variant="error">
          <Bi en={assessmentErrorCopy[error].en} ar={assessmentErrorCopy[error].en} />
        </Alert>
      ) : null}

      {saved ? (
        <Alert variant="success">
          <Bi
            en={assessmentsUi.results.saved.en}
            ar={assessmentsUi.results.saved.en}
          />
        </Alert>
      ) : null}

      <ol className="space-y-4">
        {rows.map((row, index) => {
          const value = values[index];

          return (
            <li
              key={row.answer_id}
              className="rounded-xl border border-border bg-card p-4 shadow-xs sm:p-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <p className="text-sm font-semibold text-foreground">
                  <Bi
                    en={row.prompt_en}
                    ar=""
                    hideSeparator
                  />
                </p>
                <span className="text-xs text-muted-foreground">
                  {row.marks}{" "}
                  {assessmentsUi.builder.questionMarks.en}
                </span>
              </div>

              <div className="mt-3 rounded-lg border border-border/70 bg-background/60 p-3 text-sm">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <Bi
                    en={assessmentsUi.results.responseTitle.en}
                    ar={assessmentsUi.results.responseTitle.en}
                  />
                </p>

                {row.topic_en ? (
                  <p className="mt-1 text-sm font-semibold text-foreground">
                    {row.topic_en}
                  </p>
                ) : null}

                {row.min_words || row.max_words ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {row.min_words
                      ? `${assessmentsUi.student.minWordsHint.en} ${row.min_words}`
                      : null}
                    {row.min_words && row.max_words ? " · " : null}
                    {row.max_words
                      ? `${assessmentsUi.student.maxWordsHint.en} ${row.max_words}`
                      : null}
                  </p>
                ) : null}

                {row.rubric_en ? (
                  <div className="mt-2 rounded-md bg-secondary/40 p-2">
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <Bi
                        en={assessmentsUi.student.rubric.en}
                        ar={assessmentsUi.student.rubric.en}
                      />
                    </p>
                    <p className="mt-1 whitespace-pre-wrap text-foreground">
                      {row.rubric_en}
                    </p>
                  </div>
                ) : null}

                <AnswerResponseContent
                  display={{
                    hasResponse: row.has_response,
                    text: row.response_text,
                    lines: row.response_lines,
                    fileUrl: row.file_url,
                  }}
                  emptyLabel={assessmentsUi.results.noAnswer.en}
                  fileLabel={
                    row.file_name
                      ? `${row.file_name} · ${assessmentsUi.results.fileAnswer.en}`
                      : assessmentsUi.results.fileAnswer.en
                  }
                  linesClassName="list-disc ps-5"
                />
              </div>

              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="text-xs font-semibold text-foreground">
                    <Bi
                      en={assessmentsUi.results.manualMarks.en}
                      ar={assessmentsUi.results.manualMarks.en}
                    />
                    <span className="text-muted-foreground"> / {row.marks}</span>
                  </span>
                  <Input
                    type="number"
                    min={0}
                    max={row.marks}
                    step={0.25}
                    value={value.marks_awarded}
                    onChange={(event) =>
                      update(index, "marks_awarded", event.target.value)
                    }
                    aria-label={`${assessmentsUi.results.manualMarks.en} ${index + 1}`}
                  />
                </label>

                <div className="grid gap-3">
                  <Textarea
                    value={value.feedback_en}
                    placeholder={assessmentsUi.results.feedbackEn.en}
                    onChange={(event) =>
                      update(index, "feedback_en", event.target.value)
                    }
                    className="min-h-20"
                    aria-label={assessmentsUi.results.feedbackEn.en}
                  />
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      <Button type="submit" disabled={pending}>
        <Bi
          en={
            pending
              ? assessmentsUi.actions.grading.en
              : assessmentsUi.actions.grade.en
          }
          ar={
            pending
              ? assessmentsUi.actions.grading.en
              : assessmentsUi.actions.grade.en
          }
        />
      </Button>
    </form>
  );
}
