/** A deliberately narrow hint; prose never creates a dependency. */
export function explicitCommentWait(body: string): string | null {
  const text = body.trim();
  if (/\b(?:no longer waiting|not waiting|wait (?:is )?(?:over|cancelled))\b|не\s+жд[её]м|больше\s+не\s+жд[её]м|ожидание\s+(?:снято|отменено)/iu.test(text)) return null;
  const match = /^(?:жд[её]м|waiting\s+for)\s+([a-z][a-z0-9]*-\d+)(?=$|[\s.,!?:;])/iu.exec(text);
  return match?.[1]?.toUpperCase() ?? null;
}

export function commentWaitWhenNoBlockers(body: string, summary: { complete: boolean; roots: readonly unknown[] } | null | undefined): string | null {
  return summary?.complete && summary.roots.length === 0 ? explicitCommentWait(body) : null;
}
