import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { classifyBaselineImage } from '../shared/domain'
import type {
  Asset,
  AssetGroup,
  AssetKind,
  BaselineGroup,
  MaterialGroup,
  PrecheckResult,
  RenderStatus,
  RenderVersion,
  ManagedOutput,
  ProviderUsage,
  TaskStatus,
  UsageSummary
} from '../shared/domain'

export interface AssetRecord extends Asset {}

export interface RenderRecord {
  id: string
  taskId: string
  snapshotId: string
  baselineAssetId: string
  baselineVersionId: string
  materialGroupId: string
  targetCode: string | null
  status: RenderStatus
  createdAt: string
}

export interface RenderVersionRecord {
  id: string
  versionNumber: number
  outputPath: string | null
  finalOutputPath?: string | null
  promptOverride?: string | null
  status: RenderStatus
  createdAt: string
  renderItemId: string
  sourceAssetVersionId: string
  materialGroupId: string
  precheckJson: string | null
  usageJson?: string | null
}

export interface TaskRow {
  id: string
  name: string
  baselineGroupId: string
  promptExtra: string
  status: TaskStatus
  createdAt: string
}

const now = (): string => new Date().toISOString()

export class WorkbenchDatabase {
  readonly db: Database.Database

  constructor(databasePath: string) {
    this.db = new Database(databasePath)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.migrate()
  }

  private migrate(): void {
    const tableExists = (tableName: string): boolean => Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName))
    const tableCount = (tableName: string): number => (this.db.prepare(`SELECT COUNT(*) as c FROM ${tableName}`).get() as { c: number }).c
    // Recover an interrupted task-table rebuild before any CREATE TABLE runs, so a freshly
    // recreated empty `tasks` table can never shadow a data-bearing `tasks_new`.
    if (tableExists('tasks_new')) {
      if (!tableExists('tasks') || tableCount('tasks') === 0) {
        if (tableExists('tasks')) this.db.exec('DROP TABLE tasks')
        this.db.exec('ALTER TABLE tasks_new RENAME TO tasks')
      } else {
        this.db.exec('DROP TABLE tasks_new')
      }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('baseline', 'material')),
        stored_path TEXT NOT NULL,
        source_path TEXT NOT NULL,
        hash TEXT NOT NULL,
        width INTEGER,
        height INTEGER,
        candidate_code TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS asset_versions (
        id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL REFERENCES assets(id),
        version_number INTEGER NOT NULL,
        hash TEXT NOT NULL,
        stored_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(asset_id, version_number)
      );
      CREATE TABLE IF NOT EXISTS asset_groups (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK(type IN ('baseline', 'material')),
        name TEXT NOT NULL,
        code TEXT,
        created_at TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE TABLE IF NOT EXISTS group_assets (
        group_id TEXT NOT NULL REFERENCES asset_groups(id) ON DELETE CASCADE,
        asset_version_id TEXT NOT NULL REFERENCES asset_versions(id),
        position INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(group_id, asset_version_id)
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        baseline_group_id TEXT NOT NULL REFERENCES asset_groups(id),
        prompt_extra TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('draft','queued','processing','needs_review','completed','failed')),
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_material_groups (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
        PRIMARY KEY(task_id, material_group_id)
      );
      CREATE TABLE IF NOT EXISTS task_snapshots (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        prompt TEXT NOT NULL,
        prompt_version TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS render_items (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        snapshot_id TEXT NOT NULL REFERENCES task_snapshots(id),
        baseline_asset_id TEXT NOT NULL REFERENCES assets(id),
        baseline_version_id TEXT NOT NULL REFERENCES asset_versions(id),
        material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
        target_code TEXT,
        status TEXT NOT NULL CHECK(status IN ('queued','processing','needs_review','approved','failed')),
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS render_versions (
        id TEXT PRIMARY KEY,
        render_item_id TEXT NOT NULL REFERENCES render_items(id) ON DELETE CASCADE,
        version_number INTEGER NOT NULL,
        source_asset_version_id TEXT NOT NULL REFERENCES asset_versions(id),
        material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
        output_path TEXT,
        final_output_path TEXT,
        status TEXT NOT NULL CHECK(status IN ('queued','processing','needs_review','approved','failed')),
        precheck_json TEXT,
        usage_json TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(render_item_id, version_number)
      );
      CREATE TABLE IF NOT EXISTS exports (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
        output_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_assets_kind ON assets(kind);
      CREATE INDEX IF NOT EXISTS idx_render_versions_item ON render_versions(render_item_id, version_number DESC);
    `)
    const dropLegacySyncTriggers = (): void => {
      this.db.exec('DROP TRIGGER IF EXISTS tasks_sync_legacy_insert; DROP TRIGGER IF EXISTS tasks_sync_legacy_update; DROP TRIGGER IF EXISTS tasks_sync_legacy_delete;')
    }
    const taskTableSql = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get() as { sql?: string } | undefined)?.sql ?? ''
    if (taskTableSql && !taskTableSql.includes("'needs_review'")) {
      this.db.pragma('foreign_keys = OFF')
      try {
        this.db.exec("DROP TABLE IF EXISTS tasks_new")
        this.db.exec("CREATE TABLE tasks_new (id TEXT PRIMARY KEY, name TEXT NOT NULL, baseline_group_id TEXT NOT NULL REFERENCES asset_groups(id), prompt_extra TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('draft','queued','processing','needs_review','completed','failed')), created_at TEXT NOT NULL)")
        this.db.exec('INSERT INTO tasks_new SELECT id,name,baseline_group_id,prompt_extra,status,created_at FROM tasks')
        this.db.exec('DROP TABLE tasks')
        this.db.exec('ALTER TABLE tasks_new RENAME TO tasks')
      } finally {
        this.db.pragma('foreign_keys = ON')
      }
    }

    // The 08-12 migration renamed `tasks` to `tasks_legacy_status`, which made SQLite rewrite
    // child-table foreign keys to reference the legacy name. Rebuild those tables so render,
    // snapshot, material and export links point at the real `tasks` table again. Without this,
    // INSERT OR REPLACE on the legacy mirror deletes-and-reinserts task rows and cascades into
    // render data, silently wiping the outputs of every task still present in the mirror.
    const repairLegacyTaskLinks = (table: string, createSql: string): void => {
      const referencesLegacy = (this.db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table: string }>).some((fk) => fk.table === 'tasks_legacy_status')
      if (!referencesLegacy) return
      this.db.pragma('foreign_keys = OFF')
      try {
        this.db.exec(`DROP TABLE IF EXISTS ${table}_new`)
        this.db.exec(createSql.replace(`CREATE TABLE ${table}`, `CREATE TABLE ${table}_new`))
        this.db.exec(`INSERT INTO ${table}_new SELECT * FROM ${table}`)
        this.db.exec(`DROP TABLE ${table}`)
        this.db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`)
      } finally {
        this.db.pragma('foreign_keys = ON')
      }
    }
    repairLegacyTaskLinks('task_material_groups', `CREATE TABLE task_material_groups (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
      PRIMARY KEY(task_id, material_group_id)
    )`)
    repairLegacyTaskLinks('task_snapshots', `CREATE TABLE task_snapshots (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      prompt TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`)
    repairLegacyTaskLinks('render_items', `CREATE TABLE render_items (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      snapshot_id TEXT NOT NULL REFERENCES task_snapshots(id),
      baseline_asset_id TEXT NOT NULL REFERENCES assets(id),
      baseline_version_id TEXT NOT NULL REFERENCES asset_versions(id),
      material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
      target_code TEXT,
      status TEXT NOT NULL CHECK(status IN ('queued','processing','needs_review','approved','failed')),
      created_at TEXT NOT NULL
    )`)
    repairLegacyTaskLinks('exports', `CREATE TABLE exports (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
      output_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`)

    if (tableExists('tasks_legacy_status_new')) {
      dropLegacySyncTriggers()
      if (tableExists('tasks_legacy_status')) this.db.exec('DROP TABLE tasks_legacy_status_new')
      else this.db.exec('ALTER TABLE tasks_legacy_status_new RENAME TO tasks_legacy_status')
    }
    if (tableExists('tasks_legacy_status')) {
      const legacyTableSql = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks_legacy_status'").get() as { sql?: string } | undefined)?.sql ?? ''
      if (legacyTableSql && !legacyTableSql.includes("'needs_review'")) {
        dropLegacySyncTriggers()
        this.db.pragma('foreign_keys = OFF')
        try {
          this.db.exec('DROP TABLE IF EXISTS tasks_legacy_status_new')
          this.db.exec("CREATE TABLE tasks_legacy_status_new (id TEXT PRIMARY KEY, name TEXT NOT NULL, baseline_group_id TEXT NOT NULL, prompt_extra TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, created_at TEXT NOT NULL)")
          this.db.exec('INSERT INTO tasks_legacy_status_new SELECT id,name,baseline_group_id,prompt_extra,status,created_at FROM tasks_legacy_status')
          this.db.exec('DROP TABLE tasks_legacy_status')
          this.db.exec('ALTER TABLE tasks_legacy_status_new RENAME TO tasks_legacy_status')
        } finally {
          this.db.pragma('foreign_keys = ON')
        }
      }
    }
    if (tableExists('tasks')) {
      this.db.exec("CREATE TABLE IF NOT EXISTS tasks_legacy_status (id TEXT PRIMARY KEY, name TEXT NOT NULL, baseline_group_id TEXT NOT NULL, prompt_extra TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, created_at TEXT NOT NULL)")
      this.db.exec('INSERT OR REPLACE INTO tasks_legacy_status SELECT id,name,baseline_group_id,prompt_extra,status,created_at FROM tasks')
      this.db.exec("CREATE TRIGGER IF NOT EXISTS tasks_sync_legacy_insert AFTER INSERT ON tasks BEGIN INSERT OR REPLACE INTO tasks_legacy_status VALUES (NEW.id,NEW.name,NEW.baseline_group_id,NEW.prompt_extra,NEW.status,NEW.created_at); END")
      this.db.exec("CREATE TRIGGER IF NOT EXISTS tasks_sync_legacy_update AFTER UPDATE ON tasks BEGIN UPDATE tasks_legacy_status SET name=NEW.name,baseline_group_id=NEW.baseline_group_id,prompt_extra=NEW.prompt_extra,status=NEW.status,created_at=NEW.created_at WHERE id=NEW.id; END")
      this.db.exec("CREATE TRIGGER IF NOT EXISTS tasks_sync_legacy_delete AFTER DELETE ON tasks BEGIN DELETE FROM tasks_legacy_status WHERE id=OLD.id; END")
    }
    const groupColumns = this.db.prepare('PRAGMA table_info(asset_groups)').all() as Array<{ name: string }>
    if (!groupColumns.some((column) => column.name === 'deleted_at')) {
      this.db.exec('ALTER TABLE asset_groups ADD COLUMN deleted_at TEXT')
    }
    const columns = this.db.prepare('PRAGMA table_info(render_versions)').all() as Array<{ name: string }>
    if (!columns.some((column) => column.name === 'final_output_path')) {
      this.db.exec('ALTER TABLE render_versions ADD COLUMN final_output_path TEXT')
    }
    if (!columns.some((column) => column.name === 'usage_json')) {
      this.db.exec('ALTER TABLE render_versions ADD COLUMN usage_json TEXT')
    }
    if (!columns.some((column) => column.name === 'prompt_override')) {
      this.db.exec('ALTER TABLE render_versions ADD COLUMN prompt_override TEXT')
    }
  }

  close(): void {
    this.db.close()
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value ?? null
  }

  setSetting(key: string, value: string): void {
    this.db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value)
  }

  insertAsset(asset: Asset): void {
    const transaction = this.db.transaction(() => {
      this.db.prepare(`INSERT INTO assets(id,name,kind,stored_path,source_path,hash,width,height,candidate_code,created_at)
        VALUES (@id,@name,@kind,@storedPath,@sourcePath,@hash,@width,@height,@candidateCode,@createdAt)`).run(asset)
      this.db.prepare(`INSERT INTO asset_versions(id,asset_id,version_number,hash,stored_path,created_at)
        VALUES (@versionId,@id,1,@hash,@storedPath,@createdAt)`).run(asset)
    })
    transaction()
  }

  createGroup(type: AssetKind, name: string, code: string | null, versionIds: string[]): string {
    const id = randomUUID()
    const createdAt = now()
    const transaction = this.db.transaction(() => {
      this.db.prepare('INSERT INTO asset_groups(id,type,name,code,created_at) VALUES (?,?,?,?,?)').run(id, type, name, code, createdAt)
      const insert = this.db.prepare('INSERT INTO group_assets(group_id,asset_version_id,position) VALUES (?,?,?)')
      versionIds.forEach((versionId, position) => insert.run(id, versionId, position))
    })
    transaction()
    return id
  }

  listGroups(type: AssetKind): AssetGroup[] {
    return this.db.prepare(`SELECT g.id,g.type,g.name,g.code,g.created_at as createdAt,
      COUNT(ga.asset_version_id) as assetCount,
      (SELECT a.id FROM group_assets cga JOIN asset_versions av ON av.id = cga.asset_version_id JOIN assets a ON a.id = av.asset_id WHERE cga.group_id = g.id ORDER BY cga.position LIMIT 1) as coverAssetId
      FROM asset_groups g LEFT JOIN group_assets ga ON ga.group_id = g.id
      WHERE g.type = ? AND g.deleted_at IS NULL GROUP BY g.id ORDER BY g.created_at DESC`).all(type) as AssetGroup[]
  }

  getGroupIncludingDeleted(groupId: string): AssetGroup | null {
    return (this.db.prepare(`SELECT g.id,g.type,g.name,g.code,g.created_at as createdAt,
      COUNT(ga.asset_version_id) as assetCount,
      (SELECT a.id FROM group_assets cga JOIN asset_versions av ON av.id = cga.asset_version_id JOIN assets a ON a.id = av.asset_id WHERE cga.group_id = g.id ORDER BY cga.position LIMIT 1) as coverAssetId
      FROM asset_groups g LEFT JOIN group_assets ga ON ga.group_id = g.id WHERE g.id = ? GROUP BY g.id`).get(groupId) as AssetGroup | undefined) ?? null
  }

  getGroup(groupId: string): AssetGroup | null {
    return (this.db.prepare(`SELECT g.id,g.type,g.name,g.code,g.created_at as createdAt,
      COUNT(ga.asset_version_id) as assetCount,
      (SELECT a.id FROM group_assets cga JOIN asset_versions av ON av.id = cga.asset_version_id JOIN assets a ON a.id = av.asset_id WHERE cga.group_id = g.id ORDER BY cga.position LIMIT 1) as coverAssetId
      FROM asset_groups g LEFT JOIN group_assets ga ON ga.group_id = g.id WHERE g.id = ? AND g.deleted_at IS NULL GROUP BY g.id`).get(groupId) as AssetGroup | undefined) ?? null
  }

  updateGroup(groupId: string, patch: { name?: string; code?: string }): void {
    const group = this.getGroup(groupId)
    if (!group) throw new Error('素材组不存在')
    this.db.prepare('UPDATE asset_groups SET name = ?, code = ? WHERE id = ?').run(patch.name ?? group.name, patch.code ?? group.code, groupId)
  }

  listGroupAssets(groupId: string): Asset[] {
    return this.db.prepare(`SELECT a.id,av.id as versionId,a.name,a.kind,a.stored_path as storedPath,a.source_path as sourcePath,
      av.hash,a.width,a.height,a.candidate_code as candidateCode,a.created_at as createdAt
      FROM group_assets ga JOIN asset_versions av ON av.id = ga.asset_version_id JOIN assets a ON a.id = av.asset_id
      WHERE ga.group_id = ? ORDER BY ga.position`).all(groupId) as Asset[]
  }

  getAsset(assetId: string): Asset | null {
    return (this.db.prepare(`SELECT a.id,av.id as versionId,a.name,a.kind,a.stored_path as storedPath,a.source_path as sourcePath,
      av.hash,a.width,a.height,a.candidate_code as candidateCode,a.created_at as createdAt
      FROM assets a JOIN asset_versions av ON av.asset_id = a.id WHERE a.id = ? AND av.version_number = 1`).get(assetId) as Asset | undefined) ?? null
  }

  findAssetByHash(kind: AssetKind, hash: string): Asset | null {
    return (this.db.prepare(`SELECT a.id,av.id as versionId,a.name,a.kind,a.stored_path as storedPath,a.source_path as sourcePath,
      av.hash,a.width,a.height,a.candidate_code as candidateCode,a.created_at as createdAt
      FROM assets a JOIN asset_versions av ON av.asset_id = a.id
      WHERE a.kind = ? AND av.hash = ? ORDER BY av.version_number DESC LIMIT 1`).get(kind, hash) as Asset | undefined) ?? null
  }

  getGroupByName(type: AssetKind, name: string): AssetGroup | null {
    return (this.db.prepare(`SELECT g.id,g.type,g.name,g.code,g.created_at as createdAt,COUNT(ga.asset_version_id) as assetCount,
      (SELECT a.id FROM group_assets cga JOIN asset_versions av ON av.id = cga.asset_version_id JOIN assets a ON a.id = av.asset_id WHERE cga.group_id = g.id ORDER BY cga.position LIMIT 1) as coverAssetId
      FROM asset_groups g LEFT JOIN group_assets ga ON ga.group_id = g.id
      WHERE g.type = ? AND g.name = ? AND g.deleted_at IS NULL GROUP BY g.id ORDER BY g.created_at DESC LIMIT 1`).get(type, name) as AssetGroup | undefined) ?? null
  }

  getGroupVersionIds(groupId: string): string[] {
    return (this.db.prepare('SELECT asset_version_id as versionId FROM group_assets WHERE group_id = ? ORDER BY position').all(groupId) as Array<{ versionId: string }>).map((row) => row.versionId)
  }

  appendAssetsToGroup(groupId: string, versionIds: string[]): void {
    if (!versionIds.length) return
    const start = (this.db.prepare('SELECT COALESCE(MAX(position), -1) as position FROM group_assets WHERE group_id = ?').get(groupId) as { position: number }).position + 1
    const insert = this.db.prepare('INSERT OR IGNORE INTO group_assets(group_id,asset_version_id,position) VALUES (?,?,?)')
    const transaction = this.db.transaction(() => versionIds.forEach((versionId, index) => insert.run(groupId, versionId, start + index)))
    transaction()
  }

  removeAssetFromGroup(groupId: string, versionId: string): void {
    this.db.prepare('DELETE FROM group_assets WHERE group_id = ? AND asset_version_id = ?').run(groupId, versionId)
  }

  isAssetGrouped(versionId: string, type: AssetKind): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM group_assets ga JOIN asset_groups g ON g.id = ga.group_id WHERE ga.asset_version_id = ? AND g.type = ? LIMIT 1`).get(versionId, type))
  }

  isGroupReferenced(groupId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM tasks WHERE baseline_group_id = ?
      UNION ALL SELECT 1 FROM task_material_groups WHERE material_group_id = ?
      UNION ALL SELECT 1 FROM render_items WHERE material_group_id = ? LIMIT 1`).get(groupId, groupId, groupId))
  }

  removeGroup(groupId: string): void {
    this.db.prepare('UPDATE asset_groups SET deleted_at = ? WHERE id = ?').run(now(), groupId)
  }

  detachGroupAssets(groupId: string): void {
    this.db.prepare('DELETE FROM group_assets WHERE group_id = ?').run(groupId)
  }

  isAssetVersionGrouped(versionId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM group_assets WHERE asset_version_id = ? LIMIT 1').get(versionId))
  }

  isAssetReferenced(assetId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM render_items WHERE baseline_asset_id = ? LIMIT 1`).get(assetId))
  }

  removeAsset(assetId: string): void {
    const transaction = this.db.transaction(() => {
      this.db.prepare('DELETE FROM asset_versions WHERE asset_id = ?').run(assetId)
      this.db.prepare('DELETE FROM assets WHERE id = ?').run(assetId)
    })
    transaction()
  }

  countAssets(): number {
    return (this.db.prepare('SELECT COUNT(*) as total FROM assets').get() as { total: number }).total
  }

  createTask(input: { id: string; name: string; baselineGroupId: string; promptExtra: string; materialGroupIds: string[] }): void {
    const createdAt = now()
    const transaction = this.db.transaction(() => {
      this.db.prepare('INSERT INTO tasks(id,name,baseline_group_id,prompt_extra,status,created_at) VALUES (?,?,?,?,?,?)')
        .run(input.id, input.name, input.baselineGroupId, input.promptExtra, 'draft', createdAt)
      const link = this.db.prepare('INSERT INTO task_material_groups(task_id,material_group_id) VALUES (?,?)')
      input.materialGroupIds.forEach((materialGroupId) => link.run(input.id, materialGroupId))
    })
    transaction()
  }

  getTask(taskId: string): TaskRow | null {
    return (this.db.prepare(`SELECT id,name,baseline_group_id as baselineGroupId,prompt_extra as promptExtra,status,created_at as createdAt FROM tasks WHERE id = ?`).get(taskId) as TaskRow | undefined) ?? null
  }

  listTasks(): TaskRow[] {
    return this.db.prepare(`SELECT id,name,baseline_group_id as baselineGroupId,prompt_extra as promptExtra,status,created_at as createdAt FROM tasks ORDER BY created_at DESC`).all() as TaskRow[]
  }

  deleteTask(taskId: string): void {
    const task = this.getTask(taskId)
    if (!task) throw new Error('任务不存在')
    if (task.status === 'queued' || task.status === 'processing') throw new Error('任务正在生成，完成或失败后才能清理')
    const transaction = this.db.transaction(() => {
      this.db.prepare('DELETE FROM exports WHERE task_id = ?').run(taskId)
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId)
    })
    transaction()
  }

  listTaskMaterialGroups(taskId: string): MaterialGroup[] {
    return this.db.prepare(`SELECT g.id,g.type,g.name,g.code,g.created_at as createdAt,COUNT(ga.asset_version_id) as assetCount,
      (SELECT a.id FROM group_assets cga JOIN asset_versions av ON av.id=cga.asset_version_id JOIN assets a ON a.id=av.asset_id WHERE cga.group_id=g.id ORDER BY cga.position LIMIT 1) as coverAssetId
      FROM task_material_groups tm JOIN asset_groups g ON g.id=tm.material_group_id LEFT JOIN group_assets ga ON ga.group_id=g.id
      WHERE tm.task_id = ? GROUP BY g.id`).all(taskId) as MaterialGroup[]
  }

  createSnapshot(id: string, taskId: string, prompt: string, manifest: Record<string, unknown>): void {
    this.db.prepare(`INSERT INTO task_snapshots(id,task_id,prompt,prompt_version,manifest_json,created_at) VALUES (?,?,?,?,?,?)`)
      .run(id, taskId, prompt, 'v1', JSON.stringify(manifest), now())
  }

  getLatestSnapshot(taskId: string): { id: string; taskId: string; prompt: string; promptVersion: string; manifest: Record<string, unknown>; createdAt: string } | null {
    const row = this.db.prepare(`SELECT id,task_id as taskId,prompt,prompt_version as promptVersion,manifest_json as manifestJson,created_at as createdAt
      FROM task_snapshots WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`).get(taskId) as { id: string; taskId: string; prompt: string; promptVersion: string; manifestJson: string; createdAt: string } | undefined
    return row ? { ...row, manifest: JSON.parse(row.manifestJson) as Record<string, unknown> } : null
  }

  insertRenderItem(record: RenderRecord): void {
    this.db.prepare(`INSERT INTO render_items(id,task_id,snapshot_id,baseline_asset_id,baseline_version_id,material_group_id,target_code,status,created_at)
      VALUES (@id,@taskId,@snapshotId,@baselineAssetId,@baselineVersionId,@materialGroupId,@targetCode,@status,@createdAt)`).run(record)
  }

  insertRenderVersion(record: RenderVersionRecord): void {
    this.db.prepare(`INSERT INTO render_versions(id,render_item_id,version_number,source_asset_version_id,material_group_id,output_path,status,precheck_json,usage_json,prompt_override,created_at)
      VALUES (@id,@renderItemId,@versionNumber,@sourceAssetVersionId,@materialGroupId,@outputPath,@status,@precheckJson,@usageJson,@promptOverride,@createdAt)`).run(record)
  }

  setTaskStatus(taskId: string, status: TaskStatus): void {
    this.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, taskId)
  }

  setRenderItemStatus(itemId: string, status: RenderStatus): void {
    this.db.prepare('UPDATE render_items SET status = ? WHERE id = ?').run(status, itemId)
  }

  updateRenderVersion(id: string, patch: { outputPath?: string; finalOutputPath?: string | null; status?: RenderStatus; precheck?: PrecheckResult | null; usage?: unknown }): void {
    const current = this.getRenderVersion(id)
    if (!current) throw new Error('生成版本不存在')
    this.db.prepare('UPDATE render_versions SET output_path = ?, final_output_path = ?, status = ?, precheck_json = ?, usage_json = ? WHERE id = ?').run(
      patch.outputPath ?? current.outputPath,
      patch.finalOutputPath === undefined ? current.finalOutputPath : patch.finalOutputPath,
      patch.status ?? current.status,
      patch.precheck === undefined ? current.precheckJson : JSON.stringify(patch.precheck),
      patch.usage === undefined ? current.usageJson : JSON.stringify(patch.usage),
      id
    )
  }

  getRenderVersion(id: string): RenderVersionRecord | null {
    return (this.db.prepare(`SELECT id,render_item_id as renderItemId,version_number as versionNumber,source_asset_version_id as sourceAssetVersionId,
      material_group_id as materialGroupId,output_path as outputPath,final_output_path as finalOutputPath,prompt_override as promptOverride,status,precheck_json as precheckJson,usage_json as usageJson,created_at as createdAt FROM render_versions WHERE id = ?`).get(id) as RenderVersionRecord | undefined) ?? null
  }

  getRenderItem(id: string): RenderRecord | null {
    return (this.db.prepare(`SELECT id,task_id as taskId,snapshot_id as snapshotId,baseline_asset_id as baselineAssetId,baseline_version_id as baselineVersionId,
      material_group_id as materialGroupId,target_code as targetCode,status,created_at as createdAt FROM render_items WHERE id = ?`).get(id) as RenderRecord | undefined) ?? null
  }

  getRenderVersionInput(versionId: string): { version: RenderVersionRecord; item: RenderRecord; source: Asset; materials: Asset[]; productReferences: Asset[]; sourceImageRole: 'scene' | 'standard'; prompt: string } | null {
    const version = this.getRenderVersion(versionId)
    if (!version) return null
    const item = this.getRenderItem(version.renderItemId)
    if (!item) return null
    const source = this.getAsset(item.baselineAssetId)
    const materials = this.listGroupAssets(item.materialGroupId)
    const sourceImageRole = source ? (classifyBaselineImage(source.name) === 'scene' ? 'scene' : 'standard') : 'standard' as const
    const task = this.getTask(item.taskId)
    const productReferences = task
      ? this.listGroupAssets(task.baselineGroupId).filter((asset) => asset.id !== item.baselineAssetId && classifyBaselineImage(asset.name) === 'standard')
      : []
    const snapshot = this.db.prepare('SELECT prompt FROM task_snapshots WHERE id = ?').get(item.snapshotId) as { prompt: string } | undefined
    const prompt = version.promptOverride ?? snapshot?.prompt
    return source && prompt ? { version, item, source, materials, productReferences, sourceImageRole, prompt } : null
  }

  listQueuedVersions(): string[] {
    return (this.db.prepare(`SELECT id FROM render_versions WHERE status IN ('queued','processing') ORDER BY created_at`).all() as Array<{ id: string }>).map((row) => row.id)
  }

  nextRenderVersion(itemId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(version_number),0) as versionNumber FROM render_versions WHERE render_item_id = ?').get(itemId) as { versionNumber: number }
    return row.versionNumber + 1
  }

  latestVersionForItem(itemId: string): RenderVersionRecord | null {
    return (this.db.prepare(`SELECT id,render_item_id as renderItemId,version_number as versionNumber,source_asset_version_id as sourceAssetVersionId,
      material_group_id as materialGroupId,output_path as outputPath,final_output_path as finalOutputPath,prompt_override as promptOverride,status,precheck_json as precheckJson,usage_json as usageJson,created_at as createdAt
      FROM render_versions WHERE render_item_id = ? ORDER BY version_number DESC LIMIT 1`).get(itemId) as RenderVersionRecord | undefined) ?? null
  }

  listRenderItems(taskId: string): RenderRecord[] {
    return this.db.prepare(`SELECT id,task_id as taskId,snapshot_id as snapshotId,baseline_asset_id as baselineAssetId,baseline_version_id as baselineVersionId,
      material_group_id as materialGroupId,target_code as targetCode,status,created_at as createdAt FROM render_items WHERE task_id = ? ORDER BY created_at`).all(taskId) as RenderRecord[]
  }

  listRenderVersions(itemId: string): RenderVersionRecord[] {
    return this.db.prepare(`SELECT id,render_item_id as renderItemId,version_number as versionNumber,source_asset_version_id as sourceAssetVersionId,
      material_group_id as materialGroupId,output_path as outputPath,final_output_path as finalOutputPath,prompt_override as promptOverride,status,precheck_json as precheckJson,usage_json as usageJson,created_at as createdAt
      FROM render_versions WHERE render_item_id = ? ORDER BY version_number DESC`).all(itemId) as RenderVersionRecord[]
  }

  refreshAllTaskStatuses(): void {
    const taskIds = this.db.prepare("SELECT id FROM tasks WHERE status <> 'draft'").all() as Array<{ id: string }>
    for (const task of taskIds) this.refreshTaskStatus(task.id)
  }

  taskStats(taskId: string): { renderCount: number; approvedCount: number; reviewCount: number; failedCount: number } {
    return this.db.prepare(`SELECT COUNT(*) as renderCount,
      SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as approvedCount,
      SUM(CASE WHEN status = 'needs_review' THEN 1 ELSE 0 END) as reviewCount,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failedCount FROM render_items WHERE task_id = ?`).get(taskId) as { renderCount: number; approvedCount: number; reviewCount: number; failedCount: number }
  }

  setApproved(versionId: string, finalOutputPath: string): void {
    const version = this.getRenderVersion(versionId)
    if (!version) throw new Error('生成版本不存在')
    const item = this.getRenderItem(version.renderItemId)
    if (!item) throw new Error('渲染项不存在')
    const transaction = this.db.transaction(() => {
      this.updateRenderVersion(versionId, { status: 'approved', finalOutputPath })
      this.setRenderItemStatus(item.id, 'approved')
      this.refreshTaskStatus(item.taskId)
    })
    transaction()
  }

  refreshTaskStatus(taskId: string): void {
    const rows = this.listRenderItems(taskId)
    if (!rows.length) return
    const statuses = rows.map((row) => row.status)
    const status: TaskStatus = statuses.some((value) => value === 'processing' || value === 'queued')
      ? 'processing'
      : statuses.some((value) => value === 'needs_review')
        ? 'needs_review'
        : statuses.some((value) => value === 'failed')
          ? 'failed'
          : 'completed'
    this.setTaskStatus(taskId, status)
  }

  approvedVersionsByMaterial(taskId: string, materialGroupId: string): Array<RenderVersionRecord & { sourceName: string }> {
    return this.db.prepare(`SELECT rv.id,rv.render_item_id as renderItemId,rv.version_number as versionNumber,rv.source_asset_version_id as sourceAssetVersionId,
      rv.material_group_id as materialGroupId,COALESCE(rv.final_output_path,rv.output_path) as outputPath,rv.final_output_path as finalOutputPath,rv.status,rv.precheck_json as precheckJson,rv.created_at as createdAt,a.name as sourceName
      FROM render_items ri JOIN render_versions rv ON rv.render_item_id = ri.id JOIN assets a ON a.id = ri.baseline_asset_id
      WHERE ri.task_id = ? AND ri.material_group_id = ? AND rv.status = 'approved'
      AND rv.version_number = (SELECT MAX(v2.version_number) FROM render_versions v2 WHERE v2.render_item_id = ri.id AND v2.status = 'approved')`).all(taskId, materialGroupId) as Array<RenderVersionRecord & { sourceName: string }>
  }

  listManagedOutputs(versionIds?: string[]): ManagedOutput[] {
    const uniqueIds = versionIds ? [...new Set(versionIds)] : []
    if (uniqueIds.length > 900) throw new Error('一次最多导出 900 个输出文件')
    const filter = uniqueIds.length ? `AND rv.id IN (${uniqueIds.map(() => '?').join(',')})` : ''
    return this.db.prepare(`SELECT rv.id as versionId,ri.task_id as taskId,t.name as taskName,
      ri.target_code as productCode,COALESCE(g.code,g.name) as targetCode,g.name as targetName,a.name as baselineName,
      COALESCE(rv.final_output_path,rv.output_path) as filePath,rv.created_at as createdAt
      FROM render_versions rv
      JOIN render_items ri ON ri.id = rv.render_item_id
      JOIN tasks t ON t.id = ri.task_id
      JOIN asset_groups g ON g.id = ri.material_group_id
      JOIN assets a ON a.id = ri.baseline_asset_id
      WHERE rv.status = 'approved' AND COALESCE(rv.final_output_path,rv.output_path) IS NOT NULL
      AND rv.version_number = (SELECT MAX(v2.version_number) FROM render_versions v2 WHERE v2.render_item_id = rv.render_item_id AND v2.status = 'approved')
      ${filter}
      ORDER BY rv.created_at DESC`).all(...uniqueIds) as ManagedOutput[]
  }

  usageSummary(): UsageSummary {
    const rows = this.db.prepare(`SELECT usage_json FROM render_versions WHERE usage_json IS NOT NULL AND usage_json != ''`).all() as Array<{ usage_json: string }>
    let renderCount = 0
    let totalInputTokens = 0
    let totalOutputTokens = 0
    let totalTokens = 0
    let totalCostUsd = 0
    let actualCount = 0
    let estimatedCount = 0
    for (const row of rows) {
      let usage: ProviderUsage | null = null
      try {
        usage = JSON.parse(row.usage_json) as ProviderUsage
      } catch {
        continue
      }
      renderCount += 1
      totalInputTokens += usage.inputTokens ?? 0
      totalOutputTokens += usage.outputTokens ?? 0
      totalTokens += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
      if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd)) {
        totalCostUsd += usage.costUsd
        if (usage.costKind === 'actual') actualCount += 1
        else estimatedCount += 1
      }
    }
    const costKind: UsageSummary['costKind'] = actualCount > 0 && estimatedCount > 0 ? 'mixed' : actualCount > 0 ? 'actual' : estimatedCount > 0 ? 'estimated' : null
    const hasCost = actualCount > 0 || estimatedCount > 0
    return {
      renderCount,
      totalInputTokens,
      totalOutputTokens,
      totalTokens,
      totalCostUsd: hasCost ? Math.round(totalCostUsd * 1_000_000) / 1_000_000 : null,
      costKind
    }
  }

  insertExport(id: string, taskId: string, materialGroupId: string, outputPath: string): void {
    this.db.prepare('INSERT INTO exports(id,task_id,material_group_id,output_path,created_at) VALUES (?,?,?,?,?)').run(id, taskId, materialGroupId, outputPath, now())
  }
}
