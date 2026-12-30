import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * Normalizes a gateway user email address by trimming surrounding whitespace and converting to lowercase.
 *
 * @param email - Raw email address string.
 * @returns The trimmed, lowercase email address.
 */
export function normalizeGatewayEmail(email: string): string {
    return email.trim().toLowerCase();
}

/**
 * Hashes a plaintext gateway password with a random 16-byte salt using `scryptSync` and encodes it as `scrypt$<salt>$<hash>`.
 * Throws an `Error` if `password` is empty.
 *
 * @param password - Non-empty plaintext password to hash.
 * @returns The formatted salted scrypt password hash string.
 */
export function hashGatewayPassword(password: string): string {
    if (password.length === 0) {
        throw new Error('Password must not be empty');
    }
    const salt = randomBytes(16).toString('hex');
    const derived = scryptSync(password, salt, 64).toString('hex');
    return `scrypt$${salt}$${derived}`;
}

/**
 * Verifies a plaintext password against a stored `scrypt$<salt>$<hash>` string using constant-time comparison.
 *
 * @param password - Plaintext password candidate to verify.
 * @param storedHash - Stored salted scrypt hash string from the database.
 * @returns `true` if `password` matches `storedHash`; otherwise `false` (including for malformed or empty inputs).
 */
export function verifyGatewayPassword(password: string, storedHash: string): boolean {
    if (!password || !storedHash) {
        return false;
    }
    const parts = storedHash.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
        return false;
    }
    const salt = parts[1];
    const hashHex = parts[2];
    if (!salt || !hashHex || hashHex.length % 2 !== 0) {
        return false;
    }
    try {
        const expected = Buffer.from(hashHex, 'hex');
        const actual = scryptSync(password, salt, expected.length);
        return expected.length === actual.length && timingSafeEqual(expected, actual);
    } catch {
        return false;
    }
}

/**
 * Generates a cryptographically random base64url-encoded password string from 9 random bytes.
 *
 * @returns A newly generated random password string.
 */
export function generateRandomPassword(): string {
    return randomBytes(9).toString('base64url');
}

/**
 * Generates a cryptographically random claim token code prefixed with `clm_` from 9 random bytes.
 *
 * @returns A newly generated claim token string.
 */
export function generateClaimTokenCode(): string {
    return `clm_${randomBytes(9).toString('base64url')}`;
}
