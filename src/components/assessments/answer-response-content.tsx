import { Paperclip } from "lucide-react";
import { Bi } from "@/components/bilingual";
import type { AnswerDisplay } from "@/lib/assessments/answer-display";
import { cn } from "@/lib/utils";

/**
 * Renders a resolved answer consistently for students and teachers. The
 * question-specific work lives in `describeAnswerResponse`; this component only
 * chooses the text, matching lines, file link or empty-state label.
 */
export function AnswerResponseContent({
  display,
  emptyLabel,
  fileLabel,
  linesClassName,
}: {
  display: AnswerDisplay;
  emptyLabel: string;
  fileLabel: string;
  linesClassName?: string;
}) {
  return (
    <>
      {display.text ? (
        <p className="mt-1 whitespace-pre-wrap text-foreground">
          <Bi en={display.text} ar="" hideSeparator />
        </p>
      ) : null}

      {display.lines.length > 0 ? (
        <ul className={cn("mt-1 space-y-1", linesClassName)}>
          {display.lines.map((line, index) => (
            <li key={index} className="text-foreground">
              <Bi en={line} ar="" hideSeparator />
            </li>
          ))}
        </ul>
      ) : null}

      {display.fileUrl ? (
        <p className="mt-1 inline-flex items-center gap-2">
          <Paperclip aria-hidden="true" className="size-4" />
          <a
            href={display.fileUrl}
            target="_blank"
            rel="noreferrer"
            className="font-semibold text-primary underline underline-offset-2"
          >
            <Bi en={fileLabel} ar="" hideSeparator />
          </a>
        </p>
      ) : null}

      {!display.hasResponse ? (
        <p className="mt-1 text-muted-foreground">
          <Bi en={emptyLabel} ar="" hideSeparator />
        </p>
      ) : null}
    </>
  );
}
