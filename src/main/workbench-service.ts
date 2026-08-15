import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import sharp from 'sharp'
import type {
  Asset,
  AssetGroup,
  AssetKind,
  BatchExportResult,
  BatchQueueResult,
  ExportResult,
  ImageProviderTestResult,
  ImageProviderStatus,
  ImportResult,
  ImageProviderSettings,
  ManagedOutput,
  MaterialGroup,
  PrecheckResult,
  RenderItemDetail,
  RenderStatus,
  RenderVersion,
  TaskDetail,
  TaskSnapshot,
  TaskSummary,
  UsageSummary,
  WorkspaceSummary
} from '../shared/domain'
import { classifyBaselineImage, composePrompt, membraneCodeFrom, parseProductCode, replaceMembraneCode } from '../shared/domain'
import { ChatgptProxyManager } from './chatgpt-proxy'
import { WorkbenchDatabase, type RenderRecord, type RenderVersionRecord } from './database'
import { OpenAiImagesEditsProvider } from './images-edits-provider'
import { ProviderConfigStore } from './provider-config'
import { type ImageGenerationProvider, type ProviderStatus, SimulatedMaterialProvider } from './provider'
import { collectImages, ensureDirectory, extractCandidateCode, isSupportedImage, leafGroupName, makeId, safeFileName, sha256 } from './utils'

const DEFAULT_DISPLAY_NAME = '本机使用者'
const WORKSPACE_FOLDERS = ['assets', 'thumbnails', 'tasks', 'exports', 'imports'] as const
const MAX_CONCURRENT_RENDERS = 2
const SIMULATED_RENDER_DEADLINE_MS = 180_000
const REAL_RENDER_DEADLINE_MS = 8 * 60_000
const IMAGE_PROVIDER_TEST_TIMEOUT_MS = 8 * 60_000

interface ImportedAsset extends Asset {
  groupKey: string
  isNew: boolean
}

function sourceProductCode(asset: Asset, group: AssetGroup | null): string | null {
  return asset.candidateCode ?? group?.code ?? extractCandidateCode(asset.name)
}

function resolveTargetMembraneCode(group: AssetGroup, assets: Asset[]): string | null {
  const explicit = membraneCodeFrom(group.code)
  if (explicit) return explicit
  for (const asset of assets) {
    const membrane = membraneCodeFrom(asset.candidateCode ?? extractCandidateCode(asset.name))
    if (membrane) return membrane
  }
  return null
}

function outputProductCode(sourceCode: string | null, targetMembraneCode: string): string {
  const parsed = sourceCode ? parseProductCode(sourceCode) : null
  if (!parsed) return targetMembraneCode
  return replaceMembraneCode(parsed.rawCode, targetMembraneCode)
}

export class WorkbenchService {
  private db: WorkbenchDatabase | null = null
  private workspacePath: string | null = null
  private provider: ImageGenerationProvider = new SimulatedMaterialProvider()
  private readonly providerConfig = new ProviderConfigStore()
  private chatgptProxy: ChatgptProxyManager | null = null
  private readonly pending = new Set<string>()
  private activeRenderCount = 0
  private schedulingQueue = false
  private readonly activeProviderJobs = new Map<string, string>()
  private readonly cancelledVersions = new Set<string>()

  async initialize(workspacePath: string): Promise<WorkspaceSummary> {
    this.db?.close()
    this.workspacePath = workspacePath
    await ensureDirectory(workspacePath)
    await Promise.all(WORKSPACE_FOLDERS.map((folder) => ensureDirectory(path.join(workspacePath, folder))))
    this.db = new WorkbenchDatabase(path.join(workspacePath, 'workbench.sqlite'))
    if (!this.db.getSetting('displayName')) this.db.setSetting('displayName', DEFAULT_DISPLAY_NAME)
    await this.refreshImageProvider()
    this.resumeQueuedWork()
    return this.workspaceSummary()
  }

  isReady(): boolean {
    return this.db !== null && this.workspacePath !== null
  }

  async close(): Promise<void> {
    await this.chatgptProxy?.stop()
    this.chatgptProxy = null
    this.db?.close()
    this.db = null
    this.workspacePath = null
    this.pending.clear()
  }

  async getImageProviderStatus(): Promise<ImageProviderStatus> {
    const status = await this.providerConfig.getStatus()
    if (status.mode !== 'chatgpt') return status
    const proxy = await this.ensureChatgptProxy()
    const state = proxy ? await proxy.getState() : { proxyRunning: false, chatgptLoggedIn: false, proxyPort: status.proxyPort ?? 10531 }
    return { ...status, chatgptLoggedIn: state.chatgptLoggedIn, proxyRunning: state.proxyRunning, proxyPort: state.proxyPort }
  }

  async saveImageProviderSettings(settings: ImageProviderSettings): Promise<ImageProviderStatus> {
    await this.providerConfig.saveImageProviderSettings(settings)
    this.chatgptProxy = null
    await this.refreshImageProvider()
    return this.getImageProviderStatus()
  }

  async useSimulatedProvider(): Promise<ImageProviderStatus> {
    await this.providerConfig.useSimulatedProvider()
    this.provider = new SimulatedMaterialProvider()
    return this.getImageProviderStatus()
  }

  async chatgptLogin(): Promise<void> {
    const proxy = await this.ensureChatgptProxy()
    if (!proxy) throw new Error('请先在设置中启用“ChatGPT 账号”模式。')
    await proxy.login()
    await this.refreshImageProvider()
  }

  async chatgptCancelLogin(): Promise<void> {
    await this.chatgptProxy?.cancelLogin()
  }

  async chatgptLogout(): Promise<void> {
    const proxy = await this.ensureChatgptProxy()
    if (proxy) await proxy.logout()
    await this.refreshImageProvider()
  }

  /**
   * Executes one disposable real image generation against the configured proxy.
   * It does not access a workspace, create a task, or retain input/output files.
   */
  async testImageProvider(): Promise<ImageProviderTestResult> {
    const startedAt = Date.now()
    const settings = await this.providerConfig.getActiveImageProviderSettings()
    if (!settings) {
      return { success: false, message: '尚未启用可用的真实图像服务配置。请先在设置中启用“API Key”或“ChatGPT 账号”模式。', durationMs: Date.now() - startedAt }
    }
    if (settings.mode === 'chatgpt') {
      const proxy = await this.ensureChatgptProxy()
      if (!proxy || !(await proxy.ensureRunning())) {
        return { success: false, message: 'ChatGPT 本地代理未就绪。请先在设置中点击“登录 ChatGPT 账号”完成浏览器登录。', durationMs: Date.now() - startedAt }
      }
    }

    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-sku-image-test-'))
    try {
      const sourcePath = path.join(folder, 'baseline.png')
      const materialPath = path.join(folder, 'material.png')
      const outputPath = path.join(folder, 'result.png')
      await Promise.all([
        sharp({ create: { width: 512, height: 512, channels: 3, background: '#DDE5EF' } })
          .composite([{ input: Buffer.from('<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg"><rect x="118" y="108" width="276" height="296" rx="22" fill="#9AA9B9"/><rect x="148" y="150" width="216" height="68" rx="10" fill="#7D8C9B"/><text x="256" y="334" text-anchor="middle" font-size="25" fill="#F7FAFC">TEST SKU</text></svg>') }])
          .png().toFile(sourcePath),
        sharp({ create: { width: 512, height: 512, channels: 3, background: '#BA7A4C' } }).png().toFile(materialPath)
      ])
      const provider = new OpenAiImagesEditsProvider(settings)
      const submitted = await provider.submit({
        renderCorrelationId: 'image-provider-self-test',
        sourceImagePath: sourcePath,
        materialReferencePaths: [materialPath],
        prompt: '仅将基准图产品外壳替换为参考图的棕色材质，保持产品结构、画幅与背景不变。',
        outputPath
      })
      const status = await waitForProvider(provider, submitted.externalId, IMAGE_PROVIDER_TEST_TIMEOUT_MS)
      if (status.state !== 'completed' || !status.outputPath) {
        return { success: false, message: sanitizeProviderMessage(status.error ?? '真实服务未返回可用图片。'), durationMs: Date.now() - startedAt }
      }
      const metadata = await sharp(status.outputPath).metadata()
      if (!metadata.width || !metadata.height) {
        return { success: false, message: '真实服务返回的数据不是可读取的图片。', durationMs: Date.now() - startedAt }
      }
      await this.providerConfig.markEndpointVerified()
      const verifiedMessage = '图像编辑测试成功，接口可用于材质替换任务。'
      return { success: true, message: `${verifiedMessage} 返回 ${metadata.width} × ${metadata.height} 图片。`, durationMs: Date.now() - startedAt }
    } catch (error) {
      return { success: false, message: sanitizeProviderMessage(error instanceof Error ? error.message : '真实服务测试失败。'), durationMs: Date.now() - startedAt }
    } finally {
      await fs.rm(folder, { recursive: true, force: true })
    }
  }

  workspaceSummary(): WorkspaceSummary {
    const db = this.requireDb()
    const groups = db.listGroups('baseline').length + db.listGroups('material').length
    return {
      workspacePath: this.workspacePath,
      displayName: db.getSetting('displayName') ?? DEFAULT_DISPLAY_NAME,
      assetCount: db.countAssets(),
      baselineGroupCount: db.listGroups('baseline').length,
      materialGroupCount: groups - db.listGroups('baseline').length,
      taskCount: db.listTasks().length
    }
  }

  async importPaths(kind: AssetKind, selectedPaths: string[]): Promise<ImportResult> {
    const db = this.requireDb()
    const workspace = this.requireWorkspace()
    const sourceFiles: Array<{ path: string; groupKey: string }> = []
    const ignored: string[] = []
    for (const selectedPath of selectedPaths) {
      try {
        if (path.extname(selectedPath).toLowerCase() === '.zip') {
          const extraction = path.join(workspace, 'imports', `${Date.now()}-${makeId()}`)
          await this.extractZip(selectedPath, extraction)
          sourceFiles.push(...await collectImages(extraction))
        } else {
          const files = await collectImages(selectedPath)
          const stat = await fs.stat(selectedPath)
          // A manually selected baseline folder represents one baseline group, even when its images are nested.
          // ZIP imports keep their leaf-folder grouping so batch packages remain supported.
          const normalizedFiles = kind === 'baseline' && stat.isDirectory()
            ? files.map((file) => ({ ...file, groupKey: path.basename(selectedPath) || file.groupKey }))
            : files
          if (normalizedFiles.length) sourceFiles.push(...normalizedFiles)
          else ignored.push(selectedPath)
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(`无法读取“${selectedPath}”：${reason}`)
      }
    }
    if (!sourceFiles.length) return { imported: 0, groupsCreated: 0, skippedDuplicates: 0, ignored }

    const byGroup = new Map<string, ImportedAsset[]>()
    let imported = 0
    let skippedDuplicates = 0
    for (const source of sourceFiles) {
      const importedAsset = await this.copyAsAsset(kind, source.path, source.groupKey)
      if (importedAsset.isNew) imported += 1
      else skippedDuplicates += 1
      const group = byGroup.get(source.groupKey) ?? []
      group.push(importedAsset)
      byGroup.set(source.groupKey, group)
    }

    let groupsCreated = 0
    if (kind === 'material') {
      for (const asset of Array.from(byGroup.values()).flat()) {
        if (db.isAssetGrouped(asset.versionId, 'material')) continue
        const preferredName = path.basename(asset.name, path.extname(asset.name)) || '未命名目标膜色图'
        const groupName = this.nextAvailableGroupName('material', preferredName)
        db.createGroup('material', groupName, asset.candidateCode ?? extractCandidateCode(groupName), [asset.versionId])
        groupsCreated += 1
      }
    } else {
      for (const [groupName, assets] of byGroup) {
        const code = assets.map((asset) => asset.candidateCode).find(Boolean) ?? extractCandidateCode(groupName)
        const existing = db.getGroupByName('baseline', groupName)
        if (existing) {
          const existingIds = new Set(db.getGroupVersionIds(existing.id))
          db.appendAssetsToGroup(existing.id, assets.map((asset) => asset.versionId).filter((id) => !existingIds.has(id)))
        } else {
          db.createGroup('baseline', groupName, code, assets.map((asset) => asset.versionId))
          groupsCreated += 1
        }
      }
    }
    return { imported, groupsCreated, skippedDuplicates, ignored }
  }

  listGroups(type: AssetKind): AssetGroup[] {
    return this.requireDb().listGroups(type)
  }

  listGroupAssets(groupId: string): Asset[] {
    return this.requireDb().listGroupAssets(groupId)
  }

  updateGroup(groupId: string, patch: { name?: string; code?: string }): void {
    this.requireDb().updateGroup(groupId, patch)
  }

  async deleteGroup(groupId: string): Promise<void> {
    const db = this.requireDb()
    const group = db.getGroup(groupId)
    if (!group) throw new Error('素材组不存在')
    const referenced = db.isGroupReferenced(groupId)
    const assets = referenced ? [] : db.listGroupAssets(groupId)
    if (!referenced) db.detachGroupAssets(groupId)
    db.removeGroup(groupId)
    for (const asset of assets) {
      if (db.isAssetVersionGrouped(asset.versionId) || db.isAssetReferenced(asset.id)) continue
      await fs.rm(path.dirname(asset.storedPath), { recursive: true, force: true })
      db.removeAsset(asset.id)
    }
  }

  splitMaterialGroup(groupId: string): void {
    const db = this.requireDb()
    const group = db.getGroup(groupId)
    if (!group || group.type !== 'material') throw new Error('目标膜色图不存在')
    const assets = db.listGroupAssets(groupId)
    if (assets.length <= 1) return
    if (db.isGroupReferenced(groupId)) throw new Error('该多图素材已用于任务，无法拆分；请保留任务追溯记录')
    db.removeGroup(groupId)
    for (const asset of assets) {
      const name = this.nextAvailableGroupName('material', path.basename(asset.name, path.extname(asset.name)))
      db.createGroup('material', name, asset.candidateCode ?? group.code, [asset.versionId])
    }
  }

  async appendBaselineImages(groupId: string, selectedPaths: string[]): Promise<ImportResult> {
    const db = this.requireDb()
    const group = db.getGroup(groupId)
    if (!group || group.type !== 'baseline') throw new Error('基准图组不存在')
    if (db.isGroupReferenced(groupId)) throw new Error('该基准图组已用于任务，无法修改；请新建图组以保留历史追溯')
    const sourceFiles: Array<{ path: string; groupKey: string }> = []
    const ignored: string[] = []
    for (const selectedPath of selectedPaths) {
      const files = await collectImages(selectedPath)
      if (files.length) sourceFiles.push(...files)
      else ignored.push(selectedPath)
    }
    let imported = 0
    let skippedDuplicates = 0
    const versionIds: string[] = []
    for (const source of sourceFiles) {
      const asset = await this.copyAsAsset('baseline', source.path, group.name)
      if (db.isAssetGrouped(asset.versionId, 'baseline')) {
        skippedDuplicates += 1
        continue
      }
      if (asset.isNew) imported += 1
      else skippedDuplicates += 1
      versionIds.push(asset.versionId)
    }
    db.appendAssetsToGroup(groupId, versionIds)
    return { imported, groupsCreated: 0, skippedDuplicates, ignored }
  }

  async removeAssetFromGroup(groupId: string, assetId: string): Promise<void> {
    const db = this.requireDb()
    const group = db.getGroup(groupId)
    if (group?.type === 'material') {
      const assets = db.listGroupAssets(groupId)
      const asset = assets.find((item) => item.id === assetId)
      if (!asset) throw new Error('素材图片不存在')
      if (assets.length === 1) db.removeGroup(groupId)
      else db.removeAssetFromGroup(groupId, asset.versionId)
      if (!db.isAssetVersionGrouped(asset.versionId) && !db.isAssetReferenced(asset.id)) {
        await fs.rm(path.dirname(asset.storedPath), { recursive: true, force: true })
        db.removeAsset(asset.id)
      }
      return
    }
    if (!group || group.type !== 'baseline') throw new Error('基准图组不存在')
    if (db.isGroupReferenced(groupId)) throw new Error('该基准图组已用于任务，无法修改；请新建图组以保留历史追溯')
    const assets = db.listGroupAssets(groupId)
    const asset = assets.find((item) => item.id === assetId)
    if (!asset) throw new Error('基准图不存在')
    if (assets.length === 1) db.removeGroup(groupId)
    else db.removeAssetFromGroup(groupId, asset.versionId)
    if (!db.isAssetVersionGrouped(asset.versionId) && !db.isAssetReferenced(asset.id)) {
      await fs.rm(path.dirname(asset.storedPath), { recursive: true, force: true })
      db.removeAsset(asset.id)
    }
  }

  createTask(input: { name: string; baselineGroupId: string; materialGroupIds: string[]; promptExtra: string }): string {
    const db = this.requireDb()
    const baseline = db.getGroup(input.baselineGroupId)
    if (!baseline || baseline.type !== 'baseline') throw new Error('请选择一个基准图组')
    if (!input.materialGroupIds.length) throw new Error('请至少选择一张目标膜色参考图')
    const validMaterials = input.materialGroupIds.map((id) => db.getGroup(id)).filter((group): group is AssetGroup => Boolean(group && group.type === 'material'))
    if (validMaterials.length !== input.materialGroupIds.length) throw new Error('目标膜色参考图无效')
    const baselineAssets = db.listGroupAssets(baseline.id)
    const baselineMembranes = new Set<string>()
    for (const asset of baselineAssets) {
      const membrane = membraneCodeFrom(sourceProductCode(asset, baseline))
      if (membrane) baselineMembranes.add(membrane)
    }
    if (baselineMembranes.size > 1) {
      throw new Error(`标准图组包含多个膜色编码：${[...baselineMembranes].join('、')}。请拆分图组或编辑编码后再创建任务。`)
    }
    const targetMembranes = validMaterials.map((group) => resolveTargetMembraneCode(group, db.listGroupAssets(group.id)))
    if (targetMembranes.some((code) => !code)) {
      throw new Error('目标膜色组缺少膜色编码，请在素材库中编辑“标记 / 编码”后再创建任务。')
    }
    const id = makeId()
    const materialLabels = validMaterials.map((group, index) => `${targetMembranes[index]} ${group.name}`)
    const materialSummary = materialLabels.length > 3 ? `${materialLabels.slice(0, 3).join('、')}等 ${materialLabels.length} 个膜色` : materialLabels.join('、')
    const generatedName = `${baseline.name}｜材质替换｜${materialSummary}`
    const taskName = input.name.trim() ? `${input.name.trim()}｜${baseline.name}｜${materialSummary}` : generatedName
    db.createTask({ id, name: taskName, baselineGroupId: input.baselineGroupId, promptExtra: input.promptExtra, materialGroupIds: input.materialGroupIds })
    return id
  }

  async deleteTask(taskId: string): Promise<void> {
    const db = this.requireDb()
    const task = db.getTask(taskId)
    if (!task) throw new Error('任务不存在')
    if (task.status === 'queued' || task.status === 'processing') throw new Error('任务正在生成，完成或失败后才能清理')
    this.pending.delete(taskId)
    db.deleteTask(taskId)
    await fs.rm(path.join(this.requireWorkspace(), 'tasks', this.taskFolderName(task)), { recursive: true, force: true })
  }

  listTasks(): TaskSummary[] {
    const db = this.requireDb()
    db.refreshAllTaskStatuses()
    return db.listTasks().map((task) => {
      const baseline = db.getGroup(task.baselineGroupId)
      const stats = db.taskStats(task.id)
      return {
        ...task,
        baselineName: baseline?.name ?? '已删除基准图组',
        targetCount: db.listTaskMaterialGroups(task.id).length,
        renderCount: stats.renderCount,
        approvedCount: stats.approvedCount ?? 0,
        reviewCount: stats.reviewCount ?? 0,
        failedCount: stats.failedCount ?? 0
      }
    })
  }

  getTaskDetail(taskId: string): TaskDetail {
    const db = this.requireDb()
    db.refreshTaskStatus(taskId)
    const task = db.getTask(taskId)
    if (!task) throw new Error('任务不存在')
    const baseline = db.getGroup(task.baselineGroupId)
    const stats = db.taskStats(taskId)
    const snapshotRow = db.getLatestSnapshot(taskId)
    const snapshot: TaskSnapshot | null = snapshotRow ? {
      id: snapshotRow.id,
      taskId: snapshotRow.taskId,
      prompt: snapshotRow.prompt,
      promptVersion: snapshotRow.promptVersion,
      manifest: snapshotRow.manifest,
      createdAt: snapshotRow.createdAt
    } : null
    const renders = db.listRenderItems(taskId).map((item) => this.toRenderDetail(item))
    return {
      ...task,
      baselineName: baseline?.name ?? '已删除基准图组',
      targetCount: db.listTaskMaterialGroups(taskId).length,
      renderCount: stats.renderCount,
      approvedCount: stats.approvedCount ?? 0,
      reviewCount: stats.reviewCount ?? 0,
      failedCount: stats.failedCount ?? 0,
      snapshot,
      materialGroups: db.listTaskMaterialGroups(taskId),
      renders
    }
  }

  queueTask(taskId: string): void {
    const db = this.requireDb()
    const task = db.getTask(taskId)
    if (!task) throw new Error('任务不存在')
    this.assertRenderQueueSupported()
    if (task.status !== 'draft') throw new Error('该任务已提交，需对单张结果执行重跑')
    const allBaselineAssets = db.listGroupAssets(task.baselineGroupId)
    const excludedDesignAssets = allBaselineAssets.filter((asset) => classifyBaselineImage(asset.name) === 'design')
    const baselineAssets = allBaselineAssets.filter((asset) => classifyBaselineImage(asset.name) !== 'design')
    const materialGroups = db.listTaskMaterialGroups(taskId)
    if (!baselineAssets.length || !materialGroups.length) throw new Error('任务缺少可用于换色的基准图或目标膜色')

    const prompt = composePrompt(task.promptExtra)
    const manifest = {
      baselineGroupId: task.baselineGroupId,
      baselineAssets: baselineAssets.map(this.manifestAsset),
      excludedDesignAssets: excludedDesignAssets.map(this.manifestAsset),
      materialGroups: materialGroups.map((group) => ({ ...group, assets: db.listGroupAssets(group.id).map(this.manifestAsset) })),
      promptVersion: 'v1',
      queuedAt: new Date().toISOString()
    }
    const snapshotId = makeId()
    const versionIds: string[] = []
    const transaction = db.db.transaction(() => {
      db.createSnapshot(snapshotId, taskId, prompt, manifest)
      for (const materialGroup of materialGroups) {
        for (const baselineAsset of baselineAssets) {
          const itemId = makeId()
          const versionId = makeId()
          db.insertRenderItem({
            id: itemId,
            taskId,
            snapshotId,
            baselineAssetId: baselineAsset.id,
            baselineVersionId: baselineAsset.versionId,
            materialGroupId: materialGroup.id,
            targetCode: outputProductCode(
              sourceProductCode(baselineAsset, db.getGroup(task.baselineGroupId)),
              resolveTargetMembraneCode(materialGroup, db.listGroupAssets(materialGroup.id)) ?? materialGroup.code ?? materialGroup.name
            ),
            status: 'queued',
            createdAt: new Date().toISOString()
          })
          db.insertRenderVersion({
            id: versionId,
            renderItemId: itemId,
            versionNumber: 1,
            sourceAssetVersionId: baselineAsset.versionId,
            materialGroupId: materialGroup.id,
            outputPath: null,
            status: 'queued',
            precheckJson: null,
            usageJson: null,
            promptOverride: null,
            createdAt: new Date().toISOString()
          })
          versionIds.push(versionId)
        }
      }
      db.setTaskStatus(taskId, 'queued')
    })
    transaction()
    versionIds.forEach((id) => this.pending.add(id))
    void this.runQueue()
  }

  async cancelTask(taskId: string): Promise<void> {
    const db = this.requireDb()
    const task = db.getTask(taskId)
    if (!task) throw new Error('任务不存在')
    if (task.status !== 'queued' && task.status !== 'processing') throw new Error('该任务当前没有正在生成的内容')
    const items = db.listRenderItems(taskId)
    const cancellationDetail = '用户已取消生成，本次渲染未继续执行。'
    for (const item of items) {
      const latest = db.latestVersionForItem(item.id)
      if (!latest || (item.status !== 'queued' && item.status !== 'processing')) continue
      this.pending.delete(latest.id)
      this.cancelledVersions.add(latest.id)
      const externalId = this.activeProviderJobs.get(latest.id)
      if (externalId) {
        await this.provider.cancel(externalId).catch(() => undefined)
        this.activeProviderJobs.delete(latest.id)
      }
      db.updateRenderVersion(latest.id, { status: 'failed', precheck: { passed: false, checks: [{ name: '生成状态', passed: false, detail: cancellationDetail }] } })
      db.setRenderItemStatus(item.id, 'failed')
    }
    db.setTaskStatus(taskId, 'failed')
  }

  queueTasks(taskIds: string[]): BatchQueueResult {
    const uniqueIds = [...new Set(taskIds)]
    if (!uniqueIds.length) throw new Error('请至少选择一条草稿任务')
    const db = this.requireDb()
    const draftIds = uniqueIds.filter((taskId) => db.getTask(taskId)?.status === 'draft')
    if (!draftIds.length) throw new Error('所选任务均不再是草稿，无法重复提交')
    for (const taskId of draftIds) this.queueTask(taskId)
    return { queuedTaskCount: draftIds.length, skippedTaskCount: uniqueIds.length - draftIds.length }
  }

  async approveRender(versionId: string): Promise<void> {
    const db = this.requireDb()
    const version = db.getRenderVersion(versionId)
    if (!version?.outputPath) throw new Error('生成文件不存在，无法确认')
    const item = db.getRenderItem(version.renderItemId)
    if (!item) throw new Error('渲染项不存在')
    const source = db.getAsset(item.baselineAssetId)
    if (!source) throw new Error('基准图不存在')
    const finalPath = this.finalOutputPath(item, source.name)
    await ensureDirectory(path.dirname(finalPath))
    const temporaryPath = `${finalPath}.${makeId()}.tmp`
    await fs.copyFile(version.outputPath, temporaryPath)
    await fs.rename(temporaryPath, finalPath)
    db.setApproved(versionId, finalPath)
  }

  rerunRender(itemId: string, promptExtra?: string): void {
    const db = this.requireDb()
    const item = db.getRenderItem(itemId)
    if (!item) throw new Error('渲染项不存在')
    this.assertRenderQueueSupported()
    if (item.status === 'queued' || item.status === 'processing') throw new Error('该渲染项正在生成中，请等待当前结果完成后再重新生成')
    const latest = db.latestVersionForItem(itemId)
    if (!latest) throw new Error('渲染版本不存在')
    if (latest.status === 'queued' || latest.status === 'processing') throw new Error('该渲染版本正在生成中，请等待当前结果完成后再重新生成')
    const versionId = makeId()
    const extra = promptExtra?.trim()
    const promptOverride = extra
      ? composePrompt([db.getTask(item.taskId)?.promptExtra, extra].filter(Boolean).join('\n'))
      : null
    db.insertRenderVersion({
      id: versionId,
      renderItemId: itemId,
      versionNumber: db.nextRenderVersion(itemId),
      sourceAssetVersionId: latest.sourceAssetVersionId,
      materialGroupId: latest.materialGroupId,
      outputPath: null,
      status: 'queued',
      precheckJson: null,
      usageJson: null,
      promptOverride,
      createdAt: new Date().toISOString()
    })
    db.setRenderItemStatus(itemId, 'queued')
    db.setTaskStatus(item.taskId, 'queued')
    this.pending.add(versionId)
    void this.runQueue()
  }

  async exportApproved(taskId: string): Promise<ExportResult[]> {
    const db = this.requireDb()
    const workspace = this.requireWorkspace()
    const task = db.getTask(taskId)
    if (!task) throw new Error('任务不存在')
    const results: ExportResult[] = []
    for (const group of db.listTaskMaterialGroups(taskId)) {
      const versions = db.approvedVersionsByMaterial(taskId, group.id)
      if (!versions.length) continue
      const code = group.code || group.name
      const exportFolder = path.join(workspace, 'exports', this.taskFolderName(task))
      await ensureDirectory(exportFolder)
      const zipPath = path.join(exportFolder, `${safeFileName(code)}-approved.zip`)
      const zip = new AdmZip()
      for (const version of versions) {
        if (!version.outputPath) continue
        zip.addLocalFile(version.outputPath, safeFileName(code), path.basename(version.outputPath))
      }
      zip.writeZip(zipPath)
      db.insertExport(makeId(), taskId, group.id, zipPath)
      results.push({ targetCode: code, path: zipPath })
    }
    if (!results.length) throw new Error('当前没有可导出的已确认结果')
    return results
  }

  listManagedOutputs(): ManagedOutput[] {
    return this.requireDb().listManagedOutputs()
  }

  getUsageSummary(): UsageSummary {
    return this.requireDb().usageSummary()
  }

  async exportManagedOutputs(versionIds: string[]): Promise<BatchExportResult> {
    const outputs = this.requireDb().listManagedOutputs(versionIds)
    if (!outputs.length) throw new Error('请至少选择一张已确认的最终输出图')
    const workspace = this.requireWorkspace()
    const zip = new AdmZip()
    for (const output of outputs) {
      await fs.access(output.filePath)
      const folder = safeFileName(output.productCode || output.targetCode || output.taskName)
      zip.addLocalFile(output.filePath, folder, path.basename(output.filePath))
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const zipPath = path.join(workspace, 'exports', `批量导出-${stamp}.zip`)
    zip.writeZip(zipPath)
    return { path: zipPath, itemCount: outputs.length }
  }

  async getTaskOutputFolder(taskId: string): Promise<string> {
    const task = this.requireDb().getTask(taskId)
    if (!task) throw new Error('任务不存在')
    const workspace = this.requireWorkspace()
    const preferred = path.join(workspace, 'tasks', this.taskFolderName(task))
    try {
      await fs.access(preferred)
      return preferred
    } catch {
      // Results made by earlier versions used the raw task ID as the folder name.
      // Preserve discoverability for those historical records instead of moving files.
      const legacy = path.join(workspace, 'tasks', taskId)
      try {
        await fs.access(legacy)
        return legacy
      } catch {
        await ensureDirectory(preferred)
        return preferred
      }
    }
  }

  setDisplayName(name: string): void {
    this.requireDb().setSetting('displayName', name.trim() || DEFAULT_DISPLAY_NAME)
  }

  private async copyAsAsset(kind: AssetKind, sourcePath: string, groupKey: string): Promise<ImportedAsset> {
    const workspace = this.requireWorkspace()
    const hash = await sha256(sourcePath)
    const existing = this.requireDb().findAssetByHash(kind, hash)
    if (existing) return { ...existing, groupKey, isNew: false }
    const id = makeId()
    const versionId = makeId()
    const name = path.basename(sourcePath)
    const storedPath = path.join(workspace, 'assets', kind, id, safeFileName(name))
    await ensureDirectory(path.dirname(storedPath))
    await fs.copyFile(sourcePath, storedPath)
    const metadata = await sharp(storedPath).metadata()
    const sourceHint = `${groupKey}/${name}`
    const asset: ImportedAsset = {
      id,
      versionId,
      name,
      kind,
      storedPath,
      sourcePath,
      hash,
      width: metadata.width ?? null,
      height: metadata.height ?? null,
      candidateCode: extractCandidateCode(sourceHint),
      createdAt: new Date().toISOString(),
      groupKey,
      isNew: true
    }
    this.requireDb().insertAsset(asset)
    return asset
  }

  private async extractZip(zipPath: string, outputPath: string): Promise<void> {
    const zip = new AdmZip(zipPath)
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue
      const normalized = path.normalize(entry.entryName)
      if (normalized.startsWith('..') || path.isAbsolute(normalized) || !isSupportedImage(normalized)) continue
      const destination = path.join(outputPath, normalized)
      if (!destination.startsWith(path.resolve(outputPath))) continue
      await ensureDirectory(path.dirname(destination))
      await fs.writeFile(destination, entry.getData())
    }
  }

  private runQueue(): void {
    if (this.schedulingQueue) return
    this.schedulingQueue = true
    try {
      while (this.activeRenderCount < this.maxConcurrentRenders() && this.pending.size) {
        const next = this.pending.values().next().value as string | undefined
        if (!next) break
        this.pending.delete(next)
        this.activeRenderCount += 1
        void this.processRender(next)
          .catch(() => undefined)
          .finally(() => {
            this.activeRenderCount -= 1
            this.runQueue()
          })
      }
    } finally {
      this.schedulingQueue = false
    }
  }

  private async processRender(versionId: string): Promise<void> {
    if (this.cancelledVersions.delete(versionId)) return
    const db = this.requireDb()
    const input = db.getRenderVersionInput(versionId)
    if (!input) return
    if (!this.provider.supportsImageEdit()) {
      db.updateRenderVersion(versionId, { status: 'failed', precheck: { passed: false, checks: [{ name: '生成服务', passed: false, detail: '当前图像接口不支持图片编辑。请在设置中使用以 /v1/images/edits 结尾的接口，或切回本地模拟器。' }] } })
      db.setRenderItemStatus(input.item.id, 'failed')
      db.refreshTaskStatus(input.item.taskId)
      return
    }
    db.updateRenderVersion(versionId, { status: 'processing' })
    db.setRenderItemStatus(input.item.id, 'processing')
    db.setTaskStatus(input.item.taskId, 'processing')
    try {
      const outputPath = this.resultPath(input.item, input.version.versionNumber, input.source.name)
      const submitted = await this.provider.submit({
        renderCorrelationId: input.item.id,
        sourceImagePath: input.source.storedPath,
        materialReferencePaths: input.materials.map((asset) => asset.storedPath),
        productReferencePaths: input.sourceImageRole === 'scene' ? input.productReferences.slice(0, 1).map((asset) => asset.storedPath) : [],
        prompt: input.prompt,
        sourceImageRole: input.sourceImageRole,
        outputPath
      })
      this.activeProviderJobs.set(versionId, submitted.externalId)
      const deadline = Date.now() + (this.provider instanceof OpenAiImagesEditsProvider ? REAL_RENDER_DEADLINE_MS : SIMULATED_RENDER_DEADLINE_MS)
      let status = await this.provider.getStatus(submitted.externalId)
      while (status.state === 'queued' || status.state === 'processing') {
        if (Date.now() >= deadline) {
          await this.provider.cancel(submitted.externalId)
          throw new Error(`图像服务在 ${Math.round(deadline / 60_000)} 分钟内未返回结果，任务已自动失败。`)
        }
        await delay(180)
        status = await this.provider.getStatus(submitted.externalId)
      }
      if (status.state !== 'completed' || !status.outputPath) throw new Error(status.error ?? '图像服务未返回结果')
      const precheck = await this.runPrecheck(input.source, status.outputPath)
      this.activeProviderJobs.delete(versionId)
      db.updateRenderVersion(versionId, { outputPath: status.outputPath, status: 'needs_review', precheck, usage: status.usage })
      db.setRenderItemStatus(input.item.id, 'needs_review')
      db.refreshTaskStatus(input.item.taskId)
    } catch (error) {
      this.activeProviderJobs.delete(versionId)
      const wasCancelled = this.cancelledVersions.delete(versionId)
      const failureDetail = wasCancelled ? '用户已取消生成，本次渲染未继续执行。' : (error instanceof Error ? error.message : '未知错误')
      db.updateRenderVersion(versionId, { status: 'failed', precheck: { passed: false, checks: [{ name: '生成服务', passed: false, detail: failureDetail }] } })
      db.setRenderItemStatus(input.item.id, 'failed')
      db.refreshTaskStatus(input.item.taskId)
    }
  }

  private resultPath(item: RenderRecord, versionNumber: number, sourceName: string): string {
    const workspace = this.requireWorkspace()
    const task = this.requireDb().getTask(item.taskId)
    if (!task) throw new Error('任务不存在')
    const target = safeFileName(item.targetCode || '未命名目标颜色')
    const base = safeFileName(path.basename(sourceName, path.extname(sourceName)))
    return path.join(workspace, 'tasks', this.taskFolderName(task), 'versions', target, `v${versionNumber}`, `${base}.png`)
  }

  private finalOutputPath(item: RenderRecord, sourceName: string): string {
    const db = this.requireDb()
    const workspace = this.requireWorkspace()
    const task = db.getTask(item.taskId)
    const targetGroup = db.getGroup(item.materialGroupId)
    const source = db.getAsset(item.baselineAssetId)
    if (!task || !targetGroup || targetGroup.type !== 'material') throw new Error('任务或目标膜色不存在')
    const baselineGroup = db.getGroup(task.baselineGroupId)
    const targetCode = item.targetCode || resolveTargetMembraneCode(targetGroup, db.listGroupAssets(targetGroup.id)) || targetGroup.name
    const sourceStem = path.basename(sourceName, path.extname(sourceName))
    const baselineCode = sourceProductCode(source ?? ({ candidateCode: null } as Asset), baselineGroup) ?? extractCandidateCode(sourceStem)
    const outputStem = baselineCode && sourceStem.toUpperCase().includes(baselineCode.toUpperCase())
      ? sourceStem.replace(new RegExp(baselineCode, 'i'), targetCode)
      : `${targetCode}_${sourceStem.replace(/^[\s_-]+/, '')}`
    return path.join(workspace, 'tasks', this.taskFolderName(task), 'outputs', safeFileName(targetCode), `${safeFileName(outputStem)}.png`)
  }

  private taskFolderName(task: { id: string; name: string }): string {
    return `${safeFileName(task.name)}__${task.id.slice(0, 8)}`
  }

  private async visualDifference(leftPath: string, rightPath: string): Promise<number> {
    const read = (file: string) => sharp(file).resize(64, 64, { fit: 'fill' }).removeAlpha().raw().toBuffer()
    const [left, right] = await Promise.all([read(leftPath), read(rightPath)])
    const length = Math.min(left.length, right.length)
    if (!length) return 0
    let totalDifference = 0
    for (let index = 0; index < length; index += 1) totalDifference += Math.abs(left[index] - right[index])
    return totalDifference / (length * 255)
  }
  private async structuralSimilarity(leftPath: string, rightPath: string): Promise<number> {
    const read = (file: string) => sharp(file).resize(48, 48, { fit: 'fill' }).grayscale().raw().toBuffer()
    const [left, right] = await Promise.all([read(leftPath), read(rightPath)])
    const n = Math.min(left.length, right.length)
    let sumX = 0
    let sumY = 0
    let sumXX = 0
    let sumYY = 0
    let sumXY = 0
    for (let i = 0; i < n; i += 1) {
      const x = left.readUInt8(i)
      const y = right.readUInt8(i)
      sumX += x
      sumY += y
      sumXX += x * x
      sumYY += y * y
      sumXY += x * y
    }
    const denominator = Math.sqrt((n * sumXX - sumX * sumX) * (n * sumYY - sumY * sumY))
    if (denominator === 0) return 1
    return Math.max(-1, Math.min(1, (n * sumXY - sumX * sumY) / denominator))
  }

  private async runPrecheck(source: Asset, outputPath: string): Promise<PrecheckResult> {
    const checks: PrecheckResult['checks'] = []
    try {
      const metadata = await sharp(outputPath).metadata()
      checks.push({ name: '图片可读性', passed: Boolean(metadata.width && metadata.height), detail: metadata.format ? `${metadata.format} 可读取` : '无法读取图片格式' })
      checks.push({ name: '尺寸与画幅', passed: metadata.width === source.width && metadata.height === source.height, detail: `${metadata.width} × ${metadata.height}，原图 ${source.width} × ${source.height}` })
      const visualDifference = await this.visualDifference(source.storedPath, outputPath)
      checks.push({ name: '材质变化', passed: visualDifference >= 0.005, detail: visualDifference >= 0.005 ? `检测到结果与原图存在视觉变化（差异 ${visualDifference.toFixed(3)}）` : '生成结果与原图几乎完全一致，疑似接口返回了原图，未执行材质替换。请检查模型是否支持图片编辑。' })
      const stats = await sharp(outputPath).stats()
      const lowVariation = stats.channels.every((channel) => channel.stdev < 1.2)
      const veryDark = stats.channels.every((channel) => channel.mean < 4)
      checks.push({ name: '空白或黑图', passed: !lowVariation && !veryDark, detail: (!lowVariation && !veryDark) ? '未检测到纯色或黑图' : '疑似空白图或黑图，请人工确认' })

      const similarity = await this.structuralSimilarity(source.storedPath, outputPath)
      if (similarity < 0.25) {
        checks.push({ name: '构图保持', passed: false, detail: `生成结果与原图构图相似度仅 ${similarity.toFixed(2)}，疑似未按原图编辑（膜色图可能被当成了主体）。请确认接口是否真正支持多图编辑。` })
      } else if (similarity < 0.5) {
        checks.push({ name: '构图保持', passed: true, detail: `与原图相似度 ${similarity.toFixed(2)}，偏低，建议人工确认是否保留了原构图。` })
      } else {
        checks.push({ name: '构图保持', passed: true, detail: `与原图构图相似度 ${similarity.toFixed(2)}` })
      }
    } catch (error) {
      checks.push({ name: '图片可读性', passed: false, detail: error instanceof Error ? error.message : '读取失败' })
    }
    return { passed: checks.every((check) => check.passed), checks }
  }

  private toRenderDetail(item: RenderRecord): RenderItemDetail {
    const db = this.requireDb()
    const baselineAsset = db.getAsset(item.baselineAssetId)
    const materialGroup = db.getGroupIncludingDeleted(item.materialGroupId)
    if (!baselineAsset || !materialGroup || materialGroup.type !== 'material') throw new Error('渲染引用的资产不存在')
    const versions: RenderVersion[] = db.listRenderVersions(item.id).map((version) => ({
      id: version.id,
      versionNumber: version.versionNumber,
      outputPath: version.outputPath,
      status: version.status,
      precheck: version.precheckJson ? JSON.parse(version.precheckJson) as PrecheckResult : null,
      usage: version.usageJson ? JSON.parse(version.usageJson) : null,
      createdAt: version.createdAt
    }))
    return { id: item.id, taskId: item.taskId, baselineAsset, materialGroup: materialGroup as MaterialGroup, status: item.status, versions }
  }

  private maxConcurrentRenders(): number {
    return this.provider instanceof OpenAiImagesEditsProvider ? 1 : MAX_CONCURRENT_RENDERS
  }

  private async refreshImageProvider(): Promise<void> {
    // Integration tests run Electron as a Node process and intentionally keep
    // their queue fully local. The packaged application always loads the secure
    // provider configuration after Electron is ready.
    if (process.env.ELECTRON_RUN_AS_NODE === '1') {
      this.provider = new SimulatedMaterialProvider()
      return
    }
    const settings = await this.providerConfig.getActiveImageProviderSettings()
    if (!settings) {
      this.provider = new SimulatedMaterialProvider()
      return
    }
    if (settings.mode === 'apikey') {
      this.provider = new OpenAiImagesEditsProvider(settings)
      return
    }
    const proxy = await this.ensureChatgptProxy()
    this.provider = proxy && (await proxy.ensureRunning())
      ? new OpenAiImagesEditsProvider(settings)
      : new SimulatedMaterialProvider()
  }

  private assertRenderQueueSupported(): void {
    if (!this.provider.supportsImageEdit()) {
      throw new Error('当前图像接口不支持图片编辑。请在设置中使用以 /v1/images/edits 结尾的接口，或切回本地模拟器。')
    }
  }

  private async ensureChatgptProxy(): Promise<ChatgptProxyManager | null> {
    if (this.chatgptProxy) return this.chatgptProxy
    const settings = await this.providerConfig.getActiveImageProviderSettings()
    if (!settings || settings.mode !== 'chatgpt') return null
    this.chatgptProxy = new ChatgptProxyManager({
      port: settings.chatgptProxyPort,
      authFilePath: await this.providerConfig.chatgptAuthFilePath(),
      model: settings.model
    })
    return this.chatgptProxy
  }

  private resumeQueuedWork(): void {
    if (!this.db) return
    for (const id of this.db.listQueuedVersions()) {
      const version = this.db.getRenderVersion(id)
      if (version?.status === 'processing') this.db.updateRenderVersion(id, { status: 'queued' })
      this.pending.add(id)
    }
    void this.runQueue()
  }

  private manifestAsset(asset: Asset): Record<string, unknown> {
    return { assetId: asset.id, versionId: asset.versionId, hash: asset.hash, name: asset.name, path: asset.storedPath }
  }

  private nextAvailableGroupName(type: AssetKind, preferredName: string): string {
    const db = this.requireDb()
    const base = preferredName.trim() || '未命名目标膜色图'
    if (!db.getGroupByName(type, base)) return base
    let sequence = 2
    while (db.getGroupByName(type, `${base} (${sequence})`)) sequence += 1
    return `${base} (${sequence})`
  }

  private requireDb(): WorkbenchDatabase {
    if (!this.db) throw new Error('请先选择本地工作区')
    return this.db
  }

  private requireWorkspace(): string {
    if (!this.workspacePath) throw new Error('请先选择本地工作区')
    return this.workspacePath
  }
}

async function waitForProvider(provider: ImageGenerationProvider, externalId: string, timeoutMs: number): Promise<ProviderStatus> {
  const deadline = Date.now() + timeoutMs
  let status = await provider.getStatus(externalId)
  while (status.state === 'queued' || status.state === 'processing') {
    if (Date.now() >= deadline) {
      await provider.cancel(externalId)
      return { state: 'failed', error: '真实服务测试在限定时间内未返回图片。' }
    }
    await delay(350)
    status = await provider.getStatus(externalId)
  }
  return status
}

function sanitizeProviderMessage(value: string): string {
  return value
    .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [已隐藏]')
    .replace(/(?:sk|key)-[A-Za-z0-9_-]+/gi, '[已隐藏]')
    .slice(0, 500)
}

const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds))
