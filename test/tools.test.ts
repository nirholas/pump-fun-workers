// Tool argument validation and the pump.fun API client. Every upstream call is
// stubbed; a test that would reach the network fails instead.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { addressBytes, decodeBase58, encodeBase58 } from '../src/base58.ts';
import { TOOLS } from '../src/tools.ts';
import { PUMP_API, jsonResponse, noNetwork, rpc, withFetch } from './helpers.ts';

const MINT = 'FeMbDoX7R1Psc4GEcvJdsbNbZA3bfztcyDCatJVJpump';
const WALLET = '5jeRNm8Rx8CrbhbiyNWE4wStfrtfrVpXU76cK9jovyGd';

type ToolResult = { result: { content: { text: string }[]; isError?: boolean } };

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult['result']> {
    const body = (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })) as ToolResult;
    return body.result;
}

const token = (overrides: Record<string, unknown> = {}) => ({
    mint: MINT,
    name: 'three.ws',
    symbol: 'three',
    description: '',
    creator: WALLET,
    created_timestamp: 1_760_000_000_000,
    complete: false,
    usd_market_cap: 12_345,
    ...overrides,
});

test('base58 round-trips and addressBytes accepts exactly 32-byte keys', () => {
    assert.equal(encodeBase58(new Uint8Array(32)), '11111111111111111111111111111111');
    assert.deepEqual(decodeBase58('11111111111111111111111111111111'), new Uint8Array(32));
    const wsol = 'So11111111111111111111111111111111111111112';
    assert.equal(encodeBase58(addressBytes(wsol) ?? new Uint8Array()), wsol);
    for (const bad of ['', 'notamint', `${MINT}0`, '../../admin', 42, null, 'O'.repeat(44)]) {
        assert.equal(addressBytes(bad), null, String(bad));
    }
});

test('every tool schema is an object schema with bounded integers and patterned addresses', () => {
    for (const tool of TOOLS) {
        assert.equal(tool.inputSchema.type, 'object', tool.name);
        for (const [key, schema] of Object.entries(tool.inputSchema.properties)) {
            const s = schema as Record<string, unknown>;
            if (s.type === 'integer') {
                assert.equal(typeof s.minimum, 'number', `${tool.name}.${key} minimum`);
                assert.equal(typeof s.maximum, 'number', `${tool.name}.${key} maximum`);
            }
            if (key === 'mint' || key === 'address') assert.ok(s.pattern, `${tool.name}.${key} pattern`);
            assert.notEqual(s.type, 'number', `${tool.name}.${key}: counts are integers`);
        }
        for (const field of tool.inputSchema.required ?? []) {
            assert.ok(field in tool.inputSchema.properties, `${tool.name}: required ${field} undeclared`);
        }
    }
});

test('invalid arguments are a tool error, and nothing reaches an upstream API', async () => {
    const cases: [string, Record<string, unknown>, RegExp][] = [
        ['getTokenDetails', {}, /mint is required/],
        ['getTokenDetails', { mint: 'notamint' }, /mint must be a base58 Solana address/],
        ['getTokenDetails', { mint: '../../admin?x=1' }, /base58 Solana address/],
        ['getBondingCurve', { mint: 123 }, /base58 Solana address/],
        ['getTokenTrades', { mint: MINT, limit: 0 }, /limit must be an integer from 1 to 100/],
        ['getTokenTrades', { mint: MINT, limit: 101 }, /limit must be an integer from 1 to 100/],
        ['getTokenTrades', { mint: MINT, limit: '5' }, /limit must be an integer/],
        ['getTokenTrades', { mint: MINT, offset: -1 }, /offset must be an integer from 0/],
        ['getTrendingTokens', { limit: 2.5 }, /limit must be an integer/],
        ['getTrendingTokens', { includeNsfw: 'yes' }, /includeNsfw must be a boolean/],
        ['searchTokens', {}, /query must be a non-empty string/],
        ['searchTokens', { query: '   ' }, /query must be a non-empty string/],
        ['searchTokens', { query: 'x'.repeat(101) }, /at most 100 characters/],
        ['searchTokens', { query: 'pepe', sort: 'volume' }, /sort must be one of/],
        ['searchTokens', { query: 'pepe', order: 'DESC' }, /order must be one of/],
        ['getCreatorProfile', { address: 'nope' }, /address must be a base58 Solana address/],
        ['getTokenHolders', { mint: MINT, limit: 100 }, /limit must be an integer from 1 to 20/],
    ];
    await withFetch(noNetwork, async (calls) => {
        for (const [name, args, pattern] of cases) {
            const result = await call(name, args);
            assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
            assert.match(result.content[0]?.text ?? '', pattern, `${name} ${JSON.stringify(args)}`);
        }
        assert.deepEqual(calls, []);
    });
});

test('API paths are built from encoded segments and validated query values', async () => {
    await withFetch(
        (url) => (url.pathname.endsWith('/trades') ? jsonResponse([]) : jsonResponse(token())),
        async (calls) => {
            await call('getTokenDetails', { mint: MINT });
            await call('getTokenTrades', { mint: MINT, limit: 7, offset: 14 });
            assert.equal(calls[0]?.href, `${PUMP_API}/coins/${MINT}`);
            assert.equal(calls[1]?.pathname, `/coins/${MINT}/trades`);
            assert.equal(calls[1]?.searchParams.get('limit'), '7');
            assert.equal(calls[1]?.searchParams.get('offset'), '14');
        },
    );
});

test('a non-JSON API answer (bot challenge page) is reported plainly', async () => {
    await withFetch(
        () => new Response('<!DOCTYPE html><title>Just a moment...</title>', { status: 200 }),
        async () => {
            const result = await call('getTokenDetails', { mint: MINT });
            assert.equal(result.isError, true);
            assert.match(result.content[0]?.text ?? '', /non-JSON response/);
        },
    );
});

test('an API error object where a list is expected is an error, not a crash', async () => {
    await withFetch(
        () => jsonResponse({ message: 'rate limited' }),
        async () => {
            const result = await call('getTrendingTokens', {});
            assert.equal(result.isError, true);
            assert.match(result.content[0]?.text ?? '', /unexpected response/);
        },
    );
});

test('HTTP failures map to clear messages', async () => {
    for (const [status, pattern] of [
        [404, /no record of that token/],
        [503, /HTTP 503/],
    ] as const) {
        await withFetch(
            () => new Response('{}', { status }),
            async () => {
                const result = await call('getTokenDetails', { mint: MINT });
                assert.equal(result.isError, true);
                assert.match(result.content[0]?.text ?? '', pattern);
            },
        );
    }
});

test('getGraduatedTokens scans the top 50 and then applies limit', async () => {
    const list = Array.from({ length: 50 }, (_, i) => token({ mint: `${MINT.slice(0, -2)}${i}`, complete: i % 2 === 0 }));
    await withFetch(
        () => jsonResponse(list),
        async (calls) => {
            const result = await call('getGraduatedTokens', { limit: 3 });
            assert.equal(calls[0]?.searchParams.get('limit'), '50');
            const text = result.content[0]?.text ?? '';
            assert.equal((text.match(/^\d+\. /gm) ?? []).length, 3);
        },
    );
});

test('searchTokens tries a mint lookup first, then falls back to text search', async () => {
    await withFetch(
        (url) => (url.pathname === `/coins/${MINT}` ? new Response('{}', { status: 404 }) : jsonResponse([token()])),
        async (calls) => {
            const result = await call('searchTokens', { query: MINT });
            assert.notEqual(result.isError, true);
            assert.equal(calls.length, 2);
            assert.equal(calls[1]?.searchParams.get('searchTerm'), MINT);
        },
    );
});

test('getKingOfTheHill reports exact token-based progress from API reserves', async () => {
    const list = [
        token({ complete: true }),
        token({
            mint: WALLET,
            complete: false,
            virtual_token_reserves: 1_064_859_600_000_000,
            real_token_reserves: 784_959_600_000_000,
            real_sol_reserves: 229_300_000,
        }),
    ];
    await withFetch(
        () => jsonResponse(list),
        async () => {
            const text = (await call('getKingOfTheHill', {})).content[0]?.text ?? '';
            assert.match(text, new RegExp(`Mint: \`${WALLET}\``));
            assert.match(text, /Real SOL Reserves: 0\.2293 SOL/);
            assert.match(text, /Graduation Progress: 1\.02%/);
        },
    );
});
