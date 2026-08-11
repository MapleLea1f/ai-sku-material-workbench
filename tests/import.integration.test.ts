import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import AdmZip from 'adm-zip'
import { WorkbenchService } from '../src/main/workbench-service'

test('导入图片文件夹后写入本地工作区，并支持幂等、单图膜色、编辑和删除', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-sku-workbench-'))
  const baselineSource = path.join(root, 'input', 'SJF001-HFK-FZ71')
  const nestedBaselineSource = path.join(baselineSource, '场景补图')
  const materialSource = path.join(root, 'input', 'SJF001-HFK-FZ72')
  const extraBaselineImage = path.join(root, 'input', '补充视角.png')
  const workspace = path.join(root, 'workspace')
  const service = new WorkbenchService()
  try {
    await fs.mkdir(baselineSource, { recursive: true })
    await fs.mkdir(nestedBaselineSource, { recursive: true })
    await fs.mkdir(materialSource, { recursive: true })
    await Promise.all([
      sharp({ create: { width: 48, height: 32, channels: 3, background: '#E5E7EB' } }).png().toFile(path.join(baselineSource, '正面图.png')),
      sharp({ create: { width: 48, height: 32, channels: 3, background: '#3B82F6' } }).png().toFile(path.join(baselineSource, '场景图.png')),
      sharp({ create: { width: 48, height: 32, channels: 3, background: '#4F46E5' } }).jpeg().toFile(path.join(nestedBaselineSource, '细节.JPG')),
      sharp({ create: { width: 48, height: 32, channels: 3, background: '#B91C1C' } }).png().toFile(extraBaselineImage),
      sharp({ create: { width: 48, height: 32, channels: 3, background: '#B45309' } }).png().toFile(path.join(materialSource, '膜色图.png')),
      sharp({ create: { width: 48, height: 32, channels: 3, background: '#0F766E' } }).png().toFile(path.join(materialSource, '纹理细节.png'))
    ])

    await service.initialize(workspace)
    const baselineResult = await service.importPaths('baseline', [baselineSource])
    const materialResult = await service.importPaths('material', [materialSource])
    const duplicateBaselineResult = await service.importPaths('baseline', [baselineSource])

    assert.deepEqual({ imported: baselineResult.imported, groupsCreated: baselineResult.groupsCreated }, { imported: 3, groupsCreated: 1 })
    assert.deepEqual({ imported: materialResult.imported, groupsCreated: materialResult.groupsCreated }, { imported: 2, groupsCreated: 2 })
    assert.deepEqual({ imported: duplicateBaselineResult.imported, groupsCreated: duplicateBaselineResult.groupsCreated, skippedDuplicates: duplicateBaselineResult.skippedDuplicates }, { imported: 0, groupsCreated: 0, skippedDuplicates: 3 })
    assert.equal(service.listGroups('baseline').length, 1)
    assert.equal(service.listGroups('material').length, 2)
    assert.ok(service.listGroups('material').every((group) => group.assetCount === 1))
    assert.equal(service.workspaceSummary().assetCount, 5)
    assert.equal(service.listGroups('baseline')[0].assetCount, 3)
    assert.equal((await fs.readdir(path.join(workspace, 'assets', 'baseline'))).length, 3)

    const baselineGroup = service.listGroups('baseline')[0]
    const appendResult = await service.appendBaselineImages(baselineGroup.id, [extraBaselineImage])
    assert.deepEqual({ imported: appendResult.imported, skippedDuplicates: appendResult.skippedDuplicates }, { imported: 1, skippedDuplicates: 0 })
    assert.equal(service.listGroups('baseline')[0].assetCount, 4)
    const extraAsset = service.listGroupAssets(baselineGroup.id).find((asset) => asset.name === '补充视角.png')
    assert.ok(extraAsset)
    await service.removeAssetFromGroup(baselineGroup.id, extraAsset.id)
    assert.equal(service.listGroups('baseline')[0].assetCount, 3)

    const [materialToEdit] = service.listGroups('material')
    service.updateGroup(materialToEdit.id, { name: 'FZ72 目标膜色图', code: 'SJF001-HFK-FZ72' })
    assert.equal(service.listGroups('material').find((group) => group.id === materialToEdit.id)?.name, 'FZ72 目标膜色图')
    assert.equal(service.listGroups('material').find((group) => group.id === materialToEdit.id)?.code, 'SJF001-HFK-FZ72')
    service.updateGroup(materialToEdit.id, { code: '' })
    assert.equal(service.listGroups('material').find((group) => group.id === materialToEdit.id)?.code, '')
    await service.deleteGroup(materialToEdit.id)
    assert.equal(service.listGroups('material').length, 1)
    assert.equal(service.workspaceSummary().assetCount, 4)

    const [baselineToDelete] = service.listGroups('baseline')
    service.updateGroup(baselineToDelete.id, { name: 'SJF001 基准图组' })
    assert.equal(service.listGroups('baseline')[0].name, 'SJF001 基准图组')
    await service.deleteGroup(baselineToDelete.id)
    assert.equal(service.listGroups('baseline').length, 0)
    assert.equal(service.workspaceSummary().assetCount, 1)
  } finally {
    service.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('可一次提交多条草稿任务，并跳过已提交任务', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-sku-batch-queue-'))
  const source = path.join(root, 'input')
  const workspace = path.join(root, 'workspace')
  const baselineImage = path.join(source, 'SJF001-HFK-FZ72_正面图.png')
  const materialImage = path.join(source, 'SJF001-HFK-FZ75.png')
  const service = new WorkbenchService()
  try {
    await fs.mkdir(source, { recursive: true })
    await Promise.all([
      sharp({ create: { width: 800, height: 600, channels: 3, background: '#E5E7EB' } }).png().toFile(baselineImage),
      sharp({ create: { width: 800, height: 600, channels: 3, background: '#B45309' } }).png().toFile(materialImage)
    ])
    await service.initialize(workspace)
    await service.importPaths('baseline', [baselineImage])
    await service.importPaths('material', [materialImage])
    const [baseline] = service.listGroups('baseline')
    const [material] = service.listGroups('material')
    const first = service.createTask({ name: '批量任务 1', baselineGroupId: baseline.id, materialGroupIds: [material.id], promptExtra: '' })
    const second = service.createTask({ name: '批量任务 2', baselineGroupId: baseline.id, materialGroupIds: [material.id], promptExtra: '' })
    const third = service.createTask({ name: '批量任务 3', baselineGroupId: baseline.id, materialGroupIds: [material.id], promptExtra: '' })

    const queuedAt = Date.now()
    assert.deepEqual(service.queueTasks([first, second, first]), { queuedTaskCount: 2, skippedTaskCount: 0 })
    assert.equal(service.getTaskDetail(first).renders.length, 1)
    assert.equal(service.getTaskDetail(second).renders.length, 1)
    assert.notEqual(service.listTasks().find((task) => task.id === first)?.status, 'draft')
    assert.notEqual(service.listTasks().find((task) => task.id === second)?.status, 'draft')
    assert.deepEqual(service.queueTasks([first, third]), { queuedTaskCount: 1, skippedTaskCount: 1 })
    assert.notEqual(service.listTasks().find((task) => task.id === third)?.status, 'draft')

    await waitFor(() => service.listTasks().every((task) => task.status === 'completed'), 6000)
    // The simulator needs about 600 ms per render. Three renders must drain in
    // two worker waves rather than serially in three waves. The budget keeps
    // headroom for slower machines while still catching serial processing.
    assert.ok(Date.now() - queuedAt < 2_800, '渲染队列应以两个并发工作者处理多个任务')
    const firstDetail = service.getTaskDetail(first)
    const firstVersion = firstDetail.renders[0].versions[0]
    assert.match(firstVersion.outputPath ?? '', /tasks[\\/].*批量任务 1.*__.*[\\/]versions[\\/].*v1[\\/]/)
    const outputFolder = await service.getTaskOutputFolder(first)
    assert.match(outputFolder, /tasks[\\/].*批量任务 1.*__/) 
    assert.equal((await fs.stat(outputFolder)).isDirectory(), true)
    await service.approveRender(firstVersion.id)
    const [managedOutput] = service.listManagedOutputs()
    assert.match(managedOutput.filePath, /outputs[\\/]SJF001-HFK-FZ75[\\/]SJF001-HFK-FZ75_正面图\.png$/)
    assert.equal((await fs.stat(managedOutput.filePath)).isFile(), true)
    const batchExport = await service.exportManagedOutputs([managedOutput.versionId])
    assert.equal(batchExport.itemCount, 1)
    assert.match(batchExport.path, /exports[\\/]批量导出-.*\.zip$/)
    assert.equal((await fs.stat(batchExport.path)).isFile(), true)
    const batchZip = new AdmZip(batchExport.path)
    assert.deepEqual(batchZip.getEntries().map((entry) => entry.entryName), ['SJF001-HFK-FZ75/SJF001-HFK-FZ75_正面图.png'])
    const [exported] = await service.exportApproved(first)
    assert.match(exported.path, /exports[\\/].*批量任务 1.*__.*SJF001-HFK-FZ75-approved\.zip$/)
    assert.equal((await fs.stat(exported.path)).isFile(), true)
    await service.deleteGroup(baseline.id)
    await service.deleteGroup(material.id)
    assert.equal(service.listGroups('baseline').length, 0)
    assert.equal(service.listGroups('material').length, 0)
    const historicalTask = service.getTaskDetail(first)
    assert.equal(historicalTask.baselineName, '已删除基准图组')
    assert.equal(historicalTask.materialGroups[0]?.name, 'SJF001-HFK-FZ75')
    await service.deleteTask(first)
    assert.equal(service.listTasks().some((task) => task.id === first), false)
  } finally {
    service.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('等待批量任务完成超时')
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
}
