import { describe, it, expect } from 'vitest'
import { ASSURANCE_LEVELS } from './approval.js'

describe('ASSURANCE_LEVELS', () => {
  it('lists the levels from weakest to strongest', () => {
    expect([...ASSURANCE_LEVELS]).toEqual([
      'client_elicitation',
      'out_of_band_code',
      'device_signature',
    ])
  })
})
