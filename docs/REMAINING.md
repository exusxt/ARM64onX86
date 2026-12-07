# Remaining work

Status after the 0.2.x fixes: the first boot now reaches Windows Setup with a
valid answer file, the app diagnoses its own installs, and the window can be
moved again. The list below is what is still open.

## Fixed in 0.2.x

- **The answer file is really read.** The answer ISO is attached as the VM's
  *first* optical drive (all drives stay on `usb-storage`), because Setup only
  reads `autounattend.xml` from the drive that carries the installation media.
  `<RunSynchronousCommand>` registry paths were double-escaped (`HKLMSYSTEMSetup`),
  so every LabConfig bypass failed; they now really set
  `HKLM\SYSTEM\Setup\LabConfig`.
- **The applied image index is detected, not guessed.** Setup installs
  `sources\install.wim` image N. The official multi-edition ARM64 ISO has
  Windows 11 Pro at 6, single-edition media only have 1; asking for a missing
  index is one way to get `0x80070001 - 0x40030` right after Setup starts.
  `readIsoRootFiles()` reads the ISO's root directory and settles the index
  once per image; the VM form exposes it as *Edition (install.wim index)*.
- **Installs explain themselves.** Once the guest agent answers, the app reads
  `C:\ProgramData\ARM64onX86\setup.log` out of Windows; if the image was never
  applied it also reads the tail of `C:\Windows\Panther\setupact.log` and logs
  the interesting lines, so a failed install names its cause in the app log.
- **Setup progress matches reality.** The flow reports `starting` while Setup
  runs, `installing` once Setup restarts into the image apply, and `done` only
  when the guest agent proves the drivers and guest tools are installed.
- **The window can be moved.** The frameless window had no drag region; the
  title bar now sets `-webkit-app-region: drag` and the buttons `no-drag`.
- **WHPX can be installed and uninstalled from the Dashboard.** The tile toggles
  the Windows optional feature *Windows hypervisor platform* through
  `dism /online /enable-feature|/disable-feature /featurename:HypervisorPlatform
  /all /norestart`, refuses while a VM runs, and reports the restart. It needs
  an elevated app and the exact state can only be read elevated; unelevated it
  is inferred from `WinHvPlatform.dll`.
- **WHPX usage is a user choice.** Automatic setup asks TCG or WHPX before it
  starts (skippable for the session), Settings keeps the answer as
  `config.whpxEnabled`, and `effectiveAccel()` turns a VM's `auto` into the
  chosen accelerator, so turning the switch off also takes VMs created earlier
  off a nested-hypervisor path. VM rows show which accelerator they will use.
- **WHPX is reported truthfully, and its QEMU build can be installed from the app.**
  Every Windows ships `WinHvPlatform.dll`, so the DLLs never proved the feature
  existed and the tile offered to *uninstall* something nobody had installed; only
  DISM (elevated) can tell. A second, independent requirement is the QEMU binary:
  `qemu-system-aarch64 -accel help` lists its accelerators instantly. The tile now
  reports both, and when the binary lacks WHPX it offers `Install WHPX-enabled
  QEMU` (the qemu.weilnetz.de installer, downloaded and run silently) or a file
  the user picked. The official Windows installers are built with WHPX; a
  hand-built one is checked for the `WinHvPlatform` shim it links.
- **The WHPX switches stick.** The Settings checkbox saves the moment it is
  clicked (it used to save an empty form before the state came back, so it never
  stayed checked), and the setup prompt shows only the accelerator that will
  really run - TCG means TCG. VM rows and the form resolve *Auto* through the
  same helper as `effectiveAccel()`, so no screen guesses on its own.


## Still missing

### P0 - the install itself

1. **A complete install has not been watched end to end on this host.** The
   answer file, answer-ISO ordering, LabConfig bypasses and the image index are
   in place, but the last observed failure (`0x80070001 - 0x40030`) was never
   confirmed fixed against a real ISO. Boot a VM with automatic setup and watch
   the app log: it now prints the guest setup log or the Setup log excerpt.
2. **Self-elevation for WHPX.** The Dashboard button explains that administrator
   rights are needed but cannot raise a UAC prompt itself; running the app
   elevated (or shipping a scheduled-task/COM shim for `dism`) would make it one
   click. Until then an unelevated app reports the feature as *unknown* instead
   of guessing.
3. **Disk interface.** The default stays `usb-storage`; switching to virtio-blk
   after the drivers are installed is not implemented (a wrong switch makes an
   installed VM unbootable).

### P1 - release plumbing

4. **Update publishing.** `electron-updater` needs GitHub Releases carrying
   `latest.yml` and the `.blockmap` from an electron-builder publish run
   (`GH_TOKEN`); the build writes them, uploading them is a release step.
5. **Code signing.** The NSIS installer and the app are unsigned; Windows shows
   SmartScreen warnings.

### P2 - polish

6. **Console performance.** The colour conversion now happens once in the main
   process (the renderer only copies scanlines) and QEMU is asked for lossless,
   non-adaptive dirty rectangles. A full-frame repaint is still ~8 MB of
   `raw` pixels per frame because `zlib`/`zrle` decoding is not implemented; zlib
   is available in the main process, so the payload could be compressed there
   and inflated in the renderer with a bundled inflater (`node:zlib` does not
   exist in the renderer; bundling one, e.g. `fflate`, or moving the canvas
   into the main process, is the way).
7. **Console features.** No clipboard, zoom/fit toggle, reconnect backoff UI,
   multi-monitor or cursor shape handling.
8. **Answer-file coverage.** Only the regional/account pages already listed are
   pre-answered; a page that still appears pauses the install (click in the
   console, or extend the answer file).
9. **Download integrity.** Resume works per file, content is verified by size
   only (no hash / ETag).
10. **Tests.** No unit tests for arg building, RFB framing, the answer file or
   the ISO writer/reader, and no CI coverage of the installer flow.
11. **Localisation.** UI is English-only, no i18n scaffolding.
12. **VM management.** No snapshots, disk resize, export/import or clone.

## Notes for the next session

- QEMU 11 **stops sending framebuffer updates** if the client sends
  `SetPixelFormat`: every update is then answered with a colour map and the
  console stays black. `vnc.ts` keeps the announced 32bpp BGRX format and must
  not send that message.
- A static guest screen produces no updates (normal RFB behaviour), so the
  console looks frozen until the guest repaints.
- The guest tools installer is served by the app on port 49731 for the guest
  (`http://10.0.2.2:49731/virtio-win-guest-tools.exe`) and is also carried on
  the answer ISO, so the first-logon script has two independent sources.
- Build/verify/release: `cd gui; npm run typecheck; npm run build; npm run
  dist:win`.