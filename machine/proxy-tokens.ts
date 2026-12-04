// Per-unit proxy tokens. A run unit may spend the machine's Command Code plan only with a token
// this file minted for it, and the token dies when its unit is stopped.
//
// The tokens live in this process's memory. The proxy (`machine/mastra-server.ts`) and the units
// it starts (`machine/unit-runner.ts`) are the same process, so there is no file to read and
// nothing for an agent to find on disk.

import { randomBytes } from 'node:crypto';

export const DEFAULT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export interface UnitToken {
  token: string;
  unit: string;
  /** null for a token that outlives this process, such as a person's own session token. */
  expiresAt: number | null;
}

export class ProxyTokens {
  private readonly tokens = new Map<string, UnitToken>();

  mint(unit: string, ttlMs = DEFAULT_TOKEN_TTL_MS, now = Date.now()): UnitToken {
    const token: UnitToken = { token: `card-${randomBytes(24).toString('hex')}`, unit, expiresAt: now + ttlMs };
    this.tokens.set(token.token, token);
    return token;
  }

  /** Register a token this process did not make: the operator's own session token. */
  register(token: string, unit: string): UnitToken {
    const entry: UnitToken = { token, unit, expiresAt: null };
    this.tokens.set(token, entry);
    return entry;
  }

  check(token: string, now = Date.now()): UnitToken | null {
    const found = this.tokens.get(token);
    if (!found) return null;
    if (found.expiresAt !== null && found.expiresAt <= now) {
      this.tokens.delete(token);
      return null;
    }
    return found;
  }

  revoke(token: string): boolean {
    return this.tokens.delete(token);
  }

  revokeUnit(unit: string): number {
    let revoked = 0;
    for (const [token, entry] of this.tokens) {
      if (entry.unit !== unit) continue;
      this.tokens.delete(token);
      revoked += 1;
    }
    return revoked;
  }

  get size(): number {
    return this.tokens.size;
  }
}

export const proxyTokens = new ProxyTokens();
