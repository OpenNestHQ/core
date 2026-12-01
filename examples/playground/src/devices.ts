import { fileURLToPath } from 'node:url'
import { DeviceRegistry } from '@opennest/devices'
import type { Device } from '@opennest/sdk'

let registry: Promise<DeviceRegistry> | undefined

function getRegistry(): Promise<DeviceRegistry> {
  registry ??= DeviceRegistry.load(
    fileURLToPath(new URL('../inventory.yaml', import.meta.url)),
  )
  return registry
}

export function createPlaygroundRegistry(): Promise<DeviceRegistry> {
  return getRegistry()
}

export async function createPlaygroundDevices(): Promise<Device[]> {
  return (await getRegistry()).getDevices()
}
