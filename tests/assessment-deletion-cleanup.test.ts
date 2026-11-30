import { beforeEach, describe, expect, it, vi } from "vitest";

type CleanupRow = {
  id: string;
  assessment_id: string;
  bucket_id: string;
  object_path: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

const ASSESSMENT = "44000000-0000-4000-8000-000000000001";
const OTHER = "44000000-0000-4000-8000-000000000099";

const state = vi.hoisted(() => ({
  rows: [] as CleanupRow[],
  removeCalls: [] as Array<{ bucket: string; paths: string[] }>,
  existsCalls: [] as Array<{ bucket: string; path: string }>,
  /** Objects the fake Storage still holds. */
  present: new Set<string>(),
  failNext: 0,
  failAll: false,
  /** Simulates a 200 from remove() that leaves every object in place. */
  removeLies: false,
  /** Simulates the existence lookup itself being unavailable. */
  existsUnavailable: false,
}));

vi.mock("@/lib/supabase/admin", () => {
  type Filter = { kind: "eq" | "in"; column: string; value: unknown };

  function matches(row: Record<string, unknown>, filters: Filter[]): boolean {
    return filters.every((filter) => {
      if (filter.kind === "eq") {
        return row[filter.column] === filter.value;
      }

      return (filter.value as unknown[]).includes(row[filter.column]);
    });
  }

  function makeQuery(table: string) {
    const filters: Filter[] = [];
    let operation: "select" | "update" = "select";
    let payload: Record<string, unknown> | null = null;
    let selectOptions: { count?: string; head?: boolean } | null = null;
    let limitValue: number | null = null;

    const builder = {
      select: (_columns: string, options?: { count?: string; head?: boolean }) => {
        operation = "select";
        selectOptions = options ?? null;
        return builder;
      },
      update: (next: Record<string, unknown>) => {
        operation = "update";
        payload = next;
        return builder;
      },
      eq: (column: string, value: unknown) => {
        filters.push({ kind: "eq", column, value });
        return builder;
      },
      in: (column: string, value: unknown[]) => {
        filters.push({ kind: "in", column, value });
        return builder;
      },
      order: () => builder,
      limit: (value: number) => {
        limitValue = value;
        return builder;
      },
      then: (
        resolve: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => {
        try {
          const rows =
            table === "assessment_deletion_cleanup"
              ? (state.rows as unknown as Array<Record<string, unknown>>).filter(
                  (row) => matches(row, filters),
                )
              : [];

          if (operation === "update") {
            for (const row of rows) {
              Object.assign(row, payload);
            }

            return Promise.resolve({ error: null }).then(resolve, reject);
          }

          if (selectOptions?.head && selectOptions?.count === "exact") {
            return Promise.resolve({ count: rows.length, error: null }).then(
              resolve,
              reject,
            );
          }

          const data = limitValue ? rows.slice(0, limitValue) : rows;
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        } catch (error) {
          return Promise.reject(error).then(resolve, reject);
        }
      },
    };

    return builder;
  }

  return {
    createAdminClient: () => ({
      from: makeQuery,
      storage: {
        from: (bucket: string) => ({
          remove: async (paths: string[]) => {
            state.removeCalls.push({ bucket, paths: [...paths] });

            if (state.failAll || state.failNext > 0) {
              if (state.failNext > 0) {
                state.failNext -= 1;
              }

              return {
                error: {
                  message: "storage unavailable (503)",
                  status: 503,
                  statusCode: "503",
                },
              };
            }

            if (!state.removeLies) {
              for (const path of paths) {
                state.present.delete(path);
              }
            }

            return { error: null };
          },
          exists: async (path: string) => {
            state.existsCalls.push({ bucket, path });

            if (state.existsUnavailable) {
              throw new Error("staging simulated storage outage (503)");
            }

            if (state.present.has(path)) {
              return { data: true, error: null };
            }

            return {
              data: false,
              error: {
                message: "Object not found",
                status: 404,
                statusCode: "404",
              },
            };
          },
        }),
      },
    }),
  };
});

import {
  listPendingAssessmentCleanup,
  processAssessmentDeletionCleanup,
} from "@/lib/assessments/deletion";

function cleanupRow(
  assessmentId: string,
  index: number,
  options: {
    bucket?: string;
    status?: string;
    attempts?: number;
  } = {},
): CleanupRow {
  return {
    id: `${assessmentId}-${index}`,
    assessment_id: assessmentId,
    bucket_id: options.bucket ?? "assessment-submissions",
    object_path: `${assessmentId}/attempt-${index}/file-${index}.pdf`,
    status: options.status ?? "pending",
    attempts: options.attempts ?? 0,
    last_error: null,
    created_at: new Date(2026, 0, 1, 0, 0, index).toISOString(),
    updated_at: new Date(2026, 0, 1, 0, 0, index).toISOString(),
  };
}

function storeObjects(...rows: CleanupRow[]): void {
  for (const row of rows) {
    state.present.add(row.object_path);
  }
}

beforeEach(() => {
  state.rows = [];
  state.removeCalls = [];
  state.existsCalls = [];
  state.present = new Set<string>();
  state.failNext = 0;
  state.failAll = false;
  state.removeLies = false;
  state.existsUnavailable = false;
});

describe("processAssessmentDeletionCleanup", () => {
  it("removes only the selected assessment's recorded objects", async () => {
    const targetOne = cleanupRow(ASSESSMENT, 1);
    const targetTwo = cleanupRow(ASSESSMENT, 2);
    const unrelated = cleanupRow(OTHER, 3);

    state.rows = [targetOne, targetTwo, unrelated];
    storeObjects(targetOne, targetTwo, unrelated);

    const result = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(result.found).toBe(true);
    expect(result.complete).toBe(true);
    expect(result.removed).toBe(2);
    expect(state.removeCalls).toHaveLength(1);
    expect(state.removeCalls[0].paths).toEqual([
      targetOne.object_path,
      targetTwo.object_path,
    ]);
    expect(state.existsCalls.map((call) => call.path)).toEqual([
      targetOne.object_path,
      targetTwo.object_path,
    ]);
    expect(state.rows.filter((row) => row.assessment_id === OTHER)[0].status).toBe(
      "pending",
    );
    // Unrelated data is never deleted or even looked up.
    expect(state.present.has(unrelated.object_path)).toBe(true);
    expect(state.existsCalls.map((call) => call.path)).not.toContain(
      unrelated.object_path,
    );
  });

  it("batches large removals without losing paths", async () => {
    state.rows = Array.from({ length: 250 }, (_, index) =>
      cleanupRow(ASSESSMENT, index),
    );
    storeObjects(...state.rows);

    const result = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(result.complete).toBe(true);
    expect(state.removeCalls.map((call) => call.paths.length)).toEqual([
      100, 100, 50,
    ]);
    expect(state.existsCalls).toHaveLength(250);
  });

  it("confirms absence after a successful removal before marking a row deleted", async () => {
    const row = cleanupRow(ASSESSMENT, 1);
    state.rows = [row];
    storeObjects(row);

    const result = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(result).toEqual({
      found: true,
      removed: 1,
      pending: 0,
      failed: 0,
      complete: true,
    });
    expect(state.removeCalls).toHaveLength(1);
    expect(state.existsCalls).toEqual([
      { bucket: "assessment-submissions", path: row.object_path },
    ]);
    expect(state.rows[0].status).toBe("deleted");
    expect(state.rows[0].last_error).toBeNull();
  });

  it("retries a transient Storage failure", async () => {
    const row = cleanupRow(ASSESSMENT, 1);
    state.rows = [row];
    storeObjects(row);
    state.failNext = 1;

    const result = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(result.complete).toBe(true);
    expect(result.removed).toBe(1);
    expect(state.removeCalls).toHaveLength(2);
    expect(state.existsCalls).toHaveLength(1);
  });

  it("marks a Storage 503 failure as failed and keeps the row for retry", async () => {
    state.rows = [cleanupRow(ASSESSMENT, 1)];
    state.failAll = true;

    const result = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(result.complete).toBe(false);
    expect(result.removed).toBe(0);
    expect(result.pending).toBe(1);
    expect(result.failed).toBe(1);
    expect(state.removeCalls).toHaveLength(2);
    expect(state.existsCalls).toHaveLength(0);
    expect(state.rows[0].status).toBe("failed");
    expect(state.rows[0].attempts).toBe(1);
    expect(state.rows[0].last_error).toContain("503");
  });

  it("fails the row when Storage answers 200 but the object still exists", async () => {
    const row = cleanupRow(ASSESSMENT, 1);
    state.rows = [row];
    storeObjects(row);
    state.removeLies = true;

    const result = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(result.complete).toBe(false);
    expect(result.removed).toBe(0);
    expect(result.pending).toBe(1);
    expect(result.failed).toBe(1);
    expect(state.removeCalls).toHaveLength(1);
    expect(state.existsCalls).toEqual([
      { bucket: "assessment-submissions", path: row.object_path },
    ]);
    expect(state.rows[0].status).toBe("failed");
    expect(state.rows[0].attempts).toBe(1);
    expect(state.rows[0].last_error).toContain("still exists");
    expect(state.present.has(row.object_path)).toBe(true);

    // The incomplete-cleanup panel reads this list; the file must appear there.
    await expect(listPendingAssessmentCleanup()).resolves.toEqual([
      { assessmentId: ASSESSMENT, pending: 0, failed: 1, total: 1 },
    ]);
  });

  it("fails the row when absence cannot be verified", async () => {
    const row = cleanupRow(ASSESSMENT, 1);
    state.rows = [row];
    storeObjects(row);
    state.existsUnavailable = true;

    const result = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(result.complete).toBe(false);
    expect(result.removed).toBe(0);
    expect(result.failed).toBe(1);
    expect(state.rows[0].status).toBe("failed");
    expect(state.rows[0].attempts).toBe(1);
    expect(state.rows[0].last_error).toContain("could not be verified");
  });

  it("retries a failed row and completes once absence is confirmed", async () => {
    const row = cleanupRow(ASSESSMENT, 1);
    state.rows = [row];
    storeObjects(row);
    state.removeLies = true;

    const first = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(first.complete).toBe(false);
    expect(state.rows[0].status).toBe("failed");

    state.removeLies = false;
    const second = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(second).toEqual({
      found: true,
      removed: 1,
      pending: 0,
      failed: 0,
      complete: true,
    });
    expect(state.rows[0].status).toBe("deleted");
    expect(state.rows[0].last_error).toBeNull();
    expect(state.present.has(row.object_path)).toBe(false);
    expect(state.removeCalls).toHaveLength(2);
  });

  it("repeated deletion is idempotent after verified cleanup", async () => {
    const row = cleanupRow(ASSESSMENT, 1);
    state.rows = [row];
    storeObjects(row);

    const first = await processAssessmentDeletionCleanup(ASSESSMENT);
    const second = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(first.complete).toBe(true);
    expect(second).toEqual({
      found: true,
      removed: 0,
      pending: 0,
      failed: 0,
      complete: true,
    });
    expect(state.removeCalls).toHaveLength(1);
    expect(state.existsCalls).toHaveLength(1);
    expect(state.rows[0].status).toBe("deleted");
  });

  it("returns found=false when the assessment has no queue rows", async () => {
    const result = await processAssessmentDeletionCleanup(ASSESSMENT);

    expect(result).toEqual({
      found: false,
      removed: 0,
      pending: 0,
      failed: 0,
      complete: true,
    });
    expect(state.removeCalls).toHaveLength(0);
  });
});

describe("listPendingAssessmentCleanup", () => {
  it("groups pending and failed rows by assessment without exposing paths", async () => {
    state.rows = [
      cleanupRow(ASSESSMENT, 1, { status: "pending" }),
      cleanupRow(ASSESSMENT, 2, { status: "failed" }),
      cleanupRow(OTHER, 3, { status: "pending" }),
    ];

    const result = await listPendingAssessmentCleanup();

    expect(result).toEqual([
      { assessmentId: ASSESSMENT, pending: 1, failed: 1, total: 2 },
      { assessmentId: OTHER, pending: 1, failed: 0, total: 1 },
    ]);
    expect(JSON.stringify(result)).not.toContain("object_path");
    expect(JSON.stringify(result)).not.toContain(".pdf");
  });

  it("returns an empty list when nothing is waiting", async () => {
    await expect(listPendingAssessmentCleanup()).resolves.toEqual([]);
  });
});
