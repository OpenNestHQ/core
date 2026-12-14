// Official plugins by driver name. Used in error messages only: it never loads
// anything.
export const KNOWN_DRIVER_PLUGINS: Readonly<Record<string, string>> = {
  homeassistant: '@opennest/plugin-homeassistant',
}

export function unknownDriverMessage(
  name: string,
  available: readonly string[],
): string {
  const message = `Unknown driver: "${name}". Available: ${available.join(', ')}`
  const plugin = Object.hasOwn(KNOWN_DRIVER_PLUGINS, name)
    ? KNOWN_DRIVER_PLUGINS[name]
    : undefined
  if (plugin === undefined) return message
  return [
    message,
    `Driver "${name}" is provided by ${plugin}.`,
    'Add it under `plugins:` in the inventory and install it:',
    `  npm install ${plugin}`,
    `  or, with npx: npx -p @opennest/mcp -p ${plugin} opennest-mcp`,
  ].join('\n')
}
