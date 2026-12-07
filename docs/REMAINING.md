# Remaining work

Status after the **0.2.0** release: one-click setup now follows the install
through to a usable desktop, components are checked against upstream, the viewer
has fullscreen, and the app updates itself.

## Done in 0.2.0

- **Setup checks for updates first.** The one-click flow compares the installed
  QEMU build with the newest official installer and updates QEMU when it is
  behind. The Downloads screen also runs the same check on open (and from
  *Check for updates*), covering QEMU, the Windows image and both fedorapeople
  files (size comparison).
- **One-click setup really is unattended.** It downloads the QEMU guest tools
  (virtio drivers + guest agent + SPICE agent) before building the answer ISO,
  passes the virtio driver paths into the WinPE pass when the drivers ISO is
  attached, enables the unattended install on reused VMs, and falls back to the
  USB disk interface when the virtio ISO cannot be fetched. The install then
  installs drivers/tools at specialize + first logon and reboots once into a
  desktop; the app reports the milestone over `setup:event`.
- **Download sizes.** Resolved jobs now carry the real total size (including
  from an Anubis probe), so cards show e.g. `Download (1.2 GB)` instead of
  `0 B`, and a changed upstream file is re-downloaded instead of appended to.
- **Viewer fullscreen.** The console header has a *Fullscreen* button; Esc or
  the on-screen button leaves it. Pointer mapping accounts for the letterboxed
  framebuffer.
- **Auto-updater.** `electron-updater` checks GitHub Releases on launch and every
  four hours, downloads in the background and prompts to restart and install.
  Settings → App updates shows status with a manual *Check now*.

## Still missing

### P1 – needs a real run

1. **End-to-end install run.** The flow is implemented but a complete Windows 11
   ARM64 install (answer file → reboot → specialize driver install → first-logon
   tools install → desktop) has not been watched to completion with the 5–6 GB
   ISO. Verify the guest-tools task in particular.
2. **Update publishing.** The updater needs GitHub Releases with `latest.yml`
   and the `.blockmap` from an electron-builder publish run (`GH_TOKEN`). The
   build generates the files; uploading them is a release step.
3. **Answer-file coverage.** Only the regional pages already listed are
   pre-answered; a page that appears pauses the install (click in the console).
4. **Disk throughput.** The default remains `usb-storage`; the automatic switch
   to virtio-blk after the drivers are installed is not implemented (a wrong
   switch would make an installed VM unbootable).

### P2 – polish and robustness

5. **Console performance.** Raw-only encoding is ~1.9 MB per full frame; add
   `zrle`/`tight` decoding and skip unchanged frames.
6. **Console features.** No clipboard, zoom/fit toggle, reconnect backoff UI,
   multi-monitor or cursor shape handling.
7. **Packaging.** No code signing; the NSIS uninstaller does not remove a QEMU
   install the app performed.
8. **Download integrity.** Resume works per file, but content is verified only
   by size (no hash / ETag).
9. **Tests and CI.** No unit tests for arg building / RFB framing / answer-file
   generation and no pipeline running `typecheck` + `build`.
10. **Localisation.** UI is English-only, no i18n scaffolding.
11. **VM management.** No snapshots, disk resize, export/import or clone.
12. **Screenshots.** Capture real Dashboard/Viewer screenshots before publishing.

## Notes for the next session

- QEMU 11 **stops sending framebuffer updates** if the client sends
  `SetPixelFormat`: every update request is then answered with a colour map and
  the console stays black. `vnc.ts` therefore keeps the server's announced
  32bpp BGRX format and must not send that message.
- A static guest screen produces no updates (normal RFB behaviour); the console
  therefore looks frozen until the guest repaints, which is expected.
- Build/verify/release: `cd gui; npm run typecheck; npm run build; npm run dist:win`.
