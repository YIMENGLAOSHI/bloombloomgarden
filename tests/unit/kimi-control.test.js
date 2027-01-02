import { expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { authorizeAgent } from "../../src/lib/agent-auth.ts";
import {
  ControlError,
  executeOperation,
  findOperation,
  listOperations,
  redactSensitive,
} from "../../src/lib/kimi-control.ts";

test("generated catalog covers both real services and dynamic routes", () => {
  expect(listOperations().length).toBeGreaterThan(400);
  expect(findOperation({ service: "research", method: "GET", path: "/api/research/stats" })).not.toBeNull();
  expect(findOperation({ service: "research", method: "GET", path: "/api/research/tasks/task-1" })).not.toBeNull();
  expect(findOperation({ service: "backend", method: "GET", path: "/api/agents" })).not.toBeNull();
  expect(findOperation({ service: "research", method: "GET", path: "/api/kimi-control" })).toBeNull();
  expect(() => findOperation({ service: "research", method: "GET", path: "/api/../secret" })).toThrow("traversal");
  expect(findOperation({ service: "backend", method: "GET", path: "/api/agents" }).risk).toBe("read");
  expect(findOperation({ service: "backend", method: "GET", path: "/api/apikeys" }).risk).toBe("sensitive-read");
  expect(findOperation({ service: "backend", method: "POST", path: "/api/apikeys" }).risk).toBe("dangerous");
  expect(findOperation({ service: "research", method: "POST", path: "/api/chat/group" }).risk).toBe("dangerous");
});

test("agent authorization is separate, mandatory and constant-time", () => {
  const previous = process.env.GARDEN_AGENT_TOKEN;
  process.env.GARDEN_AGENT_TOKEN = "a".repeat(40);
  try {
    expect(authorizeAgent(new Request("http://localhost/api/research/stats")).status).toBe(401);
    expect(authorizeAgent(new Request("http://localhost", {
      headers: { Authorization: `Bearer ${"a".repeat(40)}` },
    })).ok).toBe(true);
    expect(authorizeAgent(new Request("http://localhost", {
      headers: { "X-Garden-Agent-Key": "wrong" },
    })).status).toBe(401);
  } finally {
    if (previous === undefined) delete process.env.GARDEN_AGENT_TOKEN;
    else process.env.GARDEN_AGENT_TOKEN = previous;
  }
});

test("operation forwarding redacts secrets, preserves metrics and audits without bodies", async () => {
  const auditDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "garden-control-"));
  const previous = {
    token: process.env.GARDEN_AGENT_TOKEN,
    audit: process.env.GARDEN_AUDIT_DIR,
    backend: process.env.GARDEN_BACKEND_URL,
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      apiKey: "must-not-leak",
      nested: { access_token: "must-not-leak" },
      total_tokens: 12,
      tokenCount: 12,
      value: 42,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  process.env.GARDEN_AGENT_TOKEN = "b".repeat(40);
  process.env.GARDEN_AUDIT_DIR = auditDirectory;
  process.env.GARDEN_BACKEND_URL = "http://backend.test";
  try {
    const result = await executeOperation(
      { service: "backend", method: "GET", path: "/api/agents", query: { page: 2 } },
      { researchOrigin: "http://research.test", fetchImpl },
    );
    expect(result.status).toBe(200);
    expect(result.data.apiKey).toBe("[REDACTED]");
    expect(result.data.nested.access_token).toBe("[REDACTED]");
    expect(result.data.total_tokens).toBe(12);
    expect(result.data.tokenCount).toBe(12);
    expect(calls[0].url).toBe("http://backend.test/api/agents?page=2");
    expect(calls[0].init.headers["X-Garden-Agent-Key"]).toBe("b".repeat(40));

    await expect(executeOperation(
      { service: "research", method: "POST", path: "/api/research/tasks", body: { title: "not executed" } },
      { researchOrigin: "http://research.test", fetchImpl },
    )).rejects.toMatchObject({ status: 412 });
    expect(calls).toHaveLength(1);

    await expect(executeOperation(
      { service: "research", method: "GET", path: "/api/not-registered" },
      { researchOrigin: "http://research.test", fetchImpl },
    )).rejects.toBeInstanceOf(ControlError);
    const audit = fs.readFileSync(path.join(auditDirectory, "audit.jsonl"), "utf-8");
    expect(audit).not.toContain("must-not-leak");
    expect(audit).not.toContain("not executed");
    expect(audit.trim().split("\n")).toHaveLength(3);
  } finally {
    if (previous.token === undefined) delete process.env.GARDEN_AGENT_TOKEN;
    else process.env.GARDEN_AGENT_TOKEN = previous.token;
    if (previous.audit === undefined) delete process.env.GARDEN_AUDIT_DIR;
    else process.env.GARDEN_AUDIT_DIR = previous.audit;
    if (previous.backend === undefined) delete process.env.GARDEN_BACKEND_URL;
    else process.env.GARDEN_BACKEND_URL = previous.backend;
    fs.rmSync(auditDirectory, { recursive: true, force: true });
  }
});

test("forwarding failures retain safe connection details", async () => {
  const auditDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "garden-control-error-"));
  const previous = process.env.GARDEN_AUDIT_DIR;
  process.env.GARDEN_AUDIT_DIR = auditDirectory;
  try {
    const failure = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    await expect(executeOperation(
      { service: "research", method: "GET", path: "/api/research/stats" },
      { researchOrigin: "http://127.0.0.1:1", fetchImpl: async () => { throw failure; } },
    )).rejects.toThrow("ECONNREFUSED");
    const audit = fs.readFileSync(path.join(auditDirectory, "audit.jsonl"), "utf-8");
    expect(audit).toContain("ECONNREFUSED");
    expect(audit).not.toContain("Authorization");
  } finally {
    if (previous === undefined) delete process.env.GARDEN_AUDIT_DIR;
    else process.env.GARDEN_AUDIT_DIR = previous;
    fs.rmSync(auditDirectory, { recursive: true, force: true });
  }
});

test("sensitive operations require a bound, one-time approval and audit its principal", async () => {
  const auditDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "garden-control-approval-"));
  const previous = {
    audit: process.env.GARDEN_AUDIT_DIR,
    secret: process.env.GARDEN_APPROVAL_SECRET,
  };
  const calls = [];
  process.env.GARDEN_AUDIT_DIR = auditDirectory;
  process.env.GARDEN_APPROVAL_SECRET = "approval-secret-".repeat(3);
  const operation = findOperation({ service: "backend", method: "GET", path: "/api/apikeys" });
  const approval = {
    authorizationId: "approval-once-1",
    approvedBy: "reviewer@example.test",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const requestId = "request-approval-1";
  const canonicalize = (value) => Array.isArray(value)
    ? value.map(canonicalize)
    : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]))
    : value;
  const requestDigest = crypto.createHash("sha256")
    .update(JSON.stringify(canonicalize({
      method: "GET",
      path: "/api/apikeys",
      query: {},
      body: null,
    })))
    .digest("hex");
  const payload = JSON.stringify({
    authorizationId: approval.authorizationId,
    approvedBy: approval.approvedBy,
    operationId: operation.id,
    riskLevel: operation.risk,
    requestId,
    requestDigest,
    expiresAt: approval.expiresAt,
  });
  approval.signature = crypto.createHmac("sha256", process.env.GARDEN_APPROVAL_SECRET)
    .update(payload)
    .digest("hex");
  const input = {
    service: "backend",
    method: "GET",
    path: "/api/apikeys",
    requestId,
    approval,
  };
  const fetchImpl = async () => {
    calls.push(true);
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    await expect(executeOperation(
      { service: "backend", method: "GET", path: "/api/apikeys" },
      { researchOrigin: "http://research.test", fetchImpl },
    )).rejects.toMatchObject({ status: 403 });
    await expect(executeOperation({ ...input, requestId: "request-approval-other" }, {
      researchOrigin: "http://research.test",
      fetchImpl,
    })).rejects.toMatchObject({ status: 403 });
    await expect(executeOperation({ ...input, query: { limit: 100 } }, {
      researchOrigin: "http://research.test",
      fetchImpl,
    })).rejects.toMatchObject({ status: 403 });
    expect(await executeOperation(input, { researchOrigin: "http://research.test", fetchImpl })).toMatchObject({
      requestId,
      operationId: operation.id,
      status: 200,
    });
    await expect(executeOperation(input, { researchOrigin: "http://research.test", fetchImpl }))
      .rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(1);

    const records = fs.readFileSync(path.join(auditDirectory, "audit.jsonl"), "utf-8")
      .trim().split("\n").map((line) => JSON.parse(line));
    expect(records[3]).toMatchObject({
      requestId,
      operationId: operation.id,
      riskLevel: "sensitive-read",
      approvedBy: "reviewer@example.test",
      authorizationId: "approval-once-1",
      oneTimeApprovalConsumed: true,
      approvalState: "approved",
    });
    expect(records[4]).toMatchObject({
      requestId,
      riskLevel: "sensitive-read",
      approvalState: "replayed",
      oneTimeApprovalConsumed: false,
      status: 409,
    });
  } finally {
    if (previous.audit === undefined) delete process.env.GARDEN_AUDIT_DIR;
    else process.env.GARDEN_AUDIT_DIR = previous.audit;
    if (previous.secret === undefined) delete process.env.GARDEN_APPROVAL_SECRET;
    else process.env.GARDEN_APPROVAL_SECRET = previous.secret;
    fs.rmSync(auditDirectory, { recursive: true, force: true });
  }
});

test("group control-plane confirmation flags cannot replace one-time approval", async () => {
  const auditDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "garden-control-group-approval-"));
  const previous = {
    audit: process.env.GARDEN_AUDIT_DIR,
    secret: process.env.GARDEN_APPROVAL_SECRET,
  };
  process.env.GARDEN_AUDIT_DIR = auditDirectory;
  process.env.GARDEN_APPROVAL_SECRET = "group-approval-secret-".repeat(2);
  const operation = findOperation({ service: "research", method: "POST", path: "/api/chat/group" });
  const requestId = "group-task-approval-1";
  const body = {
    conversationId: "conversation-1",
    content: "run a task",
    approvalConfirmed: true,
    taskSpec: { risk: "high" },
  };
  const canonicalize = (value) => Array.isArray(value)
    ? value.map(canonicalize)
    : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]))
    : value;
  const requestDigest = crypto.createHash("sha256")
    .update(JSON.stringify(canonicalize({
      method: "POST",
      path: "/api/chat/group",
      query: {},
      body,
    })))
    .digest("hex");
  const approval = {
    authorizationId: "group-approval-once-1",
    approvedBy: "reviewer@example.test",
    requestDigest,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const payload = JSON.stringify({
    authorizationId: approval.authorizationId,
    approvedBy: approval.approvedBy,
    operationId: operation.id,
    riskLevel: operation.risk,
    requestId,
    requestDigest,
    expiresAt: approval.expiresAt,
  });
  approval.signature = crypto.createHmac("sha256", process.env.GARDEN_APPROVAL_SECRET)
    .update(payload)
    .digest("hex");
  const input = {
    service: "research",
    method: "POST",
    path: "/api/chat/group",
    requestId,
    confirm: true,
    body,
  };
  const forwardedBodies = [];
  try {
    const fetchImpl = async (_url, init) => {
      forwardedBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };
    await expect(executeOperation(input, {
      researchOrigin: "http://research.test",
      fetchImpl,
    })).rejects.toMatchObject({ status: 403 });
    expect(await executeOperation({ ...input, approval }, {
      researchOrigin: "http://research.test",
      fetchImpl,
    })).toMatchObject({ requestId, operationId: operation.id, status: 200 });
    expect(forwardedBodies).toEqual([body]);
    await expect(executeOperation({ ...input, approval }, {
      researchOrigin: "http://research.test",
      fetchImpl,
    })).rejects.toMatchObject({ status: 409 });

    const records = fs.readFileSync(path.join(auditDirectory, "audit.jsonl"), "utf-8")
      .trim().split("\n").map((line) => JSON.parse(line));
    expect(records[0]).toMatchObject({
      requestId,
      riskLevel: "dangerous",
      approvalState: "rejected",
      status: 403,
    });
    expect(records[1]).toMatchObject({
      requestId,
      operationId: operation.id,
      riskLevel: "dangerous",
      approvedBy: "reviewer@example.test",
      authorizationId: "group-approval-once-1",
      oneTimeApprovalConsumed: true,
      approvalState: "approved",
      status: 200,
    });
    expect(records[2]).toMatchObject({ approvalState: "replayed", status: 409 });
  } finally {
    if (previous.audit === undefined) delete process.env.GARDEN_AUDIT_DIR;
    else process.env.GARDEN_AUDIT_DIR = previous.audit;
    if (previous.secret === undefined) delete process.env.GARDEN_APPROVAL_SECRET;
    else process.env.GARDEN_APPROVAL_SECRET = previous.secret;
    fs.rmSync(auditDirectory, { recursive: true, force: true });
  }
});

test("redaction is recursive without destroying numeric token usage", () => {
  expect(redactSensitive({ password: "x", usage: { total_tokens: 9 } })).toEqual({
    password: "[REDACTED]",
    usage: { total_tokens: 9 },
  });
});
