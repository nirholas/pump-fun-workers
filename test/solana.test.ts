// PDA derivation and RPC client behaviour. Vectors come from
// @solana/web3.js (findProgramAddressSync / isOnCurve) and the pump.fun docs.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    PUMP_PROGRAM_ID,
    bondingCurveAddress,
    canonicalPoolAddress,
    findProgramAddress,
    isOnCurve,
    readU64,
    rpcCall,
    scrubUrls,
    seed,
    tokenAccountOwner,
} from '../src/solana.ts';
import { RPC_URL, jsonResponse, makeEnv, withFetch } from './helpers.ts';

const hex = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'));

test('isOnCurve matches @solana/web3.js on reference vectors', () => {
    const vectors: [string, boolean][] = [
        ['0270da4daac514f30bece5788a87ad7b800f59476d0d7e6f70d4b61fbc4f5e9e', true],
        ['3bfc269594ef649228e9a74bab00f042efc91d5acc6fbee31a382e80d42388fe', true],
        ['fb04dcb6970e4c3d1873de51fd5a50d7bb46b3383113602665c350ec40b5f990', false],
        ['e0d2747b9ab7abb6eb65e0373fa1b428a28bd6d8a2380106dcc080f58005ee14', false],
        ['8e38a1ea5c681c8e9a08f1af465f1f07d33d931de8f71af45ecbe957751c9a86', true],
        ['ee8616502dd081f3f250cdef1b5f1c40a7be6b5eedd5936f26dccb2c5e312131', true],
        ['3e8286044388886ee0875bb280f40fc655f55c2016794d6eee8a6012f9555f29', true],
        ['22a706ae67234e9fce89f07dead8e03e2c9d2e3a3eafa30c86fae1508074a672', true],
        ['147e82faca64a021f4af180c2acbeaa8be6a43478105110702869e353cda8c46', false],
        ['45e56db55964c2ea7d66590766543379f642ce975df6db1a730e5d88558ea6fa', false],
        ['ce9ad9e64710577437be7e6c3a5aba1737bd69d314cdabcd078e5356c64daf81', false],
        ['0eee3a0bb608847ca1ac05a7689e07f625d04045c0146025136a545ec9ccbc09', true],
    ];
    for (const [h, expected] of vectors) assert.equal(isOnCurve(hex(h)), expected, h);
});

test('the pump Global PDA matches the documented address', async () => {
    assert.equal(
        await findProgramAddress([seed.text('global')], PUMP_PROGRAM_ID),
        '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf',
    );
});

test('bonding-curve and canonical PumpSwap pool PDAs match @solana/web3.js', async () => {
    const vectors = [
        {
            mint: 'FeMbDoX7R1Psc4GEcvJdsbNbZA3bfztcyDCatJVJpump',
            curve: '6JPusJUySKktd56HCeQ54kZ4WUNb7fD4GqAQvyDDqMqy', // bump 252: exercises the retry loop
            pool: '5ByL7MZoLABYnwMPZKPKjf4MGkZ7FeBzrAnos19Pre2z',
        },
        {
            mint: 'So11111111111111111111111111111111111111112',
            curve: '6PiyjiAPkp2KdZtqkyQYzVsD1Prv7t8v4TaYd8ip4YFd',
            pool: '4wEs2BnHGeLWeXgXcQZFEUxgLay8jwE4rwjmi1xURmU7',
        },
        {
            mint: '11111111111111111111111111111111',
            curve: 'XqFtuyf1VXT4MtnWYFf3DtHmP6jDhgmWf3yitGgZWsM',
            pool: 'H7ZnJwb8eTLYTtHRh9HM3jX4Y8YKLEU99FM2w9DLi9sD',
        },
    ];
    for (const { mint, curve, pool } of vectors) {
        assert.equal(await bondingCurveAddress(mint), curve, `curve for ${mint}`);
        assert.equal(await canonicalPoolAddress(mint), pool, `pool for ${mint}`);
    }
});

test('readU64 is little-endian and exact above 2^53', () => {
    const data = new Uint8Array(16);
    new DataView(data.buffer).setBigUint64(4, 1_073_000_000_000_000n * 10n, true);
    assert.equal(readU64(data, 4), 10_730_000_000_000_000n);
    data.fill(0xff, 8, 16);
    assert.equal(readU64(data, 8), 2n ** 64n - 1n);
});

test('tokenAccountOwner reads bytes 32..64', () => {
    const data = new Uint8Array(165);
    assert.equal(tokenAccountOwner(data), '11111111111111111111111111111111');
    assert.equal(tokenAccountOwner(new Uint8Array(40)), null);
});

test('scrubUrls keeps only origins', () => {
    assert.equal(
        scrubUrls('failed @ https://mainnet.helius-rpc.com/?api-key=abc and https://x.example/v1/KEY/rpc.'),
        'failed @ https://mainnet.helius-rpc.com and https://x.example',
    );
});

test('RPC failures never reveal SOLANA_RPC_URL or its key', async () => {
    const env = makeEnv();
    const cases: [() => Response, RegExp][] = [
        [() => new Response('slow down', { status: 429 }), /rate limit/],
        [() => new Response('bad', { status: 500 }), /HTTP 500/],
        [() => new Response('<html>', { status: 200 }), /non-JSON/],
        [() => jsonResponse({ jsonrpc: '2.0', id: 1, error: { message: `boom at ${RPC_URL}` } }), /boom at https:\/\/rpc\.test$/],
    ];
    for (const [respond, pattern] of cases) {
        await withFetch(respond, async () => {
            await assert.rejects(rpcCall(env, 'getHealth', []), (err: Error) => {
                assert.match(err.message, pattern);
                assert.ok(!err.message.includes('SECRET-RPC-KEY'), err.message);
                return true;
            });
        });
    }
    await withFetch(
        () => {
            throw new TypeError(`connect ECONNREFUSED ${RPC_URL}`);
        },
        async () => {
            await assert.rejects(rpcCall(env, 'getHealth', []), (err: Error) => {
                assert.equal(err.message, 'Solana RPC unreachable');
                return true;
            });
        },
    );
});
