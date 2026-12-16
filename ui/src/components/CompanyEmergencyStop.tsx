import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Company } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { companiesApi } from "../api/companies";
import { queryKeys } from "../lib/queryKeys";

export function CompanyEmergencyStop({ company }: { company: Company }) {
  const client = useQueryClient();
  const key = [...queryKeys.companies.all, company.id, "emergency-stop"] as const;
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const reasonId = useId();
  const statusQuery = useQuery({
    queryKey: key,
    queryFn: () => companiesApi.getEmergencyStop(company.id),
    refetchInterval: ({ state }) => state.data?.stoppedAt && !state.data.canResume ? 2_000 : false,
  });
  const action = useMutation({
    mutationFn: (stopReason: string | null) => stopReason === null
      ? companiesApi.resumeExecution(company.id)
      : companiesApi.stopExecution(company.id, stopReason),
    onSuccess: (status) => {
      client.setQueryData(key, status);
      void client.invalidateQueries({ queryKey: queryKeys.companies.all });
      setOpen(false);
      setReason("");
    },
  });
  const status = statusQuery.data;
  return (
    <div className="max-w-2xl space-y-3 rounded-md border border-border p-4">
      <h2 className="text-sm font-medium">Emergency stop</h2>
      {status?.stoppedAt ? (
        <div className="space-y-2">
          <p className="text-sm">Execution stopped. {status.stopReason}</p>
          {(status.activeRunCount > 0 || status.cleanupPendingCount > 0) && (
            <p role="status" className="text-sm text-muted-foreground">
              Waiting for {status.activeRunCount} active runs and {status.cleanupPendingCount} cleanup operations.
            </p>
          )}
          {status.activeRunCount > 0 && (
            <Button size="sm" variant="outline" disabled={action.isPending || !status.stopReason}
              onClick={() => action.mutate(status.stopReason)}>
              Retry stop
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={!status.canResume || action.isPending}
            onClick={() => action.mutate(null)}>
            Resume execution
          </Button>
        </div>
      ) : (
        <AlertDialog open={open} onOpenChange={(next) => {
          if (!action.isPending) { setOpen(next); action.reset(); }
        }}>
          <AlertDialogTrigger asChild>
            <Button size="sm" variant="destructive" disabled={!status || company.status === "archived"}>
              Stop execution
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Stop execution for {company.name}?</AlertDialogTitle>
              <AlertDialogDescription>Active and queued runs will be cancelled.</AlertDialogDescription>
            </AlertDialogHeader>
            <form className="space-y-4" onSubmit={(event) => {
              event.preventDefault();
              if (reason.trim() && !action.isPending) action.mutate(reason.trim());
            }}>
              <div className="space-y-1.5">
                <label htmlFor={reasonId} className="text-sm font-medium">Reason</label>
                <Input id={reasonId} value={reason} maxLength={500} required onChange={(event) => setReason(event.target.value)} />
              </div>
              {action.error && <p role="alert" className="text-sm text-destructive">{describeError(action.error).body}</p>}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={action.isPending}>Cancel</AlertDialogCancel>
                <Button type="submit" variant="destructive" disabled={!reason.trim() || action.isPending}>
                  Stop execution
                </Button>
              </AlertDialogFooter>
            </form>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {statusQuery.error && <p role="alert" className="text-sm text-destructive">{describeError(statusQuery.error).body}</p>}
      {status?.stoppedAt && action.error && <p role="alert" className="text-sm text-destructive">{describeError(action.error).body}</p>}
    </div>
  );
}
