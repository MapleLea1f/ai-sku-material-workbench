import { app, BrowserWindow, dialog, ipcMain, screen, shell } from 'electron'
import { is } from '@electron-toolkit/utils'
import path from 'node:path'
import { WorkbenchService } from './workbench-service'
import type { AssetKind } from '../shared/domain'

const service = new WorkbenchService()
let mainWindow: BrowserWindow | null = null

function createWindow(): void {
  const workArea = screen.getPrimaryDisplay().workAreaSize
  const width = Math.min(1460, Math.max(1000, workArea.width - 48))
  const height = Math.min(920, Math.max(650, workArea.height - 72))
  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: 1000,
    minHeight: 650,
    autoHideMenuBar: true,
    show: false,
    title: 'AI SKU 材质替换工作台',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => { mainWindow = null })
  if (is.dev && process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
}

function registerIpc(): void {
  ipcMain.handle('workspace:select', async () => {
    const result = await dialog.showOpenDialog({ title: '选择 AI SKU 工作区', properties: ['openDirectory', 'createDirectory'] })
    return result.canceled ? null : service.initialize(result.filePaths[0])
  })
  ipcMain.handle('workspace:current', () => service.isReady() ? service.workspaceSummary() : ({ workspacePath: null, displayName: '本地工作区', assetCount: 0, baselineGroupCount: 0, materialGroupCount: 0, taskCount: 0 }))
  ipcMain.handle('assets:import', async (_event, kind: AssetKind, source: 'files' | 'folder') => {
    const result = await dialog.showOpenDialog({
      title: `${kind === 'baseline' ? '导入基准图' : '导入目标材质'} · 选择来源`,
      properties: source === 'folder' ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
      filters: source === 'files' ? [{ name: '图片或 ZIP', extensions: ['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'webp', 'bmp', 'tif', 'tiff', 'zip'] }] : undefined
    })
    if (result.canceled) return { imported: 0, groupsCreated: 0, skippedDuplicates: 0, ignored: [] }
    return service.importPaths(kind, result.filePaths)
  })
  ipcMain.handle('groups:list', (_event, type: AssetKind) => service.listGroups(type))
  ipcMain.handle('groups:assets', (_event, groupId: string) => service.listGroupAssets(groupId))
  ipcMain.handle('groups:update', (_event, groupId: string, patch: { name?: string; code?: string }) => service.updateGroup(groupId, patch))
  ipcMain.handle('groups:delete', (_event, groupId: string) => service.deleteGroup(groupId))
  ipcMain.handle('groups:split-material', (_event, groupId: string) => service.splitMaterialGroup(groupId))
  ipcMain.handle('groups:append-baseline-images', async (_event, groupId: string) => {
    const result = await dialog.showOpenDialog({ title: '向基准图组追加图片', properties: ['openFile', 'multiSelections'], filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'webp', 'bmp', 'tif', 'tiff'] }] })
    if (result.canceled) return { imported: 0, groupsCreated: 0, skippedDuplicates: 0, ignored: [] }
    return service.appendBaselineImages(groupId, result.filePaths)
  })
  ipcMain.handle('groups:remove-asset', (_event, groupId: string, assetId: string) => service.removeAssetFromGroup(groupId, assetId))
  ipcMain.handle('tasks:create', (_event, input) => service.createTask(input))
  ipcMain.handle('tasks:list', () => service.listTasks())
  ipcMain.handle('usage:summary', () => service.getUsageSummary())
  ipcMain.handle('tasks:delete', (_event, taskId: string) => service.deleteTask(taskId))
  ipcMain.handle('tasks:get', (_event, taskId: string) => service.getTaskDetail(taskId))
  ipcMain.handle('tasks:queue', (_event, taskId: string) => service.queueTask(taskId))
  ipcMain.handle('tasks:cancel', (_event, taskId: string) => service.cancelTask(taskId))
  ipcMain.handle('tasks:queue-batch', (_event, taskIds: string[]) => service.queueTasks(taskIds))
  ipcMain.handle('renders:approve', (_event, versionId: string) => service.approveRender(versionId))
  ipcMain.handle('renders:rerun', (_event, renderItemId: string, promptExtra?: string) => service.rerunRender(renderItemId, promptExtra))
  ipcMain.handle('exports:create', (_event, taskId: string) => service.exportApproved(taskId))
  ipcMain.handle('outputs:list', () => service.listManagedOutputs())
  ipcMain.handle('outputs:export', (_event, versionIds: string[]) => service.exportManagedOutputs(versionIds))
  ipcMain.handle('tasks:open-output-folder', async (_event, taskId: string) => {
    const error = await shell.openPath(await service.getTaskOutputFolder(taskId))
    if (error) throw new Error(`无法打开任务输出文件夹：${error}`)
  })
  ipcMain.handle('system:open-path', async (_event, targetPath: string) => {
    const error = await shell.openPath(targetPath)
    if (error) throw new Error(`无法打开路径：${error}`)
  })
  ipcMain.handle('settings:display-name', (_event, name: string) => service.setDisplayName(name))
  ipcMain.handle('settings:image-provider-status', () => service.getImageProviderStatus())
  ipcMain.handle('settings:save-image-provider', (_event, settings) => service.saveImageProviderSettings(settings))
  ipcMain.handle('settings:use-simulated-provider', () => service.useSimulatedProvider())
  ipcMain.handle('settings:chatgpt-login', () => service.chatgptLogin())
  ipcMain.handle('settings:chatgpt-login-cancel', () => service.chatgptCancelLogin())
  ipcMain.handle('settings:chatgpt-logout', () => service.chatgptLogout())
  ipcMain.handle('settings:test-image-provider', () => service.testImageProvider())
}

app.whenReady().then(() => {
  registerIpc()
  if (process.argv.includes('--image-provider-self-test')) {
    void service.testImageProvider().then((result) => { console.log(JSON.stringify(result)); app.exit(result.success ? 0 : 1) })
    return
  }
  createWindow()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
})

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('before-quit', () => { void service.close() })
