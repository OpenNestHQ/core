import { createHash, randomInt, timingSafeEqual } from 'node:crypto'

interface Entry {
  hash: Buffer
  expiresAt: number
}

/**
 * One-time 6-digit codes, one per approval request. Only a hash of each code is
 * kept. Wrong attempts are not counted here: the caller has to limit them.
 */
export class CodeBook {
  private readonly entries = new Map<string, Entry>()
  private readonly now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now
  }

  /** A new code for the request, replacing any earlier one. */
  issue(requestId: string, ttlMs: number): string {
    const code = String(randomInt(1_000_000)).padStart(6, '0')
    this.entries.set(requestId, {
      hash: hashCode(requestId, code),
      expiresAt: this.now() + ttlMs,
    })
    return code
  }

  /** An approved code is consumed: it cannot be used a second time. */
  verify(requestId: string, code: string): 'approved' | 'invalid' | 'expired' {
    const entry = this.entries.get(requestId)
    if (!entry) return 'invalid'
    // Fail closed: an expiry that is not a number (NaN TTL) counts as past.
    if (!(this.now() < entry.expiresAt)) return 'expired'
    if (!timingSafeEqual(entry.hash, hashCode(requestId, code))) {
      return 'invalid'
    }
    this.entries.delete(requestId)
    return 'approved'
  }

  release(requestId: string): void {
    this.entries.delete(requestId)
  }
}

function hashCode(requestId: string, code: string): Buffer {
  return createHash('sha256')
    .update(requestId + code)
    .digest()
}
