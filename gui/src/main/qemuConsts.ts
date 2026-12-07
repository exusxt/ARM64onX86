/** Internal constants shared across the main process. */

/** The accelerator QEMU is started with. WHPX is deliberately absent: an ARM64
 *  guest cannot borrow the x86_64 hypervisor, so it has to be emulated. */
export const ACCEL_ARG = 'tcg,thread=multi'

/** Resolution the virtio-gpu EDID announces, so the guest picks a sharp mode. */
export const GPU_XRES = 1920
export const GPU_YRES = 1080

/** Name of the QEMU system emulator the app drives. */
export const QEMU_BINARY = 'qemu-system-aarch64.exe'

/** Disk image tool shipped with every QEMU install. */
export const QEMU_IMG = 'qemu-img.exe'

/** Firmware file QEMU for Windows ships under its share/ directory. */
export const EDK2_FIRMWARE = 'edk2-aarch64-code.fd'

/** Persistent app settings file name inside userData. */
export const APP_SETTINGS_FILE = 'app.json'

/** Persistent VM library file name inside userData. */
export const VM_LIBRARY_FILE = 'vms.json'

/** Sub-folder of userData where per-VM UEFI var stores live. */
export const VARS_DIR = 'vars'

