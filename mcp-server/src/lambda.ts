process.env.DEBUG_LOGS = process.env.DEBUG_LOGS ?? 'true'

if (process.env.DEBUG_LOGS !== 'true') {
  console.log = () => {}
  console.info = () => {}
  console.warn = () => {}
}

import { randomUUID } from 'node:crypto'

import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager'
import { z } from 'zod'
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js'

import { createServer } from './createServer.js'
import {
  META_CLIENT_INFO,
  MODERN_PROTOCOL_VERSIONS,
  isModernRequest,
  modernResult,
  requestMeta,
  validateModernRequest,
} from './modern-protocol.js'
import { MCPServer } from './server.js'
import { DatabaseService } from './services/database.service.js'
import { SERVER_INSTRUCTIONS } from './instructions.js'
import { SERVER_NAME, SERVER_VERSION } from './version.js'

type LambdaEvent = {
  version?: string
  httpMethod?: string
  path?: string
  rawPath?: string
  requestContext?: {
    http?: { method?: string; path?: string }
  }
  headers?: Record<string, string | undefined>
  body?: string | null
  isBase64Encoded?: boolean
}

type LambdaResponse = {
  statusCode: number
  headers: Record<string, string>
  body: string
}

type JsonRpcRequest = {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
}

// Browser origins allowed to drive this server. This is the Streamable
// HTTP transport's DNS-rebinding defence: a disallowed Origin gets HTTP
// 403, on the POST path AND the OPTIONS preflight -- merely withholding
// CORS headers is not the same thing as refusing the request. Requests
// with no Origin header (native MCP clients, curl, Lambda console tests)
// are unaffected and stay allowed.
const ALLOWED_ORIGINS = new Set([
  'https://claude.ai',
  'https://claude.com',
  // MCP Inspector's local dev proxy.
  'http://localhost:6274',
  'http://127.0.0.1:6274',
])

// Access-Control-Allow-Origin is added per-response by applyCorsOrigin --
// it echoes the (allowed) requesting origin instead of '*'.
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'content-type, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name',
  'Access-Control-Expose-Headers': 'x-request-id, mcp-session-id',
}

function applyCorsOrigin(
  response: LambdaResponse,
  origin: string | undefined,
): LambdaResponse {
  if (origin !== undefined) {
    response.headers['Access-Control-Allow-Origin'] = origin
    response.headers['Vary'] = 'Origin'
  }
  return response
}

function originRejection(origin: string): LambdaResponse {
  // Deliberately no CORS headers: the browser must treat this as a
  // cross-origin failure, and the 403 stops non-CORS-enforcing callers too.
  return {
    statusCode: 403,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: `Origin not allowed: ${origin}` },
    }),
  }
}

// Legacy (initialize-based) protocol revisions, newest first. The
// tools/prompts wire format is identical across all four -- each newer
// revision's additions (elicitation, structured-output extras, tasks) are
// optional and unused here -- so supporting a revision means nothing more
// than echoing it back in the initialize negotiation. 2024-11-05 stays in
// the list deliberately: M365 Copilot (GCC) is a first-class consumer and
// its connector still opens with the oldest revision.
//
// 2026-07-28 is NOT in this list on purpose: it has no initialize. Requests
// carrying its per-request _meta are served by the modern path
// (modern-protocol.ts, MODERN_PROTOCOL_VERSIONS); this server is dual-era.
const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]

function isSupportedProtocolVersion(version: string): boolean {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version)
}

// Spec negotiation: echo the client's requested revision when we support
// it; otherwise answer with the latest we do support and let the client
// decide whether to proceed.
function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === 'string' && isSupportedProtocolVersion(requested)) {
    return requested
  }
  return LATEST_PROTOCOL_VERSION
}

let serverPromise: Promise<MCPServer> | null = null

async function loadSecrets(): Promise<void> {
  if (process.env.DATABASE_URL && process.env.CENSUS_API_KEY) return

  const secretArn = process.env.DB_SECRET_ARN
  if (!secretArn) {
    // Local dev: fall through without fetching; caller is expected to have
    // DATABASE_URL and CENSUS_API_KEY set via the shell or .env.
    if (!process.env.DATABASE_URL) {
      throw new Error(
        'DB_SECRET_ARN is not set and no DATABASE_URL fallback is configured',
      )
    }
    return
  }

  const region = process.env.AWS_REGION ?? 'us-west-2'
  const client = new SecretsManagerClient({ region })
  const result = await client.send(
    new GetSecretValueCommand({ SecretId: secretArn }),
  )

  if (!result.SecretString) {
    throw new Error(`Secret ${secretArn} has no SecretString payload`)
  }

  const parsed = JSON.parse(result.SecretString) as {
    username?: string
    password?: string
    host?: string
    port?: number | string
    dbname?: string
    census_api_key?: string
  }

  if (!process.env.DATABASE_URL) {
    if (
      !parsed.username ||
      !parsed.password ||
      !parsed.host ||
      !parsed.dbname
    ) {
      throw new Error(
        `Secret ${secretArn} is missing required keys (username, password, host, dbname)`,
      )
    }

    const port = parsed.port ?? 5432
    process.env.DATABASE_URL = `postgresql://${encodeURIComponent(parsed.username)}:${encodeURIComponent(
      parsed.password,
    )}@${parsed.host}:${port}/${parsed.dbname}`
  }

  if (!process.env.CENSUS_API_KEY && parsed.census_api_key) {
    process.env.CENSUS_API_KEY = parsed.census_api_key
  }
}

async function getServer(): Promise<MCPServer> {
  if (!serverPromise) {
    serverPromise = (async () => {
      await loadSecrets()
      // Touch DatabaseService so pool initializes on cold start, not first query
      DatabaseService.getInstance()
      return createServer()
    })().catch((err) => {
      // Don't memoize a failed cold start: one transient Secrets Manager
      // error would otherwise 500 every request this warm container serves
      // until Lambda recycles it. Clearing lets the next request retry.
      serverPromise = null
      throw err
    })
  }
  return serverPromise
}

function extractMethodAndPath(event: LambdaEvent): {
  method: string
  path: string
} {
  if (event.requestContext?.http) {
    return {
      method: event.requestContext.http.method ?? 'GET',
      path: event.requestContext.http.path ?? event.rawPath ?? '/',
    }
  }
  return {
    method: event.httpMethod ?? 'GET',
    path: event.path ?? event.rawPath ?? '/',
  }
}

function jsonResponse(
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): LambdaResponse {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  }
}

// One JSON line per request, consumed by the mcp-fleet-usage CloudWatch
// dashboard (Logs Insights fields: mcp_session_id, jsonrpc_method,
// jsonrpc_params.name, jsonrpc_params.clientInfo.name). Written straight to
// stdout so it flows even when DEBUG_LOGS is off. Never include tool
// arguments here — they can contain user query content.
function logUsage(
  sessionId: string | undefined,
  method: string,
  params: unknown,
  era: Era,
): void {
  type ClientInfo = { name?: unknown; version?: unknown }
  const { name, clientInfo: initializeClientInfo } = (params ?? {}) as {
    name?: unknown
    clientInfo?: ClientInfo
  }
  // Legacy clients identify themselves once, on initialize; 2026-07-28
  // clients send clientInfo in every request's _meta.
  const clientInfo =
    era === 'modern'
      ? (requestMeta(params)?.[META_CLIENT_INFO] as ClientInfo | undefined)
      : initializeClientInfo

  process.stdout.write(
    `${JSON.stringify({
      mcp_session_id: sessionId,
      mcp_era: era,
      jsonrpc_method: method,
      jsonrpc_params: {
        ...(typeof name === 'string' ? { name } : {}),
        ...(clientInfo
          ? {
              clientInfo: {
                name: clientInfo.name,
                version: clientInfo.version,
              },
            }
          : {}),
      },
    })}\n`,
  )
}

function getHeader(event: LambdaEvent, name: string): string | undefined {
  return Object.entries(event.headers ?? {}).find(
    ([headerName]) => headerName.toLowerCase() === name,
  )?.[1]
}

function getSessionId(
  event: LambdaEvent,
  method: string | undefined,
): string | undefined {
  const fromHeader = getHeader(event, 'mcp-session-id')

  // Streamable HTTP: the server assigns a session id at initialization (via
  // the mcp-session-id response header) and clients echo it on every
  // subsequent request.
  return fromHeader ?? (method === 'initialize' ? randomUUID() : undefined)
}

// Legacy requests only (modern ones are validated by
// validateModernRequest). Since revision 2025-06-18, Streamable HTTP
// clients send an MCP-Protocol-Version header on every post-handshake
// request. Absent means an older client -- the spec says assume
// 2025-03-26, which we support, so pass through untouched. Present but
// unrecognized gets HTTP 400 with JSON-RPC -32600, as the legacy revisions
// specify. (A modern client always sends _meta, so it never lands here; it
// gets 2026-07-28's -32022 from the modern path instead.)
function checkProtocolVersionHeader(
  event: LambdaEvent,
  id: string | number | null | undefined,
): LambdaResponse | null {
  const requested = getHeader(event, 'mcp-protocol-version')
  if (requested === undefined || isSupportedProtocolVersion(requested)) {
    return null
  }
  return errorResponse(
    id ?? null,
    -32600,
    `Unsupported MCP-Protocol-Version: ${requested}. ` +
      `Supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}.`,
    400,
  )
}

function errorResponse(
  id: string | number | null | undefined,
  code: number,
  message: string,
  statusCode = 200,
  data?: Record<string, unknown>,
): LambdaResponse {
  return jsonResponse(statusCode, {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data ? { data } : {}) },
  })
}

// 'legacy' = an initialize-based revision (2024-11-05 .. 2025-11-25);
// 'modern' = 2026-07-28 per-request _meta (see modern-protocol.ts).
type Era = 'legacy' | 'modern'

// Methods each era defines. initialize and ping were removed in
// 2026-07-28; server/discover exists only there.
const LEGACY_ONLY_METHODS = new Set([
  'initialize',
  'ping',
  'notifications/initialized',
])
const MODERN_ONLY_METHODS = new Set(['server/discover'])

// 2026-07-28 Streamable HTTP: an unimplemented method is HTTP 404 with
// -32601 (the JSON-RPC body distinguishes it from a missing endpoint).
// Legacy revisions keep the 200 they always got.
function methodNotFound(
  id: string | number | null | undefined,
  method: string,
  era: Era,
): LambdaResponse {
  return errorResponse(
    id,
    -32601,
    `Method not found: ${method}`,
    era === 'modern' ? 404 : 200,
  )
}

// An accepted notification is 202. 2026-07-28 says "with no body"; legacy
// clients have always received '{}' here, so they keep it.
function accepted(era: Era): LambdaResponse {
  const response = jsonResponse(202, {})
  if (era === 'modern') response.body = ''
  return response
}

async function dispatch(
  server: MCPServer,
  body: JsonRpcRequest,
  era: Era,
): Promise<LambdaResponse> {
  const { id, method, params } = body

  if (!method) {
    return errorResponse(id, -32600, 'Missing method')
  }

  // Notifications (no id) expect no response body
  const isNotification = id === undefined || id === null

  const unknownForEra =
    era === 'modern'
      ? LEGACY_ONLY_METHODS.has(method)
      : MODERN_ONLY_METHODS.has(method)
  if (unknownForEra) {
    return methodNotFound(id, method, era)
  }

  try {
    let result: unknown

    switch (method) {
      case 'server/discover':
        result = {
          supportedVersions: [...MODERN_PROTOCOL_VERSIONS],
          capabilities: { tools: {}, prompts: {} },
          instructions: SERVER_INSTRUCTIONS,
        }
        break

      case 'initialize':
        result = {
          protocolVersion: negotiateProtocolVersion(
            (params as { protocolVersion?: unknown } | undefined)
              ?.protocolVersion,
          ),
          capabilities: { tools: {}, prompts: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        }
        break

      case 'notifications/initialized':
      case 'notifications/cancelled':
        return accepted(era)

      case 'ping':
        result = {}
        break

      case 'tools/list':
        result = server.getTools()
        break

      case 'tools/call':
        result = await server.handleToolCall({
          params: (params ?? {}) as { name: string; arguments?: unknown },
        })
        break

      case 'prompts/list':
        result = server.getPrompts()
        break

      case 'prompts/get':
        result = await server.handleGetPrompt({
          params: (params ?? {}) as { name: string; arguments?: unknown },
        })
        break

      default:
        return methodNotFound(id, method, era)
    }

    if (isNotification) {
      return accepted(era)
    }

    if (era === 'modern') {
      result = modernResult(method, result, {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      })
    }
    return jsonResponse(200, { jsonrpc: '2.0', id, result })
  } catch (err) {
    // Caller mistakes (bad params, unknown tool) are warnings, not server
    // faults: console.warn is suppressed in prod (DEBUG_LOGS=false), so
    // CloudWatch stays quiet enough for real faults to be findable.
    if (err instanceof McpError) {
      console.warn(`Caller error on ${method}: ${err.message}`)
      return errorResponse(id, err.code, err.message)
    }
    if (err instanceof z.ZodError) {
      console.warn(`Invalid params on ${method}: ${err.message}`)
      return errorResponse(id, ErrorCode.InvalidParams, err.message)
    }
    // Genuine faults keep the full error (console.error survives the
    // DEBUG_LOGS suppression).
    console.error(`Internal error on ${method}:`, err)
    const message = err instanceof Error ? err.message : String(err)
    return errorResponse(id, -32603, `Internal error: ${message}`)
  }
}

export async function handler(event: LambdaEvent): Promise<LambdaResponse> {
  const origin = getHeader(event, 'origin')
  if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) {
    return originRejection(origin)
  }
  return applyCorsOrigin(await routeRequest(event), origin)
}

async function routeRequest(event: LambdaEvent): Promise<LambdaResponse> {
  const { method, path } = extractMethodAndPath(event)

  if (method === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' },
      body: '',
    }
  }

  if (method !== 'POST') {
    return errorResponse(null, -32600, `Method not allowed: ${method}`, 405)
  }

  if (path !== '/mcp' && !path.endsWith('/mcp')) {
    return errorResponse(null, -32601, `Not found: ${path}`, 404)
  }

  let rawBody = event.body ?? ''
  if (event.isBase64Encoded && rawBody) {
    rawBody = Buffer.from(rawBody, 'base64').toString('utf8')
  }

  let parsed: JsonRpcRequest
  try {
    parsed = rawBody ? (JSON.parse(rawBody) as JsonRpcRequest) : {}
  } catch {
    return errorResponse(null, -32700, 'Parse error: invalid JSON')
  }
  // Valid JSON that is not an object (null, a number, a string, a batch
  // array) is not a request this server handles. Reject it here: everything
  // below reads properties off `parsed`, and null would throw.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return errorResponse(
      null,
      -32600,
      'Invalid Request: the body must be a single JSON-RPC request object',
    )
  }

  const headerVersion = getHeader(event, 'mcp-protocol-version')
  const era: Era = isModernRequest(headerVersion, parsed.params)
    ? 'modern'
    : 'legacy'

  if (era === 'modern') {
    const rejection = validateModernRequest(
      {
        protocolVersion: headerVersion,
        method: getHeader(event, 'mcp-method'),
        name: getHeader(event, 'mcp-name'),
      },
      parsed.method,
      parsed.params,
    )
    if (rejection) {
      return errorResponse(
        parsed.id ?? null,
        rejection.code,
        rejection.message,
        rejection.status,
        rejection.data,
      )
    }
  } else {
    const versionRejection = checkProtocolVersionHeader(event, parsed.id)
    if (versionRejection) {
      return versionRejection
    }
  }

  // 2026-07-28 has no sessions: never mint or echo mcp-session-id there.
  const sessionId =
    era === 'legacy' ? getSessionId(event, parsed.method) : undefined
  if (parsed.method) {
    logUsage(sessionId, parsed.method, parsed.params, era)
  }

  try {
    const server = await getServer()
    const response = await dispatch(server, parsed, era)
    if (sessionId) {
      response.headers['mcp-session-id'] = sessionId
    }
    return response
  } catch (err) {
    // The cause stays in the logs (console.error survives the DEBUG_LOGS
    // suppression): secret-loading errors name the secret's ARN, and AWS
    // SDK errors the role and account, none of which a caller should see.
    console.error('Initialization failed:', err)
    return errorResponse(
      parsed.id ?? null,
      -32603,
      'Initialization failed: the server could not start. Retry after a short delay.',
      500,
    )
  }
}
