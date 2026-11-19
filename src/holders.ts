/**
 * Holder analysis for getTokenHolders, as pure functions over raw on-chain
 * amounts (bigint, base units) so the arithmetic is exact and testable.
 */

export interface TokenAccountBalance {
    /** Token account address. */
    address: string;
    /** Wallet or program account that owns the token account; null if unknown. */
    owner: string | null;
    /** Raw amount in base units. */
    amount: bigint;
}

export interface Holder {
    /** Owner address, or the token account address when the owner is unknown. */
    holder: string;
    amount: bigint;
    /** Set for program-owned vaults (bonding curve, AMM pool) rather than wallets. */
    label?: string;
}

/**
 * Group token accounts by owner (one wallet can hold several accounts),
 * attach labels to known program vaults, and sort by amount, largest first.
 */
export function aggregateHolders(accounts: TokenAccountBalance[], labels: ReadonlyMap<string, string>): Holder[] {
    const byHolder = new Map<string, Holder>();
    for (const account of accounts) {
        const holder = account.owner ?? account.address;
        const existing = byHolder.get(holder);
        if (existing) existing.amount += account.amount;
        else {
            const label = labels.get(holder);
            byHolder.set(holder, label ? { holder, amount: account.amount, label } : { holder, amount: account.amount });
        }
    }
    return [...byHolder.values()].sort((a, b) => (a.amount === b.amount ? 0 : a.amount > b.amount ? -1 : 1));
}

/** `part / whole` as a percentage string with two decimals, truncated; '?' when whole is 0. */
export function percentOf(part: bigint, whole: bigint): string {
    if (whole <= 0n) return '?';
    const basisPoints = (part * 10_000n) / whole;
    const fraction = (basisPoints % 100n).toString().padStart(2, '0');
    return `${basisPoints / 100n}.${fraction}`;
}

/** Whole-token amount with thousands separators (fraction dropped). */
export function formatTokenAmount(raw: bigint, decimals: number): string {
    const whole = raw / 10n ** BigInt(decimals);
    return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Combined share of supply held by the `count` largest wallets (labelled vaults excluded). */
export function topWalletShare(holders: Holder[], supply: bigint, count: number): string {
    const total = holders
        .filter((h) => h.label === undefined)
        .slice(0, count)
        .reduce((sum, h) => sum + h.amount, 0n);
    return percentOf(total, supply);
}
