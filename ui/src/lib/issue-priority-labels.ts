import type { IssuePriority } from "@paperclipai/shared";

export const issuePriorityLabels = {
  critical: "P0 · Critical",
  high: "P1 · High",
  medium: "P2 · Medium",
  low: "P3 · Low",
} satisfies Record<IssuePriority, string>;
