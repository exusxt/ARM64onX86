import type { AccelMode } from '../../../shared/types'

/**
 * Which accelerator QEMU will really use. 'auto' follows the app-wide WHPX
 * switch, so a VM created while WHPX was on does not keep asking for it after
 * the user turned it off in Settings.
 */
export function resolveAccel(accel: AccelMode, whpxEnabled: boolean): AccelMode {
  if (accel === 'tcg') return 'tcg'
  return whpxEnabled ? 'whpx' : 'tcg'
}

export function accelLabel(accel: AccelMode, whpxEnabled: boolean): string {
  return resolveAccel(accel, whpxEnabled) === 'whpx' ? 'WHPX' : 'TCG'
}
