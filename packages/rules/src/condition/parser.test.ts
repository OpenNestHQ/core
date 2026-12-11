import { describe, it, expect } from 'vitest'
import { parseCondition, RuleSyntaxError } from './parser.js'

function columnOf(source: string): number {
  try {
    parseCondition(source)
  } catch (error) {
    expect(error).toBeInstanceOf(RuleSyntaxError)
    return (error as RuleSyntaxError).column
  }
  throw new Error(`expected ${source} to be rejected`)
}

describe('parseCondition', () => {
  it('parses comparisons, lists, between and boolean operators', () => {
    expect(parseCondition('device.type == thermostat')).toMatchObject({
      kind: 'compare',
      op: '==',
      left: { kind: 'var', name: 'device.type' },
      right: {
        kind: 'literal',
        value: { type: 'string', value: 'thermostat' },
      },
    })
    expect(parseCondition('value >= -2.5')).toMatchObject({
      kind: 'compare',
      op: '>=',
      right: { kind: 'literal', value: { type: 'number', value: -2.5 } },
    })
    expect(parseCondition('device.type in [tv, speaker]')).toMatchObject({
      kind: 'in',
      negated: false,
      left: { kind: 'var', name: 'device.type' },
      right: {
        kind: 'list',
        items: [
          { type: 'string', value: 'tv' },
          { type: 'string', value: 'speaker' },
        ],
      },
    })
    expect(parseCondition('device.room not in [kitchen]')).toMatchObject({
      kind: 'in',
      negated: true,
    })
    expect(parseCondition('vip in device.tags')).toMatchObject({
      kind: 'in',
      left: { kind: 'literal', value: { type: 'string', value: 'vip' } },
      right: { kind: 'var', name: 'device.tags' },
    })
    expect(parseCondition('time between 22:00 and 07:00')).toMatchObject({
      kind: 'between',
      subject: { kind: 'var', name: 'time' },
      low: { kind: 'literal', value: { type: 'time', value: 22 * 60 } },
      high: { kind: 'literal', value: { type: 'time', value: 7 * 60 } },
    })
    expect(parseCondition('date == 2026-12-24')).toMatchObject({
      right: { kind: 'literal', value: { type: 'date', value: '2026-12-24' } },
    })
    expect(parseCondition('args.speed > 3')).toMatchObject({
      left: { kind: 'arg', name: 'speed' },
    })
    expect(
      parseCondition(
        'action == set and not (property == power or method == open)',
      ),
    ).toMatchObject({
      kind: 'and',
      left: { kind: 'compare' },
      right: { kind: 'not', operand: { kind: 'or' } },
    })
  })

  it('applies precedence: not > and > or, parentheses override', () => {
    expect(
      parseCondition('action == set or action == read and property == power'),
    ).toMatchObject({
      kind: 'or',
      left: { kind: 'compare' },
      right: { kind: 'and' },
    })
    expect(
      parseCondition('not action == set and property == power'),
    ).toMatchObject({
      kind: 'and',
      left: { kind: 'not', operand: { kind: 'compare' } },
      right: { kind: 'compare' },
    })
    expect(
      parseCondition('(action == set or action == read) and property == power'),
    ).toMatchObject({
      kind: 'and',
      left: { kind: 'or' },
      right: { kind: 'compare' },
    })
  })

  it('accepts the closed vocabularies of action and weekday', () => {
    expect(() =>
      parseCondition('weekday in [mon, tue, wed, thu, fri, sat, sun]'),
    ).not.toThrow()
    expect(() =>
      parseCondition('action in [set, increment, read, invoke]'),
    ).not.toThrow()
    expect(() =>
      parseCondition("weekday != 'sun' and action == set"),
    ).not.toThrow()
  })

  it('lists the allowed values of a closed vocabulary', () => {
    expect(() => parseCondition('weekday == monday')).toThrow(
      /mon, tue, wed, thu, fri, sat, sun/,
    )
    expect(() => parseCondition('action == write')).toThrow(
      /set, increment, read, invoke/,
    )
  })

  it('treats unknown bare words as string literals', () => {
    expect(parseCondition('device.type == thermostat')).toMatchObject({
      right: {
        kind: 'literal',
        value: { type: 'string', value: 'thermostat' },
      },
    })
    expect(parseCondition('device.id == foo.bar-1')).toMatchObject({
      right: { kind: 'literal', value: { type: 'string', value: 'foo.bar-1' } },
    })
  })

  it('accepts quoted strings with spaces', () => {
    expect(parseCondition(`device.room == 'living room'`)).toMatchObject({
      right: {
        kind: 'literal',
        value: { type: 'string', value: 'living room' },
      },
    })
    expect(parseCondition('device.name == "Desk and lamp"')).toMatchObject({
      right: {
        kind: 'literal',
        value: { type: 'string', value: 'Desk and lamp' },
      },
    })
  })

  it.each([
    ['device.type ==', 15],
    ['device.typ == tv', 1],
    ['time > 5', 1],
    // a number-like bare word is rejected where it stands
    ['time between 22h00 and 07:00', 14],
    ['args == 3', 1],
    ['args. == 3', 1],
    ['device == tv', 1],
    ['device.type < 3', 1],
    ['time == 25:00', 9],
    ['date == 2026-02-30', 9],
    ['device.tags == vip', 1],
    ['vip in device.type', 8],
    ['(action == set', 15],
    ['action == set )', 15],
    ["device.room == 'open", 16],
    ['action set', 8],
    ['action == set or', 17],
    ['', 1],
    ['action == ==', 11],
    ['action # set', 8],
    // closed vocabularies: a misspelled value would never match
    ['weekday == monday', 12],
    ['weekday == Mon', 12],
    ['weekday != sunday', 12],
    ['action == write', 11],
    ['write == action', 1],
    ['action in [set, write]', 17],
    ['weekday not in [sat, Sun]', 22],
    // number-like words that are not numbers, times or dates
    ['value == 21.', 10],
    ['value == 1e5', 10],
    ['value == -2x', 10],
    ['value == +3', 10],
    ['date == 2026-12-24T10', 9],
  ])(
    'reports unknown variables and impossible comparisons with a column (%s)',
    (source, column) => {
      expect(columnOf(source)).toBe(column)
    },
  )

  it.each([
    ['proprety == temperature', 1],
    ['methd == unlock', 1],
    ['weekdy == sat', 1],
    ['not (proprety == temperature)', 6],
    ['foo in [a, b]', 1],
    ['bar not in [a, b]', 1],
    ['5 between 1 and 10', 1],
    ['action == set and 3 < 4', 19],
  ])('rejects a comparison between two literals (%s)', (source, column) => {
    let error: unknown
    try {
      parseCondition(source)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(RuleSyntaxError)
    expect((error as RuleSyntaxError).column).toBe(column)
    expect((error as RuleSyntaxError).message).toBe(
      `compares two literals; did you mean a variable? (known: device.id, device.type, device.room, device.name, device.tags, device.owners, action, property, method, value, args.<name>, time, weekday, date) (column ${column})`,
    )
  })

  it('still accepts comparisons with a variable on either side', () => {
    expect(() => parseCondition('property == temperature')).not.toThrow()
    expect(() => parseCondition('thermostat == device.type')).not.toThrow()
    expect(() => parseCondition('args.level > 3')).not.toThrow()
    expect(() => parseCondition('vip in device.tags')).not.toThrow()
    expect(() => parseCondition('22 between value and 30')).not.toThrow()
  })
})
