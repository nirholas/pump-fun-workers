/**
 * Base58 (Bitcoin alphabet), the encoding of Solana addresses.
 */

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const DIGIT = new Int8Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DIGIT[ALPHABET.charCodeAt(i)] = i;

export function encodeBase58(bytes: Uint8Array): string {
    let zeros = 0;
    while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
    const digits: number[] = []; // base-58 digits, least significant first
    for (let i = zeros; i < bytes.length; i++) {
        let carry = bytes[i] ?? 0;
        for (let j = 0; j < digits.length; j++) {
            carry += (digits[j] ?? 0) << 8;
            digits[j] = carry % 58;
            carry = Math.floor(carry / 58);
        }
        while (carry > 0) {
            digits.push(carry % 58);
            carry = Math.floor(carry / 58);
        }
    }
    let out = '1'.repeat(zeros);
    for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i] ?? 0];
    return out;
}

/** Decoded bytes, or null when `text` contains a character outside the alphabet. */
export function decodeBase58(text: string): Uint8Array | null {
    let zeros = 0;
    while (zeros < text.length && text[zeros] === '1') zeros++;
    const bytes: number[] = []; // least significant first
    for (let i = zeros; i < text.length; i++) {
        const code = text.charCodeAt(i);
        const value = code < 128 ? (DIGIT[code] ?? -1) : -1;
        if (value < 0) return null;
        let carry = value;
        for (let j = 0; j < bytes.length; j++) {
            carry += (bytes[j] ?? 0) * 58;
            bytes[j] = carry & 0xff;
            carry >>= 8;
        }
        while (carry > 0) {
            bytes.push(carry & 0xff);
            carry >>= 8;
        }
    }
    const out = new Uint8Array(zeros + bytes.length);
    for (let i = 0; i < bytes.length; i++) out[out.length - 1 - i] = bytes[i] ?? 0;
    return out;
}

/** The 32 bytes of a Solana address, or null when `value` is not one. */
export function addressBytes(value: unknown): Uint8Array | null {
    if (typeof value !== 'string' || value.length < 32 || value.length > 44) return null;
    const bytes = decodeBase58(value);
    return bytes?.length === 32 ? bytes : null;
}
