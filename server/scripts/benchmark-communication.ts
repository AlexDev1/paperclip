import { cpus, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import {
  communicationReportV1Schema, decideCommunication, defaultCommunicationPolicy, type CommunicationFacts,
} from "@paperclipai/shared";
import { renderStoredCommunicationReport, reportContentHash } from "../src/modules/communication/application/reports.js";

const facts: CommunicationFacts = {
  multiComponent: true, dependency: false, uncertainty: true, verification: true, transition: false,
  risk: "normal", floor: "simple", comparison: "numeric", chars: 6000, sections: 7, askVisual: false, askHtml: false,
};
const report = communicationReportV1Schema.parse({
  version: 1, title: "Контрольный замер", status: "Готово", summary: "Отчёт для измерения рендера.",
  chunks: [{
    heading: "Результат",
    blocks: Array.from({ length: 4 }, (_, index) => ({
      blockId: "part-" + index, type: "paragraph", text: "Measured report content with escaped <tags>. ".repeat(1350),
    })),
  }],
});
const inputBytes = Buffer.byteLength(JSON.stringify(report));
if (inputBytes > 256 * 1024) throw new Error("Report fixture exceeds the target size");
const hash = reportContentHash(report);
const sample = (count: number, execute: () => void) => Array.from({ length: count }, () => {
  const started = performance.now();
  execute();
  return performance.now() - started;
});
const statistics = (samples: number[]) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    samples: samples.length,
    p50Ms: Number(sorted[Math.ceil(0.5 * samples.length) - 1]!.toFixed(4)),
    p95Ms: Number(sorted[Math.ceil(0.95 * samples.length) - 1]!.toFixed(4)),
  };
};
const render = () => { renderStoredCommunicationReport(report, "final", hash); };

if (!isMainThread) {
  sample(5, render);
  parentPort!.postMessage({ ready: true });
  parentPort!.once("message", () => parentPort!.postMessage({ measurements: sample(25, render) }));
} else {
  const work = Array.from({ length: 4 }, () => new Worker(new URL(import.meta.url)));
  let ready = 0;
  const responses = work.map((worker) => new Promise<number[]>((resolve, reject) => {
    worker.on("message", (result: { ready: true } | { measurements: number[] }) => {
      if ("measurements" in result) {
        resolve(result.measurements);
        return;
      }
      ready += 1;
      if (ready === work.length) {
        for (const renderer of work) renderer.postMessage("render");
      }
    });
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error("Renderer worker exited before reporting: " + code)));
  }));
  try {
    sample(100, () => { decideCommunication(facts, defaultCommunicationPolicy); });
    const policy = statistics(sample(1000, () => { decideCommunication(facts, defaultCommunicationPolicy); }));
    const rendering = statistics((await Promise.all(responses)).flat());
    console.log(JSON.stringify({
      node: process.version, cpu: cpus()[0]?.model, logicalCpus: cpus().length,
      ramGiB: Number((totalmem() / (1024 ** 3)).toFixed(1)),
      policy, rendering, rendererWorkers: work.length, inputBytes,
    }, null, 2));
    if (policy.p95Ms >= 50 || rendering.p95Ms >= 3000) process.exitCode = 1;
  } finally {
    await Promise.all(work.map((worker) => worker.terminate()));
  }
}
