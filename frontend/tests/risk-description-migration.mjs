import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [mode, fixturePath] = process.argv.slice(2);
assert.ok((mode === "seed" || mode === "verify") && fixturePath,
  "Usage: node tests/risk-description-migration.mjs <seed|verify> <fixture-path>");
const seed = mode === "seed";
const api = process.env.PILOT_API_URL ?? "http://127.0.0.1:8080";
const suffix = seed ? randomUUID().slice(0, 8) : JSON.parse(readFileSync(fixturePath)).suffix;
const testPassword = `Migration stand only ${suffix}!`;

async function signIn(login, password, changePassword) {
  let cookie;
  let token;
  async function send(path, method = "GET", data, expected = 200) {
    const headers = new Headers();
    if (cookie) headers.set("Cookie", cookie);
    if (token) headers.set("X-CSRF-Token", token);
    if (data !== undefined) headers.set("Content-Type", "application/json");
    const response = await fetch(new URL(`/api${path}`, api), {
      method, headers, body: data === undefined ? undefined : JSON.stringify(data),
    });
    const body = response.status === 204 ? null : await response.json();
    assert.equal(response.status, expected, JSON.stringify({ path, body }));
    return { response, body };
  }
  const attach = ({ response }, key) => {
    const header = response.headers.getSetCookie().find((value) => value.startsWith(key));
    assert.ok(header, `Missing ${key} cookie`);
    cookie = header.split(";", 1)[0];
  };
  const context = await send("/csrf");
  attach(context, "__Host-risk_csrf=");
  token = context.body.token;
  attach(await send("/session", "POST", { login, password }), "__Host-risk_session=");
  token = (await send("/csrf")).body.token;
  if (changePassword) {
    attach(await send("/me/password", "POST", { currentPassword: password, newPassword: changePassword }, 204),
      "__Host-risk_session=");
    token = (await send("/csrf")).body.token;
  }
  return async (...args) => (await send(...args)).body;
}

const { PILOT_ADMIN_LOGIN, PILOT_ADMIN_PASSWORD, PILOT_NEW_ADMIN_PASSWORD } = process.env;
assert.ok(PILOT_ADMIN_LOGIN && PILOT_ADMIN_PASSWORD, "Use the administrator of a dedicated test stand.");
const admin = await signIn(PILOT_ADMIN_LOGIN, PILOT_ADMIN_PASSWORD, seed ? PILOT_NEW_ADMIN_PASSWORD : undefined);
async function actor(role, isReviewer = false) {
  const login = `migration-${role}-${suffix}`;
  if (!seed) return signIn(login, testPassword);
  const account = await admin("/admin/accounts", "POST", { login, displayName: login, isReviewer }, 201);
  return signIn(login, account.temporaryPassword, testPassword);
}
const author = await actor("author");
const reviewer = await actor("reviewer", true);
const other = await actor("other");
const card = ({ riskId }) => `/risks/${riskId}`;
const proposal = (item) => `${card(item)}/proposals/${item.versionId}`;
const action = (item, name, comment) => reviewer(`${card(item)}/draft/${name}`, "POST", {
  versionId: item.versionId, expectedRevision: item.revision, comment,
});
const submit = (item, fields = {}, isCompletion = false) => author(`${proposal(item)}/submissions`, "POST", {
  operationId: randomUUID(), expectedRevision: item.revision, fields,
  ...(!isCompletion && { expectedOccurrenceSetRevision: 1 }),
});
const forbidden = (send, item) => send(proposal(item), "GET", undefined, 404);

if (seed) {
  const fields = {
    title: `Migration risk ${suffix}`, cause: "  Trigger with leading and trailing spaces \n",
    possibleEvent: "\tImmediate effect\nsecond line  ", productConsequences: "Impact\n\n  exact!",
    likelihood: 4, impact: 6,
  };
  const create = (overrides) => author("/risks", "POST", { ...fields, ...overrides }, 201);
  const draft = await create({ title: `Migration private ${suffix}`, possibleEvent: null, likelihood: null });
  const review = await submit(await create({ title: `Migration review ${suffix}` }));
  const published = await action(await submit(await create({})), "approve");
  const toArchive = await action(await submit(await create({ title: `Migration archive ${suffix}` })), "approve");
  const completion = await author(`${card(toArchive)}/draft`, "POST", {
    expectedPublishedVersionId: toArchive.versionId, riskState: "REMOVED", closureReason: "No longer applicable",
  }, 201);
  const archived = await action(await submit(completion, {}, true), "approve");
  await forbidden(reviewer, draft);
  await forbidden(admin, review);
  await forbidden(other, review);
  const state = { suffix, draft, review, published, archived, completion,
    draftDetails: await author(proposal(draft)), reviewDetails: await reviewer(proposal(review)),
    publishedCard: await other(card(published)), archivedCard: await other(card(archived)),
    publishedHistory: await other(`${card(published)}/history`), archivedHistory: await other(`${card(archived)}/history`),
    completionDetails: await reviewer(proposal(completion)),
  };
  writeFileSync(fixturePath, JSON.stringify(state, null, 2), { flag: "wx" });
  console.log("Previous API seeded draft, review, published, archive, and completion snapshots.");
} else {
  const state = JSON.parse(readFileSync(fixturePath));
  function migrate(value) {
    if (Array.isArray(value)) return value.map(migrate);
    if (!value || typeof value !== "object") return value;
    const { cause, possibleEvent, productConsequences, ...rest } = value;
    const result = Object.fromEntries(Object.entries(rest).map(([key, entry]) => [key, migrate(entry)]));
    return "cause" in value ? { ...result, trigger: cause, immediateEffect: possibleEvent,
      userOrProductImpact: productConsequences, loss: null } : result;
  }
  const { draft, review, published, archived, completion } = state;
  assert.deepEqual(await author(proposal(draft)), migrate(state.draftDetails));
  assert.deepEqual(await reviewer(proposal(review)), migrate(state.reviewDetails));
  assert.deepEqual(await other(card(published)), migrate(state.publishedCard));
  assert.deepEqual(await other(card(archived)), migrate(state.archivedCard));
  assert.deepEqual(await other(`${card(published)}/history`), migrate(state.publishedHistory));
  assert.deepEqual(await other(`${card(archived)}/history`), migrate(state.archivedHistory));
  assert.deepEqual(await reviewer(proposal(completion)), migrate(state.completionDetails));
  await forbidden(reviewer, draft);
  await forbidden(admin, review);
  await forbidden(other, review);
  const returned = await action(review, "return", "Please review again");
  const resubmitted = await submit(returned);
  const result = await reviewer(proposal(review));
  assert.deepEqual(result.comparison.fields, []);
  assert.deepEqual(result.latestSubmission.fields, migrate(state.reviewDetails.latestSubmission.fields));
  await action(resubmitted, "approve");
  assert.equal((await other(card(review))).snapshot.loss, null);
  console.log("Migrated data matched exactly, permissions stayed intact, and resubmission showed no field changes.");
}
