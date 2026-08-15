import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
// SCENE_MATERIAL_PROMPT is defined locally to avoid ESM resolution issues
// with the test runner. Keep in sync with src/shared/domain.ts.
const SCENE_MATERIAL_PROMPT = `当前任务是场景图换色，需要编辑的是场景图本身，不是单品设计稿。输入图片顺序：第 1 张是需要编辑的场景图，第 2 张是目标膜色参考图，第 3 张是产品外观参考图（产品立面图或细节图）。请先仔细对照产品外观参考图中产品的轮廓、结构、把手、比例和关键特征，在场景图中定位同一个目标产品；只替换该目标产品指定表面的颜色和纹理。场景中的其他产品、家具、墙面、地面、灯光、装饰、文字、标签和 Logo 必须保持不变，不得把整个场景或其他物品一起换色，也不得改变目标产品的位置、角度和比例。`
import type { ImageEndpointProtocolChoice, TokenPriceSheet } from '../shared/domain'
import type { ImageGenerationProvider, MaterialReplacementRequest, ProviderStatus, ProviderSubmission, ProviderUsage } from './provider'
import type { ActiveImageProviderSettings } from './provider-config'

interface ImageEditJob {
  status: ProviderStatus
  request: MaterialReplacementRequest
}

interface ImagesEditResult {
  data?: Array<{ b64_json?: string; url?: string }>
  output?: Array<{ type?: string; action?: string; result?: string }>
  usage?: Record<string, unknown>
  error?: { message?: string; code?: string; type?: string }
}

const MAX_ATTEMPTS = 4
const MAX_UPLOAD_DIMENSION = 1536
const REQUEST_TIMEOUT_MS = 150_000
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// Local copy avoids ESM resolution issues with the Node test runner.
// Keep in sync with DEFAULT_GPT_IMAGE_2_PRICE_SHEET in src/main/provider-config.ts.
const DEFAULT_PRICE_SHEET: TokenPriceSheet = { inputPricePer1M: 8, cachedInputPricePer1M: 2, outputPricePer1M: 30 }

/**
 * OpenAI-compatible image generation adapter. Each render tries the configured
 * primary endpoint first, then the optional user-configured fallback endpoint.
 * Every endpoint carries an explicit protocol choice: 'edits' (multipart
 * /images/edits) or 'responses' (JSON Responses image tool). For 'responses',
 * an HTTP 426 or HTML 502 falls back to the Responses WebSocket protocol.
 */
export class OpenAiImagesEditsProvider implements ImageGenerationProvider {
  private readonly jobs = new Map<string, ImageEditJob>()
  private readonly requestControllers = new Map<string, AbortController>()
  private readonly settings: ActiveImageProviderSettings

  constructor(settings: ActiveImageProviderSettings) {
    this.settings = {
      mode: settings.mode,
      endpointUrl: settings.endpointUrl,
      endpointProtocol: settings.endpointProtocol === 'edits' ? 'edits' : 'responses',
      fallbackEndpointUrl: settings.fallbackEndpointUrl ?? null,
      fallbackEndpointProtocol: settings.fallbackEndpointProtocol === 'edits' ? 'edits' : (settings.fallbackEndpointProtocol === 'responses' ? 'responses' : null),
      model: settings.model,
      apiKey: settings.apiKey ?? null,
      chatgptProxyPort: settings.chatgptProxyPort,
      priceSheet: settings.priceSheet ?? DEFAULT_PRICE_SHEET
    }
  }

  supportsImageEdit(): boolean {
    return this.settings.mode === 'apikey' || this.settings.mode === 'chatgpt'
  }

  async submit(request: MaterialReplacementRequest): Promise<ProviderSubmission> {
    const externalId = `images-${randomUUID()}`
    this.jobs.set(externalId, { status: { state: 'queued' }, request })
    void this.process(externalId)
    return { externalId }
  }

  async getStatus(externalId: string): Promise<ProviderStatus> {
    const job = this.jobs.get(externalId)
    return job?.status ?? { state: 'failed', error: '图像服务任务状态已丢失，请从该渲染项创建重跑版本。' }
  }

  async cancel(externalId: string): Promise<void> {
    const job = this.jobs.get(externalId)
    if (job && ['queued', 'processing'].includes(job.status.state)) {
      job.status = { state: 'cancelled' }
      this.requestControllers.get(externalId)?.abort()
    }
  }

  private async process(externalId: string): Promise<void> {
    const job = this.jobs.get(externalId)
    if (!job) return
    try {
      job.status = { state: 'processing' }
      const result = await this.requestImage(job.request, externalId)
      if (job.status.state === 'cancelled') return
      await fs.mkdir(path.dirname(job.request.outputPath), { recursive: true })
      const temporaryPath = `${job.request.outputPath}.part`
      await fs.writeFile(temporaryPath, result.image)
      await fs.rename(temporaryPath, job.request.outputPath)
      job.status = { state: 'completed', outputPath: job.request.outputPath, usage: result.usage }
    } catch (error) {
      if (job.status.state === 'cancelled') return
      job.status = { state: 'failed', error: readableError(error) }
    }
  }

  private async requestImage(request: MaterialReplacementRequest, externalId: string): Promise<{ image: Buffer; usage: ProviderUsage }> {
    const errors: string[] = []
    for (const candidate of buildEndpointCandidates(this.settings)) {
      try {
        return await this.requestImageAtEndpoint(candidate.url, candidate.protocol, request, externalId)
      } catch (error) {
        if (this.jobs.get(externalId)?.status.state === 'cancelled') throw error
        const detail = error instanceof Error ? error.message : String(error)
        errors.push(`${candidate.url} (${candidate.protocol}): ${detail}`)
      }
    }
    throw new Error('All configured image service endpoints failed. ' + errors.join(' | '))
  }

  private async requestImageAtEndpoint(endpointUrl: string, protocol: ImageEndpointProtocolChoice, request: MaterialReplacementRequest, externalId: string): Promise<{ image: Buffer; usage: ProviderUsage }> {
    let lastError: Error | null = null
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const controller = new AbortController()
      this.requestControllers.set(externalId, controller)
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      try {
        const multipartField = protocol === 'edits' && attempt > 0 ? 'image[]' : 'image'
        const { headers, body } = await buildRequest(this.settings, request, endpointUrl, protocol, multipartField)
        const response = await fetch(endpointUrl, { method: 'POST', headers, body, signal: controller.signal })
        const responseBodyIsHtml = (response.headers.get('content-type') ?? '').toLowerCase().includes('text/html')
        const payloadText = protocol === 'responses' && (response.status === 426 || (response.status === 502 && responseBodyIsHtml))
          ? JSON.stringify(await requestResponsesOverWebSocket(endpointUrl, this.settings.apiKey, body, controller.signal))
          : await response.text()
        if (!response.ok && response.status !== 426) {
          lastError = new Error(extractErrorDetail(payloadText, response.status))
          if (isRetryableStatus(response.status) && attempt < MAX_ATTEMPTS - 1) {
            await delay(retryDelay(response, attempt))
            continue
          }
          throw lastError
        }
        let payload: ImagesEditResult
        try {
          payload = JSON.parse(payloadText) as ImagesEditResult
        } catch {
          throw new Error('图像服务返回的不是可识别的 JSON 图片结果。')
        }
        const usage = parseUsage(payload.usage, this.settings.model, this.settings.priceSheet)
        const result = payload.data?.[0]
        if (result?.b64_json) return { image: decodeImage(result.b64_json), usage }
        if (result?.url) return { image: await downloadResult(result.url, controller.signal), usage }
        const encodedImage = findImagePayload(payload)
        if (encodedImage) return { image: decodeImage(encodedImage), usage }
        lastError = new Error(extractUpstreamError(payload) ?? '图像服务未返回图片数据。请确认接口地址与模型支持图片生成/编辑。')
        if (attempt < MAX_ATTEMPTS - 1) {
          await delay(2_000 * (attempt + 1))
          continue
        }
        throw lastError
      } catch (error) {
        if (this.jobs.get(externalId)?.status.state === 'cancelled') throw error
        if (error instanceof Error && error.name === 'AbortError') {
          lastError = new Error('图像服务响应超时（2.5 分钟），该渲染项已标记为失败。')
          if (attempt < MAX_ATTEMPTS - 1) {
            await delay(1_000)
            continue
          }
          throw lastError
        }
        throw error
      } finally {
        clearTimeout(timeout)
        if (this.requestControllers.get(externalId) === controller) this.requestControllers.delete(externalId)
      }
    }
    throw lastError ?? new Error('图像服务在重试后仍未返回图片。')
  }
}

function buildEndpointCandidates(settings: ActiveImageProviderSettings): Array<{ url: string; protocol: ImageEndpointProtocolChoice }> {
  const candidates: Array<{ url: string; protocol: ImageEndpointProtocolChoice }> = [
    { url: settings.endpointUrl, protocol: settings.endpointProtocol }
  ]
  if (settings.fallbackEndpointUrl && settings.fallbackEndpointUrl !== settings.endpointUrl) {
    candidates.push({ url: settings.fallbackEndpointUrl, protocol: settings.fallbackEndpointProtocol ?? 'responses' })
  }
  return candidates
}

async function buildRequest(settings: ActiveImageProviderSettings, request: MaterialReplacementRequest, endpointUrl: string, protocol: ImageEndpointProtocolChoice, multipartField = 'image'): Promise<{ headers: Record<string, string>; body: BodyInit }> {
  const headers: Record<string, string> = {}
  if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`
  if (request.materialReferencePaths.length === 0) {
    throw new Error('材质替换请求缺少膜色参考图。请确认渲染任务包含一张目标膜色参考图。')
  }
  if (request.materialReferencePaths.length > 1) {
    throw new Error(`每次材质替换只允许一张膜色参考图，当前提交了 ${request.materialReferencePaths.length} 张。请为每个膜色组仅保留一张参考图。`)
  }
  const isScene = request.sourceImageRole === 'scene'
  const roleInstruction = isScene ? SCENE_MATERIAL_PROMPT : '当前第一张输入图是需要编辑的标准产品图（立面图或细节图），只修改该产品指定表面的材质。'
  const inputOrder = isScene
    ? '输入图片顺序：第 1 张是需要编辑的场景图，第 2 张是目标膜色参考图，第 3 张是产品外观参考图（用于在场景中定位同一个目标产品）。'
    : '输入图片顺序：第 1 张是需要编辑的产品图，第 2 张是目标膜色参考图。'
  const prompt = [
    '这是图像编辑任务，不是文生图任务。',
    roleInstruction,
    inputOrder,
    '第 2 张膜色参考图只是颜色和纹理的来源，不是新的构图主体。',
    '只修改原始产品指定表面的颜色和纹理，保持原图的产品、轮廓、结构、视角、构图、背景、家具、文字、标签和 Logo 完全不变。',
    '禁止把膜色参考图当作主体，禁止生成与原始产品无关的新产品或新场景。',
    request.prompt
  ].join('\n')
  const imageEntries: Array<{ filePath: string; role: string }> = [
    { filePath: request.sourceImagePath, role: isScene ? '0_scene' : '0_baseline' },
    { filePath: request.materialReferencePaths[0], role: '1_material' },
    ...(request.productReferencePaths ?? []).map((filePath, index) => ({ filePath, role: `${index + 2}_product` }))
  ]
  if (protocol !== 'edits') {
    const content: Array<Record<string, unknown>> = []
    for (const { filePath } of imageEntries) {
      const { buffer, mime } = await normalizeImageForUpload(filePath)
      content.push({ type: 'input_image', image_url: `data:${mime};base64,${buffer.toString('base64')}`, detail: 'high' })
    }
    content.unshift({ type: 'input_text', text: prompt })
    return {
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: settings.model,
        input: [{ role: 'user', content }],
        tools: [{ type: 'image_generation' }],
        tool_choice: { type: 'image_generation' },
        stream: false
      })
    }
  }
  const form = new FormData()
  form.set('model', settings.model)
  form.set('prompt', prompt)
  form.set('response_format', 'b64_json')
  form.set('size', 'auto')
  if (settings.mode === 'apikey') {
    form.set('output_format', 'png')
    form.set('quality', 'high')
  }
  for (const { filePath, role } of imageEntries) {
    const { buffer, mime } = await normalizeImageForUpload(filePath)
    const extension = mime === 'image/jpeg' ? '.jpg' : mime === 'image/webp' ? '.webp' : '.png'
    form.append(multipartField, new Blob([new Uint8Array(buffer)], { type: mime }), `${role}${extension}`)
  }
  return { headers, body: form }
}

async function requestResponsesOverWebSocket(endpointUrl: string, apiKey: string | null, body: BodyInit, signal: AbortSignal): Promise<ImagesEditResult> {
  if (typeof body !== 'string') throw new Error('Responses WebSocket fallback requires a JSON request body.')
  const websocketUrl = endpointUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
  const WebSocketConstructor = (globalThis as unknown as { WebSocket?: new (url: string, options?: unknown) => any }).WebSocket
  if (!WebSocketConstructor) throw new Error('WebSocket is unavailable; cannot call /v1/responses.')
  return await new Promise<ImagesEditResult>((resolve, reject) => {
    let settled = false
    let completed = false
    let socket: any
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      callback()
    }
    const abort = (): void => {
      try { socket?.close() } catch { /* ignore close errors */ }
      finish(() => reject(new Error('Responses WebSocket request was cancelled.')))
    }
    try {
      socket = new WebSocketConstructor(websocketUrl, { headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {} })
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error(String(error))))
      return
    }
    signal.addEventListener('abort', abort, { once: true })
    socket.addEventListener('open', () => socket.send(body))
    socket.addEventListener('message', (event: { data: unknown }) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data)
      let parsed: any
      try { parsed = JSON.parse(raw) } catch { return }
      if (parsed?.type === 'response.failed' || parsed?.type === 'error') {
        const error = parsed.error ?? parsed.response?.error
        finish(() => reject(new Error(error?.message ?? 'Responses WebSocket returned an error.')))
        return
      }
      if (parsed?.type === 'response.completed') {
        completed = true
        const response = parsed.response ?? parsed
        finish(() => { try { socket.close() } catch { /* ignore close errors */ }; resolve(response as ImagesEditResult) })
      }
    })
    socket.addEventListener('error', (event: { message?: string }) => finish(() => reject(new Error(event.message || 'Responses WebSocket connection failed.'))))
    socket.addEventListener('close', (event: { code?: number; reason?: string }) => {
      if (completed || settled) return
      const reason = event.reason ? ': ' + event.reason : ''
      finish(() => reject(new Error('Responses WebSocket closed (' + (event.code ?? 'unknown') + ')' + reason)))
    })
  })
}

function findImagePayload(payload: unknown): string | null {
  const visited = new Set<object>()
  const visit = (value: unknown): string | null => {
    if (!value || typeof value !== 'object') return null
    if (visited.has(value)) return null
    visited.add(value)
    const record = value as Record<string, unknown>
    for (const key of ['result', 'b64_json', 'image_base64']) {
      const candidate = record[key]
      if (typeof candidate === 'string' && candidate.length > 32) return candidate
    }
    for (const key of ['output', 'data', 'content']) {
      const nested = record[key]
      if (Array.isArray(nested)) {
        for (const item of nested) {
          const found = visit(item)
          if (found) return found
        }
      } else {
        const found = visit(nested)
        if (found) return found
      }
    }
    return null
  }
  return visit(payload)
}
function parseUsage(value: Record<string, unknown> | undefined, model: string, priceSheet: TokenPriceSheet): ProviderUsage {
  const inputTokens = numberValue(value, ['input_tokens', 'prompt_tokens', 'inputTokens'])
  const outputTokens = numberValue(value, ['output_tokens', 'completion_tokens', 'outputTokens'])
  const details = asRecord(value?.input_tokens_details)
  const cachedInputTokens = numberValue(details, ['cached_tokens']) ?? numberValue(value, ['cached_tokens'])
  const totalTokens = numberValue(value, ['total_tokens', 'totalTokens']) ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined)
  const reportedCost = numberValue(value, ['cost_usd', 'costUsd', 'cost'])
  const base: ProviderUsage = { provider: 'openai-compatible', model, inputTokens, outputTokens, cachedInputTokens, totalTokens, raw: value }
  if (reportedCost !== undefined) return { ...base, costUsd: reportedCost, costKind: 'actual' }
  const estimatedCost = estimateCostUsd(inputTokens, cachedInputTokens, outputTokens, priceSheet)
  if (estimatedCost !== null) return { ...base, costUsd: estimatedCost, costKind: 'estimated' }
  return base
}

function estimateCostUsd(inputTokens: number | undefined, cachedInputTokens: number | undefined, outputTokens: number | undefined, priceSheet: TokenPriceSheet): number | null {
  if (inputTokens === undefined && outputTokens === undefined) return null
  const cached = Math.min(cachedInputTokens ?? 0, inputTokens ?? 0)
  const uncached = Math.max((inputTokens ?? 0) - cached, 0)
  const cost = (uncached * priceSheet.inputPricePer1M + cached * priceSheet.cachedInputPricePer1M + (outputTokens ?? 0) * priceSheet.outputPricePer1M) / 1_000_000
  return Math.round(cost * 1_000_000) / 1_000_000
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function numberValue(value: Record<string, unknown> | undefined, keys: string[]): number | undefined {
  if (!value) return undefined
  for (const key of keys) {
    const candidate = value[key]
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  return undefined
}

async function downloadResult(url: string, signal: AbortSignal): Promise<Buffer> {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`无法下载图像服务结果（HTTP ${response.status}）。`)
  return Buffer.from(await response.arrayBuffer())
}

/** Detects the real image content type from file magic bytes so multipart
 * uploads match what the image service inspects, not just the file extension. */
export async function detectImageMime(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(16)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const head = buffer.subarray(0, bytesRead)
    if (head.length >= 8 && head.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png'
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
    if (head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
    if (head.length >= 4 && head.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif'
    if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return 'image/bmp'
    if (head.length >= 4 && (head.subarray(0, 4).toString('latin1') === 'II*\u0000' || head.subarray(0, 4).toString('latin1') === 'MM\u0000*')) return 'image/tiff'
    return extensionMime(filePath)
  } finally {
    await handle.close()
  }
}

function extensionMime(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
    case '.jpe':
    case '.jfif': return 'image/jpeg'
    case '.png': return 'image/png'
    case '.webp': return 'image/webp'
    case '.bmp': return 'image/bmp'
    case '.tif':
    case '.tiff': return 'image/tiff'
    default: return 'application/octet-stream'
  }
}

/**
 * Normalizes input images before upload: caps the longest side at
 * MAX_UPLOAD_DIMENSION and re-encodes exotic formats, so requests stay small
 * and avoid gateway/upstream timeouts that surface as HTTP 502/504.
 */
export async function normalizeImageForUpload(filePath: string): Promise<{ buffer: Buffer; mime: string }> {
  try {
    const metadata = await sharp(filePath).metadata()
    const longest = Math.max(metadata.width ?? 0, metadata.height ?? 0)
    const format = metadata.format
    if (longest <= MAX_UPLOAD_DIMENSION && (format === 'png' || format === 'jpeg' || format === 'webp')) {
      return { buffer: await fs.readFile(filePath), mime: format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png' }
    }
    let pipeline = sharp(filePath)
    if (longest > MAX_UPLOAD_DIMENSION) {
      pipeline = pipeline.resize({ width: MAX_UPLOAD_DIMENSION, height: MAX_UPLOAD_DIMENSION, fit: 'inside', withoutEnlargement: true })
    }
    if (format === 'jpeg') return { buffer: await pipeline.jpeg({ quality: 90 }).toBuffer(), mime: 'image/jpeg' }
    if (format === 'webp') return { buffer: await pipeline.webp().toBuffer(), mime: 'image/webp' }
    return { buffer: await pipeline.png().toBuffer(), mime: 'image/png' }
  } catch {
    return { buffer: await fs.readFile(filePath), mime: await detectImageMime(filePath) }
  }
}

function decodeImage(value: string): Buffer {
  const output = Buffer.from(value.startsWith('data:') ? value.slice(value.indexOf(',') + 1) : value, 'base64')
  if (output.length < 64) throw new Error('图像服务返回的图片数据无效。')
  return output
}

function extractErrorDetail(payloadText: string, status: number): string {
  let code: string | null = null
  let message: string | null = null
  try {
    const parsed = JSON.parse(payloadText) as { error?: { code?: string; type?: string; message?: string }; code?: string; message?: string }
    code = parsed?.error?.code ?? parsed?.error?.type ?? parsed?.code ?? null
    message = parsed?.error?.message ?? parsed?.message ?? null
  } catch {
    // Non-JSON body falls back to raw text below.
  }
  if (/<!doctype html|<html/i.test(payloadText.slice(0, 512))) {
    const hint = status === 502 || status === 503 || status === 504
      ? '服务端返回了网页错误页，通常是网关上游繁忙、超时或请求体过大。请稍后重试，或减小图片尺寸后再生成。'
      : '服务端返回了网页错误页，请稍后重试或检查接口地址是否正确。'
    return `图像服务返回 HTTP ${status}（服务端错误页）：${hint}`
  }
  const codePart = typeof code === 'string' && code.length > 0 ? `（${code}）` : ''
  const messagePart = typeof message === 'string' && message.length > 0 ? compactMessage(message) : compactMessage(payloadText)
  return `图像服务返回 HTTP ${status}${codePart}：${messagePart}`
}

function compactMessage(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 360) || '未提供错误详情。'
}

function extractUpstreamError(payload: ImagesEditResult): string | null {
  const code = payload.error?.code ?? payload.error?.type
  const message = payload.error?.message
  if (typeof message === 'string' && message.length > 0) {
    return `图像服务返回异常${code ? `（${code}）` : ''}：${message}`
  }
  if (typeof code === 'string' && code.length > 0) {
    return `图像服务返回异常（${code}），未提供详细说明。`
  }
  const responseImage = payload.output?.find((item) => item.type === 'image_generation_call')
  if (responseImage?.action && responseImage.action !== 'edit') return `Responses 图像动作不是 edit，而是 ${responseImage.action}。`
  return null
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504
}

function retryDelay(response: Response, attempt: number): number {
  const retryAfter = Number(response.headers.get('retry-after'))
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1_000, 30_000)
  if (response.status === 502 || response.status === 503 || response.status === 504) {
    return Math.min(30_000, 3_000 * 2 ** attempt)
  }
  if (response.status === 429) return Math.min(30_000, 5_000 + 2_000 * attempt)
  return 1_000 * (attempt + 1)
}

function readableError(error: unknown): string {
  if (error instanceof Error && error.name === 'AbortError') return '图像服务响应超时（2.5 分钟），该渲染项已标记为失败。'
  return error instanceof Error ? error.message : '图像服务生成失败。'
}

const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds))
