import { describe, it, expect } from 'vitest'
import { parseApprovalSection, RulesConfigError } from '../index.js'

function failure(raw: unknown): RulesConfigError {
  try {
    parseApprovalSection(raw)
  } catch (error) {
    expect(error).toBeInstanceOf(RulesConfigError)
    return error as RulesConfigError
  }
  throw new Error('expected parseApprovalSection to throw')
}

const defaults = { inlineWaitSeconds: 20, defaultApprovers: [], channels: {} }

describe('parseApprovalSection', () => {
  it('gives the defaults for an empty or absent section', () => {
    expect(parseApprovalSection({})).toEqual(defaults)
    expect(parseApprovalSection(undefined)).toEqual(defaults)
    expect(parseApprovalSection(null)).toEqual(defaults)
  })

  it('parses a full section and keeps the channel order', () => {
    const section = parseApprovalSection({
      inlineWaitSeconds: 0,
      defaultApprovers: ['alice', 'bob'],
      channels: {
        zeta: { mode: 'code' },
        homeassistant: {
          approvers: { alice: 'notify.mobile_app_alice' },
          codeTtlSeconds: 300,
        },
      },
    })
    expect(section).toEqual({
      inlineWaitSeconds: 0,
      defaultApprovers: ['alice', 'bob'],
      channels: {
        zeta: { mode: 'code' },
        homeassistant: {
          approvers: { alice: 'notify.mobile_app_alice' },
          codeTtlSeconds: 300,
        },
      },
    })
    expect(Object.keys(section.channels)).toEqual(['zeta', 'homeassistant'])
  })

  it.each(['defaults', 'rules', 'homeassistant'])(
    'rejects the removed key %s with a pointer to middlewares',
    key => {
      const error = failure({ [key]: {} })
      expect(error.path).toBe(`approval.${key}`)
      expect(error.message).toBe(
        `approval.${key}: removed: approvals come only from "use: approve" entries in middlewares; channel settings go under approval.channels.<name>`,
      )
    },
  )

  it.each([
    [{ foo: true }, 'approval.foo'],
    [[], 'approval'],
    ['on', 'approval'],
    [{ inlineWaitSeconds: -1 }, 'approval.inlineWaitSeconds'],
    [{ inlineWaitSeconds: '20' }, 'approval.inlineWaitSeconds'],
    [{ inlineWaitSeconds: Infinity }, 'approval.inlineWaitSeconds'],
    [{ defaultApprovers: 'alice' }, 'approval.defaultApprovers'],
    [{ defaultApprovers: ['alice', ''] }, 'approval.defaultApprovers[1]'],
    [{ defaultApprovers: [3] }, 'approval.defaultApprovers[0]'],
    [{ channels: [] }, 'approval.channels'],
    [{ channels: 'homeassistant' }, 'approval.channels'],
  ])('%j fails at %s', (raw, path) => {
    const error = failure(raw)
    expect(error.path).toBe(path)
    expect(error.message.startsWith(`${path}: `)).toBe(true)
  })
})
