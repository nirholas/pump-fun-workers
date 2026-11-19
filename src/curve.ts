/**
 * pump.fun bonding-curve accounts and their math.
 *
 * Layouts follow the pump program IDL (pump-fun/pump-public-docs, idl/pump.json)
 * and were checked against live mainnet accounts. Accounts are Anchor (borsh):
 * an 8-byte discriminator, then fields packed with no padding. Fields appended
 * by later upgrades are absent from older, shorter accounts.
 *
 * All amounts are raw u64 base units, kept as bigint so nothing rounds.
 */

import { encodeBase58 } from './base58.ts';
import { readU64 } from './solana.ts';

const BONDING_CURVE_DISCRIMINATOR = [23, 183, 248, 55, 96, 216, 172, 96];
const GLOBAL_DISCRIMINATOR = [167, 232, 232, 177, 200, 108, 114, 127];

/** The pump program's single Global account, PDA of ["global"]. */
export const GLOBAL_ADDRESS = '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf';

export const SOL_DECIMALS = 9;

export interface BondingCurve {
    virtualTokenReserves: bigint;
    /** virtual_quote_reserves (formerly virtual_sol_reserves): same u64, same offset. */
    virtualQuoteReserves: bigint;
    realTokenReserves: bigint;
    /** real_quote_reserves (formerly real_sol_reserves). */
    realQuoteReserves: bigint;
    tokenTotalSupply: bigint;
    complete: boolean;
    creator: string | null;
    isMayhemMode: boolean;
    /** null when the curve is SOL-paired (quote_mint absent or Pubkey::default()). */
    quoteMint: string | null;
}

export interface GlobalConfig {
    initialVirtualTokenReserves: bigint;
    initialVirtualQuoteReserves: bigint;
    initialRealTokenReserves: bigint;
    tokenTotalSupply: bigint;
}

/**
 * The Global values documented in PUMP_PROGRAM_README.md (and on mainnet at
 * the time of writing). Used only where no live Global account is at hand.
 */
export const DOCUMENTED_GLOBAL: GlobalConfig = {
    initialVirtualTokenReserves: 1_073_000_000_000_000n,
    initialVirtualQuoteReserves: 30_000_000_000n,
    initialRealTokenReserves: 793_100_000_000_000n,
    tokenTotalSupply: 1_000_000_000_000_000n,
};

function hasDiscriminator(data: Uint8Array, discriminator: number[]): boolean {
    return discriminator.every((byte, i) => data[i] === byte);
}

function isZero(bytes: Uint8Array): boolean {
    return bytes.every((b) => b === 0);
}

/**
 * Decode a BondingCurve account, or null when the data is not one.
 *
 * Offsets: 8 virtual_token_reserves, 16 virtual_quote_reserves,
 * 24 real_token_reserves, 32 real_quote_reserves, 40 token_total_supply,
 * 48 complete, then appended fields: 49 creator (32), 81 is_mayhem_mode,
 * 82 is_cashback_coin, 83 quote_mint (32).
 */
export function decodeBondingCurve(data: Uint8Array): BondingCurve | null {
    if (data.length < 49 || !hasDiscriminator(data, BONDING_CURVE_DISCRIMINATOR)) return null;
    const creator = data.length >= 81 ? data.subarray(49, 81) : null;
    const quoteMint = data.length >= 115 ? data.subarray(83, 115) : null;
    return {
        virtualTokenReserves: readU64(data, 8),
        virtualQuoteReserves: readU64(data, 16),
        realTokenReserves: readU64(data, 24),
        realQuoteReserves: readU64(data, 32),
        tokenTotalSupply: readU64(data, 40),
        complete: data[48] === 1,
        creator: creator && !isZero(creator) ? encodeBase58(creator) : null,
        isMayhemMode: data.length >= 82 && data[81] === 1,
        quoteMint: quoteMint && !isZero(quoteMint) ? encodeBase58(quoteMint) : null,
    };
}

/**
 * Decode the Global account, or null when the data is not it.
 *
 * Offsets: 8 initialized (1), 9 authority (32), 41 fee_recipient (32),
 * 73 initial_virtual_token_reserves, 81 initial_virtual_sol_reserves,
 * 89 initial_real_token_reserves, 97 token_total_supply.
 */
export function decodeGlobal(data: Uint8Array): GlobalConfig | null {
    if (data.length < 105 || !hasDiscriminator(data, GLOBAL_DISCRIMINATOR)) return null;
    return {
        initialVirtualTokenReserves: readU64(data, 73),
        initialVirtualQuoteReserves: readU64(data, 81),
        initialRealTokenReserves: readU64(data, 89),
        tokenTotalSupply: readU64(data, 97),
    };
}

/** Decimals of an SPL Token or Token-2022 mint (byte 44 of the base mint layout). */
export function decodeMintDecimals(data: Uint8Array): number | null {
    return data.length >= 82 ? (data[44] ?? null) : null;
}

/**
 * Graduation progress in basis points (0–10 000), or null when it cannot be
 * known exactly.
 *
 * A curve completes when real_token_reserves reaches 0. Buys and sells move
 * virtual and real token reserves by the same amount, so
 * virtual_token_reserves - real_token_reserves is fixed for the life of the
 * curve. When it equals Global's initial virtual - initial real, the curve was
 * created with Global's parameters and its initial real reserves are known:
 * progress = 1 - real / initial_real. Curves created with other parameters
 * (e.g. mayhem coins) report null rather than a guess.
 */
export function graduationProgressBps(curve: BondingCurve, global: GlobalConfig): bigint | null {
    if (curve.complete) return 10_000n;
    const initialReal = global.initialRealTokenReserves;
    const gap = global.initialVirtualTokenReserves - initialReal;
    if (initialReal <= 0n || curve.virtualTokenReserves - curve.realTokenReserves !== gap) return null;
    if (curve.realTokenReserves >= initialReal) return 0n;
    return ((initialReal - curve.realTokenReserves) * 10_000n) / initialReal;
}

/**
 * Render numerator / denominator as a decimal string with `places` decimal
 * places, truncated toward zero.
 */
export function formatRatio(numerator: bigint, denominator: bigint, places: number): string {
    if (denominator <= 0n) return '?';
    const scaled = (numerator * 10n ** BigInt(places)) / denominator;
    if (places === 0) return scaled.toString();
    const digits = scaled.toString().padStart(places + 1, '0');
    return `${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

/**
 * Spot price in quote units per whole token:
 * (virtual_quote / 10^quoteDecimals) / (virtual_token / 10^tokenDecimals).
 */
export function spotPrice(curve: BondingCurve, tokenDecimals: number, quoteDecimals: number, places: number): string {
    return formatRatio(
        curve.virtualQuoteReserves * 10n ** BigInt(tokenDecimals),
        curve.virtualTokenReserves * 10n ** BigInt(quoteDecimals),
        places,
    );
}

/** Market cap in quote units: spot price × total supply = virtual_quote × supply / virtual_token. */
export function marketCap(curve: BondingCurve, quoteDecimals: number, places: number): string {
    return formatRatio(
        curve.virtualQuoteReserves * curve.tokenTotalSupply,
        curve.virtualTokenReserves * 10n ** BigInt(quoteDecimals),
        places,
    );
}
