# ARM64onX86

Run **Windows 11 on ARM64** virtual machines on **x86 / x64 Windows PCs**, using
QEMU's full-system emulation. ARM64onX86 is a small desktop app that handles
the awkward parts for you:

- sets the whole first run up from **one button**: installs **QEMU for Windows**,
  resolves and downloads Microsoft's **official Windows 11 ARM64 ISO**, creates
  the VM and its **qcow2 virtual disk**, and boots the unattended installer,
- shows the guest **inside the app window** (embedded VNC console with keyboard
  and mouse), not in a separate QEMU window,
- installs Windows **without typing anything** (answer file + automatic boot
  prompt handling) and switches the VM to boot from its disk after Setup's
  first restart,
- streams live **QEMU console output** to a log you can export.

What is still missing is tracked in [docs/REMAINING.md](docs/REMAINING.md).

> **Reality check:** ARM64 guests run through full TCG emulation on x86 hosts.
> It works, but it is slow — think 2–4× slower than native. Boot takes a while
> and heavy apps will feel sluggish. Use a real ARM machine for real work; use
> this to test, demo, or run ARM64 builds without owning ARM hardware.

---

## Requirements

- Windows 10/11, **x64** host. (QEMU for Windows ships only x64 binaries.)
- ~16 GB free disk space for the app downloads plus your virtual disks.
- 8 GB RAM recommended (each VM needs 4–8 GB of its own).
- Internet access the first time you use the Downloads screen.
- Admin rights only if you install QEMU to Program Files (one-time UAC prompt).

## Quick start

1. Open the app and press **Install Windows 11 ARM64 for me** on the Dashboard.
   The button walks through the whole first run and reports progress:
   - downloads and silently installs **QEMU** if it is missing (one-time UAC prompt),
   - downloads Microsoft's **Windows 11 ARM64 ISO** (≈ 5–6 GB, resumable),
   - creates a VM with a virtual disk and the correct ARM64 UEFI firmware,
   - starts the unattended install and opens the embedded console.
2. The console opens **inside the app window**. Windows Setup partitions the disk
   and installs Windows **Pro** (generic key, unactivated) with a local account —
   nothing has to be typed.
   - The answer ISO is attached as the VM's **first** optical drive: Setup only
     reads `autounattend.xml` from the drive that carries the installation media.
   - Which edition gets installed is read from the image itself (Windows 11 Pro
     is image 6 on Microsoft's multi-edition ARM64 ISO, single-edition images
     only have 1). It is shown as *Edition (install.wim index)* in the VM
     settings; a wrong index makes Setup stop with `0x80070001 - 0x40030`.
3. When Setup restarts after applying the image, the app switches the machine to
   boot from its virtual disk and records that VM as *installed*, so later boots
   go straight to Windows.
   - Automatic setup downloads the **QEMU guest tools** beforehand and embeds
     them in the answer-file ISO, so at first logon the drivers, the `QEMU-GA`
     agent and the SPICE agent install themselves silently. The VM reboots once
     into a ready desktop. Sign in with the account shown in the app — nothing
     has to be installed by hand.
   - Before reusing an existing install, setup checks the installed QEMU build
     and the downloaded tools against what upstream publishes and updates them
     if they are out of date.
   - The guest tools installer is served by the app itself
     (`http://10.0.2.2:49731/`) and is also carried on the answer ISO, so the
     first-logon script has two independent sources.
   - Once the guest agent answers, the app copies `setup.log` out of Windows
     (and, if the image was never applied, an excerpt of Windows Setup's own
     log) into its log file, so a failed install says why it failed.

The same steps still work one at a time from **Downloads** and **Virtual Machines →
New VM** if you prefer to drive them yourself. New VMs use the **USB** disk
interface and the **embedded (VNC)** display by default, so Windows Setup always
sees the disk and the guest never opens its own window.

## Embedded console

Every VM with the **Embedded (VNC)** display runs headless: QEMU serves its
framebuffer on a loopback VNC port that only this app connects to, and the app
paints it on a canvas in the **Viewer** screen.

- Click inside the canvas once to give it keyboard focus; then type normally.
  (Clicking the canvas does not "grab" the host mouse — the guest follows the
  pointer position while a button is held.)
- Mouse buttons are translated from browser values to RFB values, and the
  framebuffer is BGRA→RGBA converted before it is drawn.
- If the guest changes resolution, the canvas resizes with it.
- **Fullscreen**: the *Fullscreen* button in the console header fills the screen
  with the guest. Press **Esc** or the on-screen *Exit fullscreen* button to
  come back; pointer input stays aligned with the guest in fullscreen.
- Closing the Viewer does not stop the VM; the console reconnects when reopened.
- The app window itself is frameless: drag it by the title bar, double-click the
  title bar to maximise, and use the three buttons top right.

Choose another display mode (GTK/SDL) in the VM settings to get a separate QEMU
window instead.

## First boot & install notes

- The VM boots into **UEFI**, not legacy BIOS. Windows 11 ARM64 only supports UEFI,
  so this is already configured for you.
- TCG emulation is single host process; **4 CPUs and 4 GB RAM** are the sweet spot.
- With **Automatic setup** disabled, the install is manual: attach the *virtio-win
  drivers ISO* in the VM settings if the disk interface is `virtio`, and *Load
  driver* during Setup's disk step. The **USB** interface never needs that.
- Networking is QEMU user-mode (NAT) with the **virtio-net** driver; the automatic
  install provides it, otherwise install the virtio-net ARM64 driver from virtio-win
  after first boot for fast networking.
- For existing VMs, download **QEMU guest tools** on the Downloads screen and click
  *Install guest tools* — the app serves the installer to the VM and writes a
  one-command script; run it as Administrator inside Windows.

## File exchange with the guest

Windows can't read the VM's qcow2 disk directly, and SMB shares are slow. For fast
file transfer ARM64onX86 provisions a **VHDX** "data disk":

1. On the **Downloads** screen, click *Create data VHDX* — pick a folder, name and
   size. The file grows as you use it.
2. In the VM's settings, attach it under *Additional data VHDX* (browse to the file)
   and pick an interface. `virtio` is fast but needs the virtio-win ARM64 driver;
   `USB` works with Windows' inbox storage.
3. Boot the VM once. Inside Windows, run the mount script as **Administrator**:

   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\Users\Public\mount-disk.ps1
   ```

   It initializes the disk, formats it NTFS and assigns a drive letter. Run it only
   the first time; afterwards the disk is already online.

4. On the host, stop the VM and **double-click the .vhdx** — Windows Explorer mounts
   it natively. Read or drop files in, eject, and boot again.

The mount script is saved to your downloads folder with *Save mount script* (same
screen), or you can copy it from `tools/mount-disk.ps1`. The **Guest Panel**
(`tools/overlay/index.html`, just open it in a browser inside the guest) shows the
host gateway address (`10.0.2.2`) for SMB shares and re-displays these instructions.

## The Downloads screen

| Item | What it is | When you need it |
| --- | --- | --- |
| QEMU for Windows | The emulator (required) | First run |
| Windows 11 ARM64 ISO | Microsoft's official ARM64 install media | Before installing Windows |
| virtio-win drivers ISO | Fast paravirtual disk/network drivers | For virtio disk/network in the guest |
| QEMU guest tools | All drivers + the QEMU guest agent in one installer | Recommended for daily use |

The Windows 11 link is resolved **live** through Microsoft's software-download
connector (session whitelisting + SKU lookup), so it always points at the current
signed URL for the requested language — no stale mirrors. If Microsoft rate-limits
you, the screen shows their message; wait a moment and retry, or grab the same ISO
from the *software-download/windows11arm64* page in a browser and point the VM at it.

virtio-win files live on fedorapeople.org, which is now protected by an **Anubis**
proof-of-work anti-bot gate. The app solves that challenge automatically
(SHA-256 PoW, a few tens of milliseconds) and downloads with the resulting session
cookie, so no browser round-trip is needed. If the gate ever changes its protocol,
the download falls back to a clear "download manually" message instead of writing
the challenge page into the file.

All downloads stream into `%APPDATA%\ARM64onX86\downloads\` with progress and
resume support. Opening the screen checks every component against what upstream
publishes now — the installed QEMU build against the newest official installer,
and the virtio/guest-tools file sizes against the server — and marks anything
out of date instead of silently keeping stale tools.

## Keeping the app up to date

Installed builds update themselves: on launch (and every four hours) the app
checks **GitHub Releases**, downloads a newer version in the background and
offers to restart into it. **Settings → App updates** shows the status and has a
*Check now* button. VMs, downloads and settings live in `%APPDATA%` and are kept
across updates. The portable `.exe` does not self-update; use the Setup
installer for automatic updates.

## Settings

- **QEMU path** — leave empty to auto-detect (`PATH`, `C:\Program Files\QEMU\qemu-system-aarch64.exe`,
  and other common folders are probed).
- **Default VM folder** — where new virtual disks go (`%APPDATA%\ARM64onX86\vms` by default).

## Project layout

```
gui/                     Electron + React + Tailwind app
  src/main/              Electron main process
    downloads.ts         download engine (QEMU, Win11 ARM64 ISO, virtio-win)
    anubis.ts            Anubis PoW solver for fedorapeople.org downloads
    unattend.ts          automatic-install ISO (autounattend.xml + guest tools)
    qemu.ts              QEMU detection, arg building, process manager
    qemuConsts.ts        shared constants (firmware name, file names)
    vnc.ts               RFB/VNC client that receives the embedded framebuffer
    vms.ts               persistent VM library (userData/app.json, vms.json)
    index.ts             window lifecycle, automatic setup, IPC surface
  src/preload/           contextBridge → window.api
  src/renderer/src/      React UI (Dashboard, VMs, Downloads, Console, Settings)
  src/renderer/src/screens/Viewer.tsx   embedded console canvas + input bridge
  src/shared/types.ts    the IPC contract, shared by main/preload/renderer
tools/                   host + guest helper scripts (VHDX provisioning, mount)
  mount-disk.ps1         guest-side script that formats + mounts the data VHDX
  overlay/index.html     guest "Guest Panel" page (host gateway, instructions)
```

## VM defaults

| Setting | Default | Notes |
| --- | --- | --- |
| Machine | `virt` | ARM64 "virt" platform (no `highmem`, matching the working recipe) |
| CPU | `max,pauth-impdef=on` | `pauth-impdef=on` is required, otherwise Windows' boot manager dead-loops under TCG |
| Accel | `tcg` | WHPX cannot run ARM64 guests here, so TCG is the only working choice; the Dashboard can install or uninstall the WHPX Windows feature for experiments |
| UEFI | `edk2-aarch64-code.fd` | ships with QEMU; per-VM writable `vars` copy |
| Display | Embedded (VNC) | `ramfb` framebuffer on `127.0.0.1`, painted in the app's Viewer |
| Network | user NAT | `virtio-net-pci` |
| Disk | qcow2, `usb-storage` | `virtio-blk-pci` once the guest tools are installed |
| Boot order | `order=dc` → `order=c` | ISO first while installing, disk afterwards |

## Build & develop

```powershell
cd gui
npm install
# Electron's binary is downloaded by a postinstall; if your npm blocks scripts:
node node_modules/electron/install.js
npm run typecheck   # tsc for main+preload and renderer
npm run dev         # hot-reload development
npm run build       # production build to out/
npm run dist:win    # package an installer with electron-builder
```

> Note: on fresh clones, `npm install` may print a warning that esbuild's or
> Electron's postinstall scripts were not run. Run the scripts manually with
> `node node_modules/electron/install.js` (see above); esbuild's binary is
> resolved automatically by Vite on first build.

## Troubleshooting

- **"QEMU could not start"** — the log is on the **Console** screen. A common
  cause is a path containing commas; quote custom `file=` args if you add your own.
- **Windows Setup cannot find disks** — see "First boot & install notes" (virtio
  drivers or the USB interface).
- **Boot hangs on a black screen** — give TCG time; first boot can take minutes.
  Check the Console log for `fatal` lines.
- **The embedded console stays black** — click once inside the canvas to give it
  focus, then press a key (UEFI waits for input). If nothing appears, check that
  the VM uses the *Embedded (VNC)* display and that no other VNC client is
  attached to its loopback port; the console reconnects when you reopen it.
- **Windows Setup restarts and starts over** — the VM is still marked as not
  installed, so `-boot order=dc` prefers the ISO again. Tick *Installed* in the
  VM settings, or start it once from the app so the automatic boot switch can run.
- **Downloads screen says Microsoft rejected the request** — Microsoft throttles
  bursts of automated requests. Wait ~a minute and retry.
- **I have QEMU already** — just set its path in Settings; detection also scans
  `C:\qemu` and your `PATH`.
- **WHPX is askew** — the Dashboard's WHPX tile shows *Install WHPX (Optional)* or
  *Uninstall WHPX* depending on the state of the Windows optional feature
  *Windows hypervisor platform*. Both directions run
  `dism /online /enable-feature /featurename:HypervisorPlatform /all /norestart`,
  so they need the app to run as administrator (no UAC prompt is raised for you)
  and Windows has to restart before the change applies. VMs must be stopped
  first, because restarting the platform ends them. Without elevation the tile
  reports an approximate state, sampled from `WinHvPlatform.dll`. WHPX does not
  run ARM64 guests on this QEMU build, so TCG stays the default either way.

## Legal & licensing

- ARM64onX86 is **MIT licensed** (see `LICENSE`).
- It downloads **QEMU** (GPL) and **Windows 11 ARM64 ISOs** from their official
  distribution points, like Rufus/Fido do.
- It does **not** bypass Windows activation or modify Windows itself.
