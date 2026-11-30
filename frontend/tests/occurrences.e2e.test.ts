import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import type { components, operations } from "../src/app/api.generated";
import { verifyResponse } from "./contract-backend.ts";

type Schemas = components["schemas"];
type Proposal = Schemas["Proposal"];
type Occurrence = Schemas["RiskOccurrence"];
type Page = Schemas["RiskOccurrencePage"];
type Content = Schemas["CreateRiskOccurrenceRequest"];

const base = process.env.PILOT_API_URL ?? process.env.PILOT_UI_URL ?? "http://localhost:3000";

async function read<T>(response: Response, status: number, operation?: keyof operations): Promise<T> {
  const body = await response.json();
  assert.equal(response.status, status, `${response.url}: ${JSON.stringify(body)}`);
  if (operation) verifyResponse(operation, status, body);
  return body as T;
}

function cookieFrom(response: Response, name: string) {
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  assert.ok(cookie);
  return cookie.split(";", 1)[0];
}

async function signIn(login: string, password: string, newPassword?: string) {
  let cookie: string | undefined;
  let csrf: string | undefined;
  const send = (path: string, method = "GET", body?: unknown, withCsrf = true) => {
    const headers = new Headers();
    if (cookie) headers.set("cookie", cookie);
    if (csrf && withCsrf) headers.set("x-csrf-token", csrf);
    if (body !== undefined) headers.set("content-type", "application/json");
    return fetch(new URL(`/api${path}`, base), {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
  };
  const loadCsrf = async (response: Response) => (await read<{ token: string }>(response, 200)).token;
  const context = await send("/csrf");
  cookie = cookieFrom(context, "__Host-risk_csrf");
  csrf = await loadCsrf(context);
  const session = await send("/session", "POST", { login, password });
  const { id, displayName, isAdmin, isReviewer } = await read<Schemas["Account"]>(session, 200);
  cookie = cookieFrom(session, "__Host-risk_session");
  csrf = await loadCsrf(await send("/csrf"));
  if (newPassword) {
    const changed = await send("/me/password", "POST", { currentPassword: password, newPassword });
    assert.equal(changed.status, 204);
    cookie = cookieFrom(changed, "__Host-risk_session");
    csrf = await loadCsrf(await send("/csrf"));
  }
  return { member: { id, displayName }, isAdmin, isReviewer, send, sessionCookie: cookie };
}

test("API случаев проявления риска: хранение, пагинация, права и ревизии", { timeout: 90_000 }, async (t) => {
  const login = process.env.PILOT_ADMIN_LOGIN;
  const password = process.env.PILOT_NEW_ADMIN_PASSWORD ?? process.env.PILOT_ADMIN_PASSWORD;
  assert.ok(login && password, "Настройте PILOT_ADMIN_LOGIN и пароль тестового администратора.");
  const admin = await signIn(login, password);
  assert.equal(admin.isAdmin, true);
  assert.equal(admin.isReviewer, false);

  const suffix = randomUUID().slice(0, 8);
  async function addMember(role: string, isReviewer = false) {
    const login = `occurrence-${role}-${suffix}`;
    const created = await read<{ temporaryPassword: string }>(
      await admin.send("/admin/accounts", "POST", { login, displayName: login, isReviewer }), 201);
    return signIn(login, created.temporaryPassword, `Occurrence E2E password ${suffix}!`);
  }
  const author = await addMember("author");
  const reviewer = await addMember("reviewer", true);
  const teammate = await addMember("teammate");

  const newRisk = (title: string) => author.send("/risks", "POST", {
    title: `${title} ${suffix}`, trigger: "Ручная очередь", immediateEffect: "Очередь растёт",
    userOrProductImpact: "Заявки обрабатываются позже", likelihood: 4, impact: 5,
  }).then((response) => read<Proposal>(response, 201));
  const revision = ({ versionId, revision }: Pick<Proposal, "versionId" | "revision">) =>
    ({ versionId, expectedRevision: revision });
  const submit = (path: string, proposal: Proposal) =>
    author.send(`${path}/draft/submit`, "POST", revision(proposal)).then((response) => read<Proposal>(response, 200));
  async function approve(path: string, submitted: Proposal) {
    assert.equal((await reviewer.send(`${path}/draft/approve`, "POST", revision(submitted))).status, 200);
  }
  async function publish(path: string, proposal: Proposal) {
    await approve(path, await submit(path, proposal));
  }
  const openCompletion = (path: string, expectedPublishedVersionId: string) =>
    author.send(`${path}/draft`, "POST", { expectedPublishedVersionId, riskState: "REMOVED" })
      .then((response) => read<Proposal>(response, 201, "openRiskDraft"));
  const saveDraft = (path: string, proposal: Proposal, fields: Schemas["DraftFields"]) =>
    author.send(`${path}/draft`, "PATCH", { ...revision(proposal), fields }).then((response) => read<Proposal>(response, 200));
  const getPublished = (path: string) => teammate.send(path).then((response) => read<Schemas["PublishedRisk"]>(response, 200));
  async function error(response: Response, status: number, code: string, operation: keyof operations) {
    assert.equal((await read<{ code: string }>(response, status, operation)).code, code);
  }

  const draft = await newRisk("Случаи");
  const path = `/risks/${draft.riskId}`;
  const collection = `${path}/occurrences`;
  const resource = (occurrence: Occurrence) => `${collection}/${occurrence.id}`;
  const list = (cursor?: string, actor = teammate) =>
    actor.send(cursor === undefined ? collection : `${collection}?${new URLSearchParams({ cursor })}`)
      .then((response) => read<Page>(response, 200, "listRiskOccurrences"));
  async function listAll() {
    let page = await list();
    const items = [...page.items];
    while (page.nextCursor) {
      page = await list(page.nextCursor);
      items.push(...page.items);
    }
    return items;
  }
  const create = (body: Content) => author.send(collection, "POST", body)
    .then((response) => read<Occurrence>(response, 201, "createRiskOccurrence"));
  const patch = (actor: typeof author, occurrence: Occurrence, content: Content, csrf = true) =>
    actor.send(resource(occurrence), "PATCH", { ...content, expectedRevision: occurrence.revision }, csrf);
  const remove = (actor: typeof author, occurrence: Occurrence, csrf = true) =>
    actor.send(`${resource(occurrence)}?expectedRevision=${occurrence.revision}`, "DELETE", undefined, csrf);
  const history = () => author.send(`${path}/history`).then((response) => read<Schemas["RiskHistory"]>(response, 200));

  await error(await author.send(collection), 404, "NOT_FOUND", "listRiskOccurrences");
  await error(await reviewer.send(collection, "POST", { text: "Приватный риск" }),
    404, "NOT_FOUND", "createRiskOccurrence");
  await publish(path, draft);
  const published = await getPublished(path);
  const initialHistory = await history();
  assert.deepEqual(await list(), { items: [], nextCursor: null });

  const text = "  Очередь выросла\nПроверена вручную  ";
  const url = "https://example.test/bugs/42?q=queue#details";
  const httpUrl = "http://example.test/bugs/43";
  const textOnly = await create({ text });
  const linkOnly = await read<Occurrence>(await teammate.send(collection, "POST", { text: null, url: httpUrl }),
    201, "createRiskOccurrence");
  const both = await create({ text, url });
  const duplicate = await create({ text, url });
  assert.deepEqual([textOnly, linkOnly, both, duplicate].map(({ text, url }) => [text, url]),
    [[text, null], [null, httpUrl], [text, url], [text, url]]);
  assert.notEqual(duplicate.id, both.id);
  for (const item of [textOnly, linkOnly, both, duplicate]) {
    assert.deepEqual(item.author, item.id === linkOnly.id ? teammate.member : author.member);
    assert.equal(item.revision, 1);
    assert.match(item.createdAt, /Z$/);
  }
  assert.deepEqual((await list()).items, [duplicate, both, linkOnly, textOnly]);
  assert.deepEqual(await getPublished(path), published);

  for (const invalid of [{}, { text: null, url: null }, { text: " \t\n" }, { url: "/bugs/42" },
    { url: "ftp://example.test/42" }, { url: "https:///bugs/42" }, { url: "http://example.test:bad/" },
    { url: "https://user@:80/" }, { url: "https://example.test/%xx" }, { text: 42 }, { text, author: "spoof" }]) {
    await error(await author.send(collection, "POST", invalid), 400, "INVALID_REQUEST", "createRiskOccurrence");
  }
  await error(await author.send(collection, "POST", { text }, false), 403, "CSRF_REJECTED", "createRiskOccurrence");
  for (const cursor of ["", "invalid!"]) {
    await error(await teammate.send(`${collection}?cursor=${cursor}`), 400, "INVALID_REQUEST", "listRiskOccurrences");
  }

  const additions = [];
  for (let index = 0; index < 18; index++) additions.push(await create({ text: `Случай ${index}` }));
  const firstPage = await list();
  assert.equal(firstPage.items.length, 20);
  assert.ok(firstPage.nextCursor);
  const insertedAfterFirstPage = await create({ text: "Новая запись между запросами страниц" });
  const secondPage = await list(firstPage.nextCursor);
  assert.equal(secondPage.nextCursor, null);
  assert.deepEqual([...firstPage.items, ...secondPage.items], [...additions.reverse(), duplicate, both, linkOnly, textOnly]);
  assert.deepEqual((await list()).items[0], insertedAfterFirstPage);

  await error(await patch(teammate, textOnly, { text: "Чужая правка" }), 403, "FORBIDDEN", "updateRiskOccurrence");
  await error(await remove(teammate, textOnly), 403, "FORBIDDEN", "deleteRiskOccurrence");
  await error(await patch(author, textOnly, { text }, false), 403, "CSRF_REJECTED", "updateRiskOccurrence");
  await error(await remove(author, textOnly, false), 403, "CSRF_REJECTED", "deleteRiskOccurrence");
  await error(await author.send(resource(textOnly), "DELETE"), 400, "INVALID_REQUEST", "deleteRiskOccurrence");
  await error(await author.send(resource(textOnly), "PATCH", { text }), 400, "INVALID_REQUEST", "updateRiskOccurrence");
  await error(await author.send(resource(textOnly), "PATCH", { text: null, url: null, expectedRevision: 1 }),
    400, "INVALID_REQUEST", "updateRiskOccurrence");

  const otherDraft = await newRisk("Другой риск");
  const otherPath = `/risks/${otherDraft.riskId}`;
  await publish(otherPath, otherDraft);
  const wrongRisk = `${otherPath}/occurrences/${textOnly.id}`;
  await error(await reviewer.send(wrongRisk, "PATCH", { text, expectedRevision: 1 }),
    404, "NOT_FOUND", "updateRiskOccurrence");
  await error(await reviewer.send(`${wrongRisk}?expectedRevision=1`, "DELETE"),
    404, "NOT_FOUND", "deleteRiskOccurrence");
  await error(await teammate.send(`${otherPath}/occurrences?${new URLSearchParams({ cursor: firstPage.nextCursor })}`),
    400, "INVALID_REQUEST", "listRiskOccurrences");

  const updated = await read<Occurrence>(await patch(author, textOnly, { url }), 200, "updateRiskOccurrence");
  assert.deepEqual(updated, { ...textOnly, revision: 2, text: null, url });
  await error(await patch(reviewer, textOnly, { text }), 409, "RISK_CONFLICT", "updateRiskOccurrence");
  await error(await remove(admin, textOnly), 409, "RISK_CONFLICT", "deleteRiskOccurrence");
  const reviewed = await read<Occurrence>(await patch(reviewer, updated, { text, url: null }), 200, "updateRiskOccurrence");
  assert.deepEqual(reviewed, { ...updated, revision: 3, text, url: null });
  const adminEdit = await read<Occurrence>(await patch(admin, reviewed, { text: "Исправлено администратором" }),
    200, "updateRiskOccurrence");
  assert.deepEqual(adminEdit, { ...reviewed, revision: 4, text: "Исправлено администратором" });
  const competing = await Promise.all([patch(author, adminEdit, { text }), patch(reviewer, adminEdit, { url })]);
  const [winner, stale] = competing.sort((a, b) => a.status - b.status);
  const winnerItem = await read<Occurrence>(winner, 200, "updateRiskOccurrence");
  assert.equal(winnerItem.revision, 5);
  await error(stale, 409, "RISK_CONFLICT", "updateRiskOccurrence");
  assert.equal((await remove(author, winnerItem)).status, 204);
  assert.equal((await remove(reviewer, duplicate)).status, 204);
  assert.equal((await remove(admin, both)).status, 204);
  await error(await remove(author, winnerItem), 404, "NOT_FOUND", "deleteRiskOccurrence");
  const remaining = [...additions, linkOnly];
  assert.deepEqual(await list(), { items: [insertedAfterFirstPage, ...remaining], nextCursor: null });
  assert.deepEqual(await history(), initialHistory);

  await error(await author.send(`${path}/draft`, "POST", { expectedPublishedVersionId: draft.versionId }),
    400, "INVALID_REQUEST", "openRiskDraft");
  const closure = await openCompletion(path, draft.versionId);
  await error(await author.send(`${path}/draft`, "PATCH", { ...revision(closure), fields: { title: "Обычная правка" } }),
    400, "INVALID_REQUEST", "saveRiskDraft");
  await error(await author.send(`${path}/draft/submit`, "POST", revision(closure)),
    400, "INVALID_REQUEST", "actOnRiskDraft");
  const duringEdit = await create({ text: "Зафиксировано при открытой правке" });
  const edited = await read<Occurrence>(await patch(author, duringEdit, { url }), 200, "updateRiskOccurrence");
  const temporaryDuringEdit = await create({ text: "Запись для удаления при открытой правке" });
  assert.equal((await remove(author, temporaryDuringEdit)).status, 204);
  const beforePublish = [edited, insertedAfterFirstPage, ...remaining];
  assert.deepEqual(await listAll(), beforePublish);
  const saved = await saveDraft(path, closure, { riskState: "REMOVED", closureReason: "Приняты меры" });
  const submitted = await submit(path, saved);
  const latest = await read<Schemas["PublishedRisk"]>(await reviewer.send(path, "PATCH", {
    expectedPublishedVersionId: draft.versionId,
    fields: { title: "Актуальное название", decisionNote: "Уточнены меры", likelihood: 8 },
  }), 200, "updatePublishedRisk");
  assert.deepEqual(await listAll(), beforePublish);
  const beforeOccurrence = await getPublished(path);
  const duringClosure = await create({ text: "Зафиксировано при согласовании завершения" });
  assert.deepEqual(await getPublished(path), beforeOccurrence);
  const closureOccurrence = await read<Occurrence>(await patch(reviewer, duringClosure, { text, url }),
    200, "updateRiskOccurrence");
  assert.equal((await remove(admin, edited)).status, 204);
  const archivedOccurrences = [closureOccurrence, insertedAfterFirstPage, ...remaining];
  assert.deepEqual(await listAll(), archivedOccurrences);
  await approve(path, submitted);
  const archived = await getPublished(path);
  assert.deepEqual(archived.snapshot, { ...latest.snapshot, versionId: closure.versionId,
    riskState: "REMOVED", closureReason: "Приняты меры" });
  assert.equal(archived.assessment.date, latest.assessment.date);
  await error(await reviewer.send(path, "PATCH", {
    expectedPublishedVersionId: archived.snapshot.versionId, fields: { title: "Архив" },
  }), 409, "RISK_CONFLICT", "updatePublishedRisk");
  assert.deepEqual(await listAll(), archivedOccurrences);
  await error(await author.send(collection, "POST", { text }), 409, "RISK_CONFLICT", "createRiskOccurrence");
  await error(await patch(reviewer, linkOnly, { text }), 409, "RISK_CONFLICT", "updateRiskOccurrence");
  await error(await remove(admin, linkOnly), 409, "RISK_CONFLICT", "deleteRiskOccurrence");
  assert.deepEqual(await listAll(), archivedOccurrences);

  const emptyClosure = await openCompletion(otherPath, otherDraft.versionId);
  assert.deepEqual(await read<Page>(await teammate.send(`${otherPath}/occurrences`), 200, "listRiskOccurrences"),
    { items: [], nextCursor: null });
  await publish(otherPath, await saveDraft(otherPath, emptyClosure, {
    riskState: "MATERIALIZED", closureReason: "Последствия подтверждены",
  }));
  assert.equal((await getPublished(otherPath)).snapshot.riskState, "MATERIALIZED");
  await t.test("Предложение API: приватные случаи, атомарная отправка, снимки и права",
    (scenario) => checkProposalReview(scenario, { admin, author, reviewer, teammate }));
  await t.test("Цепочка описания: черновик, ревью, история правок и поиск",
    () => checkDescriptionChain(author, reviewer, teammate));
});

type Session = Awaited<ReturnType<typeof signIn>>;

async function checkDescriptionChain(author: Session, reviewer: Session, teammate: Session) {
  const suffix = randomUUID().slice(0, 8);
  const trigger = `Условие ${suffix} СРАБОТАЛО`;
  const userOrProductImpact = `Результат ${suffix} нарушен`;
  const immediateEffect = `Очередь ${suffix} растёт`;
  const loss = `Потери ${suffix} растут`;
  const omitted = { immediateEffect: null, loss: null };
  const draft = await read<Proposal>(
    await author.send("/risks", "POST", { title: `Карточка ${suffix}` }), 201, "createRisk");
  const path = `/risks/${draft.riskId}`;
  const proposal = `${path}/proposals/${draft.versionId}`;
  const save = async (revision: number, fields: Schemas["DraftFields"]) => read<Proposal>(
    await author.send(`${path}/draft`, "PATCH", { versionId: draft.versionId, expectedRevision: revision, fields }),
    200, "saveRiskDraft");
  const submit = (revision: number, fields: Schemas["DraftFields"] = {}) =>
    author.send(`${proposal}/submissions`, "POST", {
      operationId: randomUUID(), expectedRevision: revision, expectedOccurrenceSetRevision: 1, fields,
    });
  const action = async (name: "return" | "approve", revision: number) => read<Schemas["DraftActionResult"]>(
    await reviewer.send(`${path}/draft/${name}`, "POST", {
      versionId: draft.versionId, expectedRevision: revision,
      ...(name === "return" && { comment: "Уточните описание" }),
    }), 200, "actOnRiskDraft");
  const details = async () => read<Schemas["RiskProposalDetails"]>(
    await reviewer.send(proposal), 200, "getRiskProposal");
  const checkMissingText = async (response: Response, operation: keyof operations) => {
    const error = await read<Schemas["Error"]>(response, 400, operation);
    assert.equal(error.code, "INVALID_REQUEST");
    assert.deepEqual(Object.keys(error.fieldErrors ?? {}).sort(), ["trigger", "userOrProductImpact"]);
  };

  const partial = await save(draft.revision, { likelihood: 4, impact: 5, trigger: " \t", immediateEffect: "\n" });
  assert.equal(partial.fields.trigger, " \t");
  assert.equal(partial.fields.userOrProductImpact, null);
  assert.equal(partial.fields.immediateEffect, null);
  assert.equal(partial.fields.loss, null);
  await checkMissingText(await submit(partial.revision), "submitRiskProposal");
  const first = await read<Schemas["RiskProposalSubmissionResult"]>(
    await submit(partial.revision, { trigger, userOrProductImpact }), 200, "submitRiskProposal");
  const firstReview = await details();
  const firstFields = firstReview.latestSubmission?.fields;
  assert.ok(firstFields && "trigger" in firstFields);
  assert.equal(firstFields.immediateEffect, omitted.immediateEffect);
  assert.equal(firstFields.loss, omitted.loss);
  assert.equal((await teammate.send(proposal)).status, 404);

  const returned = await action("return", first.revision);
  const second = await read<Schemas["RiskProposalSubmissionResult"]>(
    await submit(returned.revision, { immediateEffect: "", loss: null }), 200, "submitRiskProposal");
  const secondReview = await details();
  assert.deepEqual(secondReview.latestSubmission?.fields, firstFields);
  assert.deepEqual(secondReview.comparison?.fields, []);

  const returnedAgain = await action("return", second.revision);
  const third = await read<Schemas["RiskProposalSubmissionResult"]>(
    await submit(returnedAgain.revision, { immediateEffect, loss }), 200, "submitRiskProposal");
  assert.deepEqual((await details()).comparison?.fields, [
    { field: "immediateEffect", before: null, after: immediateEffect },
    { field: "loss", before: null, after: loss },
  ]);
  const returnedWithText = await action("return", third.revision);
  const fourth = await read<Schemas["RiskProposalSubmissionResult"]>(
    await submit(returnedWithText.revision, omitted), 200, "submitRiskProposal");
  assert.deepEqual((await details()).comparison?.fields, [
    { field: "immediateEffect", before: immediateEffect, after: null },
    { field: "loss", before: loss, after: null },
  ]);
  const approved = await action("approve", fourth.revision);
  const card = await read<Schemas["PublishedRisk"]>(await teammate.send(path), 200, "getRisk");
  assert.equal(card.snapshot.immediateEffect, null);
  assert.equal(card.snapshot.loss, null);
  const patch = (versionId: string, fields: Schemas["DraftFields"]) =>
    reviewer.send(path, "PATCH", { expectedPublishedVersionId: versionId, fields });
  await checkMissingText(await patch(approved.versionId, { trigger: null, userOrProductImpact: " " }), "updatePublishedRisk");
  const populated = await read<Schemas["PublishedRisk"]>(
    await patch(approved.versionId, { immediateEffect, loss }), 200, "updatePublishedRisk");
  const search = async (fragment: string, view = "active") => read<Schemas["PublishedRiskList"]>(
    await teammate.send(`/risks?${new URLSearchParams({ q: fragment, view })}`), 200, "listRisks");
  const terms = [`Условие ${suffix} сработало`, `Результат ${suffix}`, `Очередь ${suffix}`, `Потери ${suffix}`];
  for (const term of terms) {
    assert.deepEqual((await search(term)).items.map((risk) => risk.riskId), [draft.riskId]);
    assert.deepEqual((await search(term, "archive")).items, []);
  }
  const cleared = await read<Schemas["PublishedRisk"]>(
    await patch(populated.snapshot.versionId, { immediateEffect: null, loss: "" }), 200, "updatePublishedRisk");
  assert.equal(cleared.snapshot.immediateEffect, null);
  assert.equal(cleared.snapshot.loss, null);
  const history = await read<Schemas["RiskHistory"]>(await teammate.send(`${path}/history`), 200, "getRiskHistory");
  assert.deepEqual(history.events.findLast((event) => event.action === "FIELDS_UPDATED")?.changes, [
    { field: "immediateEffect", previousValue: immediateEffect, newValue: null },
    { field: "loss", previousValue: loss, newValue: null },
  ]);
  assert.ok(history.publishedVersions.some((snapshot) => snapshot.versionId === populated.snapshot.versionId
    && snapshot.immediateEffect === immediateEffect && snapshot.loss === loss));
  assert.deepEqual((await search(`Потери ${suffix}`)).items, []);
  const restored = await read<Schemas["PublishedRisk"]>(
    await patch(cleared.snapshot.versionId, { immediateEffect, loss }), 200, "updatePublishedRisk");
  const completion = await read<Proposal>(await author.send(`${path}/draft`, "POST", {
    expectedPublishedVersionId: restored.snapshot.versionId, riskState: "REMOVED", closureReason: "Риск снят",
  }), 201, "openRiskDraft");
  const submitted = await read<Schemas["DraftActionResult"]>(await author.send(`${path}/draft/submit`, "POST", {
    versionId: completion.versionId, expectedRevision: completion.revision,
  }), 200, "actOnRiskDraft");
  await read<Schemas["DraftActionResult"]>(await reviewer.send(`${path}/draft/approve`, "POST", {
    versionId: completion.versionId, expectedRevision: submitted.revision,
  }), 200, "actOnRiskDraft");
  for (const term of terms) {
    assert.deepEqual((await search(term)).items, []);
    assert.deepEqual((await search(term, "archive")).items.map((risk) => risk.riskId), [draft.riskId]);
  }
}

async function checkProposalReview(t: TestContext, { admin, author, reviewer, teammate }: {
  admin: Session; author: Session; reviewer: Session; teammate: Session;
}) {
  const suffix = randomUUID().slice(0, 8);
  const fields = {
    title: `Очередь ${suffix}`, trigger: "Ручная обработка", immediateEffect: "Очередь растёт",
    userOrProductImpact: "Заявки обрабатываются позже", likelihood: 4, impact: 5,
    loss: "Растут трудозатраты", decisionNote: "Разобрать на встрече",
    trackerUrl: "https://example.test/queue",
  };
  const group = await read<Schemas["RiskGroup"]>(await admin.send("/admin/risk-groups", "POST", {
    name: `Заявки ${suffix}`,
  }), 201, "createRiskGroup");
  const draft = await read<Proposal>(await author.send("/risks", "POST", fields), 201, "createRisk");
  const path = `/risks/${draft.riskId}`;
  const proposal = `${path}/proposals/${draft.versionId}`;
  const submissions = `${proposal}/submissions`;
  const occurrences = `${proposal}/occurrences`;
  const publicOccurrences = `${path}/occurrences`;
  const details = async (actor = author, url = proposal) =>
    read<Schemas["RiskProposalDetails"]>(await actor.send(url), 200, "getRiskProposal");
  const list = async () => read<Schemas["RiskProposalOccurrenceSet"]>(
    await author.send(occurrences), 200, "listRiskProposalOccurrences");
  const create = async (content: Content) => read<Schemas["RiskProposalOccurrenceWriteResult"]>(
    await author.send(occurrences, "POST", content), 201, "createRiskProposalOccurrence");
  const action = async (actor: typeof author, name: string, expectedRevision: number, comment?: string,
                        versionId = draft.versionId) => read<Schemas["DraftActionResult"]>(
    await actor.send(`${path}/draft/${name}`, "POST", { versionId, expectedRevision, comment }), 200, "actOnRiskDraft");
  const save = async (expectedRevision: number, changes: Schemas["DraftFields"], responseDraft?: string | null) =>
    read<Proposal>(await author.send(`${path}/draft`, "PATCH", {
      versionId: draft.versionId, expectedRevision, fields: changes, responseDraft,
    }), 200, "saveRiskDraft");
  async function error(response: Response, status: number, code: string, operation: keyof operations) {
    assert.equal((await read<{ code: string }>(response, status, operation)).code, code);
  }

  const initial = await details();
  assert.equal(initial.editableFields?.title, fields.title);
  assert.equal(initial.latestSubmission, null);
  assert.equal(initial.comparison, null);
  assert.equal("responseDraft" in initial, false);
  for (const actor of [reviewer, teammate, admin]) {
    await error(await actor.send(proposal), 404, "NOT_FOUND", "getRiskProposal");
    await error(await actor.send(occurrences), 404, "NOT_FOUND", "listRiskProposalOccurrences");
    await error(await actor.send(occurrences, "POST", { text: "Чужая запись" }),
      404, "NOT_FOUND", "createRiskProposalOccurrence");
  }
  await error(await author.send(`${path}/proposals/${randomUUID()}`), 404, "NOT_FOUND", "getRiskProposal");
  await error(await author.send(publicOccurrences), 404, "NOT_FOUND", "listRiskOccurrences");
  await error(await author.send(publicOccurrences, "POST", { text: "Случай" }), 404, "NOT_FOUND", "createRiskOccurrence");
  await error(await author.send(occurrences, "POST", { url: "https:/bad" }),
    400, "INVALID_REQUEST", "createRiskProposalOccurrence");
  await error(await author.send(`${path}/draft`, "PATCH", {
    versionId: draft.versionId, expectedRevision: draft.revision, fields: {}, responseDraft: "Рано",
  }), 400, "INVALID_REQUEST", "saveRiskDraft");

  const originalSet = await list();
  const removed = await create({ text: "Устаревший случай" });
  const changed = await create({ text: "Первая формулировка", url: "https://example.test/first" });
  assert.equal(changed.occurrenceSetRevision, originalSet.occurrenceSetRevision + 2);
  assert.deepEqual(changed.occurrence.author, author.member);
  assert.equal(changed.occurrence.revision, 1);
  const firstRequest = { operationId: randomUUID(), expectedRevision: draft.revision,
    expectedOccurrenceSetRevision: changed.occurrenceSetRevision, fields: {} };
  const send = (request: Schemas["SubmitRiskProposalRequest"]) => author.send(submissions, "POST", request);
  const submit = async (request: Schemas["SubmitRiskProposalRequest"]) =>
    read<Schemas["RiskProposalSubmissionResult"]>(await send(request), 200, "submitRiskProposal");
  const firstResults = await Promise.all([submit(firstRequest), submit(firstRequest)]);
  assert.deepEqual(firstResults[0], firstResults[1]);
  const first = firstResults[0];
  assert.equal(first.revision, draft.revision + 1);
  assert.equal((await details(reviewer)).events.length, 1);
  const firstFields = (await details(reviewer)).latestSubmission?.fields;
  assert.ok(firstFields && "title" in firstFields);
  assert.equal(firstFields.title, fields.title);
  const changePath = `${occurrences}/${changed.occurrence.id}`;
  const deletePath = `${occurrences}/${removed.occurrence.id}?expectedRevision=1`;
  await error(await author.send(occurrences), 409, "RISK_CONFLICT", "listRiskProposalOccurrences");
  await error(await author.send(changePath, "PATCH", { expectedRevision: 1, text: "Поздняя правка" }),
    409, "RISK_CONFLICT", "updateRiskProposalOccurrence");
  await error(await author.send(deletePath, "DELETE"), 409, "RISK_CONFLICT", "deleteRiskProposalOccurrence");

  const returned = await action(reviewer, "return", first.revision, "Уточните формулировку и случаи");
  assert.equal((await details()).responseDraft, null);
  const saved = await save(returned.revision, { title: "Сохранённый заголовок" }, "Черновик ответа");
  assert.equal(saved.revision, returned.revision + 1);
  const authorDraft = await details();
  assert.equal(authorDraft.editableFields?.title, "Сохранённый заголовок");
  assert.equal(authorDraft.responseDraft, "Черновик ответа");
  const reviewerCopy = await details(reviewer);
  assert.equal(reviewerCopy.status, "RETURNED");
  assert.equal("editableFields" in reviewerCopy, false);
  assert.equal("responseDraft" in reviewerCopy, false);
  assert.deepEqual(reviewerCopy.latestSubmission?.fields, firstFields);
  assert.deepEqual(reviewerCopy.latestSubmission?.occurrences, [changed.occurrence, removed.occurrence]);
  const oldReader = await read<Proposal>(await reviewer.send(`${path}/draft`), 200, "getRiskDraft");
  assert.equal(oldReader.fields.title, fields.title);

  const updated = await read<Schemas["RiskProposalOccurrenceWriteResult"]>(
    await author.send(changePath, "PATCH", { expectedRevision: 1, text: "Вторая формулировка" }),
    200, "updateRiskProposalOccurrence");
  assert.deepEqual(updated.occurrence, { ...changed.occurrence, revision: 2, text: "Вторая формулировка", url: null });
  await error(await author.send(changePath, "PATCH", { expectedRevision: 1, text: "Устаревшая правка" }),
    409, "OCCURRENCE_REVISION_CONFLICT", "updateRiskProposalOccurrence");
  await error(await author.send(`${occurrences}/${changed.occurrence.id}?expectedRevision=1`, "DELETE"),
    409, "OCCURRENCE_REVISION_CONFLICT", "deleteRiskProposalOccurrence");
  const deleted = await read<Schemas["RiskProposalOccurrenceSetVersion"]>(
    await author.send(deletePath, "DELETE"), 200, "deleteRiskProposalOccurrence");
  assert.equal(deleted.occurrenceSetRevision, updated.occurrenceSetRevision + 1);
  const added = await create({ url: "https://example.test/added" });
  assert.deepEqual(await list(), {
    occurrenceSetRevision: added.occurrenceSetRevision, items: [added.occurrence, updated.occurrence],
  });
  const secondRequest = { operationId: randomUUID(), expectedRevision: saved.revision,
    expectedOccurrenceSetRevision: added.occurrenceSetRevision, fields: { title: "Итоговый заголовок", groupId: group.id } };
  await error(await send({ ...secondRequest, expectedOccurrenceSetRevision: changed.occurrenceSetRevision }),
    409, "OCCURRENCE_SET_REVISION_CONFLICT", "submitRiskProposal");
  await error(await send({ ...secondRequest, expectedRevision: returned.revision }),
    409, "PROPOSAL_REVISION_CONFLICT", "submitRiskProposal");
  await error(await send({ ...secondRequest, fields: { title: null }, responseDraft: "Не сохранится" }),
    400, "INVALID_REQUEST", "submitRiskProposal");
  await error(await author.send(`${submissions}/${secondRequest.operationId}`),
    404, "NOT_FOUND", "getRiskProposalSubmission");
  assert.deepEqual(await details(), authorDraft);
  assert.deepEqual(await details(reviewer), reviewerCopy);

  const second = await submit({ ...secondRequest, operationId: randomUUID() });
  const secondOp = { ...secondRequest, operationId: second.operationId };
  assert.deepEqual(await submit({ ...secondOp, fields: { groupId: group.id, title: "Итоговый заголовок" } }), second);
  await error(await send({ ...secondOp, fields: {} }), 409, "OPERATION_CONFLICT", "submitRiskProposal");
  const review = await details(reviewer);
  assert.deepEqual(review.events.map((event) => event.action), ["SUBMIT", "RETURN", "SUBMIT"]);
  assert.deepEqual(review.events[2].reply, { returnEventId: review.events[1].id, text: "Черновик ответа" });
  assert.deepEqual(review.comparison, {
    previousEventId: review.events[0].id, currentEventId: review.events[2].id,
    fields: [{ field: "title", before: fields.title, after: "Итоговый заголовок" },
      { field: "group", before: null, after: group }],
    addedOccurrences: [added.occurrence], changedOccurrences: [{ before: changed.occurrence, after: updated.occurrence }],
    removedOccurrences: [removed.occurrence],
  });
  const returnedAgain = await action(reviewer, "return", second.revision, "Второе замечание");
  assert.equal((await details()).responseDraft, null);
  const savedAgain = await save(returnedAgain.revision, {}, "Этот текст будет очищен");
  const finalRequest = { operationId: randomUUID(), expectedRevision: savedAgain.revision,
    expectedOccurrenceSetRevision: added.occurrenceSetRevision, fields: {}, responseDraft: null };
  const renamed = await read<Schemas["RiskGroup"]>(await admin.send(`/admin/risk-groups/${group.id}`, "PATCH", {
    name: `Заявки после переименования ${suffix}`,
  }), 200, "renameRiskGroup");
  const final = await submit(finalRequest);
  const finalDetails = await details(reviewer);
  assert.equal("reviewFields" in finalDetails, false);
  assert.equal(finalDetails.events.at(-1)?.reply, undefined);
  assert.deepEqual(review.latestSubmission?.group, group);
  assert.deepEqual(finalDetails.latestSubmission?.group, renamed);
  assert.deepEqual(finalDetails.comparison, {
    previousEventId: review.events[2].id, currentEventId: finalDetails.events.at(-1)?.id,
    fields: [], addedOccurrences: [], changedOccurrences: [], removedOccurrences: [],
  });

  const approveRequest = { versionId: draft.versionId, expectedRevision: final.revision };
  const reviewEdits = {
    title: "Согласованный заголовок", trigger: "Ручная сортировка", immediateEffect: null,
    userOrProductImpact: "Команда задерживает ответы", loss: null, impact: 10,
  } satisfies Schemas["RiskProposalReviewEdits"];
  const approveWith = (reviewEdits: unknown, actor = reviewer, expectedRevision = final.revision) =>
    actor.send(`${path}/draft/approve`, "POST", { ...approveRequest, expectedRevision, reviewEdits });
  for (const actor of [author, teammate, admin]) {
    await error(await approveWith(reviewEdits, actor), 403, "FORBIDDEN", "actOnRiskDraft");
  }
  await error(await approveWith(reviewEdits, reviewer, second.revision), 409, "RISK_CONFLICT", "actOnRiskDraft");
  await error(await reviewer.send(`${path}/draft/return`, "POST", {
    ...approveRequest, comment: "Вернуть с правками", reviewEdits,
  }), 400, "INVALID_REQUEST", "actOnRiskDraft");
  for (const invalid of [
    null, [], { groupId: null }, { decisionNote: "Подмена" }, { trackerUrl: null },
    { riskState: "REMOVED" }, { closureReason: "Подмена" }, { occurrences: [] },
    { likelihood: 0 }, { impact: 11 }, { likelihood: 4.5 }, { impact: "10" },
  ]) {
    await error(await approveWith(invalid), 400, "INVALID_REQUEST", "actOnRiskDraft");
  }
  const incomplete = await read<Schemas["Error"]>(await approveWith({
    title: "", trigger: null, userOrProductImpact: " ", likelihood: null, impact: null,
  }), 400, "actOnRiskDraft");
  assert.equal(incomplete.code, "INVALID_REQUEST");
  assert.deepEqual(Object.keys(incomplete.fieldErrors ?? {}).sort(),
    ["impact", "likelihood", "title", "trigger", "userOrProductImpact"]);
  assert.deepEqual(await details(reviewer), finalDetails);
  await error(await teammate.send(path), 404, "NOT_FOUND", "getRisk");

  const approved = await read<Schemas["DraftActionResult"]>(await approveWith(reviewEdits), 200, "actOnRiskDraft");
  assert.deepEqual(approved, {
    riskId: draft.riskId, versionId: draft.versionId, revision: final.revision + 1, status: "APPROVED",
  });
  await error(await approveWith({ title: "Повторное утверждение" }, reviewer, approved.revision),
    409, "RISK_CONFLICT", "actOnRiskDraft");
  const approvedDetails = await details(reviewer);
  assert.equal(approvedDetails.status, "APPROVED");
  assert.deepEqual(approvedDetails.latestSubmission, finalDetails.latestSubmission);
  assert.deepEqual(approvedDetails.comparison, finalDetails.comparison);
  assert.deepEqual(approvedDetails.events.slice(0, -1), finalDetails.events);
  const approval = approvedDetails.events.at(-1);
  assert.equal(approval?.action, "APPROVE");
  assert.deepEqual(approval?.actor, reviewer.member);
  assert.equal(approval?.comment, null);
  assert.equal((await details()).kind, "FIRST");
  await error(await teammate.send(proposal), 404, "NOT_FOUND", "getRiskProposal");
  await error(await reviewer.send(`${submissions}/${final.operationId}`),
    404, "NOT_FOUND", "getRiskProposalSubmission");
  const confirmed = await read<Schemas["RiskProposalSubmissionResult"]>(
    await author.send(`${submissions}/${final.operationId}`), 200, "getRiskProposalSubmission");
  assert.deepEqual(confirmed, final);
  assert.deepEqual(await submit(finalRequest), final);
  await error(await author.send(occurrences, "POST", { text: "Позднее добавление" }),
    409, "RISK_CONFLICT", "createRiskProposalOccurrence");
  await error(await author.send(changePath, "PATCH", { expectedRevision: 2, text: "Поздняя правка" }),
    409, "RISK_CONFLICT", "updateRiskProposalOccurrence");
  await error(await author.send(`${changePath}?expectedRevision=2`, "DELETE"),
    409, "RISK_CONFLICT", "deleteRiskProposalOccurrence");
  assert.deepEqual((await read<Page>(await teammate.send(publicOccurrences), 200, "listRiskOccurrences")).items,
    [added.occurrence, updated.occurrence]);
  const history = await read<Schemas["RiskHistory"]>(await teammate.send(`${path}/history`), 200, "getRiskHistory");
  assert.deepEqual(history.events, [{
    action: "APPROVE", versionId: draft.versionId, actor: reviewer.member,
    occurredAt: approval?.occurredAt, comment: null, initialGroupName: renamed.name,
  }]);
  const published = await read<Schemas["PublishedRisk"]>(await teammate.send(path), 200, "getRisk");
  assert.deepEqual(published.author, author.member);
  assert.deepEqual(published.group, renamed);
  assert.equal(published.assignee, null);
  assert.deepEqual(published.snapshot, {
    ...fields, ...reviewEdits, versionId: draft.versionId, riskState: "ACTIVE", closureReason: null,
    priority: { score: 40, category: "HIGH", criticalImpact: true },
  });

  await t.test("из двух конкурентных утверждений с правками применяется только одно", async () => {
    const competingDraft = await read<Proposal>(await author.send("/risks", "POST", fields), 201, "createRisk");
    const competingPath = `/risks/${competingDraft.riskId}`;
    const competingProposal = `${competingPath}/proposals/${competingDraft.versionId}`;
    const submitted = await read<Schemas["DraftActionResult"]>(await author.send(`${competingPath}/draft/submit`, "POST", {
      versionId: competingDraft.versionId, expectedRevision: competingDraft.revision,
    }), 200, "actOnRiskDraft");
    const before = await details(reviewer, competingProposal);

    const attempts = [
      { title: "Первое решение ревью", trigger: "Ручной разбор заявок", loss: null },
      { title: "Второе решение ревью", userOrProductImpact: "Заявки остаются без ответа", immediateEffect: null },
    ] satisfies Schemas["RiskProposalReviewEdits"][];
    const results = await Promise.all(attempts.map((reviewEdits) =>
      reviewer.send(`${competingPath}/draft/approve`, "POST", {
        versionId: submitted.versionId, expectedRevision: submitted.revision, reviewEdits,
      })));
    assert.deepEqual(results.map((response) => response.status).sort((a, b) => a - b), [200, 409]);
    const winner = results.findIndex((response) => response.status === 200);
    const accepted = await read<Schemas["DraftActionResult"]>(results[winner], 200, "actOnRiskDraft");
    await error(results[1 - winner], 409, "RISK_CONFLICT", "actOnRiskDraft");
    assert.deepEqual(accepted, { ...submitted, status: "APPROVED", revision: submitted.revision + 1 });

    const after = await details(reviewer, competingProposal);
    assert.equal(after.status, "APPROVED");
    assert.equal(after.revision, accepted.revision);
    assert.deepEqual(after.latestSubmission, before.latestSubmission);
    assert.deepEqual(after.events.slice(0, -1), before.events);
    const event = after.events.at(-1);
    assert.equal(event?.action, "APPROVE");
    assert.deepEqual(event?.actor, reviewer.member);

    const published = await read<Schemas["PublishedRisk"]>(await teammate.send(competingPath), 200, "getRisk");
    assert.deepEqual(published.snapshot, {
      ...fields, ...attempts[winner], versionId: submitted.versionId, riskState: "ACTIVE", closureReason: null,
      priority: { score: 20, category: "MEDIUM", criticalImpact: false },
    });
    const history = await read<Schemas["RiskHistory"]>(
      await teammate.send(`${competingPath}/history`), 200, "getRiskHistory");
    assert.deepEqual(history.events, [{
      action: "APPROVE", versionId: submitted.versionId, actor: reviewer.member,
      occurredAt: event?.occurredAt, comment: null, initialGroupName: null,
    }]);
  });

  const closure = await read<Proposal>(await author.send(`${path}/draft`, "POST", {
    expectedPublishedVersionId: draft.versionId, riskState: "REMOVED",
  }), 201, "openRiskDraft");
  const closurePath = `${path}/proposals/${closure.versionId}`;
  const close = async (expectedRevision: number, changes: Schemas["RiskCompletionFields"]) =>
    read<Schemas["RiskProposalSubmissionResult"]>(await author.send(`${closurePath}/submissions`, "POST", {
      operationId: randomUUID(), expectedRevision, fields: changes,
    }), 200, "submitRiskProposal");
  const closeFirst = await close(closure.revision, { closureReason: "Приняты меры" });
  assert.deepEqual((await details(reviewer, closurePath)).latestSubmission?.fields,
    { riskState: "REMOVED", closureReason: "Приняты меры" });
  const closeReturned = await action(reviewer, "return", closeFirst.revision, "Уточните исход", closure.versionId);
  const completion = await close(closeReturned.revision, {
    riskState: "MATERIALIZED", closureReason: "Случай подтверждён",
  });
  const closeReview = await details(reviewer, closurePath);
  assert.equal(closeReview.kind, "EDIT");
  assert.deepEqual(closeReview.latestSubmission?.occurrences, []);
  assert.deepEqual(closeReview.comparison?.fields, [
    { field: "riskState", before: "REMOVED", after: "MATERIALIZED" },
    { field: "closureReason", before: "Приняты меры", after: "Случай подтверждён" },
  ]);
  await error(await reviewer.send(`${path}/draft/approve`, "POST", {
    versionId: closure.versionId, expectedRevision: completion.revision, reviewEdits,
  }), 400, "INVALID_REQUEST", "actOnRiskDraft");
  assert.deepEqual(await details(reviewer, closurePath), closeReview);
  assert.deepEqual(await read<Schemas["RiskHistory"]>(await teammate.send(`${path}/history`), 200, "getRiskHistory"),
    history);
  await action(reviewer, "approve", completion.revision, undefined, closure.versionId);
  const archived = await read<Schemas["PublishedRisk"]>(await teammate.send(path), 200, "getRisk");
  assert.deepEqual(archived.snapshot, {
    ...published.snapshot, versionId: closure.versionId, riskState: "MATERIALIZED", closureReason: "Случай подтверждён",
  });

  const ownDraft = await read<Proposal>(await reviewer.send("/risks", "POST", fields), 201, "createRisk");
  const ownPath = `/risks/${ownDraft.riskId}`;
  const ownRequest = { versionId: ownDraft.versionId, expectedRevision: ownDraft.revision };
  const ownSubmission = await read<Schemas["DraftActionResult"]>(
    await reviewer.send(`${ownPath}/draft/submit`, "POST", ownRequest), 200, "actOnRiskDraft");
  await read<Schemas["DraftActionResult"]>(await reviewer.send(`${ownPath}/draft/approve`, "POST", {
    ...ownRequest, expectedRevision: ownSubmission.revision, reviewEdits: { likelihood: 10 },
  }), 200, "actOnRiskDraft");
  const ownPublished = await read<Schemas["PublishedRisk"]>(await teammate.send(ownPath), 200, "getRisk");
  assert.deepEqual(ownPublished.author, reviewer.member);
  assert.equal(ownPublished.snapshot.likelihood, 10);

  const project = process.env.PILOT_E2E_COMPOSE_PROJECT;
  function removeSubmissionSnapshot(versionId: string) {
    assert.ok(project);
    assert.match(versionId, /^[0-9a-f-]{36}$/);
    // Reproduce the database state of a submission made before the snapshot migration.
    const deleted = execFileSync("docker", ["compose", "-p", project, "-f", "compose.yaml", "exec", "-T", "db",
      "psql", "-U", "risk_register", "-d", "risk_register", "-v", "ON_ERROR_STOP=1", "-Atq", "-c",
      `DELETE FROM risk_proposal_submission_snapshots s USING risk_events e
       WHERE s.submit_event_id = e.id AND e.version_id = '${versionId}' RETURNING e.id`],
    { cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8" });
    assert.match(deleted.trim(), /^[1-9][0-9]*$/);
  }
  await t.test("утверждение с правками старого первого предложения без снимка", {
    skip: project ? false : "Задайте PILOT_E2E_COMPOSE_PROJECT отдельной тестовой базы.",
  }, async () => {
    const reviewFields = {
      title: `Старое предложение ${suffix}`, trigger: fields.trigger, immediateEffect: null,
      userOrProductImpact: fields.userOrProductImpact, loss: null, likelihood: fields.likelihood, impact: fields.impact,
    };
    const legacy = await read<Proposal>(await author.send("/risks", "POST", {
      ...reviewFields, decisionNote: fields.decisionNote, trackerUrl: fields.trackerUrl,
    }), 201, "createRisk");
    const legacyPath = `/risks/${legacy.riskId}`;
    const legacyProposal = `${legacyPath}/proposals/${legacy.versionId}`;
    await read<Schemas["DraftActionResult"]>(await author.send(`${legacyPath}/draft/submit`, "POST", {
      versionId: legacy.versionId, expectedRevision: legacy.revision,
    }), 200, "actOnRiskDraft");
    removeSubmissionSnapshot(legacy.versionId);

    const inReview = await details(reviewer, legacyProposal);
    assert.equal(inReview.kind, "FIRST");
    assert.equal(inReview.status, "IN_REVIEW");
    assert.equal(inReview.latestSubmission, null);
    assert.equal(inReview.comparison, null);
    assert.deepEqual(inReview.reviewFields, reviewFields);
    assert.equal("reviewFields" in await details(author, legacyProposal), false);
    for (const actor of [teammate, admin]) {
      await error(await actor.send(legacyProposal), 404, "NOT_FOUND", "getRiskProposal");
    }

    const title = `${inReview.reviewFields.title} после ревью`;
    await read<Schemas["DraftActionResult"]>(await reviewer.send(`${legacyPath}/draft/approve`, "POST", {
      versionId: legacy.versionId, expectedRevision: inReview.revision, reviewEdits: { title },
    }), 200, "actOnRiskDraft");
    const published = await read<Schemas["PublishedRisk"]>(await teammate.send(legacyPath), 200, "getRisk");
    assert.equal(published.snapshot.title, title);
    const approved = await details(reviewer, legacyProposal);
    assert.equal(approved.status, "APPROVED");
    assert.equal(approved.latestSubmission, null);
    assert.equal("reviewFields" in approved, false);
  });
  await t.test("старый возврат без снимка", {
    skip: project ? false : "Задайте PILOT_E2E_COMPOSE_PROJECT отдельной тестовой базы.",
  }, async () => {
    const legacy = await read<Proposal>(await author.send("/risks", "POST", fields), 201, "createRisk");
    const legacyPath = `/risks/${legacy.riskId}`;
    const legacyProposal = `${legacyPath}/proposals/${legacy.versionId}`;
    async function legacyAction(actor: typeof author, name: string, expectedRevision: number, comment?: string) {
      return read<Schemas["DraftActionResult"]>(await actor.send(`${legacyPath}/draft/${name}`, "POST", {
        versionId: legacy.versionId, expectedRevision, comment,
      }), 200, "actOnRiskDraft");
    }
    const sent = await legacyAction(author, "submit", legacy.revision);
    const returned = await legacyAction(reviewer, "return", sent.revision, "Историческое замечание");
    removeSubmissionSnapshot(legacy.versionId);
    const saved = await read<Proposal>(await author.send(`${legacyPath}/draft`, "PATCH", {
      versionId: legacy.versionId, expectedRevision: returned.revision,
      fields: { title: "Автор дорабатывает старое предложение" }, responseDraft: "Ответ на старое замечание",
    }), 200, "saveRiskDraft");
    const historical = await details(reviewer, legacyProposal);
    assert.equal(historical.status, "RETURNED");
    assert.equal(historical.latestSubmission, null);
    assert.equal(historical.comparison, null);
    assert.equal(historical.editableFields, undefined);
    assert.equal("reviewFields" in historical, false);
    assert.equal(historical.responseDraft, undefined);
    assert.equal(historical.events.at(-1)?.comment, "Историческое замечание");
    assert.equal((await details(author, legacyProposal)).editableFields?.title, "Автор дорабатывает старое предложение");
    await error(await reviewer.send(`${legacyPath}/draft`), 404, "NOT_FOUND", "getRiskDraft");
    const uiUrl = process.env.PILOT_UI_URL ?? (process.env.PILOT_API_URL ? undefined : base);
    if (uiUrl) {
      const browser = await chromium.launch({ channel: process.env.PILOT_BROWSER ?? "chrome" });
      try {
        const page = await browser.newPage();
        const url = new URL(uiUrl);
        await page.context().addCookies([{ url: `https://${url.hostname}/`, name: "__Host-risk_session",
          value: reviewer.sessionCookie.slice("__Host-risk_session=".length), secure: true, httpOnly: true, sameSite: "Lax" }]);
        url.search = new URLSearchParams({ view: "review", risk: legacy.riskId, version: legacy.versionId }).toString();
        await page.goto(url.href);
        const card = page.getByRole("tabpanel", { name: "Карточка" });
        await card.getByText("Статус · Возвращено", { exact: true }).waitFor();
        await card.getByText("Снимок последней отправки недоступен.", { exact: false }).waitFor();
        await card.getByText("Сравнение недоступно.", { exact: false }).waitFor();
        await page.getByRole("link", { name: "История", exact: true }).click();
        await page.getByRole("tabpanel", { name: "История" }).getByText("Историческое замечание", { exact: true }).waitFor();
      } finally {
        await browser.close();
      }
    }
    await legacyAction(author, "submit", saved.revision);
    const resubmitted = await details(reviewer, legacyProposal);
    assert.ok(resubmitted.latestSubmission);
    assert.equal(resubmitted.comparison, null);
    assert.deepEqual(resubmitted.events.at(-1)?.reply, {
      returnEventId: historical.events.at(-1)?.id, text: "Ответ на старое замечание",
    });
  });
}
