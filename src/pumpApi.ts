/**
 * Client for pump.fun's public frontend API (PUMP_API_URL). Every response is
 * checked for shape before use: the API sits behind a bot challenge that can
 * answer 200 with an HTML page, and error bodies are JSON objects, not lists.
 */

import type { Env, PumpToken, PumpTrade } from './types.ts';

const TIMEOUT_MS = 10_000;

export class UpstreamError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UpstreamError';
    }
}

/**
 * GET a pump.fun API path. `segments` are percent-encoded one by one, so a
 * value can never add path components or a query string of its own.
 */
async function pumpGet(env: Env, segments: string[], params: Record<string, string> = {}): Promise<unknown> {
    const base = env.PUMP_API_URL.replace(/\/+$/, '');
    const url = new URL(`${base}/${segments.map(encodeURIComponent).join('/')}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let res: Response;
    try {
        res = await fetch(url.toString(), {
            headers: { Accept: 'application/json', 'User-Agent': 'pump-fun-mcp/1.0' },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (err) {
        const timedOut = err instanceof Error && err.name === 'TimeoutError';
        throw new UpstreamError(timedOut ? 'pump.fun API did not answer within 10 s' : 'pump.fun API unreachable');
    }
    if (res.status === 404) throw new UpstreamError('pump.fun has no record of that token or wallet');
    if (!res.ok) throw new UpstreamError(`pump.fun API error: HTTP ${res.status}`);
    try {
        return await res.json();
    } catch {
        throw new UpstreamError('pump.fun API returned a non-JSON response (likely a bot challenge)');
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isToken(value: unknown): value is PumpToken {
    return isRecord(value) && typeof value.mint === 'string';
}

function isTrade(value: unknown): value is PumpTrade {
    return isRecord(value) && typeof value.signature === 'string';
}

function tokenList(value: unknown): PumpToken[] {
    if (!Array.isArray(value)) throw new UpstreamError('pump.fun API returned an unexpected response');
    return value.filter(isToken);
}

export async function getCoin(env: Env, mint: string): Promise<PumpToken> {
    const value = await pumpGet(env, ['coins', mint]);
    if (!isToken(value)) throw new UpstreamError('pump.fun has no record of that token');
    return value;
}

export async function listCoins(env: Env, params: Record<string, string>): Promise<PumpToken[]> {
    return tokenList(await pumpGet(env, ['coins'], params));
}

export async function listCreatorCoins(env: Env, creator: string, limit: number): Promise<PumpToken[]> {
    return tokenList(await pumpGet(env, ['coins', 'user', creator], { limit: String(limit) }));
}

export async function listTrades(env: Env, mint: string, limit: number, offset: number): Promise<PumpTrade[]> {
    const value = await pumpGet(env, ['coins', mint, 'trades'], { limit: String(limit), offset: String(offset) });
    if (!Array.isArray(value)) throw new UpstreamError('pump.fun API returned an unexpected response');
    return value.filter(isTrade);
}
