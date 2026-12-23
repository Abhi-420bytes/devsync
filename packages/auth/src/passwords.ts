import { hash, verify } from '@node-rs/argon2';

/** Argon2id with the OWASP baseline (ARCHITECTURE §5.1). */
export interface PasswordParams {
  memoryCost: number;
  timeCost: number;
  parallelism: number;
}
export const DEFAULT_PASSWORD_PARAMS: PasswordParams = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;

export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN) return `Password must be at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `Password must be at most ${PASSWORD_MAX} characters`;
  return null;
}

export class PasswordHasher {
  #dummy: Promise<string> | undefined;

  constructor(private readonly params: PasswordParams = DEFAULT_PASSWORD_PARAMS) {}

  hash(password: string): Promise<string> {
    return hash(password, this.params);
  }

  /** Never throws; false for a wrong password or malformed hash. */
  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await verify(passwordHash, password);
    } catch {
      return false;
    }
  }

  /** Spend the same time as a real check when the account doesn't exist, so login timing doesn't reveal accounts. */
  async verifyDummy(password: string): Promise<false> {
    this.#dummy ??= this.hash('devsync-dummy-password-for-timing');
    await this.verify(await this.#dummy, password);
    return false;
  }
}
