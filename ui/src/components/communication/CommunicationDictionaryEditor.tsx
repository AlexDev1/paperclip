import { useId } from "react";
import type { CommunicationDictionary } from "@paperclipai/shared";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

const splitLines = (value: string) => value.split("\n");

function DictionaryTerm({
  entry, position, onChange, onRemove,
}: {
  entry: CommunicationDictionary[number];
  position: number;
  onChange: (patch: Partial<CommunicationDictionary[number]>) => void;
  onRemove: () => void;
}) {
  const id = useId();
  return (
    <fieldset className="flex min-w-0 flex-col gap-2 rounded-md border p-3">
      <legend className="px-1">Термин {position}</legend>
      <label htmlFor={id + "-canonical"}>Основное название</label>
      <Input id={id + "-canonical"} required maxLength={160} value={entry.canonical} onChange={(event) => onChange({ canonical: event.target.value })} />
      <label htmlFor={id + "-locale"}>Язык (например, ru)</label>
      <Input id={id + "-locale"} required value={entry.locale} onChange={(event) => onChange({ locale: event.target.value })} />
      <label htmlFor={id + "-definition"}>Определение</label>
      <Textarea id={id + "-definition"} required maxLength={2000} value={entry.definition} onChange={(event) => onChange({ definition: event.target.value })} />
      <label htmlFor={id + "-aliases"}>Синонимы, по одному на строку</label>
      <Textarea id={id + "-aliases"} value={entry.aliases.join("\n")} onChange={(event) => onChange({ aliases: splitLines(event.target.value) })} />
      <label htmlFor={id + "-forbidden"}>Запрещённые замены, по одной на строку</label>
      <Textarea id={id + "-forbidden"} value={entry.forbiddenReplacements.join("\n")} onChange={(event) => onChange({ forbiddenReplacements: splitLines(event.target.value) })} />
      <Button type="button" size="sm" variant="ghost" className="self-start" onClick={onRemove}>Удалить термин {position}</Button>
    </fieldset>
  );
}

export function CommunicationDictionaryEditor({ value, onChange }: { value: CommunicationDictionary; onChange: (value: CommunicationDictionary) => void }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {value.map((entry, index) => <DictionaryTerm key={index} entry={entry} position={index + 1}
        onChange={(patch) => onChange(value.map((item, position) => position === index ? { ...item, ...patch } : item))}
        onRemove={() => onChange(value.filter((_, position) => position !== index))}
      />)}
      <Button type="button" size="sm" variant="outline" className="self-start" disabled={value.length >= 200} onClick={() =>
        onChange([...value, { canonical: "", locale: "ru", definition: "", aliases: [], forbiddenReplacements: [] }])
      }>Добавить термин</Button>
    </div>
  );
}
