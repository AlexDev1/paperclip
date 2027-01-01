/**
 * Pure, I/O-free admission and non-renewable write-budget policy for database backups.
 *
 * Implements the wave-1 contract (CMP-3748 / req-admission, req-budget):
 * - Enforces a minimum 1 GiB working reserve on shared filesystems (never credited
 *   with speculative rotation, cleanup, or savings).
 * - Requires a fresh snapshot, verified bounded background usage, valid stop tail,
 *   matching device identity, and zero unresolved prior commitments.
 * - Tracks a single non-renewable budget per attempt with block-size rounding;
 *   neither unlink nor engine fallback refunds bytes, inodes, or deadline.
 */

export const DEFAULT_BACKUP_WORKING_RESERVE_BYTES = 1_073_741_824; // 1 GiB

export type BackupFilesystemRole = "shared" | "dedicated";

export type BackupFilesystemSnapshot = {
  readonly deviceId: string;
  readonly role: BackupFilesystemRole;
  readonly availableBytes: number;
  readonly availableInodes: number;
  readonly blockSizeBytes: number;
};

export type BackupAdmissionInput = {
  readonly attemptId: string;
  readonly nowMs: number;
  readonly grantExpiresAtMs: number;
  readonly snapshotCapturedAtMs: number;
  readonly snapshotMaxAgeMs: number;
  readonly stopTailMs: number;
  readonly attemptDeadlineMs: number;
  readonly requiredWorkingReserveBytes: number;
  readonly requiredWorkingReserveInodes: number;
  readonly backupPeakBytes: number;
  readonly backupPeakInodes: number;
  readonly boundedBackgroundBytes: number;
  readonly boundedBackgroundInodes: number;
  readonly backgroundLimitVerified: boolean;
  readonly metadataOverheadBytes: number;
  readonly pendingCommitmentsBytes: number;
  readonly pendingCommitmentsInodes: number;
  readonly unresolvedPriorCommitments?: boolean;
  readonly expectedDeviceId: string;
  readonly filesystems: readonly BackupFilesystemSnapshot[];
};

export type BackupAdmissionDeniedReason =
  | "measurement_unavailable"
  | "duplicate_device"
  | "device_mismatch"
  | "grant_expired"
  | "stale_snapshot"
  | "missing_stop_tail"
  | "unverified_background_limit"
  | "unresolved_prior_commitments"
  | "insufficient_bytes"
  | "insufficient_inodes";

export type BackupAdmissionDecision =
  | {
      readonly allowed: false;
      readonly attemptId: string;
      readonly reason: BackupAdmissionDeniedReason;
      readonly requiredBytes?: number;
      readonly availableBytes?: number;
      readonly requiredInodes?: number;
      readonly availableInodes?: number;
    }
  | {
      readonly allowed: true;
      readonly attemptId: string;
      readonly deviceId: string;
      readonly blockSizeBytes: number;
      readonly budgetBytes: number;
      readonly budgetInodes: number;
      readonly deadlineAtMs: number;
      readonly allocationStopAtMs: number;
    };

export type BackupBudgetReserveResult =
  | {
      readonly allowed: true;
      readonly chargedBytes: number;
      readonly chargedInodes: number;
      readonly remainingBytes: number;
      readonly remainingInodes: number;
    }
  | {
      readonly allowed: false;
      readonly reason: "invalid_request" | "deadline_reached" | "budget_bytes_exhausted" | "budget_inodes_exhausted";
    };

export type BackupFallbackAuthorizationResult =
  | {
      readonly allowed: true;
      readonly remainingBytes: number;
      readonly remainingInodes: number;
      readonly allocationStopAtMs: number;
    }
  | {
      readonly allowed: false;
      readonly reason: "fallback_already_used" | "deadline_reached" | "budget_bytes_exhausted" | "budget_inodes_exhausted";
    };

export type BackupWriteBudgetSnapshot = {
  readonly consumedBytes: number;
  readonly consumedInodes: number;
  readonly remainingBytes: number;
  readonly remainingInodes: number;
  readonly deadlineAtMs: number;
  readonly allocationStopAtMs: number;
  readonly fallbackConsumed: boolean;
};

export type BackupWriteBudget = {
  reserve: (req: { bytes: number; inodes: number; nowMs: number }) => BackupBudgetReserveResult;
  authorizeFallback: (req: { nowMs: number; minBytes: number; minInodes: number }) => BackupFallbackAuthorizationResult;
  snapshot: () => BackupWriteBudgetSnapshot;
};

function isFiniteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function roundUpToBlock(bytes: number, blockSizeBytes: number): number {
  if (bytes <= 0) return 0;
  return Math.ceil(bytes / blockSizeBytes) * blockSizeBytes;
}

export function evaluateBackupAdmission(input: BackupAdmissionInput): BackupAdmissionDecision {
  const deny = (
    reason: BackupAdmissionDeniedReason,
    extra?: { requiredBytes?: number; availableBytes?: number; requiredInodes?: number; availableInodes?: number },
  ): BackupAdmissionDecision => ({
    allowed: false,
    attemptId: input.attemptId,
    reason,
    ...extra,
  });

  if (
    !isFiniteNonNegative(input.nowMs) ||
    !isFiniteNonNegative(input.grantExpiresAtMs) ||
    !isFiniteNonNegative(input.snapshotCapturedAtMs) ||
    !isFinitePositive(input.snapshotMaxAgeMs) ||
    !isFinitePositive(input.attemptDeadlineMs) ||
    !isFiniteNonNegative(input.backupPeakBytes) ||
    !isFiniteNonNegative(input.backupPeakInodes) ||
    !isFiniteNonNegative(input.metadataOverheadBytes) ||
    !isFiniteNonNegative(input.pendingCommitmentsBytes) ||
    !isFiniteNonNegative(input.pendingCommitmentsInodes) ||
    !isFiniteNonNegative(input.requiredWorkingReserveBytes) ||
    !isFiniteNonNegative(input.requiredWorkingReserveInodes) ||
    input.filesystems.length === 0
  ) {
    return deny("measurement_unavailable");
  }

  if (input.unresolvedPriorCommitments) {
    return deny("unresolved_prior_commitments");
  }

  if (!isFinitePositive(input.stopTailMs)) {
    return deny("missing_stop_tail");
  }

  if (input.grantExpiresAtMs <= input.nowMs) {
    return deny("grant_expired");
  }

  if (input.nowMs - input.snapshotCapturedAtMs > input.snapshotMaxAgeMs || input.snapshotCapturedAtMs > input.nowMs) {
    return deny("stale_snapshot");
  }

  if (
    !input.backgroundLimitVerified ||
    !isFiniteNonNegative(input.boundedBackgroundBytes) ||
    !isFiniteNonNegative(input.boundedBackgroundInodes)
  ) {
    return deny("unverified_background_limit");
  }

  const deadlineAtMs = Math.min(input.grantExpiresAtMs, input.nowMs + input.attemptDeadlineMs);
  const allocationStopAtMs = deadlineAtMs - input.stopTailMs;
  if (allocationStopAtMs <= input.nowMs) {
    return deny("grant_expired");
  }

  const seenDevices = new Set<string>();
  let targetFs: BackupFilesystemSnapshot | undefined;
  for (const fsEntry of input.filesystems) {
    if (
      !fsEntry.deviceId ||
      !isFiniteNonNegative(fsEntry.availableBytes) ||
      !isFiniteNonNegative(fsEntry.availableInodes) ||
      !isFinitePositive(fsEntry.blockSizeBytes)
    ) {
      return deny("measurement_unavailable");
    }
    if (seenDevices.has(fsEntry.deviceId)) {
      return deny("duplicate_device");
    }
    seenDevices.add(fsEntry.deviceId);
    if (fsEntry.deviceId === input.expectedDeviceId) {
      targetFs = fsEntry;
    }
  }

  if (!targetFs) {
    return deny("device_mismatch");
  }

  const workingReserveBytes = targetFs.role === "shared"
    ? Math.max(DEFAULT_BACKUP_WORKING_RESERVE_BYTES, input.requiredWorkingReserveBytes)
    : input.requiredWorkingReserveBytes;

  const requiredBytes =
    workingReserveBytes +
    input.backupPeakBytes +
    input.boundedBackgroundBytes +
    input.metadataOverheadBytes +
    input.pendingCommitmentsBytes;

  const requiredInodes =
    input.requiredWorkingReserveInodes +
    input.backupPeakInodes +
    input.boundedBackgroundInodes +
    input.pendingCommitmentsInodes;

  if (targetFs.availableBytes < requiredBytes) {
    return deny("insufficient_bytes", {
      requiredBytes,
      availableBytes: targetFs.availableBytes,
    });
  }

  if (targetFs.availableInodes < requiredInodes) {
    return deny("insufficient_inodes", {
      requiredInodes,
      availableInodes: targetFs.availableInodes,
    });
  }

  return {
    allowed: true,
    attemptId: input.attemptId,
    deviceId: targetFs.deviceId,
    blockSizeBytes: targetFs.blockSizeBytes,
    budgetBytes: input.backupPeakBytes,
    budgetInodes: input.backupPeakInodes,
    deadlineAtMs,
    allocationStopAtMs,
  };
}

export function createBackupWriteBudget(
  admission: Extract<BackupAdmissionDecision, { allowed: true }>,
): BackupWriteBudget {
  let consumedBytes = 0;
  let consumedInodes = 0;
  let fallbackConsumed = false;

  const remainingBytes = () => Math.max(0, admission.budgetBytes - consumedBytes);
  const remainingInodes = () => Math.max(0, admission.budgetInodes - consumedInodes);

  return {
    reserve({ bytes, inodes, nowMs }) {
      if (!isFiniteNonNegative(bytes) || !isFiniteNonNegative(inodes) || !Number.isFinite(nowMs)) {
        return { allowed: false, reason: "invalid_request" };
      }
      if (nowMs >= admission.allocationStopAtMs) {
        return { allowed: false, reason: "deadline_reached" };
      }
      const chargedBytes = roundUpToBlock(bytes, admission.blockSizeBytes);
      const chargedInodes = Math.ceil(inodes);
      if (chargedBytes > remainingBytes()) {
        return { allowed: false, reason: "budget_bytes_exhausted" };
      }
      if (chargedInodes > remainingInodes()) {
        return { allowed: false, reason: "budget_inodes_exhausted" };
      }
      consumedBytes += chargedBytes;
      consumedInodes += chargedInodes;
      return {
        allowed: true,
        chargedBytes,
        chargedInodes,
        remainingBytes: remainingBytes(),
        remainingInodes: remainingInodes(),
      };
    },

    authorizeFallback({ nowMs, minBytes, minInodes }) {
      if (fallbackConsumed) {
        return { allowed: false, reason: "fallback_already_used" };
      }
      if (!Number.isFinite(nowMs) || nowMs >= admission.allocationStopAtMs) {
        return { allowed: false, reason: "deadline_reached" };
      }
      const requiredBytes = roundUpToBlock(Math.max(0, minBytes), admission.blockSizeBytes);
      const requiredInodes = Math.ceil(Math.max(0, minInodes));
      if (remainingBytes() < requiredBytes) {
        return { allowed: false, reason: "budget_bytes_exhausted" };
      }
      if (remainingInodes() < requiredInodes) {
        return { allowed: false, reason: "budget_inodes_exhausted" };
      }
      fallbackConsumed = true;
      return {
        allowed: true,
        remainingBytes: remainingBytes(),
        remainingInodes: remainingInodes(),
        allocationStopAtMs: admission.allocationStopAtMs,
      };
    },

    snapshot() {
      return {
        consumedBytes,
        consumedInodes,
        remainingBytes: remainingBytes(),
        remainingInodes: remainingInodes(),
        deadlineAtMs: admission.deadlineAtMs,
        allocationStopAtMs: admission.allocationStopAtMs,
        fallbackConsumed,
      };
    },
  };
}
