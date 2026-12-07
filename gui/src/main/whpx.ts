/**
 * What QEMU's own manual says about WHPX (www.qemu.org/docs/master/system/whpx.html),
 * kept as reference for anyone touching the accelerator code:
 *
 * - WHPX is QEMU's accelerator backend for the Windows Hypervisor Platform, the
 *   Windows API for third-party hypervisors on top of Hyper-V. It accelerates
 *   x86_64 and arm64 guests (each on its own architecture).
 * - It needs the optional feature HypervisorPlatform:
 *     DISM /online /Enable-Feature /FeatureName:HypervisorPlatform /All
 *   (client Windows also exposes it as Windows Features > optionalfeatures.exe).
 * - Minimum OS versions: x86_64 Windows 10 2004+, arm64 Windows 11 24H2 with
 *   the April 2025 optional updates or May 2025 security updates (older 24H2
 *   shipped a pre-release WHPX API that QEMU rejects).
 * - arm64 guests want '-M virt -cpu host' and a linear framebuffer (ramfb, USB
 *   xhci); '-device virtio-gpu-pci' only works for non-Windows guests.
 * - '-accel whpx,ssd=off' drops the separate security domain (the BTB flush on
 *   guest entry/exit) for a significant MMIO speed-up, at some risk.
 * - '-M kernel-irqchip=' is a debugging option; normal operation must not set
 *   it. This app used to force 'kernel-irqchip=off' on every WHPX run and no
 *   longer does.
 *
 * What that means for this app: WHPX cannot run an ARM64 guest on an x86_64 PC
 * (there is no nested hypervisor to borrow), so the guest stays on TCG. The app
 * therefore no longer offers WHPX - neither the feature toggle nor a special
 * QEMU build - instead of promising acceleration it cannot deliver.
 */

export {}
