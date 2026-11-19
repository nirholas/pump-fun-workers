// Shared test helpers: an Env stub, a request builder for the Worker, and a
// fetch stub so no test ever reaches the network.

import worker from '../src/index.ts';
import type { Env } from '../src/types.ts';

export const RPC_URL = 'https://rpc.test/?api-key=SECRET-RPC-KEY';
export const PUMP_API = 'https://pump-api.test';

export function makeEnv(overrides: Partial<Env> = {}): Env {
    return { SOLANA_RPC_URL: RPC_URL, PUMP_API_URL: PUMP_API, ...overrides };
}

export function mcpRequest(
    body: unknown,
    { headers = {}, method = 'POST', path = '/mcp' }: { headers?: Record<string, string>; method?: string; path?: string } = {},
): Request {
    const init: RequestInit = {
        method,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    };
    if (method !== 'GET' && method !== 'HEAD' && body !== undefined) {
        init.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    return new Request(`https://worker.test${path}`, init);
}

export async function send(request: Request, env: Env = makeEnv()): Promise<Response> {
    return worker.fetch(request, env);
}

export async function rpc(body: unknown, env: Env = makeEnv()): Promise<unknown> {
    const res = await send(mcpRequest(body), env);
    return res.json();
}

export type FetchHandler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

/** Replace globalThis.fetch for the duration of fn; record every URL requested. */
export async function withFetch<T>(handler: FetchHandler, fn: (calls: URL[]) => Promise<T>): Promise<T> {
    const original = globalThis.fetch;
    const calls: URL[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        calls.push(url);
        return handler(url, init);
    }) as typeof fetch;
    try {
        return await fn(calls);
    } finally {
        globalThis.fetch = original;
    }
}

export const noNetwork: FetchHandler = (url) => {
    throw new Error(`unexpected network call to ${url.href}`);
};

export function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
