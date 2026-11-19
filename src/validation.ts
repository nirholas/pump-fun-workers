/**
 * Runtime validation of tool arguments. The input schemas in tools.ts describe
 * the same rules to clients, but arguments arrive from a model and are checked
 * here before anything reaches an upstream API.
 */

import { addressBytes } from './base58.ts';

/** Bad tool arguments. Reported to the model as a tool error it can correct. */
export class InvalidArgumentError extends Error {
    constructor(message: string) {
        super(`Invalid arguments: ${message}`);
        this.name = 'InvalidArgumentError';
    }
}

export type Args = Record<string, unknown>;

/** A required Solana address (base58, 32 bytes), e.g. a mint or wallet. */
export function requireAddress(args: Args, key: string): string {
    const value = args[key];
    if (value === undefined) throw new InvalidArgumentError(`${key} is required`);
    if (typeof value !== 'string' || addressBytes(value.trim()) === null) {
        throw new InvalidArgumentError(`${key} must be a base58 Solana address`);
    }
    return value.trim();
}

/** A required, non-blank string of at most maxLength characters (trimmed). */
export function requireString(args: Args, key: string, maxLength: number): string {
    const value = args[key];
    if (typeof value !== 'string' || value.trim() === '') {
        throw new InvalidArgumentError(`${key} must be a non-empty string`);
    }
    const trimmed = value.trim();
    if (trimmed.length > maxLength) {
        throw new InvalidArgumentError(`${key} must be at most ${maxLength} characters`);
    }
    return trimmed;
}

/** An optional integer within [min, max]; `fallback` when absent. */
export function optionalInt(
    args: Args,
    key: string,
    { min, max, fallback }: { min: number; max: number; fallback: number },
): number {
    const value = args[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        throw new InvalidArgumentError(`${key} must be an integer from ${min} to ${max}`);
    }
    return value;
}

/** An optional value from a fixed set; `fallback` when absent. */
export function optionalEnum<T extends string>(args: Args, key: string, values: readonly T[], fallback: T): T {
    const value = args[key];
    if (value === undefined || value === null) return fallback;
    const match = values.find((v) => v === value);
    if (match === undefined) throw new InvalidArgumentError(`${key} must be one of: ${values.join(', ')}`);
    return match;
}

/** An optional boolean; `fallback` when absent. */
export function optionalBool(args: Args, key: string, fallback: boolean): boolean {
    const value = args[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'boolean') throw new InvalidArgumentError(`${key} must be a boolean`);
    return value;
}
