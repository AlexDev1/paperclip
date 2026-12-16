import { type FormEvent, useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  communicationDictionarySchema, communicationPolicyV1Schema, defaultCommunicationPolicy,
  measureCommunicationResponse, type CommunicationFacts,
} from "@paperclipai/shared";
import { communicationApi, type PolicyDraft, type PolicySnapshot } from "../../api/communication";
import { ApiError } from "../../api/client";
import { companyProjectsQuery } from "../../lib/company-projects-query";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { NativeSelect } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { CommunicationDictionaryEditor } from "./CommunicationDictionaryEditor";
import { CommunicationPolicyHistory } from "./CommunicationPolicyHistory";
import { complexityLabels, modes, policyFields } from "./communication-labels";

const limits = {
  styleTarget: { min: 0, max: 1, step: 0.01 },
  htmlChars: { min: 1, max: 256 * 1024, step: 1 },
  htmlSections: { min: 1, max: 100, step: 1 },
  maxRepairAttempts: { min: 0, max: 1, step: 1 },
} as const;

function exampleFacts(text: string): CommunicationFacts {
  const blocks = text.split(/^#{1,6}\s+/mu);
  const measured = measureCommunicationResponse(blocks.map((section) => ({ text: section, substantive: /\S/u.test(section) })));
  return {
    ...measured, chars: measureCommunicationResponse([{ text, substantive: true }]).chars,
    multiComponent: false, dependency: false, uncertainty: false, verification: false, transition: false,
    risk: "normal", floor: "simple", comparison: "none", askVisual: false, askHtml: false,
  };
}

function validateDraft(draft: PolicyDraft) {
  return {
    policy: communicationPolicyV1Schema.parse(draft.policy),
    dictionary: communicationDictionarySchema.parse(draft.dictionary.map((entry) => ({
      ...entry, aliases: entry.aliases.map((term) => term.trim()).filter(Boolean),
      forbiddenReplacements: entry.forbiddenReplacements.map((term) => term.trim()).filter(Boolean),
    }))),
  };
}

function PolicyEditor({ companyId, projectId, snapshot, base }: {
  companyId: string; projectId: string; snapshot: PolicySnapshot; base: PolicyDraft["policy"];
}) {
  const id = useId();
  const client = useQueryClient();
  const scope = projectId ? { type: "project" as const, id: projectId } : { type: "company" as const, id: companyId };
  const key = ["communication", "policy", companyId, projectId];
  const [editing, setEditing] = useState<{ revision: number; values: PolicyDraft } | null>(null);
  const [rollback, setRollback] = useState<number | null>(null);
  const [history, setHistory] = useState(false);
  const [dictionary, setDictionary] = useState(false);
  const [example, setExample] = useState("");
  const draft = editing?.values ?? { policy: snapshot.policy ?? base, dictionary: snapshot.dictionary };
  const revision = editing?.revision ?? snapshot.revision;
  const update = (values: PolicyDraft) => setEditing({ revision, values });
  const updatePolicy = (policy: Partial<PolicyDraft["policy"]>) => update({ ...draft, policy: { ...draft.policy, ...policy } });

  const save = useMutation({
    mutationFn: (input: PolicyDraft) => communicationApi.save(companyId, scope, validateDraft(input), revision),
    onSuccess: (result) => {
      client.setQueryData(key, result);
      setEditing(null);
      setRollback(null);
      void client.invalidateQueries({ queryKey: ["communication", "history", companyId] });
      void client.invalidateQueries({ queryKey: ["communication", "agent"] });
      void client.invalidateQueries({ queryKey: ["communication", "subject"] });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) void client.invalidateQueries({ queryKey: key });
    },
  });
  const restore = useMutation({
    mutationFn: (target: number) => communicationApi.current(companyId, scope, target),
    onSuccess: (result) => {
      if (!result.policy) return;
      update({ policy: result.policy, dictionary: result.dictionary });
      setRollback(result.revision);
      save.reset();
    },
  });
  const evaluate = useMutation({
    mutationFn: () => communicationApi.evaluate(companyId, {
      facts: exampleFacts(example), ...(projectId ? { projectId } : {}), example, draft: validateDraft(draft),
    }),
  });
  const blocked = save.isPending || restore.isPending;
  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate(draft);
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        {projectId ? "Режим отчётов задаёт компания. Здесь можно изменить параметры оформления проекта."
          : "Режим компании действует для всех проектов и ролей."}
        {" "}{snapshot.revision ? "Текущая версия: " + snapshot.revision : "Действуют унаследованные настройки."}
      </p>
      <form onSubmit={submit} className="flex min-w-0 flex-col gap-3" aria-label="Настройки политики общения">
        <fieldset disabled={blocked} className="grid min-w-0 gap-3 sm:grid-cols-2">
          {!projectId && <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={id + "-mode"}>{policyFields.mode}</label>
            <NativeSelect id={id + "-mode"} value={draft.policy.mode} onChange={(event) => updatePolicy({ mode: event.target.value as PolicyDraft["policy"]["mode"] })}>
              {Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </NativeSelect>
          </div>}
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={id + "-visual"}>{policyFields.visualFrom}</label>
            <NativeSelect id={id + "-visual"} value={draft.policy.visualFrom} onChange={(event) => updatePolicy({ visualFrom: event.target.value as PolicyDraft["policy"]["visualFrom"] })}>
              {Object.entries(complexityLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </NativeSelect>
          </div>
          {(Object.keys(limits) as Array<keyof typeof limits>).map((field) => (
            <div key={field} className="flex min-w-0 flex-col gap-1">
              <label htmlFor={id + field}>{policyFields[field]}</label>
              <Input id={id + field} type="number" required {...limits[field]} value={Number.isNaN(draft.policy[field]) ? "" : draft.policy[field]}
                onChange={(event) => updatePolicy({ [field]: event.target.valueAsNumber })} />
            </div>
          ))}
        </fieldset>
        {projectId && <details onToggle={(event) => setDictionary(event.currentTarget.open)} className="rounded-md border p-3">
          <summary className="cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-ring">Словарь проекта ({draft.dictionary.length})</summary>
          {dictionary && <fieldset disabled={blocked} className="mt-2 min-w-0">
            <CommunicationDictionaryEditor value={draft.dictionary} onChange={(items) => update({ ...draft, dictionary: items })} />
          </fieldset>}
        </details>}
        {save.isError && <p role="alert" className="text-sm text-destructive">
          {save.error instanceof ApiError && save.error.status === 409
            ? "Политику уже изменили. Отмените правки, чтобы загрузить текущую версию."
            : "Не удалось сохранить политику. Проверьте права, значения и уникальность терминов."}
        </p>}
        {rollback !== null && <p role="status">Версия {rollback} загружена. Сохраните её как новую версию.</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button type="button" variant="ghost" disabled={blocked || !editing} onClick={() => { setEditing(null); setRollback(null); save.reset(); }}>Отменить правки</Button>
          <Button type="submit" disabled={blocked || !editing}>Сохранить политику</Button>
        </div>
      </form>
      <details onToggle={(event) => setHistory(event.currentTarget.open)} className="rounded-md border p-3">
        <summary className="cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-ring">История версий</summary>
        {history && <CommunicationPolicyHistory companyId={companyId} scope={scope} current={snapshot.revision} disabled={blocked || Boolean(editing)} onRestore={restore.mutate} />}
        {restore.isError && <p role="alert" className="text-destructive">Версию не удалось загрузить.</p>}
      </details>
      <div className="flex flex-col gap-2">
        <label htmlFor={id + "-example"}>Пример ответа для проверки</label>
        <Textarea id={id + "-example"} value={example} maxLength={32768} onChange={(event) => { setExample(event.target.value); evaluate.reset(); }} />
        <Button type="button" variant="outline" className="self-start" disabled={!example.trim() || evaluate.isPending || blocked} onClick={() => evaluate.mutate()}>
          Оценить без запуска агента
        </Button>
        {evaluate.isError && <p role="alert" className="text-destructive">Оценка недоступна. Проверьте настройки и словарь.</p>}
        {evaluate.data && <div role="status" className="flex flex-col gap-1 text-sm">
          <p>Сложность — {complexityLabels[evaluate.data.decision.level]}. Схема — {evaluate.data.decision.visual ? "да" : "нет"}. HTML — {evaluate.data.decision.html ? "да" : "нет"}.</p>
          {evaluate.data.clarity && <p>Коротких предложений: {evaluate.data.clarity.withinLimit} из {evaluate.data.clarity.sentenceCount}.</p>}
          {evaluate.data.clarity?.terms.map((term) => <p key={term.word} className="break-words">{term.word} → {term.canonical}</p>)}
        </div>}
      </div>
    </div>
  );
}

export function CommunicationPolicySettings({ companyId }: { companyId: string }) {
  const [projectId, setProject] = useState("");
  const [open, setOpen] = useState(false);
  const id = useId();
  const base = useQuery({
    queryKey: ["communication", "policy", companyId, ""],
    queryFn: () => communicationApi.current(companyId, { type: "company", id: companyId }),
    enabled: open,
  });
  const scoped = useQuery({
    queryKey: ["communication", "policy", companyId, projectId || null],
    queryFn: () => communicationApi.current(companyId, { type: "project", id: projectId }),
    enabled: open && Boolean(projectId),
  });
  const projects = useQuery({ ...companyProjectsQuery(companyId), enabled: open });
  const active = projectId ? scoped : base;
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)} className="flex min-w-0 max-w-2xl flex-col rounded-md border p-4">
      <summary className="cursor-pointer rounded-sm font-medium focus-visible:ring-2 focus-visible:ring-ring">Политика общения</summary>
      {open && <div className="mt-3 flex min-w-0 flex-col gap-3">
        <label htmlFor={id}>Область политики</label>
        <NativeSelect id={id} value={projectId} onChange={(event) => setProject(event.target.value)}>
          <option value="">Компания</option>
          {projects.data?.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </NativeSelect>
        {projects.isError && <p role="alert" className="text-destructive">Список проектов недоступен.</p>}
        {active.isPending && <p>Загрузка политики…</p>}
        {active.isError && <p role="alert" className="text-destructive">Политика недоступна. Проверьте права доступа.</p>}
        {active.data && base.data && <PolicyEditor key={projectId} companyId={companyId} projectId={projectId} snapshot={active.data} base={base.data?.policy ?? defaultCommunicationPolicy} />}
      </div>}
    </details>
  );
}
