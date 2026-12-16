import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { communicationApi } from "../../api/communication";
import { formatDateTime } from "../../lib/utils";
import { Button } from "../ui/button";
import { modes } from "./communication-labels";

export function CommunicationPolicyHistory({
  companyId, scope, current, disabled, onRestore,
}: {
  companyId: string;
  scope: Parameters<typeof communicationApi.history>[1];
  current: number;
  disabled: boolean;
  onRestore: (revision: number) => void;
}) {
  const [pages, setPages] = useState<number[]>([]);
  const before = pages.at(-1);
  const { data, isPending, isError } = useQuery({
    queryKey: ["communication", "history", companyId, scope, before],
    queryFn: () => communicationApi.history(companyId, scope, before),
  });
  return (
    <div className="flex flex-col gap-2">
      {isPending && <p>Загрузка…</p>}
      {isError && <p role="alert" className="text-destructive">История недоступна.</p>}
      {data?.length === 0 && <p className="text-muted-foreground">Сохранённых версий пока нет.</p>}
      <ul className="flex flex-col gap-2">
        {data?.map(({ revision, mode, createdAt }) => (
          <li key={revision} className="flex flex-wrap items-center justify-between gap-2">
            <span>Версия {revision} · {modes[mode]} · {formatDateTime(createdAt)}</span>
            {revision === current ? <span className="text-muted-foreground">Текущая</span> : (
              <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => onRestore(revision)}>
                Выбрать версию {revision}
              </Button>
            )}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        {!!pages.length && <Button type="button" size="sm" variant="ghost" onClick={() => setPages(pages.slice(0, -1))}>Назад</Button>}
        {data?.length === 25 && <Button type="button" size="sm" variant="outline" onClick={() => setPages([...pages, data.at(-1)!.revision])}>Более ранние</Button>}
      </div>
    </div>
  );
}
