# mount-disk.ps1 - ARM64onX86 guest tool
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
