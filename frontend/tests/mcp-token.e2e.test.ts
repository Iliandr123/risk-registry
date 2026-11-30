import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";
import type { components, operations } from "../src/app/api.generated";
import { verifyResponse } from "./contract-backend.ts";

type Schemas = components["schemas"];
type TemporaryPassword = Schemas["TemporaryPasswordResult"];
type TokenStatus = Schemas["McpTokenStatus"];
type IssuedToken = Schemas["IssuedMcpToken"];

const base = process.env.PILOT_API_URL ?? process.env.PILOT_UI_URL ?? "http://localhost:3000";
const tokenPath = "/me/mcp-token";
const lifetime = 30 * 24 * 60 * 60 * 1000;
const mcpUrl = process.env.PILOT_API_URL && new URL("/mcp", process.env.PILOT_API_URL);
const mcpProtocol = "2025-11-25";
const initialize = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: mcpProtocol, capabilities: {}, clientInfo: { name: "pilot-e2e", version: "1" } },
};
const listTools = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const callTool = {
  jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_risk_groups", arguments: {} },
};

function mcpRequest(message: object | null, token?: string, sessionId?: string, origin?: string) {
  assert.ok(mcpUrl);
  const headers = new Headers({ accept: "application/json, text/event-stream" });
  if (message) headers.set("content-type", "application/json");
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (sessionId) {
    headers.set("mcp-session-id", sessionId);
    headers.set("mcp-protocol-version", mcpProtocol);
  }
  if (origin) headers.set("origin", origin);
  return fetch(mcpUrl, {
    method: message ? "POST" : "DELETE", headers,
    body: message ? JSON.stringify(message) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
}

async function mcpReply(response: Response) {
  assert.equal(response.status, 200, response.url);
  const cacheDirectives = response.headers.get("cache-control")?.split(",").map((value) => value.trim());
  assert.ok(cacheDirectives?.includes("no-store"));
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const payload = (await response.text()).split(/\r?\n/).find((line) => line.startsWith("data:"));
    assert.ok(payload, "Expected an MCP message in the event stream");
    return JSON.parse(payload.slice("data:".length));
  }
  return response.json();
}

async function connectMcp(token: string) {
  const response = await mcpRequest(initialize, token);
  const reply = await mcpReply(response);
  assert.equal(reply.id, initialize.id);
  assert.equal(reply.result?.protocolVersion, mcpProtocol);
  assert.equal(reply.result?.serverInfo?.name, "risk-register");
  const id = response.headers.get("mcp-session-id");
  assert.ok(id);
  const initialized = await mcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, token, id);
  assert.equal(initialized.status, 202);
  return id;
}

async function expectMcpUnauthorized(response: Response) {
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), "Bearer");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), "");
}

function request(path: string, method = "GET", body?: unknown, cookie?: string, csrf?: string) {
  const headers = new Headers();
  if (cookie) headers.set("cookie", cookie);
  if (csrf) headers.set("x-csrf-token", csrf);
  if (body !== undefined) headers.set("content-type", "application/json");
  return fetch(new URL(`/api${path}`, base), {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function read<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status, response.url);
  return await response.json() as T;
}

function cookie(response: Response, name: string) {
  const value = response.headers.getSetCookie().find((header) => header.startsWith(`${name}=`));
  assert.ok(value, `Missing cookie ${name}`);
  return value.split(";", 1)[0];
}

async function session(response: Response) {
  const value = cookie(response, "__Host-risk_session");
  const { token } = await read<{ token: string }>(await request("/csrf", "GET", undefined, value), 200);
  return (path: string, method = "GET", body?: unknown, withCsrf = true) =>
    request(path, method, body, value, withCsrf ? token : undefined);
}

async function signIn(login: string, password: string) {
  const context = await request("/csrf");
  const { token } = await read<{ token: string }>(context, 200);
  const response = await request("/session", "POST", { login, password }, cookie(context, "__Host-risk_csrf"), token);
  assert.equal(response.status, 200);
  return session(response);
}

type Session = Awaited<ReturnType<typeof session>>;

let adminSession: Promise<Session> | undefined;
function testAdministrator() {
  const login = process.env.PILOT_ADMIN_LOGIN;
  const password = process.env.PILOT_NEW_ADMIN_PASSWORD ?? process.env.PILOT_ADMIN_PASSWORD;
  assert.ok(login && password, "Use the administrator of a separate E2E instance.");
  return adminSession ??= signIn(login, password);
}

async function changePassword(actor: Session, currentPassword: string, newPassword: string) {
  const response = await actor("/me/password", "POST", { currentPassword, newPassword });
  assert.equal(response.status, 204);
  return session(response);
}

async function check<T>(response: Response, status: number, operation: keyof operations): Promise<T> {
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.status, status, response.url);
  const body = status === 204 ? undefined : await response.json();
  verifyResponse(operation, status, body);
  return body as T;
}

async function issue(actor: Session) {
  const before = Date.now();
  const issued = await check<IssuedToken>(await actor(tokenPath, "POST"), 201, "issueMcpToken");
  const expiresAt = Date.parse(issued.expiresAt);
  assert.ok(expiresAt >= before + lifetime && expiresAt <= Date.now() + lifetime);
  return issued;
}

async function expectAbsent(actor: Session) {
  assert.deepEqual(await check<TokenStatus>(await actor(tokenPath), 200, "getMcpTokenStatus"),
    { status: "ABSENT", expiresAt: null });
}

test("Personal MCP token lifecycle on the real backend", { timeout: 90_000 }, async (context) => {
  const admin = await testAdministrator();

  const suffix = randomUUID();
  const login = `mcp-${suffix}`;
  const password = `Permanent password ${suffix}`;
  const replacement = `Replacement password ${suffix}`;
  const { account, temporaryPassword } = await read<TemporaryPassword>(
    await admin("/admin/accounts", "POST", { login, displayName: login }), 201);
  const accountPath = `/admin/accounts/${account.id}`;

  await check(await request(tokenPath), 401, "getMcpTokenStatus");
  await check(await request(tokenPath, "POST"), 401, "issueMcpToken");
  const temporary = await signIn(login, temporaryPassword);
  const blocked = await check<Schemas["Error"]>(await temporary(tokenPath, "POST"), 403, "issueMcpToken");
  assert.equal(blocked.code, "PASSWORD_CHANGE_REQUIRED");

  let member = await changePassword(temporary, temporaryPassword, password);
  await expectAbsent(member);
  for (const [method, operation] of [["POST", "issueMcpToken"], ["DELETE", "revokeMcpToken"]] as const) {
    const error = await check<Schemas["Error"]>(await member(tokenPath, method, undefined, false), 403, operation);
    assert.equal(error.code, "CSRF_REJECTED");
  }

  const first = await issue(member);
  assert.deepEqual(await check<TokenStatus>(await member(tokenPath), 200, "getMcpTokenStatus"),
    { status: "ACTIVE", expiresAt: first.expiresAt });
  // A second browser session sees only the status and expiration.
  member = await signIn(login, password);
  assert.deepEqual(await check<TokenStatus>(await member(tokenPath), 200, "getMcpTokenStatus"),
    { status: "ACTIVE", expiresAt: first.expiresAt });

  const second = await issue(member);
  assert.ok(first.token !== second.token, "Reissue must produce a different secret.");
  assert.deepEqual(await check<TokenStatus>(await member(tokenPath), 200, "getMcpTokenStatus"),
    { status: "ACTIVE", expiresAt: second.expiresAt });

  await context.test("Streamable HTTP checks credentials before processing MCP messages", {
    skip: mcpUrl ? false : "Set PILOT_API_URL to connect directly to Spring Boot.",
  }, async () => {
    await expectMcpUnauthorized(await mcpRequest(initialize));
    await expectMcpUnauthorized(await mcpRequest(initialize, first.token));
    const invalidOrigin = await mcpRequest(initialize, second.token, undefined, "https://untrusted.example");
    assert.equal(invalidOrigin.status, 403);

    const id = await connectMcp(second.token);
    try {
      const tools = await mcpReply(await mcpRequest(listTools, second.token, id));
      assert.equal(tools.id, listTools.id);
      assert.ok(Array.isArray(tools.result?.tools));
      await expectMcpUnauthorized(await mcpRequest(listTools, undefined, id));
      await expectMcpUnauthorized(await mcpRequest(callTool, undefined, id));
      await expectMcpUnauthorized(await mcpRequest(null, undefined, id));
    } finally {
      assert.equal((await mcpRequest(null, second.token, id)).status, 200);
    }
  });

  const project = process.env.PILOT_E2E_COMPOSE_PROJECT;
  assert.match(account.id, /^[\da-f-]{36}$/i);
  const sql = (statement: string) => {
    assert.ok(project);
    return execFileSync("docker", [
      "compose", "-p", project, "-f", "compose.yaml", "exec", "-T", "db",
      "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "risk_register", "-d", "risk_register", "-c", statement,
    ], { cwd: new URL("../..", import.meta.url), encoding: "utf8" }).trim();
  };
  const where = `WHERE account_id = '${account.id}'`;
  const storedHash = () => sql(`SELECT encode(token_hash, 'hex') FROM mcp_tokens ${where}`);

  let current = second;
  await context.test("PostgreSQL stores one hash, handles parallel reissue, and reports expiry", {
    skip: project ? false : "Set PILOT_E2E_COMPOSE_PROJECT to the separate E2E database project.",
  }, async () => {
    const digest = (token: string) => createHash("sha256").update(token).digest("hex");
    assert.ok(storedHash() === digest(second.token), "PostgreSQL must store exactly the new token's hash.");

    const issued = await Promise.all([issue(member), issue(member)]);
    assert.ok(issued[0].token !== issued[1].token);
    const hash = storedHash();
    const winner = issued.find(({ token }) => digest(token) === hash);
    assert.ok(winner, "Only one parallel issue may remain valid.");
    const mcpSession = mcpUrl ? await connectMcp(winner.token) : undefined;

    sql(`UPDATE mcp_tokens SET expires_at = '2000-01-01T00:00:00Z' ${where}`);
    const expired = await check<TokenStatus>(await member(tokenPath), 200, "getMcpTokenStatus");
    assert.equal(expired.status, "EXPIRED");
    assert.equal(Date.parse(expired.expiresAt!), Date.parse("2000-01-01T00:00:00Z"));
    if (mcpSession) {
      await expectMcpUnauthorized(await mcpRequest(initialize, winner.token));
      await expectMcpUnauthorized(await mcpRequest(callTool, winner.token, mcpSession));
      await expectMcpUnauthorized(await mcpRequest(null, winner.token, mcpSession));
    }
    current = await issue(member);
  });

  const mcpSession = mcpUrl ? await connectMcp(current.token) : undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    await check(await member(tokenPath, "DELETE"), 204, "revokeMcpToken");
    await expectAbsent(member);
  }
  if (mcpSession) {
    await expectMcpUnauthorized(await mcpRequest(initialize, current.token));
    await expectMcpUnauthorized(await mcpRequest(callTool, current.token, mcpSession));
  }
  await issue(member);

  assert.equal((await admin(accountPath, "PATCH", { isReviewer: false })).status, 200);
  assert.equal((await check<TokenStatus>(await member(tokenPath), 200, "getMcpTokenStatus")).status, "ACTIVE",
    "A no-op role update keeps the session and token.");

  assert.equal((await admin(accountPath, "PATCH", { isReviewer: true })).status, 200);
  await check(await member(tokenPath), 401, "getMcpTokenStatus");
  member = await signIn(login, password);
  await expectAbsent(member);
  await issue(member);

  assert.equal((await admin(accountPath, "PATCH", { active: false })).status, 200);
  await check(await member(tokenPath, "POST"), 401, "issueMcpToken");
  if (project) assert.ok(storedHash() === "", "Disabling the account deletes its token immediately.");
  assert.equal((await admin(accountPath, "PATCH", { active: true })).status, 200);
  member = await signIn(login, password);
  await expectAbsent(member);
  await issue(member);

  member = await changePassword(member, password, replacement);
  await expectAbsent(member);
  await issue(member);

  const reset = await read<TemporaryPassword>(await admin(`${accountPath}/reset-password`, "POST"), 200);
  if (project) assert.ok(storedHash() === "", "Reset deletes the token before the next password change.");
  await check(await member(tokenPath), 401, "getMcpTokenStatus");
  const resetSession = await signIn(login, reset.temporaryPassword);
  const resetStatus = await check<Schemas["Error"]>(await resetSession(tokenPath), 403, "getMcpTokenStatus");
  assert.equal(resetStatus.code, "PASSWORD_CHANGE_REQUIRED");
  member = await changePassword(resetSession, reset.temporaryPassword, password);
  await expectAbsent(member);
});

test("MCP reads the risk register, creates drafts, and submits first proposals", {
  timeout: 90_000,
  skip: mcpUrl ? false : "Set PILOT_API_URL to connect directly to Spring Boot.",
}, async (context) => {
  const admin = await testAdministrator();
  const suffix = randomUUID();
  async function createMember(role: string, isReviewer = false) {
    const login = `mcp-reads-${role}-${suffix}`;
    const password = `MCP reads password ${suffix}`;
    const { account, temporaryPassword } = await read<TemporaryPassword>(
      await admin("/admin/accounts", "POST", { login, displayName: login }), 201);
    if (isReviewer) {
      assert.equal((await admin(`/admin/accounts/${account.id}`, "PATCH", { isReviewer })).status, 200);
    }
    const actor = await changePassword(await signIn(login, temporaryPassword), temporaryPassword, password);
    const { token } = await issue(actor);
    return { actor, token };
  }

  const author = await createMember("author");
  const reviewer = await createMember("reviewer", true);
  const sessionId = await connectMcp(author.token);
  context.after(async () => { assert.equal((await mcpRequest(null, author.token, sessionId)).status, 200); });

  type Schema = Record<string, unknown>;
  type Tool = { name: string; inputSchema: Schema; outputSchema: Schema };
  const reply = await mcpReply(await mcpRequest(listTools, author.token, sessionId));
  const tools = new Map<string, Tool>((reply.result.tools as Tool[]).map((tool) => [tool.name, tool]));
  const contract = parse(readFileSync(new URL("../../api/mcp-tools.yml", import.meta.url), "utf8")) as {
    $defs: Schema; result: { errorSchema: Schema }; tools: Tool[];
  };
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const verify = (schema: Schema) => {
    const validate = ajv.compile(schema);
    return (data: unknown) => assert.ok(validate(data), ajv.errorsText(validate.errors));
  };
  const verifyError = verify({ ...contract.result.errorSchema, $defs: contract.$defs });
  const verifyResults = new Map(contract.tools.map((entry) => {
    const published = tools.get(entry.name);
    assert.ok(published, entry.name);
    ajv.compile(published.inputSchema);
    const expected = verify({ ...entry.outputSchema, $defs: contract.$defs });
    const advertised = verify(published.outputSchema);
    return [entry.name, (value: unknown) => { expected(value); advertised(value); }] as const;
  }));
  let id = 10;
  async function call<T>(name: string, args: object, token = author.token, error?: string): Promise<T> {
    const message = { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } };
    const { id: responseId, result } = await mcpReply(await mcpRequest(message, token, sessionId));
    assert.equal(responseId, message.id);
    assert.equal(Boolean(result.isError), Boolean(error), JSON.stringify(result));
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, "text");
    const content = JSON.parse(result.content[0].text);
    if (error) {
      assert.equal("structuredContent" in result, false);
      verifyError(content);
      assert.equal(content.code, error);
    } else {
      assert.deepEqual(result.structuredContent, content);
      verifyResults.get(name)!(content);
    }
    return content as T;
  }

  type Group = { groupId: string; name: string };
  const createGroup = (name: string) =>
    admin("/admin/risk-groups", "POST", { name }).then((response) => read<Schemas["RiskGroup"]>(response, 201));
  const group = await createGroup(`MCP reads ${suffix}`);
  const empty = await createGroup(`MCP empty ${suffix}`);
  const groups = (await call<{ items: Group[] }>("list_risk_groups", {})).items;
  assert.deepEqual(groups.filter((item) => item.groupId === "ungrouped"), [{ groupId: "ungrouped", name: "Без группы" }]);
  assert.ok(groups.some((item) => item.groupId === group.id && item.name === group.name));
  assert.ok(groups.some((item) => item.groupId === empty.id && item.name === empty.name));
  await call("list_risk_groups", { extra: true }, author.token, "INVALID_REQUEST");

  type Page<T> = { items: T[]; nextCursor: string | null };
  type CardLink = { riskId: string; url: string };
  type Proposal = CardLink & {
    versionId: string; revision: number; occurrenceSetRevision: number; status: string; groupId: string;
    fields: Record<string, unknown>;
  };
  type Active = CardLink & { publishedVersionId: string; title: string };
  const activeTool = "list_active_risks";
  const mineTool = "list_my_risk_proposals";
  const occurrenceTool = "list_risk_occurrences";
  const groupFilter = { groupId: group.id };
  type Filter = { groupId: string } | { riskId: string };
  async function rest<T>(tool: string, filter: Filter, first: Page<T>) {
    const items = [...first.items];
    const cursors = new Set<string>();
    for (let cursor = first.nextCursor; cursor !== null;) {
      assert.ok(!cursors.has(cursor), "A page cursor cannot repeat");
      cursors.add(cursor);
      const page: Page<T> = await call(tool, { ...filter, cursor });
      items.push(...page.items);
      cursor = page.nextCursor;
    }
    return items;
  }
  for (const tool of [activeTool, mineTool]) {
    assert.deepEqual(await call(tool, { groupId: empty.id }), { items: [], nextCursor: null });
    await call(tool, { groupId: randomUUID() }, author.token, "INVALID_REQUEST");
    await call(tool, {}, author.token, "INVALID_REQUEST");
    await call(tool, { ...groupFilter, cursor: null }, author.token, "INVALID_REQUEST");
    await call(tool, { ...groupFilter, cursor: "$invalid" }, author.token, "INVALID_REQUEST");
  }

  const riskFields = {
    title: `MCP risk ${suffix}`, trigger: "Manual routing", immediateEffect: "Queue grows",
    userOrProductImpact: "Payments are delayed", loss: "Orders expire", likelihood: 5, impact: 9,
    decisionNote: "Measure the backlog", trackerUrl: "https://tracker.example.test/risk",
  };
  type Draft = Schemas["Proposal"];
  type Identity = Schemas["ProposalIdentity"];
  async function create(actor: Session, fields: object) {
    return read<Draft>(await actor("/risks", "POST", fields), 201);
  }
  async function decide(actor: Session, draft: Identity, action: string, comment?: string) {
    return read<Identity>(await actor(`/risks/${draft.riskId}/draft/${action}`, "POST", {
      versionId: draft.versionId, expectedRevision: draft.revision, comment,
    }), 200);
  }
  const publish = async (draft: Draft) =>
    decide(reviewer.actor, await decide(author.actor, draft, "submit"), "approve");
  const published: Identity[] = [];
  const proposals: Draft[] = [];
  for (let index = 0; index < 21; index++) {
    published.push(await publish(await create(author.actor, { ...riskFields, ...groupFilter })));
    proposals.push(await create(author.actor, { ...groupFilter, title: `MCP draft ${index}` }));
  }
  const ungroupedRisk = await publish(await create(author.actor, riskFields));
  const ungroupedDraft = await create(author.actor, {});
  const foreign = await create(reviewer.actor, { ...riskFields, ...groupFilter });
  const declined = await create(author.actor, { ...riskFields, ...groupFilter });
  await decide(author.actor, declined, "withdraw");
  const returned = await decide(reviewer.actor, await decide(author.actor,
    await create(author.actor, { ...riskFields, ...groupFilter }), "submit"), "return", "Please revise");
  const inReview = await decide(author.actor, await create(author.actor, { ...riskFields, ...groupFilter }), "submit");

  const riskPath = `/risks/${published[0].riskId}`;
  const edit = { ...riskFields, title: `MCP edited ${suffix}` };
  const updated = await read<Schemas["PublishedRisk"]>(await reviewer.actor(riskPath, "PATCH", {
    expectedPublishedVersionId: published[0].versionId, fields: { title: edit.title },
  }), 200);
  await read(await author.actor(`${riskPath}/draft`, "POST", {
    expectedPublishedVersionId: updated.snapshot.versionId, riskState: "REMOVED",
  }), 201);

  const firstActive = await call<Page<Active>>(activeTool, groupFilter);
  assert.equal(firstActive.items.length, 20);
  assert.ok(firstActive.nextCursor);
  const active = await rest(activeTool, groupFilter, firstActive);
  assert.deepEqual(active.map(({ riskId }) => riskId), published.map(({ riskId }) => riskId).sort());
  const expectedUrl = new URL(process.env.PILOT_MCP_PUBLIC_URL ?? "https://localhost:3000/");
  for (const item of active) {
    const original = published.find(({ riskId }) => riskId === item.riskId)!;
    const wasEdited = item.riskId === updated.riskId;
    const url = new URL(expectedUrl);
    url.searchParams.set("risk", item.riskId);
    assert.deepEqual(item, {
      ...(wasEdited ? edit : riskFields), riskId: item.riskId, url: url.href,
      publishedVersionId: wasEdited ? updated.snapshot.versionId : original.versionId,
      priority: { score: 45, category: "HIGH", criticalImpact: true },
    });
  }
  const ungroupedFilter = { groupId: "ungrouped" };
  assert.ok((await rest(activeTool, ungroupedFilter, await call<Page<Active>>(activeTool, ungroupedFilter)))
    .some(({ riskId }) => riskId === ungroupedRisk.riskId));

  const firstMine = await call<Page<Proposal>>(mineTool, groupFilter);
  assert.equal(firstMine.items.length, 20);
  const mine = await rest(mineTool, groupFilter, firstMine);
  assert.deepEqual(mine.map(({ riskId }) => riskId), [...proposals, returned, inReview].map(({ riskId }) => riskId).sort());
  for (const item of mine) {
    const draft = [...proposals, returned, inReview].find(({ riskId }) => riskId === item.riskId)!;
    assert.equal(item.status, draft.status);
    assert.equal(item.revision, draft.revision);
    assert.equal(item.versionId, draft.versionId);
    assert.equal(item.groupId, group.id);
    const url = new URL(expectedUrl);
    url.search = new URLSearchParams({ view: "mine", risk: item.riskId, version: item.versionId }).toString();
    assert.equal(item.url, url.href);
  }
  assert.deepEqual((await call<Page<Proposal>>(mineTool, groupFilter, reviewer.token)).items.map(({ riskId }) => riskId),
    [foreign.riskId]);
  assert.deepEqual((await call<Page<Proposal>>(mineTool, ungroupedFilter)).items.map(({ riskId, groupId }) => [riskId, groupId]),
    [[ungroupedDraft.riskId, "ungrouped"]]);
  await call(activeTool, { groupId: empty.id, cursor: firstActive.nextCursor }, author.token, "INVALID_REQUEST");
  await call(mineTool, { ...groupFilter, cursor: firstActive.nextCursor }, author.token, "INVALID_REQUEST");
  await call(activeTool, { ...groupFilter, cursor: firstActive.nextCursor }, reviewer.token, "INVALID_REQUEST");

  const caseDraft = proposals[0];
  const added = await read<Schemas["RiskProposalOccurrenceWriteResult"]>(await author.actor(
    `/risks/${caseDraft.riskId}/proposals/${caseDraft.versionId}/occurrences`, "POST", { text: "Private case" }), 201);
  const reread = await rest(mineTool, groupFilter, await call<Page<Proposal>>(mineTool, groupFilter));
  const saved = reread.find(({ riskId }) => riskId === caseDraft.riskId)!;
  assert.equal(saved.occurrenceSetRevision, added.occurrenceSetRevision);
  assert.equal(saved.fields.title, caseDraft.fields.title);
  assert.equal(saved.fields.trigger, null);

  type Occurrence = Pick<Schemas["RiskOccurrence"], "id" | "createdAt" | "text" | "url">;
  for (let index = 0; index < 21; index++) {
    await read(await author.actor(`${riskPath}/occurrences`, "POST",
      index % 2 ? { text: `Occurrence ${index}` } : { url: `https://tracker.example.test/case/${index}` }), 201);
  }
  const occurrenceFilter = { riskId: published[0].riskId };
  const cases = await call<Page<Occurrence>>(occurrenceTool, occurrenceFilter);
  assert.equal(cases.items.length, 20);
  assert.ok(cases.nextCursor);
  const webCases = [];
  for (let cursor: string | null = null;;) {
    const page: Schemas["RiskOccurrencePage"] = await read(await author.actor(
      `${riskPath}/occurrences${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`), 200);
    webCases.push(...page.items.map(({ id, createdAt, text, url }) => ({ id, createdAt, text, url })));
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(await rest(occurrenceTool, occurrenceFilter, cases), webCases);
  await call(occurrenceTool, { riskId: ungroupedRisk.riskId, cursor: cases.nextCursor }, author.token, "INVALID_REQUEST");
  assert.deepEqual(await call(occurrenceTool, { riskId: ungroupedRisk.riskId }), { items: [], nextCursor: null });

  const archivedPath = `/risks/${ungroupedRisk.riskId}`;
  const completion = await read<Identity>(await author.actor(`${archivedPath}/draft`, "POST", {
    expectedPublishedVersionId: ungroupedRisk.versionId, riskState: "REMOVED", closureReason: "Risk resolved",
  }), 201);
  await decide(reviewer.actor, await decide(author.actor, completion, "submit"), "approve");
  assert.ok(!(await rest(activeTool, ungroupedFilter, await call<Page<Active>>(activeTool, ungroupedFilter)))
    .some(({ riskId }) => riskId === ungroupedRisk.riskId));
  const absent = await call(occurrenceTool, { riskId: randomUUID() }, author.token, "NOT_FOUND");
  for (const token of [author.token, reviewer.token]) {
    for (const { riskId } of [caseDraft, inReview, ungroupedRisk]) {
      assert.deepEqual(await call(occurrenceTool, { riskId }, token, "NOT_FOUND"), absent);
    }
  }

  await context.test("Permanently records each successful draft creation per author and operation", async () => {
    const createTool = "create_risk_draft";
    const input = {
      operationId: randomUUID(), groupId: empty.id,
      fields: { title: "MCP incomplete draft", immediateEffect: " ", likelihood: 4 },
    };
    const equivalent = {
      fields: { likelihood: 4, impact: null, title: input.fields.title },
      groupId: input.groupId.toUpperCase(), operationId: input.operationId.toUpperCase(),
    };
    const [first, ...retries] = await Promise.all([input, input, equivalent, input].map((args) =>
      call<Omit<Proposal, "groupId" | "fields">>(createTool, args)));
    for (const retry of retries) assert.deepEqual(retry, first);

    const path = `/risks/${first.riskId}/draft`;
    const draft = await read<Draft>(await author.actor(path), 200);
    const authorProfile = await read<Schemas["Account"]>(await author.actor("/me"), 200);
    assert.equal(draft.author.id, authorProfile.id);
    assert.equal(draft.kind, "FIRST");
    assert.deepEqual(draft.fields, {
      title: input.fields.title, immediateEffect: null, likelihood: 4, groupId: empty.id,
      trigger: null, userOrProductImpact: null, loss: null, impact: null, decisionNote: null,
      trackerUrl: null, riskState: "ACTIVE", closureReason: null,
    });
    const url = new URL(expectedUrl);
    url.search = new URLSearchParams({ view: "mine", risk: draft.riskId, version: draft.versionId }).toString();
    assert.deepEqual(first, {
      riskId: draft.riskId, versionId: draft.versionId, revision: 1, occurrenceSetRevision: 1,
      status: "DRAFT", url: url.href,
    });
    const filter = { groupId: empty.id };
    const own = await call<Page<Proposal>>(mineTool, filter);
    assert.deepEqual(own.items.map(({ riskId }) => riskId), [first.riskId]);
    assert.deepEqual(await call(mineTool, filter, reviewer.token), { items: [], nextCursor: null });

    await call(createTool, { ...input, fields: { ...input.fields, title: "Different" } }, author.token, "OPERATION_CONFLICT");
    await call(createTool, { ...input, groupId: group.id }, author.token, "OPERATION_CONFLICT");
    const fresh = { ...input, operationId: randomUUID() };
    await call(createTool, { ...fresh, groupId: randomUUID() }, author.token, "INVALID_REQUEST");
    await call(createTool, { ...fresh, fields: null }, author.token, "INVALID_REQUEST");
    await call(createTool, { ...fresh, fields: { riskState: "REMOVED" } }, author.token, "INVALID_REQUEST");
    await call(createTool, { ...fresh, fields: { impact: 11 } }, author.token, "INVALID_REQUEST");
    await call(createTool, { ...fresh, fields: { extra: true } }, author.token, "INVALID_REQUEST");

    const edited = await read<Draft>(await author.actor(path, "PATCH", {
      versionId: first.versionId, expectedRevision: first.revision, fields: { title: "Edited in web" },
    }), 200);
    const caseWrite = await read<Schemas["RiskProposalOccurrenceWriteResult"]>(await author.actor(
      `/risks/${first.riskId}/proposals/${first.versionId}/occurrences`, "POST", { text: "New case" }), 201);
    assert.ok(edited.revision > first.revision);
    assert.ok(caseWrite.occurrenceSetRevision > first.occurrenceSetRevision);
    assert.deepEqual(await call(createTool, equivalent), first);
    assert.deepEqual((await call<Page<Proposal>>(mineTool, filter)).items.map(({ riskId }) => riskId), [first.riskId]);

    const other = await call<{ riskId: string }>(createTool, input, reviewer.token);
    assert.notEqual(other.riskId, first.riskId);
    const ungrouped = await call<{ riskId: string }>(createTool, { ...fresh, groupId: "ungrouped", fields: {} });
    const ungroupedSaved = await read<Draft>(await author.actor(`/risks/${ungrouped.riskId}/draft`), 200);
    assert.equal(ungroupedSaved.fields.groupId, null);
  });

  await context.test("First submission is atomic, survives retries, and leaves rework to the web", async () => {
    const submitTool = "submit_risk_draft";
    const draft = await call<Proposal>("create_risk_draft", {
      operationId: randomUUID(), groupId: group.id, fields: { title: riskFields.title },
    });
    const risk = `/risks/${draft.riskId}`;
    const proposal = `${risk}/proposals/${draft.versionId}`;
    const details = async (actor = author.actor) => check<Schemas["RiskProposalDetails"]>(
      await actor(proposal), 200, "getRiskProposal");
    const queue = async () => (await read<{ items: (Identity & { group: Schemas["RiskGroup"] })[] }>(
      await reviewer.actor("/risks?view=review"), 200)).items.filter(({ riskId }) => riskId === draft.riskId);
    const save = async (expectedRevision: number, fields: Schemas["DraftFields"], responseDraft?: string) =>
      check<Draft>(await author.actor(`${risk}/draft`, "PATCH", {
        versionId: draft.versionId, expectedRevision, fields, responseDraft,
      }), 200, "saveRiskDraft");
    const input = {
      riskId: draft.riskId, versionId: draft.versionId, operationId: randomUUID(),
      expectedRevision: draft.revision, expectedOccurrenceSetRevision: draft.occurrenceSetRevision,
    };

    const initial = await details();
    const validation = await call<{ fieldErrors: Record<string, string> }>(submitTool, input, author.token, "INVALID_REQUEST");
    assert.deepEqual(Object.keys(validation.fieldErrors).sort(), ["impact", "likelihood", "trigger", "userOrProductImpact"]);
    await call(submitTool, input, reviewer.token, "NOT_FOUND");
    assert.deepEqual(await details(), initial);
    assert.deepEqual(await queue(), []);

    const ready = await save(draft.revision, riskFields);
    const occurrence = await check<Schemas["RiskProposalOccurrenceWriteResult"]>(await author.actor(
      `${proposal}/occurrences`, "POST", { text: "An observed delay" }), 201, "createRiskProposalOccurrence");
    const current = { ...input, expectedRevision: ready.revision,
      expectedOccurrenceSetRevision: occurrence.occurrenceSetRevision };
    const saved = await details();
    await call(submitTool, { ...current, expectedRevision: input.expectedRevision }, author.token, "PROPOSAL_REVISION_CONFLICT");
    await call(submitTool, { ...current, expectedOccurrenceSetRevision: input.expectedOccurrenceSetRevision },
      author.token, "OCCURRENCE_SET_REVISION_CONFLICT");
    assert.deepEqual(await details(), saved);
    assert.deepEqual(await queue(), []);

    type Result = Schemas["RiskProposalSubmissionResult"] & { url: string };
    const [first, retry] = await Promise.all([call<Result>(submitTool, current), call<Result>(submitTool, current)]);
    assert.deepEqual(retry, first);
    assert.deepEqual(first, {
      riskId: draft.riskId, versionId: draft.versionId, url: draft.url, status: "IN_REVIEW",
      revision: ready.revision + 1, operationId: current.operationId, submittedAt: first.submittedAt,
    });
    assert.deepEqual((await queue()).map(({ versionId, group }) => ({ versionId, group })), [
      { versionId: draft.versionId, group },
    ]);
    const review = await details(reviewer.actor);
    assert.deepEqual(review.events.map(({ action }) => action), ["SUBMIT"]);
    assert.deepEqual(review.latestSubmission, {
      eventId: review.events[0].id, fields: saved.editableFields, group, occurrences: [occurrence.occurrence],
    });
    assert.equal(review.comparison, null);
    await call(submitTool, current, reviewer.token, "FORBIDDEN");

    const returned = await decide(reviewer.actor, first, "return", "Clarify the title");
    const reworked = await save(returned.revision, { title: "Clarified risk" }, "Title clarified");
    const beforeRetry = await details();
    await call(submitTool, { ...current, expectedRevision: reworked.revision }, author.token, "OPERATION_CONFLICT");
    await call(submitTool, { ...current, expectedRevision: reworked.revision, operationId: randomUUID() },
      author.token, "RISK_CONFLICT");
    assert.deepEqual(await call(submitTool, current), first);
    assert.deepEqual(await details(), beforeRetry);
    assert.deepEqual(await queue(), []);

    const resubmission = await check<Schemas["RiskProposalSubmissionResult"]>(
      await author.actor(`${proposal}/submissions`, "POST", {
        operationId: randomUUID(), expectedRevision: reworked.revision,
        expectedOccurrenceSetRevision: occurrence.occurrenceSetRevision, fields: {},
      }), 200, "submitRiskProposal");
    const secondReview = await details(reviewer.actor);
    assert.deepEqual(secondReview.events.map(({ action }) => action), ["SUBMIT", "RETURN", "SUBMIT"]);
    assert.deepEqual(secondReview.events[2].reply, { returnEventId: secondReview.events[1].id, text: "Title clarified" });
    assert.equal(secondReview.comparison?.previousEventId, review.latestSubmission?.eventId);
    assert.equal(secondReview.latestSubmission?.eventId, secondReview.events[2].id);
    await decide(reviewer.actor, resubmission, "approve");
    assert.deepEqual(await call(submitTool, current), first);
  });
});
