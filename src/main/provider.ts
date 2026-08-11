import { randomUUID } from 'node:crypto'
import type { BaselineImageRole } from '../shared/domain'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'

export interface MaterialReplacementRequest {
  renderCorrelationId: string
  sourceImagePath: string
  materialReferencePaths: string[]
  productReferencePaths?: string[]
  prompt: string
  sourceImageRole?: Exclude<BaselineImageRole, 'design'>
  outputPath: string
}

export interface ProviderSubmission {
  externalId: string
}

export interface ProviderStatus {
  state: 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled'
  outputPath?: string
  error?: string
  usage?: ProviderUsage
}

export interface ProviderUsage {
  provider?: string
  model?: string
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  totalTokens?: number
  raw?: Record<string, unknown>
  costUsd?: number
  costKind?: 'actual' | 'estimated'
}

export interface ImageGenerationProvider {
  submit(request: MaterialReplacementRequest): Promise<ProviderSubmission>
  getStatus(externalId: string): Promise<ProviderStatus>
  cancel(externalId: string): Promise<void>
  supportsImageEdit(): boolean
}

interface SimulatedJob {
  status: ProviderStatus
  request: MaterialReplacementRequest
}

/**
 * A deterministic local provider used to test queue, versioning and review flows.
 * It deliberately never claims to have replaced material: its result carries a visible watermark.
 */
export class SimulatedMaterialProvider implements ImageGenerationProvider {
  private readonly jobs = new Map<string, SimulatedJob>()

  supportsImageEdit(): boolean {
    return true
  }

  async submit(request: MaterialReplacementRequest): Promise<ProviderSubmission> {
    const externalId = `mock-${randomUUID()}`
    this.jobs.set(externalId, { status: { state: 'queued' }, request })
    void this.process(externalId)
    return { externalId }
  }

  async getStatus(externalId: string): Promise<ProviderStatus> {
    const job = this.jobs.get(externalId)
    if (!job) return { state: 'failed', error: '模拟服务任务不存在' }
    return job.status
  }

  async cancel(externalId: string): Promise<void> {
    const job = this.jobs.get(externalId)
    if (job && ['queued', 'processing'].includes(job.status.state)) job.status = { state: 'cancelled' }
  }

  private async process(externalId: string): Promise<void> {
    const job = this.jobs.get(externalId)
    if (!job) return
    try {
      await delay(250)
      if (job.status.state === 'cancelled') return
      job.status = { state: 'processing' }
      await delay(350)
      if (job.status.state === 'cancelled') return

      await fs.mkdir(path.dirname(job.request.outputPath), { recursive: true })
      const watermark = Buffer.from(`<svg width="760" height="88" xmlns="http://www.w3.org/2000/svg">
        <rect x="0" y="0" width="760" height="88" fill="#172033" fill-opacity="0.86"/>
        <text x="32" y="55" font-family="Arial, Microsoft YaHei" font-size="30" fill="#e5f2ff">模拟生成 · 接入真实 AI 后将替换此结果</text>
      </svg>`)
      await sharp(job.request.sourceImagePath)
        .rotate()
        .composite([{ input: watermark, gravity: 'south' }])
        .png()
        .toFile(job.request.outputPath)
      job.status = { state: 'completed', outputPath: job.request.outputPath }
    } catch (error) {
      job.status = { state: 'failed', error: error instanceof Error ? error.message : '模拟生成失败' }
    }
  }
}

const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds))
