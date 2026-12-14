import type { TaskCommunication } from "../../api/communication";
import { Badge } from "../ui/badge";
import { CommunicationPlan } from "./CommunicationPlan";
import { CommunicationReportList, reportIsPending } from "./CommunicationReportList";
import { CommunicationTaskPreferences } from "./CommunicationTaskPreferences";
import { useTaskCommunication } from "./use-task-communication";
import { complexityLabels } from "./communication-labels";

const factorLabels = {
  multiComponent: "Затронуто несколько подсистем", dependency: "Есть внешняя зависимость",
  uncertainty: "Причина или способ решения пока неизвестны", verification: "Нужно несколько проверок",
  transition: "Нужен поэтапный переход или возврат",
} as const;

function Complexity({ decision }: { decision: TaskCommunication["decision"] }) {
  return (
    <details className="min-w-0">
      <summary className="cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-ring">
        <Badge variant="secondary">Сложность · {complexityLabels[decision.level]}</Badge>
      </summary>
      <ul className="flex flex-col gap-1 pt-2 text-sm text-muted-foreground">
        {decision.provisional && <li>Предварительная оценка до проверки факторов задачи.</li>}
        {decision.risk && decision.risk !== "normal" && <li>{decision.risk === "high" ? "Высокий риск" : "Критический риск"}</li>}
        {decision.factors?.map((factor) => <li key={factor}>{factorLabels[factor]}</li>)}
        {decision.floor && decision.floor !== "simple" && !decision.provisional && <li>Минимум задачи — {complexityLabels[decision.floor]}.</li>}
        {decision.phaseFloor && decision.phaseFloor !== "simple" && <li>Минимум этапа — {complexityLabels[decision.phaseFloor]}.</li>}
        {!decision.factors && !decision.provisional && <li>Сохранённая оценка: факторов {decision.score}. Подробности появятся после следующей оценки.</li>}
        {decision.level === "simple" && <li>Риск обычный, факторов повышения сложности нет.</li>}
      </ul>
    </details>
  );
}

export function TaskCommunicationPanel({
  taskId, companyId, conversation = false, canOperate, surface = "full",
}: {
  taskId: string; companyId: string; conversation?: boolean; canOperate: boolean;
  surface?: "full" | "chat" | "reports";
}) {
  const query = useTaskCommunication(taskId, companyId, conversation);
  if (query.isError && !query.data) return <p role="status" className="text-sm text-muted-foreground">Данные общения недоступны.</p>;
  const model = query.data;
  if (!model || (model.policy.mode === "off" && !model.reports.length && !model.plan)) return null;
  const waitingFinal = model.reports.find((report) => report.kind === "final");
  const pending = waitingFinal && reportIsPending(waitingFinal);
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid={"communication-" + surface}>
      {surface !== "reports" && <>
        {!conversation && model.policy.mode !== "off" && <div className="flex flex-wrap items-start gap-2">
          <Complexity decision={model.decision} />
          {canOperate && <CommunicationTaskPreferences key={taskId} issueId={taskId} current={model.preferences} />}
          {model.plan && <CommunicationPlan key={model.plan.revisionId} id={taskId} plan={model.plan} contract={model.contract} />}
        </div>}
        {pending && <p role="status" className="text-sm text-muted-foreground">Работа завершена, отчёт готовится.</p>}
      </>}
      {surface !== "chat" && <CommunicationReportList taskId={taskId} conversation={conversation} reports={model.reports} canRetry={canOperate} />}
    </div>
  );
}
