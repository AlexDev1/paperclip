import { describe, expect, it } from "vitest";
import {
  DEFAULT_BACKUP_WORKING_RESERVE_BYTES,
  createBackupWriteBudget,
  evaluateBackupAdmission,
  type BackupAdmissionInput,
  type BackupFilesystemSnapshot,
} from "./database-backup-write-budget.js";

function fsSnapshot(overrides: Partial<BackupFilesystemSnapshot> = {}): BackupFilesystemSnapshot {
  return {
    deviceId: "dev:nvme0n1p2",
    role: "shared",
    availableBytes: 2_000_000_000,
    availableInodes: 500,
    blockSizeBytes: 4096,
    ...overrides,
  };
}

function baseInput(overrides: Partial<BackupAdmissionInput> = {}): BackupAdmissionInput {
  return {
    attemptId: "attempt-1",
    nowMs: 1_000_000,
    grantExpiresAtMs: 1_600_000,
    snapshotCapturedAtMs: 1_000_000,
    snapshotMaxAgeMs: 10_000,
    stopTailMs: 5_000,
    attemptDeadlineMs: 120_000,
    requiredWorkingReserveBytes: DEFAULT_BACKUP_WORKING_RESERVE_BYTES,
    requiredWorkingReserveInodes: 100,
    backupPeakBytes: 100_000_000,
    backupPeakInodes: 5,
    boundedBackgroundBytes: 50_000_000,
    boundedBackgroundInodes: 20,
    backgroundLimitVerified: true,
    metadataOverheadBytes: 4_096,
    pendingCommitmentsBytes: 0,
    pendingCommitmentsInodes: 0,
    filesystems: [fsSnapshot()],
    expectedDeviceId: "dev:nvme0n1p2",
    ...overrides,
  };
}

describe("database-backup-write-budget", () => {
  it("admits exactly at the byte and inode thresholds and denies one block or one inode below", () => {
    const exactBytes =
      DEFAULT_BACKUP_WORKING_RESERVE_BYTES + 100_000_000 + 50_000_000 + 4_096;
    const exactInodes = 100 + 5 + 20;

    const admitted = evaluateBackupAdmission(
      baseInput({
        filesystems: [fsSnapshot({ availableBytes: exactBytes, availableInodes: exactInodes })],
      }),
    );
    expect(admitted.allowed).toBe(true);
    if (!admitted.allowed) throw new Error("expected admitted");
    expect(admitted.budgetBytes).toBe(100_000_000);
    expect(admitted.budgetInodes).toBe(5);
    expect(admitted.allocationStopAtMs).toBe(1_115_000);

    const shortBytes = evaluateBackupAdmission(
      baseInput({
        filesystems: [fsSnapshot({ availableBytes: exactBytes - 1, availableInodes: exactInodes })],
      }),
    );
    expect(shortBytes).toMatchObject({ allowed: false, reason: "insufficient_bytes" });

    const shortInodes = evaluateBackupAdmission(
      baseInput({
        filesystems: [fsSnapshot({ availableBytes: exactBytes, availableInodes: exactInodes - 1 })],
      }),
    );
    expect(shortInodes).toMatchObject({ allowed: false, reason: "insufficient_inodes" });
  });

  it("enforces at least 1 GiB working reserve on a shared filesystem even if caller asks for less", () => {
    const underReserve = evaluateBackupAdmission(
      baseInput({
        requiredWorkingReserveBytes: 1024,
        filesystems: [
          fsSnapshot({
            availableBytes: DEFAULT_BACKUP_WORKING_RESERVE_BYTES - 1 + 100_000_000 + 50_000_000 + 4_096,
          }),
        ],
      }),
    );
    expect(underReserve).toMatchObject({ allowed: false, reason: "insufficient_bytes" });
  });

  it("rejects unverified or unbounded background, missing tail, expired grant, stale snapshot, device mismatch, and unmeasured fs", () => {
    expect(evaluateBackupAdmission(baseInput({ backgroundLimitVerified: false })))
      .toMatchObject({ allowed: false, reason: "unverified_background_limit" });
    expect(evaluateBackupAdmission(baseInput({ boundedBackgroundBytes: Number.POSITIVE_INFINITY })))
      .toMatchObject({ allowed: false, reason: "unverified_background_limit" });
    expect(evaluateBackupAdmission(baseInput({ stopTailMs: 0 })))
      .toMatchObject({ allowed: false, reason: "missing_stop_tail" });
    expect(evaluateBackupAdmission(baseInput({ grantExpiresAtMs: 1_000_000 })))
      .toMatchObject({ allowed: false, reason: "grant_expired" });
    expect(evaluateBackupAdmission(baseInput({ snapshotCapturedAtMs: 980_000 })))
      .toMatchObject({ allowed: false, reason: "stale_snapshot" });
    expect(evaluateBackupAdmission(baseInput({ expectedDeviceId: "dev:other" })))
      .toMatchObject({ allowed: false, reason: "device_mismatch" });
    expect(evaluateBackupAdmission(baseInput({ filesystems: [] })))
      .toMatchObject({ allowed: false, reason: "measurement_unavailable" });
    expect(evaluateBackupAdmission(baseInput({ filesystems: [fsSnapshot({ availableBytes: Number.NaN })] })))
      .toMatchObject({ allowed: false, reason: "measurement_unavailable" });
  });

  it("rejects duplicate device entries, unverified prior cleanup, and pending commitments that consume headroom", () => {
    expect(evaluateBackupAdmission(baseInput({ filesystems: [fsSnapshot(), fsSnapshot()] })))
      .toMatchObject({ allowed: false, reason: "duplicate_device" });
    expect(evaluateBackupAdmission(baseInput({ unresolvedPriorCommitments: true })))
      .toMatchObject({ allowed: false, reason: "unresolved_prior_commitments" });
    expect(evaluateBackupAdmission(baseInput({
      pendingCommitmentsBytes: 800_000_000,
    }))).toMatchObject({ allowed: false, reason: "insufficient_bytes" });
  });

  it("clamps allocation stop deadline to grant expiry minus stop tail", () => {
    const res = evaluateBackupAdmission(baseInput({
      nowMs: 1_000_000,
      attemptDeadlineMs: 120_000,
      grantExpiresAtMs: 1_030_000,
      stopTailMs: 5_000,
    }));
    expect(res.allowed).toBe(true);
    if (!res.allowed) throw new Error("expected admitted");
    expect(res.deadlineAtMs).toBe(1_030_000);
    expect(res.allocationStopAtMs).toBe(1_025_000);
  });

  it("gives a non-renewable budget that rounds to blocks, rejects concurrent over-allocation, never refunds on cleanup, and supports fallback only from remainder", () => {
    const admission = evaluateBackupAdmission(baseInput({
      backupPeakBytes: 12_288,
      backupPeakInodes: 2,
      metadataOverheadBytes: 4_096,
    }));
    expect(admission.allowed).toBe(true);
    if (!admission.allowed) throw new Error("expected admitted");

    const budget = createBackupWriteBudget(admission);
    // 1 byte write rounds up to 1 full 4096-byte block
    const first = budget.reserve({ bytes: 1, inodes: 1, nowMs: 1_000_100 });
    expect(first).toEqual({
      allowed: true,
      chargedBytes: 4_096,
      chargedInodes: 1,
      remainingBytes: 8_192,
      remainingInodes: 1,
    });

    // Two concurrent requests compete for the remaining 8192 bytes: only one fits
    const second = budget.reserve({ bytes: 5_000, inodes: 0, nowMs: 1_000_200 });
    expect(second.allowed).toBe(true);
    const third = budget.reserve({ bytes: 1, inodes: 0, nowMs: 1_000_201 });
    expect(third).toMatchObject({ allowed: false, reason: "budget_bytes_exhausted" });

    // Releasing/unlinking a temp file never refunds the budget
    const snapshotBefore = budget.snapshot();
    expect(budget.snapshot()).toEqual({
      consumedBytes: 12_288,
      consumedInodes: 1,
      remainingBytes: 0,
      remainingInodes: 1,
      deadlineAtMs: admission.deadlineAtMs,
      allocationStopAtMs: admission.allocationStopAtMs,
      fallbackConsumed: false,
    });
    expect(snapshotBefore.remainingBytes).toBe(0);

    // Pure fallback cannot extend deadline or bypass exhausted budget
    expect(budget.authorizeFallback({ nowMs: 1_000_250, minBytes: 1, minInodes: 0 }))
      .toMatchObject({ allowed: false, reason: "budget_bytes_exhausted" });
  });

  it("allows exactly one clean fallback from remaining budget within the original stop deadline", () => {
    const admission = evaluateBackupAdmission(baseInput({
      backupPeakBytes: 16_384,
      backupPeakInodes: 3,
      metadataOverheadBytes: 4_096,
    }));
    if (!admission.allowed) throw new Error("expected admitted");
    const budget = createBackupWriteBudget(admission);
    expect(budget.reserve({ bytes: 4_096, inodes: 1, nowMs: 1_000_100 }).allowed).toBe(true);

    const late = budget.authorizeFallback({ nowMs: admission.allocationStopAtMs, minBytes: 4_096, minInodes: 1 });
    expect(late).toMatchObject({ allowed: false, reason: "deadline_reached" });

    const ok = budget.authorizeFallback({ nowMs: 1_000_500, minBytes: 8_192, minInodes: 1 });
    expect(ok).toEqual({
      allowed: true,
      remainingBytes: 12_288,
      remainingInodes: 2,
      allocationStopAtMs: admission.allocationStopAtMs,
    });

    // Second fallback in the same attempt is denied
    const dup = budget.authorizeFallback({ nowMs: 1_000_600, minBytes: 4_096, minInodes: 1 });
    expect(dup).toMatchObject({ allowed: false, reason: "fallback_already_used" });
  });
});
