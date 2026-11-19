/**
 * Minimal Solana primitives for read-only use: program-derived addresses and
 * a JSON-RPC client. No dependency on @solana/web3.js (which would add
 * hundreds of KiB to the Worker bundle for these few functions).
 */

import { addressBytes, encodeBase58 } from './base58.ts';
import { UpstreamError } from './pumpApi.ts';
import type { Env } from './types.ts';

export const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const PUMP_AMM_PROGRAM_ID = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

const RPC_TIMEOUT_MS = 10_000;

// ─── Program-derived addresses ──────────────────────────────────────────────

// Ed25519 field prime and curve constant d = -121665/121666 mod p.
const P = 2n ** 255n - 19n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

function mod(a: bigint): bigint {
    const r = a % P;
    return r >= 0n ? r : r + P;
}

function pow(base: bigint, exp: bigint): bigint {
    let result = 1n;
    let b = mod(base);
    let e = exp;
    while (e > 0n) {
        if (e & 1n) result = mod(result * b);
        b = mod(b * b);
        e >>= 1n;
    }
    return result;
}

/**
 * True when 32 bytes decompress to a point on the Ed25519 curve, matching
 * curve25519-dalek's CompressedEdwardsY::decompress (what Solana's
 * `is_on_curve` uses): y is read little-endian with the sign bit cleared and
 * reduced mod p, and the point exists iff (y² - 1) / (d·y² + 1) is a square.
 */
export function isOnCurve(bytes: Uint8Array): boolean {
    let y = 0n;
    for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i] ?? 0);
    y = mod(y & ((1n << 255n) - 1n));
    const y2 = mod(y * y);
    const u = mod(y2 - 1n);
    const v = mod(D * y2 + 1n);
    const x2 = mod(u * pow(v, P - 2n));
    // Euler's criterion: x2 is a square iff x2^((p-1)/2) is 0 or 1.
    return x2 === 0n || pow(x2, (P - 1n) / 2n) === 1n;
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

function concat(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress');

function keyBytes(address: string): Uint8Array {
    const bytes = addressBytes(address);
    if (!bytes) throw new Error(`not a Solana address: ${address}`);
    return bytes;
}

/** Seed helpers: UTF-8 strings, raw bytes, or base58 addresses. */
export const seed = {
    text: (s: string): Uint8Array => new TextEncoder().encode(s),
    address: keyBytes,
    bytes: (b: number[]): Uint8Array => Uint8Array.from(b),
};

/** Solana's find_program_address: the first off-curve hash, bump 255 down to 0. */
export async function findProgramAddress(seeds: Uint8Array[], programId: string): Promise<string> {
    const program = keyBytes(programId);
    for (let bump = 255; bump >= 0; bump--) {
        const hash = await sha256(concat([...seeds, Uint8Array.of(bump), program, PDA_MARKER]));
        if (!isOnCurve(hash)) return encodeBase58(hash);
    }
    throw new Error('no viable program address bump');
}

/** pump program: ["bonding-curve", mint]. */
export function bondingCurveAddress(mint: string): Promise<string> {
    return findProgramAddress([seed.text('bonding-curve'), seed.address(mint)], PUMP_PROGRAM_ID);
}

/** The PumpSwap pool `migrate` creates: ["pool", 0u16, pool_authority, mint, wSOL] under pump_amm. */
export async function canonicalPoolAddress(mint: string): Promise<string> {
    const authority = await findProgramAddress([seed.text('pool-authority'), seed.address(mint)], PUMP_PROGRAM_ID);
    return findProgramAddress(
        [seed.text('pool'), seed.bytes([0, 0]), seed.address(authority), seed.address(mint), seed.address(WSOL_MINT)],
        PUMP_AMM_PROGRAM_ID,
    );
}

// ─── JSON-RPC ───────────────────────────────────────────────────────────────

/**
 * Replace every URL in text with its origin. RPC providers put API keys in the
 * path or query string, and error text is shown to the model.
 */
export function scrubUrls(text: string): string {
    return text.replace(/\bhttps?:\/\/[^\s"'<>`)\]]+/gi, (match) => {
        try {
            return new URL(match).origin;
        } catch {
            return '<url>';
        }
    });
}

/**
 * Call a Solana JSON-RPC method on SOLANA_RPC_URL. Errors never include that
 * URL: it commonly carries the operator's API key.
 */
export async function rpcCall<T>(env: Env, method: string, params: unknown[]): Promise<T> {
    let res: Response;
    try {
        res = await fetch(env.SOLANA_RPC_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        });
    } catch (err) {
        const timedOut = err instanceof Error && err.name === 'TimeoutError';
        throw new UpstreamError(timedOut ? 'Solana RPC did not answer within 10 s' : 'Solana RPC unreachable');
    }
    if (res.status === 429) throw new UpstreamError('Solana RPC rate limit reached (HTTP 429); try again shortly');
    if (!res.ok) throw new UpstreamError(`Solana RPC error: HTTP ${res.status}`);
    let body: { result?: T; error?: { message?: unknown } };
    try {
        body = await res.json();
    } catch {
        throw new UpstreamError('Solana RPC returned a non-JSON response');
    }
    if (body.error) {
        const message = typeof body.error.message === 'string' ? body.error.message : 'unknown error';
        throw new UpstreamError(`Solana RPC error: ${scrubUrls(message).slice(0, 200)}`);
    }
    if (body.result === undefined) throw new UpstreamError('Solana RPC returned no result');
    return body.result;
}

export interface AccountInfo {
    owner: string;
    data: Uint8Array;
}

function decodeBase64(text: string): Uint8Array {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

/** getMultipleAccounts with base64 data; null for accounts that do not exist. */
export async function getMultipleAccounts(env: Env, addresses: string[]): Promise<(AccountInfo | null)[]> {
    if (addresses.length === 0) return [];
    const result = await rpcCall<{ value: ({ owner: string; data: [string, string] } | null)[] }>(
        env,
        'getMultipleAccounts',
        [addresses, { encoding: 'base64', commitment: 'confirmed' }],
    );
    if (!Array.isArray(result.value) || result.value.length !== addresses.length) {
        throw new UpstreamError('Solana RPC returned a malformed getMultipleAccounts result');
    }
    return result.value.map((account) =>
        account && Array.isArray(account.data) && typeof account.data[0] === 'string'
            ? { owner: account.owner, data: decodeBase64(account.data[0]) }
            : null,
    );
}

/** Read a little-endian u64 at `offset`. */
export function readU64(data: Uint8Array, offset: number): bigint {
    let value = 0n;
    for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(data[offset + i] ?? 0);
    return value;
}

/** Owner (wallet or program account) of an SPL Token / Token-2022 account: bytes 32..64. */
export function tokenAccountOwner(data: Uint8Array): string | null {
    return data.length >= 64 ? encodeBase58(data.subarray(32, 64)) : null;
}
