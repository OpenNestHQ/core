import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkTrusted, untrustedReason } from './trust.js'

describe('untrustedReason', () => {
  it('trusts a directory owned by the current user, not writable by others', () => {
    expect(untrustedReason('/d', { mode: 0o40755, uid: 1000 }, 1000)).toBe(
      undefined,
    )
  })

  it('trusts a directory owned by root', () => {
    expect(untrustedReason('/d', { mode: 0o40755, uid: 0 }, 1000)).toBe(
      undefined,
    )
  })

  it('distrusts a directory writable by others', () => {
    expect(untrustedReason('/d', { mode: 0o40757, uid: 1000 }, 1000)).toBe(
      '/d is writable by others',
    )
  })

  it('distrusts a directory owned by another user', () => {
    const reason = untrustedReason('/d', { mode: 0o40755, uid: 1001 }, 1000)
    expect(reason).toBe(
      '/d is owned by uid 1001, not by you (uid 1000) or root',
    )
  })

  it('distrusts a regular file writable by others', () => {
    expect(untrustedReason('/f', { mode: 0o100646, uid: 1000 }, 1000)).toBe(
      '/f is writable by others',
    )
    expect(untrustedReason('/f', { mode: 0o100644, uid: 1000 }, 1000)).toBe(
      undefined,
    )
  })
})

describe('checkTrusted', () => {
  let dir: string | undefined

  afterEach(() => {
    if (dir === undefined) return
    chmodSync(dir, 0o755)
    rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it.skipIf(process.getuid === undefined)(
    'checkTrusted flags a real world-writable directory',
    () => {
      dir = mkdtempSync(join(tmpdir(), 'opennest-trust-'))
      expect(checkTrusted([dir])).toBe(undefined)
      chmodSync(dir, 0o777)
      expect(checkTrusted([dir])).toBe(`${dir} is writable by others`)
    },
  )

  it.skipIf(process.getuid === undefined)(
    'checkTrusted treats a missing path as untrusted',
    () => {
      dir = mkdtempSync(join(tmpdir(), 'opennest-trust-'))
      const missing = join(dir, 'missing')
      expect(checkTrusted([dir, missing])).toBe(
        `cannot check ${missing} (missing)`,
      )
    },
  )

  it.skipIf(process.getuid === undefined || process.getuid() === 0)(
    'checkTrusted treats a path it cannot stat as untrusted',
    () => {
      dir = mkdtempSync(join(tmpdir(), 'opennest-trust-'))
      const inside = join(dir, 'locked', 'file')
      mkdirSync(dirname(inside))
      writeFileSync(inside, '')
      chmodSync(dirname(inside), 0o000)
      try {
        expect(checkTrusted([inside])).toBe(`cannot check ${inside} (EACCES)`)
      } finally {
        chmodSync(dirname(inside), 0o755)
      }
    },
  )
})
