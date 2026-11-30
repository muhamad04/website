"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  Eye,
  EyeOff,
  Play,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { Bi } from "@/components/bilingual";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  deleteAssessmentAction,
  retryAssessmentCleanupAction,
  setAssessmentPublishedAction,
} from "@/app/(app)/teacher/assessments/actions";
import { startAttemptAction } from "@/app/(app)/student/assessments/actions";
import {
  assessmentErrorCopy,
  assessmentsUi,
  resultsVisibilityCopy,
} from "@/lib/i18n/assessments";
import type { StartConfirmation } from "@/lib/assessments/strict";
import type {
  AssessmentCleanupQueueItem,
  AssessmentDeletionSummary,
} from "@/lib/domain/types";
import type { AssessmentErrorCode } from "@/lib/validation/assessments";

export function AssessmentPublishToggle({
  assessmentId,
  isPublished,
}: {
  assessmentId: string;
  isPublished: boolean;
}) {
  const router = useRouter();
  const [error, setError] = useState<AssessmentErrorCode | null>(null);
  const [pending, startTransition] = useTransition();

  const toggle = () => {
    setError(null);

    startTransition(async () => {
      const outcome = await setAssessmentPublishedAction({
        assessment_id: assessmentId,
        is_published: isPublished ? "false" : "true",
      });

      if (!outcome.ok) {
        setError(outcome.error ?? "unknown");
        return;
      }

      router.refresh();
    });
  };

  return (
    <span className="inline-flex flex-col gap-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={toggle}
      >
        {isPublished ? (
          <EyeOff aria-hidden="true" className="size-3.5" />
        ) : (
          <Eye aria-hidden="true" className="size-3.5" />
        )}
        <Bi
          en={
            pending
              ? assessmentsUi.actions.working.en
              : isPublished
                ? assessmentsUi.actions.unpublish.en
                : assessmentsUi.actions.publish.en
          }
          ar={
            pending
              ? assessmentsUi.actions.working.en
              : isPublished
                ? assessmentsUi.actions.unpublish.en
                : assessmentsUi.actions.publish.en
          }
        />
      </Button>
      {error ? (
        <span role="alert" className="text-[11px] text-destructive">
          <Bi
            en={assessmentErrorCopy[error].en}
            ar={assessmentErrorCopy[error].en}
          />
        </span>
      ) : null}
    </span>
  );
}

export function AssessmentDangerZone({
  assessmentId,
  assessmentTitle,
  summary,
}: {
  assessmentId: string;
  assessmentTitle: string;
  summary: AssessmentDeletionSummary | null;
}) {
  const [confirming, setConfirming] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<AssessmentErrorCode | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [cleanup, setCleanup] = useState<{
    removed: number;
    pending: number;
    failed: number;
    complete: boolean;
  } | null>(null);
  const [pending, startTransition] = useTransition();

  const titleMatches = confirmation.trim() === assessmentTitle.trim();
  const copy = assessmentsUi.deletion;

  const remove = () => {
    if (!summary || !titleMatches) {
      setError("confirmation_mismatch");
      return;
    }

    setError(null);

    startTransition(async () => {
      const outcome = await deleteAssessmentAction({
        assessment_id: assessmentId,
        confirmation: confirmation.trim(),
      });

      if (!outcome.ok) {
        setError(outcome.error ?? "unknown");
        return;
      }

      setDeleted(true);
      setConfirming(false);
      setCleanup(outcome.cleanup ?? null);
    });
  };

  const retryCleanup = () => {
    setError(null);

    startTransition(async () => {
      const outcome = await retryAssessmentCleanupAction({
        assessment_id: assessmentId,
      });

      if (outcome.cleanup) {
        setCleanup(outcome.cleanup);
      }

      if (!outcome.ok) {
        setError(outcome.error ?? "cleanup_incomplete");
      }
    });
  };

  const cleanupIncomplete = Boolean(cleanup && !cleanup.complete);
  const summaryItems = summary
    ? [
        { key: "sections", label: copy.sections, value: summary.sections },
        { key: "questions", label: copy.questions, value: summary.questions },
        { key: "attempts", label: copy.attempts, value: summary.attempts },
        { key: "answers", label: copy.answers, value: summary.answers },
        {
          key: "uploaded",
          label: copy.uploadedFiles,
          value: summary.uploadedFiles,
        },
        {
          key: "imports",
          label: copy.importRecords,
          value: summary.imports,
        },
        {
          key: "audit",
          label: copy.auditRecords,
          value: summary.auditEvents,
        },
      ]
    : [];

  return (
    <section
      aria-labelledby={`danger-zone-${assessmentId}`}
      className="rounded-xl border border-destructive/30 bg-destructive/5 p-5 shadow-xs"
    >
      <div className="flex items-start gap-3">
        <AlertTriangle
          aria-hidden="true"
          className="mt-0.5 size-5 shrink-0 text-destructive"
        />
        <div className="min-w-0 flex-1">
          <h2
            id={`danger-zone-${assessmentId}`}
            className="text-sm font-bold text-foreground"
          >
            <Bi en={copy.title.en} ar={copy.title.en} />
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            <Bi en={copy.description.en} ar={copy.description.en} />
          </p>
        </div>
      </div>

      <div className="mt-3 rounded-lg border border-destructive/20 bg-background/60 p-3">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          <Bi en={copy.target.en} ar={copy.target.en} />
        </p>
        <p className="mt-1 break-words text-sm font-semibold text-foreground">
          {assessmentTitle}
        </p>
        <p className="mt-1 break-all font-mono text-xs text-muted-foreground">
          <span className="font-sans font-semibold">
            <Bi en={copy.idLabel.en} ar={copy.idLabel.en} />:
          </span>{" "}
          {assessmentId}
        </p>
      </div>

      {deleted ? (
        <div className="mt-4 space-y-3">
          {cleanupIncomplete ? (
            <Alert variant="error" title={copy.cleanupIncomplete.en}>
              <p>
                <Bi
                  en={copy.cleanupIncompleteHint.en}
                  ar={copy.cleanupIncompleteHint.en}
                />
              </p>
              {cleanup && cleanup.pending > 0 ? (
                <p className="mt-2 font-medium tabular-nums">
                  <Bi
                    en={`${cleanup.pending} file(s) still pending`}
                    ar={`${cleanup.pending} ملف/ملفات ما زالت معلقة`}
                  />
                </p>
              ) : null}
            </Alert>
          ) : (
            <Alert variant="success" title={copy.success.en}>
              <p>
                <Bi en={copy.successHint.en} ar={copy.successHint.en} />
              </p>
            </Alert>
          )}

          {error ? (
            <Alert variant="error">
              <Bi
                en={assessmentErrorCopy[error].en}
                ar={assessmentErrorCopy[error].en}
              />
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            {cleanupIncomplete ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={retryCleanup}
              >
                <RefreshCw
                  aria-hidden="true"
                  className={pending ? "size-3.5 animate-spin" : "size-3.5"}
                />
                <Bi
                  en={pending ? copy.retryingCleanup.en : copy.retryCleanup.en}
                  ar={pending ? copy.retryingCleanup.en : copy.retryCleanup.en}
                />
              </Button>
            ) : null}
            <Link
              href="/teacher/assessments?deleted=1"
              className="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold text-foreground hover:bg-secondary"
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
              <Bi en={copy.backToList.en} ar={copy.backToList.en} />
            </Link>
          </div>
        </div>
      ) : (
        <>
          <div className="mt-4 rounded-lg border border-destructive/25 bg-card p-3 text-sm text-foreground">
            <Bi en={copy.warning.en} ar={copy.warning.en} />
          </div>

          {!summary ? (
            <Alert variant="error" className="mt-4">
              <Bi en={copy.unavailable.en} ar={copy.unavailable.en} />
            </Alert>
          ) : (
            <>
              <div className="mt-4">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <Bi en={copy.summaryTitle.en} ar={copy.summaryTitle.en} />
                </h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  <Bi en={copy.summaryHint.en} ar={copy.summaryHint.en} />
                </p>
                <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
                  {summaryItems.map((item) => (
                    <div
                      key={item.key}
                      className="flex items-center justify-between gap-3 rounded-md border border-border/70 bg-background/60 px-3 py-2"
                    >
                      <dt className="text-muted-foreground">
                        <Bi en={item.label.en} ar={item.label.en} />
                      </dt>
                      <dd className="font-semibold tabular-nums">
                        {item.value}
                      </dd>
                    </div>
                  ))}
                </dl>
                <p className="mt-2 text-xs text-muted-foreground tabular-nums">
                  <Bi
                    en={`${summary.submissionFiles} student submission(s), ${summary.importFiles} staged import file(s).`}
                    ar={`${summary.submissionFiles} تسليم طالب، ${summary.importFiles} ملف استيراد مؤقت.`}
                  />
                </p>
              </div>

              {error ? (
                <Alert variant="error" className="mt-4">
                  <Bi
                    en={assessmentErrorCopy[error].en}
                    ar={assessmentErrorCopy[error].en}
                  />
                </Alert>
              ) : null}

              {!confirming ? (
                <div className="mt-4">
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={pending}
                    onClick={() => {
                      setError(null);
                      setConfirming(true);
                    }}
                  >
                    <Trash2 aria-hidden="true" className="size-3.5" />
                    <Bi en={copy.deleteButton.en} ar={copy.deleteButton.en} />
                  </Button>
                </div>
              ) : (
                <div className="mt-4 rounded-lg border border-destructive/40 bg-card p-4">
                  <h3 className="text-sm font-bold text-foreground">
                    <Bi en={copy.confirmTitle.en} ar={copy.confirmTitle.en} />
                  </h3>
                  <p className="mt-1 text-xs text-muted-foreground">
                    <Bi en={copy.confirmHint.en} ar={copy.confirmHint.en} />
                  </p>
                  <code className="mt-2 block break-words rounded-md border border-border bg-secondary/60 px-3 py-2 text-xs font-semibold text-foreground">
                    {assessmentTitle}
                  </code>
                  <label className="mt-3 flex flex-col gap-1 text-xs font-semibold text-muted-foreground">
                    <Bi en={copy.confirmLabel.en} ar={copy.confirmLabel.en} />
                    <Input
                      value={confirmation}
                      onChange={(event) => {
                        setConfirmation(event.target.value);
                        if (error === "confirmation_mismatch") {
                          setError(null);
                        }
                      }}
                      placeholder={copy.confirmPlaceholder.en}
                      autoComplete="off"
                      spellCheck={false}
                      aria-invalid={confirmation.length > 0 && !titleMatches}
                    />
                  </label>
                  {confirmation.length > 0 && !titleMatches ? (
                    <p role="alert" className="mt-1 text-xs text-destructive">
                      <Bi
                        en={copy.titleMismatch.en}
                        ar={copy.titleMismatch.en}
                      />
                    </p>
                  ) : null}
                  <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={pending}
                      onClick={() => {
                        setConfirming(false);
                        setConfirmation("");
                        setError(null);
                      }}
                    >
                      <Bi en={copy.cancel.en} ar={copy.cancel.en} />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={pending || !titleMatches}
                      onClick={remove}
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                      <Bi
                        en={pending ? copy.deleting.en : copy.deleteButton.en}
                        ar={pending ? copy.deleting.en : copy.deleteButton.en}
                      />
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

export function StartAttemptButton({
  assessmentId,
  label,
  variant = "default",
  confirmation,
}: {
  assessmentId: string;
  label:
    | typeof assessmentsUi.actions.start
    | typeof assessmentsUi.actions.resume;
  variant?: "default" | "outline";
  confirmation?: StartConfirmation;
}) {
  const router = useRouter();
  const [error, setError] = useState<AssessmentErrorCode | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [pending, startTransition] = useTransition();

  const start = () => {
    setError(null);

    startTransition(async () => {
      const outcome = await startAttemptAction({
        assessment_id: assessmentId,
      });

      if (!outcome.ok || !outcome.redirectTo) {
        setError(outcome.error ?? "unknown");
        return;
      }

      setConfirming(false);
      router.push(outcome.redirectTo);
      router.refresh();
    });
  };

  return (
    <>
      <span className="inline-flex flex-col gap-1">
        <Button
          type="button"
          size="sm"
          variant={variant}
          disabled={pending}
          onClick={() => {
            if (confirmation) {
              setConfirming(true);
            } else {
              start();
            }
          }}
        >
          <Play aria-hidden="true" className="size-3.5" />
          <Bi
            en={pending ? assessmentsUi.actions.starting.en : label.en}
            ar={pending ? assessmentsUi.actions.starting.en : label.en}
          />
        </Button>
        {error ? (
          <span role="alert" className="text-[11px] text-destructive">
            <Bi
              en={assessmentErrorCopy[error].en}
              ar={assessmentErrorCopy[error].en}
            />
          </span>
        ) : null}
      </span>

      {confirming && confirmation ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={`start-title-${assessmentId}`}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-3 sm:items-center sm:p-6"
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-border bg-card p-4 shadow-xl sm:p-6">
            <h2
              id={`start-title-${assessmentId}`}
              className="text-base font-bold text-foreground"
            >
              <Bi
                en={assessmentsUi.strict.confirmationTitle.en}
                ar={assessmentsUi.strict.confirmationTitle.en}
              />
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              <Bi
                en={assessmentsUi.strict.confirmationIntro.en}
                ar={assessmentsUi.strict.confirmationIntro.en}
              />
            </p>

            {confirmation.strictWarning ? (
              <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100">
                <Bi
                  en={assessmentsUi.strict.warning.en}
                  ar={assessmentsUi.strict.warning.en}
                />
              </div>
            ) : null}

            <dl className="mt-4 space-y-2 text-sm">
              <div className="flex items-start justify-between gap-3">
                <dt className="text-muted-foreground">
                  <Bi
                    en={assessmentsUi.strict.timed.en}
                    ar={assessmentsUi.strict.timed.en}
                  />
                </dt>
                <dd className="text-end font-medium">
                  {confirmation.timeLimitMinutes}{" "}
                  <Bi
                    en={assessmentsUi.student.minutes.en}
                    ar={assessmentsUi.student.minutes.en}
                  />
                </dd>
              </div>
              <div className="flex items-start justify-between gap-3">
                <dt className="text-muted-foreground">
                  <Bi
                    en={assessmentsUi.strict.attempts.en}
                    ar={assessmentsUi.strict.attempts.en}
                  />
                </dt>
                <dd className="text-end font-medium tabular-nums">
                  {confirmation.attemptsUsed}/{confirmation.maxAttempts}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-3">
                <dt className="text-muted-foreground">
                  <Bi
                    en={
                      confirmation.leavingSubmits
                        ? assessmentsUi.strict.leaving.en
                        : assessmentsUi.strict.leavingNo.en
                    }
                    ar={
                      confirmation.leavingSubmits
                        ? assessmentsUi.strict.leaving.en
                        : assessmentsUi.strict.leavingNo.en
                    }
                  />
                </dt>
                <dd className="text-end font-medium">
                  <Bi
                    en={confirmation.leavingSubmits ? "Yes" : "No"}
                    ar={confirmation.leavingSubmits ? "نعم" : "لا"}
                  />
                </dd>
              </div>
              <div className="flex items-start justify-between gap-3">
                <dt className="text-muted-foreground">
                  <Bi
                    en={assessmentsUi.strict.resultsRule.en}
                    ar={assessmentsUi.strict.resultsRule.en}
                  />
                </dt>
                <dd className="text-end font-medium">
                  <Bi
                    en={resultsVisibilityCopy[confirmation.resultsVisibility].en}
                    ar={resultsVisibilityCopy[confirmation.resultsVisibility].en}
                  />
                </dd>
              </div>
            </dl>

            {confirmation.strictWarning ? (
              <p className="mt-4 text-xs text-muted-foreground">
                <Bi
                  en={assessmentsUi.strict.notFoolproof.en}
                  ar={assessmentsUi.strict.notFoolproof.en}
                />
              </p>
            ) : null}

            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => setConfirming(false)}
              >
                <Bi
                  en={assessmentsUi.strict.back.en}
                  ar={assessmentsUi.strict.back.en}
                />
              </Button>
              <Button type="button" size="sm" disabled={pending} onClick={start}>
                <Play aria-hidden="true" className="size-3.5" />
                <Bi
                  en={
                    pending
                      ? assessmentsUi.actions.starting.en
                      : assessmentsUi.strict.startConfirm.en
                  }
                  ar={
                    pending
                      ? assessmentsUi.actions.starting.en
                      : assessmentsUi.strict.startConfirm.en
                  }
                />
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

/**
 * Persistent cleanup notice for the assessments list. The detail page becomes a
 * 404 as soon as the database rows are gone, so this is where a teacher can
 * still see and retry file cleanup for an already-deleted assessment.
 */
export function AssessmentCleanupPanel({
  items,
}: {
  items: AssessmentCleanupQueueItem[];
}) {
  const router = useRouter();
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [error, setError] = useState<{
    assessmentId: string;
    code: AssessmentErrorCode;
  } | null>(null);
  const [, startTransition] = useTransition();

  if (items.length === 0) {
    return null;
  }

  const copy = assessmentsUi.deletion;

  const retry = (assessmentId: string) => {
    setRetryingId(assessmentId);
    setError(null);

    startTransition(async () => {
      const outcome = await retryAssessmentCleanupAction({
        assessment_id: assessmentId,
      });

      setRetryingId(null);

      if (!outcome.ok) {
        setError({
          assessmentId,
          code: outcome.error ?? "cleanup_incomplete",
        });
        return;
      }

      router.refresh();
    });
  };

  return (
    <section
      aria-labelledby="assessment-cleanup-panel"
      className="rounded-xl border border-destructive/30 bg-destructive/5 p-4"
    >
      <div className="flex items-start gap-3">
        <AlertTriangle
          aria-hidden="true"
          className="mt-0.5 size-5 shrink-0 text-destructive"
        />
        <div className="min-w-0 flex-1">
          <h2
            id="assessment-cleanup-panel"
            className="text-sm font-bold text-foreground"
          >
            <Bi en={copy.cleanupPanelTitle.en} ar={copy.cleanupPanelTitle.en} />
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            <Bi en={copy.cleanupPanelHint.en} ar={copy.cleanupPanelHint.en} />
          </p>
        </div>
      </div>

      <ul className="mt-3 space-y-2">
        {items.map((item) => (
          <li
            key={item.assessmentId}
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-card px-3 py-2"
          >
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                <Bi
                  en={copy.cleanupPanelAssessment.en}
                  ar={copy.cleanupPanelAssessment.en}
                />
              </p>
              <p className="break-all font-mono text-xs text-foreground">
                {item.assessmentId}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                <Bi
                  en={`${item.total} file(s) pending${
                    item.failed > 0 ? `, ${item.failed} failed` : ""
                  }`}
                  ar={`${item.total} ملف/ملفات معلقة${
                    item.failed > 0 ? `، ${item.failed} فشل` : ""
                  }`}
                />
              </p>
              {error?.assessmentId === item.assessmentId ? (
                <p role="alert" className="mt-1 text-xs text-destructive">
                  <Bi
                    en={assessmentErrorCopy[error.code].en}
                    ar={assessmentErrorCopy[error.code].en}
                  />
                </p>
              ) : null}
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={retryingId === item.assessmentId}
              onClick={() => retry(item.assessmentId)}
            >
              <RefreshCw
                aria-hidden="true"
                className={
                  retryingId === item.assessmentId
                    ? "size-3.5 animate-spin"
                    : "size-3.5"
                }
              />
              <Bi
                en={
                  retryingId === item.assessmentId
                    ? copy.retryingCleanup.en
                    : copy.retryCleanup.en
                }
                ar={
                  retryingId === item.assessmentId
                    ? copy.retryingCleanup.en
                    : copy.retryCleanup.en
                }
              />
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
