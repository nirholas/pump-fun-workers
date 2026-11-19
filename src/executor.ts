/**
 * Tool executor for the Pump.fun MCP server.
 *
 * Uses pump.fun's public API (PUMP_API_URL) for listings, search and trades,
 * and Solana RPC (SOLANA_RPC_URL) for on-chain reads: bonding curves and holders.
 *
 * All operations are READ-ONLY. No wallet keys needed. Arguments are validated
 * before any upstream request is made.
 */

import { UpstreamError, getCoin, listCoins, listCreatorCoins, listTrades } from './pumpApi.ts';
import { LIMITS, SEARCH_SORTS, SORT_ORDERS } from './tools.ts';
import type { Env, PumpToken, ToolCallResult } from './types.ts';
import {
    type Args,
    optionalBool,
    optionalEnum,
    optionalInt,
    requireAddress,
    requireString,
} from './validation.ts';
import { addressBytes } from './base58.ts';
import { aggregateHolders, formatTokenAmount, percentOf, topWalletShare } from './holders.ts';
import {
    PUMP_AMM_PROGRAM_ID,
    PUMP_PROGRAM_ID,
    WSOL_MINT,
    bondingCurveAddress,
    canonicalPoolAddress,
    getMultipleAccounts,
    rpcCall,
    tokenAccountOwner,
} from './solana.ts';
import {
    DOCUMENTED_GLOBAL,
    GLOBAL_ADDRESS,
    SOL_DECIMALS,
    decodeBondingCurve,
    decodeGlobal,
    decodeMintDecimals,
    formatRatio,
    graduationProgressBps,
    marketCap,
    spotPrice,
} from './curve.ts';

// ─── Helpers ────────────────────────────────────────────────────────────────

function text(content: string): ToolCallResult {
    return { content: [{ type: 'text', text: content }] };
}

function errorResult(message: string): ToolCallResult {
    return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

function formatUsd(value: number): string {
    if (value >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
    if (value >= 1e3) return `$${(value / 1e3).toFixed(2)}K`;
    return `$${value.toFixed(2)}`;
}

function formatTimestamp(ts: number): string {
    // pump.fun timestamps may be in seconds or milliseconds — normalize
    const ms = ts > 1e12 ? ts : ts * 1000;
    return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC');
}

// How many top tokens by market cap to scan for graduated / still-bonding ones.
const SCAN_SIZE = 50;

// ─── Token formatting ───────────────────────────────────────────────────────

function formatToken(t: PumpToken, detailed = false): string {
    const lines: string[] = [];
    lines.push(`**${t.name}** (${t.symbol})`);
    lines.push(`Mint: \`${t.mint}\``);

    if (t.usd_market_cap) lines.push(`Market Cap: ${formatUsd(t.usd_market_cap)}`);
    lines.push(`Status: ${t.complete ? '🎓 Graduated (on AMM)' : '📈 Bonding Curve'}`);
    lines.push(`Created: ${formatTimestamp(t.created_timestamp)}`);
    lines.push(`Creator: \`${t.creator}\``);

    if (detailed) {
        if (t.description) lines.push(`Description: ${t.description}`);
        if (t.website) lines.push(`Website: ${t.website}`);
        if (t.twitter) lines.push(`Twitter: ${t.twitter}`);
        if (t.telegram) lines.push(`Telegram: ${t.telegram}`);
        if (t.reply_count) lines.push(`Replies: ${t.reply_count}`);
        if (t.raydium_pool) lines.push(`Raydium Pool: \`${t.raydium_pool}\``);
        if (t.bonding_curve) lines.push(`Bonding Curve: \`${t.bonding_curve}\``);
        if (t.king_of_the_hill_timestamp)
            lines.push(`👑 King of the Hill at: ${formatTimestamp(t.king_of_the_hill_timestamp)}`);
    }

    return lines.join('\n');
}

// ─── Tool implementations ───────────────────────────────────────────────────

async function searchTokens(args: Args, env: Env): Promise<ToolCallResult> {
    const query = requireString(args, 'query', LIMITS.queryMaxLength);
    const limit = optionalInt(args, 'limit', LIMITS.search);
    const sort = optionalEnum(args, 'sort', SEARCH_SORTS, 'market_cap');
    const order = optionalEnum(args, 'order', SORT_ORDERS, 'desc');

    // A query that is a valid address is tried as a mint first.
    if (addressBytes(query) !== null) {
        try {
            const token = await getCoin(env, query);
            return text(`Found token by mint address:\n\n${formatToken(token, true)}`);
        } catch {
            // Not a known mint: fall through to text search.
        }
    }

    const tokens = await listCoins(env, {
        searchTerm: query,
        limit: String(limit),
        sort,
        order,
        includeNsfw: 'false',
    });

    if (tokens.length === 0) {
        return text(`No tokens found matching "${query}".`);
    }

    const results = tokens.map((t, i) => `${i + 1}. ${formatToken(t)}`).join('\n\n---\n\n');
    return text(`Found ${tokens.length} token(s) matching "${query}":\n\n${results}`);
}

async function getTokenDetails(args: Args, env: Env): Promise<ToolCallResult> {
    const mint = requireAddress(args, 'mint');
    return text(formatToken(await getCoin(env, mint), true));
}

async function getBondingCurve(args: Args, env: Env): Promise<ToolCallResult> {
    const mint = requireAddress(args, 'mint');
    const [curveAddress, poolAddress] = await Promise.all([bondingCurveAddress(mint), canonicalPoolAddress(mint)]);

    // One round trip for everything on-chain, plus the API for the display
    // name (best effort: the API is often behind a bot challenge).
    const [accounts, coin] = await Promise.all([
        getMultipleAccounts(env, [curveAddress, GLOBAL_ADDRESS, mint, poolAddress]),
        getCoin(env, mint).catch(() => null),
    ]);
    const [curveInfo, globalInfo, mintInfo, poolInfo] = accounts;

    // Anyone can send lamports to the PDA address, which creates a
    // system-owned account there; only a pump-owned account is a curve.
    if (!curveInfo || curveInfo.owner !== PUMP_PROGRAM_ID) {
        return text(`\`${mint}\` has no pump.fun bonding curve: it is not a pump.fun token, or not on this network.`);
    }
    const curve = decodeBondingCurve(curveInfo.data);
    if (!curve) throw new UpstreamError('the bonding-curve account could not be decoded');
    const tokenDecimals = mintInfo ? decodeMintDecimals(mintInfo.data) : null;
    if (tokenDecimals === null) throw new UpstreamError('the mint account could not be read');
    const global = (globalInfo?.owner === PUMP_PROGRAM_ID ? decodeGlobal(globalInfo.data) : null) ?? DOCUMENTED_GLOBAL;

    // SOL-paired unless quote_mint says otherwise (no coin to date, but the
    // program supports it).
    let quoteUnit = 'SOL';
    let quoteDecimals = SOL_DECIMALS;
    if (curve.quoteMint !== null && curve.quoteMint !== WSOL_MINT) {
        const [quoteInfo] = await getMultipleAccounts(env, [curve.quoteMint]);
        const decimals = quoteInfo ? decodeMintDecimals(quoteInfo.data) : null;
        if (decimals === null) throw new UpstreamError('the quote mint account could not be read');
        quoteUnit = `quote (mint ${curve.quoteMint})`;
        quoteDecimals = decimals;
    }

    const title = coin ? `${coin.name} (${coin.symbol})` : `\`${mint}\``;
    const unit = 10n ** BigInt(quoteDecimals);

    if (curve.complete) {
        const onPumpSwap = poolInfo?.owner === PUMP_AMM_PROGRAM_ID;
        return text(
            [
                `## ${title} has graduated`,
                `Mint: \`${mint}\``,
                '',
                'The bonding curve is complete and retired: every curve trade now fails.',
                onPumpSwap
                    ? `It trades on its PumpSwap pool \`${poolAddress}\`; price it from the pool, not the curve.`
                    : 'No canonical PumpSwap pool exists for it: coins that graduated before PumpSwap (March 2025) migrated to Raydium, or the migration has not landed yet.',
            ].join('\n'),
        );
    }

    const progressBps = graduationProgressBps(curve, global);
    const lines = [
        `## Bonding Curve: ${title}`,
        `Mint: \`${mint}\``,
        `Curve account: \`${curveAddress}\` (read on-chain)`,
        '',
        '### Reserves',
        `Virtual ${quoteUnit}: ${formatRatio(curve.virtualQuoteReserves, unit, 4)}`,
        `Virtual tokens: ${formatTokenAmount(curve.virtualTokenReserves, tokenDecimals)}`,
        `Real ${quoteUnit}: ${formatRatio(curve.realQuoteReserves, unit, 4)}`,
        `Real tokens left on the curve: ${formatTokenAmount(curve.realTokenReserves, tokenDecimals)}`,
        '',
        '### Price & Progress',
        `Spot price: ${spotPrice(curve, tokenDecimals, quoteDecimals, 12)} ${quoteUnit} per token (virtual quote / virtual token reserves)`,
        `Market cap: ${marketCap(curve, quoteDecimals, 2)} ${quoteUnit}${coin?.usd_market_cap ? ` (${formatUsd(coin.usd_market_cap)} per pump.fun)` : ''}`,
        progressBps === null
            ? 'Graduation progress: unknown (this curve was not created with the standard parameters)'
            : `Graduation progress: ${formatRatio(progressBps, 100n, 2)}% ${progressBar(progressBps)}`,
        ...(curve.isMayhemMode ? ['Mayhem mode coin.'] : []),
        '',
        '### ⚠️ Risk Warning',
        'Pump.fun tokens are extremely high risk. Most lose 90%+ of value.',
        'Never invest more than you can afford to lose entirely.',
    ];

    return text(lines.join('\n'));
}

/** A 20-cell bar for a 0–10 000 basis-point value. */
function progressBar(bps: bigint): string {
    const filled = Number((bps * 20n) / 10_000n);
    return `${'█'.repeat(filled)}${'░'.repeat(20 - filled)}`;
}

/** An API reserve figure as bigint, or null unless it is a non-negative safe integer. */
function apiAmount(value: number | undefined): bigint | null {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
}

async function getTokenTrades(args: Args, env: Env): Promise<ToolCallResult> {
    const mint = requireAddress(args, 'mint');
    const limit = optionalInt(args, 'limit', LIMITS.trades);
    const offset = optionalInt(args, 'offset', LIMITS.tradesOffset);

    const trades = await listTrades(env, mint, limit, offset);

    if (trades.length === 0) {
        return text(`No trades found for mint \`${mint}\`.`);
    }

    const rows = trades.map((t) => {
        const side = t.is_buy ? '🟢 BUY' : '🔴 SELL';
        const sol = (t.sol_amount / 1e9).toFixed(4);
        const tokens = (t.token_amount / 1e6).toFixed(0);
        const time = formatTimestamp(t.timestamp);
        const trader = typeof t.user === 'string' ? `${t.user.slice(0, 4)}...${t.user.slice(-4)}` : 'unknown';
        const user = t.username || trader;
        return `${side} | ${sol} SOL | ${tokens} tokens | ${user} | ${time}`;
    });

    return text(`Recent trades for \`${mint}\` (${trades.length} shown, offset ${offset}):\n\n${rows.join('\n')}`);
}

async function getTrendingTokens(args: Args, env: Env): Promise<ToolCallResult> {
    const limit = optionalInt(args, 'limit', LIMITS.list);
    const includeNsfw = optionalBool(args, 'includeNsfw', false);

    const tokens = await listCoins(env, {
        sort: 'market_cap',
        order: 'desc',
        limit: String(limit),
        includeNsfw: String(includeNsfw),
    });

    if (tokens.length === 0) {
        return text('No tokens found.');
    }

    const results = tokens
        .map((t, i) => {
            const mcap = t.usd_market_cap ? formatUsd(t.usd_market_cap) : '?';
            const status = t.complete ? '🎓' : '📈';
            return `${i + 1}. ${status} **${t.name}** (${t.symbol}) — ${mcap} | \`${t.mint}\``;
        })
        .join('\n');

    return text(`Top pump.fun tokens by market cap:\n\n${results}`);
}

async function getNewTokens(args: Args, env: Env): Promise<ToolCallResult> {
    const limit = optionalInt(args, 'limit', LIMITS.list);

    const tokens = await listCoins(env, {
        sort: 'created_timestamp',
        order: 'desc',
        limit: String(limit),
        includeNsfw: 'false',
    });

    if (tokens.length === 0) {
        return text('No new tokens found.');
    }

    const results = tokens
        .map((t, i) => {
            const created = t.created_timestamp > 1e12 ? t.created_timestamp / 1000 : t.created_timestamp;
            const age = Math.max(0, Math.floor((Date.now() / 1000 - created) / 60));
            const ageStr = age < 60 ? `${age}m ago` : `${Math.floor(age / 60)}h ago`;
            const mcap = t.usd_market_cap ? formatUsd(t.usd_market_cap) : 'new';
            return `${i + 1}. 🆕 **${t.name}** (${t.symbol}) — ${mcap} — ${ageStr} | \`${t.mint}\``;
        })
        .join('\n');

    return text(`🆕 Newest tokens on pump.fun:\n\n${results}`);
}

async function getGraduatedTokens(args: Args, env: Env): Promise<ToolCallResult> {
    const limit = optionalInt(args, 'limit', LIMITS.list);

    // Scan a fixed window and then cut to `limit`, so asking for 5 does not
    // mean "graduated tokens among the top 5".
    const tokens = await listCoins(env, {
        sort: 'market_cap',
        order: 'desc',
        limit: String(SCAN_SIZE),
        includeNsfw: 'false',
    });

    const graduated = tokens.filter((t) => t.complete).slice(0, limit);

    if (graduated.length === 0) {
        return text(`No graduated tokens among the ${SCAN_SIZE} largest by market cap.`);
    }

    const results = graduated
        .map((t, i) => {
            const mcap = t.usd_market_cap ? formatUsd(t.usd_market_cap) : '?';
            return `${i + 1}. 🎓 **${t.name}** (${t.symbol}) — ${mcap} | \`${t.mint}\`${t.raydium_pool ? ` | Pool: \`${t.raydium_pool}\`` : ''}`;
        })
        .join('\n');

    return text(`🎓 Graduated tokens (now on Raydium AMM):\n\n${results}`);
}

async function getKingOfTheHill(_args: Args, env: Env): Promise<ToolCallResult> {
    // Highest market cap token that has not graduated yet.
    const tokens = await listCoins(env, {
        sort: 'market_cap',
        order: 'desc',
        limit: String(SCAN_SIZE),
        includeNsfw: 'false',
    });

    const king = tokens.find((t) => !t.complete);

    if (!king) {
        return text(`No King of the Hill found: all of the ${SCAN_SIZE} largest tokens have graduated.`);
    }

    const mcap = king.usd_market_cap ? formatUsd(king.usd_market_cap) : '?';
    const realSol = apiAmount(king.real_sol_reserves);
    const virtualTokens = apiAmount(king.virtual_token_reserves);
    const realTokens = apiAmount(king.real_token_reserves);
    const progressBps =
        virtualTokens !== null && realTokens !== null
            ? graduationProgressBps(
                  {
                      virtualTokenReserves: virtualTokens,
                      virtualQuoteReserves: 0n,
                      realTokenReserves: realTokens,
                      realQuoteReserves: realSol ?? 0n,
                      tokenTotalSupply: DOCUMENTED_GLOBAL.tokenTotalSupply,
                      complete: false,
                      creator: null,
                      isMayhemMode: false,
                      quoteMint: null,
                  },
                  DOCUMENTED_GLOBAL,
              )
            : null;

    const lines = [
        `## 👑 King of the Hill`,
        '',
        `**${king.name}** (${king.symbol})`,
        `Mint: \`${king.mint}\``,
        `Market Cap: ${mcap}`,
        realSol !== null ? `Real SOL Reserves: ${formatRatio(realSol, 10n ** BigInt(SOL_DECIMALS), 4)} SOL` : '',
        progressBps !== null ? `Graduation Progress: ${formatRatio(progressBps, 100n, 2)}%` : '',
        `Created: ${formatTimestamp(king.created_timestamp)}`,
        `Creator: \`${king.creator}\``,
        king.reply_count ? `Community Replies: ${king.reply_count}` : '',
        '',
        `_The King of the Hill is the highest market cap token still on the bonding curve._`,
    ].filter(Boolean);

    return text(lines.join('\n'));
}

async function getCreatorProfile(args: Args, env: Env): Promise<ToolCallResult> {
    const address = requireAddress(args, 'address');
    const limit = optionalInt(args, 'limit', LIMITS.list);

    const tokens = await listCreatorCoins(env, address, limit);

    if (tokens.length === 0) {
        return text(`No tokens found created by \`${address}\`.`);
    }

    const graduated = tokens.filter((t) => t.complete).length;
    const active = tokens.filter((t) => !t.complete).length;

    const results = tokens
        .map((t, i) => {
            const mcap = t.usd_market_cap ? formatUsd(t.usd_market_cap) : '?';
            const status = t.complete ? '🎓' : '📈';
            return `${i + 1}. ${status} **${t.name}** (${t.symbol}) — ${mcap}`;
        })
        .join('\n');

    const header = [
        `## Creator Profile: \`${address}\``,
        `Tokens shown: ${tokens.length} | Graduated: ${graduated} | Active: ${active}`,
        '',
        '### ⚠️ Due Diligence (heuristic, not a verdict)',
        graduated === 0 && tokens.length > 3
            ? '🚩 **Red Flag**: Multiple tokens created, none graduated. Possible serial rug-puller.'
            : graduated > 0
                ? `✅ ${graduated} token(s) graduated — creator has completion track record.`
                : 'Insufficient data for assessment.',
        '',
    ].join('\n');

    return text(header + results);
}

interface LargestAccountsResult {
    value: { address: string; amount: string; decimals: number }[];
}

interface TokenSupplyResult {
    value: { amount: string; decimals: number };
}

async function getTokenHolders(args: Args, env: Env): Promise<ToolCallResult> {
    const mint = requireAddress(args, 'mint');
    const limit = optionalInt(args, 'limit', LIMITS.holders);

    // pump.fun's public API has no holders endpoint, so read the chain: the
    // largest token accounts, the total supply, and who owns each account.
    const [largest, supply, curve, pool] = await Promise.all([
        rpcCall<LargestAccountsResult>(env, 'getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]),
        rpcCall<TokenSupplyResult>(env, 'getTokenSupply', [mint, { commitment: 'confirmed' }]),
        bondingCurveAddress(mint),
        canonicalPoolAddress(mint),
    ]);

    const accounts = largest.value.filter((a) => typeof a.address === 'string' && /^\d+$/.test(a.amount));
    if (accounts.length === 0) {
        return text(`No holders found for mint \`${mint}\`.`);
    }
    const totalSupply = BigInt(supply.value.amount);
    const decimals = supply.value.decimals;

    const infos = await getMultipleAccounts(env, accounts.map((a) => a.address));
    const holders = aggregateHolders(
        accounts.map((a, i) => {
            const info = infos[i];
            return { address: a.address, owner: info ? tokenAccountOwner(info.data) : null, amount: BigInt(a.amount) };
        }),
        new Map([
            [curve, 'pump.fun bonding curve (unsold supply)'],
            [pool, 'PumpSwap pool liquidity'],
        ]),
    );

    const rows = holders.slice(0, limit).map((h, i) => {
        const label = h.label ? ` — ${h.label}` : '';
        return `${i + 1}. \`${h.holder}\` — ${formatTokenAmount(h.amount, decimals)} tokens (${percentOf(h.amount, totalSupply)}% of supply)${label}`;
    });

    const top5 = topWalletShare(holders, totalSupply, 5);
    const top5Number = Number(top5);
    const concentration =
        Number.isFinite(top5Number) && top5Number > 50
            ? `🚩 **High concentration**: the 5 largest wallets hold ${top5}% of total supply.`
            : `The 5 largest wallets hold ${top5}% of total supply.`;

    return text(
        [
            `## Token Holders: \`${mint}\``,
            '',
            concentration,
            'Program vaults (bonding curve, PumpSwap pool) are labelled and excluded from that figure. ' +
                'Holders are grouped by owner wallet; only the 20 largest token accounts are visible over RPC.',
            '',
            rows.join('\n'),
        ].join('\n'),
    );
}

// ─── Router ─────────────────────────────────────────────────────────────────

type ToolHandler = (args: Args, env: Env) => Promise<ToolCallResult>;

const HANDLERS: Record<string, ToolHandler> = {
    searchTokens,
    getTokenDetails,
    getBondingCurve,
    getTokenTrades,
    getTrendingTokens,
    getNewTokens,
    getGraduatedTokens,
    getKingOfTheHill,
    getCreatorProfile,
    getTokenHolders,
};

export async function executeTool(name: string, args: Args, env: Env): Promise<ToolCallResult> {
    const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : undefined;
    if (!handler) {
        return errorResult(`Unknown tool: ${name}`);
    }
    return handler(args, env);
}
