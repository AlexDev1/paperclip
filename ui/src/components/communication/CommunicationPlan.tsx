import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { WorkContractV1 } from "@paperclipai/shared";
import { issuesApi } from "../../api/issues";
import type { TaskCommunication } from "../../api/communication";
import { DocumentDiffModal } from "../DocumentDiffModal";
import { MarkdownBody } from "../MarkdownBody";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "../ui/dialog";

const failures = { STOP: "Остановить работу", REPLAN: "Пересмотреть план", ESCALATE: "Передать решение оператору" };
const actions = { ANALYZE: "Анализ", PLAN: "Планирование", CREATE: "Создание", UPDATE: "Обновление", VERIFY: "Проверка", REPORT: "Отчёт", REQUEST_APPROVAL: "Запрос допуска" };

function ContractPath({ contract }: { contract: WorkContractV1 }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 break-words">
      <p>{contract.objective}</p>
      <h3 className="font-medium">Действующий путь исполнения</h3>
      <ol className="flex flex-col gap-3">
        {contract.steps.map((step) => <li key={step.id} className="flex flex-col gap-1 border-s ps-3">
          <p className="font-medium">{step.id} · {actions[step.action]} · {step.target}</p>
          <p>{step.owner} · {step.dependsOn.length ? "После " + step.dependsOn.join(", ") : "Без зависимостей"}</p>
          <p>Результат — {step.expected}</p>
          <p>При сбое — {failures[step.onFailure]}</p>
        </li>)}
      </ol>
      <section className="flex flex-col gap-1" aria-label="План возврата">
        <h3 className="font-medium">План возврата</h3>
        <p>{contract.rollback}</p>
      </section>
    </div>
  );
}

export function CommunicationPlan({ id, plan, contract }: { id: string; plan: NonNullable<TaskCommunication["plan"]>; contract: TaskCommunication["contract"] }) {
  const [open, setOpen] = useState(false);
  const [diff, setDiff] = useState(false);
  const document = useQuery({
    queryKey: ["communication", "plan-document", id, plan.revisionId],
    queryFn: () => issuesApi.getDocumentRevision(id, "plan", plan.revisionId),
    enabled: open && Boolean(plan.revisionId),
  });

  return (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild><Button variant="outline" size="sm">Открыть план</Button></DialogTrigger>
        <DialogContent className="max-h-dvh min-w-0 overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>План задачи</DialogTitle>
            <DialogDescription>Версия документа {plan.revisionNumber}</DialogDescription>
          </DialogHeader>
          {contract ? <ContractPath contract={contract.body} /> : <p>Для этой версии документа нет действующего контракта исполнения.</p>}
          {document.isPending && <p>Загрузка документа…</p>}
          {document.isError && <p role="alert" className="text-destructive">Не удалось загрузить документ плана.</p>}
          {document.data && <details className="min-w-0 break-words">
            <summary className="cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-ring">Текст плана</summary>
            <MarkdownBody>{document.data.body}</MarkdownBody>
          </details>}
          {plan.revisionNumber > 1 && <Button variant="outline" className="self-start" onClick={() => { setOpen(false); setDiff(true); }}>Сравнить версии плана</Button>}
        </DialogContent>
      </Dialog>
      {diff && <DocumentDiffModal issueId={id} documentKey="plan" latestRevisionNumber={plan.revisionNumber}
        open onOpenChange={(next) => { if (!next) { setDiff(false); setOpen(true); } }} />}
    </>
  );
}
