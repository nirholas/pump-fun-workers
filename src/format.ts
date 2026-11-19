/**
 * Text formatting for tool output. Token names, symbols, descriptions and
 * links are written by token creators, so every such field goes through
 * `clean` (one line, no code-span breakouts, bounded length) or `safeLink`
 * before it is placed in a result the model will read.
 */

/** C0/C1 controls, zero-width characters, line/paragraph separators and bidi controls. */
function isInvisibleControl(code: number): boolean {
    return (
        code < 0x20 ||
        (code >= 0x7f && code <= 0x9f) ||
        (code >= 0x200b && code <= 0x200f) ||
        (code >= 0x2028 && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069) ||
        code === 0xfeff
    );
}

/** Creator-controlled text as a single bounded line; '' for non-strings. */
export function clean(value: unknown, maxLength: number): string {
    if (typeof value !== 'string') return '';
    const visible = Array.from(value, (ch) => (isInvisibleControl(ch.codePointAt(0) ?? 0) ? ' ' : ch)).join('');
    const line = visible.replace(/`/g, "'").replace(/\s+/g, ' ').trim();
    return line.length > maxLength ? `${line.slice(0, maxLength - 1)}…` : line;
}

/** An http(s) link as text, or '' for anything else (javascript:, data:, junk). */
export function safeLink(value: unknown): string {
    if (typeof value !== 'string') return '';
    try {
        const url = new URL(value.trim());
        return url.protocol === 'https:' || url.protocol === 'http:' ? clean(url.href, 200) : '';
    } catch {
        return '';
    }
}

/** A finite number, or null. */
export function finite(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function formatUsd(value: number): string {
    if (value >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
    if (value >= 1e3) return `$${(value / 1e3).toFixed(2)}K`;
    return `$${value.toFixed(2)}`;
}

/** pump.fun timestamps come in seconds or milliseconds; 'unknown' when unusable. */
export function formatTimestamp(ts: unknown): string {
    const n = finite(ts);
    if (n === null || n <= 0) return 'unknown';
    const date = new Date(n > 1e12 ? n : n * 1000);
    if (Number.isNaN(date.getTime())) return 'unknown';
    return date.toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC');
}
