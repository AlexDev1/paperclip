import { expect, test } from "@playwright/test";
import { idle, json, send, setup } from "./agent-chat.shared";

test.use({ trace: "retain-on-failure" });
test.setTimeout(120_000);

test("answering questions in chat and inbox updates both open surfaces", async ({ page, request, context }) => {
  const f = await setup(request);
  const inbox = await context.newPage();
  try {
    await page.goto(f.route);
    for (const answerIn of ["chat", "inbox"] as const) {
      await send(page, { action: "question" });
      await expect(page.getByRole("radio", { name: "Garden club", exact: true }).last()).toBeVisible({ timeout: 45_000 });
      if (answerIn === "chat") await inbox.goto(`/${f.company.issuePrefix}/decisions`);
      const inboxQuestion = inbox.getByRole("radio", { name: "Garden club", exact: true });
      await expect(inboxQuestion).toBeVisible({ timeout: 20_000 });
      const answeringPage = answerIn === "chat" ? page : inbox;
      await answeringPage.getByRole("radio", { name: "Garden club", exact: true }).last().click();
      await answeringPage.getByRole("button", { name: "Submit answers", exact: true }).last().click();
      await expect(inboxQuestion).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByRole("radio", { name: "Garden club", exact: true })).toHaveCount(0, { timeout: 20_000 });
      const chat = await json(await request.get(f.chatPath));
      await expect.poll(async () => {
        const feed = await json(await request.get(`/api/companies/${f.company.id}/attention?all=true&view=mine`));
        return feed.items.filter((item: any) => item.sourceKind === "issue_thread_interaction" && item.relatedIssue?.id === chat.id).length;
      }).toBe(0);
      await idle(request, f.chatPath, answerIn === "chat" ? 2 : 4);
    }
  } finally { await inbox.close(); await f.restore(); }
});

test("a routine delivers a first digest, unread state, source link and replyable history", async ({ page, request }) => {
  const f = await setup(request, { agentCount: 2 });
  try {
    await page.goto(`/${f.company.issuePrefix}/chats/${f.agents[1].id}`);
    await expect(page.getByTestId("task-chat-thread").locator(':scope > [aria-busy="false"]')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("task-chat-composer-input")).toBeVisible();
    const routine = await json(await request.post(`/api/companies/${f.company.id}/routines`, { data: {
      title: "Morning PR review", description: "proactive-digest-fixture", assigneeAgentId: f.agent.id,
    } }));
    await json(await request.post(`/api/routines/${routine.id}/run`, { data: { idempotencyKey: "browser-morning" } }));
    await expect(page.getByLabel(/unread chats/)).toBeVisible({ timeout: 45_000 });
    await expect(page.getByLabel(/unread chats/)).toBeVisible();
    let chat: any;
    await expect.poll(async () => {
      chat = await json(await request.get(f.chatPath));
      return chat?.isUnreadForMe;
    }).toBe(true);
    const comments = await json(await request.get(`/api/issues/${chat.id}/comments`));
    const digest = comments.find((c: any) => c.metadata?.chatMessage);
    expect(digest.authorAgentId).toBe(f.agent.id);
    const sourceId = digest.metadata.chatMessage.sourceTaskId;
    const source = await json(await request.get(`/api/issues/${sourceId}`));
    expect(source.originKind).toBe("routine_execution");
    expect(await json(await request.get(`/api/issues/${chat.id}/runs`))).toEqual([]);
    await page.reload();
    await expect(page.getByLabel(/unread chats/)).toBeVisible();
    await page.goto(f.route);
    await expect(page.getByText("Morning PR digest", { exact: true })).toBeVisible();
    const sourceLink = page.getByRole("link", { name: `From ${source.identifier}`, exact: true });
    await expect(sourceLink).toBeVisible();
    await expect.poll(async () => (await json(await request.get(f.chatPath))).isUnreadForMe).toBe(false);
    await sourceLink.click();
    await expect(page).toHaveURL(new RegExp(`/issues/${source.identifier}`));
    await expect(page.getByText("Digest delivered.", { exact: true })).toBeVisible();
    const identity = page.getByTestId("task-chat-agent-identity").filter({ hasText: f.agent.name }).first();
    const chatPath = `/${f.company.issuePrefix}/chats/${f.agent.urlKey}`;
    await expect(identity).toHaveAccessibleName(f.agent.name);
    await expect(identity).toHaveAttribute("href", chatPath);
    await identity.click();
    await expect(page).toHaveURL(chatPath);
    await expect(page.getByText("Morning PR digest", { exact: true })).toBeVisible();
    await expect(identity).toHaveAttribute("href", `/${f.company.issuePrefix}/agents/${f.agent.id}/overview`);
    await send(page, { action: "digest-followup", text: "Which was the first PR?" });
    await idle(request, f.chatPath, 2);
    await expect(page.getByText("The first PR in your morning digest is PR 123.", { exact: true })).toBeVisible({ timeout: 45_000 });
  } finally { await f.restore(); }
});

test("keeps screenshots and legacy answers attached to their question across Task and Inbox", async ({ page, request, context }) => {
  const fixture = await setup(request);
  const inbox = await context.newPage();
  const screenshot = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB6kAAAAASUVORK5CYII=",
    "base64",
  );
  const createIssue = (title: string) => request.post(`/api/companies/${fixture.company.id}/issues`, {
    data: { title, status: "backlog" },
  }).then(json);
  const questionPath = (id: string) => `/api/issues/${id}/interactions`;
  const createQuestion = (issueId: string, title: string) => request.post(questionPath(issueId), {
    data: {
      kind: "ask_user_questions", title, continuationPolicy: "none",
      payload: {
        version: 1,
        questions: [
          { id: "notes", prompt: "What should we record?", required: true, selectionMode: "single",
            options: [{ id: "written", label: "Write notes", freeText: true }] },
          { id: "decision", prompt: "Which result should we file?", required: true, selectionMode: "single",
            allowOther: false, options: [{ id: "keep", label: "Keep the result" }, { id: "replace", label: "Replace the result" }] },
        ],
      },
    },
  }).then(json);
  const draft = (target: typeof page) => target.getByTestId("question-text-answer-composer").locator("[contenteditable=true]");
  const fileInput = (target: typeof page) => target.getByLabel("Attach image to answer for What should we record?");
  try {
    const first = await createIssue("Question attachment draft");
    const second = await createIssue("Separate question draft");
    const firstQuestion = await createQuestion(first.id, "Attachment confirmation");
    await createQuestion(second.id, "Separate confirmation");
    const taskRoute = (id: string) => `/${fixture.company.issuePrefix}/issues/${id}`;

    await page.goto(taskRoute(first.identifier));
    await draft(page).fill("Keep this context");
    await fileInput(page).setInputFiles({ name: "discard.png", mimeType: "image/png", buffer: screenshot });
    await expect(page.getByRole("img", { name: "discard.png" })).toBeVisible();
    await draft(page).press("ControlOrMeta+a");
    await draft(page).press("Backspace");
    await expect(page.getByRole("img", { name: "discard.png" })).toHaveCount(0);
    await draft(page).fill("Keep this context");
    await fileInput(page).setInputFiles({ name: "evidence.png", mimeType: "image/png", buffer: screenshot });
    await expect(page.getByRole("img", { name: "evidence.png" })).toBeVisible();

    await page.goto(taskRoute(second.identifier));
    await expect(draft(page)).toBeVisible();
    await expect(draft(page)).not.toContainText("Keep this context");
    await expect(page.getByRole("img", { name: "evidence.png" })).toHaveCount(0);
    await page.goto(taskRoute(first.identifier));
    await expect(draft(page)).toContainText("Keep this context");
    await expect(page.getByRole("img", { name: "evidence.png" })).toBeVisible();

    await inbox.goto(`/${fixture.company.issuePrefix}/decisions`);
    const card = inbox.getByRole("article").filter({
      has: inbox.getByRole("heading", { name: "Attachment confirmation", exact: true }),
    });
    await expect(card.getByTestId("question-text-answer-composer").locator("[contenteditable=true]"))
      .toContainText("Keep this context");
    await expect(card.getByRole("img", { name: "evidence.png" })).toBeVisible();
    await card.getByRole("button", { name: "Next", exact: true }).click();
    await expect(card.getByRole("radio", { name: "Other", exact: true })).toHaveCount(0);
    await expect(card.getByRole("img", { name: "evidence.png" })).toHaveCount(0);
    await card.getByRole("radio", { name: "Keep the result" }).click();
    await card.getByRole("button", { name: "Submit answers", exact: true }).click();

    await expect.poll(async () => {
      const interactions = await request.get(questionPath(first.id)).then(json);
      return interactions.find((item: { id: string; status: string }) => item.id === firstQuestion.id)?.status;
    }).toBe("answered");
    const interactions = await request.get(questionPath(first.id)).then(json);
    const receipt = interactions.find((item: { id: string }) => item.id === firstQuestion.id);
    expect(receipt.result.answers).toEqual(expect.arrayContaining([
      expect.objectContaining({ questionId: "notes", otherText: expect.stringMatching(/Keep this context[\s\S]*evidence\.png.*\/api\/attachments\//) }),
      expect.objectContaining({ questionId: "decision", optionIds: ["keep"] }),
    ]));
    expect(JSON.stringify(receipt.result)).not.toContain("discard.png");
    await expect(draft(page)).toHaveCount(0);
    const resultImage = page.getByRole("button", { name: "Open image: evidence.png", exact: true }).last();
    await expect(resultImage).toBeVisible();
    const resultSrc = await resultImage.getAttribute("src");
    expect(resultSrc).toMatch(/\/api\/attachments\/[0-9a-f-]+\/content/);
    expect((await request.get(resultSrc!)).ok()).toBe(true);
  } finally {
    await inbox.close();
    await fixture.restore();
  }
});
