import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DISPLAY_TIME_ZONE,
  formatAdminDate,
  formatAdminDateTime,
} from "@/lib/students/format";
import {
  RESULTS_CSV_HEADERS,
  resultsCsvRows,
} from "@/lib/reporting/results-csv";
import { buildCsv } from "@/lib/reporting/csv";
import {
  buildSyncPayload,
  SHEET_HEADERS,
} from "@/lib/reporting/payload";
import type { ReportingAttemptRow } from "@/lib/data/reporting";

const root = process.cwd();
const ISO = "2026-12-08T14:30:00.000Z";

function reportingRow(
  overrides: Partial<ReportingAttemptRow> = {},
): ReportingAttemptRow {
  return {
    id: "66000000-0000-4000-8000-000000000001",
    assessment_id: "22000000-0000-4000-8000-000000000001",
    student_id: "33000000-0000-4000-8000-000000000001",
    attempt_number: 1,
    status: "graded",
    started_at: "2026-12-08T14:00:00.000Z",
    expires_at: "2026-12-08T14:30:00.000Z",
    submitted_at: ISO,
    score: 8,
    max_score: 10,
    percentage: 80,
    manual_review_status: "not_required",
    submission_reason: null,
    tab_hidden_count: 0,
    focus_loss_count: 0,
    signal_count: 0,
    assessment: {
      id: "22000000-0000-4000-8000-000000000001",
      title_en: "Unit 3 exam",
      title_ar: "اختبار الوحدة الثالثة",
      type: "exam",
      grading_mode: "automatic",
      results_visibility: "after_review",
      grade_id: "11000000-0000-4000-8000-000000000001",
    },
    student: {
      id: "33000000-0000-4000-8000-000000000001",
      full_name_en: "Sara Ahmed",
      full_name_ar: "سارة أحمد",
      student_number: "S-001",
      grade_id: "11000000-0000-4000-8000-000000000001",
      class_id: null,
      grade: null,
      class: null,
    },
    ...overrides,
  };
}

describe("shared date/time display helper", () => {
  it("formats morning times with AM", () => {
    expect(
      formatAdminDateTime("2026-12-08T09:05:00.000Z", { timeZone: "UTC" }),
    ).toBe("08 Dec 2026, 9:05 AM");
  });

  it("formats afternoon times with PM", () => {
    expect(
      formatAdminDateTime("2026-12-08T14:30:00.000Z", { timeZone: "UTC" }),
    ).toBe("08 Dec 2026, 2:30 PM");
  });

  it("formats evening times with PM", () => {
    expect(
      formatAdminDateTime("2026-12-08T21:15:00.000Z", { timeZone: "UTC" }),
    ).toBe("08 Dec 2026, 9:15 PM");
  });

  it("renders midnight as 12:00 AM", () => {
    expect(
      formatAdminDateTime("2026-12-08T00:00:00.000Z", { timeZone: "UTC" }),
    ).toBe("08 Dec 2026, 12:00 AM");
  });

  it("renders noon as 12:00 PM", () => {
    expect(
      formatAdminDateTime("2026-12-08T12:00:00.000Z", { timeZone: "UTC" }),
    ).toBe("08 Dec 2026, 12:00 PM");
  });

  it("never emits a 24-hour clock time", () => {
    const afternoon = formatAdminDateTime(ISO, { timeZone: "UTC" });

    expect(afternoon).not.toMatch(/\b(1[3-9]|2[0-3]):\d{2}\b/);
    expect(afternoon).toContain("PM");
  });

  it("converts UTC timestamps into the requested time zone", () => {
    expect(
      formatAdminDateTime("2026-12-08T12:30:00.000Z", {
        timeZone: "Africa/Cairo",
      }),
    ).toBe("08 Dec 2026, 2:30 PM");

    expect(
      formatAdminDateTime("2026-12-08T22:30:00.000Z", {
        timeZone: "Africa/Cairo",
      }),
    ).toBe("09 Dec 2026, 12:30 AM");
  });

  it("defaults to Africa/Cairo when no zone is supplied", () => {
    expect(DEFAULT_DISPLAY_TIME_ZONE).toBe("Africa/Cairo");
    expect(formatAdminDateTime(ISO)).toBe("08 Dec 2026, 4:30 PM");
    expect(formatAdminDateTime("2026-12-08T22:30:00.000Z")).toBe(
      "09 Dec 2026, 12:30 AM",
    );
  });

  it("renders Cairo midnight as 12:00 AM", () => {
    expect(formatAdminDateTime("2026-12-07T22:00:00.000Z")).toBe(
      "08 Dec 2026, 12:00 AM",
    );
  });

  it("renders Cairo noon as 12:00 PM", () => {
    expect(formatAdminDateTime("2026-12-08T10:00:00.000Z")).toBe(
      "08 Dec 2026, 12:00 PM",
    );
  });

  it("keeps the existing date-only format unchanged", () => {
    expect(formatAdminDate("2026-12-08T14:30:00.000Z", { timeZone: "UTC" })).toBe(
      "08 Dec 2026",
    );
  });

  it("defaults date-only displays to Africa/Cairo too", () => {
    expect(formatAdminDate("2026-12-08T22:30:00.000Z")).toBe("09 Dec 2026");
  });

  it("returns a dash for missing or invalid values", () => {
    expect(formatAdminDateTime(null)).toBe("—");
    expect(formatAdminDateTime(undefined)).toBe("—");
    expect(formatAdminDateTime("")).toBe("—");
    expect(formatAdminDateTime("not-a-date")).toBe("—");
    expect(formatAdminDate("not-a-date")).toBe("—");
  });
});

describe("stored timestamps stay ISO/UTC", () => {
  it("does not mutate the stored value while formatting it", () => {
    const stored = "2026-12-08T14:30:00.000Z";

    expect(formatAdminDateTime(stored, { timeZone: "Africa/Cairo" })).toBe(
      "08 Dec 2026, 4:30 PM",
    );
    expect(stored).toBe("2026-12-08T14:30:00.000Z");
  });

  it("keeps the CSV Submitted at column machine-readable", () => {
    const rows = resultsCsvRows([reportingRow()]);
    const submittedIndex = RESULTS_CSV_HEADERS.indexOf("Submitted at");

    expect(rows[0][submittedIndex]).toBe(ISO);

    const csv = buildCsv(RESULTS_CSV_HEADERS, rows);

    expect(csv).toContain(ISO);
    expect(csv).not.toMatch(/\b(AM|PM)\b/);
  });

  it("keeps Google Sheets start and submission times ISO", () => {
    const payload = buildSyncPayload({
      attempt: {
        id: "66000000-0000-4000-8000-000000000001",
        attempt_number: 1,
        started_at: "2026-12-08T14:00:00.000Z",
        submitted_at: ISO,
        status: "graded",
        score: 8,
        max_score: 10,
        percentage: 80,
        manual_review_status: "not_required",
      },
      assessment: {
        title_en: "Unit 3 exam",
        title_ar: "اختبار الوحدة الثالثة",
        type: "exam",
        grading_mode: "automatic",
        results_visibility: "after_review",
        time_limit_minutes: 30,
      },
      student: {
        id: "33000000-0000-4000-8000-000000000001",
        full_name_en: "Sara Ahmed",
        full_name_ar: "سارة أحمد",
        email: "sara@example.com",
        student_number: "S-001",
        grade_name_en: "Grade 10",
        grade_name_ar: "الصف العاشر",
        class_name_en: null,
        class_name_ar: null,
      },
      feedback: [],
    });

    expect(payload[SHEET_HEADERS.indexOf("Start time")]).toBe(
      "2026-12-08T14:00:00.000Z",
    );
    expect(payload[SHEET_HEADERS.indexOf("Submission time")]).toBe(ISO);
  });
});

describe("every time-displaying surface uses the shared helper", () => {
  const surfaces = [
    "src/app/(app)/student/page.tsx",
    "src/app/(app)/student/assessments/page.tsx",
    "src/app/(app)/student/assessments/[id]/page.tsx",
    "src/app/(app)/student/assessments/[id]/attempt/[attemptId]/result/page.tsx",
    "src/app/(app)/student/resources/[id]/page.tsx",
    "src/app/(app)/teacher/page.tsx",
    "src/app/(app)/teacher/assessments/page.tsx",
    "src/app/(app)/teacher/assessments/[id]/page.tsx",
    "src/app/(app)/teacher/assessments/[id]/results/page.tsx",
    "src/app/(app)/teacher/assessments/[id]/results/[attemptId]/page.tsx",
    "src/app/(app)/teacher/assessments/[id]/results/[attemptId]/answers/page.tsx",
    "src/app/(app)/teacher/assessments/import/page.tsx",
    "src/app/(app)/teacher/reporting/page.tsx",
    "src/app/(app)/teacher/resources/[id]/page.tsx",
    "src/app/(app)/teacher/students/[id]/page.tsx",
    "src/app/(app)/teacher/staff/page.tsx",
    "src/app/(app)/teacher/staff/[id]/page.tsx",
    "src/components/reporting/attempts-table.tsx",
  ];

  it.each(surfaces)("%s renders times through formatAdminDateTime", (file) => {
    const source = readFileSync(join(root, file), "utf-8");

    expect(source).toContain("formatAdminDateTime");
  });

  it("has no other ad-hoc clock formatting in application source", () => {
    const sourceRoot = join(root, "src");
    const sharedHelper = join(sourceRoot, "lib", "students", "format.ts");
    const forbidden =
      /toLocaleTimeString|toLocaleDateString|toLocaleString|Intl\.DateTimeFormat/;

    for (const file of walk(sourceRoot)) {
      if (file === sharedHelper || !/\.(ts|tsx)$/.test(file)) {
        continue;
      }

      const source = readFileSync(file, "utf-8");

      expect(
        forbidden.test(source),
        `${relative(root, file)} should use the shared date/time helper`,
      ).toBe(false);
    }
  });
});

function walk(directory: string): string[] {
  const entries: string[] = [];

  for (const entry of readdirSync(directory)) {
    const fullPath = join(directory, entry);

    if (statSync(fullPath).isDirectory()) {
      entries.push(...walk(fullPath));
    } else {
      entries.push(fullPath);
    }
  }

  return entries;
}
