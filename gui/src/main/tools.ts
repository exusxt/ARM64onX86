/**
 * Helper tools that ship with the app: the guest-side VHDX mount script and
 * the QEMU guest-tools installer flow. Script text is embedded so it works
 * identically in dev and in a packaged build; files are written to the
 * downloads folder on demand.
 */
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import type { OpResult } from '../shared/types'

export const MOUNT_SCRIPT_FILENAME = 'mount-disk.ps1'
export const INSTALL_GUEST_TOOLS_FILENAME = 'install-guest-tools.ps1'

/** Run inside the Windows 11 ARM64 guest to bring the attached VHDX online. */
export const MOUNT_SCRIPT = `# mount-disk.ps1 - ARM64onX86 guest tool
#
# Run this INSIDE the Windows 11 ARM64 guest (as Administrator) to bring a
# provisioned VHDX online. ARM64onX86 attaches the VHDX as a second virtual
# disk; Windows boots with it offline/unallocated, and this script initializes
# it, creates an NTFS volume and assigns a drive letter.
#
# Usage:   powershell -ExecutionPolicy Bypass -File mount-disk.ps1
#          powershell -ExecutionPolicy Bypass -File mount-disk.ps1 -DiskNumber 1
#
# To write files from the host afterwards, stop the VM and double-click the
# VHDX on the host - Windows mounts it natively in Explorer.

[CmdletBinding()]
param([int]$DiskNumber = -1)

$ErrorActionPreference = 'Stop'

$disks = Get-Disk
if (-not $disks) {
    Write-Host 'No disks were found. Is the VM running?' -ForegroundColor Yellow
    exit 1
}

if ($DiskNumber -ge 0) {
    $targets = @($disks | Where-Object { $_.Number -eq $DiskNumber })
} else {
    $targets = @($disks | Where-Object { -not $_.PartitionStyle -or $_.PartitionStyle -eq 'RAW' })
}

if (-not $targets) {
    Write-Host 'No unpartitioned disks found. The VHDX may already be mounted.' -ForegroundColor Yellow
    Write-Host 'Attached disks:'
    $disks | Format-Table Number, FriendlyName, PartitionStyle, OperationalStatus
    exit 0
}

foreach ($d in $targets) {
    Write-Host "Configuring disk $($d.Number) ($($d.FriendlyName))..." -ForegroundColor Cyan
    $d | Set-Disk -IsOffline $false
    $d | Set-Disk -IsReadOnly $false
    if (-not $d.PartitionStyle -or $d.PartitionStyle -eq 'RAW') {
        $d | Initialize-Disk -PartitionStyle GPT
        $part = New-Partition -DiskNumber $d.Number -UseMaximumSize -AssignDriveLetter
        Format-Volume -DriveLetter $part.DriveLetter -FileSystem NTFS -NewFileSystemLabel 'ARM64 VHDX' -Confirm:$false | Out-Null
        Write-Host "  -> drive $($part.DriveLetter): is ready." -ForegroundColor Green
    }
}

Write-Host 'Done.' -ForegroundColor Green
`

export interface SaveScriptResult extends OpResult {
  path?: string
}

/** Writes the guest mount script into the given folder. */
export async function writeMountScript(destDir: string): Promise<SaveScriptResult> {
  const dest = join(destDir, MOUNT_SCRIPT_FILENAME)
  try {
    await writeFile(dest, MOUNT_SCRIPT, 'utf-8')
    return { ok: true, message: 'Saved the mount script.', path: dest }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * Guest-side installer for QEMU guest tools (virtio-win-guest-tools.exe).
 * It is written with the app's file-server URL baked in, so the guest can
 * pull the installer from the host over QEMU user-mode networking (the guest
 * reaches the host at 10.0.2.2) and install it silently. The installer is a
 * WiX bundle, so the silent switches are /quiet /norestart.
 */
export function installGuestToolsScript(hostUrl: string): string {
  return `# install-guest-tools.ps1 - ARM64onX86 guest tool
#
# Installs the QEMU guest tools (virtio drivers + QEMU guest agent + SPICE
# agent) into this Windows ARM64 guest, automatically.
#
# Run this INSIDE the guest as Administrator while ARM64onX86 is open on the
# host. It downloads virtio-win-guest-tools.exe from the host (10.0.2.2 is
# the QEMU user-mode gateway to the host PC), installs it silently, waits for
# the QEMU guest agent service and reboots the machine when finished.
#
# Usage:   powershell -ExecutionPolicy Bypass -File install-guest-tools.ps1
#          powershell -ExecutionPolicy Bypass -File install-guest-tools.ps1 -SkipReboot

[CmdletBinding()]
param([switch]$SkipReboot)

$ErrorActionPreference = 'Stop'

$hostUrl = '${hostUrl}'
$installer = Join-Path $env:TEMP 'virtio-win-guest-tools.exe'

Write-Host 'Downloading QEMU guest tools from the host...' -ForegroundColor Cyan
try {
    Invoke-WebRequest -Uri $hostUrl -OutFile $installer -UseBasicParsing
} catch {
    Write-Host "Could not reach the host at $hostUrl" -ForegroundColor Red
    Write-Host 'Is ARM64onX86 still running on the host PC?' -ForegroundColor Yellow
    exit 1
}

$size = (Get-Item $installer).Length
if ($size -lt 1MB) {
    Write-Host 'The downloaded file is unexpectedly small - aborting.' -ForegroundColor Red
    exit 2
}

Write-Host "Installing (silent) - this can take a few minutes..." -ForegroundColor Cyan
$proc = Start-Process -FilePath $installer -ArgumentList '/quiet', '/norestart' -Wait -PassThru
if ($proc.ExitCode -ne 0) {
    Write-Host "The installer exited with code $($proc.ExitCode)." -ForegroundColor Red
    Write-Host "Run $installer manually and follow the wizard." -ForegroundColor Yellow
    exit 3
}

Write-Host 'Verifying the QEMU guest agent...' -ForegroundColor Cyan
$svc = Get-Service -Name 'QEMU-GA' -ErrorAction SilentlyContinue
if ($svc) {
    if ($svc.Status -ne 'Running') { Start-Service -Name 'QEMU-GA' -ErrorAction SilentlyContinue }
    Write-Host "  -> QEMU-GA is installed ($($svc.Status))." -ForegroundColor Green
} else {
    Write-Host '  -> QEMU-GA service not found yet; it may appear after reboot.' -ForegroundColor Yellow
}

Remove-Item $installer -Force -ErrorAction SilentlyContinue

if (-not $SkipReboot) {
    Write-Host 'Rebooting in 10 seconds (Ctrl+C to cancel)...' -ForegroundColor Yellow
    Start-Sleep -Seconds 10
    Restart-Computer -Force
} else {
    Write-Host 'Done. Reboot the guest to finish driver installation.' -ForegroundColor Green
}
`
}

export interface GuestToolsPrepareResult extends OpResult {
  /** Where install-guest-tools.ps1 was written on the host. */
  scriptPath?: string
  /** URL the guest should fetch the installer from (10.0.2.2 = host). */
  hostUrl?: string
  /** URL of the installer as seen from the host itself. */
  localUrl?: string
}

/** Writes the guest-tools installer script with the given host URL. */
export async function writeInstallGuestToolsScript(destDir: string, hostUrl: string): Promise<SaveScriptResult> {
  const dest = join(destDir, INSTALL_GUEST_TOOLS_FILENAME)
  try {
    await writeFile(dest, installGuestToolsScript(hostUrl), 'utf-8')
    return { ok: true, message: 'Saved the guest-tools installer script.', path: dest }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * Serves the downloaded virtio-win-guest-tools.exe over HTTP so the guest can
 * pull it from the host through QEMU user-mode networking (10.0.2.2 maps to
 * the host's loopback). One instance per app run, created on demand.
 */
export class GuestFileServer {
  private server: Server | null = null
  private port = 0

  /** Port the server listens on (0 while it is not running). Fixed ports are
   *  preferred so the answer file can embed the URL it serves at. */
  get listenPort(): number {
    return this.port
  }

  get running(): boolean {
    return this.server !== null
  }

  get url(): string {
    return this.port > 0 ? `http://127.0.0.1:${this.port}/virtio-win-guest-tools.exe` : ''
  }

  /** The URL the guest should fetch (10.0.2.2 is the QEMU user-net gateway). */
  get hostUrl(): string {
    return this.port > 0 ? `http://10.0.2.2:${this.port}/virtio-win-guest-tools.exe` : ''
  }

  /** Starts serving `filePath`. Pass `port` to bind a stable port (the guest
   *  tools installer URL is baked into the answer file at build time). */
  start(filePath: string, port = 0): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.server) {
        resolve()
        return
      }
      const server = createServer(async (req, res) => {
        if (req.url !== '/virtio-win-guest-tools.exe') {
          res.writeHead(404).end()
          return
        }
        try {
          const st = await stat(filePath)
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': st.size,
            'Accept-Ranges': 'bytes'
          })
          createReadStream(filePath).pipe(res)
        } catch {
          res.writeHead(404).end()
        }
      })
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address()
        if (addr && typeof addr === 'object') this.port = addr.port
        this.server = server
        resolve()
      })
    })
  }

  stop(): void {
    if (this.server) {
      this.server.close()
      this.server = null
      this.port = 0
    }
  }
}
