import { useState } from "react";
import type { AskUserQuestionsInteraction } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";

export function BrokenQuestionCard({ interaction, onCancel, errorMessage }: {
  interaction: AskUserQuestionsInteraction;
  onCancel?: (interaction: AskUserQuestionsInteraction) => Promise<void> | void;
  errorMessage: (error: unknown) => string;
}) {
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = interaction.status === "pending";
  return <div className="space-y-2 rounded-md border border-border p-3 text-sm" data-testid="broken-question-card">
    <p className="font-medium">{pending ? "Question needs recovery" : "Damaged question closed"}</p>
    <p className="text-muted-foreground">A stored question has no answer options. The form cannot be answered safely.</p>
    {interaction.payload.questions.length ? <ul className="space-y-1" aria-label="Other questions in this form">{interaction.payload.questions.map(question => <li key={question.id}>
      <p>{question.prompt}</p><p className="text-muted-foreground">{question.options.map(option => option.label).join(" · ")}</p>
    </li>)}</ul> : null}
    {pending && interaction.recovery?.canCancel === false ? <p className="text-muted-foreground">{interaction.recovery.cancelDeniedReason ?? "You cannot cancel this question."}</p> : null}
    {pending && interaction.recovery?.canCancel === true && onCancel ? <AlertDialog open={open} onOpenChange={(next) => { if (!working) setOpen(next); }}>
      <AlertDialogTrigger asChild><Button variant="outline" size="sm">Cancel question</Button></AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Cancel this damaged question?</AlertDialogTitle>
          <AlertDialogDescription>The question cannot be answered. {interaction.recovery?.linkedRunPossible ? "Cancelling it may also stop the associated run. " : ""}After cancellation, close the task manually if appropriate.</AlertDialogDescription>
        </AlertDialogHeader>
        {error ? <p role="alert">{error}</p> : null}
        <AlertDialogFooter><AlertDialogCancel disabled={working}>Keep question</AlertDialogCancel><Button variant="destructive" disabled={working} onClick={() => {
          setWorking(true); setError(null);
          Promise.resolve().then(() => onCancel(interaction)).then(() => setOpen(false)).catch(err => setError(errorMessage(err))).finally(() => setWorking(false));
        }}>{working ? "Cancelling…" : "Cancel question"}</Button></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog> : null}
  </div>;
}
