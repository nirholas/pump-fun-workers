// Bonding-curve decoding (pump IDL layout) and math, plus getBondingCurve end
// to end against a stubbed Solana RPC. The "live sample" numbers are a real
// mainnet curve read during development, so the expected outputs were checked
// by hand against chain state.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decodeBase58 } from '../src/base58.ts';
import {
    DOCUMENTED_GLOBAL,
    type BondingCurve,
    decodeBondingCurve,
    decodeGlobal,
    decodeMintDecimals,
    formatRatio,
    graduationProgressBps,
    marketCap,
    spotPrice,
} from '../src/curve.ts';
import { PUMP_AMM_PROGRAM_ID, PUMP_PROGRAM_ID } from '../src/solana.ts';
import { jsonResponse, rpc, withFetch } from './helpers.ts';

const MINT = 'FeMbDoX7R1Psc4GEcvJdsbNbZA3bfztcyDCatJVJpump';
const CURVE = '6JPusJUySKktd56HCeQ54kZ4WUNb7fD4GqAQvyDDqMqy';
const POOL = '5ByL7MZoLABYnwMPZKPKjf4MGkZ7FeBzrAnos19Pre2z';
const GLOBAL = '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf';
const CREATOR = 'B4dBgTrDQa5ay5tK9YeHUKiqMg1KRLB1RZtWqPRWVoP1';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// A real curve 1.02 % of the way to graduation.
const LIVE_SAMPLE = {
    virtualTokenReserves: 1_064_859_600_000_000n,
    virtualQuoteReserves: 30_229_300_000n,
    realTokenReserves: 784_959_600_000_000n,
    realQuoteReserves: 229_300_000n,
    tokenTotalSupply: 1_000_000_000_000_000n,
};

interface CurveFields {
    virtualTokenReserves: bigint;
    virtualQuoteReserves: bigint;
    realTokenReserves: bigint;
    realQuoteReserves: bigint;
    tokenTotalSupply: bigint;
    complete?: boolean;
    creator?: string;
    mayhem?: boolean;
    quoteMint?: string;
}

/** Serialize a BondingCurve account per the IDL; `length` truncates like older accounts. */
function curveAccount(fields: CurveFields, length = 166): Uint8Array {
    const data = new Uint8Array(Math.max(length, 115));
    data.set([23, 183, 248, 55, 96, 216, 172, 96], 0);
    const view = new DataView(data.buffer);
    view.setBigUint64(8, fields.virtualTokenReserves, true);
    view.setBigUint64(16, fields.virtualQuoteReserves, true);
    view.setBigUint64(24, fields.realTokenReserves, true);
    view.setBigUint64(32, fields.realQuoteReserves, true);
    view.setBigUint64(40, fields.tokenTotalSupply, true);
    data[48] = fields.complete ? 1 : 0;
    if (fields.creator) data.set(decodeBase58(fields.creator) ?? [], 49);
    data[81] = fields.mayhem ? 1 : 0;
    if (fields.quoteMint) data.set(decodeBase58(fields.quoteMint) ?? [], 83);
    return data.subarray(0, length);
}

function globalAccount(g = DOCUMENTED_GLOBAL): Uint8Array {
    const data = new Uint8Array(1096);
    data.set([167, 232, 232, 177, 200, 108, 114, 127], 0);
    const view = new DataView(data.buffer);
    view.setBigUint64(73, g.initialVirtualTokenReserves, true);
    view.setBigUint64(81, g.initialVirtualQuoteReserves, true);
    view.setBigUint64(89, g.initialRealTokenReserves, true);
    view.setBigUint64(97, g.tokenTotalSupply, true);
    return data;
}

function mintAccount(decimals: number): Uint8Array {
    const data = new Uint8Array(82);
    data[44] = decimals;
    data[45] = 1;
    return data;
}

const asCurve = (fields: CurveFields): BondingCurve => {
    const decoded = decodeBondingCurve(curveAccount(fields));
    assert.ok(decoded);
    return decoded;
};

test('decodeBondingCurve reads every IDL field at its offset', () => {
    const curve = asCurve({ ...LIVE_SAMPLE, creator: CREATOR, mayhem: true, quoteMint: USDC });
    assert.equal(curve.virtualTokenReserves, LIVE_SAMPLE.virtualTokenReserves);
    assert.equal(curve.virtualQuoteReserves, LIVE_SAMPLE.virtualQuoteReserves);
    assert.equal(curve.realTokenReserves, LIVE_SAMPLE.realTokenReserves);
    assert.equal(curve.realQuoteReserves, LIVE_SAMPLE.realQuoteReserves);
    assert.equal(curve.tokenTotalSupply, LIVE_SAMPLE.tokenTotalSupply);
    assert.equal(curve.complete, false);
    assert.equal(curve.creator, CREATOR);
    assert.equal(curve.isMayhemMode, true);
    assert.equal(curve.quoteMint, USDC);
});

test('a default (all-zero) quote_mint means SOL-paired', () => {
    assert.equal(asCurve(LIVE_SAMPLE).quoteMint, null);
});

test('older, shorter accounts decode with the appended fields absent', () => {
    const legacy = decodeBondingCurve(curveAccount({ ...LIVE_SAMPLE, complete: true }, 49));
    assert.ok(legacy);
    assert.equal(legacy.complete, true);
    assert.equal(legacy.creator, null);
    assert.equal(legacy.isMayhemMode, false);
    assert.equal(legacy.quoteMint, null);
    const withCreator = decodeBondingCurve(curveAccount({ ...LIVE_SAMPLE, creator: CREATOR }, 81));
    assert.equal(withCreator?.creator, CREATOR);
    assert.equal(withCreator?.isMayhemMode, false);
});

test('wrong discriminators and truncated data are rejected', () => {
    const data = curveAccount(LIVE_SAMPLE);
    data[0] = 0;
    assert.equal(decodeBondingCurve(data), null);
    assert.equal(decodeBondingCurve(curveAccount(LIVE_SAMPLE).subarray(0, 48)), null);
    assert.equal(decodeGlobal(curveAccount(LIVE_SAMPLE)), null);
});

test('decodeGlobal and decodeMintDecimals read their documented offsets', () => {
    assert.deepEqual(decodeGlobal(globalAccount()), DOCUMENTED_GLOBAL);
    assert.equal(decodeMintDecimals(mintAccount(6)), 6);
    assert.equal(decodeMintDecimals(new Uint8Array(40)), null);
});

test('graduation progress counts tokens sold from the curve, exactly', () => {
    assert.equal(graduationProgressBps(asCurve(LIVE_SAMPLE), DOCUMENTED_GLOBAL), 102n); // 1.02 %
    const fresh = {
        ...LIVE_SAMPLE,
        virtualTokenReserves: DOCUMENTED_GLOBAL.initialVirtualTokenReserves,
        realTokenReserves: DOCUMENTED_GLOBAL.initialRealTokenReserves,
    };
    assert.equal(graduationProgressBps(asCurve(fresh), DOCUMENTED_GLOBAL), 0n);
    const almost = { ...LIVE_SAMPLE, virtualTokenReserves: 279_900_000_000_001n, realTokenReserves: 1n };
    assert.equal(graduationProgressBps(asCurve(almost), DOCUMENTED_GLOBAL), 9_999n);
    assert.equal(graduationProgressBps(asCurve({ ...LIVE_SAMPLE, complete: true }), DOCUMENTED_GLOBAL), 10_000n);
});

test('a curve created with other parameters reports unknown progress, not a guess', () => {
    const custom = { ...LIVE_SAMPLE, virtualTokenReserves: LIVE_SAMPLE.virtualTokenReserves * 2n };
    assert.equal(graduationProgressBps(asCurve(custom), DOCUMENTED_GLOBAL), null);
});

test('spot price and market cap use virtual reserves and the real decimals', () => {
    const curve = asCurve(LIVE_SAMPLE);
    assert.equal(spotPrice(curve, 6, 9, 12), '0.000000028388');
    assert.equal(marketCap(curve, 9, 2), '28.38');
    // Same reserves quoted in a 6-decimal asset: 1000× the units.
    assert.equal(marketCap(curve, 6, 2), '28388.06');
});

test('formatRatio truncates toward zero and handles whole numbers', () => {
    assert.equal(formatRatio(2n, 3n, 4), '0.6666');
    assert.equal(formatRatio(10n, 1n, 0), '10');
    assert.equal(formatRatio(1n, 1_000n, 2), '0.00');
    assert.equal(formatRatio(1n, 0n, 2), '?');
});

// ─── getBondingCurve end to end ─────────────────────────────────────────────

type Account = { owner: string; data: Uint8Array } | null;

function chain(accounts: Record<string, Account>) {
    return async (url: URL, init: RequestInit | undefined) => {
        if (url.hostname === 'pump-api.test') return new Response('challenge', { status: 403 });
        const body = JSON.parse(String(init?.body)) as { method: string; params: [string[]] };
        assert.equal(body.method, 'getMultipleAccounts');
        const value = body.params[0].map((address) => {
            const account = accounts[address] ?? null;
            return account ? { owner: account.owner, data: [Buffer.from(account.data).toString('base64'), 'base64'] } : null;
        });
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value } });
    };
}

async function bondingCurve(mint = MINT) {
    const body = (await rpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'getBondingCurve', arguments: { mint } },
    })) as { result: { content: { text: string }[]; isError?: boolean } };
    return body.result;
}

const base = {
    [GLOBAL]: { owner: PUMP_PROGRAM_ID, data: globalAccount() },
    [MINT]: { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', data: mintAccount(6) },
};

test('an active curve is read on-chain and priced from its reserves', async () => {
    await withFetch(chain({ ...base, [CURVE]: { owner: PUMP_PROGRAM_ID, data: curveAccount(LIVE_SAMPLE) } }), async (calls) => {
        const result = await bondingCurve();
        assert.notEqual(result.isError, true);
        const text = result.content[0]?.text ?? '';
        assert.match(text, /Virtual SOL: 30\.2293/);
        assert.match(text, /Real SOL: 0\.2293/);
        assert.match(text, /Real tokens left on the curve: 784,959,600/);
        assert.match(text, /Spot price: 0\.000000028388 SOL per token/);
        assert.match(text, /Market cap: 28\.38 SOL/);
        assert.match(text, /Graduation progress: 1\.02%/);
        // The old formula (real SOL / 85) would have said 0.27 %.
        assert.doesNotMatch(text, /0\.27%/);
        const rpcCall = calls.find((u) => u.hostname === 'rpc.test');
        assert.ok(rpcCall, 'reads go to SOLANA_RPC_URL');
    });
});

test('a graduated coin names its PumpSwap pool instead of curve numbers', async () => {
    const accounts = {
        ...base,
        [CURVE]: { owner: PUMP_PROGRAM_ID, data: curveAccount({ ...LIVE_SAMPLE, complete: true }) },
        [POOL]: { owner: PUMP_AMM_PROGRAM_ID, data: new Uint8Array(301) },
    };
    await withFetch(chain(accounts), async () => {
        const text = (await bondingCurve()).content[0]?.text ?? '';
        assert.match(text, /has graduated/);
        assert.match(text, new RegExp(`PumpSwap pool \`${POOL}\``));
        assert.doesNotMatch(text, /Raydium AMM/);
    });
});

test('a graduated coin with no PumpSwap pool is described as a legacy Raydium migration', async () => {
    const accounts = { ...base, [CURVE]: { owner: PUMP_PROGRAM_ID, data: curveAccount({ ...LIVE_SAMPLE, complete: true }) } };
    await withFetch(chain(accounts), async () => {
        const text = (await bondingCurve()).content[0]?.text ?? '';
        assert.match(text, /before PumpSwap \(March 2025\) migrated to Raydium/);
    });
});

test('no curve, or a curve address owned by another program, means not a pump.fun token', async () => {
    for (const accounts of [base, { ...base, [CURVE]: { owner: '11111111111111111111111111111111', data: new Uint8Array(0) } }]) {
        await withFetch(chain(accounts), async () => {
            const result = await bondingCurve();
            assert.notEqual(result.isError, true);
            assert.match(result.content[0]?.text ?? '', /has no pump\.fun bonding curve/);
        });
    }
});

test('a non-SOL quote mint is priced in that mint with its own decimals', async () => {
    const accounts = {
        ...base,
        [CURVE]: { owner: PUMP_PROGRAM_ID, data: curveAccount({ ...LIVE_SAMPLE, quoteMint: USDC }) },
        [USDC]: { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: mintAccount(6) },
    };
    await withFetch(chain(accounts), async () => {
        const text = (await bondingCurve()).content[0]?.text ?? '';
        assert.match(text, new RegExp(`Market cap: 28388\\.06 quote \\(mint ${USDC}\\)`));
        assert.doesNotMatch(text, / SOL per token/);
    });
});
