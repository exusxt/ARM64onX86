// Diagnostic: checks whether an ISO really is a bootable ARM64 Windows image.
// Usage:  node scripts/check-iso.mjs <path-to.iso>
// Exit code: 0 = bootaa64.efi found (ARM64), 2 = bootx64.efi only (x64),
//            1 = neither found.

import { statSync, openSync, readSync, closeSync } from 'node:fs'

const isoPath = process.argv[2]
if (!isoPath) {
  console.error('Usage: node scripts/check-iso.mjs <path-to.iso>')
  process.exit(1)
}

let st
try {
  st = statSync(isoPath)
} catch (e) {
  console.error(`Cannot open "${isoPath}": ${e.message}`)
  process.exit(1)
}
console.log(`File: ${isoPath}`)
console.log(`Size: ${(st.size / 1024 ** 3).toFixed(2)} GB (${st.size} bytes)`)

const windowBytes = Math.min(512 * 1024 * 1024, st.size)
const chunkBytes = 4 * 1024 * 1024
const spans =
  st.size <= windowBytes * 2
    ? [[0, st.size]]
    : [
        [0, windowBytes],
        [st.size - windowBytes, st.size]
      ]

const nameRe = (name) =>
  new RegExp([...name].map((c) => `\\x00?${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\x00?`).join(''), 'i')
const asciiRe = (name) => new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
const utf16leRe = (name) =>
  new RegExp([...name].map((c) => `\\x00${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).join(''), 'i')
const utf16beRe = (name) =>
  new RegExp([...name].map((c) => `${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\x00`).join(''), 'i')

const counts = {}
const mark = (label, re) => {
  let found = false
  for (const [start, end] of spans) {
    if (found) break
    const fd = openSync(isoPath, 'r')
    try {
      let leftover = Buffer.alloc(0)
      let position = start
      while (position < end) {
        const len = Math.min(chunkBytes, end - position)
        const buf = Buffer.alloc(len)
        readSync(fd, buf, 0, len, position)
        const acc = Buffer.concat([leftover, buf])
        const text = acc.toString('latin1')
        if (re.test(text)) {
          found = true
          break
        }
        leftover = acc.subarray(Math.max(0, acc.length - 64))
        position += len
      }
    } finally {
      closeSync(fd)
    }
  }
  counts[label] = found
  console.log(`${found ? 'FOUND  ' : 'miss   '} ${label}`)
}

console.log('')
console.log('Scanning directory records for EFI boot loaders...')
console.log(`Head window: 0 .. ${windowBytes / 1024 ** 2} MB; Tail window: last ${windowBytes / 1024 ** 2} MB`)
console.log('')
mark('bootaa64.efi  (any common encoding)', nameRe('bootaa64.efi'))
mark('bootx64.efi   (any common encoding)', nameRe('bootx64.efi'))
console.log('')
mark('bootaa64.efi  plain ASCII', asciiRe('bootaa64.efi'))
mark('bootaa64.efi  UTF-16LE (nul after each char)', utf16leRe('bootaa64.efi'))
mark('bootaa64.efi  UTF-16BE (nul before each char)', utf16beRe('bootaa64.efi'))
mark('bootx64.efi   plain ASCII', asciiRe('bootx64.efi'))
mark('bootx64.efi   UTF-16LE (nul after each char)', utf16leRe('bootx64.efi'))
mark('bootx64.efi   UTF-16BE (nul before each char)', utf16beRe('bootx64.efi'))
console.log('')
console.log('Sample of the boot descriptor bytes (first 512 bytes after offset 32768):')
{
  const fd = openSync(isoPath, 'r')
  try {
    const buf = Buffer.alloc(512)
    readSync(fd, buf, 0, 512, 32768)
    console.log(buf.toString('hex'))
    console.log('ASCII:', JSON.stringify(buf.toString('latin1').replace(/[^\x20-\x7e]/g, '.')))
  } finally {
    closeSync(fd)
  }
}

const arm64 = counts['bootaa64.efi  (any common encoding)']
const x64 = counts['bootx64.efi   (any common encoding)']
console.log('')
if (arm64) {
  console.log('VERDICT: This ISO contains bootaa64.efi — it is a bootable ARM64 Windows image.')
  process.exit(0)
} else if (x64) {
  console.log('VERDICT: This ISO contains bootx64.efi only — it is an x64 (Intel/AMD) Windows image and cannot boot on an ARM64 VM.')
  process.exit(2)
} else {
  console.log('VERDICT: No EFI boot loader found — the file is probably a partial download or not a Windows ISO.')
  process.exit(1)
}
