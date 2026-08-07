import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ImageGenerationProvider, MaterialReplacementRequest, ProviderStatus, ProviderSubmission } from './provider'
import type { ActiveImageProviderSettings } from './provider-config'

interface ImageEditJob {
  status: ProviderStatus
  request: MaterialReplacementRequest
}

interface ImagesEditResult {
  data?: Array<{ b64_json?: string; url?: string }>
}

/**
 * OpenAI-compatible Image API adapter for /v1/images/edits. It is used by both
 * the API Key mode (direct call to any OpenAI-compatible service) and the
 * ChatGPT mode (call to the local openai-oauth proxy). The first attached image
 * is the baseline; subsequent attachments are material references.
 */
export class OpenAiImagesEditsProvider implements ImageGenerationProvider {
  private readonly jobs = new Map<string, ImageEditJob>()
  private readonly settings: ActiveImageProviderSettings

  constructor(settings: ActiveImageProviderSettings) {
    this.settings = settings
  }

  async submit(request: MaterialReplacementRequest): Promise<ProviderSubmission> {
    const externalId = `images-edits-${randomUUID()}`
    this.jobs.set(externalId, { status: { state: 'queued' }, request })
    void this.process(externalId)
    return { externalId }
  }

  async getStatus(externalId: string): Promise<ProviderStatus> {
    const job = this.jobs.get(externalId)
    return job?.status ?? { state: 'failed', error: '图像编辑服务任务状态已丢失，请从该渲染项创建重跑版本。' }
  }

  async cancel(externalId: string): Promise<void> {
    const job = this.jobs.get(externalId)
    if (job && ['queued', 'processing'].includes(job.status.state)) job.status = { state: 'cancelled' }
  }

  private async process(externalId: string): Promise<void> {
    const job = this.jobs.get(externalId)
    if (!job) return
    try {
      job.status = { state: 'processing' }
      const image = await this.editImage(job.request)
      if (job.status.state === 'cancelled') return
      await fs.mkdir(path.dirname(job.request.outputPath), { recursive: true })
      const temporaryPath = `${job.request.outputPath}.part`
      await fs.writeFile(temporaryPath, image)
      await fs.rename(temporaryPath, job.request.outputPath)
      job.status = { state: 'completed', outputPath: job.request.outputPath }
    } catch (error) {
      if (job.status.state === 'cancelled') return
      job.status = { state: 'failed', error: readableError(error) }
    }
  }

  private async editImage(request: MaterialReplacementRequest): Promise<Buffer> {
    const form = new FormData()
    form.set('model', this.settings.model)
    form.set('prompt', `第一张输入图是基准标准图，后续输入图是目标膜色参考图。${request.prompt}`)
    form.set('response_format', 'b64_json')
    form.set('output_format', 'png')
    form.set('quality', 'high')
    form.set('size', 'auto')
    for (const filePath of [request.sourceImagePath, ...request.materialReferencePaths]) {
      const bytes = await fs.readFile(filePath)
      form.append('image[]', new Blob([bytes], { type: mimeFor(filePath) }), path.basename(filePath))
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 120_000)
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const headers: Record<string, string> = {}
        if (this.settings.apiKey) headers.Authorization = `Bearer ${this.settings.apiKey}`
        const response = await fetch(`${this.settings.baseUrl}/images/edits`, {
          method: 'POST',
          headers,
          body: form,
          signal: controller.signal
        })
        const payloadText = await response.text()
        if (!response.ok) {
          if (isRetryableStatus(response.status) && attempt < 2) {
            await delay(retryDelay(response, attempt))
            continue
          }
          throw new Error(`图像编辑服务返回 HTTP ${response.status}：${compactMessage(payloadText)}`)
        }
        let payload: ImagesEditResult
        try {
          payload = JSON.parse(payloadText) as ImagesEditResult
        } catch {
          throw new Error('图像编辑服务返回的不是可识别的 JSON 图像结果。')
        }
        const result = payload.data?.[0]
        if (result?.b64_json) return decodeImage(result.b64_json)
        if (result?.url) return downloadResult(result.url, controller.signal)
        throw new Error('图像编辑服务未返回图片数据。请确认模型支持 /v1/images/edits。')
      }
      throw new Error('图像编辑服务在重试后仍未返回图片。')
    } finally {
      clearTimeout(timeout)
    }
  }
}

async function downloadResult(url: string, signal: AbortSignal): Promise<Buffer> {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`无法下载图像编辑结果（HTTP ${response.status}）。`)
  return Buffer.from(await response.arrayBuffer())
}

function mimeFor(filePath: string): string {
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

function decodeImage(value: string): Buffer {
  const output = Buffer.from(value.startsWith('data:') ? value.slice(value.indexOf(',') + 1) : value, 'base64')
  if (output.length < 64) throw new Error('图像编辑服务返回的图像数据无效。')
  return output
}

function compactMessage(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 360) || '未提供错误详情'
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504
}

function retryDelay(response: Response, attempt: number): number {
  const retryAfter = Number(response.headers.get('retry-after'))
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1_000, 15_000)
  return 1_000 * (attempt + 1)
}

function readableError(error: unknown): string {
  if (error instanceof Error && error.name === 'AbortError') return '图像编辑服务响应超时（2 分钟），该渲染项已标记为失败。'
  return error instanceof Error ? error.message : '图像编辑服务生成失败。'
}

const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds))
