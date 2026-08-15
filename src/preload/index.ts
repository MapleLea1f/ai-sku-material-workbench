import { contextBridge, ipcRenderer } from 'electron'
import type { WorkbenchApi } from '../shared/api'

const api: WorkbenchApi = {
  selectWorkspace: () => ipcRenderer.invoke('workspace:select'),
  currentWorkspace: () => ipcRenderer.invoke('workspace:current'),
  importAssets: (kind, source) => ipcRenderer.invoke('assets:import', kind, source),
  listGroups: (type) => ipcRenderer.invoke('groups:list', type),
  listGroupAssets: (groupId) => ipcRenderer.invoke('groups:assets', groupId),
  updateGroup: (groupId, patch) => ipcRenderer.invoke('groups:update', groupId, patch),
  deleteGroup: (groupId) => ipcRenderer.invoke('groups:delete', groupId),
  splitMaterialGroup: (groupId) => ipcRenderer.invoke('groups:split-material', groupId),
  appendBaselineImages: (groupId) => ipcRenderer.invoke('groups:append-baseline-images', groupId),
  removeAssetFromGroup: (groupId, assetId) => ipcRenderer.invoke('groups:remove-asset', groupId, assetId),
  createTask: (input) => ipcRenderer.invoke('tasks:create', input),
  listTasks: () => ipcRenderer.invoke('tasks:list'),
  getUsageSummary: () => ipcRenderer.invoke('usage:summary'),
  deleteTask: (taskId) => ipcRenderer.invoke('tasks:delete', taskId),
  getTask: (taskId) => ipcRenderer.invoke('tasks:get', taskId),
  queueTask: (taskId) => ipcRenderer.invoke('tasks:queue', taskId),
  cancelTask: (taskId) => ipcRenderer.invoke('tasks:cancel', taskId),
  queueTasks: (taskIds) => ipcRenderer.invoke('tasks:queue-batch', taskIds),
  approveRender: (versionId) => ipcRenderer.invoke('renders:approve', versionId),
  rerunRender: (renderItemId, promptExtra) => ipcRenderer.invoke('renders:rerun', renderItemId, promptExtra),
  exportApproved: (taskId) => ipcRenderer.invoke('exports:create', taskId),
  listManagedOutputs: () => ipcRenderer.invoke('outputs:list'),
  exportManagedOutputs: (versionIds) => ipcRenderer.invoke('outputs:export', versionIds),
  openTaskOutputFolder: (taskId) => ipcRenderer.invoke('tasks:open-output-folder', taskId),
  openPath: (targetPath) => ipcRenderer.invoke('system:open-path', targetPath),
  setDisplayName: (name) => ipcRenderer.invoke('settings:display-name', name),
  getImageProviderStatus: () => ipcRenderer.invoke('settings:image-provider-status'),
  saveImageProviderSettings: (settings) => ipcRenderer.invoke('settings:save-image-provider', settings),
  useSimulatedProvider: () => ipcRenderer.invoke('settings:use-simulated-provider'),
  chatgptLogin: () => ipcRenderer.invoke('settings:chatgpt-login'),
  chatgptCancelLogin: () => ipcRenderer.invoke('settings:chatgpt-login-cancel'),
  chatgptLogout: () => ipcRenderer.invoke('settings:chatgpt-logout'),
  testImageProvider: () => ipcRenderer.invoke('settings:test-image-provider')
}

contextBridge.exposeInMainWorld('workbench', api)
