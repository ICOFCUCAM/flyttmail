// Loads an OpenAPI 3.1 contract and drives contract tests from it (WP 0.9).
//
// Everything here is generated from the contract documents in ../openapi: the operation list, the request
// validators, the example responses and the mock server. Changing a contract changes the tests.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';

// ajv-formats ships CommonJS; under Node's ESM loader the callable is the default export.
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = Record<string, any>;

export const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
export type Method = (typeof HTTP_METHODS)[number];

export const CONTRACTS = {
  resend: fileURLToPath(new URL('../openapi/resend-v1.yaml', import.meta.url)),
  native: fileURLToPath(new URL('../openapi/flyttmail-v1.yaml', import.meta.url)),
} as const;

export interface Operation {
  id: string;
  method: Method;
  path: string;
  op: Obj;
  /** Matches a concrete request path (without the server prefix) to this operation. */
  pattern: RegExp;
}

export interface Contract {
  file: string;
  /** The document after validation, with every $ref resolved. */
  api: Obj;
  /** The server URL's path, e.g. `/api/resend/v1`. */
  basePath: string;
  operations: Operation[];
  ajv: Ajv2020;
  validator(schema: Obj): ValidateFunction;
}

export async function loadContract(file: string): Promise<Contract> {
  // validate() checks the document against the OpenAPI 3.1 schema and resolves all $refs.
  const api = (await SwaggerParser.validate(file)) as Obj;
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: true });
  addFormats(ajv);
  const cache = new Map<Obj, ValidateFunction>();
  const operations: Operation[] = [];
  for (const [path, item] of Object.entries<Obj>(api.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!op) continue;
      // Path-level parameters apply to every operation under the path.
      const params = [...(item.parameters ?? []), ...(op.parameters ?? [])];
      const source = path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '([^/]+)');
      operations.push({ id: op.operationId, method, path, op: { ...op, parameters: params }, pattern: new RegExp(`^${source}$`) });
    }
  }
  // Literal paths win over templated ones (`/emails/batch` before `/emails/{id}`).
  operations.sort((a, b) => templateCount(a.path) - templateCount(b.path));
  return {
    file,
    api,
    basePath: new URL(api.servers[0].url).pathname.replace(/\/$/, ''),
    operations,
    ajv,
    validator(schema: Obj) {
      let fn = cache.get(schema);
      if (!fn) {
        fn = ajv.compile(schema);
        cache.set(schema, fn);
      }
      return fn;
    },
  };
}

function templateCount(path: string): number {
  return (path.match(/\{/g) ?? []).length;
}

export function jsonContent(holder: Obj | undefined): Obj | undefined {
  return holder?.content?.['application/json'];
}

/** The lowest 2xx response of an operation, with its status code. */
export function successResponse(op: Obj): { status: number; response: Obj } {
  const code = Object.keys(op.responses)
    .filter((c) => /^2\d\d$/.test(c))
    .sort()[0];
  if (!code) throw new Error(`${op.operationId} has no 2xx response`);
  return { status: Number(code), response: op.responses[code] };
}

/** Every (schema, example) pair in a contract, with a readable label: request bodies, responses, webhooks. */
export function examples(contract: Contract): { label: string; schema: Obj; example: unknown }[] {
  const out: { label: string; schema: Obj; example: unknown }[] = [];
  const visit = (label: string, op: Obj) => {
    const req = jsonContent(op.requestBody);
    if (req) out.push({ label: `${label} request`, schema: req.schema, example: req.example });
    for (const [code, res] of Object.entries<Obj>(op.responses ?? {})) {
      const body = jsonContent(res);
      if (body) out.push({ label: `${label} ${code}`, schema: body.schema, example: body.example });
    }
  };
  for (const o of contract.operations) visit(o.id, o.op);
  for (const [name, item] of Object.entries<Obj>(contract.api.webhooks ?? {})) visit(`webhook ${name}`, item.post);
  return out;
}

export function formatErrors(fn: ValidateFunction): string {
  return (fn.errors ?? []).map((e) => `${e.instancePath || '(root)'} ${e.message}`).join('; ');
}

// ---------------------------------------------------------------------------------------------------------------
// Mock server
// ---------------------------------------------------------------------------------------------------------------

export interface RecordedRequest {
  operationId: string;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage['headers'];
  body: unknown;
  /** Contract violations found in the request. Empty when the request conforms. */
  violations: string[];
}

export interface MockServer {
  url: string;
  requests: RecordedRequest[];
  /** The next matching request gets this status and body instead of the operation's 2xx example. */
  failNext(status: number): void;
  close(): Promise<void>;
}

/**
 * Serves a contract from its examples. Every request is checked against the contract: path, method, required
 * headers, query parameters and body schema. A conforming request gets the operation's 2xx example; a violating
 * one gets 400 with the violations, and is recorded so a test can fail with a precise message.
 */
export async function startMockServer(contract: Contract): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  let forced: number | null = null;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://mock');
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': `req_mock_${requests.length}` });
      res.end(JSON.stringify(body));
    };
    if (!url.pathname.startsWith(contract.basePath)) return send(404, { violation: `outside ${contract.basePath}` });
    const path = url.pathname.slice(contract.basePath.length) || '/';
    const method = (req.method ?? 'GET').toLowerCase();
    const match = contract.operations.find((o) => o.method === method && o.pattern.test(path));
    const record: RecordedRequest = {
      operationId: match?.id ?? '(none)',
      method,
      path,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body: undefined,
      violations: [],
    };
    requests.push(record);
    if (!match) {
      record.violations.push(`no operation for ${method.toUpperCase()} ${path}`);
      return send(404, { violations: record.violations });
    }
    record.violations.push(...checkRequest(contract, match, path, url.searchParams, req.headers, raw, record));
    if (record.violations.length) return send(400, { violations: record.violations });
    if (forced !== null) {
      const status = forced;
      forced = null;
      const errorBody = jsonContent(match.op.responses[String(status)]);
      if (!errorBody) throw new Error(`${match.id} documents no ${status} response`);
      return send(status, errorBody.example);
    }
    const { status, response } = successResponse(match.op);
    send(status, jsonContent(response)?.example ?? {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}${contract.basePath}`,
    requests,
    failNext(status: number) {
      forced = status;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function checkRequest(
  contract: Contract,
  operation: Operation,
  path: string,
  query: URLSearchParams,
  headers: IncomingMessage['headers'],
  raw: string,
  record: RecordedRequest,
): string[] {
  const out: string[] = [];
  const { op } = operation;
  const security = op.security ?? contract.api.security ?? [];
  if (security.length && !/^Bearer \S+$/.test(String(headers.authorization ?? ''))) out.push('missing Bearer authorization');

  const pathValues = path.match(operation.pattern)!.slice(1);
  const pathNames = [...operation.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  const known = new Set<string>();
  for (const p of op.parameters as Obj[]) {
    let value: unknown;
    if (p.in === 'path') value = decodeURIComponent(pathValues[pathNames.indexOf(p.name)]);
    else if (p.in === 'query') {
      known.add(p.name);
      value = query.get(p.name) ?? undefined;
    } else if (p.in === 'header') value = headers[p.name.toLowerCase()];
    else continue;
    if (value === undefined) {
      if (p.required) out.push(`missing ${p.in} parameter ${p.name}`);
      continue;
    }
    if (p.schema?.type === 'integer') value = Number(value);
    const fn = contract.validator(p.schema);
    if (!fn(value)) out.push(`${p.in} parameter ${p.name}: ${formatErrors(fn)}`);
  }
  for (const name of query.keys()) if (!known.has(name)) out.push(`undocumented query parameter ${name}`);

  const body = jsonContent(op.requestBody);
  if (!body) {
    if (raw.length) out.push('body sent to an operation that takes none');
    return out;
  }
  if (!raw.length) {
    if (op.requestBody.required) out.push('missing required body');
    return out;
  }
  try {
    record.body = JSON.parse(raw);
  } catch {
    out.push('body is not JSON');
    return out;
  }
  const fn = contract.validator(body.schema);
  if (!fn(record.body)) out.push(`body: ${formatErrors(fn)}`);
  return out;
}
