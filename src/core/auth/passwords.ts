import { createCipheriv, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

type PasswordRow = { algorithm: 'scrypt' | 'legacy_scrypt'; password_hash: Buffer; password_salt: Buffer };
type LegacyParameters = { signer: Buffer; separator: Buffer; rounds: number; memoryCost: number };
const nativeParams = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const dummySalt = Buffer.alloc(16);
const dummyHash = Buffer.alloc(32);

function derive(password: string, salt: Buffer, options = nativeParams) {
    return new Promise<Buffer>((resolve, reject) => {
        scrypt(password, salt, 32, options, (error, key) => error ? reject(error) : resolve(key));
    });
}

function base64(value: string, required: boolean) {
    if ((required && !value) || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(value) || value.replace(/=+$/, '').length % 4 === 1) {
        throw new Error('Invalid legacy password parameters.');
    }
    return Buffer.from(value, 'base64');
}

export function legacyParameters(): LegacyParameters {
    const rounds = Number(process.env.HVN_LEGACY_SCRYPT_ROUNDS);
    const memoryCost = Number(process.env.HVN_LEGACY_SCRYPT_MEM_COST);
    const signer = base64(process.env.HVN_LEGACY_SCRYPT_SIGNER_KEY ?? '', true);
    const separator = base64(process.env.HVN_LEGACY_SCRYPT_SALT_SEPARATOR ?? '', false);
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 8 ||
        !Number.isInteger(memoryCost) || memoryCost < 1 || memoryCost > 14 || signer.length > 1024) {
        throw new Error('Invalid legacy password parameters.');
    }
    return { signer, separator, rounds, memoryCost };
}

export async function legacyHash(password: string, salt: Buffer, config: LegacyParameters) {
    const derived = await derive(password, Buffer.concat([salt, config.separator]),
        { N: 2 ** config.memoryCost, r: config.rounds, p: 1, maxmem: 64 * 1024 * 1024 });
    try {
        const cipher = createCipheriv('aes-256-ctr', derived, Buffer.alloc(16));
        return Buffer.concat([cipher.update(config.signer), cipher.final()]);
    } finally {
        derived.fill(0);
    }
}

export async function hashPassword(password: string): Promise<PasswordRow> {
    const salt = randomBytes(16);
    return { algorithm: 'scrypt', password_hash: await derive(password, salt), password_salt: salt };
}

export async function verifyPassword(password: string, row?: PasswordRow) {
    const computed = row?.algorithm === 'legacy_scrypt'
        ? await legacyHash(password, row.password_salt, legacyParameters())
        : await derive(password, row?.password_salt ?? dummySalt);
    const expected = row?.password_hash ?? dummyHash;
    const matches = computed.length === expected.length && timingSafeEqual(computed, expected);
    computed.fill(0);
    return matches && row !== undefined;
}
