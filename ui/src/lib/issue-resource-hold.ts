type VisibleComment = { id: string; body: string; createdAt: string | Date; deletedAt?: string | Date | null };
type Hold = { commentId: string; at: string | Date; source: "measurement" | "message" };

export function resourceHoldAge(at: string | Date, now: string | Date = new Date()): string {
  const minutes = Math.max(0, Math.floor((+new Date(now) - +new Date(at)) / 60_000));
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

/** Read explicit resource-HOLD statements only; a visible message is not proof of current resource state. */
export function latestVisibleResourceHold(comments: readonly VisibleComment[]): Hold | null {
  let latest: Hold | null = null;
  let releasedAt = -Infinity;
  for (const comment of [...comments].filter(item => !item.deletedAt && Number.isFinite(+new Date(item.createdAt))).sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt))) {
    let inCode = false;
    const lines = comment.body.split(/\r?\n/).filter(line => {
      if (/^\s*```/.test(line)) { inCode = !inCode; return false; }
      return !inCode && !/^\s*>/.test(line);
    });
    const marker = lines.find(line => /^\s*(?:resource\s+hold|hold\s+resource|ресурсн[а-яё]*\s+hold|hold\s+ресурс[а-яё]*)(?=$|[\s:—-])/iu.test(line));
    if (!marker) continue;
    const releaseText = marker.replace(/\bnot\s+(?:yet\s+)?(?:released|cleared|cancelled)\b|не\s+(?:снят[оа]?|отмен[её]н[оа]?)/giu, "");
    if (/\b(?:released|cleared|cancelled)\b|снят[оа]?|отмен[её]н[оа]?/iu.test(releaseText)) {
      latest = null;
      releasedAt = +new Date(comment.createdAt);
      continue;
    }
    const measurements = lines.map(line => /^\s*(?:measurement|measured|замер|измерено)\s*:\s*(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))/iu.exec(line)?.[1])
      .filter((value): value is string => !!value && Number.isFinite(Date.parse(value)) && Date.parse(value) <= +new Date(comment.createdAt))
      .sort((a, b) => Date.parse(b) - Date.parse(a));
    const measurement = measurements[0];
    if (measurement && Date.parse(measurement) <= releasedAt) continue;
    if (measurement && latest?.source === "measurement" && Date.parse(measurement) <= +new Date(latest.at)) continue;
    latest = { commentId: comment.id, at: measurement ?? comment.createdAt, source: measurement ? "measurement" : "message" };
  }
  return latest;
}
