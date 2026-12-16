import { useState } from "react";
import { ISSUE_PRIORITIES, type IssuePriority } from "@paperclipai/shared";
import { ArrowUp, ArrowDown, Minus, AlertTriangle } from "lucide-react";
import { issuePriorityLabels } from "../lib/issue-priority-labels";
import { cn } from "../lib/utils";
import { priorityColor, priorityColorDefault } from "../lib/status-colors";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";

const priorityConfig: Record<IssuePriority, { icon: typeof ArrowUp; color: string }> = {
  critical: { icon: AlertTriangle, color: priorityColor.critical ?? priorityColorDefault },
  high: { icon: ArrowUp, color: priorityColor.high ?? priorityColorDefault },
  medium: { icon: Minus, color: priorityColor.medium ?? priorityColorDefault },
  low: { icon: ArrowDown, color: priorityColor.low ?? priorityColorDefault },
};

interface PriorityIconProps {
  priority: string;
  onChange?: (priority: string) => void;
  className?: string;
  showLabel?: boolean;
  disabled?: boolean;
  decorative?: boolean;
}

export function PriorityIcon({ priority, onChange, className, showLabel, disabled, decorative }: PriorityIconProps) {
  const [open, setOpen] = useState(false);
  const value = ISSUE_PRIORITIES.find((option) => option === priority) ?? "medium";
  const config = priorityConfig[value];
  const label = issuePriorityLabels[value];
  const Icon = config.icon;

  const icon = (
    <span
      aria-hidden
      className={cn(
        "inline-flex items-center justify-center shrink-0",
        config.color,
        onChange && !showLabel && "cursor-pointer",
        className
      )}
    >
      <Icon className="h-3.5 w-3.5" />
    </span>
  );

  if (!onChange) {
    if (decorative) return icon;
    return showLabel ? (
      <span className="inline-flex items-center gap-1.5">{icon}<span className="text-sm">{label}</span></span>
    ) : (
      <span className="inline-flex shrink-0 items-center" role="img" aria-label={label} title={label}>{icon}</span>
    );
  }

  const trigger = showLabel ? (
    <button
      type="button"
      aria-label={`Change priority (current: ${label})`}
      title={label}
      disabled={disabled}
      className="inline-flex min-h-5 items-center gap-1.5 cursor-pointer hover:bg-accent/50 rounded px-1 -mx-1 py-0.5 transition-colors"
    >
      {icon}
      <span className="whitespace-nowrap text-sm">{label}</span>
    </button>
  ) : (
    <button
      type="button"
      data-slot="icon-button"
      aria-label={`Change priority (current: ${label})`}
      title={label}
      disabled={disabled}
      className="inline-flex cursor-pointer items-center justify-center rounded-sm focus-visible:outline-none focus-visible:ring-(length:--rad-3) focus-visible:ring-ring"
    >
      {icon}
    </button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="w-36 p-1" align="start">
        {ISSUE_PRIORITIES.map((p) => {
          const c = priorityConfig[p];
          const PIcon = c.icon;
          return (
            <Button
              key={p}
              variant="ghost"
              size="sm"
              className={cn("w-full justify-start gap-2 text-xs", p === value && "bg-accent")}
              aria-pressed={p === value}
              onClick={() => {
                onChange(p);
                setOpen(false);
              }}
            >
              <PIcon className={cn("h-3.5 w-3.5", c.color)} />
              {issuePriorityLabels[p]}
            </Button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}
