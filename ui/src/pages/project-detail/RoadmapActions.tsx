import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ISSUE_STATUSES, type Issue } from "@paperclipai/shared";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Choice } from "./RoadmapDetails";
import { ref } from "./RoadmapViews";
import { applyOperation, errorText, reviewSelection, type Action, type Operation } from "./roadmap-actions";

const actions: [Action, string][] = [
  ["pause", "Pause work"], ["resume", "Resume work"],
  ...ISSUE_STATUSES.map((s): [Action, string] => [s, "Set status · " + s.replaceAll("_", " ")]),
];

export function RoadmapActions({ tasks, group, projectTasks, close }: {
  tasks: Issue[]; group: Issue[]; projectTasks: Map<string, Issue>; close: () => void;
}) {
  const client = useQueryClient();
  const [selected, setSelected] = useState(() => new Set(tasks.map(t => t.id)));
  const [action, setAction] = useState<Action>("pause");
  const [operations, setOperations] = useState<Operation[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [results, setResults] = useState<Map<string, string>>();
  const [accepted, setAccepted] = useState(false);
  const label = actions.find(([id]) => id === action)![1];
  const tree = action === "pause" || action === "resume";
  const scope = new Set(group.map(t => t.id));
  const affected = new Set(operations?.flatMap(op => op.preview?.issues.map(i => i.id) ?? []));
  const outside = [...affected].filter(id => !scope.has(id)).length;
  const extras = [...affected].filter(id => !selected.has(id)).length;
  const runs = new Set(operations?.flatMap(op => op.preview?.activeRuns.map(r => r.id) ?? []));
  const review = async () => {
    setBusy(true);
    setError("");
    setAccepted(false);
    try {
      setOperations(await reviewSelection(tasks.filter(t => selected.has(t.id)), action));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const apply = async () => {
    if (!operations || busy || (extras && !accepted)) return;
    setBusy(true);
    const messages = new Map<string, string>();
    setResults(messages);
    for (const op of operations) {
      try {
        messages.set(op.task.id, await applyOperation(op, action));
      } catch (e) {
        messages.set(op.task.id, "Check task · " + errorText(e));
      }
      setResults(new Map(messages));
    }
    for (const id of new Set([...selected, ...affected])) {
      void client.invalidateQueries({ queryKey: queryKeys.issues.detail(id) });
      void client.invalidateQueries({ queryKey: ["issues", "tree-control-state", id] });
    }
    await client.invalidateQueries({ queryKey: queryKeys.issues.list(tasks[0]!.companyId) });
    setBusy(false);
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent showCloseButton={!busy} className={cn("max-h-[85dvh] overflow-y-auto sm:max-w-xl", ANALYTICS_MASK_CLASS)}>
      <DialogHeader>
        <DialogTitle>{results ? "Action results" : operations ? "Review changes" : "Manage tasks"}</DialogTitle>
        <DialogDescription>
          {results ? "Changes are applied separately. Check each result below." :
            tree ? "Pause and resume affect the entire task tree, including subtasks. Task statuses stay unchanged." :
              "Only selected tasks change status. This can start or stop work and affect dependent tasks."}
        </DialogDescription>
      </DialogHeader>
      {!operations ? <>
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          <Choice label="Action" options={actions} value={action} onChange={value => setAction(value as Action)} />
          {tasks.length > 1 && <label className="flex items-center gap-2 text-sm font-medium">
            <Checkbox checked={selected.size === tasks.length ? true : selected.size ? "indeterminate" : false}
              onCheckedChange={checked => setSelected(new Set(checked ? tasks.map(t => t.id) : []))} />
            Select all · {selected.size} of {tasks.length}
          </label>}
          <div className="max-h-64 space-y-2 overflow-y-auto">
            {tasks.map(task => <label key={task.id} className="flex items-start gap-2 break-words text-sm">
              <Checkbox checked={selected.has(task.id)} onCheckedChange={checked => {
                const next = new Set(selected);
                if (checked) next.add(task.id);
                else next.delete(task.id);
                setSelected(next);
              }} />
              <span className="min-w-0">{ref(task)} · {task.title} · {task.status.replaceAll("_", " ")}</span>
            </label>)}
          </div>
        </fieldset>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </> : <div className="space-y-3 text-sm">
        <p className="font-semibold">{label} · {selected.size} selected</p>
        {tree && <>
          <p>Tasks in trees · {affected.size} · Running or queued · {runs.size}</p>
          <p className="text-muted-foreground">{action === "pause"
            ? "Running work will be interrupted. New subtasks will inherit this pause."
            : "Interrupted work may restart and use budget. Other independent pauses remain in force."}</p>
        </>}
        {!!extras && <p role="alert" className="font-medium text-destructive">
          Additional tasks · {extras} · {outside} outside this group. A parent pause also covers unchecked subtasks.
        </p>}
        <div className="max-h-64 space-y-3 overflow-y-auto break-words" aria-live="polite">
          {operations.map(({ task, preview, skip }) => <section key={task.id} className="space-y-1">
            <p className="font-medium">{ref(task)} · {task.title} · {task.status.replaceAll("_", " ")}</p>
            {preview?.issues.map(t => <p key={t.id} className="pl-3 text-xs">
              {!scope.has(t.id) ? <strong className="text-destructive">Outside group · </strong> : !selected.has(t.id) ? "Additional · " : ""}
              {projectTasks.has(t.id) ? (t.identifier ?? "Task") + " · " + t.title : (t.identifier ?? "Task") + " outside this view"}
              {" · "}{t.status.replaceAll("_", " ")}
              {t.activeRun && " · " + t.activeRun.status}
              {t.skipped && " · " + (t.skipReason ?? "Skipped").replaceAll("_", " ")}
            </p>)}
            {skip && <p className="text-muted-foreground">{skip}</p>}
            {results && !skip && <p className="font-medium">{results.get(task.id) ?? "Pending…"}</p>}
          </section>)}
        </div>
        {!results && !!extras && <label className="flex items-start gap-2">
          <Checkbox checked={accepted} onCheckedChange={v => setAccepted(v === true)} />
          Include the additional tasks shown above
        </label>}
      </div>}
      <DialogFooter className="flex-row items-center justify-between sm:justify-between">
        {results ? <Button className="ml-auto" disabled={busy} onClick={close}>{busy ? "Applying…" : "Close results"}</Button> :
          <>
            <Button variant="ghost" disabled={busy} onClick={() => operations ? setOperations(undefined) : close()}>
              {operations ? "Back" : "Cancel"}
            </Button>
            {operations ? <Button disabled={busy || (!!extras && !accepted) || !operations.some(op => !op.skip)} onClick={apply}>
              Confirm {label.toLowerCase()}
            </Button> : <Button disabled={busy || !selected.size} onClick={review}>{busy ? "Checking…" : "Review changes"}</Button>}
          </>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
