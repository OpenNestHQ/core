import { afterEach, describe, it, expect, vi } from 'vitest'
import { CodeBook } from './codes.js'

const forced = vi.hoisted(() => ({ code: undefined as number | undefined }))

// Lets a test pick the code the book draws.
vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    randomInt: ((max: number) =>
      forced.code ?? actual.randomInt(max)) as typeof actual.randomInt,
  }
})

afterEach(() => {
  forced.code = undefined
})

const TTL = 300_000

/** A 6-digit code that differs from the given one. */
function otherThan(code: string): string {
  return code === '000000' ? '000001' : '000000'
}

describe('CodeBook', () => {
  it('issues 6-digit codes', () => {
    const book = new CodeBook()
    // Enough draws that some are below 100000 and must be zero-padded.
    for (let i = 0; i < 500; i++) {
      expect(book.issue(`req-${i}`, TTL)).toMatch(/^\d{6}$/)
    }
  })

  it('verifies once', () => {
    const book = new CodeBook()
    const code = book.issue('req-1', TTL)

    expect(book.verify('req-1', code)).toBe('approved')
    expect(book.verify('req-1', code)).toBe('invalid')
  })

  it('keeps the request open after a wrong code', () => {
    const book = new CodeBook()
    const code = book.issue('req-1', TTL)

    expect(book.verify('req-1', otherThan(code))).toBe('invalid')
    expect(book.verify('req-1', '')).toBe('invalid')
    expect(book.verify('req-1', code)).toBe('approved')
  })

  it('rejects an unknown request', () => {
    expect(new CodeBook().verify('req-1', '000000')).toBe('invalid')
  })

  it('rejects a code from another request', () => {
    const book = new CodeBook()
    const first = book.issue('req-1', TTL)
    let second = book.issue('req-2', TTL)
    while (second === first) second = book.issue('req-2', TTL)

    expect(book.verify('req-2', first)).toBe('invalid')
    expect(book.verify('req-1', second)).toBe('invalid')
  })

  it('replaces the code when a request is issued again', () => {
    const book = new CodeBook()
    const first = book.issue('req-1', TTL)
    let second = book.issue('req-1', TTL)
    while (second === first) second = book.issue('req-1', TTL)

    expect(book.verify('req-1', first)).toBe('invalid')
    expect(book.verify('req-1', second)).toBe('approved')
  })

  it('expires', () => {
    let time = 1_000
    const book = new CodeBook({ now: () => time })
    const early = book.issue('req-1', TTL)
    const late = book.issue('req-2', TTL)

    time = 1_000 + TTL - 1
    expect(book.verify('req-1', early)).toBe('approved')

    time = 1_000 + TTL
    expect(book.verify('req-2', late)).toBe('expired')
    expect(book.verify('req-2', late)).toBe('expired')
  })

  it('release forgets the request', () => {
    const book = new CodeBook()
    const code = book.issue('req-1', TTL)

    book.release('req-1')

    expect(book.verify('req-1', code)).toBe('invalid')
  })

  it.each([undefined, 300_000, 0])(
    'stores no plain code (drawn: %s)',
    drawn => {
      forced.code = drawn
      const book = new CodeBook({ now: () => 0 })
      const code = book.issue('req-1', TTL)

      // Maps serialize as {}, so expand them to see what is really held. The
      // expiry is a number the code may happen to equal (300000 here), so it
      // is checked apart from the rest.
      const expiries: unknown[] = []
      const state = JSON.stringify(book, (key, value: unknown) => {
        if (key === 'expiresAt') {
          expiries.push(value)
          return undefined
        }
        return value instanceof Map ? [...value] : value
      })

      expect(state).toContain('req-1')
      expect(state).not.toContain(code)
      expect(expiries).toEqual([TTL])
    },
  )

  it.each([Number.NaN])(
    'treats a code with a non-finite expiry as expired (ttl %s)',
    ttl => {
      const book = new CodeBook({ now: () => 1_000 })
      const code = book.issue('req-1', ttl)

      expect(book.verify('req-1', code)).toBe('expired')
    },
  )
})
