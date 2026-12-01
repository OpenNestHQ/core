import { existsSync, statSync } from 'node:fs'

const WRITABLE_BY_OTHERS = 0o002

// Why a directory cannot be trusted to hold plugin code (ssh-like rule), or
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

// The reason of the first untrusted directory among the existing ones, in
// order. Always trusted where uids do not exist (Windows).
export function checkTrusted(dirs: readonly string[]): string | undefined {
  if (process.getuid === undefined) return undefined
  const currentUid = process.getuid()
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    const reason = untrustedReason(dir, statSync(dir), currentUid)
    if (reason !== undefined) return reason
  }
  return undefined
}
