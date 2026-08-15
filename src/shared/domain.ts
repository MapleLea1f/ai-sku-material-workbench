export type AssetKind = 'baseline' | 'material'
export type TaskStatus = 'draft' | 'queued' | 'processing' | 'needs_review' | 'completed' | 'failed'
export type RenderStatus = 'queued' | 'processing' | 'needs_review' | 'approved' | 'failed'
export type ImageProviderMode = 'simulated' | 'apikey' | 'chatgpt'
export type ImageEndpointProtocol = 'edits' | 'responses' | 'generations' | 'unknown'
export type ImageEndpointProtocolChoice = 'edits' | 'responses'
export type BaselineImageRole = 'standard' | 'scene' | 'design'

export interface ProductCodeParts {
  moldCode: string
  processCode: string | null
  membraneCode: string | null
  rawCode: string
}

const PRODUCT_CODE_PATTERN = /[A-Za-z0-9]+(?:-[A-Za-z0-9]+){0,2}/g

function isLikelyMembraneCode(value: string): boolean {
  return /^[A-Z][A-Z0-9]{1,}$/.test(value) && /\d/.test(value)
}

function isStandaloneMembraneCode(value: string): boolean {
  return /^[A-Z][A-Z0-9]{1,}$/.test(value)
}

export function parseProductCode(value: string): ProductCodeParts | null {
  const candidates = value.toUpperCase().match(PRODUCT_CODE_PATTERN) ?? []
  const validCandidates = candidates.filter((item) => /\d/.test(item.split('-')[0]))
  const longestLength = Math.max(...validCandidates.map((item) => item.split('-').length), 0)
  const candidate = validCandidates.filter((item) => item.split('-').length === longestLength).at(-1)
  if (!candidate) return null
  const segments = candidate.split('-')
  if (segments.length === 3) {
    return { moldCode: segments[0], processCode: segments[1] || null, membraneCode: segments[2] || null, rawCode: candidate }
  }
  if (segments.length === 2 && isLikelyMembraneCode(segments[1])) {
    return { moldCode: segments[0], processCode: null, membraneCode: segments[1], rawCode: candidate }
  }
  return { moldCode: segments[0], processCode: segments[1] || null, membraneCode: null, rawCode: candidate }
}

export function formatProductCode(parts: Pick<ProductCodeParts, 'moldCode' | 'processCode' | 'membraneCode'>): string {
  return [parts.moldCode, parts.processCode, parts.membraneCode].filter((part): part is string => Boolean(part?.trim())).join('-')
}

export function membraneCodeFrom(value: string | null | undefined): string | null {
  if (!value?.trim()) return null
  const parsed = parseProductCode(value)
  if (parsed?.membraneCode) return parsed.membraneCode
  const normalized = value.trim().toUpperCase()
  return isStandaloneMembraneCode(normalized) ? normalized : null
}

export function replaceMembraneCode(sourceCode: string, targetMembraneCode: string): string {
  const source = parseProductCode(sourceCode)
  const target = targetMembraneCode.trim().toUpperCase()
  if (!source || !target) return sourceCode
  return formatProductCode({ ...source, membraneCode: target })
}

export interface Asset {
  id: string
  versionId: string
  name: string
  kind: AssetKind
  storedPath: string
  sourcePath: string
  hash: string
  width: number | null
  height: number | null
  candidateCode: string | null
  createdAt: string
}

export interface AssetGroup {
  id: string
  type: AssetKind
  name: string
  code: string | null
  assetCount: number
  coverAssetId: string | null
  createdAt: string
}

export interface MaterialGroup extends AssetGroup {
  type: 'material'
}

export interface BaselineGroup extends AssetGroup {
  type: 'baseline'
}

export interface WorkspaceSummary {
  workspacePath: string | null
  displayName: string
  assetCount: number
  baselineGroupCount: number
  materialGroupCount: number
  taskCount: number
}

export interface TaskSummary {
  id: string
  name: string
  baselineGroupId: string
  baselineName: string
  status: TaskStatus
  promptExtra: string
  targetCount: number
  renderCount: number
  approvedCount: number
  reviewCount: number
  failedCount: number
  createdAt: string
}

export interface RenderVersion {
  id: string
  versionNumber: number
  outputPath: string | null
  status: RenderStatus
  precheck: PrecheckResult | null
  usage: ProviderUsage | null
  createdAt: string
}

export interface ProviderUsage {
  provider?: string
  model?: string
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  totalTokens?: number
  costUsd?: number
  costKind?: 'actual' | 'estimated'
}

export interface TokenPriceSheet {
  inputPricePer1M: number
  cachedInputPricePer1M: number
  outputPricePer1M: number
}

export interface UsageSummary {
  renderCount: number
  totalInputTokens: number
  totalOutputTokens: number
  totalTokens: number
  totalCostUsd: number | null
  costKind: 'actual' | 'estimated' | 'mixed' | null
}

export interface RenderItemDetail {
  id: string
  taskId: string
  baselineAsset: Asset
  materialGroup: MaterialGroup
  status: RenderStatus
  versions: RenderVersion[]
}

export interface TaskDetail extends TaskSummary {
  snapshot: TaskSnapshot | null
  materialGroups: MaterialGroup[]
  renders: RenderItemDetail[]
}

export interface TaskSnapshot {
  id: string
  taskId: string
  prompt: string
  promptVersion: string
  createdAt: string
  manifest: Record<string, unknown>
}

export interface PrecheckResult {
  passed: boolean
  checks: Array<{ name: string; passed: boolean; detail: string }>
}

export interface ImportResult {
  imported: number
  groupsCreated: number
  skippedDuplicates: number
  ignored: string[]
}

export interface BatchQueueResult {
  queuedTaskCount: number
  skippedTaskCount: number
}

export interface ExportResult {
  targetCode: string
  path: string
}

export interface ManagedOutput {
  versionId: string
  taskId: string
  taskName: string
  targetCode: string
  productCode: string | null
  targetName: string
  baselineName: string
  filePath: string
  createdAt: string
}

export interface BatchExportResult {
  path: string
  itemCount: number
}

export interface ImageProviderStatus {
  mode: ImageProviderMode
  configured: boolean
  endpointUrl: string | null
  endpointProtocol: ImageEndpointProtocol | null
  fallbackEndpointUrl: string | null
  fallbackEndpointProtocol: ImageEndpointProtocolChoice | null
  endpointVerified: boolean
  model: string | null
  chatgptLoggedIn: boolean
  proxyRunning: boolean
  proxyPort: number | null
  priceSheet: TokenPriceSheet | null
}

export interface ImageProviderSettings {
  mode: ImageProviderMode
  endpointUrl?: string
  endpointProtocol?: ImageEndpointProtocolChoice
  fallbackEndpointUrl?: string
  fallbackEndpointProtocol?: ImageEndpointProtocolChoice
  model?: string
  apiKey?: string
  chatgptProxyPort?: number
  priceSheet?: Partial<TokenPriceSheet>
}

export interface ImageProviderTestResult {
  success: boolean
  message: string
  durationMs: number
}

export const FIXED_MATERIAL_PROMPT = `你是一名严谨的产品材质替换助手。仅将产品指定材质区域的颜色和纹理替换为目标膜色参考图表达的材质效果。必须保持原图画幅、相机视角、构图、产品结构、背景、家具、文字、标签和 Logo 不变；不得新增、删除、变形任何产品部件或改变场景布局。`
export const SCENE_MATERIAL_PROMPT = `当前任务是场景图换色，需要编辑的是场景图本身，不是单品设计稿。输入图片顺序：第 1 张是需要编辑的场景图，第 2 张是目标膜色参考图，第 3 张是产品外观参考图（产品立面图或细节图）。请先仔细对照产品外观参考图中产品的轮廓、结构、把手、比例和关键特征，在场景图中定位同一个目标产品；只替换该目标产品指定表面的颜色和纹理。场景中的其他产品、家具、墙面、地面、灯光、装饰、文字、标签和 Logo 必须保持不变，不得把整个场景或其他物品一起换色，也不得改变目标产品的位置、角度和比例。`

export function classifyBaselineImage(name: string): BaselineImageRole {
  const normalized = name.toLocaleLowerCase()
  if (/(截面|剖面|section|cross[-_ ]?section)/i.test(normalized)) return 'design'
  if (/(场景|scene|情景)/i.test(normalized)) return 'scene'
  return 'standard'
}

export function composePrompt(extra: string, role: BaselineImageRole = 'standard'): string {
  const normalized = extra.trim()
  const rolePrompt = role === 'scene' ? `\n${SCENE_MATERIAL_PROMPT}` : ''
  const base = `${FIXED_MATERIAL_PROMPT}${rolePrompt}`
  return normalized ? `${base}\n补充要求：${normalized}` : base
}
