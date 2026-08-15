import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { WorkbenchDatabase } from '../src/main/database'

// 模拟 08-12 迁移后的损坏状态：`tasks` 被 RENAME 成 `tasks_legacy_status`，
// SQLite 把子表外键改写为引用 tasks_legacy_status(id)，导致启动时
// INSERT OR REPLACE 同步镜像表会级联删除当前任务的渲染数据。
function createLegacyLinkedDb(dbPath: string): void {
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.exec(`
    CREATE TABLE assets (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
      stored_path TEXT NOT NULL, source_path TEXT NOT NULL, hash TEXT NOT NULL,
      width INTEGER, height INTEGER, candidate_code TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE asset_versions (
      id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id),
      version_number INTEGER NOT NULL, hash TEXT NOT NULL, stored_path TEXT NOT NULL,
      created_at TEXT NOT NULL, UNIQUE(asset_id, version_number)
    );
    CREATE TABLE asset_groups (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, code TEXT,
      created_at TEXT NOT NULL, deleted_at TEXT
    );
    CREATE TABLE group_assets (
      group_id TEXT NOT NULL REFERENCES asset_groups(id) ON DELETE CASCADE,
      asset_version_id TEXT NOT NULL REFERENCES asset_versions(id),
      position INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(group_id, asset_version_id)
    );
    CREATE TABLE tasks_legacy_status (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, baseline_group_id TEXT NOT NULL,
      prompt_extra TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, name TEXT NOT NULL,
      baseline_group_id TEXT NOT NULL REFERENCES asset_groups(id),
      prompt_extra TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE task_material_groups (
      task_id TEXT NOT NULL REFERENCES tasks_legacy_status(id) ON DELETE CASCADE,
      material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
      PRIMARY KEY(task_id, material_group_id)
    );
    CREATE TABLE task_snapshots (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks_legacy_status(id) ON DELETE CASCADE,
      prompt TEXT NOT NULL, prompt_version TEXT NOT NULL, manifest_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE render_items (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks_legacy_status(id) ON DELETE CASCADE,
      snapshot_id TEXT NOT NULL REFERENCES task_snapshots(id),
      baseline_asset_id TEXT NOT NULL REFERENCES assets(id),
      baseline_version_id TEXT NOT NULL REFERENCES asset_versions(id),
      material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
      target_code TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE render_versions (
      id TEXT PRIMARY KEY, render_item_id TEXT NOT NULL REFERENCES render_items(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL, source_asset_version_id TEXT NOT NULL REFERENCES asset_versions(id),
      material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
      output_path TEXT, final_output_path TEXT, status TEXT NOT NULL,
      precheck_json TEXT, usage_json TEXT, created_at TEXT NOT NULL,
      UNIQUE(render_item_id, version_number)
    );
    CREATE TABLE exports (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks_legacy_status(id),
      material_group_id TEXT NOT NULL REFERENCES asset_groups(id),
      output_path TEXT NOT NULL, created_at TEXT NOT NULL
    );
  `)
  const taskId = 'task-0001'
  const groupId = 'group-0001'
  const assetId = 'asset-0001'
  const versionId = 'av-0001'
  const snapshotId = 'snap-0001'
  const itemId = 'item-0001'
  const createdAt = '2026-08-12T00:00:00.000Z'
  db.prepare('INSERT INTO asset_groups (id,type,name,code,created_at) VALUES (?,?,?,?,?)').run(groupId, 'baseline', '基线组', 'SJF001-HFK-FZ71', createdAt)
  db.prepare('INSERT INTO assets (id,name,kind,stored_path,source_path,hash,width,height,candidate_code,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(assetId, 'base.png', 'baseline', 'tasks/t/versions/v1.png', 'src.png', 'h', 800, 800, 'SJF001-HFK-FZ71', createdAt)
  db.prepare('INSERT INTO asset_versions (id,asset_id,version_number,hash,stored_path,created_at) VALUES (?,?,?,?,?,?)').run(versionId, assetId, 1, 'h', 'tasks/t/versions/v1.png', createdAt)
  db.prepare('INSERT INTO group_assets (group_id,asset_version_id,position) VALUES (?,?,?)').run(groupId, versionId, 0)
  // 同一任务同时存在于 tasks 与镜像表 tasks_legacy_status，正是 REPLACE 触发级联删除的场景
  db.prepare('INSERT INTO tasks (id,name,baseline_group_id,prompt_extra,status,created_at) VALUES (?,?,?,?,?,?)').run(taskId, '任务A', groupId, '', 'needs_review', createdAt)
  db.prepare('INSERT INTO tasks_legacy_status (id,name,baseline_group_id,prompt_extra,status,created_at) VALUES (?,?,?,?,?,?)').run(taskId, '任务A', groupId, '', 'needs_review', createdAt)
  db.prepare('INSERT INTO task_material_groups (task_id,material_group_id) VALUES (?,?)').run(taskId, groupId)
  db.prepare('INSERT INTO task_snapshots (id,task_id,prompt,prompt_version,manifest_json,created_at) VALUES (?,?,?,?,?,?)').run(snapshotId, taskId, 'prompt', '1', '{}', createdAt)
  db.prepare('INSERT INTO render_items (id,task_id,snapshot_id,baseline_asset_id,baseline_version_id,material_group_id,target_code,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(itemId, taskId, snapshotId, assetId, versionId, groupId, 'SJF001-HFK-FZ72', 'needs_review', createdAt)
  db.prepare('INSERT INTO render_versions (id,render_item_id,version_number,source_asset_version_id,material_group_id,output_path,status,created_at) VALUES (?,?,?,?,?,?,?,?)').run('rv-0001', itemId, 1, versionId, groupId, 'tasks/t/outputs/out.png', 'needs_review', createdAt)
  db.prepare('INSERT INTO exports (id,task_id,material_group_id,output_path,created_at) VALUES (?,?,?,?,?)').run('exp-0001', taskId, groupId, 'exports/out.zip', createdAt)
  db.close()
}

test('migrate 修复指向 tasks_legacy_status 的子表外键并保留渲染数据', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-sku-migrate-test-'))
  const dbPath = path.join(folder, 'broken.sqlite')
  try {
    createLegacyLinkedDb(dbPath)
    const wdb = new WorkbenchDatabase(dbPath)
    try {
      const fks = wdb.db.prepare('PRAGMA foreign_key_list(render_items)').all() as Array<{ from: string; table: string; on_delete: string }>
      assert.ok(fks.length > 0)
      const taskFk = fks.find((fk) => fk.from === 'task_id')
      assert.ok(taskFk, `render_items 应存在 task_id 外键: ${JSON.stringify(fks)}`)
      assert.equal(taskFk.table, 'tasks')
      assert.equal(taskFk.on_delete, 'CASCADE')
      const task = wdb.getTask('task-0001')
      assert.ok(task)
      assert.equal(task?.status, 'needs_review')
      assert.equal(wdb.listRenderItems('task-0001').length, 1)
      assert.equal(wdb.listRenderVersions('item-0001').length, 1)
      assert.equal(wdb.getLatestSnapshot('task-0001')?.id, 'snap-0001')
      assert.equal(wdb.listTaskMaterialGroups('task-0001').length, 1)
      const exportCount = (wdb.db.prepare('SELECT COUNT(*) AS c FROM exports').get() as { c: number }).c
      assert.equal(exportCount, 1)
    } finally {
      wdb.close()
    }
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})
