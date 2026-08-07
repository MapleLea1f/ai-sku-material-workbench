import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ImageProviderMode, ImageProviderSettings, ImageProviderStatus } from '../shared/domain'

export const DEFAULT_API_KEY_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_API_KEY_IMAGE_MODEL = 'gpt-image-1'
export const DEFAULT_CHATGPT_PROXY_PORT = 10531
export const DEFAULT_CHATGPT_IMAGE_MODEL = 'gpt-image-2'

export function chatgptProxyBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}/v1`
}

interface StoredProviderConfig {
  mode: ImageProviderMode
  baseUrl?: string
  model?: string
  encryptedApiKey?: string
  chatgptProxyPort?: number
}

export interface ActiveImageProviderSettings {
  mode: 'apikey' | 'chatgpt'
  baseUrl: string
  model: string
  apiKey: string | null
  chatgptProxyPort: number
}

export interface ProviderConfigStoreDeps {
  configPath?: () => string | Promise<string>
  authFilePath?: () => string | Promise<string>
  encrypt?: (value: string) => string | Promise<string>
  decrypt?: (value: string) => string | null | Promise<string | null>
}

/**
 * Provider settings live outside the workspace so workspaces remain portable.
 * The API Key (apikey mode) is encrypted by Electron/Windows before it reaches
 * disk and is never returned to the renderer process. ChatGPT mode never stores
 * account credentials; OAuth tokens are written by openai-oauth into the auth
 * file managed by ChatgptProxyManager.
 *
 * Electron is loaded lazily so the store stays unit-testable in plain Node
 * with injected paths and encryption hooks; production defaults still use
 * `app.getPath('userData')` and `safeStorage`.
 */
export class ProviderConfigStore {
  private readonly resolveConfigPath: () => string | Promise<string>
  private readonly resolveAuthFilePath: () => string | Promise<string>
  private readonly encryptValue: (value: string) => string | Promise<string>
  private readonly decryptValue: (value: string) => string | null | Promise<string | null>

  constructor(deps: ProviderConfigStoreDeps = {}) {
    this.resolveConfigPath = deps.configPath ?? (async () => path.join((await loadElectron()).app.getPath('userData'), 'image-provider.json'))
    this.resolveAuthFilePath = deps.authFilePath ?? (async () => path.join((await loadElectron()).app.getPath('userData'), 'chatgpt-auth.json'))
    this.encryptValue = deps.encrypt ?? encryptWithSafeStorage
    this.decryptValue = deps.decrypt ?? decryptWithSafeStorage
  }

  async chatgptAuthFilePath(): Promise<string> {
    return this.resolveAuthFilePath()
  }

  async getStatus(): Promise<ImageProviderStatus> {
    const config = await this.read()
    const mode = normalizeMode(config.mode)
    if (mode === 'apikey') {
      return {
        mode,
        configured: Boolean(await this.decryptValue(config.encryptedApiKey ?? '')),
        baseUrl: config.baseUrl ?? DEFAULT_API_KEY_BASE_URL,
        model: config.model ?? DEFAULT_API_KEY_IMAGE_MODEL,
        chatgptLoggedIn: false,
        proxyRunning: false,
        proxyPort: null
      }
    }
    if (mode === 'chatgpt') {
      const proxyPort = config.chatgptProxyPort ?? DEFAULT_CHATGPT_PROXY_PORT
      return {
        mode,
        configured: true,
        baseUrl: chatgptProxyBaseUrl(proxyPort),
        model: config.model ?? DEFAULT_CHATGPT_IMAGE_MODEL,
        chatgptLoggedIn: false,
        proxyRunning: false,
        proxyPort
      }
    }
    return {
      mode: 'simulated',
      configured: true,
      baseUrl: null,
      model: null,
      chatgptLoggedIn: false,
      proxyRunning: false,
      proxyPort: null
    }
  }

  async getActiveImageProviderSettings(): Promise<ActiveImageProviderSettings | null> {
    const config = await this.read()
    const mode = normalizeMode(config.mode)
    if (mode === 'apikey') {
      const apiKey = await this.decryptValue(config.encryptedApiKey ?? '')
      if (!apiKey) return null
      return {
        mode,
        baseUrl: config.baseUrl ?? DEFAULT_API_KEY_BASE_URL,
        model: config.model ?? DEFAULT_API_KEY_IMAGE_MODEL,
        apiKey,
        chatgptProxyPort: DEFAULT_CHATGPT_PROXY_PORT
      }
    }
    if (mode === 'chatgpt') {
      const proxyPort = config.chatgptProxyPort ?? DEFAULT_CHATGPT_PROXY_PORT
      return {
        mode,
        baseUrl: chatgptProxyBaseUrl(proxyPort),
        model: config.model ?? DEFAULT_CHATGPT_IMAGE_MODEL,
        apiKey: null,
        chatgptProxyPort: proxyPort
      }
    }
    return null
  }

  async saveImageProviderSettings(input: ImageProviderSettings): Promise<void> {
    const existing = await this.read()
    const mode = normalizeMode(input.mode)
    if (mode === 'simulated') {
      await this.write({ ...existing, mode: 'simulated' })
      return
    }
    if (mode === 'apikey') {
      const baseUrl = normalizeBaseUrl(input.baseUrl || DEFAULT_API_KEY_BASE_URL)
      const model = input.model?.trim() || DEFAULT_API_KEY_IMAGE_MODEL
      if (isDallE3(model)) {
        throw new Error('openai/dall-e-3 仅适用于文生图，不能接收基准图和膜色参考图进行材质替换。请使用支持图片输入的图像编辑模型（如 gpt-image-1）。')
      }
      const suppliedApiKey = input.apiKey?.trim()
      const encryptedApiKey = suppliedApiKey ? await this.encryptValue(suppliedApiKey) : existing.encryptedApiKey
      if (!encryptedApiKey || !(await this.decryptValue(encryptedApiKey))) {
        throw new Error('请填写真实图像服务的 API Key；密钥仅加密保存在当前 Windows 用户的本机配置中。')
      }
      await this.write({ mode, baseUrl, model, encryptedApiKey })
      return
    }
    const proxyPort = normalizePort(input.chatgptProxyPort ?? existing.chatgptProxyPort ?? DEFAULT_CHATGPT_PROXY_PORT)
    const model = input.model?.trim() || existing.model || DEFAULT_CHATGPT_IMAGE_MODEL
    await this.write({ ...existing, mode: 'chatgpt', model, chatgptProxyPort: proxyPort })
  }

  async useSimulatedProvider(): Promise<void> {
    const existing = await this.read()
    // Retain the non-sensitive configuration locally so switching back does not
    // require re-entry, while the active mode remains explicitly simulated.
    await this.write({ ...existing, mode: 'simulated' })
  }

  private configPath(): string | Promise<string> {
    return this.resolveConfigPath()
  }

  private async read(): Promise<StoredProviderConfig> {
    try {
      const raw = await fs.readFile(await this.configPath(), 'utf8')
      const value = JSON.parse(raw) as Partial<StoredProviderConfig>
      return {
        mode: normalizeMode(value.mode),
        baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : undefined,
        model: typeof value.model === 'string' ? value.model : undefined,
        encryptedApiKey: typeof value.encryptedApiKey === 'string' ? value.encryptedApiKey : undefined,
        chatgptProxyPort: typeof value.chatgptProxyPort === 'number' ? value.chatgptProxyPort : undefined
      }
    } catch (error) {
      if (isMissingFile(error)) return { mode: 'simulated' }
      // A malformed local setting must not stop the desktop application. It is
      // reported as not configured by status and can be replaced from Settings.
      return { mode: 'simulated' }
    }
  }

  private async write(config: StoredProviderConfig): Promise<void> {
    const filePath = await this.configPath()
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    const temporaryPath = `${filePath}.tmp`
    await fs.writeFile(temporaryPath, JSON.stringify(config), { encoding: 'utf8', mode: 0o600 })
    await fs.rename(temporaryPath, filePath)
  }
}

let electronPromise: Promise<typeof import('electron')> | null = null

function loadElectron(): Promise<typeof import('electron')> {
  electronPromise ??= import('electron') as Promise<typeof import('electron')>
  return electronPromise
}

async function encryptWithSafeStorage(value: string): Promise<string> {
  const { safeStorage } = await loadElectron()
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('当前 Windows 环境无法使用系统加密存储，不能安全保存 API Key。')
  }
  return safeStorage.encryptString(value).toString('base64')
}

async function decryptWithSafeStorage(value: string): Promise<string | null> {
  const { safeStorage } = await loadElectron()
  if (!safeStorage.isEncryptionAvailable()) return null
  try {
    return safeStorage.decryptString(Buffer.from(value, 'base64')) || null
  } catch {
    return null
  }
}

function normalizeMode(value: unknown): ImageProviderMode {
  return value === 'apikey' || value === 'chatgpt' ? value : 'simulated'
}

function normalizePort(value: unknown): number {
  const port = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('ChatGPT 本地代理端口必须是 1-65535 之间的整数。')
  }
  return port
}

function normalizeBaseUrl(value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value.trim())
  } catch {
    throw new Error('图像服务 Base URL 格式无效，请填写完整的 http:// 或 https:// 地址。')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('图像服务 Base URL 仅支持 http:// 或 https:// 地址。')
  }
  return parsed.toString().replace(/\/$/, '')
}

function isDallE3(model: string): boolean {
  return /(^|\/)dall-e-3$/i.test(model.trim())
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'
}
