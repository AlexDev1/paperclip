import type { CommunicationLevel, CommunicationPolicyV1 } from "@paperclipai/shared";

export const complexityLabels: Record<CommunicationLevel, string> = {
  simple: "Простая", medium: "Средняя", high: "Высокая", critical: "Критическая",
};

export const policyFields = {
  mode: "Режим",
  styleTarget: "Доля коротких предложений",
  visualFrom: "Схема начиная со сложности",
  htmlChars: "Порог HTML по символам",
  htmlSections: "Порог HTML по разделам",
  maxRepairAttempts: "Попыток исправления",
} as const satisfies Partial<Record<keyof CommunicationPolicyV1, string>>;

export const modes = { off: "Выключено", observe: "Наблюдение", enforce: "Применять к отчётам" } as const;
