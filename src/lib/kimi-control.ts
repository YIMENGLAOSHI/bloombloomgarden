import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import catalog from "./generated/kimi-operations.json";

export type OperationService = "research" | "backend";
export type OperationMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type OperationRisk = "read" | "sensitive-read" | "write" | "dangerous";

export interface KimiOperation {
  id: string;
  service: OperationService;
  method: OperationMethod;
  path: string;
  risk: OperationRisk;
  source: string;
}

export interface OperationRequest {
  service: OperationService;
  method: OperationMethod;
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
  confirm?: boolean;
  requestId?: string;
  approval?: OperationApproval;
}

export interface OperationApproval {
  authorizationId: string;
  approvedBy: string;
  expiresAt: string;
  signature: string;
}

export interface OperationResult {
  requestId: string;
  operationId: string;
  status: number;
  contentType: string;
  data: unknown;
  durationMs: number;
}

const operations = (catalog as { operations: KimiOperation[] }).operations;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export function listOperations(filter?: { service?: string; method?: string; path?: string }): KimiOperation[] {
  return operations.filter((operation) =>
    (!filter?.service || operation.service === filter.service) &&
    (!filter?.method || operation.method === filter.method) &&
    (!filter?.path || operation.path.includes(filter.path)),
  );
}

function normalizePath(input: string): string {
  if (!input || input.length > 1000 || !input.startsWith("/")) throw new Error("Invalid operation path");
  const pathname = input.split("?", 1)[0].replace(/\/+$/, "") || "/";
  if (pathname.includes("\\") || pathname.includes("#") || pathname.includes("//")) {
    throw new Error("Invalid operation path");
  }
  if (pathname.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new Error("Path traversal is not allowed");
  }
  return pathname;
}

function routePattern(pattern: string): RegExp {
  const segments = pattern.split("/").map((segment) => {
    if (/^\[\[\.\.\..+\]\]$/.test(segment)) return "(?:.*)";
    if (/^\[\.\.\..+\]$/.test(segment)) return "(.+)";
    if (/^\[.+\]$/.test(segment)) return "([^/]+)";
    if (/^:.+$/.test(segment)) return "([^/]+)";
    return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  return new RegExp(`^${segments.join("/")}$`);
}

export function findOperation(input: Pick<OperationRequest, "service" | "method" | "path">): KimiOperation | null {
  const pathname = normalizePath(input.path);
  return operations.find((operation) =>
    operation.service === input.service &&
    operation.method === input.method &&
    routePattern(operation.path).test(pathname)
  ) || null;
}

export function redactSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      const normalized = key.replace(/[-_]/g, "").toLowerCase();
      const sensitive = normalized === "token" || normalized === "authorization" || normalized === "cookie" ||
        /(?:apikey|token|secret|password)$/.test(normalized);
      return [key, sensitive ? "[REDACTED]" : redactSensitive(item)];
    }));
  }
  return value;
}

function audit(entry: Record<string, unknown>): void {
  const directory = auditDirectory();
  fs.mkdirSync(directory, { recursive: true });
  fs.appendFileSync(
    path.join(directory, "audit.jsonl"),
    `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`,
    "utf-8",
  );
}

function auditDirectory(): string {
  return process.env.GARDEN_AUDIT_DIR || path.resolve("data", "kimi-control");
}

function approvalPayload(
  approval: Pick<OperationApproval, "authorizationId" | "approvedBy" | "expiresAt">,
  operationId: string,
  riskLevel: OperationRisk,
  requestId: string,
  requestDigest: string,
): string {
  return JSON.stringify({
    authorizationId: approval.authorizationId,
    approvedBy: approval.approvedBy,
    operationId,
    riskLevel,
    requestId,
    requestDigest,
    expiresAt: approval.expiresAt,
  });
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalize((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

function consumeOneTimeAuthorization(authorizationId: string): void {
  const directory = path.join(auditDirectory(), "approvals");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${crypto.createHash("sha256").update(authorizationId).digest("hex")}.used`);
  try {
    fs.writeFileSync(file, new Date().toISOString(), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new ControlError(409, "One-time approval has already been used");
    }
    throw error;
  }
}

function errorDetail(error: unknown): string {
  const base = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error.cause as { code?: unknown; message?: unknown } | undefined : undefined;
  if (!cause || typeof cause !== "object") return base;
  const code = typeof cause.code === "string" ? cause.code : "";
  const message = typeof cause.message === "string" ? cause.message : "";
  return [base, code, message]
    .filter((item, index, all) => item && all.indexOf(item) === index)
    .join("; ");
}

function backendUrl(): string {
  const raw = process.env.GARDEN_BACKEND_URL || "http://127.0.0.1:3001";
  const parsed = new URL(raw);
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Invalid backend protocol");
  return raw.replace(/\/+$/, "");
}

export class ControlError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function executeOperation(
  input: OperationRequest,
  options: { researchOrigin: string; fetchImpl?: typeof fetch },
): Promise<OperationResult> {
  const started = Date.now();
  const suppliedRequestId = input.requestId;
  const requestId = typeof suppliedRequestId === "string" && suppliedRequestId.trim()
    ? suppliedRequestId.trim()
    : crypto.randomUUID();
  let operationId = "unregistered";
  let pathname = "invalid";
  let riskLevel: OperationRisk | null = null;
  let approvedBy: string | null = null;
  let authorizationId: string | null = null;
  let oneTimeApprovalConsumed = false;
  let approvalState: "not-required" | "pending" | "approved" | "rejected" | "replayed" = "not-required";
  let requiresApproval = false;
  try {
    if (suppliedRequestId !== undefined &&
      (typeof suppliedRequestId !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(suppliedRequestId.trim()))) {
      throw new ControlError(400, "Invalid request ID");
    }
    pathname = normalizePath(input.path);
    const operation = findOperation({ service: input.service, method: input.method, path: pathname });
    if (!operation) {
      throw new ControlError(404, "Operation is not present in the generated allowlist");
    }
    operationId = operation.id;
    riskLevel = operation.risk;
    requiresApproval = riskLevel === "sensitive-read" || riskLevel === "dangerous";
    if (requiresApproval) {
      approvalState = "pending";
      if (input.approval && typeof input.approval.approvedBy === "string" && input.approval.approvedBy.length <= 200) {
        approvedBy = input.approval.approvedBy.trim() || null;
      }
      if (input.approval && typeof input.approval.authorizationId === "string" && input.approval.authorizationId.length <= 128) {
        authorizationId = input.approval.authorizationId;
      }
    }
    if ((riskLevel === "write" || riskLevel === "dangerous") && input.confirm !== true) {
      throw new ControlError(412, "Write operation requires explicit confirm: true");
    }
    if (requiresApproval) {
      const approval = input.approval;
      const secret = process.env.GARDEN_APPROVAL_SECRET;
      const expiresAt = approval && typeof approval.expiresAt === "string" ? Date.parse(approval.expiresAt) : Number.NaN;
      if (!approval || typeof approval !== "object" ||
        typeof approval.authorizationId !== "string" ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(approval.authorizationId) ||
        typeof approval.approvedBy !== "string" ||
        !approval.approvedBy.trim() || approval.approvedBy !== approval.approvedBy.trim() ||
        approval.approvedBy.length > 200 ||
        typeof approval.expiresAt !== "string" ||
        typeof approval.signature !== "string" ||
        !/^[0-9a-f]{64}$/i.test(approval.signature) ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now() ||
        expiresAt > Date.now() + 15 * 60 * 1000) {
        approvalState = "rejected";
        throw new ControlError(403, `A valid one-time approval is required for ${riskLevel} operations`);
      }
      if (!requestId || suppliedRequestId === undefined) {
        approvalState = "rejected";
        throw new ControlError(400, "Approved operations require an explicit request ID");
      }
      if (!secret || Buffer.byteLength(secret) < 32) {
        approvalState = "rejected";
        throw new ControlError(503, "GARDEN_APPROVAL_SECRET must contain at least 32 bytes");
      }
      const requestDigest = crypto.createHash("sha256")
        .update(JSON.stringify(canonicalize({
          method: input.method,
          path: pathname,
          query: input.query || {},
          body: input.body ?? null,
        })))
        .digest("hex");
      const expected = crypto.createHmac("sha256", secret)
        .update(approvalPayload(approval, operationId, riskLevel, requestId, requestDigest))
        .digest();
      const supplied = Buffer.from(approval.signature, "hex");
      if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
        approvalState = "rejected";
        throw new ControlError(403, "One-time approval signature does not match this operation");
      }
    }

    const origin = operation.service === "backend"
      ? backendUrl()
      : (process.env.GARDEN_RESEARCH_URL || options.researchOrigin).replace(/\/+$/, "");
    const url = new URL(pathname, origin);
    for (const [key, value] of Object.entries(input.query || {})) {
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
    const serializedBody = input.method === "GET" || input.body === undefined ? undefined : JSON.stringify(input.body);
    if (serializedBody && Buffer.byteLength(serializedBody) > MAX_BODY_BYTES) {
      throw new ControlError(413, "Operation body exceeds the 2 MiB limit");
    }
    const fetchImpl = options.fetchImpl || fetch;
    if (requiresApproval && authorizationId) {
      try {
        consumeOneTimeAuthorization(authorizationId);
        oneTimeApprovalConsumed = true;
        approvalState = "approved";
      } catch (error) {
        if (error instanceof ControlError && error.status === 409) approvalState = "replayed";
        throw error;
      }
    }
    const response = await fetchImpl(url, {
      method: input.method,
      headers: {
        "Content-Type": "application/json",
        "X-Garden-Agent-Key": process.env.GARDEN_AGENT_TOKEN || "",
        "X-Request-ID": requestId,
      },
      body: serializedBody,
      signal: AbortSignal.timeout(300_000),
    });
    const contentType = response.headers.get("content-type") || "application/octet-stream";
    const raw = await response.text();
    let data: unknown = raw;
    if (contentType.includes("application/json")) {
      try {
        data = redactSensitive(JSON.parse(raw));
      } catch {
        data = raw;
      }
    }
    const result = {
      requestId,
      operationId,
      status: response.status,
      contentType,
      data,
      durationMs: Date.now() - started,
    };
    audit({
      requestId,
      operationId,
      riskLevel,
      approvedBy,
      authorizationId,
      oneTimeApprovalConsumed,
      approvalState,
      status: response.status,
      durationMs: result.durationMs,
    });
    return result;
  } catch (error) {
    const detail = errorDetail(error);
    audit({
      requestId,
      operationId,
      path: pathname,
      method: input.method,
      riskLevel,
      approvedBy,
      authorizationId,
      oneTimeApprovalConsumed,
      approvalState,
      status: error instanceof ControlError ? error.status : 500,
      error: detail,
    });
    if (error instanceof ControlError) throw error;
    throw new Error(detail, { cause: error });
  }
}
