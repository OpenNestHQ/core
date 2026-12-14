const PATH = 'approval.channels.homeassistant'

/** A failure to read the services; its message never quotes the token. */
class UnreadableServices extends Error {}

/**
 * Checks that the notify service of each approver exists in Home Assistant.
 * A missing service is an error; a list that cannot be read is a warning.
 * No message carries the token.
 */
export async function verifyNotifyServices(options: {
  url: string
  token: string
  approvers: Record<string, string>
  timeoutMs: number
}): Promise<{ errors: string[]; warnings: string[] }> {
  const entries = Object.entries(options.approvers)
  if (entries.length === 0) return { errors: [], warnings: [] }
  let available: string[]
  try {
    available = await notifyServices(options)
  } catch (error) {
    // Only our own reasons are quoted: anything else could carry the token.
    const reason =
      error instanceof UnreadableServices
        ? error.message
        : 'unexpected answer from Home Assistant'
    return {
      errors: [],
      warnings: [
        `${PATH}: could not check the notify services (${reason}): approvals may fail`,
      ],
    }
  }
  const known = new Set(available)
  const list = available.length === 0 ? 'none' : available.join(', ')
  const errors = entries
    .filter(([, service]) => !known.has(service))
    .map(
      ([person, service]) =>
        `${PATH}.approvers.${person}: ${service} does not exist in Home Assistant (available: ${list})`,
    )
  return { errors, warnings: [] }
}

/** The notify services of Home Assistant, as sorted `notify.<name>`. */
async function notifyServices(options: {
  url: string
  token: string
  timeoutMs: number
}): Promise<string[]> {
  const url = options.url.replace(/\/+$/, '')
  let response: Response
  try {
    response = await fetch(`${url}/api/services`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${options.token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs),
    })
  } catch {
    throw new UnreadableServices('Home Assistant could not be reached')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new UnreadableServices(`Home Assistant answered ${response.status}`)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new UnreadableServices('unexpected answer from Home Assistant')
  }
  return notifyNames(body)
}

function notifyNames(body: unknown): string[] {
  const unexpected = new UnreadableServices(
    'unexpected answer from Home Assistant',
  )
  if (!Array.isArray(body)) throw unexpected
  const names: string[] = []
  for (const entry of body) {
    if (!isRecord(entry) || typeof entry['domain'] !== 'string') {
      throw unexpected
    }
    if (entry['domain'] !== 'notify') continue
    const services = entry['services']
    if (!isRecord(services)) throw unexpected
    names.push(...Object.keys(services).map(name => `notify.${name}`))
  }
  return names.sort()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
