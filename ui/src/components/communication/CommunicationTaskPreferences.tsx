import { type FormEvent, useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { CommunicationTaskPreferences as Preferences } from "@paperclipai/shared";
import { communicationApi, type TaskCommunication } from "../../api/communication";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "../ui/dialog";
import { NativeSelect } from "../ui/select";
import { Textarea } from "../ui/textarea";

export function CommunicationTaskPreferences({ issueId, current }: { issueId: string; current: Preferences | null }) {
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<"inherit" | Preferences["format"]>("inherit");
  const [askVisual, setVisual] = useState(false);
  const [askHtml, setHtml] = useState(false);
  const [reason, setReason] = useState("");
  const id = useId();
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (input: Preferences | null) => communicationApi.preferences(issueId, input),
    onSuccess: ({ preferences }) => {
      client.setQueryData<TaskCommunication>(["communication", "subject", issueId, false],
        (data) => data && { ...data, preferences });
      void client.invalidateQueries({ queryKey: ["communication", "subject", issueId] });
      setOpen(false);
    },
  });
  function changeOpen(next: boolean) {
    if (next) {
      setFormat(current?.format ?? "inherit");
      setReason(current?.format === "text" ? current.reason : "");
      setVisual(current?.askVisual ?? false);
      setHtml(current?.askHtml ?? false);
      save.reset();
    }
    setOpen(next);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate(format === "inherit" ? null : format === "text"
      ? { format, reason: reason.trim(), askVisual: false, askHtml: false }
      : { format, askVisual, askHtml });
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild><Button variant="outline" size="sm">Формат ответа</Button></DialogTrigger>
      <DialogContent className="max-h-dvh min-w-0 overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Формат ответа</DialogTitle>
          <DialogDescription>Выберите формат для этой задачи.</DialogDescription>
        </DialogHeader>
        <form className="flex min-w-0 flex-col gap-3" onSubmit={submit}>
          <label htmlFor={id}>Предпочтение</label>
          <NativeSelect id={id} value={format} onChange={(event) => setFormat(event.target.value as typeof format)}>
            <option value="inherit">По правилам компании</option>
            <option value="automatic">По правилам задачи</option>
            <option value="text">Только текст</option>
          </NativeSelect>
          {format === "automatic" && <fieldset className="flex flex-col gap-2">
            <legend className="sr-only">Дополнительные форматы</legend>
            <label className="flex items-center gap-2"><input type="checkbox" checked={askVisual} onChange={(event) => setVisual(event.target.checked)} /> Попросить схему</label>
            <label className="flex items-center gap-2"><input type="checkbox" checked={askHtml} onChange={(event) => setHtml(event.target.checked)} /> Попросить HTML</label>
          </fieldset>}
          {format === "text" && <>
            <label htmlFor={id + "-reason"}>Причина текстового формата</label>
            <Textarea id={id + "-reason"} required maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
          </>}
          {save.isError && <p role="alert" className="text-destructive">Не удалось сохранить формат ответа.</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => setOpen(false)}>Отмена</Button>
            <Button type="submit" disabled={save.isPending || (format === "text" && !reason.trim())}>Сохранить формат</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
