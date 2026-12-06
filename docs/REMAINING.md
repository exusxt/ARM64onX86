# Remaining work

Status after the first-run automation and embedded-console fixes. The app now
does the whole first run from one button, and the guest is displayed inside the
app window instead of a separate QEMU window.

## Done

- **One-click setup** (`Dashboard → Install Windows 11 ARM64 for me`): detects or
  installs QEMU, downloads the Windows 11 ARM64 ISO, creates the VM and its disk,
  starts the unattended install and opens the console. Restartable, skips finished
  steps, reports progress through `setup:event`.
- **Automatic boot switch**: while the install ISO is attached the VM boots
  `order=dc`; a QMP watcher presses Space on the UEFI boot prompt until the first
  guest reset, then sends `boot_set c` and marks the VM as installed, so Setup's
  reboot continues from the disk instead of starting over.
- **Embedded console**: `vnc.ts` implements RFB 3.8, raw + desktop-size encodings,
  dirty-rect updates, and keyboard/mouse input on a loopback-only port. The
  Viewer paints it on a canvas, converts BGRX→RGBA and maps buttons/keys.
- **Defaults corrected**: `virt` (no `highmem`), `max,pauth-impdef=on`, TCG,
  `ramfb`, `usb-storage` disk, `order=dc`/`order=c` boot order.
- Verified against a live QEMU VM: handshake, full 800×600 frame, incremental
  updates after key input, and QEMU injection of the boot prompt key.

## Still missing

### P1 – blocks a clean first install

1. **End-to-end install run.** The VNC path is verified, but a full Windows 11
   ARM64 install has not been watched to completion (needs the 5–6 GB ISO).
   Expected friction: Setup's disk step, the answer file's locale/keyboard pages,
   and the first-logon guest-tools task.
2. **Answer-file coverage.** `autounattend.xml` sets Pro + local account but does
   not pre-answer every regional page; if a page appears the install pauses and
   needs a click in the console. Extend it with `Microsoft-Windows-International-
   Core`/`SetupUILanguage` and verify with a real run.
3. **Guest tools install is unproven.** The tools installer is embedded in the
   answer ISO and launched by a first-logon task; the staged script, silent
   switches and the reboot into a ready desktop need to be observed once.
4. **Disk throughput.** The default USB interface costs speed; add an automatic
   switch to virtio-blk after the guest tools are installed, or migrate the disk.

### P2 – polish and robustness

5. **Console performance.** Raw-only encoding means ~1.9 MB per full frame on
   loopback. Add `zrle`/`tight` decoding (or RLE) and skip unchanged frames.
6. **Console features.** No clipboard, no zoom/fit-to-window, no full-screen,
   no reconnect backoff UI, no multi-monitor, no cursor shape handling.
7. **Packaging.** `electron-builder.yml`, an icon and the CI/release workflows
   exist and produce NSIS + portable builds, but nothing is code-signed (so
   SmartScreen warns), there is no auto-update, and no uninstaller that removes
   a QEMU install the app performed.
8. **Downloads.** Resume works per file but integrity is not checked (hash or
   server ETag) and an interrupted ISO is re-validated only by size.
9. **Tests.** CI runs `typecheck`, `build` and a packaging pass, but there are no
   unit tests for arg building / RFB framing / answer-file generation yet.
10. **Localisation.** UI is English-only, no i18n scaffolding.
11. **VM management.** No snapshots, disk resize, export/import or clone.
12. **Screenshots.** `docs/screens.png` was removed (it never existed); capture
    real screenshots of the Dashboard and Viewer before publishing.

## Notes for the next session

- QEMU 11 **stops sending framebuffer updates** if the client sends
  `SetPixelFormat`: every update request is then answered with a colour map and
  the console stays black. `vnc.ts` therefore keeps the server's announced
  32bpp BGRX format and must not send that message.
- A static guest screen produces no updates (normal RFB behaviour); the console
  therefore looks frozen until the guest repaints, which is expected.
- Build/verify: `cd gui; npm run typecheck; npm run build`.