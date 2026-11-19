// Streamable HTTP transport behaviour of the Worker: routing, Origin checks,
// content negotiation, body limits, notifications and batching.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as entry from '../src/index.ts';
import { LATEST_PROTOCOL_VERSION, MAX_BATCH, MAX_BODY_BYTES } from '../src/mcp.ts';
import { makeEnv, mcpRequest, noNetwork, send, withFetch } from './helpers.ts';

const INIT = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
};

test('the entry module exports only the default handler (workerd rejects other exports)', () => {
    assert.deepEqual(Object.keys(entry), ['default']);
});

test('initialize echoes a supported protocol version and advertises tools', async () => {
    const res = await send(mcpRequest(INIT));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'application/json');
    assert.equal(res.headers.get('Mcp-Session-Id'), null, 'stateless: no session is issued');
    const body = (await res.json()) as { result: { protocolVersion: string; capabilities: unknown } };
    assert.equal(body.result.protocolVersion, '2025-06-18');
    assert.deepEqual(body.result.capabilities, { tools: { listChanged: false } });
});

test('initialize answers an unknown protocol version with the latest supported one', async () => {
    const res = await send(mcpRequest({ ...INIT, params: { ...INIT.params, protocolVersion: '1999-01-01' } }));
    const body = (await res.json()) as { result: { protocolVersion: string } };
    assert.equal(body.result.protocolVersion, LATEST_PROTOCOL_VERSION);
});

test('notifications and client responses are accepted with 202 and no body', async () => {
    for (const message of [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } },
        { jsonrpc: '2.0', id: 9, result: {} },
    ]) {
        const res = await send(mcpRequest(message));
        assert.equal(res.status, 202, JSON.stringify(message));
        assert.equal(await res.text(), '');
    }
});

test('GET and DELETE on /mcp answer 405: no server stream, no sessions', async () => {
    for (const method of ['GET', 'DELETE', 'PUT']) {
        const res = await send(mcpRequest(undefined, { method }));
        assert.equal(res.status, 405, method);
        assert.equal(res.headers.get('Allow'), 'POST, OPTIONS');
        assert.equal(res.headers.get('Content-Type'), 'application/json', `${method} must not open an SSE stream`);
    }
});

test('a disallowed browser Origin is refused with 403 before anything runs', async () => {
    await withFetch(noNetwork, async () => {
        const res = await send(mcpRequest(INIT, { headers: { Origin: 'https://evil.example' } }));
        assert.equal(res.status, 403);
        assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
    });
});

test('an allowed Origin gets CORS headers naming that origin', async () => {
    const res = await send(mcpRequest(INIT, { headers: { Origin: 'https://app.sperax.io' } }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://app.sperax.io');
    assert.equal(res.headers.get('Vary'), 'Origin');
    const preflight = await send(mcpRequest(undefined, { method: 'OPTIONS', headers: { Origin: 'https://app.sperax.io' } }));
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('Access-Control-Allow-Headers') ?? '', /Mcp-Protocol-Version/);
});

test('ALLOWED_ORIGINS overrides the allowlist, and * allows any origin', async () => {
    const custom = makeEnv({ ALLOWED_ORIGINS: 'https://a.example, https://b.example' });
    assert.equal((await send(mcpRequest(INIT, { headers: { Origin: 'https://b.example' } }), custom)).status, 200);
    assert.equal((await send(mcpRequest(INIT, { headers: { Origin: 'https://sperax.io' } }), custom)).status, 403);
    const open = makeEnv({ ALLOWED_ORIGINS: '*' });
    assert.equal((await send(mcpRequest(INIT, { headers: { Origin: 'https://any.example' } }), open)).status, 200);
});

test('requests without an Origin header (non-browser clients) are served', async () => {
    const res = await send(mcpRequest(INIT));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
});

test('an unsupported MCP-Protocol-Version header is a 400', async () => {
    const bad = await send(mcpRequest(INIT, { headers: { 'Mcp-Protocol-Version': '2099-01-01' } }));
    assert.equal(bad.status, 400);
    const ok = await send(mcpRequest(INIT, { headers: { 'Mcp-Protocol-Version': '2025-03-26' } }));
    assert.equal(ok.status, 200);
});

test('non-JSON content types are a 415, and an Accept without JSON is a 406', async () => {
    const wrongType = await send(mcpRequest(INIT, { headers: { 'Content-Type': 'text/plain' } }));
    assert.equal(wrongType.status, 415);
    const sseOnly = await send(mcpRequest(INIT, { headers: { Accept: 'text/event-stream' } }));
    assert.equal(sseOnly.status, 406);
    const anyType = await send(mcpRequest(INIT, { headers: { Accept: '*/*' } }));
    assert.equal(anyType.status, 200);
});

test('bodies over the size limit are a 413, declared or streamed', async () => {
    const big = JSON.stringify({ ...INIT, params: { pad: 'x'.repeat(MAX_BODY_BYTES) } });
    assert.equal((await send(mcpRequest(big))).status, 413);
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(big));
            controller.close();
        },
    });
    const chunked = new Request('https://worker.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: stream,
        duplex: 'half',
    } as RequestInit);
    assert.equal((await send(chunked)).status, 413);
});

test('malformed JSON is a JSON-RPC parse error with HTTP 400', async () => {
    const res = await send(mcpRequest('{not json'));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
});

test('invalid JSON-RPC envelopes are rejected', async () => {
    for (const message of [
        { id: 1, method: 'ping' },
        { jsonrpc: '1.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: null, method: 'ping' },
        { jsonrpc: '2.0', id: 1.5, method: 'ping' },
        { jsonrpc: '2.0', id: 1, method: 42 },
        '"ping"', // a JSON string, not an object
    ]) {
        const res = await send(mcpRequest(message));
        const body = (await res.json()) as { error?: { code: number } };
        assert.equal(body.error?.code, -32600, JSON.stringify(message));
    }
});

test('unknown methods are -32601 and non-object params are -32602', async () => {
    const unknown = (await (await send(mcpRequest({ jsonrpc: '2.0', id: 'a', method: 'resources/list' }))).json()) as {
        id: string;
        error: { code: number };
    };
    assert.equal(unknown.id, 'a');
    assert.equal(unknown.error.code, -32601);
    const badParams = (await (await send(mcpRequest({ jsonrpc: '2.0', id: 2, method: 'ping', params: [1] }))).json()) as {
        error: { code: number };
    };
    assert.equal(badParams.error.code, -32602);
});

test('a batch gets one response per request, and notifications only get a 202', async () => {
    const res = await send(
        mcpRequest([
            { jsonrpc: '2.0', id: 1, method: 'ping' },
            { jsonrpc: '2.0', method: 'notifications/initialized' },
            { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        ]),
    );
    const body = (await res.json()) as { id: number }[];
    assert.deepEqual(
        body.map((r) => r.id),
        [1, 2],
    );
    const onlyNotes = await send(mcpRequest([{ jsonrpc: '2.0', method: 'notifications/initialized' }]));
    assert.equal(onlyNotes.status, 202);
    const empty = (await (await send(mcpRequest([]))).json()) as { error: { code: number } };
    assert.equal(empty.error.code, -32600);
    const tooMany = Array.from({ length: MAX_BATCH + 1 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }));
    const capped = (await (await send(mcpRequest(tooMany))).json()) as { error: { code: number; message: string } };
    assert.equal(capped.error.code, -32600);
    assert.match(capped.error.message, /at most 16/);
});

test('every response carries nosniff, and MCP replies are not cacheable', async () => {
    const res = await send(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    const missing = await send(mcpRequest(undefined, { method: 'GET', path: '/nope' }));
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('X-Content-Type-Options'), 'nosniff');
});

test('the discovery manifest is public JSON on GET only', async () => {
    for (const path of ['/', '/.well-known/mcp', '/.well-known/mcp.json']) {
        const res = await send(mcpRequest(undefined, { method: 'GET', path }));
        assert.equal(res.status, 200, path);
        assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
        const body = (await res.json()) as { endpoints: { streamableHttp: string } };
        assert.equal(body.endpoints.streamableHttp, '/mcp');
    }
    assert.equal((await send(mcpRequest({}, { method: 'POST', path: '/' }))).status, 405);
});

test('tools/list returns every tool with a title and explicit read-only annotations', async () => {
    const res = await send(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    const body = (await res.json()) as {
        result: { tools: { name: string; title: string; annotations: Record<string, boolean> }[] };
    };
    assert.equal(body.result.tools.length, 10);
    for (const tool of body.result.tools) {
        assert.ok(tool.title, tool.name);
        assert.equal(tool.annotations.readOnlyHint, true, tool.name);
        assert.equal(tool.annotations.destructiveHint, false, tool.name);
    }
});

test('tools/call rejects an unknown tool or non-object arguments with -32602', async () => {
    await withFetch(noNetwork, async () => {
        for (const params of [{ name: 'buyToken' }, { name: 42 }, { name: 'getTokenDetails', arguments: 'x' }]) {
            const res = await send(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }));
            const body = (await res.json()) as { error: { code: number } };
            assert.equal(body.error.code, -32602, JSON.stringify(params));
        }
    });
});

test('the rate limiter is consulted per client IP and a refusal is a 429', async () => {
    const keys: string[] = [];
    let allow = true;
    const limiter = {
        async limit({ key }: { key: string }) {
            keys.push(key);
            return { success: allow };
        },
    };
    const env = makeEnv({ RATE_LIMITER: limiter });
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const ok = await send(mcpRequest(ping, { headers: { 'CF-Connecting-IP': '203.0.113.7' } }), env);
    assert.equal(ok.status, 200);
    allow = false;
    const limited = await send(mcpRequest(ping, { headers: { 'CF-Connecting-IP': '203.0.113.7' } }), env);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('Retry-After'), '60');
    assert.deepEqual(keys, ['203.0.113.7', '203.0.113.7']);
});
