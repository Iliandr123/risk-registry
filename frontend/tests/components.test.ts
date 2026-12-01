import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import next from "next";
import { chromium, type Browser } from "playwright-core";
import type {
  Account, McpTokenStatus, Proposal, ProposalDetails, PublishedRisk, RiskGroup, RiskHistory, RiskList, RiskOccurrence, RiskOccurrencePage,
} from "../src/app/api";
import { contractBackend, type Exchange } from "./contract-backend.ts";

const authorId = "11111111-1111-4111-8111-111111111111";
const riskId = "22222222-2222-4222-8222-222222222222";
const versionId = "33333333-3333-4333-8333-333333333333";
const cookie = "__Host-risk_session=mock-session";
const title = "Задержка обработки заявок";
const participant = { id: authorId, displayName: "Автор первого предложения" };
const assignee = { ...participant, active: true };
const replacement = { id: "44444444-4444-4444-8444-444444444444", displayName: "Другой участник" };
const payments = { id: "88888888-8888-4888-8888-888888888888", name: "Оплаты" };
const signIn = { id: "99999999-9999-4999-8999-999999999999", name: "Аутентификация" };
const disabledAssignee = { ...replacement, active: false };
const account: Account = {
  ...assignee, login: "author", isAdmin: false, isReviewer: false, mustChangePassword: false,
};
const published: PublishedRisk = {
  riskId, hasOpenDraft: false, author: participant, assignee: null, assignmentRevision: 1,
  group: null, groupRevision: 1,
  snapshot: {
    versionId, title, likelihood: 4, impact: 10,
    priority: { score: 40, category: "HIGH", criticalImpact: true },
    riskState: "ACTIVE", trigger: "Ручные операции", immediateEffect: "Очередь растёт",
    userOrProductImpact: "Клиенты ждут ответа", loss: null,
  },
  assessment: { date: "2026-03-31", manualReviewDate: null, reviewDueDate: "2026-06-30", reviewRequired: true },
};
const summary = {
  riskId, publishedVersionId: versionId, title, assignee: null, group: null, likelihood: 4, impact: 10,
  riskState: "ACTIVE", priority: published.snapshot.priority, assessment: published.assessment, hasOpenDraft: false,
} as const;
const list: RiskList = {
  view: "active",
  items: [summary],
};
const firstProposal: Proposal = {
  riskId, versionId, revision: 3, status: "IN_REVIEW", kind: "FIRST", author: participant,
  fields: {
    title, likelihood: 4, impact: 10, riskState: "ACTIVE", trigger: "Ручные операции",
    immediateEffect: "Очередь растёт", userOrProductImpact: "Клиенты ждут ответа", loss: null,
    trackerUrl: null, decisionNote: null, closureReason: null, groupId: null,
  },
};
const descriptionPrompts = [
  "Что может произойти и при каких условиях? Какой части продукта это касается?",
  "Что сразу нарушится в работе системы или процесса, если это произойдёт?",
  "Что изменится для пользователей или продукта? Какое действие станет недоступно, усложнится или даст результат позже?",
  "Кто и что потеряет? Опишите потери словами и добавьте масштаб, если он известен.",
];
const history: RiskHistory = { riskId, publishedVersions: [{ ...published.snapshot, owner: null }], events: [] };
const path = { id: riskId };
const submissionId = "eeeeeeee-1111-4111-8111-111111111111";
const retrySubmissionId = "eeeeeeee-2222-4222-8222-222222222222";
const notFound = { code: "NOT_FOUND", message: "Карточка не найдена." };
const occurredAt = "2026-04-01T12:00:00Z";
const occurrence = {
  id: "66666666-6666-4666-8666-666666666666", revision: 1, author: participant,
  text: "Очередь выросла после обновления", url: "https://example.test/bugs/42", createdAt: occurredAt,
} satisfies RiskOccurrence;
const olderOccurrence = {
  ...occurrence, id: "77777777-7777-4777-8777-777777777777", text: "Время обработки удвоилось",
  url: null, createdAt: "2026-03-31T08:30:00Z",
} satisfies RiskOccurrence;

function occurrencesExchange(items: RiskOccurrence[] = [], nextCursor: string | null = null, cursor?: string): Exchange {
  return { operation: "listRiskOccurrences", path, cookie, query: cursor ? { cursor } : undefined,
    status: 200, reply: { items, nextCursor } satisfies RiskOccurrencePage };
}

function cardExchanges(card: PublishedRisk | null, draft: Proposal | null, journal: RiskHistory,
  occurrences = occurrencesExchange(), explicit = !!draft, details?: Partial<ProposalDetails>,
  currentCases = { items: [] as RiskOccurrence[], occurrenceSetRevision: 1 }): Exchange[] {
  const editable = draft?.status === "DRAFT" || draft?.status === "RETURNED";
  const proposalPath = { ...path, versionId: draft?.versionId ?? versionId };
  const proposal = draft && {
    riskId, versionId: draft.versionId, kind: draft.kind, author: draft.author, status: draft.status,
    revision: draft.revision, events: [], comparison: null,
    latestSubmission: editable ? null : { eventId: "1", group: draft.fields.groupId === payments.id ? payments : null,
      fields: draft.kind === "FIRST" ? draft.fields : { riskState: draft.fields.riskState, closureReason: draft.fields.closureReason },
      occurrences: [] },
    ...(editable ? { editableFields: draft.fields } : {}),
    ...details,
  };
  return [
    { operation: "getRisk", path, cookie, status: card ? 200 : 404, reply: card ?? notFound },
    explicit ? { operation: "getRiskProposal", path: proposalPath, cookie, status: proposal ? 200 : 404, reply: proposal ?? notFound }
      : { operation: "getRiskDraft", path, cookie, status: draft ? 200 : 404, reply: draft ?? notFound },
    ...(!explicit ? [{ operation: "getRiskHistory" as const, path, cookie, status: 200, reply: journal }] : []),
    ...(card && (!explicit || draft?.kind === "EDIT") ? [occurrences] : []),
    ...(explicit && proposal?.kind === "FIRST" && proposal.editableFields
      ? [{ operation: "listRiskProposalOccurrences" as const, path: proposalPath, cookie, status: 200, reply: currentCases }] : []),
  ];
}

function submissionExchange(fields: object, revision: number, operationId = submissionId, occurrenceSetRevision = 1,
  responseDraft?: string | null): Exchange {
  return { operation: "submitRiskProposal", path: { ...path, versionId }, cookie, csrf: "submit-csrf",
    body: { operationId, expectedRevision: revision, expectedOccurrenceSetRevision: occurrenceSetRevision, fields,
      ...(responseDraft !== undefined ? { responseDraft } : {}) },
    status: 200, reply: { riskId, versionId, revision: revision + 1, status: "IN_REVIEW", operationId, submittedAt: occurredAt } };
}

function pageExchanges(profile: Account, result: RiskList, query: Record<string, string> = { view: result.view },
  people = [participant], groups: RiskGroup[] = []): Exchange[] {
  return [
    { operation: "getProfile", cookie, status: 200, reply: profile },
    { operation: "listRisks", query, cookie, status: 200, reply: result },
    { operation: "listParticipants", cookie, status: 200, reply: people },
    { operation: "listRiskGroups", cookie, status: 200, reply: groups },
  ];
}

test("компоненты пилота через сервер Next.js и контрактную HTTP-заглушку", { timeout: 120_000 }, async (t) => {
  const backend = await contractBackend();
  t.after(() => backend.close());
  t.after(() => backend.assertComplete());
  process.env.RISK_API_ORIGIN = backend.origin;
  const frontend = next({ dev: false });
  t.after(() => frontend.close());
  await frontend.prepare();
  const server = createServer(frontend.getRequestHandler());
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://localhost:${address.port}`;

  async function signedInPage(browser: Browser) {
    const page = await browser.newPage();
    await page.addInitScript((ids) => {
      let index = 0;
      const randomUUID = crypto.randomUUID.bind(crypto);
      crypto.randomUUID = () => ids[index++] ?? randomUUID();
    }, [submissionId, retrySubmissionId] as const);
    await page.context().addCookies([{ url: "https://localhost/", name: "__Host-risk_session", value: "mock-session",
      secure: true, httpOnly: true, sameSite: "Lax" }]);
    return page;
  }

  async function groupScreenshot(page: Awaited<ReturnType<typeof signedInPage>>, name: string) {
    const directory = process.env.PILOT_GROUP_SCREENSHOTS;
    if (!directory) return;
    await mkdir(directory, { recursive: true });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(directory, name), fullPage: true });
  }

  async function openTab(page: Awaited<ReturnType<typeof signedInPage>>, name: string) {
    await page.getByRole("link", { name, exact: true }).click();
    await page.getByRole("tabpanel", { name, exact: true }).waitFor();
  }

  await t.test("профиль управляет MCP-токеном и показывает секрет только после выпуска", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      page.setDefaultTimeout(10_000);
      const directory = process.env.PILOT_MCP_SCREENSHOTS;
      if (directory) await mkdir(directory, { recursive: true });
      const screenshot = async (name: string) => {
        if (directory) await page.screenshot({ path: join(directory, name), fullPage: true });
      };
      const profileUrl = base + "/?view=profile";
      const expiresAt = "2026-12-29T12:34:56Z";
      const replacementExpiry = "2026-12-30T11:22:33Z";
      const secret = "example-only-mcp-token-for-component-tests";
      const replacementSecret = "example-only-replacement-mcp-token";
      const absent = { status: "ABSENT", expiresAt: null } satisfies McpTokenStatus;
      const active = { status: "ACTIVE", expiresAt } satisfies McpTokenStatus;
      const expired = { status: "EXPIRED", expiresAt: occurredAt } satisfies McpTokenStatus;
      const profile = (status: McpTokenStatus, context = cookie): Exchange[] => [
        { operation: "getProfile", cookie: context, status: 200, reply: account },
        { operation: "getMcpTokenStatus", cookie: context, status: 200, reply: status },
      ];
      const issue = page.getByRole("button", { name: "Выпустить токен", exact: true });
      const reissue = page.getByRole("button", { name: "Перевыпустить токен" });
      const revoke = page.getByRole("button", { name: "Отозвать токен" });
      const tokenRegion = page.getByRole("region", { name: "Персональный MCP-токен" });
      const secretNotice = page.getByRole("region", { name: "Секрет нового токена" });
      const csrfCookie = "__Host-risk_csrf=mcp-context";
      const withCsrf = `${cookie}; ${csrfCookie}`;

      backend.expect(profile(absent));
      const html = await page.goto(profileUrl);
      assert.match(await html!.text(), /Токена нет/);
      await issue.waitFor();
      assert.equal(await revoke.count(), 0);
      await screenshot("mcp-token-absent.png");

      const csrfError = { code: "CSRF_REJECTED", message: "CSRF-проверка не прошла." };
      backend.expect([{ operation: "issueMcpToken", cookie, status: 403, reply: csrfError }]);
      const rejected = await page.request.post(base + "/api/me/mcp-token");
      assert.equal(rejected.status(), 403);
      assert.deepEqual(await rejected.json(), csrfError);

      backend.expect([
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: "issue-csrf" },
          setCookies: [csrfCookie + "; Path=/; Secure; SameSite=Lax"] },
        { operation: "issueMcpToken", cookie: withCsrf, csrf: "issue-csrf", status: 201, reply: { token: secret, expiresAt } },
      ]);
      const issuedResponse = page.waitForResponse((response) =>
        response.url().endsWith("/api/me/mcp-token") && response.request().method() === "POST");
      await issue.click();
      assert.equal((await issuedResponse).headers()["cache-control"], "no-store");
      await secretNotice.getByText(secret, { exact: true }).waitFor();
      await tokenRegion.getByText("Токен действует", { exact: true }).waitFor();
      const expiry = tokenRegion.locator("time");
      assert.equal(await expiry.getAttribute("datetime"), expiresAt);
      assert.match(await expiry.innerText(), /29 дек\. 2026 г\., 12:34:56 UTC/);
      await screenshot("mcp-token-issued.png");

      backend.expect([{ operation: "getProfile", cookie: withCsrf, status: 200, reply: account }]);
      await page.getByRole("link", { name: "Сменить пароль" }).click();
      await page.getByRole("heading", { name: "Смена пароля" }).waitFor();
      backend.expect(profile(active, withCsrf));
      await page.getByRole("link", { name: "Профиль", exact: true }).click();
      await reissue.waitFor();
      assert.equal(await expiry.getAttribute("datetime"), expiresAt);
      assert.equal(await secretNotice.count(), 0);
      assert.doesNotMatch(await page.content(), new RegExp(secret));
      await screenshot("mcp-token-active.png");

      backend.expect([
        { operation: "getCsrfToken", cookie: withCsrf, status: 200, reply: { token: "replace-csrf" } },
        { operation: "issueMcpToken", cookie: withCsrf, csrf: "replace-csrf", status: 201,
          reply: { token: replacementSecret, expiresAt: replacementExpiry } },
      ]);
      page.once("dialog", (dialog) => dialog.accept());
      await reissue.click();
      await secretNotice.getByText(replacementSecret, { exact: true }).waitFor();
      assert.equal(await expiry.getAttribute("datetime"), replacementExpiry);
      await page.getByRole("button", { name: "Скрыть секрет" }).click();
      assert.equal(await secretNotice.count(), 0);
      assert.doesNotMatch(await page.content(), new RegExp(replacementSecret));

      backend.expect([
        { operation: "getCsrfToken", cookie: withCsrf, status: 200, reply: { token: "revoke-csrf" } },
        { operation: "revokeMcpToken", cookie: withCsrf, csrf: "revoke-csrf", status: 204 },
      ]);
      page.once("dialog", (dialog) => dialog.accept());
      await revoke.click();
      await tokenRegion.getByText("Токена нет", { exact: true }).waitFor();
      assert.equal(await expiry.count(), 0);
      assert.equal(await revoke.count(), 0);

      backend.expect(profile(expired, withCsrf));
      await page.reload();
      await tokenRegion.getByText("Срок действия истёк", { exact: true }).waitFor();
      assert.equal(await expiry.getAttribute("datetime"), expired.expiresAt);
      await issue.waitFor();
      assert.equal(await secretNotice.count(), 0);
      await screenshot("mcp-token-expired.png");
    } finally {
      await browser.close();
      backend.assertComplete();
    }
  });

  await t.test("карточка открывает контекст списка и сохраняет фильтры и ввод при смене вкладки", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      page.setDefaultTimeout(10_000);
      const query = { view: "active", q: "заявок", reviewRequired: "true" } as const;
      const assigned = { ...published, assignee, hasOpenDraft: true };
      const completionFields = { ...firstProposal.fields };
      delete completionFields.groupId;
      const draft: Proposal = { ...firstProposal, versionId: "aaaaaaaa-1111-4111-8111-111111111111", kind: "EDIT",
        fields: { ...completionFields, riskState: "REMOVED", closureReason: "Меры приняты" } };
      const cases: { profile: Account; result: RiskList; query: Record<string, string> }[] = [
        { profile: account, result: list, query },
        { profile: account, result: { view: "mine", items: [draft] }, query: { view: "mine" } },
        { profile: { ...account, ...replacement, isReviewer: true },
          result: { view: "review", items: [{ ...draft, group: null }] }, query: { view: "review" } },
      ];
      for (const entry of cases) {
        const startsPublished = entry.result.view === "active";
        backend.expect(pageExchanges(entry.profile, entry.result, entry.query));
        await page.goto(`${base}/?${new URLSearchParams(entry.query)}`);
        backend.expect([
          ...pageExchanges(entry.profile, entry.result, entry.query),
          ...cardExchanges(assigned, draft, history, undefined, !startsPublished),
        ]);
        await page.getByRole("link", { name: title, exact: true }).click();
        const card = page.getByRole("tabpanel", { name: "Карточка" });
        await card.getByText(startsPublished ? "Опубликованная версия" : "Предложение о завершении", { exact: true }).waitFor();
        assert.equal(await card.getByText(startsPublished ? "Предложение о завершении" : "Опубликованная версия",
          { exact: true }).count(), 0);
        if (!startsPublished) await card.getByText("Статус · На ревью", { exact: true }).waitFor();
        const screenshots = process.env.PILOT_PUBLISHED_SCREENSHOTS;
        if (screenshots && entry.result.view !== "mine") {
          await mkdir(screenshots, { recursive: true });
          await page.screenshot({ path: join(screenshots, startsPublished ? "published-card.png" : "completion-card.png"),
            fullPage: true });
        }
        backend.expect([
          ...pageExchanges(entry.profile, entry.result, entry.query),
          ...cardExchanges(assigned, draft, history, undefined, startsPublished),
        ]);
        await page.getByRole("link", { name: startsPublished ? "Открыть предложение" : "Открыть опубликованный риск" }).click();
        await card.getByText(startsPublished ? "Предложение о завершении" : "Опубликованная версия", { exact: true }).waitFor();
        assert.equal(new URL(page.url()).searchParams.get("version"), startsPublished ? draft.versionId : null);
        const backUrl = await page.getByRole("link", { name: "← К списку" }).getAttribute("href");
        assert.ok(backUrl);
        assert.equal(new URL(backUrl, base).search,
          `?${new URLSearchParams(entry.query)}`);
        backend.assertComplete();
        backend.expect(pageExchanges(entry.profile, entry.result, entry.query));
        await page.getByRole("link", { name: "← К списку" }).click();
        await page.getByRole("link", { name: title, exact: true }).waitFor();
        backend.assertComplete();
      }
      backend.expect([...pageExchanges(account, list, query), ...cardExchanges(assigned, null, history)]);
      await page.goto(`${base}/?${new URLSearchParams({ ...query, risk: riskId, tab: "history" })}`);
      await page.getByRole("tabpanel", { name: "История" }).getByRole("heading", { name: "История" }).waitFor();
      assert.equal(await page.getByRole("link", { name: "Открыть предложение" }).count(), 0);
      await page.getByRole("link", { name: "Карточка", exact: true }).click();
      await page.getByRole("button", { name: "Редактировать", exact: true }).click();
      const name = page.getByLabel("Название *", { exact: true });
      assert.equal(await page.getByRole("tabpanel", { name: "Карточка" }).locator("dt")
        .filter({ hasText: /^Если…$/ }).count(), 0);
      assert.equal(await page.getByLabel("Если… *", { exact: true }).count(), 1);
      await name.fill("Несохранённое название");
      if (process.env.PILOT_PUBLISHED_SCREENSHOTS) {
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: join(process.env.PILOT_PUBLISHED_SCREENSHOTS, "published-edit.png"), fullPage: true });
      }
      await page.getByRole("link", { name: "Случаи проявления", exact: true }).click();
      assert.equal(new URL(page.url()).searchParams.get("tab"), "occurrences");
      await page.getByRole("button", { name: "Добавить случай" }).click();
      await page.getByLabel("Описание случая").fill("Несохранённый случай");
      await page.getByRole("link", { name: "Карточка", exact: true }).click();
      assert.equal(await name.inputValue(), "Несохранённое название");
      assert.equal(new URL(page.url()).searchParams.get("reviewRequired"), "true");
      const back = page.getByRole("link", { name: "← К списку" });
      const warning = page.waitForEvent("dialog");
      const attempt = back.click();
      const dialog = await warning;
      assert.equal(dialog.type(), "beforeunload");
      await dialog.dismiss();
      await attempt;
      assert.equal(await name.inputValue(), "Несохранённое название");
      const reloadWarning = page.waitForEvent("dialog");
      const attemptReload = page.evaluate(() => window.location.reload());
      const reloadDialog = await reloadWarning;
      assert.equal(reloadDialog.type(), "beforeunload");
      await reloadDialog.dismiss();
      await attemptReload;
      assert.equal(await name.inputValue(), "Несохранённое название");
      await page.goBack();
      await page.getByRole("tabpanel", { name: "Случаи проявления" }).waitFor();
      assert.equal(await page.getByLabel("Описание случая").inputValue(), "Несохранённый случай");
      await page.getByRole("button", { name: "Отмена", exact: true }).click();
      await page.getByRole("link", { name: "Карточка", exact: true }).click();
      await page.getByRole("button", { name: "Отмена", exact: true }).click();
      await page.getByRole("heading", { name: title, exact: true }).waitFor();
      assert.equal(await name.count(), 0);
      backend.expect([...pageExchanges(account, { view: "mine", items: [firstProposal] }),
        ...cardExchanges(null, firstProposal, { ...history, publishedVersions: [] })]);
      await page.goto(`${base}/?view=mine&risk=${riskId}&version=${versionId}&tab=occurrences`);
      await page.getByRole("tabpanel", { name: "Случаи проявления" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Добавить случай" }).count(), 0);
      assert.equal(await page.getByRole("link", { name: "Открыть опубликованный риск" }).count(), 0);
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("сервер показывает фильтры и карточку в HTML без выполнения JavaScript", async () => {
    const query = { view: "active", q: "заявок", assignee: authorId, category: "HIGH" };
    backend.expect([
      ...pageExchanges(account, { ...list, items: [{ ...summary, assignee }] }, query),
      ...cardExchanges({ ...published, assignee }, null, history),
    ]);
    const response = await fetch(`${base}/?${new URLSearchParams({ ...query, risk: riskId })}`, {
      headers: { cookie: `unrelated=ignore; ${cookie}` },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const html = await response.text();
    backend.assertComplete();
    assert.match(html, /<h2>Задержка обработки заявок<\/h2>/);
    assert.match(html, /Опубликованная версия/);
    assert.match(html, /Критические последствия/);
    assert.match(html, /Предложил<\/dt><dd>Автор первого предложения/);
    assert.doesNotMatch(html, /Изменить назначение/);
  });

  await t.test("прямое сохранение сохраняет ввод при ошибке и сверяет изменения с текущей версией", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const query = { view: "active", q: "заявок" };
      const assigned = { ...published, assignee };
      const current = { ...assigned, snapshot: { ...assigned.snapshot,
        versionId: "aaaaaaaa-1111-4111-8111-111111111111", title: "Текущее название заявок",
        decisionNote: "Текущая мера", trigger: "Уточнённая причина", immediateEffect: "Очередь удваивается" } };
      const updated = { ...current, snapshot: { ...current.snapshot,
        versionId: "bbbbbbbb-1111-4111-8111-111111111111", title: "Уточнена обработка заявок", immediateEffect: null } };
      const journal: RiskHistory = { ...history, publishedVersions: [{ ...updated.snapshot, owner: null }], events: [{
        action: "FIELDS_UPDATED", actor: participant, occurredAt, versionId: updated.snapshot.versionId,
        changes: [{ field: "title", previousValue: current.snapshot.title, newValue: updated.snapshot.title },
          { field: "immediateEffect", previousValue: current.snapshot.immediateEffect, newValue: null }],
      }] };
      const patch = (body: unknown, status: number, reply: unknown): Exchange[] => [
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: "published-edit-csrf" } },
        { operation: "updatePublishedRisk", path, cookie, csrf: "published-edit-csrf", body, status, reply },
      ];
      backend.expect([...pageExchanges(account, list, query), ...cardExchanges(assigned, null, history)]);
      await page.goto(`${base}/?${new URLSearchParams({ ...query, risk: riskId })}`);
      await page.getByRole("button", { name: "Редактировать", exact: true }).click();
      const form = page.getByRole("form", { name: "Редактирование опубликованного риска" });
      const name = form.getByLabel("Название *", { exact: true });
      const note = form.getByLabel("Решение и меры");
      const trigger = form.getByLabel("Если… *", { exact: true });
      const impact = form.getByLabel("В результате… *", { exact: true });
      const effect = form.getByLabel("То…", { exact: true });
      const save = form.getByRole("button", { name: "Сохранить изменения" });
      await name.fill(updated.snapshot.title);
      await note.fill("Мой вариант меры");
      await effect.fill("");
      await trigger.fill(" ");
      await impact.fill("");
      await save.click();
      await form.locator('textarea[name="trigger"][aria-invalid="true"]:focus').waitFor();
      assert.equal(await impact.getAttribute("aria-invalid"), "true");
      assert.equal(await name.inputValue(), updated.snapshot.title);
      await trigger.fill(assigned.snapshot.trigger!);
      await impact.fill(assigned.snapshot.userOrProductImpact!);
      const originalRequest = { expectedPublishedVersionId: versionId,
        fields: { title: updated.snapshot.title, decisionNote: "Мой вариант меры", immediateEffect: null } };
      backend.expect(patch(originalRequest, 400, { code: "INVALID_REQUEST", message: "Проверьте поля риска." }));
      await save.click();
      await form.getByRole("alert").getByText("Проверьте поля риска.").waitFor();
      assert.equal(await name.inputValue(), updated.snapshot.title);
      assert.equal(await note.inputValue(), "Мой вариант меры");

      backend.expect([
        ...patch(originalRequest, 409, { code: "RISK_CONFLICT", message: "Версия изменилась." }),
        { operation: "getRisk", path, cookie, status: 200, reply: current },
      ]);
      await save.click();
      const comparison = form.getByRole("region", { name: "Сверка полей" });
      await comparison.getByText("Текущее значение · Текущая мера").waitFor();
      await comparison.getByText("Ваш ввод · Мой вариант меры").waitFor();
      const effectComparison = comparison.locator("dl > div").filter({ has: page.getByText("То…", { exact: true }) });
      await effectComparison.getByText("Ваш ввод · Не указано", { exact: true }).waitFor();
      await effectComparison.getByText("Текущее значение · Очередь удваивается", { exact: true }).waitFor();
      assert.equal(await name.inputValue(), updated.snapshot.title);
      assert.equal(await save.isDisabled(), true);
      assert.equal(await form.getByLabel("Если… *", { exact: true }).inputValue(), current.snapshot.trigger);
      const screenshots = process.env.PILOT_PUBLISHED_SCREENSHOTS;
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        await page.screenshot({ path: join(screenshots, "published-conflict.png"), fullPage: true });
      }
      await comparison.locator("dl > div").filter({ hasText: "Решение и меры" })
        .getByRole("button", { name: "Взять текущее значение" }).click();
      assert.equal(await note.inputValue(), "Текущая мера");
      await form.getByRole("button", { name: "Подтвердить сверку" }).click();
      backend.expect([
        ...patch({ expectedPublishedVersionId: current.snapshot.versionId,
          fields: { title: updated.snapshot.title, immediateEffect: null } }, 200, updated),
        { operation: "getRiskHistory", path, cookie, status: 200, reply: journal },
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        { operation: "listRisks", query, cookie, status: 200, reply: {
          ...list, items: [{ ...summary, title: updated.snapshot.title, publishedVersionId: updated.snapshot.versionId }],
        } },
      ]);
      await save.click();
      await page.getByRole("heading", { name: updated.snapshot.title, exact: true }).waitFor();
      await openTab(page, "История");
      await page.getByText(`${current.snapshot.title} → ${updated.snapshot.title}`, { exact: true }).waitFor();
      await page.getByText("Очередь удваивается → Не указано", { exact: true }).waitFor();
      const snapshot = page.locator("details").filter({ hasText: `Версия 1 · ${updated.snapshot.title}` });
      await snapshot.locator("summary").click();
      await snapshot.getByText(descriptionPrompts[1], { exact: true }).waitFor();
      assert.equal(await form.count(), 0);
      assert.equal(new URL(page.url()).searchParams.get("q"), query.q);
      backend.assertComplete();
      if (screenshots) await page.screenshot({ path: join(screenshots, "published-history.png"), fullPage: true });
      const updatedList = { ...list,
        items: [{ ...summary, title: updated.snapshot.title, publishedVersionId: updated.snapshot.versionId }] };
      backend.expect(pageExchanges(account, updatedList, query));
      await page.getByRole("link", { name: "← К списку" }).click();
      await page.getByRole("link", { name: updated.snapshot.title, exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("q"), query.q);
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  function reviewDateList(card: PublishedRisk): RiskList {
    return { view: "active", items: [{ ...summary, assignee: card.assignee, assessment: card.assessment,
      publishedVersionId: card.snapshot.versionId }] };
  }

  function reviewDateRefresh(card: PublishedRisk, journal: RiskHistory): Exchange[] {
    return [
      { operation: "getRiskHistory", path, cookie, status: 200, reply: journal },
      { operation: "listParticipants", cookie, status: 200, reply: [participant] },
      { operation: "listRisks", query: { view: "active" }, cookie, status: 200, reply: reviewDateList(card) },
    ];
  }

  await t.test("ручная дата сохраняется вместе с мерами, сверяется при конфликте и сбрасывается", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const assigned = { ...published, assignee };
      const manualDate = "2026-10-15";
      const manualLabel = "15 окт. 2026 г.";
      const note = "Проверить время обработки после автоматизации";
      const scheduled = { ...assigned, snapshot: { ...assigned.snapshot, decisionNote: note,
        versionId: "aaaaaaaa-1111-4111-8111-111111111111" },
        assessment: { ...assigned.assessment, manualReviewDate: manualDate, reviewDueDate: manualDate, reviewRequired: false } };
      const scheduledEvent: RiskHistory["events"][number] = {
        action: "FIELDS_UPDATED", actor: participant, occurredAt, versionId: scheduled.snapshot.versionId,
        changes: [
          { field: "decisionNote", previousValue: null, newValue: note },
          { field: "manualReviewDate", previousValue: null, newValue: manualDate },
        ],
      };
      const scheduledHistory = { ...history, events: [scheduledEvent] };
      const patch = (body: unknown, status: number, reply: unknown): Exchange[] => [
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: "manual-review-date-csrf" } },
        { operation: "updatePublishedRisk", path, cookie, csrf: "manual-review-date-csrf", body, status, reply },
      ];
      const edit = page.getByRole("button", { name: "Редактировать", exact: true });
      const form = page.getByRole("form", { name: "Редактирование опубликованного риска" });
      const date = form.getByLabel("Ручная дата пересмотра");
      const save = form.getByRole("button", { name: "Сохранить изменения" });
      const assessment = page.locator(".assessment");
      backend.expect([...pageExchanges(account, reviewDateList(assigned)), ...cardExchanges(assigned, null, history)]);
      await page.goto(`${base}/?view=active&risk=${riskId}`);
      await edit.click();
      assert.equal(await date.inputValue(), "");
      await form.getByLabel("Решение и меры").fill(note);
      await date.fill(manualDate);
      const screenshots = process.env.PILOT_REVIEW_DATE_SCREENSHOTS;
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        await form.screenshot({ path: join(screenshots, "manual-review-date-editor.png") });
      }
      backend.expect([
        ...patch({ expectedPublishedVersionId: versionId, fields: { decisionNote: note },
          manualReviewDate: manualDate, expectedManualReviewDate: null }, 200, scheduled),
        ...reviewDateRefresh(scheduled, scheduledHistory),
      ]);
      await save.click();
      await assessment.getByText(/Назначен вручную/).waitFor();
      await assessment.getByText(manualLabel, { exact: true }).waitFor();
      assert.equal(await assessment.getByText("Требует пересмотра").count(), 0);
      await openTab(page, "История");
      await page.getByText(`Автоматический срок → ${manualLabel}`, { exact: true }).waitFor();
      await page.waitForLoadState("networkidle");
      backend.assertComplete();
      backend.expect(pageExchanges(account, reviewDateList(scheduled)));
      await page.getByRole("link", { name: "← К списку" }).click();
      await page.getByRole("cell", { name: manualLabel, exact: true }).waitFor();
      backend.assertComplete();

      backend.expect([...pageExchanges(account, reviewDateList(scheduled)),
        ...cardExchanges(scheduled, null, scheduledHistory)]);
      await page.getByRole("link", { name: title }).click();
      await edit.click();
      assert.equal(await date.inputValue(), manualDate);
      await date.fill("2026-11-10");
      const currentDate = "2026-12-20";
      const currentLabel = "20 дек. 2026 г.";
      const current = { ...scheduled, snapshot: { ...scheduled.snapshot, versionId: "bbbbbbbb-1111-4111-8111-111111111111" },
        assessment: { ...scheduled.assessment, manualReviewDate: currentDate, reviewDueDate: currentDate } };
      backend.expect([
        ...patch({ expectedPublishedVersionId: scheduled.snapshot.versionId, fields: {},
          manualReviewDate: "2026-11-10", expectedManualReviewDate: manualDate },
        409, { code: "RISK_CONFLICT", message: "Срок пересмотра изменился." }),
        { operation: "getRisk", path, cookie, status: 200, reply: current },
      ]);
      await save.click();
      const comparison = form.getByRole("region", { name: "Сверка полей" });
      await comparison.getByText("Ваш ввод · 10 нояб. 2026 г.", { exact: true }).waitFor();
      await comparison.getByText(`Текущее значение · ${currentLabel}`, { exact: true }).waitFor();
      assert.equal(await date.inputValue(), "2026-11-10");
      assert.equal(await save.isDisabled(), true);
      await comparison.getByRole("button", { name: "Взять текущее значение" }).click();
      assert.equal(await date.inputValue(), currentDate);
      await comparison.getByRole("button", { name: "Подтвердить сверку" }).click();
      await form.getByRole("button", { name: "Сбросить ручную дату" }).click();
      assert.equal(await date.inputValue(), "");

      const reset = { ...current, snapshot: { ...current.snapshot, versionId: "cccccccc-1111-4111-8111-111111111111" },
        assessment: published.assessment };
      const resetHistory: RiskHistory = { ...scheduledHistory, events: [scheduledEvent, {
        ...scheduledEvent, versionId: reset.snapshot.versionId,
        changes: [{ field: "manualReviewDate", previousValue: currentDate, newValue: null }],
      }] };
      backend.expect([
        ...patch({ expectedPublishedVersionId: current.snapshot.versionId, fields: {},
          manualReviewDate: null, expectedManualReviewDate: currentDate }, 200, reset),
        ...reviewDateRefresh(reset, resetHistory),
      ]);
      await save.click();
      await assessment.getByText("30 июн. 2026 г.", { exact: true }).waitFor();
      await assessment.getByText("Требует пересмотра", { exact: true }).waitFor();
      assert.equal(await assessment.getByText(/Назначен вручную/).count(), 0);
      await openTab(page, "История");
      await page.getByText(`${currentLabel} → Автоматический срок`, { exact: true }).waitFor();
      await page.waitForLoadState("networkidle");
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("ревьюер может отменить или подтвердить снятие ручной даты", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const reviewer = { ...account, isReviewer: true };
      const manualDate = "2026-10-15";
      const manualLabel = "15 окт. 2026 г.";
      const scheduled = { ...published,
        assessment: { ...published.assessment, manualReviewDate: manualDate, reviewDueDate: manualDate } };
      backend.expect([...pageExchanges(reviewer, reviewDateList(scheduled)), ...cardExchanges(scheduled, null, history)]);
      await page.goto(`${base}/?view=active&risk=${riskId}`);
      const confirm = page.getByRole("button", { name: "Подтвердить оценку", exact: true });
      const dialog = page.getByRole("dialog", { name: "Снять ручную дату пересмотра?" });
      const assessment = page.locator(".assessment");
      await confirm.click();
      await dialog.getByText(`При подтверждении оценки дата ${manualLabel} будет снята.`, { exact: false }).waitFor();
      const screenshots = process.env.PILOT_REVIEW_DATE_SCREENSHOTS;
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        await page.screenshot({ path: join(screenshots, "manual-review-date-confirmation.png") });
      }
      await dialog.getByRole("button", { name: "Отмена", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await assessment.getByText(manualLabel, { exact: true }).waitFor();
      await assessment.getByText("Требует пересмотра", { exact: true }).waitFor();
      await page.waitForLoadState("networkidle");
      backend.assertComplete();

      const confirmed = { ...scheduled, assessment: {
        date: "2026-10-15", manualReviewDate: null, reviewDueDate: "2027-01-15", reviewRequired: false,
      } };
      const confirmedHistory: RiskHistory = { ...history, events: [{
        action: "CONFIRM_ASSESSMENT", actor: participant, occurredAt, versionId, removedManualReviewDate: manualDate,
      }] };
      backend.expect([
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: "confirm-assessment-csrf" } },
        { operation: "confirmRiskAssessment", path, cookie, csrf: "confirm-assessment-csrf",
          body: { expectedPublishedVersionId: versionId }, status: 200, reply: confirmed },
        ...reviewDateRefresh(confirmed, confirmedHistory),
      ]);
      await confirm.click();
      await dialog.getByRole("button", { name: "Подтвердить оценку и снять дату" }).click();
      await assessment.getByText("15 янв. 2027 г.", { exact: true }).waitFor();
      assert.equal(await assessment.getByText("Требует пересмотра").count(), 0);
      await openTab(page, "История");
      await page.getByText(`Снята ручная дата пересмотра · ${manualLabel}`, { exact: true }).waitFor();
      await page.waitForLoadState("networkidle");
      backend.assertComplete();
      backend.expect(pageExchanges(reviewer, reviewDateList(confirmed)));
      await page.getByRole("link", { name: "← К списку" }).click();
      await page.getByRole("cell", { name: "15 янв. 2027 г.", exact: true }).waitFor();
      assert.equal(await page.getByText("Требует пересмотра", { exact: true }).count(), 0);
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("первая страница случаев доступна в HTML, следующая загружается по курсору", async () => {
    const cursor = "older+page/2=";
    const opening = [...pageExchanges(account, list),
      ...cardExchanges(published, null, history, occurrencesExchange([occurrence], cursor))];
    const url = `${base}/?view=active&risk=${riskId}&tab=occurrences`;
    backend.expect(opening);
    const response = await fetch(url, { headers: { cookie } });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<h2[^>]*>Случаи проявления риска<\/h2>/);
    const timestamp = html.match(/<time datetime="2026-04-01T12:00:00Z">(.*?)<\/time>/i)?.[1];
    assert.match(timestamp?.replaceAll("<!-- -->", "") ?? "", /12:00:00 UTC$/);
    assert.match(html, /href="https:\/\/example\.test\/bugs\/42"/);
    assert.ok(html.includes(occurrence.text!));
    backend.assertComplete();

    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      backend.expect(opening);
      await page.goto(url);
      const section = page.getByRole("region", { name: "Случаи проявления риска" });
      const more = section.getByRole("button", { name: "Загрузить ещё случаи" });
      backend.expect([occurrencesExchange([olderOccurrence], null, cursor)]);
      await more.click();
      await section.getByText(olderOccurrence.text!).waitFor();
      assert.equal(await section.getByRole("listitem").count(), 2);
      assert.equal(await more.count(), 0);
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("карточка учитывает роль участника и состояние риска при работе со случаями", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const section = page.getByRole("region", { name: "Случаи проявления риска" });
      const teammate = { ...account, ...replacement };
      const screenshotDir = process.env.PILOT_OCCURRENCE_SCREENSHOTS;
      const archived: PublishedRisk = {
        ...published, snapshot: { ...published.snapshot, riskState: "REMOVED", closureReason: "Приняты меры" },
      };
      const archive: RiskList = { view: "archive", items: [{ ...summary, riskState: "REMOVED" }] };
      for (const profile of [account, teammate, { ...teammate, isReviewer: true }, { ...teammate, isAdmin: true }]) {
        backend.expect([...pageExchanges(profile, list),
          ...cardExchanges(published, null, history, occurrencesExchange([occurrence, olderOccurrence]))]);
        await page.goto(`${base}/?view=active&risk=${riskId}&tab=occurrences`);
        await section.getByRole("button", { name: "Добавить случай" }).waitFor();
        const actions = profile === teammate ? 0 : 2;
        assert.equal(await section.getByRole("button", { name: "Исправить" }).count(), actions);
        assert.equal(await section.getByRole("button", { name: "Удалить" }).count(), actions);
        if (profile === account && screenshotDir) {
          await page.screenshot({ path: join(screenshotDir, "risk-occurrences-active.png"), fullPage: true });
        }
        backend.assertComplete();
      }
      backend.expect([...pageExchanges({ ...teammate, isReviewer: true, isAdmin: true }, archive),
        ...cardExchanges(archived, null, history, occurrencesExchange([occurrence, olderOccurrence]))]);
      await page.goto(`${base}/?view=archive&risk=${riskId}&tab=occurrences`);
      await section.getByText(occurrence.text!).waitFor();
      assert.equal(await section.getByRole("button", { name: /Добавить случай|Исправить|Удалить/ }).count(), 0);
      if (screenshotDir) {
        await page.screenshot({ path: join(screenshotDir, "risk-occurrences-archive.png"), fullPage: true });
      }
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("форма случая сохраняет ввод при ошибке и перечитывает список после записи", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const section = page.getByRole("region", { name: "Случаи проявления риска" });
      const add = section.getByRole("button", { name: "Добавить случай" });
      const save = section.getByRole("button", { name: "Сохранить случай" });
      const text = section.getByLabel("Описание случая");
      const url = section.getByLabel("Ссылка на случай");
      const csrf = "occurrence-csrf";
      const write = (exchange: Omit<Exchange, "cookie" | "csrf">): Exchange[] => [
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: csrf } },
        { ...exchange, cookie, csrf },
      ];
      const cardUrl = `${base}/?view=active&risk=${riskId}&tab=occurrences`;
      backend.expect([...pageExchanges(account, list), ...cardExchanges(published, null, history)]);
      await page.goto(cardUrl);
      await section.getByText("Случаев пока нет.").waitFor();
      await add.click();
      await save.click();
      await section.getByRole("alert").filter({ hasText: "Введите описание случая или ссылку." }).waitFor();
      await text.fill(occurrence.text!);
      await url.fill("/bugs/42");
      await save.click();
      await section.getByRole("alert").filter({ hasText: "Укажите абсолютную ссылку" }).waitFor();
      assert.equal(await text.inputValue(), occurrence.text);
      assert.equal(await url.inputValue(), "/bugs/42");

      const entries: RiskOccurrence[] = [
        { ...occurrence, url: null },
        { ...olderOccurrence, text: null, url: "http://example.test/bugs/43" },
        { ...occurrence, id: replacement.id },
      ];
      const items: RiskOccurrence[] = [];
      for (const [index, item] of entries.entries()) {
        if (index > 0) await add.click();
        await text.fill(item.text ?? "");
        await url.fill(item.url ?? "");
        const create = { operation: "createRiskOccurrence" as const, path, body: { text: item.text, url: item.url } };
        if (index === 2) {
          backend.expect(write({ ...create, status: 400, reply: { code: "INVALID_REQUEST", message: "Проверьте ссылку." } }));
          await save.click();
          await section.getByRole("alert").filter({ hasText: "Проверьте ссылку." }).waitFor();
          assert.equal(await text.inputValue(), item.text);
          assert.equal(await url.inputValue(), item.url);
        }
        items.unshift(item);
        backend.expect([...write({ ...create, status: 201, reply: item }), occurrencesExchange(items.slice())]);
        await save.click();
        await section.getByRole("listitem").nth(index).waitFor();
        assert.equal(await section.getByRole("listitem").count(), index + 1);
        backend.assertComplete();
      }

      const entry = section.getByRole("listitem").first();
      const edit = entry.getByRole("button", { name: "Исправить" });
      const remove = entry.getByRole("button", { name: "Удалить" });
      const edited = { ...items[0], text: "Уточнённое описание", url: null, revision: 2 };
      const occurrencePath = { ...path, occurrenceId: edited.id };
      const patch = { operation: "updateRiskOccurrence" as const, path: occurrencePath,
        body: { text: edited.text, url: edited.url, expectedRevision: 1 } };
      await edit.click();
      assert.equal(await text.inputValue(), items[0].text);
      await text.fill(edited.text);
      await url.fill("");
      backend.expect(write({ ...patch, status: 409, reply: { code: "RISK_CONFLICT", message: "Случай уже изменён." } }));
      await save.click();
      const reload = section.getByRole("button", { name: "Обновить карточку" });
      await reload.waitFor();
      assert.equal(await text.inputValue(), edited.text);
      assert.equal(await save.isDisabled(), true);
      page.once("dialog", async (dialog) => {
        assert.match(dialog.message(), /Несохранённые изменения/);
        await dialog.dismiss();
      });
      await reload.click();
      assert.equal(await text.inputValue(), edited.text);
      backend.assertComplete();
      backend.expect([...cardExchanges(published, null, history, occurrencesExchange(items.slice())),
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        { operation: "listRisks", query: { view: "active" }, cookie, status: 200, reply: list }]);
      page.once("dialog", (dialog) => dialog.accept());
      await reload.click();
      await edit.click();
      await text.fill(edited.text);
      await url.fill("");
      items[0] = edited;
      backend.expect([...write({ ...patch, status: 200, reply: edited }), occurrencesExchange(items.slice())]);
      await save.click();
      await entry.getByText(edited.text).waitFor();
      page.once("dialog", (dialog) => dialog.dismiss());
      await remove.click();
      await entry.getByText(edited.text).waitFor();
      backend.assertComplete();

      page.once("dialog", (dialog) => dialog.accept());
      backend.expect([...write({ operation: "deleteRiskOccurrence", path: occurrencePath,
        query: { expectedRevision: "2" }, status: 204 }), occurrencesExchange(items.slice(1))]);
      await remove.click();
      await section.getByText(edited.text).waitFor({ state: "detached" });
      assert.equal(await section.getByRole("listitem").count(), 2);
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("реестр показывает три состояния назначения, фильтр и исторический перенос", async () => {
    const query = { view: "active", assignee: "needs-assignment" };
    const disabledRisk = { ...summary, riskId: replacement.id, title: "Старый риск", assignee: disabledAssignee };
    const migrated: RiskHistory = {
      ...history,
      publishedVersions: [{ ...published.snapshot, owner: disabledAssignee }],
      events: [{ action: "ASSIGNMENT_MIGRATED", versionId, actor: null, occurredAt,
        previousAssignee: null, newAssignee: replacement }],
    };
    backend.expect([
      ...pageExchanges(account, { ...list, items: [summary, disabledRisk] }, query),
    ]);
    const needing = await (await fetch(`${base}/?${new URLSearchParams(query)}`, { headers: { cookie } })).text();
    assert.match(needing, /<th>Ответственный<\/th>/);
    assert.match(needing, /<td>Не назначен<\/td>/);
    assert.match(needing, /<td>Другой участник<small[^>]*>Требуется замена/);
    assert.match(needing, /value="needs-assignment" selected="">Требует назначения/);
    backend.assertComplete();

    const assignedQuery = { view: "active", assignee: authorId };
    backend.expect(pageExchanges(account, { ...list, items: [{ ...summary, assignee }] }, assignedQuery));
    const assigned = await (await fetch(`${base}/?${new URLSearchParams(assignedQuery)}`, { headers: { cookie } })).text();
    assert.match(assigned, /<td>Автор первого предложения<\/td>/);
    backend.assertComplete();

    const archive: RiskList = { view: "archive", items: [{ ...disabledRisk, riskState: "REMOVED" }] };
    const archived = { ...published, assignee: disabledAssignee,
      snapshot: { ...published.snapshot, riskState: "REMOVED" as const, closureReason: "Риск устранён" } };
    backend.expect(pageExchanges({ ...account, isAdmin: true }, archive));
    const archiveList = await (await fetch(`${base}/?view=archive`, { headers: { cookie } })).text();
    assert.doesNotMatch(archiveList, /Требует назначения/);
    backend.assertComplete();
    backend.expect([
      ...pageExchanges({ ...account, isAdmin: true }, archive, { view: "archive", assignee: replacement.id }),
      ...cardExchanges(archived, null, migrated),
    ]);
    const response = await fetch(`${base}/?view=archive&assignee=${replacement.id}&risk=${riskId}`, { headers: { cookie } });
    const html = (await response.text()).replaceAll("<!-- -->", "");
    assert.match(html, /Предложил<\/dt><dd>Автор первого предложения/);
    assert.match(html, /Ответственный<\/dt><dd>Другой участник<small[^>]*>Требуется замена/);
    assert.match(html, /Прежний владелец<\/dt><dd>Другой участник/);
    assert.match(html, /Перенесено из прежнего реестра/);
    assert.match(html, /Система · /);
    assert.match(html, /Не назначен → Другой участник/);
    assert.doesNotMatch(html, /Изменить назначение/);
    backend.assertComplete();
  });

  await t.test("сервер ограничивает прямой переход по роли", async () => {
    backend.expect([{ operation: "getProfile", cookie, status: 200, reply: account }]);
    const response = await fetch(`${base}/?view=review`, { headers: { cookie } });
    assert.match(await response.text(), /Раздел недоступен для вашей роли/);
    backend.assertComplete();
  });

  await t.test("форма входа передаёт CSRF и сохраняет обе cookie ответа", async () => {
    const csrfCookie = "__Host-risk_csrf=mock-context";
    const attributes = "; Path=/; Secure; HttpOnly; SameSite=Lax";
    const unauthenticated = { code: "UNAUTHORIZED", message: "Войдите в реестр." };
    backend.expect([
      { operation: "getProfile", status: 401, reply: unauthenticated },
      { operation: "getCsrfToken", status: 200, reply: { token: "mock-csrf" }, setCookies: [csrfCookie + attributes] },
      { operation: "createSession", cookie: csrfCookie, csrf: "mock-csrf",
        body: { login: "author", password: "test fixture password" }, status: 200, reply: account,
        setCookies: [cookie + attributes, "__Host-risk_csrf=; Max-Age=0" + attributes] },
      { operation: "getProfile", cookie, status: 200, reply: account },
      { operation: "listRisks", query: { view: "active" }, cookie, status: 200, reply: list },
      { operation: "listParticipants", cookie, status: 200, reply: [participant] },
      { operation: "listRiskGroups", cookie, status: 200, reply: [] },
    ]);
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await browser.newPage();
      await page.goto(base);
      await page.getByLabel("Логин", { exact: true }).fill("author");
      await page.getByLabel("Пароль", { exact: true }).fill("test fixture password");
      const session = page.waitForResponse((response) => response.url().endsWith("/api/session"));
      await page.getByRole("button", { name: "Войти" }).click();
      const response = await session;
      assert.equal(response.status(), 200);
      assert.deepEqual((await response.headerValues("set-cookie")).sort(),
        [cookie + attributes, "__Host-risk_csrf=; Max-Age=0" + attributes].sort());
      await page.getByRole("link", { name: title }).waitFor();
      const cookies = await page.context().cookies();
      assert.deepEqual(cookies.map(({ name, secure, httpOnly, sameSite }) => ({ name, secure, httpOnly, sameSite })), [
        { name: "__Host-risk_session", secure: true, httpOnly: true, sameSite: "Lax" },
      ]);
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("действие ревью передаёт ревизию и показывает конфликт", async () => {
    const proposal = firstProposal;
    const conflict = "Обновите карточку и повторите действие.";
    backend.expect([
      { operation: "getProfile", cookie, status: 200, reply: { ...account, isReviewer: true } },
      { operation: "listRisks", query: { view: "review" }, cookie, status: 200,
        reply: { view: "review", items: [{ ...proposal, group: null }] } },
      { operation: "listParticipants", cookie, status: 200, reply: [participant] },
      { operation: "listRiskGroups", cookie, status: 200, reply: [] },
      ...cardExchanges(null, proposal, { riskId, publishedVersions: [], events: [] }),
      { operation: "getCsrfToken", cookie, status: 200, reply: { token: "review-csrf" } },
      { operation: "actOnRiskDraft", path: { id: riskId, action: "approve" }, cookie, csrf: "review-csrf",
        body: { versionId, expectedRevision: 3 }, status: 409,
        reply: { code: "RISK_CONFLICT", message: conflict } },
    ]);
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      await page.goto(`${base}/?view=review&risk=${riskId}&version=${versionId}`);
      assert.equal(await page.getByRole("button", { name: "Назначить ответственного" }).count(), 0);
      assert.equal(await page.getByRole("button", { name: "Изменить группу" }).count(), 0);
      await page.getByRole("button", { name: "Утвердить", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: conflict }).waitFor();
      await page.getByRole("button", { name: "Обновить карточку" }).waitFor();
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("правки доступны только активному ревьюеру первого предложения на ревью", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const reviewer = { ...account, isReviewer: true };
      const cases = [
        { profile: account, proposal: firstProposal },
        { profile: reviewer, proposal: { ...firstProposal, status: "RETURNED" as const } },
        { profile: reviewer, proposal: { ...firstProposal, status: "APPROVED" as const } },
        { profile: reviewer, proposal: { ...firstProposal, kind: "EDIT" as const,
          fields: { ...firstProposal.fields, riskState: "REMOVED" as const, closureReason: "Риск снят" } } },
      ];
      for (const { profile, proposal } of cases) {
        backend.expect([
          ...pageExchanges(profile, { view: "mine", items: [] }),
          ...cardExchanges(proposal.kind === "EDIT" ? published : null, proposal, history),
        ]);
        const page = await signedInPage(browser);
        await page.goto(`${base}/?view=mine&risk=${riskId}&version=${versionId}`);
        const card = page.getByRole("tabpanel", { name: "Карточка" });
        await card.getByText("Автор · " + participant.displayName).waitFor();
        assert.equal(await card.getByRole("button", { name: "Внести правки" }).count(), 0);
        backend.assertComplete();
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });

  await t.test("ревьюер правит собственное предложение на месте и открывает опубликованный риск", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const reviewer = { ...account, isReviewer: true };
      const proposal = { ...firstProposal, fields: { ...firstProposal.fields,
        loss: "Дольше обрабатываем заявки", decisionNote: "Следим за очередью", trackerUrl: "https://example.test/issues/12" } };
      const updatedTitle = "Очередь заявок растёт при ручной обработке";
      const priority = { score: 50, category: "HIGH" as const, criticalImpact: true };
      const snapshot = { ...published.snapshot, title: updatedTitle, loss: null, likelihood: 5, priority };
      backend.expect([
        ...pageExchanges(reviewer, { view: "review", items: [{ ...proposal, group: null }] }),
        ...cardExchanges(null, proposal, history),
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: "review-edits-csrf" } },
        { operation: "actOnRiskDraft", path: { ...path, action: "approve" }, cookie, csrf: "review-edits-csrf",
          body: { versionId, expectedRevision: 3, reviewEdits: { title: updatedTitle, loss: null, likelihood: 5 } },
          status: 200, reply: { riskId, versionId, revision: 4, status: "APPROVED" } },
        { operation: "listRisks", query: { view: "review" }, cookie, status: 200, reply: { view: "review", items: [] } },
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        ...cardExchanges({ ...published, snapshot }, null, { ...history, publishedVersions: [{ ...snapshot, owner: null }] }),
      ]);
      await page.goto(`${base}/?view=review&risk=${riskId}&version=${versionId}`);
      const card = page.getByRole("tabpanel", { name: "Карточка" });
      const input = (name: string) => card.locator(`[name="${name}"]`);
      const edit = card.getByRole("button", { name: "Внести правки" });
      const approve = card.getByRole("button", { name: "Утвердить", exact: true });
      await edit.click();
      const { title: originalTitle, trigger, immediateEffect, userOrProductImpact, loss, likelihood, impact } = proposal.fields;
      for (const [name, value] of Object.entries({ title: originalTitle, trigger, immediateEffect, userOrProductImpact, loss, likelihood, impact })) {
        assert.equal(await input(name).inputValue(), String(value));
      }
      for (const name of ["groupId", "decisionNote", "trackerUrl", "riskState", "closureReason"]) {
        assert.equal(await input(name).count(), 0);
      }
      assert.equal(await approve.count(), 0);
      await input("title").fill("Отменённый ввод");
      await card.getByRole("button", { name: "Отмена", exact: true }).click();
      await approve.waitFor();
      await card.getByRole("heading", { name: originalTitle ?? "" }).waitFor();
      await edit.click();
      assert.equal(await input("title").inputValue(), originalTitle);
      await input("title").fill(updatedTitle);
      await input("loss").fill("");
      await input("likelihood").fill("5");
      await card.getByText("50 · Высокий", { exact: true }).waitFor();
      await card.getByText("Критические последствия", { exact: true }).waitFor();
      const screenshots = process.env.PILOT_REVIEW_EDITS_SCREENSHOTS;
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        await card.screenshot({ path: join(screenshots, "review-edits.png") });
      }
      await card.getByRole("button", { name: "Утвердить с правками" }).click();
      await page.getByText("Версия утверждена.", { exact: true }).waitFor();
      await card.getByRole("heading", { name: updatedTitle }).waitFor();
      await card.getByText("50 · Высокий", { exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("version"), null);
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("правки ревьюера сохраняются при отказе и сбрасываются после подтверждения обновления", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const reviewer = { ...account, isReviewer: true };
      const review: RiskList = { view: "review", items: [{ ...firstProposal, group: null }] };
      const url = `${base}/?view=review&risk=${riskId}&version=${versionId}`;
      backend.expect([...pageExchanges(reviewer, review), ...cardExchanges(null, firstProposal, history)]);
      await page.goto(url);
      const card = page.getByRole("tabpanel", { name: "Карточка" });
      const name = card.locator('input[name="title"]');
      const likelihood = card.locator('input[name="likelihood"]');
      const approve = card.getByRole("button", { name: "Утвердить с правками" });
      const reload = card.getByRole("button", { name: "Обновить карточку" });
      async function declineDiscard(action: () => Promise<unknown>, type: "beforeunload" | "confirm") {
        const warning = page.waitForEvent("dialog", { timeout: 4_000 }).then(async (dialog) => {
          await dialog.dismiss();
          return dialog.type();
        });
        const [actualType] = await Promise.all([warning, action()]);
        assert.equal(actualType, type);
      }

      await card.getByRole("button", { name: "Внести правки" }).click();
      await name.fill("");
      await declineDiscard(() => page.evaluate(() => window.location.reload()), "beforeunload");
      assert.equal(await name.inputValue(), "");
      await likelihood.fill("5");
      await approve.click();
      await card.locator('input[name="title"][aria-invalid="true"]:focus').waitFor();
      await card.getByText("Заполните это поле.", { exact: true }).waitFor();
      assert.equal(await likelihood.inputValue(), "5");
      backend.assertComplete();

      const editedTitle = "Название, согласованное на ревью";
      await name.fill(editedTitle);
      const csrf: Exchange = { operation: "getCsrfToken", cookie, status: 200, reply: { token: "review-errors-csrf" } };
      const approval = { operation: "actOnRiskDraft" as const, path: { ...path, action: "approve" },
        cookie, csrf: "review-errors-csrf",
        body: { versionId, expectedRevision: 3, reviewEdits: { title: editedTitle, likelihood: 5 } } };
      const fieldError = "Уточните формулировку названия.";
      backend.expect([csrf, { ...approval, status: 400, reply: {
        code: "INVALID_REQUEST", message: "Проверьте поля риска.",
        fieldErrors: { likelihood: "Проверьте вероятность.", title: fieldError },
      } }]);
      await approve.click();
      await card.getByRole("alert").filter({ hasText: "Проверьте поля риска." }).waitFor();
      await card.locator('input[name="title"][aria-invalid="true"]:focus').waitFor();
      await card.getByText(fieldError, { exact: true }).waitFor();
      assert.equal(await name.inputValue(), editedTitle);
      assert.equal(await likelihood.inputValue(), "5");
      backend.assertComplete();

      const approveUrl = `**/api/risks/${riskId}/draft/approve`;
      backend.expect([csrf]);
      await page.route(approveUrl, (route) => route.abort(), { times: 1 });
      await approve.click();
      await card.getByRole("alert").filter({ hasText: "Результат утверждения неизвестен." }).waitFor({ timeout: 4_000 });
      await reload.waitFor();
      assert.equal(await name.inputValue(), editedTitle);
      assert.equal(await likelihood.inputValue(), "5");
      backend.assertComplete();

      const conflict = "Предложение уже изменилось.";
      backend.expect([csrf, { ...approval, status: 409, reply: { code: "RISK_CONFLICT", message: conflict } }]);
      await approve.click();
      await card.getByRole("alert").filter({ hasText: conflict }).waitFor();
      assert.equal(await approve.isDisabled(), true);
      assert.equal(await name.inputValue(), editedTitle);
      assert.equal(await likelihood.inputValue(), "5");
      backend.assertComplete();

      const screenshots = process.env.PILOT_REVIEW_EDITS_SCREENSHOTS;
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        await card.screenshot({ path: join(screenshots, "review-edits-conflict.png") });
      }
      await declineDiscard(() => page.getByRole("link", { name: "← К списку" }).click(), "beforeunload");
      await declineDiscard(() => reload.click(), "confirm");
      assert.equal(await name.inputValue(), editedTitle);
      assert.equal(await page.url(), url);
      backend.assertComplete();

      const returned: Proposal = { ...firstProposal, status: "RETURNED", revision: 4 };
      backend.expect([
        ...cardExchanges(null, returned, history),
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        { operation: "listRisks", query: { view: "review" }, cookie, status: 200, reply: { view: "review", items: [] } },
      ]);
      page.once("dialog", (dialog) => dialog.accept());
      await reload.click();
      await card.getByText("Статус · Возвращено", { exact: true }).waitFor();
      assert.equal(await name.inputValue(), title);
      assert.equal(await approve.count(), 0);
      assert.equal(await reload.count(), 0);
      assert.equal(await page.url(), url);
      await page.waitForLoadState("networkidle");
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("форма старого предложения без снимка заполняется из reviewFields", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const reviewer = { ...account, ...replacement, isReviewer: true };
      const reviewFields = { title: "Риск до миграции", trigger: "Условия сбоя", immediateEffect: null,
        userOrProductImpact: "Запросы недоступны", loss: "Потеря времени", likelihood: 2, impact: 3 };
      backend.expect([
        ...pageExchanges(reviewer, { view: "review", items: [{ ...firstProposal, group: null }] }),
        ...cardExchanges(null, firstProposal, history, undefined, true, { latestSubmission: null, reviewFields }),
      ]);
      await page.goto(`${base}/?view=review&risk=${riskId}&version=${versionId}`);
      const card = page.getByRole("tabpanel", { name: "Карточка" });
      await card.getByRole("button", { name: "Внести правки" }).click();
      for (const [name, value] of Object.entries(reviewFields)) {
        assert.equal(await card.locator(`[name="${name}"]`).inputValue(), String(value ?? ""));
      }
      await card.getByText("6 · Низкий", { exact: true }).waitFor();
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("автор отправляет предложение с группой или без неё, ревьюер открывает опубликованную карточку", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const emptyHistory = { ...history, publishedVersions: [] };
      for (const groupId of [null, payments.id]) {
        const proposal = { ...firstProposal, fields: { ...firstProposal.fields, groupId } };
        const draft: Proposal = { ...firstProposal, status: "DRAFT", revision: 1, fields: { ...firstProposal.fields, title: null } };
        const author = await signedInPage(browser);
        backend.expect([
          ...pageExchanges(account, { view: "mine", items: [draft] }, undefined, undefined, [payments]),
          ...cardExchanges(null, draft, emptyHistory),
          { operation: "getCsrfToken", cookie, status: 200, reply: { token: "submit-csrf" } },
          { ...submissionExchange(proposal.fields, 1), reply: {
            riskId, versionId, revision: 3, status: "IN_REVIEW", operationId: submissionId, submittedAt: occurredAt,
          } },
          { operation: "listRisks", query: { view: "mine" }, cookie, status: 200, reply: { view: "mine", items: [proposal] } },
          { operation: "listParticipants", cookie, status: 200, reply: [participant] },
          ...cardExchanges(null, proposal, emptyHistory),
        ]);
        await author.goto(`${base}/?view=mine&risk=${riskId}&version=${versionId}`);
        assert.equal(await author.getByLabel(/Владелец|Ответственный/).count(), 0);
        assert.equal(await author.getByLabel("Группа риска").inputValue(), "");
        if (groupId) await author.getByLabel("Группа риска").selectOption(groupId);
        await author.getByLabel("Название *", { exact: true }).fill(title);
        await author.getByRole("button", { name: "Отправить на ревью" }).click();
        await author.getByText("Предложение отправлено на ревью.").waitFor();
        await author.getByText("Статус · На ревью", { exact: true }).waitFor();
        await author.waitForLoadState("networkidle");
        backend.assertComplete();
        await author.close();
      }

      const reviewer = await signedInPage(browser);
      const reviewerAccount = { ...account, ...replacement, isReviewer: true };
      const groupedProposal = { ...firstProposal, fields: { ...firstProposal.fields, groupId: payments.id } };
      backend.expect([
        ...pageExchanges(reviewerAccount, { view: "review", items: [{ ...groupedProposal, group: payments }] },
          undefined, undefined, [payments]),
        ...cardExchanges(null, groupedProposal, emptyHistory),
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: "approve-csrf" } },
        { operation: "actOnRiskDraft", path: { ...path, action: "approve" }, cookie, csrf: "approve-csrf",
          body: { versionId, expectedRevision: 3 }, status: 200, reply: { riskId, versionId, revision: 4, status: "APPROVED" } },
        { operation: "listRisks", query: { view: "review" }, cookie, status: 200, reply: { view: "review", items: [] } },
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        ...cardExchanges({ ...published, group: payments }, null, history),
      ]);
      await reviewer.goto(`${base}/?view=review&risk=${riskId}&version=${versionId}`);
      await reviewer.getByText(payments.name, { exact: true }).waitFor();
      await reviewer.getByRole("button", { name: "Утвердить", exact: true }).click();
      await reviewer.getByRole("heading", { name: title }).waitFor();
      await reviewer.getByText("Предложил", { exact: true }).waitFor();
      await reviewer.getByText("Не назначен", { exact: true }).waitFor();
      await reviewer.getByText(payments.name, { exact: true }).waitFor();
      assert.equal(new URL(reviewer.url()).searchParams.get("version"), null);
      await reviewer.getByRole("button", { name: "Назначить ответственного" }).click();
      assert.equal(await reviewer.getByRole("option", { name: participant.displayName }).count(), 1);
      await reviewer.waitForLoadState("networkidle");
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("автор видит ошибки у полей и может сохранить неполный черновик", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const journal = { ...history, publishedVersions: [] };
      const draft: Proposal = { ...firstProposal, status: "DRAFT", revision: 1,
        fields: { ...firstProposal.fields, title: null, trigger: null, immediateEffect: null, userOrProductImpact: null } };
      const mine = { view: "mine", items: [draft] } as const satisfies RiskList;
      backend.expect([...pageExchanges(account, mine), ...cardExchanges(null, draft, journal)]);
      await page.goto(`${base}/?view=mine&risk=${riskId}&version=${versionId}`);
      const name = page.getByLabel("Название *", { exact: true });
      const trigger = page.getByLabel("Если… *", { exact: true });
      const effect = page.getByLabel("То…", { exact: true });
      const impact = page.getByLabel("В результате… *", { exact: true });
      const loss = page.getByLabel("Тогда…", { exact: true });
      const likelihood = page.getByLabel("Вероятность *", { exact: true });
      const tracker = page.getByLabel("Ссылка на трекер", { exact: true });
      const submit = page.getByRole("button", { name: "Отправить на ревью" });
      const save = page.getByRole("button", { name: "Сохранить черновик" });
      for (const [index, field] of [trigger, effect, impact, loss].entries()) {
        assert.equal(await field.evaluate((element) => element.tagName), "TEXTAREA");
        assert.equal(await field.getAttribute("placeholder"), descriptionPrompts[index]);
        assert.equal(await field.evaluate((element) => element.matches(":placeholder-shown")), true);
      }
      async function checkError(field: typeof name, message: string) {
        assert.equal(await field.getAttribute("aria-invalid"), "true");
        const descriptions = (await field.getAttribute("aria-describedby"))?.split(" ") ?? [];
        assert.ok(await field.evaluate((_, { ids, expected }) =>
          ids.some((id) => document.getElementById(id)?.textContent === expected), { ids: descriptions, expected: message }));
      }

      await submit.click();
      await page.locator('input[aria-invalid="true"]:focus').waitFor({ timeout: 4_000 });
      assert.ok(await name.evaluate((field) => document.activeElement === field));
      await checkError(name, "Заполните это поле.");
      await checkError(trigger, "Заполните это поле.");
      await checkError(impact, "Заполните это поле.");
      assert.equal(await effect.getAttribute("aria-invalid"), null);
      assert.equal(await loss.getAttribute("aria-invalid"), null);
      await name.fill(title);
      await likelihood.fill("11");
      await tracker.fill("некорректная ссылка");
      await save.click();
      await page.locator('input[name="likelihood"]:focus').waitFor();
      await checkError(likelihood, "Введите целое число от 1 до 10.");
      await checkError(tracker, "Введите абсолютную ссылку.");
      assert.ok(await likelihood.evaluate((field) => document.activeElement === field));
      assert.equal(await tracker.inputValue(), "некорректная ссылка");
      await likelihood.fill("4");
      await tracker.fill("");

      const saved: Proposal = { ...draft, revision: 2, fields: { ...draft.fields, title } };
      const write = { operation: "saveRiskDraft" as const, path, cookie, csrf: "form-csrf",
        body: { versionId, expectedRevision: 1, fields: saved.fields } };
      const csrf: Exchange = { operation: "getCsrfToken", cookie, status: 200, reply: { token: "form-csrf" } };
      backend.expect([csrf, { ...write, status: 400, reply: {
        code: "INVALID_REQUEST", message: "Не удалось сохранить черновик.", fieldErrors: { title: "Уточните название." },
      } }]);
      await save.click();
      await page.getByRole("alert").getByText("Не удалось сохранить черновик.", { exact: true }).waitFor();
      await page.locator('input[name="title"]:focus').waitFor();
      await checkError(name, "Уточните название.");
      assert.ok(await name.evaluate((field) => document.activeElement === field));
      assert.equal(await name.inputValue(), title);
      assert.equal(await trigger.inputValue(), "");
      await groupScreenshot(page, "proposal-field-errors.png");
      backend.assertComplete();

      backend.expect([csrf, { ...write, status: 200, reply: saved },
        { operation: "listRisks", query: { view: "mine" }, cookie, status: 200, reply: { ...mine, items: [saved] } },
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        ...cardExchanges(null, saved, journal),
      ]);
      const refreshedCases = page.waitForResponse((response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === `/api/risks/${riskId}/proposals/${versionId}/occurrences`);
      await save.click();
      assert.equal((await refreshedCases).status(), 200);
      await page.getByRole("status").getByText("Черновик сохранён.", { exact: true }).waitFor();
      assert.equal(await trigger.inputValue(), "");
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("цепочка описания сохраняет подписи при вводе и показывает пустые звенья на ревью", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const author = await signedInPage(browser);
      const journal = { ...history, publishedVersions: [] };
      const fields = { ...firstProposal.fields, immediateEffect: null };
      const draft: Proposal = { ...firstProposal, status: "RETURNED", revision: 4, fields };
      const mine = { view: "mine", items: [draft] } as const satisfies RiskList;
      backend.expect([...pageExchanges(account, mine), ...cardExchanges(null, draft, journal)]);
      await author.goto(`${base}/?view=mine&risk=${riskId}&version=${versionId}`);
      const loss = author.getByLabel("Тогда…", { exact: true });
      await loss.fill("Потребуется дополнительная смена.");
      assert.ok(await loss.locator("..").getByText("Тогда…", { exact: true }).isVisible());
      assert.equal(await loss.evaluate((field) => field.matches(":placeholder-shown")), false);
      const screenshots = process.env.PILOT_DESCRIPTION_SCREENSHOTS;
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        await author.getByRole("tabpanel", { name: "Карточка" }).screenshot({ path: join(screenshots, "description-form.png") });
      }
      await loss.fill("");
      assert.equal(await loss.evaluate((field) => field.matches(":placeholder-shown")), true);

      const submitted: Proposal = { ...draft, status: "IN_REVIEW", revision: 5 };
      backend.expect([
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: "submit-csrf" } },
        submissionExchange(fields, draft.revision, submissionId, 1, null),
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        { operation: "listRisks", query: { view: "mine" }, cookie, status: 200, reply: { ...mine, items: [submitted] } },
        ...cardExchanges(null, submitted, journal),
      ]);
      await author.getByRole("button", { name: "Отправить на ревью" }).click();
      await author.getByText("Статус · На ревью", { exact: true }).waitFor();
      backend.assertComplete();

      const reviewer = await signedInPage(browser);
      await reviewer.setViewportSize({ width: 375, height: 812 });
      const reviewed = { ...submitted, fields: { ...fields, loss: "Два часа работы в неделю" } };
      const review = { view: "review", items: [{ ...reviewed, group: null }] } as const satisfies RiskList;
      const events = [
        { id: "1", action: "SUBMIT", actor: participant, occurredAt, comment: null },
        { id: "2", action: "RETURN", actor: replacement, occurredAt, comment: "Уточните условия." },
        { id: "3", action: "SUBMIT", actor: participant, occurredAt, comment: null },
      ] satisfies ProposalDetails["events"];
      backend.expect([...pageExchanges({ ...account, ...replacement, isReviewer: true }, review),
        ...cardExchanges(null, reviewed, journal, undefined, true, {
          events, latestSubmission: { eventId: "3", fields: reviewed.fields, group: null, occurrences: [] },
          comparison: { previousEventId: "1", currentEventId: "3", fields: [
            { field: "immediateEffect", before: "Очередь растёт", after: null },
            { field: "loss", before: null, after: "Два часа работы в неделю" },
          ], addedOccurrences: [], changedOccurrences: [], removedOccurrences: [] },
        }),
      ]);
      await reviewer.goto(`${base}/?view=review&risk=${riskId}&version=${versionId}`);
      const card = reviewer.getByRole("tabpanel", { name: "Карточка" });
      const comparison = card.getByRole("region", { name: "Сравнение отправок" });
      const chain = card.locator("dl").filter({ has: reviewer.locator("dt").filter({ hasText: /^Если…$/ }) });
      assert.deepEqual(await chain.locator("dt").allTextContents(), ["Если…", "То…", "В результате…", "Тогда…"]);
      assert.deepEqual(await chain.locator("dd").allTextContents(), [
        fields.trigger, descriptionPrompts[1], fields.userOrProductImpact, reviewed.fields.loss,
      ]);
      const cleared = comparison.locator("dl > div").filter({ has: reviewer.getByText("То…", { exact: true }) });
      assert.deepEqual(await cleared.locator("dd").allTextContents(), ["До · Очередь растёт", "После · Не указано"]);
      const added = comparison.locator("dl > div").filter({ has: reviewer.getByText("Тогда…", { exact: true }) });
      assert.deepEqual(await added.locator("dd").allTextContents(), ["До · Не указано", "После · Два часа работы в неделю"]);
      assert.ok(await reviewer.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (screenshots) await card.screenshot({ path: join(screenshots, "description-review-mobile.png") });
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("личный список группирует версии по статусу и сортирует их по отображаемому названию", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 1280, height: 900 } });
      await page.context().addCookies([{ url: "https://localhost/", name: "__Host-risk_session", value: "mock-session",
        secure: true, httpOnly: true, sameSite: "Lax" }]);
      const longTitle = "Несогласованность обновлений при повторной обработке заявки ".repeat(2).trim();
      const { groupId, ...editFields } = firstProposal.fields;
      const items: Proposal[] = [
        { ...firstProposal, status: "IN_REVIEW", versionId: submissionId },
        { ...firstProposal, status: "CLOSED", versionId: retrySubmissionId },
        { ...firstProposal, status: "RETURNED", versionId: olderOccurrence.id,
          fields: { ...firstProposal.fields, title: longTitle } },
        { ...firstProposal, status: "DRAFT", versionId: replacement.id },
        { ...firstProposal, status: "RETURNED", versionId, kind: "EDIT", fields: { ...editFields, title: "Авария" } },
        { ...firstProposal, status: "RETURNED", versionId: occurrence.id, kind: "EDIT",
          fields: { ...editFields, title: "Авария", riskState: "REMOVED", closureReason: "Риск снят" } },
        { ...firstProposal, status: "RETURNED", versionId: payments.id,
          fields: { ...editFields, groupId, title: "" } },
        { ...firstProposal, status: "WITHDRAWN", versionId: signIn.id, kind: "EDIT",
          fields: { ...editFields, riskState: "MATERIALIZED", closureReason: "Риск реализовался" } },
      ];
      const load = async (items: Proposal[]) => {
        backend.expect(pageExchanges(account, { view: "mine", items }));
        await page.goto(`${base}/?view=mine`);
        backend.assertComplete();
      };
      const headers = page.locator("main details > summary");
      const openHeaders = page.locator("main details[open] > summary");
      await load(items);
      assert.deepEqual(await headers.allTextContents(), ["Возвращено 4", "Черновик 1", "На ревью 1", "Отозвано 1", "Закрыто 1"]);
      assert.deepEqual(await openHeaders.allTextContents(), ["Возвращено 4"]);
      assert.equal(await page.getByRole("table").count(), 0);
      const returned = page.locator("main details[open]");
      const links = returned.getByRole("link");
      assert.deepEqual(await links.allTextContents(), ["Авария", "Авария", "Без названия", longTitle]);
      for (const [index, id] of [versionId, occurrence.id, payments.id, olderOccurrence.id].entries()) {
        assert.equal(await links.nth(index).getAttribute("href"), `/?view=mine&risk=${riskId}&version=${id}`);
      }
      assert.deepEqual(await returned.locator("li").allTextContents(),
        ["АварияПравка", "АварияЗавершение риска", "Без названия", longTitle]);

      const screenshots = process.env.PILOT_PERSONAL_PROPOSALS_SCREENSHOTS;
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        await page.screenshot({ path: join(screenshots, "my-proposals-wide.png"), fullPage: true });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      const longLink = returned.getByRole("link", { name: longTitle, exact: true });
      assert.ok(await longLink.evaluate((link) => link.getClientRects().length > 1));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
      if (screenshots) await page.screenshot({ path: join(screenshots, "my-proposals-narrow.png"), fullPage: true });

      await headers.filter({ hasText: "Черновик" }).press("Enter");
      assert.deepEqual(await openHeaders.allTextContents(), ["Возвращено 4", "Черновик 1"]);
      await headers.filter({ hasText: "Возвращено" }).press("Space");
      assert.deepEqual(await openHeaders.allTextContents(), ["Черновик 1"]);
      await headers.filter({ hasText: "Отозвано" }).click();
      assert.deepEqual(await openHeaders.allTextContents(), ["Черновик 1", "Отозвано 1"]);
      assert.equal(await page.getByText("Завершение риска", { exact: true }).filter({ visible: true }).count(), 1);
      assert.equal(await page.locator("main").getByText(participant.displayName, { exact: true }).count(), 0);

      const withoutReturned = items.filter(({ status }) => status !== "RETURNED");
      await load(withoutReturned);
      assert.deepEqual(await openHeaders.allTextContents(), ["Черновик 1"]);
      await load(withoutReturned.filter(({ status }) => status !== "DRAFT"));
      assert.deepEqual(await openHeaders.allTextContents(), ["На ревью 1"]);
      await load(items.filter(({ status }) => status === "WITHDRAWN" || status === "CLOSED"));
      assert.deepEqual(await headers.allTextContents(), ["Отозвано 1", "Закрыто 1"]);
      assert.deepEqual(await openHeaders.allTextContents(), []);
      await load([]);
      assert.equal(await headers.count(), 0);
      await page.getByRole("heading", { name: "Записей пока нет" }).waitFor();
    } finally {
      await browser.close();
    }
  });

  await t.test("возврат в личный список раскрывает актуальный статус выбранной версии", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const returned: Proposal = { ...firstProposal, status: "RETURNED", versionId: replacement.id };
      const closed: Proposal = { ...firstProposal, status: "CLOSED" };
      const reviewed: Proposal = { ...closed, status: "IN_REVIEW" };
      const listPage = (proposal: Proposal) => pageExchanges(account, { view: "mine", items: [returned, proposal] });
      const openHeaders = page.locator("main details[open] > summary");
      const focusLink = `/?view=mine&focusProposal=${versionId}`;

      backend.expect(listPage(closed));
      await page.goto(base + focusLink);
      assert.deepEqual(await openHeaders.allTextContents(), ["Закрыто 1"]);
      backend.assertComplete();

      backend.expect([...listPage(closed), ...cardExchanges(null, closed, { ...history, publishedVersions: [] })]);
      await page.locator("main details[open]").getByRole("link", { name: title, exact: true }).click();
      await page.getByText("Статус · Закрыто", { exact: true }).waitFor();
      backend.assertComplete();

      const back = page.getByRole("link", { name: /К списку/ });
      assert.equal(await back.getAttribute("href"), focusLink);
      backend.expect(listPage(closed));
      await back.click();
      assert.deepEqual(await openHeaders.allTextContents(), ["Закрыто 1"]);
      backend.assertComplete();

      backend.expect([...listPage(reviewed), ...cardExchanges(null, reviewed, { ...history, publishedVersions: [] })]);
      await page.goto(`${base}/?view=mine&risk=${riskId}&version=${versionId}`);
      await page.getByText("Статус · На ревью", { exact: true }).waitFor();
      backend.assertComplete();
      backend.expect(listPage(closed));
      await back.click();
      assert.deepEqual(await openHeaders.allTextContents(), ["Закрыто 1"]);
      backend.assertComplete();

      for (const suffix of [`&focusProposal=${occurrence.id}`, `&focusProposal=${versionId}&focusProposal=${versionId}`]) {
        backend.expect(listPage(closed));
        await page.goto(`${base}/?view=mine${suffix}`);
        assert.deepEqual(await openHeaders.allTextContents(), ["Возвращено 1"]);
        backend.assertComplete();
      }
    } finally {
      await browser.close();
    }
  });

  await t.test("отказ атомарной отправки оставляет локальный ввод и позволяет отправить его снова", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const journal = { ...history, publishedVersions: [] };
      const draft: Proposal = { ...firstProposal, status: "DRAFT", revision: 1 };
      const mine = { view: "mine", items: [draft] } as const satisfies RiskList;
      const csrf: Exchange = { operation: "getCsrfToken", cookie, status: 200, reply: { token: "action-csrf" } };
      const create = { operation: "createRisk" as const, cookie, csrf: "action-csrf", body: {} };
      backend.expect([...pageExchanges(account, mine), csrf, { ...create, status: 400,
        reply: { code: "INVALID_REQUEST", message: "Сервер отклонил создание." } }]);
      await page.goto(`${base}/?view=mine`);
      const propose = page.getByRole("button", { name: /Предложить риск/ });
      await propose.click();
      await page.getByRole("alert").getByText(/Сервер отклонил создание/).waitFor();
      assert.equal(await page.getByText("Черновик создан.", { exact: true }).count(), 0);
      backend.assertComplete();

      backend.expect([csrf, { ...create, status: 201, reply: draft },
        { operation: "listRisks", query: { view: "mine" }, cookie, status: 200, reply: mine },
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        ...cardExchanges(null, draft, journal),
      ]);
      await propose.click();
      await page.getByRole("status").getByText("Черновик создан.", { exact: true }).waitFor();
      const name = page.getByLabel("Название *", { exact: true });
      const editedTitle = "Задержка после запуска";
      await name.fill(editedTitle);
      backend.assertComplete();
      const fields = { ...draft.fields, title: editedTitle };
      const submitCsrf = { ...csrf, reply: { token: "submit-csrf" } };
      backend.expect([submitCsrf, { ...submissionExchange(fields, 1), status: 400,
        reply: { code: "INVALID_REQUEST", message: "Сервер отклонил отправку." } },
      ]);
      const submit = page.getByRole("button", { name: "Отправить на ревью" });
      await submit.click();
      await page.getByRole("alert").getByText(/Сервер отклонил отправку/).waitFor();
      assert.equal(await page.getByText("Черновик сохранён.", { exact: true }).count(), 0);
      assert.equal(await name.inputValue(), editedTitle);
      await page.waitForLoadState("networkidle");
      backend.assertComplete();

      const submitted: Proposal = { ...draft, fields, status: "IN_REVIEW", revision: 2 };
      backend.expect([submitCsrf, submissionExchange(fields, 1, retrySubmissionId),
        { operation: "listRisks", query: { view: "mine" }, cookie, status: 200, reply: { ...mine, items: [submitted] } },
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        ...cardExchanges(null, submitted, journal),
      ]);
      await submit.click();
      await page.getByRole("status").getByText("Предложение отправлено на ревью.", { exact: true }).waitFor();
      await page.locator(".proposal-heading").getByText("Статус · На ревью", { exact: true }).waitFor();
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("автор сохраняет приватный ответ и сверяет случаи после конфликта", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const draft: Proposal = { ...firstProposal, status: "RETURNED", revision: 4 };
      const saved = { ...draft, revision: 5 };
      const submitted: Proposal = { ...saved, status: "IN_REVIEW", revision: 6 };
      const journal = { ...history, publishedVersions: [] };
      const proposalPath = { ...path, versionId };
      const reply = "Срок уже зафиксирован в инструкции.";
      const events = [
        { id: "1", action: "SUBMIT", actor: participant, occurredAt, comment: null },
        { id: "2", action: "RETURN", actor: replacement, occurredAt, comment: "Уточните срок." },
      ] satisfies ProposalDetails["events"];
      const cases = { items: [occurrence], occurrenceSetRevision: 2 };
      const savedDetails = { events, responseDraft: reply };
      const load = (proposal: Proposal, responseDraft: string | null) => [
        ...pageExchanges(account, { view: "mine", items: [proposal] }),
        ...cardExchanges(null, proposal, journal, undefined, true, { events, responseDraft }),
      ];
      const refresh = (proposal: Proposal): Exchange[] => [
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        { operation: "listRisks", query: { view: "mine" }, cookie, status: 200, reply: { view: "mine", items: [proposal] } },
      ];
      const csrf: Exchange = { operation: "getCsrfToken", cookie, status: 200, reply: { token: "submit-csrf" } };
      backend.expect(load(draft, null));
      await page.goto(`${base}/?view=mine&risk=${riskId}&version=${versionId}`);
      const response = page.getByLabel("Ответ на замечание");
      await response.fill(reply);
      backend.expect([csrf, { operation: "saveRiskDraft", path, cookie, csrf: "submit-csrf", status: 200, reply: saved,
        body: { versionId, expectedRevision: 4, fields: draft.fields, responseDraft: reply } },
      ...refresh(saved), ...cardExchanges(null, saved, journal, undefined, true, savedDetails)]);
      await page.getByRole("button", { name: "Сохранить черновик" }).click();
      await page.getByText("Черновик сохранён.", { exact: true }).waitFor();
      await page.waitForLoadState("networkidle");
      backend.assertComplete();

      backend.expect(load(saved, reply));
      await page.reload();
      assert.equal(await response.inputValue(), reply);
      const updatedReply = reply + " Проверка проводится еженедельно.";
      await response.fill(updatedReply);
      const name = page.getByLabel("Название *");
      const revisedTitle = "Увеличение срока обработки заявок";
      await name.fill(revisedTitle);
      await groupScreenshot(page, "proposal-review-reply.png");
      await openTab(page, "Случаи проявления");
      await page.getByText("После утверждения предложения эти случаи станут доступны всей команде.").waitFor();
      await openTab(page, "Карточка");

      backend.expect([csrf, { ...submissionExchange({ ...saved.fields, title: revisedTitle }, 5, submissionId, 1, updatedReply), status: 409,
        reply: { code: "OCCURRENCE_SET_REVISION_CONFLICT", message: "Случаи изменились." } },
      { operation: "listRiskProposalOccurrences", path: proposalPath, cookie, status: 200, reply: cases }]);
      const send = page.getByRole("button", { name: "Отправить на ревью" });
      await send.click();
      const casesTab = page.getByRole("tabpanel", { name: "Случаи проявления" });
      await casesTab.getByText(occurrence.text, { exact: true }).waitFor();
      await groupScreenshot(page, "proposal-review-cases.png");
      await openTab(page, "Карточка");
      assert.equal(await response.inputValue(), updatedReply);
      assert.equal(await name.inputValue(), revisedTitle);
      await name.fill(title);
      backend.assertComplete();

      const attempt = submissionExchange(saved.fields, 5, retrySubmissionId, 2, updatedReply);
      const receipt: Exchange = { operation: "getRiskProposalSubmission", path: { ...proposalPath, operationId: retrySubmissionId },
        cookie, status: 200, reply: attempt.reply };
      backend.expect([csrf, { ...attempt, disconnect: true }, { ...receipt, status: 404, reply: notFound }]);
      await send.click();
      await page.getByRole("alert").filter({ hasText: "Результат отправки пока неизвестен." }).waitFor();
      assert.equal(await response.inputValue(), updatedReply);
      assert.ok(await response.isDisabled());
      backend.expect([csrf, { ...attempt, disconnect: true }, receipt, ...refresh(submitted),
        ...cardExchanges(null, submitted, journal, undefined, true, {
          events: [...events, { id: "3", action: "SUBMIT", actor: participant, occurredAt, comment: null,
            reply: { returnEventId: "2", text: updatedReply } }],
          latestSubmission: { eventId: "3", fields: saved.fields, group: null, occurrences: cases.items },
          comparison: { previousEventId: "1", currentEventId: "3", fields: [],
            addedOccurrences: cases.items, changedOccurrences: [], removedOccurrences: [] },
        })]);
      await page.getByRole("button", { name: "Повторить отправку" }).click();
      const card = page.getByRole("tabpanel", { name: "Карточка" });
      await card.getByText("Статус · На ревью", { exact: true }).waitFor();
      await card.getByText(updatedReply, { exact: true }).waitFor();
      await card.getByText("Изменились только случаи проявления.").waitFor();
      await groupScreenshot(page, "proposal-review-comparison.png");
      await page.waitForLoadState("networkidle");
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("прямая ссылка ревьюера показывает обсуждение и снимки вне очереди", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const reviewer = { ...account, ...replacement, isReviewer: true };
      const returned: Proposal = { ...firstProposal, status: "RETURNED", revision: 6 };
      const journal = { ...history, publishedVersions: [] };
      const oldReply = "Ответ на первое замечание.";
      const events = [
        { id: "1", action: "SUBMIT", actor: participant, occurredAt, comment: null },
        { id: "2", action: "RETURN", actor: replacement, occurredAt, comment: "Первое замечание." },
        { id: "3", action: "SUBMIT", actor: participant, occurredAt, comment: null, reply: { returnEventId: "2", text: oldReply } },
        { id: "4", action: "RETURN", actor: replacement, occurredAt, comment: "Второе замечание." },
      ] satisfies ProposalDetails["events"];
      const url = `${base}/?view=review&risk=${riskId}&version=${versionId}`;
      const emptyQueue: RiskList = { view: "review", items: [] };
      const snapshot = { eventId: "3", fields: firstProposal.fields, group: null, occurrences: [occurrence] };
      const card = page.getByRole("tabpanel", { name: "Карточка" });
      backend.expect([...pageExchanges(reviewer, emptyQueue),
        ...cardExchanges(null, returned, journal, undefined, true, { editableFields: undefined, events, latestSubmission: null })]);
      await page.goto(url);
      await card.getByText("Статус · Возвращено", { exact: true }).waitFor();
      await card.getByText("Сравнение недоступно.", { exact: false }).waitFor();
      assert.equal(await card.getByRole("button", { name: "Утвердить" }).count(), 0);
      assert.equal(await page.getByLabel("Ответ на замечание").count(), 0);
      assert.equal(await page.getByRole("link", { name: "← К списку" }).getAttribute("href"), "/?view=review");
      await openTab(page, "История");
      const discussion = page.getByRole("tabpanel", { name: "История" });
      await discussion.locator("li").filter({ hasText: "Первое замечание." }).getByText(oldReply).waitFor();
      assert.equal(await discussion.locator("li").filter({ hasText: "Второе замечание." }).getByText(oldReply).count(), 0);
      backend.assertComplete();

      const approved: Proposal = { ...returned, status: "APPROVED" };
      backend.expect([...pageExchanges(reviewer, emptyQueue),
        ...cardExchanges(published, approved, journal, undefined, true, { events, latestSubmission: snapshot,
          comparison: { previousEventId: "1", currentEventId: "3", fields: [],
            addedOccurrences: [], changedOccurrences: [], removedOccurrences: [] } })]);
      await page.goto(url);
      await card.getByText("Статус · Утверждено", { exact: true }).waitFor();
      await card.getByText("Поля и случаи не изменились", { exact: true }).waitFor();
      assert.equal(await card.getByRole("button", { name: "Отозвать предложение" }).count(), 0);
      await openTab(page, "Случаи проявления");
      await page.getByRole("tabpanel", { name: "Случаи проявления" }).getByText(occurrence.text).waitFor();
      assert.equal(await page.getByRole("button", { name: "Добавить случай" }).count(), 0);
      backend.assertComplete();

      backend.expect([
        ...pageExchanges(account, emptyQueue).filter(({ operation }) => operation !== "listRisks"),
        ...cardExchanges(published, approved, journal, undefined, true, { events, latestSubmission: snapshot }),
      ]);
      await page.goto(url);
      await card.getByText("Статус · Утверждено", { exact: true }).waitFor();
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("справочник загружается на сервере, администратор создаёт и переименовывает группы", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const url = `${base}/?view=groups`;
      const directory = (profile: Account): Exchange[] => [
        { operation: "getProfile", cookie, status: 200, reply: profile },
        { operation: "listRiskGroups", cookie, status: 200, reply: [signIn] },
      ];
      backend.expect(directory(account));
      const html = await fetch(url, { headers: { cookie } }).then((response) => response.text());
      assert.match(html, /<h2>Аутентификация<\/h2>/);
      assert.doesNotMatch(html, /Создать группу|Переименовать/);
      backend.assertComplete();

      backend.expect(directory({ ...account, isAdmin: true }));
      await page.goto(url);
      const name = page.getByLabel("Название новой группы");
      const create = page.getByRole("button", { name: "Создать группу" });
      await name.fill("   ");
      await create.click();
      await page.getByRole("alert").filter({ hasText: "Введите название группы." }).waitFor();
      assert.equal(await name.inputValue(), "   ");

      const write = (exchange: Omit<Exchange, "cookie" | "csrf">): Exchange[] => [
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: "group-csrf" } },
        { ...exchange, cookie, csrf: "group-csrf" },
      ];
      await name.fill("  Оплаты  ");
      backend.expect(write({ operation: "createRiskGroup", body: { name: "  Оплаты  " }, status: 201, reply: payments }));
      await create.click();
      const row = page.locator("section").filter({ has: page.getByRole("heading", { name: payments.name, exact: true }) });
      await row.getByRole("button", { name: "Переименовать" }).click();
      const newName = row.getByLabel("Новое название");
      const rename = row.getByRole("button", { name: "Сохранить название" });
      const renameRequest = { operation: "renameRiskGroup" as const, path: { id: payments.id } };
      const duplicate = "аутентификация";
      backend.expect(write({ ...renameRequest, body: { name: duplicate }, status: 409,
        reply: { code: "RISK_GROUP_NAME_CONFLICT", message: "Группа с таким названием уже существует." } }));
      await newName.fill(duplicate);
      await rename.click();
      await row.getByRole("alert").waitFor();
      assert.equal(await newName.inputValue(), duplicate);

      const renamed = { ...payments, name: "Платежи" };
      backend.expect(write({ ...renameRequest, body: { name: renamed.name }, status: 200, reply: renamed }));
      await newName.fill(renamed.name);
      await rename.click();
      await page.getByRole("heading", { name: renamed.name }).waitFor();
      await groupScreenshot(page, "groups-admin.png");
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("группу можно сменить при открытой правке, конфликт предлагает обновить карточку", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const reviewer = { ...account, isReviewer: true };
      const admin = { ...account, isAdmin: true };
      const grouped = { ...published, group: payments, hasOpenDraft: true };
      const active: RiskList = { view: "active", items: [{ ...summary, group: payments, hasOpenDraft: true }] };
      const firstEvent = { versionId, actor: participant, action: "APPROVE", occurredAt } as const;
      const initialHistory: RiskHistory = { ...history, events: [firstEvent, { ...firstEvent, initialGroupName: "Платежи v1" }] };
      const groups = [payments, signIn];
      const url = `${base}/?view=active&risk=${riskId}`;
      const edit = page.getByRole("button", { name: "Изменить группу" });
      for (const profile of [account, reviewer, admin]) {
        backend.expect([...pageExchanges(profile, active, undefined, undefined, groups), ...cardExchanges(grouped, null, initialHistory)]);
        await page.goto(url);
        await openTab(page, "История");
        await page.getByText("Платежи v1", { exact: true }).waitFor();
        assert.equal(await page.getByText("Группа при публикации", { exact: true }).count(), 1);
        await openTab(page, "Карточка");
        assert.equal(await edit.count(), profile === account ? 0 : 1);
        backend.assertComplete();
      }

      const patch = (groupId: string | null, revision: number, status: number, reply: unknown): Exchange[] => [
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: "change-group-csrf" } },
        { operation: "updateRiskGroup", path, cookie, csrf: "change-group-csrf", status, reply,
          body: { groupId, expectedGroupRevision: revision } },
      ];
      const moved = { ...grouped, group: signIn, groupRevision: 2 };
      const groupEvent = { ...firstEvent, action: "GROUP_CHANGED", previousGroupName: payments.name,
        newGroupName: signIn.name } as const;
      const journal = { ...initialHistory, events: [...initialHistory.events, groupEvent] };
      backend.expect([
        ...patch(signIn.id, 1, 200, moved),
        { operation: "getRiskHistory", path, cookie, status: 200, reply: journal },
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        { operation: "listRisks", query: { view: "active" }, cookie, status: 200,
          reply: { view: "active", items: [{ ...summary, group: signIn, hasOpenDraft: true }] } },
      ]);
      await edit.click();
      await page.getByLabel("Группа риска").selectOption(signIn.id);
      await page.getByRole("button", { name: "Сохранить группу" }).click();
      await page.getByText(signIn.name, { exact: true }).waitFor();
      await openTab(page, "История");
      await page.getByText("Оплаты → Аутентификация", { exact: true }).waitFor();
      await page.waitForLoadState("networkidle");
      await openTab(page, "Карточка");
      await groupScreenshot(page, "risk-card.png");
      backend.assertComplete();

      const conflict = "Обновите карточку и повторите действие.";
      backend.expect(patch(null, 2, 409, { code: "RISK_CONFLICT", message: conflict }));
      await edit.click();
      await page.getByLabel("Группа риска").selectOption("");
      await page.getByRole("button", { name: "Сохранить группу" }).click();
      await page.getByRole("alert").filter({ hasText: conflict }).waitFor();
      const archived = { ...moved, snapshot: { ...moved.snapshot, riskState: "REMOVED", closureReason: "Приняты меры" } } as const;
      backend.expect([
        ...cardExchanges(archived, null, journal),
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        { operation: "listRisks", query: { view: "active" }, cookie, status: 200, reply: { view: "active", items: [] } },
      ]);
      page.once("dialog", (dialog) => dialog.accept());
      await page.getByRole("button", { name: "Обновить карточку" }).click();
      await page.getByText("Приняты меры", { exact: true }).waitFor();
      assert.equal(await edit.count(), 0);
      await page.waitForLoadState("networkidle");
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("активные риски сгруппированы, архив сохраняет таблицу и оба списка сохраняют фильтры", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const groups = [payments, signIn, { ...signIn, id: olderOccurrence.id, name: "Чаевые" }];
      const payment = { ...summary, group: payments, assignee };
      const otherPayment = { ...payment, riskId: replacement.id, title: "Повторная оплата" };
      const lowPayment = { ...payment, riskId: occurrence.id, title: "Автовозврат", likelihood: 1, impact: 4,
        priority: { score: 4, category: "LOW", criticalImpact: false } } as const;
      const active: RiskList = { view: "active", items: [
        { ...summary, riskId: versionId, title: "Авария сети" },
        { ...summary, riskId: authorId, title: "Вход недоступен после нескольких попыток авторизации в часы пик", group: signIn },
        payment, otherPayment, lowPayment,
      ] };
      backend.expect(pageExchanges(account, active, undefined, undefined, groups));
      await page.goto(`${base}/?view=active`);
      assert.deepEqual(await page.getByRole("heading", { level: 2 }).allTextContents(), ["Аутентификация", "Оплаты", "Без группы"]);
      assert.deepEqual(await page.getByRole("table", { name: "Оплаты" }).getByRole("rowheader").allTextContents(),
        [title, otherPayment.title, lowPayment.title]);
      await groupScreenshot(page, "active-register.png");
      backend.assertComplete();
      const tables = page.getByRole("table");
      const columnPositions = (index: number) => tables.nth(index).getByRole("columnheader").evaluateAll(
        (cells) => cells.map((cell) => {
          const { x, width } = cell.getBoundingClientRect();
          return [x, width];
        }),
      );
      assert.deepEqual(await columnPositions(0), await columnPositions(1));
      const longTitle = tables.first().getByRole("rowheader").getByRole("link");
      assert.ok(await longTitle.evaluate((link) => link.getClientRects().length > 1));
      await page.setViewportSize({ width: 390, height: 844 });
      assert.deepEqual(await columnPositions(0), await columnPositions(1));
      assert.ok(await tables.first().evaluate((table) => {
        const wrapper = table.parentElement!;
        wrapper.scrollLeft = 100;
        const scrolls = wrapper.scrollLeft > 0;
        wrapper.scrollLeft = 0;
        return scrolls && document.documentElement.scrollWidth === window.innerWidth;
      }));
      await groupScreenshot(page, "active-register-mobile.png");
      await page.setViewportSize({ width: 1280, height: 720 });
      assert.ok(await page.getByText("Требует пересмотра", { exact: true }).count() > 0);

      const filters = { q: "заявок", assignee: authorId, category: "HIGH", group: payments.id };
      const groupedCard = { ...published, group: payments, assignee };
      for (const view of ["active", "archive"] as const) {
        const item = { ...payment, riskState: view === "archive" ? "REMOVED" as const : "ACTIVE" as const };
        const result: RiskList = { view, items: [item] };
        const startingList: RiskList = view === "active" ? active : { view, items: [item, { ...item,
          riskId: olderOccurrence.id, group: null, title: "Перебой связи" }] };
        const startQuery = { view };
        const query = { view, ...filters, ...(view === "active" && { reviewRequired: "true" }) };
        backend.expect(pageExchanges(account, startingList, startQuery, undefined, groups));
        await page.goto(`${base}/?view=${view}`);
        if (view === "archive") {
          assert.equal(await page.getByRole("table").count(), 1);
          await page.getByRole("columnheader", { name: "Группа", exact: true }).waitFor();
          await page.getByRole("cell", { name: "Без группы", exact: true }).waitFor();
          await groupScreenshot(page, "archive.png");
        }
        backend.expect(pageExchanges(account, result, query, undefined, groups));
        await page.getByRole("searchbox", { name: "Поиск" }).fill(filters.q);
        await page.getByLabel("Ответственный", { exact: true }).selectOption(filters.assignee);
        await page.getByLabel("Категория", { exact: true }).selectOption(filters.category);
        await page.getByLabel("Группа", { exact: true }).selectOption(filters.group);
        const requiresReview = page.getByRole("checkbox", { name: "Только требующие пересмотра" });
        if (view === "active") await requiresReview.check();
        else assert.equal(await requiresReview.count(), 0);
        await page.getByRole("button", { name: "Найти" }).click();
        assert.equal(await page.getByRole("table").count(), 1);
        if (view === "active") assert.deepEqual(await page.getByRole("heading", { level: 2 }).allTextContents(), [payments.name]);
        backend.assertComplete();
        if (view === "active") {
          const directUrl = new URL(page.url());
          assert.equal(directUrl.searchParams.get("reviewRequired"), "true");
          backend.expect(pageExchanges(account, result, query, undefined, groups));
          await page.goto(directUrl.toString());
          assert.ok(await requiresReview.isChecked());
          backend.assertComplete();
        }
        const card: PublishedRisk = view === "active" ? groupedCard : { ...groupedCard,
          snapshot: { ...groupedCard.snapshot, riskState: "REMOVED", closureReason: "Приняты меры" } };
        backend.expect([...pageExchanges(account, result, query, undefined, groups), ...cardExchanges(card, null, history)]);
        await page.getByRole("link", { name: title }).click();
        await page.getByText(payments.name, { exact: true }).waitFor();
        const back = page.getByRole("link", { name: /К списку/ });
        const expectedUrl = new URL(await back.getAttribute("href") ?? "", base);
        assert.deepEqual(Object.fromEntries(expectedUrl.searchParams), query);
        backend.expect(pageExchanges(account, result, query, undefined, groups));
        await back.click();
        assert.equal(await page.getByLabel("Группа", { exact: true }).inputValue(), payments.id);
        if (view === "active") assert.ok(await requiresReview.isChecked());
        backend.assertComplete();

        backend.expect(pageExchanges(account, { view, items: [] }, { ...query, group: "ungrouped" }, undefined, groups));
        await page.getByLabel("Группа", { exact: true }).selectOption("ungrouped");
        await page.getByRole("button", { name: "Найти" }).click();
        await page.getByRole("heading", { name: "Записей пока нет" }).waitFor();
        assert.equal(await page.getByRole("table").count(), 0);
        backend.assertComplete();
      }
    } finally {
      await browser.close();
    }
  });

  await t.test("очередь показывает серверные группы по алфавиту и сохраняет порядок предложений", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const reviewer = { ...account, isReviewer: true };
      const { groupId, ...fieldsWithoutGroup } = firstProposal.fields;
      const proposal = { ...firstProposal, group: payments, fields: { ...firstProposal.fields, groupId: payments.id } };
      const completionTitle = "Завершение риска недоступности входа после нескольких попыток авторизации в часы пик";
      const completion = { ...proposal, riskId: authorId, versionId: occurrence.id, kind: "EDIT" as const, group: signIn,
        fields: { ...fieldsWithoutGroup, title: completionTitle, riskState: "REMOVED" as const, closureReason: "Риск снят" } };
      const ungrouped = { ...proposal, riskId: signIn.id, versionId: olderOccurrence.id, group: null,
        fields: { ...fieldsWithoutGroup, groupId, title: "Общий риск" } };
      const second = { ...proposal, riskId: payments.id, versionId: replacement.id, fields: { ...proposal.fields, title: "Авария сети" } };
      backend.expect(pageExchanges(reviewer, { view: "review", items: [ungrouped, proposal, completion, second] }));
      await page.goto(`${base}/?view=review`);
      await page.getByRole("heading", { name: payments.name, exact: true }).waitFor({ timeout: 4_000 });
      assert.deepEqual(await page.getByRole("heading", { level: 2 }).allTextContents(), [signIn.name, payments.name, "Без группы"]);
      assert.deepEqual(await page.getByRole("table", { name: payments.name }).getByRole("rowheader").allTextContents(), [title, second.fields.title]);
      const longTitle = page.getByRole("table", { name: signIn.name }).getByRole("link", { name: completionTitle });
      await longTitle.waitFor();
      await page.getByRole("table", { name: "Без группы" }).getByRole("link", { name: "Общий риск" }).waitFor();
      const tables = page.getByRole("table");
      const columnPositions = (index: number) => tables.nth(index).getByRole("columnheader").evaluateAll(
        (cells) => cells.map((cell) => {
          const { x, width } = cell.getBoundingClientRect();
          return [x, width];
        }),
      );
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        const first = await columnPositions(0);
        assert.deepEqual(await columnPositions(1), first);
        assert.deepEqual(await columnPositions(2), first);
        await groupScreenshot(page, width === 1280 ? "review-queue.png" : "review-queue-mobile.png");
      }
      assert.ok(await longTitle.evaluate((link) => link.getClientRects().length > 1));
      assert.ok(await tables.first().evaluate((table) => {
        const wrapper = table.parentElement!;
        wrapper.scrollLeft = 100;
        return wrapper.scrollLeft > 0 && document.documentElement.scrollWidth === window.innerWidth;
      }));
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });

  await t.test("администратор назначает, заменяет и снимает ответственного, обрабатывая ошибки", async () => {
    const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
    try {
      const page = await signedInPage(browser);
      const profile = { ...account, id: "55555555-5555-4555-8555-555555555555", displayName: "Администратор", isAdmin: true };
      const actor = { id: profile.id, displayName: profile.displayName };
      const people = [participant, replacement];
      const query = { view: "active", assignee: "needs-assignment", q: "заявок", category: "HIGH" };
      const selection = { ...query, risk: riskId };
      const choose = page.getByLabel("Выбор ответственного");
      const save = page.getByRole("button", { name: "Сохранить назначение" });
      const assign = page.getByRole("button", { name: "Назначить ответственного" });
      const edit = page.getByRole("button", { name: "Изменить назначение" });
      const details = page.locator(".detail-metrics").first();
      const patch = (assigneeId: string | null, revision: number, status: number, reply: unknown): Exchange[] => [
        { operation: "getCsrfToken", cookie, status: 200, reply: { token: "assignment-csrf" } },
        { operation: "updateRiskAssignment", path, cookie, csrf: "assignment-csrf",
          body: { assigneeId, expectedAssignmentRevision: revision }, status, reply },
      ];
      const unassignedListRefresh: Exchange = {
        operation: "listRisks", query, cookie, status: 200, reply: list,
      };
      const assignedListRefresh: Exchange = { ...unassignedListRefresh, reply: { ...list, items: [] } };
      backend.expect([...pageExchanges(profile, list, query, people), ...cardExchanges(published, null, history)]);
      await page.goto(`${base}/?${new URLSearchParams(selection)}`);
      await assign.click();
      await choose.selectOption(replacement.id);
      backend.expect([
        ...patch(replacement.id, 1, 409, { code: "ASSIGNEE_INACTIVE", message: "Выберите активного участника." }),
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
      ]);
      await save.click();
      await page.getByRole("alert").filter({ hasText: "Выбранный участник больше недоступен" }).waitFor();
      assert.equal(await choose.locator("option").filter({ hasText: replacement.displayName }).count(), 0);
      assert.equal(await save.isDisabled(), true);
      backend.assertComplete();

      await choose.selectOption(authorId);
      backend.expect(patch(authorId, 1, 409, { code: "RISK_CONFLICT", message: "Назначение уже изменено." }));
      await save.click();
      const reload = page.getByRole("button", { name: "Обновить карточку" });
      await reload.waitFor();
      assert.equal(await save.isDisabled(), true);
      const migrated = { ...published, assignee: disabledAssignee, assignmentRevision: 2 };
      backend.expect([
        ...cardExchanges(migrated, null, history),
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        { ...unassignedListRefresh, reply: { ...list, items: [{ ...summary, assignee: disabledAssignee }] } },
      ]);
      page.once("dialog", (dialog) => dialog.accept());
      await reload.click();
      await details.getByText("Требуется замена").waitFor();
      await edit.click();
      assert.equal(await save.isDisabled(), true);
      await choose.selectOption(authorId);
      await page.waitForLoadState("networkidle");
      backend.assertComplete();

      const changed = { ...published, assignee, assignmentRevision: 3 };
      const change: RiskHistory["events"][number] = {
        action: "ASSIGNMENT_CHANGED", versionId, actor, occurredAt,
        previousAssignee: replacement, newAssignee: participant,
      };
      backend.expect([
        ...patch(authorId, 2, 200, changed),
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        assignedListRefresh,
        { operation: "getRiskHistory", path, cookie, status: 200, reply: { ...history, events: [change] } },
      ]);
      await save.click();
      await openTab(page, "История");
      await page.getByText("Другой участник → Автор первого предложения").waitFor();
      await openTab(page, "Карточка");
      assert.equal(await details.getByText("Требуется замена").count(), 0);
      assert.equal(await details.getByText(participant.displayName, { exact: true }).count(), 2);
      await page.waitForLoadState("networkidle");
      backend.assertComplete();

      await edit.click();
      if (process.env.PILOT_ASSIGNMENT_SCREENSHOT) {
        await page.screenshot({ path: process.env.PILOT_ASSIGNMENT_SCREENSHOT, fullPage: true });
      }
      await choose.selectOption("");
      const removed = { ...change, previousAssignee: participant, newAssignee: null };
      backend.expect([
        ...patch(null, 3, 200, { ...published, assignmentRevision: 4 }),
        { operation: "listParticipants", cookie, status: 200, reply: [participant] },
        unassignedListRefresh,
        { operation: "getRiskHistory", path, cookie, status: 200, reply: { ...history, events: [change, removed] } },
      ]);
      await save.click();
      await details.getByText("Не назначен", { exact: true }).waitFor();
      await openTab(page, "История");
      await page.getByText("Автор первого предложения → Не назначен").waitFor();
      await page.waitForLoadState("networkidle");
      backend.assertComplete();

      backend.expect(pageExchanges(profile, list, query));
      await page.getByRole("link", { name: "← К списку" }).click();
      assert.equal(await page.getByLabel("Ответственный", { exact: true }).inputValue(), "needs-assignment");
      assert.equal(await page.getByLabel("Поиск").inputValue(), query.q);
      assert.equal(await page.getByLabel("Категория").inputValue(), query.category);
      await page.getByRole("row").filter({ hasText: title }).getByText("Не назначен", { exact: true }).waitFor();
      backend.assertComplete();
    } finally {
      await browser.close();
    }
  });
});
