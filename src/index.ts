/**
 * Pump.fun MCP Server — Cloudflare Worker
 *
 * Serves the MCP Streamable HTTP transport at /mcp for AI agents to read
 * pump.fun data on Solana: token search, bonding curve state, trade history,
 * holders, graduation status and trending tokens.
 *
 * All tools are READ-ONLY. Nothing here signs or sends a transaction, and the
 * Worker holds no keys.
 *
 * Stateless transport: POST /mcp carries one JSON-RPC message (or a batch) and
 * is answered with JSON. There are no sessions and no server-initiated
 * messages, so GET and DELETE on /mcp answer 405, as the spec allows.
 */

import { ErrorCode, MAX_BODY_BYTES, SERVER_INFO, SUPPORTED_PROTOCOL_VERSIONS, handleBody, jsonRpcError } from './mcp.ts';
import type { Env } from './types.ts';

// This is the Worker entry module: workerd treats every named export as an
// entrypoint, so it must export nothing but the default handler.

/** Browser origins allowed to call /mcp when ALLOWED_ORIGINS is unset. */
const DEFAULT_ALLOWED_ORIGINS = ['https://sperax.io', 'https://app.sperax.io', 'https://chat-preview.lobehub.com'];

const SECURITY_HEADERS: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
};

function allowedOrigins(env: Env): Set<string> | '*' {
    const configured = env.ALLOWED_ORIGINS?.trim();
    if (!configured) return new Set(DEFAULT_ALLOWED_ORIGINS);
    if (configured === '*') return '*';
    return new Set(configured.split(',').map((o) => o.trim()).filter(Boolean));
}

/**
 * Origin check required by the Streamable HTTP spec (DNS-rebinding defence).
 * Requests without an Origin header (non-browser clients) are allowed.
 */
function originAllowed(origin: string | null, env: Env): boolean {
    if (origin === null) return true;
    const allowed = allowedOrigins(env);
    return allowed === '*' || allowed.has(origin);
}

function corsHeaders(origin: string | null): Record<string, string> {
    if (origin === null) return {};
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin',
    };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json', ...headers },
    });
}

function empty(status: number, headers: Record<string, string> = {}): Response {
    return new Response(null, { status, headers: { ...SECURITY_HEADERS, ...headers } });
}

/** Read the body as text, or null when it is larger than MAX_BODY_BYTES. */
async function readBody(request: Request): Promise<string | null> {
    const declared = Number(request.headers.get('Content-Length'));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
    if (!request.body) return '';
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) {
            await reader.cancel();
            return null;
        }
        chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
}

/** True when the Accept header (if any) admits an application/json response. */
function acceptsJson(accept: string | null): boolean {
    if (!accept) return true;
    return accept
        .split(',')
        .map((part) => part.split(';')[0]?.trim().toLowerCase())
        .some((type) => type === 'application/json' || type === 'application/*' || type === '*/*');
}

/** Seconds a rate-limited client is told to wait; matches the limiter period. */
const RATE_LIMIT_RETRY_AFTER = '60';

async function rateLimited(request: Request, env: Env): Promise<boolean> {
    if (!env.RATE_LIMITER) return false;
    // CF-Connecting-IP is set by Cloudflare's edge and cannot be forged by the client.
    const key = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    const { success } = await env.RATE_LIMITER.limit({ key });
    return !success;
}

async function handleMcpPost(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
    if (await rateLimited(request, env)) {
        return json(429, jsonRpcError(null, ErrorCode.InvalidRequest, 'Rate limit exceeded'), {
            ...cors,
            'Retry-After': RATE_LIMIT_RETRY_AFTER,
        });
    }
    const version = request.headers.get('Mcp-Protocol-Version');
    if (version !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
        return json(
            400,
            jsonRpcError(null, ErrorCode.InvalidRequest, `Unsupported MCP-Protocol-Version: ${version.slice(0, 32)}`),
            cors,
        );
    }
    const contentType = request.headers.get('Content-Type') ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
        return json(415, jsonRpcError(null, ErrorCode.InvalidRequest, 'Content-Type must be application/json'), cors);
    }
    if (!acceptsJson(request.headers.get('Accept'))) {
        return json(406, jsonRpcError(null, ErrorCode.InvalidRequest, 'This server responds with application/json'), cors);
    }
    const text = await readBody(request);
    if (text === null) {
        return json(413, jsonRpcError(null, ErrorCode.InvalidRequest, `Body exceeds ${MAX_BODY_BYTES} bytes`), cors);
    }
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        return json(400, jsonRpcError(null, ErrorCode.ParseError, 'Parse error'), cors);
    }
    const reply = await handleBody(body, env);
    // Only notifications and responses: accepted, nothing to return.
    if (reply === null) return empty(202, cors);
    return json(200, reply, { ...cors, 'Cache-Control': 'no-store' });
}

/** Discovery manifest at GET / and /.well-known/mcp(.json). Public metadata. */
function handleDiscovery(): Response {
    return json(
        200,
        {
            name: SERVER_INFO.name,
            version: SERVER_INFO.version,
            description:
                'Pump.fun MCP Server — read-only Solana token launchpad data: search tokens, bonding curves, trade history, holders, trending, graduation status.',
            protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
            endpoints: { streamableHttp: '/mcp' },
        },
        { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' },
    );
}

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const { pathname } = new URL(request.url);

        if (pathname === '/' || pathname === '/.well-known/mcp.json' || pathname === '/.well-known/mcp') {
            if (request.method === 'GET' || request.method === 'HEAD') return handleDiscovery();
            if (request.method === 'OPTIONS') {
                return empty(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET' });
            }
            return json(405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, OPTIONS' });
        }

        if (pathname !== '/mcp') return json(404, { error: 'Not found' });

        const origin = request.headers.get('Origin');
        if (!originAllowed(origin, env)) return json(403, { error: 'Origin not allowed' });
        const cors = corsHeaders(origin);

        switch (request.method) {
            case 'OPTIONS':
                return empty(204, cors);
            case 'POST':
                return handleMcpPost(request, env, cors);
            default:
                // No server-to-client stream (GET) and no sessions to end (DELETE).
                return json(405, { error: 'Method not allowed' }, { ...cors, Allow: 'POST, OPTIONS' });
        }
    },
} satisfies ExportedHandler<Env>;
