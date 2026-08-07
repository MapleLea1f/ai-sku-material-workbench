export type AssetKind = 'baseline' | 'material'
export type TaskStatus = 'draft' | 'queued' | 'processing' | 'completed' | 'failed'
export type RenderStatus = 'queued' | 'processing' | 'needs_review' | 'approved' | 'failed'
export type ImageProviderMode = 'simulated' | 'apikey' | 'chatgpt'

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
  createdAt: string
}

export interface RenderVersion {
  id: string
  versionNumber: number
  outputPath: string | null
  status: RenderStatus
  precheck: PrecheckResult | null
  createdAt: string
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
  baseUrl: string | null
  model: string | null
  chatgptLoggedIn: boolean
  proxyRunning: boolean
  proxyPort: number | null
}

export interface ImageProviderSettings {
  mode: ImageProviderMode
  baseUrl?: string
  model?: string
  apiKey?: string
  chatgptProxyPort?: number
}

export interface ImageProviderTestResult {
  success: boolean
  message: string
  durationMs: number
}

export const FIXED_MATERIAL_PROMPT = `你是一名严谨的产品材质替换助手。仅将产品指定材质区域的颜色和纹理替换为目标膜色参考图表达的材质效果。必须保持原图画幅、相机视角、构图、产品结构、背景、家具、文字、标签和 Logo 不变；不得新增、删除、变形任何产品部件或改变场景布局。`

export function composePrompt(extra: string): string {
  const normalized = extra.trim()
  return normalized ? `${FIXED_MATERIAL_PROMPT}\n补充要求：${normalized}` : FIXED_MATERIAL_PROMPT
}
