import { statSync } from 'node:fs'

const WRITABLE_BY_OTHERS = 0o002

// Why a directory or file cannot be trusted to hold plugin code (ssh-like rule), or
// undefined when it can: not writable by others, owned by you or by root.
export function untrustedReason(
  dir: string,
  stats: { mode: number; uid: number },
  currentUid: number,
): string | undefined {
  if (stats.mode & WRITABLE_BY_OTHERS) return `${dir} is writable by others`
  if (stats.uid !== currentUid && stats.uid !== 0) {
    return `${dir} is owned by uid ${stats.uid}, not by you (uid ${currentUid}) or root`
  }
  return undefined
}

// The reason of the first untrusted path, in order. A path that does not
// exist or cannot be stat-ed is untrusted (fail closed). Always trusted where
// uids do not exist (Windows).
export function checkTrusted(paths: readonly string[]): string | undefined {
  if (process.getuid === undefined) return undefined
  const currentUid = process.getuid()
  for (const path of paths) {
    let stats
    try {
      stats = statSync(path, { throwIfNoEntry: false })
    } catch (error) {
      return `cannot check ${path} (${errorCode(error) ?? 'missing'})`
    }
    if (stats === undefined) return `cannot check ${path} (missing)`
    const reason = untrustedReason(path, stats, currentUid)
    if (reason !== undefined) return reason
  }
  return undefined
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined
  }
  return typeof error.code === 'string' ? error.code : undefined
}
