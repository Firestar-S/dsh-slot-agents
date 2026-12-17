import { createHash } from 'node:crypto';

export const rawHash = bytes => createHash('sha256').update(bytes).digest('hex');
export const HEX64 = /^[a-f0-9]{64}$/;
export const isHex64 = value => typeof value === 'string' && HEX64.test(value);
export const isRevision = value => Number.isSafeInteger(value) && value >= 1;
