const [role, agentJson, rootId] = process.argv.slice(2);
const agents = JSON.parse(agentJson);
const { PAPERCLIP_API_URL: base, PAPERCLIP_API_KEY: token, PAPERCLIP_RUN_ID: runId,
  PAPERCLIP_COMPANY_ID: companyId, PAPERCLIP_AGENT_ID: agentId } = process.env;

async function api(path, method = "GET", data, headers = {}) {
  const response = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Paperclip-Run-Id": runId, ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${body}`);
  return body ? JSON.parse(body) : null;
}

const issues = await api(`/companies/${companyId}/issues`);
const root = issues.find((issue) => issue.id === rootId);
const childIssue = issues.find((issue) => issue.parentId === rootId);
const child = childIssue?.status === "done" ? undefined : childIssue;
const childInteractions = role === "Lead" && child ? await api(`/issues/${child.id}/interactions`) : [];
const addressed = childInteractions.some((entry) => entry.status === "pending" && entry.addresseeAgentId === agentId);
const task = child && (child.assigneeAgentId === agentId || addressed) ? child : root;
if (!task || task.status === "done") process.exit(0);
const issueId = task.id;
const issuePath = `/issues/${issueId}`;
const comments = await api(issuePath + "/comments");
const has = (author, body) => comments.some((comment) => comment.authorAgentId === agents[author] && comment.body === body);
const update = (data) => api(issuePath, "PATCH", data);
const assign = (target, comment) => update({ assigneeAgentId: agents[target], comment });
const getPlan = () => api(issuePath + "/documents/plan");
const question = (target, prompt) => api(issuePath + "/interactions", "POST", {
  kind: "ask_user_questions", resolverPolicy: "not_creator", addresseeAgentId: agents[target],
  payload: { version: 1, questions: [{ id: "scope", prompt, selectionMode: "single", required: true,
    options: [{ id: "ok", label: "Continue" }] }] },
});

const interactions = await api(issuePath + "/interactions");
const addressedQuestion = interactions.find((entry) =>
  entry.kind === "ask_user_questions" && entry.status === "pending" && entry.addresseeAgentId === agentId);
if (addressedQuestion) {
  await api(issuePath + `/interactions/${addressedQuestion.id}/respond`, "POST", {
    answers: [{ questionId: "scope", optionIds: ["ok"] }],
  });
}
if (task.assigneeAgentId === agentId) {
  await api(issuePath + "/checkout", "POST", { agentId, expectedStatuses: [task.status] });
  if (role === "PM") {
    if (has("Lead", "QA confirmed the corrected work.")) {
      await api(issuePath + "/reports", "POST", {
        logicalResponseId: "final", baseRevision: 0, kind: "final",
        payload: { version: 1, title: "Delivery", status: "Done", summary: "Reviewed and verified",
          chunks: [{ blocks: [{ type: "paragraph", blockId: "result", text: "QA verified the corrected work." }] }] },
      }, { "Idempotency-Key": "autopilot-final" });
      await update({ status: "done", comment: "PM delivered the result." });
    } else if (comments.some((comment) => comment.authorAgentId === agents.Architect)
      && has("Architect", `Approved revision ${(await getPlan()).latestRevisionId}`)) {
      await assign("Lead", "PM handed off the approved revision.");
    } else {
      const amended = has("Architect", "Architect requested a QA acceptance criterion.");
      const plan = "# Plan\n\n```yaml\nmaxRounds: 10\nstages: [Dev, Reviewer, QA]\nreturnTo: Lead\n```";
      const change = amended
        ? { body: plan + "\n\nQA verifies the corrected work.", baseRevisionId: (await getPlan()).latestRevisionId }
        : { body: plan };
      await api(issuePath + "/documents/plan", "PUT", { format: "markdown", ...change });
      await assign("Architect", "PM requested review of the current plan.");
    }
  } else if (role === "Architect") {
    const plan = await getPlan();
    await assign("PM", plan.body.includes("QA verifies the corrected work.")
      ? `Approved revision ${plan.latestRevisionId}`
      : "Architect requested a QA acceptance criterion.");
  } else if (role === "Lead" && !task.parentId) {
    if (childIssue?.status === "done") {
      if (interactions.length === 0) await question("PM", "Should the final report include the QA correction?");
      await assign("PM", "QA confirmed the corrected work.");
    } else if (!has("Lead", "Lead delegated implementation.")) {
      const childIssue = await api(`/companies/${companyId}/issues`, "POST", {
        title: "Implement and verify the change", parentId: issueId, assigneeAgentId: agents.Dev, status: "todo",
      });
      await update({ status: "blocked", blockedByIssueIds: [childIssue.id], comment: "Lead delegated implementation." });
    }
  } else if (role === "Dev") {
    if (!interactions.some((entry) => entry.kind === "ask_user_questions")) {
      await question("Lead", "Is the scope limited to this child task?");
      await assign("Lead", "Dev requested scope clarification.");
    } else if (interactions.some((entry) => entry.kind === "ask_user_questions" && entry.status === "answered")) {
      await assign("Reviewer", has("QA", "QA requested a correction.") ? "Dev corrected the defect." : "Dev implemented the change.");
    }
  } else if (role === "Reviewer") {
    await assign("QA", has("Dev", "Dev corrected the defect.") ? "Reviewer verified the correction." : "Reviewer completed initial review.");
  } else if (role === "QA") {
    if (has("Reviewer", "Reviewer verified the correction.")) await assign("Lead", "QA verified the correction.");
    else await assign("Dev", "QA requested a correction.");
  } else if (role === "Lead") {
    if (has("QA", "QA verified the correction.")) {
      await update({ status: "done", comment: "Lead accepted the verified child." });
    } else {
      await assign("Dev", "Lead returned the clarified task to Dev.");
    }
  }
}
