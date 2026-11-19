/**
 * Tool definitions for the Pump.fun MCP server.
 *
 * All tools are READ-ONLY: they query pump.fun's public API and Solana RPC.
 * No wallet keys are needed. Write operations (buy/sell/create) require
 * client-side wallet signing and are intentionally excluded.
 *
 * The bounds below are enforced at runtime by executor.ts (through
 * validation.ts) with the same constants, so schema and behaviour cannot drift.
 */

import type { Tool, ToolAnnotations } from './types.ts';

export const LIMITS = {
    queryMaxLength: 100,
    list: { min: 1, max: 50, fallback: 20 },
    search: { min: 1, max: 50, fallback: 10 },
    trades: { min: 1, max: 100, fallback: 20 },
    tradesOffset: { min: 0, max: 10_000, fallback: 0 },
    // getTokenLargestAccounts returns at most the 20 largest accounts.
    holders: { min: 1, max: 20, fallback: 20 },
} as const;

export const SEARCH_SORTS = ['market_cap', 'created_timestamp', 'last_reply'] as const;
export const SORT_ORDERS = ['asc', 'desc'] as const;

// Every tool reads live, changing data from systems outside this Worker and
// never writes. destructiveHint defaults to true in the MCP spec when omitted,
// so it is set explicitly.
const LIVE_READ: ToolAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
};

const address = (description: string) => ({
    type: 'string',
    description,
    minLength: 32,
    maxLength: 44,
    pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$',
});

const integer = (description: string, { min, max, fallback }: { min: number; max: number; fallback: number }) => ({
    type: 'integer',
    description,
    minimum: min,
    maximum: max,
    default: fallback,
});

function tool(name: string, title: string, description: string, inputSchema: Tool['inputSchema']): Tool {
    return { name, title, description, inputSchema, annotations: { title, ...LIVE_READ } };
}

export const TOOLS: Tool[] = [
    tool(
        'searchTokens',
        'Search Tokens',
        'Search for tokens on pump.fun by name, symbol, or mint address. Returns matching tokens with market cap, bonding curve status and creator.',
        {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Search query: token name, ticker symbol, or Solana mint address',
                    minLength: 1,
                    maxLength: LIMITS.queryMaxLength,
                },
                limit: integer('Max results to return', LIMITS.search),
                sort: { type: 'string', enum: [...SEARCH_SORTS], default: 'market_cap', description: 'Sort key' },
                order: { type: 'string', enum: [...SORT_ORDERS], default: 'desc', description: 'Sort direction' },
            },
            required: ['query'],
        },
    ),
    tool(
        'getTokenDetails',
        'Token Details',
        'Get detailed information about a specific pump.fun token by its Solana mint address: description, social links, creator, market cap and graduation status.',
        {
            type: 'object',
            properties: { mint: address('Solana mint address of the token') },
            required: ['mint'],
        },
    ),
    tool(
        'getBondingCurve',
        'Bonding Curve',
        'Read a pump.fun token\'s bonding-curve account on-chain: virtual and real reserves, spot price (virtual SOL / virtual token reserves), market cap in SOL, and exact graduation progress (share of the curve\'s tokens sold). For a graduated coin it says so and names its PumpSwap pool; price those from the pool instead.',
        {
            type: 'object',
            properties: { mint: address('Solana mint address of the token') },
            required: ['mint'],
        },
    ),
    tool(
        'getTokenTrades',
        'Token Trades',
        'Get recent trade history for a pump.fun token: buys and sells with SOL and token amounts, trader and time. Paginate with offset.',
        {
            type: 'object',
            properties: {
                mint: address('Solana mint address of the token'),
                limit: integer('Max trades to return', LIMITS.trades),
                offset: integer('Number of most recent trades to skip', LIMITS.tradesOffset),
            },
            required: ['mint'],
        },
    ),
    tool(
        'getTrendingTokens',
        'Top Tokens by Market Cap',
        'Get the largest pump.fun tokens by market cap right now (graduated and still on the curve).',
        {
            type: 'object',
            properties: {
                limit: integer('Max tokens to return', LIMITS.list),
                includeNsfw: { type: 'boolean', default: false, description: 'Include tokens pump.fun marks NSFW' },
            },
        },
    ),
    tool(
        'getNewTokens',
        'New Tokens',
        'Get the most recently created tokens on pump.fun. Useful for discovering new launches.',
        {
            type: 'object',
            properties: { limit: integer('Max tokens to return', LIMITS.list) },
        },
    ),
    tool(
        'getGraduatedTokens',
        'Graduated Tokens',
        'Get graduated pump.fun tokens (bonding curve complete, now trading on an AMM pool: PumpSwap for coins graduated since March 2025, Raydium before), drawn from the 50 largest tokens by market cap.',
        {
            type: 'object',
            properties: { limit: integer('Max tokens to return', LIMITS.list) },
        },
    ),
    tool(
        'getKingOfTheHill',
        'King of the Hill',
        'Get the current "King of the Hill": the highest-market-cap pump.fun token that is still on its bonding curve.',
        { type: 'object', properties: {} },
    ),
    tool(
        'getCreatorProfile',
        'Creator Profile',
        'View tokens created by a specific Solana wallet on pump.fun, with how many graduated. Useful for evaluating a creator\'s track record; the risk note is a heuristic, not a verdict.',
        {
            type: 'object',
            properties: {
                address: address('Solana wallet address of the token creator'),
                limit: integer('Max tokens to return', LIMITS.list),
            },
            required: ['address'],
        },
    ),
    tool(
        'getTokenHolders',
        'Token Holders',
        'Get the largest holders of a pump.fun token from Solana RPC: owner wallets with each one\'s share of total supply, the bonding-curve and PumpSwap pool vaults labelled, and the combined share of the 5 largest wallets. RPC exposes only the 20 largest token accounts.',
        {
            type: 'object',
            properties: {
                mint: address('Solana mint address of the token'),
                limit: integer('Max holders to return', LIMITS.holders),
            },
            required: ['mint'],
        },
    ),
];
