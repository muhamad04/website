import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ChevronLeft, ChevronRight, ClipboardCheck } from "lucide-react";
import { Bi } from "@/components/bilingual";
import { PageHeader } from "@/components/layout/page-header";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { AnswerResponseContent } from "@/components/assessments/answer-response-content";
import {
  RegradeAttemptControl,
  StaffAnswerEditor,
  StaffAnswerKeyEditor,
  type StaffReviewQuestionValue,
} from "@/components/assessments/staff-answer-review";
import { requireTeacher } from "@/lib/auth/dal";
import {
  getAnswerKeyImpact,
  getStaffAttemptReview,
  listAssessmentAttempts,
} from "@/lib/data/assessments";
import {
  describeAnswerResponse,
  type AnswerDisplayPair,
} from "@/lib/assessments/answer-display";
import { describeCorrectAnswer } from "@/lib/assessments/staff-answers";
import {
  assessmentEventCopy,
  assessmentsUi,
  attemptStatusCopy,
  questionTypeCopy,
} from "@/lib/i18n/assessments";
import { formatAdminDateTime } from "@/lib/students/format";
import { isUuid } from "@/lib/search";
import { cn } from "@/lib/utils";
import type { QuestionType } from "@/lib/domain/types";

export const metadata: Metadata = {
  title: "Review attempt answers",
};

export const dynamic = "force-dynamic";

const KEY_EDITABLE: ReadonlySet<QuestionType> = new Set([
  "multiple_choice",
  "true_false",
  "matching",
  "short_answer",
  "rewrite",
  "find_the_mistake",
]);

export default async function AttemptAnswersPage({
  params,
}: {
  params: Promise<{ id: string; attemptId: string }>;
}) {
  await requireTeacher();

  const { id, attemptId } = await params;

  if (!isUuid(id) || !isUuid(attemptId)) {
    notFound();
  }

  const { review, error } = await getStaffAttemptReview(attemptId);

  if (!review || review.attempt.assessment_id !== id) {
    if (error) {
      return (
        <div className="space-y-5">
          <Alert variant="error">
            <Bi
              en={assessmentsUi.messages.loadFailed.en}
              ar={assessmentsUi.messages.loadFailed.en}
            />
          </Alert>
        </div>
      );
    }

    notFound();
  }

  const impactEntries = await Promise.all(
    review.sections.flatMap((section) =>
      section.questions.map(async (question) => {
        const impact = await getAnswerKeyImpact(question.id);

        return [
          question.id,
          impact
            ? {
                completedAttempts: impact.completed_attempts,
                affectedAttempts: impact.affected_attempts,
                attempts: impact.attempts.map((attempt) => ({
                  id: attempt.id,
                  attemptNumber: attempt.attempt_number,
                  studentName: attempt.student_name,
                  hasAnswer: attempt.has_answer,
                })),
              }
            : null,
        ] as const;
      }),
    ),
  );
  const impacts = new Map(impactEntries);
  const { attempts } = await listAssessmentAttempts(id);
  const completedAttempts = attempts.filter((attempt) =>
    ["submitted", "grading", "graded"].includes(attempt.status),
  );
  const currentIndex = completedAttempts.findIndex(
    (attempt) => attempt.id === review.attempt.id,
  );
  const previousAttempt =
    currentIndex >= 0 ? (completedAttempts[currentIndex + 1] ?? null) : null;
  const nextAttempt = currentIndex > 0 ? completedAttempts[currentIndex - 1] : null;

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow={<Bi en={review.assessment.title_en} ar={review.assessment.title_ar} />}
        title={
          <Bi
            en={assessmentsUi.results.reviewTitle.en}
            ar={assessmentsUi.results.reviewTitle.en}
          />
        }
        description={
          <Bi
            en={assessmentsUi.results.reviewSubtitle.en}
            ar={assessmentsUi.results.reviewSubtitle.en}
          />
        }
        actions={
          <div className="flex flex-wrap gap-2">
            <Link
              href={`/teacher/assessments/${review.assessment.id}/results`}
              className={cn(buttonVariants({ variant: "outline" }))}
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
              <Bi
                en={assessmentsUi.results.backToResults.en}
                ar={assessmentsUi.results.backToResults.en}
              />
            </Link>
            <Link
              href={`/teacher/assessments/${review.assessment.id}/results/${review.attempt.id}`}
              className={cn(buttonVariants({ variant: "default" }))}
            >
              <ClipboardCheck aria-hidden="true" className="size-4" />
              <Bi
                en={assessmentsUi.results.grade.en}
                ar={assessmentsUi.results.grade.en}
              />
            </Link>
          </div>
        }
      />

      {previousAttempt || nextAttempt ? (
        <div className="flex flex-wrap items-center gap-2">
          {previousAttempt ? (
            <Link
              href={`/teacher/assessments/${id}/results/${previousAttempt.id}/answers`}
              className={cn(buttonVariants({ variant: "ghost", size: "sm" }))}
            >
              <ChevronLeft aria-hidden="true" className="size-4" />
              <Bi
                en={assessmentsUi.results.previousAttempt.en}
                ar={assessmentsUi.results.previousAttempt.en}
              />
            </Link>
          ) : null}
          {nextAttempt ? (
            <Link
              href={`/teacher/assessments/${id}/results/${nextAttempt.id}/answers`}
              className={cn(buttonVariants({ variant: "ghost", size: "sm" }))}
            >
              <Bi
                en={assessmentsUi.results.nextAttempt.en}
                ar={assessmentsUi.results.nextAttempt.en}
              />
              <ChevronRight aria-hidden="true" className="size-4" />
            </Link>
          ) : null}
        </div>
      ) : null}

      <div className="rounded-xl border border-border bg-card p-5 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">
            <Bi
              en={review.student.full_name_en}
              ar={review.student.full_name_ar ?? review.student.full_name_en}
            />
          </span>
          <Badge variant="muted">
            <Bi
              en={`${assessmentsUi.results.attempt.en} #${review.attempt.attempt_number}`}
              ar={`${assessmentsUi.results.attempt.en} #${review.attempt.attempt_number}`}
            />
          </Badge>
          <Badge variant="muted">
            <Bi
              en={attemptStatusCopy[review.attempt.status].en}
              ar={attemptStatusCopy[review.attempt.status].en}
            />
          </Badge>
          {review.attempt.manual_review_status === "pending" ? (
            <Badge variant="outline">
              <Bi
                en={assessmentsUi.results.pending.en}
                ar={assessmentsUi.results.pending.en}
              />
            </Badge>
          ) : null}
        </div>

        <p className="mt-2 text-sm text-muted-foreground">
          <Bi
            en={`Score ${review.attempt.score ?? 0} / ${review.attempt.max_score ?? 0}${
              review.attempt.percentage === null
                ? ""
                : ` (${review.attempt.percentage}%)`
            } · Submitted ${formatAdminDateTime(review.attempt.submitted_at)}`}
            ar={`Score ${review.attempt.score ?? 0} / ${review.attempt.max_score ?? 0}${
              review.attempt.percentage === null
                ? ""
                : ` (${review.attempt.percentage}%)`
            } · Submitted ${formatAdminDateTime(review.attempt.submitted_at)}`}
          />
        </p>
      </div>

      <Alert variant="info">
        <Bi
          en="Every staff change is recorded. Students never see answer keys or these controls."
          ar="Every staff change is recorded. Students never see answer keys or these controls."
        />
      </Alert>

      {review.sections.length === 0 ? (
        <Alert variant="info">
          <Bi
            en={assessmentsUi.results.noAttemptAnswers.en}
            ar={assessmentsUi.results.noAttemptAnswers.en}
          />
        </Alert>
      ) : (
        review.sections.map((section) => (
          <section key={section.id} className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-lg font-semibold text-foreground">
                {section.title_en}
              </h2>
              <span className="text-xs text-muted-foreground">
                {section.questions.length}{" "}
                {section.questions.length === 1 ? "question" : "questions"}
              </span>
            </div>

            <ol className="space-y-4">
              {section.questions.map((question, index) => {
                const answer = question.answer;
                const options = new Map(
                  question.options.map((option) => [
                    option.id,
                    { text_en: option.text_en },
                  ]),
                );
                const pairs = new Map<string, AnswerDisplayPair>();

                for (const pair of question.pairs) {
                  const entry = {
                    left_en: pair.left_text_en,
                    right_en: pair.right_text_en,
                    right_key: pair.right_key,
                  };

                  pairs.set(pair.id, entry);
                  pairs.set(pair.right_key, entry);
                }

                const current = describeAnswerResponse({
                  type: question.type,
                  response: answer?.response ?? {},
                  fileUrl: answer?.file_url ?? null,
                  options,
                  pairs,
                });
                const original = answer?.original_response
                  ? describeAnswerResponse({
                      type: question.type,
                      response: answer.original_response,
                      fileUrl: answer.original_file_url ?? null,
                      options,
                      pairs,
                    })
                  : null;
                const correct = describeCorrectAnswer({
                  type: question.type,
                  correct_answer: question.correct_answer,
                  options: question.options.map((option) => ({
                    id: option.id,
                    text_en: option.text_en,
                    is_correct: option.is_correct,
                  })),
                  pairs: question.pairs.map((pair) => ({
                    id: pair.id,
                    left_text_en: pair.left_text_en,
                    right_text_en: pair.right_text_en,
                    right_key: pair.right_key,
                  })),
                });
                const edited = Boolean(answer?.staff_edited_at);
                const keyChanged = Boolean(question.answer_key_updated_at);

                const value: StaffReviewQuestionValue = {
                  id: question.id,
                  type: question.type,
                  prompt: question.prompt_en,
                  marks: Number(question.marks),
                  gradingMethod: question.grading_method,
                  correctAnswer: question.correct_answer,
                  options: question.options.map((option) => ({
                    id: option.id,
                    label: option.label,
                    text_en: option.text_en,
                    is_correct: option.is_correct,
                  })),
                  pairs: question.pairs.map((pair) => ({
                    id: pair.id,
                    left_text_en: pair.left_text_en,
                    right_text_en: pair.right_text_en,
                    right_key: pair.right_key,
                  })),
                  answer: answer
                    ? {
                        id: answer.id,
                        response: answer.response ?? {},
                        file_path: answer.file_path,
                        file_url: answer.file_url,
                        marks_awarded: answer.marks_awarded,
                        feedback_en: answer.feedback_en,
                        original_response: answer.original_response,
                        original_file_path: answer.original_file_path,
                        original_file_url: answer.original_file_url,
                        original_marks_awarded: answer.original_marks_awarded,
                        staff_edited_at: answer.staff_edited_at,
                      }
                    : null,
                  keyChanged,
                  impact: impacts.get(question.id) ?? undefined,
                };

                return (
                  <li
                    key={question.id}
                    className="rounded-xl border border-border bg-card p-4 shadow-xs sm:p-5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                            {index + 1}. {questionTypeCopy[question.type].en}
                          </span>
                          <Badge variant="muted">
                            <Bi
                              en={`${question.marks} ${assessmentsUi.results.questionMarks.en}`}
                              ar={`${question.marks} ${assessmentsUi.results.questionMarks.en}`}
                            />
                          </Badge>
                          {question.grading_method === "manual" ? (
                            <Badge variant="outline">
                              <Bi
                                en={assessmentsUi.results.manuallyGraded.en}
                                ar={assessmentsUi.results.manuallyGraded.en}
                              />
                            </Badge>
                          ) : null}
                          {answer ? (
                            question.grading_method === "manual" &&
                            answer.marks_awarded === null ? (
                              <Badge variant="outline">
                                <Bi
                                  en={assessmentsUi.results.pending.en}
                                  ar={assessmentsUi.results.pending.en}
                                />
                              </Badge>
                            ) : answer.marks_awarded !== null ? (
                              <Badge variant="muted">
                                <Bi
                                  en={assessmentsUi.results.completed.en}
                                  ar={assessmentsUi.results.completed.en}
                                />
                              </Badge>
                            ) : null
                          ) : null}
                          {edited ? (
                            <Badge variant="outline">
                              <Bi
                                en={assessmentsUi.results.edited.en}
                                ar={assessmentsUi.results.edited.en}
                              />
                            </Badge>
                          ) : null}
                          {keyChanged ? (
                            <Badge variant="outline">
                              <Bi
                                en={assessmentsUi.results.keyChanged.en}
                                ar={assessmentsUi.results.keyChanged.en}
                              />
                            </Badge>
                          ) : null}
                        </div>
                        <p className="whitespace-pre-wrap text-sm font-semibold text-foreground">
                          {question.prompt_en}
                        </p>
                      </div>
                    </div>

                    <div className="mt-3 grid gap-3 lg:grid-cols-3">
                      <div className="rounded-lg border border-border/70 bg-background/60 p-3 text-sm">
                        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          <Bi
                            en={assessmentsUi.results.currentAnswer.en}
                            ar={assessmentsUi.results.currentAnswer.en}
                          />
                        </p>
                        {current.hasResponse ? (
                          <AnswerResponseContent
                            display={current}
                            emptyLabel={assessmentsUi.results.noAnswer.en}
                            fileLabel={assessmentsUi.results.fileAnswer.en}
                            linesClassName="list-disc ps-5"
                          />
                        ) : (
                          <p className="mt-1 text-muted-foreground">
                            <Bi
                              en={assessmentsUi.results.notAnswered.en}
                              ar={assessmentsUi.results.notAnswered.en}
                            />
                          </p>
                        )}
                        {answer ? (
                          <p className="mt-2 text-xs text-muted-foreground">
                            <Bi
                              en={`${assessmentsUi.results.scoreLabel.en}: ${
                                answer.marks_awarded ?? "—"
                              } / ${question.marks}`}
                              ar={`${assessmentsUi.results.scoreLabel.en}: ${
                                answer.marks_awarded ?? "—"
                              } / ${question.marks}`}
                            />
                          </p>
                        ) : null}
                      </div>

                      <div className="rounded-lg border border-border/70 bg-background/60 p-3 text-sm">
                        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          <Bi
                            en={assessmentsUi.results.originalAnswer.en}
                            ar={assessmentsUi.results.originalAnswer.en}
                          />
                        </p>
                        {original ? (
                          <AnswerResponseContent
                            display={original}
                            emptyLabel={assessmentsUi.results.noAnswer.en}
                            fileLabel={assessmentsUi.results.fileAnswer.en}
                            linesClassName="list-disc ps-5"
                          />
                        ) : (
                          <p className="mt-1 text-muted-foreground">
                            <Bi
                              en={
                                edited
                                  ? assessmentsUi.results.noAnswer.en
                                  : assessmentsUi.results.originalAnswer.en
                              }
                              ar={
                                edited
                                  ? assessmentsUi.results.noAnswer.en
                                  : assessmentsUi.results.originalAnswer.en
                              }
                            />
                          </p>
                        )}
                        {answer?.original_marks_awarded !== null &&
                        answer?.original_marks_awarded !== undefined ? (
                          <p className="mt-2 text-xs text-muted-foreground">
                            <Bi
                              en={`${assessmentsUi.results.originalScore.en}: ${answer.original_marks_awarded} / ${question.marks}`}
                              ar={`${assessmentsUi.results.originalScore.en}: ${answer.original_marks_awarded} / ${question.marks}`}
                            />
                          </p>
                        ) : null}
                      </div>

                      <div className="rounded-lg border border-border/70 bg-secondary/30 p-3 text-sm">
                        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          <Bi
                            en={assessmentsUi.results.correctAnswer.en}
                            ar={assessmentsUi.results.correctAnswer.en}
                          />
                        </p>
                        <ul className="mt-1 list-disc space-y-1 ps-5 text-foreground">
                          {correct.map((line, correctIndex) => (
                            <li key={correctIndex}>{line}</li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    {answer?.feedback_en ? (
                      <div className="mt-3 rounded-lg border border-border/70 bg-background/60 p-3 text-sm">
                        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          <Bi
                            en={assessmentsUi.results.feedback.en}
                            ar={assessmentsUi.results.feedback.en}
                          />
                        </p>
                        <p className="mt-1 whitespace-pre-wrap text-foreground">
                          {answer.feedback_en}
                        </p>
                      </div>
                    ) : null}

                    {answer?.staff_edited_at ? (
                      <p className="mt-2 text-xs text-muted-foreground">
                        {assessmentsUi.results.editedAt.en}:{" "}
                        {formatAdminDateTime(answer.staff_edited_at)}
                      </p>
                    ) : null}

                    <details className="mt-3 rounded-lg border border-border/70 bg-background/60 p-3">
                      <summary className="cursor-pointer text-sm font-semibold text-foreground">
                        <Bi
                          en={assessmentsUi.results.editAnswer.en}
                          ar={assessmentsUi.results.editAnswer.en}
                        />
                      </summary>
                      <Alert variant="info">
                        <Bi
                          en={assessmentsUi.results.answerEditWarning.en}
                          ar={assessmentsUi.results.answerEditWarning.en}
                        />
                      </Alert>
                      <StaffAnswerEditor
                        attemptId={review.attempt.id}
                        question={value}
                      />
                    </details>

                    {KEY_EDITABLE.has(question.type) ? (
                      <details className="mt-2 rounded-lg border border-border/70 bg-background/60 p-3">
                        <summary className="cursor-pointer text-sm font-semibold text-foreground">
                          <Bi
                            en={assessmentsUi.results.changeKey.en}
                            ar={assessmentsUi.results.changeKey.en}
                          />
                        </summary>
                        <StaffAnswerKeyEditor
                          assessmentId={review.assessment.id}
                          question={value}
                        />
                      </details>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </section>
        ))
      )}

      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-foreground">
          <Bi
            en={assessmentsUi.results.regradeAttempt.en}
            ar={assessmentsUi.results.regradeAttempt.en}
          />
        </h2>
        <RegradeAttemptControl attemptId={review.attempt.id} />
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-foreground">
          <Bi en={assessmentsUi.results.history.en} ar={assessmentsUi.results.history.en} />
        </h2>

        {review.history.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <Bi
              en={assessmentsUi.results.noHistory.en}
              ar={assessmentsUi.results.noHistory.en}
            />
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-xs">
            <table className="w-full min-w-[48rem] border-collapse text-sm">
              <thead>
                <tr className="border-b border-border bg-secondary/40 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">Action</th>
                  <th className="px-4 py-3">Actor</th>
                  <th className="px-4 py-3">When</th>
                  <th className="px-4 py-3">Detail</th>
                </tr>
              </thead>
              <tbody>
                {review.history.map((event) => (
                  <tr
                    key={event.id}
                    className="border-b border-border/60 align-top last:border-0"
                  >
                    <td className="px-4 py-3 font-medium text-foreground">
                      {assessmentEventCopy[event.action]?.en ?? event.action}
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {event.actor_name ?? event.actor_id ?? "—"}
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {formatAdminDateTime(event.created_at)}
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      <pre className="whitespace-pre-wrap font-sans">
                        {JSON.stringify(event.detail, null, 2)}
                      </pre>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
