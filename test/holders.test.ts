// getTokenHolders: shares of total supply, owner grouping, vault labelling and
// RPC failure handling, against a stubbed Solana RPC.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decodeBase58 } from '../src/base58.ts';
import { aggregateHolders, formatTokenAmount, percentOf, topWalletShare } from '../src/holders.ts';
import { RPC_URL, jsonResponse, rpc, withFetch } from './helpers.ts';

const MINT = 'FeMbDoX7R1Psc4GEcvJdsbNbZA3bfztcyDCatJVJpump';
// PDAs for MINT (see solana.test.ts for their derivation vectors).
const POOL = '5ByL7MZoLABYnwMPZKPKjf4MGkZ7FeBzrAnos19Pre2z';
const CURVE = '6JPusJUySKktd56HCeQ54kZ4WUNb7fD4GqAQvyDDqMqy';
const WALLET_A = 'B4dBgTrDQa5ay5tK9YeHUKiqMg1KRLB1RZtWqPRWVoP1';
const WALLET_B = 'Cqu4N3SZ9qXh7JHM4h8PoYLqGb8S5k1wCi8ybCqf1qGK';
const TOKEN_ACCOUNTS = [
    '5jeRNm8Rx8CrbhbiyNWE4wStfrtfrVpXU76cK9jovyGd',
    'GipFNVyMfKWRD4A53CYD8eSDqntTv9X9LneaJ6zKjxFT',
    'G9nvrSvawUaQFhNoVCVkcyFicdgrw9ajRymvJvtja4vb',
    'So11111111111111111111111111111111111111112',
];

/** Base64 of a 165-byte SPL token account whose owner field is `owner`. */
function tokenAccountData(owner: string): string {
    const data = new Uint8Array(165);
    data.set(decodeBase58(owner) ?? new Uint8Array(32), 32);
    return Buffer.from(data).toString('base64');
}

type RpcBody = { method: string; params: unknown[] };

function solanaStub(handlers: Record<string, (params: unknown[]) => unknown>) {
    return async (url: URL, init: RequestInit | undefined) => {
        assert.equal(url.href, RPC_URL);
        const body = JSON.parse(String(init?.body)) as RpcBody;
        const handler = handlers[body.method];
        if (!handler) throw new Error(`unexpected RPC ${body.method}`);
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: handler(body.params) });
    };
}

const SUPPLY = 1_000_000_000_000_000n; // 1B tokens, 6 decimals

const happyPath = solanaStub({
    getTokenLargestAccounts: () => ({
        value: [
            { address: TOKEN_ACCOUNTS[0], amount: '170000000000000', decimals: 6 },
            { address: TOKEN_ACCOUNTS[1], amount: '20000000000000', decimals: 6 },
            { address: TOKEN_ACCOUNTS[2], amount: '15000000000000', decimals: 6 },
            { address: TOKEN_ACCOUNTS[3], amount: '10000000000000', decimals: 6 },
        ],
    }),
    getTokenSupply: () => ({ value: { amount: String(SUPPLY), decimals: 6 } }),
    getMultipleAccounts: (params) => {
        assert.deepEqual(params[0], TOKEN_ACCOUNTS);
        return {
            value: [
                { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: [tokenAccountData(POOL), 'base64'] },
                { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: [tokenAccountData(WALLET_A), 'base64'] },
                // WALLET_B owns two accounts; they must be added together.
                { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: [tokenAccountData(WALLET_B), 'base64'] },
                { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: [tokenAccountData(WALLET_B), 'base64'] },
            ],
        };
    },
});

async function holders(args: Record<string, unknown>) {
    const body = (await rpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'getTokenHolders', arguments: args },
    })) as { result: { content: { text: string }[]; isError?: boolean } };
    return body.result;
}

test('percentOf truncates to two decimals with exact bigint arithmetic', () => {
    assert.equal(percentOf(170_000_000_000_000n, SUPPLY), '17.00');
    assert.equal(percentOf(1n, 3n), '33.33');
    assert.equal(percentOf(2n, 3n), '66.66');
    assert.equal(percentOf(SUPPLY, SUPPLY), '100.00');
    assert.equal(percentOf(5n, 0n), '?');
    assert.equal(percentOf(2n ** 64n - 1n, 2n ** 64n), '99.99');
});

test('formatTokenAmount groups thousands and drops the fraction', () => {
    assert.equal(formatTokenAmount(170_027_442_123_456n, 6), '170,027,442');
    assert.equal(formatTokenAmount(999n, 6), '0');
    assert.equal(formatTokenAmount(1_000n, 0), '1,000');
});

test('aggregateHolders groups by owner, labels vaults and sorts descending', () => {
    const rows = aggregateHolders(
        [
            { address: 'a1', owner: 'w1', amount: 5n },
            { address: 'a2', owner: 'vault', amount: 50n },
            { address: 'a3', owner: 'w1', amount: 7n },
            { address: 'a4', owner: null, amount: 9n },
        ],
        new Map([['vault', 'pool']]),
    );
    assert.deepEqual(rows, [
        { holder: 'vault', amount: 50n, label: 'pool' },
        { holder: 'w1', amount: 12n },
        { holder: 'a4', amount: 9n },
    ]);
    assert.equal(topWalletShare(rows, 100n, 5), '21.00', 'vault excluded: 12 + 9');
});

test('getTokenHolders reports shares of total supply, not of the listed accounts', async () => {
    await withFetch(happyPath, async () => {
        const result = await holders({ mint: MINT });
        assert.notEqual(result.isError, true);
        const text = result.content[0]?.text ?? '';
        assert.match(text, new RegExp(`1\\. \`${POOL}\` — 170,000,000 tokens \\(17\\.00% of supply\\) — PumpSwap pool liquidity`));
        // WALLET_B: 15M + 10M across two token accounts.
        assert.match(text, new RegExp(`2\\. \`${WALLET_B}\` — 25,000,000 tokens \\(2\\.50% of supply\\)`));
        assert.match(text, new RegExp(`3\\. \`${WALLET_A}\` — 20,000,000 tokens \\(2\\.00% of supply\\)`));
        // Top wallets exclude the pool: 2.5% + 2.0%. The old code summed shares
        // of the listed accounts, which always approach 100%.
        assert.match(text, /The 5 largest wallets hold 4\.50% of total supply\./);
        assert.doesNotMatch(text, /High concentration/);
    });
});

test('the bonding-curve vault is labelled and excluded from concentration', async () => {
    const stub = solanaStub({
        getTokenLargestAccounts: () => ({
            value: [
                { address: TOKEN_ACCOUNTS[0], amount: '700000000000000', decimals: 6 },
                { address: TOKEN_ACCOUNTS[1], amount: '600000000000000', decimals: 6 },
            ],
        }),
        getTokenSupply: () => ({ value: { amount: String(SUPPLY), decimals: 6 } }),
        getMultipleAccounts: () => ({
            value: [
                { owner: 'x', data: [tokenAccountData(CURVE), 'base64'] },
                { owner: 'x', data: [tokenAccountData(WALLET_A), 'base64'] },
            ],
        }),
    });
    await withFetch(stub, async () => {
        const text = (await holders({ mint: MINT })).content[0]?.text ?? '';
        assert.match(text, /pump\.fun bonding curve \(unsold supply\)/);
        assert.match(text, /High concentration\*\*: the 5 largest wallets hold 60\.00%/);
    });
});

test('limit caps the rows shown', async () => {
    await withFetch(happyPath, async () => {
        const text = (await holders({ mint: MINT, limit: 1 })).content[0]?.text ?? '';
        assert.equal((text.match(/^\d+\. /gm) ?? []).length, 1);
    });
});

test('an RPC failure is a tool error that does not leak the RPC URL', async () => {
    await withFetch(
        () => new Response('busy', { status: 429 }),
        async () => {
            const result = await holders({ mint: MINT });
            assert.equal(result.isError, true);
            const text = result.content[0]?.text ?? '';
            assert.match(text, /rate limit/);
            assert.ok(!text.includes('SECRET-RPC-KEY'));
            assert.ok(!text.includes('rpc.test'));
        },
    );
});

test('a mint with no token accounts says so', async () => {
    const stub = solanaStub({
        getTokenLargestAccounts: () => ({ value: [] }),
        getTokenSupply: () => ({ value: { amount: '0', decimals: 6 } }),
    });
    await withFetch(stub, async () => {
        const text = (await holders({ mint: MINT })).content[0]?.text ?? '';
        assert.match(text, /No holders found/);
    });
});
