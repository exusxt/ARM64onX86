/**
 * Unattended Windows install for the VM.
 *
 * When a VM is created with "automatic setup", the app builds a small ISO that
 * Windows Setup picks up as its answer file (autounattend.xml) and installs
 * the QEMU guest tools on its own:
 *
 *   - autounattend.xml            automated install: local admin account,
 *                                 skip OOBE/account screens. Specialize
 *                                 runs the installer as SYSTEM and first
 *                                 logon runs it once more, then reboots
 *                                 into a desktop that needs no input.
 *   - install-guest-tools.ps1     silent offline install of the drivers + the
 *                                 QEMU guest agent from this very ISO.
 *   - virtio-win-guest-tools.exe  the installer payload (when downloaded).
 *
 * The ISO is plain ISO 9660 (level 2 long names, no Joliet needed) so Windows
 * can read it without any extension; the writer below is self-contained.
 *
 * The user simply boots the VM and walks away: Windows partitions the first
 * disk, creates the account, and at first logon installs guest tools, then
 * reboots once into a ready desktop. No product key is entered (the edition
 * is selected via a generic key; activation is left to the user).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VmConfig } from '../shared/types'
import { GUEST_TOOLS_EXE } from './downloads'

export const UNATTEND_ISO_FILENAME = 'unattend.iso'

const ANSWER_FILE = 'autounattend.xml'
const INSTALL_SCRIPT = 'install-guest-tools.ps1'

/** Generic Windows 11 Pro product key: selects the Pro edition image. */
const GENERIC_PRO_KEY = 'W269N-WFGWX-YVC9B-4J6C9-T83GX'

const xmlEscape = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => (['&amp;', '&lt;', '&gt;', '&quot;', '&apos;'][['&', '<', '>', '"', "'"].indexOf(c)]))

/** WinPE driver-search entries so a virtio disk is visible before any inbox driver exists. */
function virtioDriverPaths(): string {
  const letters = ['D', 'E', 'F', 'G', 'H', 'I']
  const kinds = ['viostor', 'vioscsi']
  const entries = letters.flatMap((letter) =>
    kinds.map(
      (kind) => `        <PathAndCredentials wcm:action="add" wcm:keyValue="${kind}-${letter}">
          <Path>${letter}:\\${kind}\\w11\\ARM64</Path>
        </PathAndCredentials>`
    )
  )
  return `    <component name="Microsoft-Windows-PnpCustomizationsWinPE" processorArchitecture="arm64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
      <DriverPaths>
${entries.join('\n')}
      </DriverPaths>
    </component>`
}

function answerFile(vm: VmConfig, virtioDrivers: boolean): string {
  const user = xmlEscape(vm.unattendUser)
  const pass = xmlEscape(vm.unattendPassword)
  const computer = xmlEscape((vm.name.replace(/[^A-Za-z0-9]/g, '') || 'WIN11ARM').slice(0, 15) || 'WIN11ARM')
  const needsVirtioDisk = vm.diskInterface === 'virtio' || (Boolean(vm.vhdxPath) && vm.vhdxInterface === 'virtio')
  const driverComponent = virtioDrivers && needsVirtioDisk ? `\n${virtioDriverPaths()}` : ''
  return `<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend">
  <settings pass="windowsPE">
    <component name="Microsoft-Windows-International-Core-WinPE" processorArchitecture="arm64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
      <SetupUILanguage>
        <UILanguage>en-US</UILanguage>
      </SetupUILanguage>
      <InputLocale>en-US</InputLocale>
      <SystemLocale>en-US</SystemLocale>
      <UILanguage>en-US</UILanguage>
      <UserLocale>en-US</UserLocale>
    </component>${driverComponent}
    <component name="Microsoft-Windows-Setup" processorArchitecture="arm64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
      <UserData>
        <AcceptEula>true</AcceptEula>
        <FullName>ARM64onX86</FullName>
        <Organization>ARM64onX86</Organization>
        <ProductKey>
          <Key>${GENERIC_PRO_KEY}</Key>
          <WillShowUI>OnError</WillShowUI>
        </ProductKey>
      </UserData>
      <DiskConfiguration>
        <WillShowUI>OnError</WillShowUI>
        <Disk wcm:action="add">
          <DiskID>0</DiskID>
          <WillWipeDisk>true</WillWipeDisk>
          <CreatePartitions>
            <CreatePartition wcm:action="add">
              <Order>1</Order>
              <Type>EFI</Type>
              <Size>300</Size>
            </CreatePartition>
            <CreatePartition wcm:action="add">
              <Order>2</Order>
              <Type>MSR</Type>
              <Size>16</Size>
            </CreatePartition>
            <CreatePartition wcm:action="add">
              <Order>3</Order>
              <Type>Primary</Type>
              <Extend>true</Extend>
            </CreatePartition>
          </CreatePartitions>
          <ModifyPartitions>
            <ModifyPartition wcm:action="add">
              <Order>1</Order>
              <PartitionID>1</PartitionID>
              <Format>FAT32</Format>
              <Label>System</Label>
            </ModifyPartition>
            <!-- The MSR is deliberately absent: it has no partition ID, and a
                 ModifyPartition entry for it made Setup abort at the partition
                 stage with 0x80070001 - 0x40030. -->
            <ModifyPartition wcm:action="add">
              <Order>2</Order>
              <PartitionID>3</PartitionID>
              <Format>NTFS</Format>
              <Label>Windows</Label>
              <Letter>C</Letter>
            </ModifyPartition>
          </ModifyPartitions>
        </Disk>
      </DiskConfiguration>
      <ImageInstall>
        <OSImage>
          <!-- Windows 11 Pro is image 6 on the multi-edition ARM64 media, and
               matches the generic Pro key above. Without InstallFrom, Setup
               still stops at the "select the operating system" page. -->
          <InstallFrom>
            <MetaData wcm:action="add">
              <Key>/IMAGE/INDEX</Key>
              <Value>6</Value>
            </MetaData>
          </InstallFrom>
          <InstallTo>
            <DiskID>0</DiskID>
            <PartitionID>3</PartitionID>
          </InstallTo>
        </OSImage>
      </ImageInstall>
      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassNRO /t REG_DWORD /d 1 /f</Path>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>2</Order>
          <Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1 /f</Path>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>3</Order>
          <Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassSecureBootCheck /t REG_DWORD /d 1 /f</Path>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>4</Order>
          <Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassCPUCheck /t REG_DWORD /d 1 /f</Path>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>5</Order>
          <Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassRAMCheck /t REG_DWORD /d 1 /f</Path>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>6</Order>
          <Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassStorageCheck /t REG_DWORD /d 1 /f</Path>
        </RunSynchronousCommand>
      </RunSynchronous>
    </component>
  </settings>
  <settings pass="specialize">
    <component name="Microsoft-Windows-International-Core" processorArchitecture="arm64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
      <InputLocale>en-US</InputLocale>
      <SystemLocale>en-US</SystemLocale>
      <UILanguage>en-US</UILanguage>
      <UserLocale>en-US</UserLocale>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="arm64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
      <ComputerName>${computer}</ComputerName>
      <TimeZone>UTC</TimeZone>
    </component>
    <component name="Microsoft-Windows-Deployment" processorArchitecture="arm64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Path>cmd.exe /c reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\OOBE" /v BypassNRO /t REG_DWORD /d 1 /f</Path>
          <WillReboot>Never</WillReboot>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>2</Order>
          <Path>cmd.exe /c reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\OOBE" /v DisablePrivacyExperience /t REG_DWORD /d 1 /f</Path>
          <WillReboot>Never</WillReboot>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>3</Order>
          <Path>cmd.exe /c reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\OOBE" /v DisablePrivacyExperience /t REG_DWORD /d 1 /f</Path>
          <WillReboot>Never</WillReboot>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>4</Order>
          <Path>cmd.exe /c reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\UserProfileEngagement" /v ScoobeSystemSettingEnabled /t REG_DWORD /d 0 /f</Path>
          <WillReboot>Never</WillReboot>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>5</Order>
          <Path>cmd.exe /c reg add "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\PasswordLess\\Device" /v DevicePasswordLessBuildVersion /t REG_DWORD /d 0 /f</Path>
          <WillReboot>Never</WillReboot>
        </RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add">
          <Order>6</Order>
          <Description>Install virtio drivers and QEMU guest tools as SYSTEM</Description>
          <Path>powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "foreach ($d in 'D','E','F','G','H','I','J') { $f = Join-Path ($d + ':\\') '${INSTALL_SCRIPT}'; if (Test-Path -LiteralPath $f) { &amp; $f -NoReboot; break } }"</Path>
          <WillReboot>Never</WillReboot>
        </RunSynchronousCommand>
      </RunSynchronous>
    </component>
  </settings>
  <settings pass="oobeSystem">
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="arm64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <NetworkLocation>Work</NetworkLocation>
        <ProtectYourPC>3</ProtectYourPC>
      </OOBE>
      <TimeZone>UTC</TimeZone>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Password>
              <Value>${pass}</Value>
              <PlainText>true</PlainText>
            </Password>
            <DisplayName>${user}</DisplayName>
            <Group>Administrators</Group>
            <Name>${user}</Name>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>
      <AutoLogon>
        <Enabled>true</Enabled>
        <LogonCount>2</LogonCount>
        <Username>${user}</Username>
        <Password>
          <Value>${pass}</Value>
          <PlainText>true</PlainText>
        </Password>
      </AutoLogon>
      <FirstLogonCommands>
        <SynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Description>Finish driver install and reboot once</Description>
          <RequiresUserInput>false</RequiresUserInput>
          <CommandLine>powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command &quot;foreach ($d in 'D','E','F','G','H','I','J') { $f = Join-Path ($d + ':\\') '${INSTALL_SCRIPT}'; if (Test-Path -LiteralPath $f) { &amp; $f -Console; break } }&quot;</CommandLine>
        </SynchronousCommand>
      </FirstLogonCommands>
    </component>
  </settings>
</unattend>
`
}

/**
 * Silent, offline install of virtio drivers and the QEMU guest tools.
 * Specialize calls it as SYSTEM with -NoReboot. First logon calls it again
 * and reboots once so the new drivers come online; a marker stops a loop.
 */
const INSTALL_SCRIPT_BODY = `# ARM64onX86 - silent install of virtio drivers and the QEMU guest tools.
param([switch]$NoReboot)
$ErrorActionPreference = 'SilentlyContinue'
$marker = 'C:\\ProgramData\\ARM64onX86\\setup.done'
New-Item -ItemType Directory -Force -Path (Split-Path $marker) | Out-Null

foreach ($l in 'D','E','F','G','H','I','J') {
  foreach ($d in 'viostor','vioscsi','NetKVM','viogpudo','Balloon','qxldod','vioinput','vioser','viofs','pvpanic') {
    foreach ($arch in 'ARM64','arm64') {
      $dir = $l + ':\' + $d + '\w11\' + $arch
      if (-not (Test-Path -LiteralPath $dir)) { continue }
      Get-ChildItem -LiteralPath $dir -Filter *.inf -ErrorAction SilentlyContinue | ForEach-Object {
        & pnputil.exe /add-driver $_.FullName /install | Out-Null
      }
    }
  }
}

$exe = Join-Path $PSScriptRoot '${GUEST_TOOLS_EXE}'
$ga = 'C:\\Program Files\\Virtio-Win\\guest-agent\\qemu-ga.exe'
if ((Test-Path -LiteralPath $exe) -and -not (Test-Path -LiteralPath $ga)) {
  $p = Start-Process -FilePath $exe -ArgumentList '/install','/quiet','/norestart','ACCEPTEULA=1' -Wait -PassThru
  if ($p.ExitCode -eq 0 -or $p.ExitCode -eq 3010) {
    Set-Service -Name 'QEMU-GA' -StartupType Automatic -ErrorAction SilentlyContinue
    Start-Service -Name 'QEMU-GA' -ErrorAction SilentlyContinue
  }
}

$Console = $args -contains '-Console'
if ($NoReboot -or (Test-Path -LiteralPath $marker)) { exit 0 }
Set-Content -LiteralPath $marker -Value 'done'
if ($Console) {
  # First logon: log the result, sign the desktop in automatically once more
  # and reboot into the finished install, so the user lands on a ready
  # Windows with the drivers and the guest agent already running.
  try {
    $log = 'C:\\ProgramData\\ARM64onX86\\setup.log'
    "drivers+guest-tools finished $(Get-Date -Format o); guest-agent=" + (Test-Path -LiteralPath $ga) | Out-File -Append -FilePath $log
    $Winlogon = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'
    Set-ItemProperty -Path $Winlogon -Name 'AutoAdminLogon' -Value '1'
    Set-ItemProperty -Path $Winlogon -Name 'DefaultUserName' -Value '$user'
    Set-ItemProperty -Path $Winlogon -Name 'DefaultPassword' -Value '$pass'
  } catch {}
  shutdown.exe /r /t 30 /c "ARM64onX86 finished installing drivers"
  exit 0
}
shutdown.exe /r /t 20 /c "ARM64onX86 finished installing drivers"
exit 0
`

/** Builds the unattended-install ISO and returns its path. */
export function buildUnattendedPackage(
  vm: VmConfig,
  downloadsDir: string,
  workDir: string,
  options?: { virtioDrivers?: boolean }
): { isoPath: string; hasGuestTools: boolean } {
  const dir = join(workDir, 'unattend', vm.id)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })

  const files: Array<{ name: string; data: Buffer }> = [
    { name: ANSWER_FILE, data: Buffer.from(answerFile(vm, Boolean(options?.virtioDrivers)), 'utf8') },
    { name: INSTALL_SCRIPT, data: Buffer.from(INSTALL_SCRIPT_BODY, 'utf8') }
  ]
  const exePath = join(downloadsDir, GUEST_TOOLS_EXE)
  const hasGuestTools = existsSync(exePath)
  if (hasGuestTools) files.push({ name: GUEST_TOOLS_EXE, data: readFileSync(exePath) })

  const isoPath = join(dir, UNATTEND_ISO_FILENAME)
  writeIso9660(isoPath, files)
  return { isoPath, hasGuestTools }
}

/**
 * Minimal ISO 9660 level 2 writer (single volume, files at the root, no
 * Joliet/Rock Ridge). Windows reads these with its built-in CDFS driver, so
 * the answer file and the installer payload are visible to Windows Setup.
 */
export function writeIso9660(outPath: string, files: Array<{ name: string; data: Buffer }>): void {
  const SECTOR = 2048
  const bothU16 = (b: Buffer, o: number, v: number): void => {
    b.writeUInt16LE(v, o)
    b.writeUInt16BE(v, o + 2)
  }
  const bothU32 = (b: Buffer, o: number, v: number): void => {
    b.writeUInt32LE(v, o)
    b.writeUInt32BE(v, o + 4)
  }
  const ascii = (len: number): Buffer => Buffer.alloc(len, 0x20) // space padded

  const dirRecord = (extent: number, size: number, isDir: boolean, name: string): Buffer => {
    // ISO 9660 identifiers are upper case d-characters and every file needs a
    // ";1" version suffix; Windows' CDFS driver (what Windows Setup uses) will
    // not enumerate a directory whose records break that rule, so the answer
    // file stayed invisible and Setup ran as if it had none.
    const identifier = isDir ? name : `${name.toUpperCase()};1`
    const nameBuf = Buffer.from(identifier, 'latin1')
    let len = 33 + nameBuf.length
    if (len % 2) len += 1
    const rec = Buffer.alloc(len)
    rec[0] = len
    rec[1] = 0
    bothU32(rec, 2, extent)
    bothU32(rec, 10, size)
    // Recording date is binary per ECMA-119: year since 1900, month, day, hour,
    // minute, second, GMT offset. The previous all-zero field declared month 0,
    // which Windows' CDFS accepted while listing a directory but refused when
    // the file was actually opened.
    rec[18] = 80
    rec[19] = 1
    rec[20] = 1
    rec[21] = 0
    rec[22] = 0
    rec[23] = 0
    rec[24] = 0
    rec[25] = isDir ? 0x02 : 0
    rec[26] = 0
    rec[27] = 0
    bothU16(rec, 28, 1)
    rec[32] = nameBuf.length
    nameBuf.copy(rec, 33)
    return rec
  }

  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name, 'en'))

  // Directory data (root only; all files live at the root).
  const fileNames = sorted.map((f) => f.name)
  let rootDirSize = 0
  const fileSizes = new Map<string, number>()
  for (const f of sorted) fileSizes.set(f.name, f.data.length)
  // '.' and '..' are identified by a single 0x00 / 0x01 byte in ISO 9660. Literal
  // dots make readers treat them as real subdirectories and recurse until they
  // give up ("directory records form a loop"), so Windows never mounts the image.
  const rootRecords = (): Buffer[] => [
    dirRecord(0, 0, true, '\u0000'),
    dirRecord(0, 0, true, '\u0001'),
    ...fileNames.map((n) => dirRecord(0, fileSizes.get(n) ?? 0, false, n))
  ]
  // A directory's data length must cover whole logical blocks; a raw sum of the
  // record lengths leaves a partial block that CDFS will not serve files from.
  rootDirSize = Math.ceil(rootRecords().reduce((a, r) => a + r.length, 0) / SECTOR) * SECTOR

  // Path table: just the root entry. Its identifier is a single 0x00 byte, so
  // len_di is 1 and the entry (8 bytes header + name, padded to even) is 10.
  // An empty identifier enumerates fine but Windows' CDFS then cannot resolve
  // any path on the volume, which is why Setup never opened the answer file.
  const pathTableSize = 10

  const rootDirSector = 18 + 2 // PVD + terminator + L + M path tables
  const fileStartSector = rootDirSector + Math.ceil(rootDirSize / SECTOR)
  const fileExtents = new Map<string, number>()
  let cursor = fileStartSector
  for (const f of sorted) {
    fileExtents.set(f.name, cursor)
    cursor += Math.ceil(f.data.length / SECTOR)
  }
  const volumeSectors = cursor

  const out = Buffer.alloc(volumeSectors * SECTOR)

  // --- Primary Volume Descriptor (sector 16) ---
  const pvd = Buffer.alloc(SECTOR)
  pvd[0] = 1
  pvd.write('CD001', 1, 'latin1')
  pvd[6] = 1
  ascii(32).copy(pvd, 8) // system id
  const volId = Buffer.alloc(32, 0x20)
  Buffer.from('ARM64ONX86', 'latin1').copy(volId)
  volId.copy(pvd, 40) // volume id
  bothU32(pvd, 80, volumeSectors) // volume space size
  bothU16(pvd, 120, 1) // volume set size
  bothU16(pvd, 124, 1) // volume sequence number
  bothU16(pvd, 128, SECTOR) // logical block size
  bothU32(pvd, 132, pathTableSize) // path table size
  pvd.writeUInt32LE(18, 140) // L path table location
  pvd.writeUInt32BE(19, 148) // M path table location
  // The PVD's root record must carry a single 0x00 identifier byte (length 1),
  // not an empty one: Windows' CDFS driver rejects the volume as unrecognised.
  const rootRec = dirRecord(rootDirSector, rootDirSize, true, '\u0000')
  rootRec.copy(pvd, 156)
  ascii(128).copy(pvd, 190)
  ascii(128).copy(pvd, 318)
  ascii(128).copy(pvd, 446)
  ascii(128).copy(pvd, 574)
  ascii(37).copy(pvd, 702)
  ascii(37).copy(pvd, 739)
  ascii(37).copy(pvd, 776)
  Buffer.from('1980010100000000', 'latin1').copy(pvd, 813) // creation
  pvd[829] = 0
  ascii(17).copy(pvd, 830) // modification
  ascii(17).copy(pvd, 847) // expiration
  ascii(17).copy(pvd, 864) // effective
  pvd[881] = 1 // file structure version
  pvd.copy(out, 16 * SECTOR)

  // --- Terminator ---
  const term = Buffer.alloc(SECTOR)
  term[0] = 255
  term.write('CD001', 1, 'latin1')
  term[6] = 1
  term.copy(out, 17 * SECTOR)

  // --- Path tables ---
  const pathL = Buffer.alloc(pathTableSize)
  pathL[0] = 1 // identifier length: the root's single 0x00 byte
  pathL[1] = 0
  pathL.writeUInt32LE(rootDirSector, 2)
  pathL.writeUInt16LE(1, 6)
  pathL[8] = 0 // the root identifier
  pathL.copy(out, 18 * SECTOR)
  const pathM = Buffer.alloc(pathTableSize)
  pathM[0] = 1
  pathM[1] = 0
  pathM.writeUInt32BE(rootDirSector, 2)
  pathM.writeUInt16BE(1, 6)
  pathM[8] = 0
  pathM.copy(out, 19 * SECTOR)

  // --- Root directory ---
  const records = rootRecords()
  // Patch the '.' and '..' records to point at the root directory itself.
  for (let i = 0; i < 2; i++) {
    bothU32(records[i], 2, rootDirSector)
    bothU32(records[i], 10, rootDirSize)
  }
  // Patch each file record's extent.
  let recIndex = 2
  for (const n of fileNames) {
    bothU32(records[recIndex], 2, fileExtents.get(n) ?? 0)
    recIndex += 1
  }
  let offset = rootDirSector * SECTOR
  for (const r of records) {
    r.copy(out, offset)
    offset += r.length
  }

  // --- File data ---
  for (const f of sorted) {
    const at = (fileExtents.get(f.name) ?? 0) * SECTOR
    f.data.copy(out, at)
  }

  writeFileSync(outPath, out)
}

