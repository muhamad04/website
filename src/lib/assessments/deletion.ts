import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import type {
  AssessmentCleanupQueueItem,
  AssessmentCleanupResult,
} from "@/lib/domain/types";

/**
 * Post-commit Storage cleanup for permanent assessment deletion.
 *
 * The database RPC records exact object paths in
 * public.assessment_deletion_cleanup before it removes the assessment rows.
 * This module removes those objects with the service-role client, marks each
 * path deleted, and leaves failures in the queue so a later retry can finish.
 *
 * Every query is scoped by assessment_id. The caller cannot supply a path,
 * bucket or table name, so a forged assessment ID can only touch queue rows
 * that the database already created for that assessment.
 */

const CLEANUP_TABLE = "assessment_deletion_cleanup";
const CHUNK_SIZE = 100;
const MAX_ROWS_PER_RUN = 1000;
const REMOVE_ATTEMPTS = 2;
/** How many metadata lookups run at once while confirming removals. */
const VERIFY_CONCURRENCY = 10;

/**
 * Storage remove() can answer 200 while the object survives. These messages are
 * deliberately fixed and path-free: they are written to the service-role queue
 * and shown to staff through the incomplete-cleanup counts.
 */
const STILL_PRESENT_ERROR = "storage object still exists after removal";
const VERIFICATION_FAILED_ERROR = "storage object absence could not be verified";

type CleanupRow = {
  id: string;
  bucket_id: string;
  object_path: string;
  status: string;
  attempts: number;
};

type ObjectAbsenceCheck = { absent: true } | { absent: false; error: string };

type StorageLookupError = {
  message?: string;
  status?: number;
  statusCode?: string;
  code?: string;
};

type AdminClient = ReturnType<typeof createAdminClient>;

function emptyResult(found: boolean): AssessmentCleanupResult {
  return {
    found,
    removed: 0,
    pending: 0,
    failed: 0,
    complete: false,
  };
}

function safeError(message: string | undefined): string {
  return (message ?? "storage_remove_failed")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];

  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }

  return chunks;
}

/** A 404 / NoSuchKey from Storage is the only proof that an object is gone. */
function isMissingObjectError(error: StorageLookupError): boolean {
  if (error.code === "NoSuchKey") {
    return true;
  }

  if (typeof error.status === "number") {
    return error.status === 404;
  }

  if (error.statusCode) {
    return error.statusCode === "404";
  }

  // Older clients only surfaced the Storage message. Keep this exact so an
  // unrelated failure (for example a 503) can never look like a deletion.
  return /^object not found$/i.test((error.message ?? "").trim());
}

/**
 * Confirms one exact object is absent. A successful remove() is not enough:
 * the queue row may only be marked deleted after this lookup reports 404.
 * A missing object, an unavailable endpoint or any other error all leave the
 * row in the queue so the retry action can try again.
 */
async function checkObjectAbsent(
  admin: AdminClient,
  bucketId: string,
  objectPath: string,
): Promise<ObjectAbsenceCheck> {
  try {
    const { data: stillExists, error } = await admin.storage
      .from(bucketId)
      .exists(objectPath);

    if (!error) {
      return stillExists
        ? { absent: false, error: STILL_PRESENT_ERROR }
        : { absent: true };
    }

    if (isMissingObjectError(error)) {
      return { absent: true };
    }

    return { absent: false, error: VERIFICATION_FAILED_ERROR };
  } catch (error) {
    // Some client versions throw the 404 instead of returning it.
    if (
      typeof error === "object" &&
      error !== null &&
      isMissingObjectError(error as StorageLookupError)
    ) {
      return { absent: true };
    }

    return { absent: false, error: VERIFICATION_FAILED_ERROR };
  }
}

async function verifyObjectsAbsent(
  admin: AdminClient,
  bucketId: string,
  rows: CleanupRow[],
): Promise<Array<{ row: CleanupRow; result: ObjectAbsenceCheck }>> {
  const outcomes: Array<{ row: CleanupRow; result: ObjectAbsenceCheck }> = [];

  for (const group of chunk(rows, VERIFY_CONCURRENCY)) {
    const results = await Promise.all(
      group.map((row) => checkObjectAbsent(admin, bucketId, row.object_path)),
    );

    group.forEach((row, index) => {
      outcomes.push({ row, result: results[index] });
    });
  }

  return outcomes;
}

async function markDeleted(
  admin: AdminClient,
  assessmentId: string,
  rows: CleanupRow[],
): Promise<number> {
  if (rows.length === 0) {
    return 0;
  }

  const { error } = await admin
    .from(CLEANUP_TABLE)
    .update({
      status: "deleted",
      last_error: null,
      updated_at: new Date().toISOString(),
    })
    .eq("assessment_id", assessmentId)
    .in(
      "id",
      rows.map((row) => row.id),
    );

  if (error) {
    console.error("assessment cleanup status update failed", error.message);
    return 0;
  }

  return rows.length;
}

async function markFailed(
  admin: AdminClient,
  assessmentId: string,
  rows: CleanupRow[],
  message: string,
): Promise<number> {
  if (rows.length === 0) {
    return 0;
  }

  const byAttempts = new Map<number, CleanupRow[]>();

  for (const row of rows) {
    const bucket = byAttempts.get(row.attempts) ?? [];
    bucket.push(row);
    byAttempts.set(row.attempts, bucket);
  }

  let updated = 0;

  for (const [attempts, group] of byAttempts) {
    const { error } = await admin
      .from(CLEANUP_TABLE)
      .update({
        status: "failed",
        attempts: attempts + 1,
        last_error: safeError(message),
        updated_at: new Date().toISOString(),
      })
      .eq("assessment_id", assessmentId)
      .eq("attempts", attempts)
      .in(
        "id",
        group.map((row) => row.id),
      );

    if (error) {
      console.error("assessment cleanup failure update failed", error.message);
    } else {
      updated += group.length;
    }
  }

  return updated;
}

export async function processAssessmentDeletionCleanup(
  assessmentId: string,
): Promise<AssessmentCleanupResult> {
  let admin: AdminClient;

  try {
    admin = createAdminClient();
  } catch (error) {
    console.error(
      "assessment cleanup unavailable",
      error instanceof Error ? error.message : "unknown error",
    );
    return emptyResult(false);
  }

  const { data: anyRow, error: existenceError } = await admin
    .from(CLEANUP_TABLE)
    .select("id")
    .eq("assessment_id", assessmentId)
    .limit(1);

  if (existenceError) {
    console.error(
      "assessment cleanup queue lookup failed",
      existenceError.message,
    );
    return emptyResult(false);
  }

  const found = (anyRow ?? []).length > 0;

  if (!found) {
    return {
      found: false,
      removed: 0,
      pending: 0,
      failed: 0,
      complete: true,
    };
  }

  const { data, error } = await admin
    .from(CLEANUP_TABLE)
    .select("id, bucket_id, object_path, status, attempts")
    .eq("assessment_id", assessmentId)
    .in("status", ["pending", "failed"])
    // Pending rows (attempts = 0) go before repeatedly failed rows so a bad
    // object cannot starve the rest of the queue.
    .order("attempts", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(MAX_ROWS_PER_RUN);

  if (error) {
    console.error("assessment cleanup queue read failed", error.message);
    return emptyResult(true);
  }

  const rows = (data ?? []) as unknown as CleanupRow[];
  let removed = 0;
  let failed = 0;

  const byBucket = new Map<string, CleanupRow[]>();

  for (const row of rows) {
    const bucket = byBucket.get(row.bucket_id) ?? [];
    bucket.push(row);
    byBucket.set(row.bucket_id, bucket);
  }

  for (const [bucketId, bucketRows] of byBucket) {
    for (const batch of chunk(bucketRows, CHUNK_SIZE)) {
      const paths = batch.map((row) => row.object_path);
      let lastError: string | undefined;

      for (let attempt = 0; attempt < REMOVE_ATTEMPTS; attempt += 1) {
        try {
          const { error: removeError } = await admin.storage
            .from(bucketId)
            .remove(paths);

          if (!removeError) {
            lastError = undefined;
            break;
          }

          lastError = removeError.message;
        } catch (error) {
          lastError = error instanceof Error ? error.message : "unknown error";
        }
      }

      if (lastError) {
        failed += await markFailed(admin, assessmentId, batch, lastError);
        continue;
      }

      // remove() returning no error is not proof. Confirm every exact object
      // with a metadata lookup and only then mark it deleted.
      const outcomes = await verifyObjectsAbsent(admin, bucketId, batch);
      const confirmed: CleanupRow[] = [];
      const failures = new Map<string, CleanupRow[]>();

      for (const { row, result } of outcomes) {
        if (result.absent) {
          confirmed.push(row);
          continue;
        }

        const group = failures.get(result.error) ?? [];
        group.push(row);
        failures.set(result.error, group);
      }

      removed += await markDeleted(admin, assessmentId, confirmed);

      for (const [message, rowsToFail] of failures) {
        failed += await markFailed(
          admin,
          assessmentId,
          rowsToFail,
          message,
        );
      }
    }
  }

  const { count, error: countError } = await admin
    .from(CLEANUP_TABLE)
    .select("id", { count: "exact", head: true })
    .eq("assessment_id", assessmentId)
    .in("status", ["pending", "failed"]);

  if (countError) {
    console.error("assessment cleanup count failed", countError.message);
  }

  const pending = count ?? Math.max(0, rows.length - removed - failed);

  return {
    found: true,
    removed,
    pending,
    failed,
    complete: pending === 0,
  };
}

/**
 * Lists assessments whose database rows are already gone but whose Storage
 * objects still need removal. This keeps the retry control reachable after the
 * detail page itself becomes a 404. Only IDs and counts leave this module; the
 * object paths stay in the service-role queue.
 */
export async function listPendingAssessmentCleanup(
  limit = 20,
): Promise<AssessmentCleanupQueueItem[]> {
  let admin: AdminClient;

  try {
    admin = createAdminClient();
  } catch (error) {
    console.error(
      "assessment cleanup queue unavailable",
      error instanceof Error ? error.message : "unknown error",
    );
    return [];
  }

  const { data, error } = await admin
    .from(CLEANUP_TABLE)
    .select("assessment_id, status, updated_at")
    .in("status", ["pending", "failed"])
    .order("updated_at", { ascending: true })
    .limit(MAX_ROWS_PER_RUN);

  if (error) {
    console.error("assessment cleanup queue list failed", error.message);
    return [];
  }

  const groups = new Map<
    string,
    { pending: number; failed: number; oldestUpdate: string }
  >();

  for (const row of (data ?? []) as unknown as Array<{
    assessment_id: string;
    status: string;
    updated_at: string;
  }>) {
    const current = groups.get(row.assessment_id) ?? {
      pending: 0,
      failed: 0,
      oldestUpdate: row.updated_at,
    };

    if (row.status === "failed") {
      current.failed += 1;
    } else {
      current.pending += 1;
    }

    if (row.updated_at < current.oldestUpdate) {
      current.oldestUpdate = row.updated_at;
    }

    groups.set(row.assessment_id, current);
  }

  return [...groups.entries()]
    .sort((left, right) => left[1].oldestUpdate.localeCompare(right[1].oldestUpdate))
    .slice(0, Math.max(0, limit))
    .map(([assessmentId, counts]) => ({
      assessmentId,
      pending: counts.pending,
      failed: counts.failed,
      total: counts.pending + counts.failed,
    }));
}
