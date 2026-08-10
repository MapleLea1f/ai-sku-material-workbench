import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.webp', '.bmp', '.tif', '.tiff'])

export interface DiscoveredFile {
  path: string
  groupKey: string
}

export const makeId = (): string => randomUUID()

export async function sha256(filePath: string): Promise<string> {
  const data = await fs.readFile(filePath)
  return createHash('sha256').update(data).digest('hex')
}

export function isSupportedImage(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

export function extractCandidateCode(value: string): string | null {
  const matches = value.toUpperCase().match(/[A-Z0-9]+(?:-[A-Z0-9]+){0,2}/g) ?? []
  const validMatches = matches.filter((item) => /\d/.test(item.split('-')[0]))
  const longestLength = Math.max(...validMatches.map((item) => item.split('-').length), 0)
  return validMatches.filter((item) => item.split('-').length === longestLength).at(-1) ?? null
}

export function leafGroupName(filePath: string): string {
  const folder = path.basename(path.dirname(filePath))
  return folder || '未分组素材'
}

export async function collectImages(inputPath: string): Promise<DiscoveredFile[]> {
  const stat = await fs.stat(inputPath)
  if (stat.isFile()) {
    return isSupportedImage(inputPath) ? [{ path: inputPath, groupKey: leafGroupName(inputPath) }] : []
  }

  const found: DiscoveredFile[] = []
  const visitedDirectories = new Set<string>()
  async function walk(folder: string): Promise<void> {
    // SMB shares and Windows reparse points can expose directory entries with an
    // "unknown" type. Do not rely on Dirent#isFile/#isDirectory here: stat every
    // entry instead so a folder selected from a network share is scanned exactly
    // like a local folder. realpath also prevents circular junction/symlink walks.
    let realFolder: string
    try {
      realFolder = await fs.realpath(folder)
    } catch {
      realFolder = path.resolve(folder)
    }
    if (visitedDirectories.has(realFolder)) return
    visitedDirectories.add(realFolder)

    const entries = await fs.readdir(folder, { withFileTypes: true })
    for (const entry of entries) {
      const entryPath = path.join(folder, entry.name)
      try {
        const entryStat = await fs.stat(entryPath)
        if (entryStat.isDirectory()) {
          await walk(entryPath)
        } else if (entryStat.isFile() && isSupportedImage(entryPath)) {
          found.push({ path: entryPath, groupKey: leafGroupName(entryPath) })
        }
      } catch {
        // A network share may contain an offline or permission-restricted item.
        // Keep importing every other readable image instead of failing the folder.
      }
    }
  }
  await walk(inputPath)
  return found
}

export async function ensureDirectory(folder: string): Promise<void> {
  await fs.mkdir(folder, { recursive: true })
}

export function safeFileName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim() || 'untitled'
}
