import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ImageEndpointProtocol, ImageEndpointProtocolChoice, ImageProviderMode, ImageProviderSettings, ImageProviderStatus, TokenPriceSheet } from '../shared/domain'

export const DEFAULT_API_KEY_BASE_URL = 'https://tokenx24.com/v1'
export const DEFAULT_API_KEY_IMAGE_MODEL = 'gpt-image-2'
export const DEFAULT_CHATGPT_PROXY_PORT = 10531
export const DEFAULT_CHATGPT_IMAGE_MODEL = 'gpt-image-2'
export const DEFAULT_GPT_IMAGE_2_PRICE_SHEET: TokenPriceSheet = {
  inputPricePer1M: 8,
  cachedInputPricePer1M: 2,
  outputPricePer1M: 30
}
export const DEFAULT_IMAGE_EDIT_PATH = '/images/edits'
export const DEFAULT_RESPONSES_PATH = '/responses'

export function chatgptProxyBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}/v1`
}

export function detectEndpointProtocol(url: string): ImageEndpointProtocol {
  try {
    const pathname = new URL(url).pathname.toLowerCase()
    if (pathname.endsWith('/images/edits')) return 'edits'
    if (pathname.endsWith('/responses')) return 'responses'
    if (pathname.endsWith('/images/generations')) return 'generations'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

interface StoredProviderConfig {
  mode: ImageProviderMode
  baseUrl?: string
  endpointUrl?: string
  endpointProtocol?: ImageEndpointProtocolChoice
  fallbackEndpointUrl?: string | null
  fallbackEndpointProtocol?: ImageEndpointProtocolChoice | null
  endpointVerified?: boolean
  model?: string
  encryptedApiKey?: string
  chatgptProxyPort?: number
  priceSheet?: TokenPriceSheet
}

export interface ActiveImageProviderSettings {
  mode: 'apikey' | 'chatgpt'
  endpointUrl: string
  endpointProtocol: ImageEndpointProtocolChoice
  fallbackEndpointUrl: string | null
  fallbackEndpointProtocol: ImageEndpointProtocolChoice | null
  model: string
  apiKey: string | null
  chatgptProxyPort: number
  priceSheet: TokenPriceSheet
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
      const endpointUrl = config.endpointUrl ?? migrateLegacyBaseUrl(config.baseUrl) ?? DEFAULT_API_KEY_BASE_URL
      const fallbackEndpointUrl = config.fallbackEndpointUrl ?? null
      return {
        mode,
        configured: Boolean(await this.decryptValue(config.encryptedApiKey ?? '')),
        endpointUrl,
        endpointProtocol: resolveStoredProtocol(config.endpointProtocol, endpointUrl),
        fallbackEndpointUrl,
        fallbackEndpointProtocol: fallbackEndpointUrl ? resolveStoredProtocol(config.fallbackEndpointProtocol, fallbackEndpointUrl) : null,
        endpointVerified: config.endpointVerified ?? false,
        model: config.model ?? DEFAULT_API_KEY_IMAGE_MODEL,
        chatgptLoggedIn: false,
        proxyRunning: false,
        proxyPort: null,
        priceSheet: resolvePriceSheet(config.priceSheet)
      }
    }
    if (mode === 'chatgpt') {
      const proxyPort = config.chatgptProxyPort ?? DEFAULT_CHATGPT_PROXY_PORT
      const endpointUrl = `${chatgptProxyBaseUrl(proxyPort)}${DEFAULT_IMAGE_EDIT_PATH}`
      return {
        mode,
        configured: true,
        endpointUrl,
        endpointProtocol: 'edits',
        fallbackEndpointUrl: null,
        fallbackEndpointProtocol: null,
        endpointVerified: false,
        model: config.model ?? DEFAULT_CHATGPT_IMAGE_MODEL,
        chatgptLoggedIn: false,
        proxyRunning: false,
        proxyPort,
        priceSheet: resolvePriceSheet(config.priceSheet)
      }
    }
    return {
      mode: 'simulated',
      configured: true,
      endpointUrl: null,
      endpointProtocol: null,
      fallbackEndpointUrl: null,
      fallbackEndpointProtocol: null,
      endpointVerified: false,
      model: null,
      chatgptLoggedIn: false,
      proxyRunning: false,
      proxyPort: null,
      priceSheet: null
    }
  }

  async getActiveImageProviderSettings(): Promise<ActiveImageProviderSettings | null> {
    const config = await this.read()
    const mode = normalizeMode(config.mode)
    if (mode === 'apikey') {
      const apiKey = await this.decryptValue(config.encryptedApiKey ?? '')
      if (!apiKey) return null
      const endpointUrl = config.endpointUrl ?? migrateLegacyBaseUrl(config.baseUrl) ?? DEFAULT_API_KEY_BASE_URL
      const fallbackEndpointUrl = config.fallbackEndpointUrl ?? null
      return {
        mode,
        endpointUrl,
        endpointProtocol: resolveStoredProtocol(config.endpointProtocol, endpointUrl),
        fallbackEndpointUrl,
        fallbackEndpointProtocol: fallbackEndpointUrl ? resolveStoredProtocol(config.fallbackEndpointProtocol, fallbackEndpointUrl) : null,
        model: config.model ?? DEFAULT_API_KEY_IMAGE_MODEL,
        apiKey,
        chatgptProxyPort: DEFAULT_CHATGPT_PROXY_PORT,
        priceSheet: resolvePriceSheet(config.priceSheet)
      }
    }
    if (mode === 'chatgpt') {
      const proxyPort = config.chatgptProxyPort ?? DEFAULT_CHATGPT_PROXY_PORT
      const endpointUrl = `${chatgptProxyBaseUrl(proxyPort)}${DEFAULT_IMAGE_EDIT_PATH}`
      return {
        mode,
        endpointUrl,
        endpointProtocol: 'edits',
        fallbackEndpointUrl: null,
        fallbackEndpointProtocol: null,
        model: config.model ?? DEFAULT_CHATGPT_IMAGE_MODEL,
        apiKey: null,
        chatgptProxyPort: proxyPort,
        priceSheet: resolvePriceSheet(config.priceSheet),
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
      const endpointUrl = normalizeEndpointUrl(input.endpointUrl || existing.endpointUrl || migrateLegacyBaseUrl(existing.baseUrl) || DEFAULT_API_KEY_BASE_URL)
      const model = input.model?.trim() || DEFAULT_API_KEY_IMAGE_MODEL
      const endpointProtocol = resolveStoredProtocol(input.endpointProtocol, endpointUrl)
      if (endpointProtocol === 'edits' && isDallE3(model)) {
        throw new Error('dall-e-3 does not support image editing.')
      }
      const fallbackEndpointUrl = typeof input.fallbackEndpointUrl === 'string'
        ? (input.fallbackEndpointUrl.trim() ? normalizeEndpointUrl(input.fallbackEndpointUrl) : null)
        : (existing.fallbackEndpointUrl ?? null)
      if (fallbackEndpointUrl && fallbackEndpointUrl === endpointUrl) {
        throw new Error('降级接口地址不能与主接口地址相同。')
      }
      const fallbackEndpointProtocol = fallbackEndpointUrl ? resolveStoredProtocol(input.fallbackEndpointProtocol, fallbackEndpointUrl) : null
      const suppliedApiKey = input.apiKey?.trim()
      const encryptedApiKey = suppliedApiKey ? await this.encryptValue(suppliedApiKey) : existing.encryptedApiKey
      if (!encryptedApiKey || !(await this.decryptValue(encryptedApiKey))) {
        throw new Error('Please enter a valid image API Key.')
      }
      const changed = endpointUrl !== (existing.endpointUrl ?? migrateLegacyBaseUrl(existing.baseUrl))
        || endpointProtocol !== existing.endpointProtocol
        || fallbackEndpointUrl !== existing.fallbackEndpointUrl
        || fallbackEndpointProtocol !== existing.fallbackEndpointProtocol
        || model !== existing.model
      await this.write({ mode, endpointUrl, endpointProtocol, fallbackEndpointUrl, fallbackEndpointProtocol, endpointVerified: changed ? false : (existing.endpointVerified ?? false), model, encryptedApiKey, priceSheet: normalizePriceSheet(input.priceSheet, existing.priceSheet) })
      return
    }
    const proxyPort = normalizePort(input.chatgptProxyPort ?? existing.chatgptProxyPort ?? DEFAULT_CHATGPT_PROXY_PORT)
    const model = input.model?.trim() || existing.model || DEFAULT_CHATGPT_IMAGE_MODEL
    await this.write({ ...existing, mode: 'chatgpt', model, chatgptProxyPort: proxyPort, priceSheet: normalizePriceSheet(input.priceSheet, existing.priceSheet) })
  }

  async markEndpointVerified(): Promise<void> {
    const existing = await this.read()
    if (existing.mode === 'apikey') {
      await this.write({ ...existing, endpointVerified: true })
    }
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
        endpointUrl: typeof value.endpointUrl === 'string' ? value.endpointUrl : undefined,
        endpointProtocol: normalizeProtocolChoice(value.endpointProtocol),
        fallbackEndpointUrl: typeof value.fallbackEndpointUrl === 'string' ? value.fallbackEndpointUrl : undefined,
        fallbackEndpointProtocol: normalizeProtocolChoice(value.fallbackEndpointProtocol),
        baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : undefined,
        endpointVerified: typeof value.endpointVerified === 'boolean' ? value.endpointVerified : undefined,
        model: typeof value.model === 'string' ? value.model : undefined,
        encryptedApiKey: typeof value.encryptedApiKey === 'string' ? value.encryptedApiKey : undefined,
        chatgptProxyPort: typeof value.chatgptProxyPort === 'number' ? value.chatgptProxyPort : undefined,
        priceSheet: normalizePriceSheet(value.priceSheet, undefined)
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
    throw new Error('Windows secure storage is unavailable.')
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
    throw new Error('端口必须在 1-65535 之间。')
  }
  return port
}

function normalizePrice(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const price = Number(value)
  if (!Number.isFinite(price) || price < 0 || price > 10000) throw new Error('Price must be a number between 0 and 10000.')
  return Math.round(price * 10000) / 10000
}

function normalizePriceSheet(value: Partial<TokenPriceSheet> | undefined, base: TokenPriceSheet | undefined): TokenPriceSheet | undefined {
  if (!value && !base) return undefined
  const fallback = base ?? DEFAULT_GPT_IMAGE_2_PRICE_SHEET
  const input = normalizePrice(value?.inputPricePer1M)
  const cached = normalizePrice(value?.cachedInputPricePer1M)
  const output = normalizePrice(value?.outputPricePer1M)
  if (!value) return fallback
  return {
    inputPricePer1M: input ?? fallback.inputPricePer1M,
    cachedInputPricePer1M: cached ?? fallback.cachedInputPricePer1M,
    outputPricePer1M: output ?? fallback.outputPricePer1M
  }
}

function resolvePriceSheet(value: TokenPriceSheet | undefined): TokenPriceSheet {
  return value ?? DEFAULT_GPT_IMAGE_2_PRICE_SHEET
}

function normalizeEndpointUrl(value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value.trim())
  } catch {
    throw new Error('Invalid image service endpoint URL.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Endpoint URL must use http or https.')
  }
  return parsed.toString().replace(/\/$/, '')
}

function normalizeProtocolChoice(value: unknown): ImageEndpointProtocolChoice | undefined {
  return value === 'edits' || value === 'responses' ? value : undefined
}

function toProtocolChoice(protocol: ImageEndpointProtocol): ImageEndpointProtocolChoice {
  return protocol === 'edits' ? 'edits' : 'responses'
}

function resolveStoredProtocol(choice: ImageEndpointProtocolChoice | null | undefined, endpointUrl: string): ImageEndpointProtocolChoice {
  return choice ?? toProtocolChoice(detectEndpointProtocol(endpointUrl))
}

function migrateLegacyBaseUrl(value: string | undefined): string | undefined {
  if (!value) return undefined
  const base = normalizeEndpointUrl(value)
  return `${base}${DEFAULT_IMAGE_EDIT_PATH}`
}

function isDallE3(model: string): boolean {
  return /(^|\/)dall-e-3$/i.test(model.trim())
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'
}
