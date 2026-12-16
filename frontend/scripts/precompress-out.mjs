import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

const MIN_BYTES = 512
const COMPRESSIBLE_EXTENSIONS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.txt',
  '.json',
  '.svg',
  '.xml',
  '.ttf',
])

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const targetDir = resolve(process.argv[2] ? process.argv[2] : join(root, 'out'))

let scanned = 0
let brCount = 0
let gzCount = 0
let rawBytes = 0
let brBytes = 0
let gzBytes = 0

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(fullPath)
      continue
    }
    if (!entry.isFile()) continue
    if (entry.name.endsWith('.br') || entry.name.endsWith('.gz')) continue

    const ext = extname(entry.name).toLowerCase()
    if (!COMPRESSIBLE_EXTENSIONS.has(ext)) continue

    const raw = readFileSync(fullPath)
    if (raw.length <= MIN_BYTES) continue

    scanned += 1
    rawBytes += raw.length

    const br = brotliCompressSync(raw, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11,
        [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
    if (br.length < raw.length) {
      writeFileSync(`${fullPath}.br`, br)
      brCount += 1
      brBytes += br.length
    }

    const gz = gzipSync(raw, { level: 9 })
    if (gz.length < raw.length) {
      writeFileSync(`${fullPath}.gz`, gz)
      gzCount += 1
      gzBytes += gz.length
    }
  }
}

walk(targetDir)

console.log(
  `Pre-compressed ${scanned} files in ${targetDir}: ` +
    `raw=${rawBytes}B, br=${brBytes}B (${brCount} files), gz=${gzBytes}B (${gzCount} files)`,
)
