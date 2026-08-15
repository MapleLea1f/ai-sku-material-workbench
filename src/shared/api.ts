import type {
  Asset,
  AssetGroup,
  AssetKind,
  BatchQueueResult,
  BatchExportResult,
  ImageProviderStatus,
  ImageProviderTestResult,
  ImageProviderSettings,
  ExportResult,
  ImportResult,
  ManagedOutput,
  MaterialGroup,
  TaskDetail,
  TaskSummary,
  UsageSummary,
  WorkspaceSummary
} from './domain'

export interface WorkbenchApi {
  selectWorkspace(): Promise<WorkspaceSummary | null>
  currentWorkspace(): Promise<WorkspaceSummary>
  importAssets(kind: AssetKind, source: 'files' | 'folder'): Promise<ImportResult>
  listGroups(type: AssetKind): Promise<AssetGroup[]>
  listGroupAssets(groupId: string): Promise<Asset[]>
  updateGroup(groupId: string, patch: { name?: string; code?: string }): Promise<void>
  deleteGroup(groupId: string): Promise<void>
  splitMaterialGroup(groupId: string): Promise<void>
  appendBaselineImages(groupId: string): Promise<ImportResult>
  removeAssetFromGroup(groupId: string, assetId: string): Promise<void>
  createTask(input: { name: string; baselineGroupId: string; materialGroupIds: string[]; promptExtra: string }): Promise<string>
  listTasks(): Promise<TaskSummary[]>
  getUsageSummary(): Promise<UsageSummary>
  deleteTask(taskId: string): Promise<void>
  getTask(taskId: string): Promise<TaskDetail>
  queueTask(taskId: string): Promise<void>
  cancelTask(taskId: string): Promise<void>
  queueTasks(taskIds: string[]): Promise<BatchQueueResult>
  approveRender(versionId: string): Promise<void>
  rerunRender(renderItemId: string, promptExtra?: string): Promise<void>
  exportApproved(taskId: string): Promise<ExportResult[]>
  listManagedOutputs(): Promise<ManagedOutput[]>
  exportManagedOutputs(versionIds: string[]): Promise<BatchExportResult>
  openTaskOutputFolder(taskId: string): Promise<void>
  openPath(path: string): Promise<void>
  setDisplayName(name: string): Promise<void>
  getImageProviderStatus(): Promise<ImageProviderStatus>
  saveImageProviderSettings(settings: ImageProviderSettings): Promise<ImageProviderStatus>
  useSimulatedProvider(): Promise<ImageProviderStatus>
  chatgptLogin(): Promise<void>
  chatgptCancelLogin(): Promise<void>
  chatgptLogout(): Promise<void>
  testImageProvider(): Promise<ImageProviderTestResult>
}
