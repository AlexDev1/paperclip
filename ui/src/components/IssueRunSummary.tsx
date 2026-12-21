import { Link } from "@/lib/router";
import { isWaitingToStart } from "@/lib/agent-queue-wait";

type Run = {
  id: string;
  agentId: string;
  agentName: string;
  status: string;
  startedAt: string | Date | null;
};

export function canShowFailureSummary(paused: boolean, blockers: { complete: boolean; roots: readonly unknown[] } | null | undefined): boolean {
  return !paused && blockers?.complete === true && blockers.roots.length === 0;
}

export function IssueRunSummary({ runs, wakePending = false }: { runs: readonly Run[]; wakePending?: boolean }) {
  if (!runs.length) return wakePending ? <p className="my-3 text-sm text-muted-foreground">Wake requested · waiting for execution</p> : null;
  const label = (run: Run) => isWaitingToStart(run) ? "Queued" : run.status === "running" ? "Running" : run.status;
  const runLink = (run: Run) => (
    <Link className="underline underline-offset-2" to={`/agents/${run.agentId}/runs/${run.id}`}>
      {run.agentName} · {label(run)}
    </Link>
  );
  return (
    <div className="my-3 text-sm text-muted-foreground" data-testid="issue-run-summary">
      {runs.length === 1 ? runLink(runs[0]!) : (
        <details>
          <summary className="cursor-pointer">{runs.length} active runs</summary>
          <ul className="mt-1 space-y-1">{runs.map(run => <li key={run.id}>{runLink(run)}</li>)}</ul>
        </details>
      )}
    </div>
  );
}
