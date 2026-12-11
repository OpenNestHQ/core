export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'

export interface ClockReading {
  /** Minutes since local midnight (0 to 1439). */
  time: number
  weekday: Weekday
  /** Local date, `YYYY-MM-DD`. */
  date: string
}

/** The local time used by `time`, `weekday` and `date` in rule conditions. */
export interface Clock {
  now(): ClockReading
}

export interface ClockOptions {
  /** IANA time zone (e.g. `Europe/Paris`). Default: the machine's. */
  timezone?: string | undefined
  /** Injectable current instant. Default: `() => new Date()`. */
  now?: (() => Date) | undefined
}

const WEEKDAYS: Record<string, Weekday> = {
  Mon: 'mon',
  Tue: 'tue',
  Wed: 'wed',
  Thu: 'thu',
  Fri: 'fri',
  Sat: 'sat',
  Sun: 'sun',
}

/**
 * Creates a clock reading local time in `timezone`.
 * Throws `RangeError` naming the zone when it is not a valid IANA zone.
 */
export function createClock(options: ClockOptions = {}): Clock {
  const { timezone } = options
  const now = options.now ?? (() => new Date())
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat('en-US', {
      ...(timezone === undefined ? {} : { timeZone: timezone }),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    })
  } catch (error) {
    if (error instanceof RangeError) {
      throw new RangeError(`Invalid timezone "${timezone}"`, { cause: error })
    }
    throw error
  }
  return {
    now() {
      const parts: Record<string, string> = {}
      for (const part of format.formatToParts(now()))
        parts[part.type] = part.value
      const hours = Number(parts['hour']) % 24
      const minutes = Number(parts['minute'])
      const weekday = WEEKDAYS[parts['weekday'] ?? '']
      if (weekday === undefined)
        throw new Error(`Unexpected weekday "${parts['weekday']}"`)
      return {
        time: hours * 60 + minutes,
        weekday,
        date: `${parts['year']}-${parts['month']}-${parts['day']}`,
      }
    },
  }
}
