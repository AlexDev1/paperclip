import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { communicationApi, type CommunicationReportRow } from "../../api/communication";
import { formatDateTime } from "../../lib/utils";
import { CommunicationReportPreview } from "../CommunicationReportPreview";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "../ui/dialog";

const kindLabels = { plan: "План", progress: "Ход работы", final: "Итог" } as const;
const stateLabels = {
  queued: "В очереди", rendering: "Готовится", ready: "Подготовлен", published: "Готов",
  retry_wait: "Готовится", failed: "Сбой сборки", superseded: "Заменён",
} as const;
export const reportIsPending = (report: CommunicationReportRow) =>
  report.state === "queued" || report.state === "rendering" || report.state === "retry_wait" || report.state === "ready";

function ReportRow({ taskId, conversation, report, canRetry }: {
  taskId: string; conversation: boolean; report: CommunicationReportRow; canRetry: boolean;
}) {
  const [fallback, setFallback] = useState(false);
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["communication", "report-status", taskId, report.id, conversation],
    queryFn: () => communicationApi.status(taskId, report.id, conversation),
    enabled: fallback && report.state === "failed",
  });
  const retry = useMutation({
    mutationFn: () => communicationApi.retry(taskId, report.id, conversation),
    onSuccess: () => {
      setFallback(false);
      void queryClient.invalidateQueries({ queryKey: ["communication", "subject", taskId, conversation] });
      void queryClient.invalidateQueries({ queryKey: ["communication", "report-status", taskId, report.id] });
    },
  });
  return (
    <li className="flex min-w-0 flex-col gap-2 border-b py-3">
      <p className="font-medium">{kindLabels[report.kind]} · Версия {report.revision} · {stateLabels[report.state]}</p>
      <p className="break-all text-sm text-muted-foreground">
        <time dateTime={report.createdAt}>{formatDateTime(report.createdAt)}</time>
        {!report.runId && report.author && <> · Автор <span className="font-mono">{report.author.id}</span></>}
        {report.runId && <> · Запуск <span className="font-mono">{report.runId}</span></>}
      </p>
      {report.summaryText && <p className="break-words text-sm">{report.summaryText}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {report.htmlAvailable && <>
          <Dialog>
            <DialogTrigger asChild><Button size="sm" variant="outline">Предпросмотр</Button></DialogTrigger>
            <DialogContent className="max-h-dvh min-w-0 overflow-y-auto sm:max-w-3xl">
              <DialogHeader>
                <DialogTitle>{kindLabels[report.kind]} · Версия {report.revision}</DialogTitle>
                <DialogDescription>HTML-отчёт</DialogDescription>
              </DialogHeader>
              <CommunicationReportPreview taskId={taskId} reportId={report.id} conversation={conversation} />
            </DialogContent>
          </Dialog>
          <Button asChild size="sm" variant="ghost"><a href={communicationApi.asset(taskId, report.id, conversation, "download")} download>Скачать HTML</a></Button>
        </>}
        {report.state === "failed" && <>
          <Button size="sm" variant="outline" aria-expanded={fallback} onClick={() => setFallback(!fallback)}>Резервный Markdown</Button>
          {canRetry && <Button size="sm" variant="ghost" disabled={retry.isPending} onClick={() => retry.mutate()}>Повторить сборку</Button>}
        </>}
      </div>
      {retry.isError && <p role="alert" className="text-sm text-destructive">Не удалось поставить отчёт в очередь.</p>}
      {fallback && report.state === "failed" && (
        status.isPending ? <p>Загрузка Markdown…</p> : status.isError || !status.data?.fallbackMarkdown
          ? <p role="alert">Резервный Markdown недоступен.</p>
          : <pre className="max-h-96 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-sm">{status.data.fallbackMarkdown}</pre>
      )}
    </li>
  );
}

export function CommunicationReportList({ taskId, conversation, reports, canRetry }: {
  taskId: string; conversation: boolean; reports: CommunicationReportRow[]; canRetry: boolean;
}) {
  if (!reports.length) return null;
  return (
    <section aria-label="Отчёты" className="min-w-0">
      <h3 className="font-medium">Отчёты</h3>
      <ul>{reports.map((report) => <ReportRow key={report.id} taskId={taskId} conversation={conversation} report={report} canRetry={canRetry} />)}</ul>
    </section>
  );
}
