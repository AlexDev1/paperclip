import { useQuery } from "@tanstack/react-query";
import { communicationApi } from "../../api/communication";
import { complexityLabels, modes, policyFields } from "./communication-labels";

const fields = Object.keys(policyFields) as Array<keyof typeof policyFields>;

export function AgentCommunicationProfile({ agentId }: { agentId: string }) {
  const query = useQuery({ queryKey: ["communication", "agent", agentId], queryFn: () => communicationApi.agent(agentId) });
  const data = query.data;
  const changes = data ? fields.filter((field) => data.policy[field] !== data.basePolicy[field]) : [];
  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-md border p-4 sm:col-span-2" aria-label="Профиль общения">
      <h3 className="font-medium">Профиль общения</h3>
      {query.isPending && <p className="text-sm text-muted-foreground">Загрузка…</p>}
      {query.isError && <p role="alert" className="text-sm text-destructive">Профиль общения недоступен.</p>}
      {data && <>
        <p>Режим отчётов · {modes[data.policy.mode]}</p>
        <p className="text-sm text-muted-foreground">
          {data.inheritance.company ? "Политика компании, версия " + data.inheritance.company : "Политика по умолчанию"}
          {data.inheritance.role !== null && " → роль «" + data.role + "», версия " + data.inheritance.role}
        </p>
        {changes.length ? (
          <dl className="flex flex-col gap-1 text-sm">{changes.map((field) => (
            <div key={field} className="flex flex-wrap gap-2">
              <dt>{policyFields[field]}</dt>
              <dd>{field === "mode" ? modes[data.policy.mode] : field === "visualFrom" ? complexityLabels[data.policy.visualFrom] : data.policy[field]}</dd>
            </div>
          ))}</dl>
        ) : <p className="text-sm text-muted-foreground">Совпадает с базовой политикой компании.</p>}
      </>}
    </section>
  );
}
