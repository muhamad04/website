import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function source(path: string): string {
  return readFileSync(join(process.cwd(), path), "utf8");
}

/**
 * These are integration guards: the actual rows are removed by the SQL
 * migration, and every surface below reads those rows at request time. The
 * assertions keep the not-found branches and the request-time reads in place.
 */
describe("assessment deletion surfaces", () => {
  it("keeps old teacher and student assessment URLs on the not-found path", () => {
    const teacherDetail = source(
      "src/app/(app)/teacher/assessments/[id]/page.tsx",
    );
    expect(teacherDetail).toMatch(
      /const detail = await getAssessmentDetail\(id\);[\s\S]*?if \(!detail\) \{[\s\S]*?notFound\(\);/,
    );

    const teacherResults = source(
      "src/app/(app)/teacher/assessments/[id]/results/page.tsx",
    );
    expect(teacherResults).toMatch(
      /const assessment = await getTeacherAssessmentById\(id\);[\s\S]*?if \(!assessment\) \{[\s\S]*?notFound\(\);/,
    );

    const studentDetail = source(
      "src/app/(app)/student/assessments/[id]/page.tsx",
    );
    expect(studentDetail).toMatch(
      /const assessment = await getStudentAssessmentOverviewRow\(id\);[\s\S]*?if \(!assessment\) \{[\s\S]*?notFound\(\);/,
    );

    const gradingDetail = source(
      "src/app/(app)/teacher/assessments/[id]/results/[attemptId]/page.tsx",
    );
    expect(gradingDetail).toMatch(
      /const data = await getAttemptForGrading\(attemptId\);[\s\S]*?if \(!data \|\| data\.attempt\.assessment_id !== id\) \{[\s\S]*?notFound\(\);/,
    );
  });

  it("reads teacher lists, student lists, dashboards and exports at request time", () => {
    const teacherList = source("src/app/(app)/teacher/assessments/page.tsx");
    expect(teacherList).toContain("listTeacherAssessments(filters)");
    expect(teacherList).toContain("listPendingAssessmentCleanup()");
    expect(teacherList).toContain("<AssessmentCleanupPanel");

    const assessmentData = source("src/lib/data/assessments.ts");
    expect(assessmentData).toContain('rpc("student_assessment_overview")');

    const reporting = source("src/lib/data/reporting.ts");
    expect(reporting).toContain('.from("attempts")');
    expect(reporting).toContain('.from("assessments")');

    const exportRoute = source(
      "src/app/(app)/teacher/results/export/route.ts",
    );
    expect(exportRoute).toContain("getTeacherResultsForExport(filters)");
    expect(exportRoute).toContain("export const dynamic = \"force-dynamic\"");
  });

  it("loads the server-derived deletion counts on the detail page", () => {
    const teacherDetail = source(
      "src/app/(app)/teacher/assessments/[id]/page.tsx",
    );
    expect(teacherDetail).toContain("getAssessmentDeletionSummary(detail.id)");
    expect(teacherDetail).toContain("<AssessmentDangerZone");
  });
});
