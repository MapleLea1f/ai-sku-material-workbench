import { app, BrowserWindow, ipcMain, dialog, shell, screen } from "electron";
import path from "node:path";
import { promises } from "node:fs";
import os from "node:os";
import AdmZip from "adm-zip";
import sharp from "sharp";
import { createServer } from "node:http";
import { createOpenAIOAuthRequest, DEFAULT_OPENAI_OAUTH_SCOPE, DEFAULT_OPENAI_OAUTH_ISSUER, DEFAULT_OPENAI_OAUTH_CLIENT_ID, exchangeOpenAIOAuthCode } from "@openai-oauth/core";
import { saveAuthTokens } from "@openai-oauth/local/auth-file";
import { startOpenAIOAuthServer } from "openai-oauth";
import Database from "better-sqlite3";
import { randomUUID, createHash } from "node:crypto";
import __cjs_mod__ from "node:module";
const __filename = import.meta.filename;
const __dirname = import.meta.dirname;
const require2 = __cjs_mod__.createRequire(import.meta.url);
const is = {
  dev: !app.isPackaged
};
({
  isWindows: process.platform === "win32",
  isMacOS: process.platform === "darwin",
  isLinux: process.platform === "linux"
});
const FIXED_MATERIAL_PROMPT = `你是一名严谨的产品材质替换助手。仅将产品指定材质区域的颜色和纹理替换为目标膜色参考图表达的材质效果。必须保持原图画幅、相机视角、构图、产品结构、背景、家具、文字、标签和 Logo 不变；不得新增、删除、变形任何产品部件或改变场景布局。`;
function composePrompt(extra) {
  const normalized = extra.trim();
  return normalized ? `${FIXED_MATERIAL_PROMPT}
补充要求：${normalized}` : FIXED_MATERIAL_PROMPT;
}
class ChatgptProxyManager {
  server = null;
  port;
  authFilePath;
  model;
  loginTask = null;
  loginAbortController = null;
  constructor(options) {
    this.port = options.port;
    this.authFilePath = options.authFilePath;
    this.model = options.model;
  }
  async ensureRunning() {
    if (this.server) return true;
    if (await this.portServesModels(this.port)) return true;
    if (!await this.isLoggedIn()) return false;
    try {
      const server = await startOpenAIOAuthServer({
        host: "127.0.0.1",
        port: this.port,
        authFilePath: this.authFilePath,
        models: [this.model]
      });
      this.server = server;
      return true;
    } catch {
      return this.portServesModels(this.port);
    }
  }
  async stop() {
    const server = this.server;
    this.server = null;
    if (server) await server.close().catch(() => void 0);
  }
  async login(timeoutMs = 3e5) {
    if (this.loginTask) return this.loginTask;
    this.loginTask = this.performLogin(timeoutMs);
    try {
      await this.loginTask;
    } finally {
      this.loginTask = null;
    }
  }
  async cancelLogin() {
    this.loginAbortController?.abort();
    const task = this.loginTask;
    if (task) await task.catch(() => void 0);
  }
  async logout() {
    await this.stop();
    await promises.rm(this.authFilePath, { force: true });
  }
  async getState() {
    const [proxyRunning, chatgptLoggedIn] = await Promise.all([
      this.portServesModels(this.port),
      this.isLoggedIn()
    ]);
    return { proxyRunning, chatgptLoggedIn, proxyPort: this.port };
  }
  async portServesModels(port) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: controller.signal });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }
  async isLoggedIn() {
    try {
      const raw = await promises.readFile(this.authFilePath, "utf8");
      const parsed = JSON.parse(raw);
      const tokens = parsed.tokens;
      if (typeof tokens?.access_token === "string" && tokens.access_token.length > 0) return true;
      const apiKey = parsed.OPENAI_API_KEY;
      if (typeof apiKey === "object" && apiKey !== null) {
        const value = apiKey.value;
        if (typeof value === "string" && value.length > 0) return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  async performLogin(timeoutMs) {
    await promises.mkdir(path.dirname(this.authFilePath), { recursive: true });
    const controller = new AbortController();
    this.loginAbortController = controller;
    const redirectUri = "http://localhost:1455/auth/callback";
    let expectedState = "";
    let callbackResolve = null;
    let callbackReject = null;
    const callback = new Promise((resolve, reject) => {
      callbackResolve = resolve;
      callbackReject = reject;
    });
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", redirectUri);
      if (url.pathname !== "/auth/callback") {
        response.writeHead(404);
        response.end("Not found");
        return;
      }
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (error || !code || state !== expectedState) {
        response.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        response.end("<h1>闂傚倸鍊搁崐鎼佸磹閹间礁纾圭€瑰嫭鍣磋ぐ鎺戠倞妞ゆ帊绀侀崜顓烆渻閵堝棗濮х紒鐘冲灴閻涱噣濮€閵堝棛鍘撻柡澶屽仦婢瑰棝宕濆鍡愪簻闁哄倸鐏濋顐ょ磼鏉堛劍宕岀€规洘甯掗～婵嬵敄閽樺澹曢梺鍛婄缚閸庢娊鎯岄幘缁樺€甸梻鍫熺⊕閹叉悂鏌ｉ鐔稿磳婵﹤顭峰畷濂告偄閸撲胶绠掗梻浣规偠閸婃牠銆冩繝鍥ц摕婵炴垯鍨归崡鎶芥煏婵炲灝鍔氭い顐簽缁辨捇宕掑姣欍垺绻涚拠褏鐣靛┑锛勬暬瀹曠喖顢涘杈╂澑闂備礁鐤囧銊х矆娴ｅ湱鐝?/h1><p>闂傚倸鍊搁崐鎼佸磹瀹勬噴褰掑炊瑜忛弳锕傛煕椤垵浜濋柛娆忕箻閺屸剝寰勭€ｎ亝顔呭┑鐐叉▕娴滄粌娲垮┑鐘灱濞夋盯鏁冮妶鍥С闁靛鏅滈埛鎴︽煕濠靛棗顏い顐畵閺屾稒鎯旈妸銈嗗枤闂佽鍨伴懟顖濈亙闂佸憡鍔忛弲娑㈠几閹达附鈷戦柛婵嗗閳ь剙缍婇、鏍р枎韫囷絿鍔烽梺鍝勮癁閳ь剟寮ㄦ禒瀣厽婵☆垰鎼弳閬嶆煕閵堝骸澧撮柡灞稿墲閹峰懘宕ㄦ繝鍌涚亷闂備礁鎼惌澶岀礊娴ｅ壊鍤曢柡澶嬪焾濞尖晛危鐏炲墽澧悮锔界節閻㈤潧啸妞わ絼绮欏畷婊冣攽閸モ晝褰鹃梺绯曞墲閻燂箓锝為弴銏＄厵闁诡垎鍛喖婵犳鍨遍幐鎶藉蓟閿濆鍋勯柛娑橈功閸戔€愁渻閵堝骸浜滅紒澶嬫尦閳ユ棃宕橀鍢壯囨煕閹扳晛濡兼い顒€鐗撳铏规兜閸涱喚褰ч梺鍦嚀濞诧附绌辨繝鍥ㄥ仺缂佸娉曢悿鈧俊鐐€栭崹鍏兼叏閵堝缍栫€广儱顦伴埛鎴︽⒒閸喓銆掔紒鐘靛仱閺屾盯濡搁妷锕佺缂備緡鍠栭敃顏堝极閸愵喖纾兼繛鎴炲笚鐎氬ジ姊洪懡銈呅㈡繛鑼█閸┾偓妞ゆ巻鍋撶痪缁㈠幗缁傛帡顢橀悢铏圭槇闂侀潧绻堥崹娲吹閳ь剙鈹戦埥鍡椾簼缂佸鎹囧畷姘跺箳閹惧墎鐦堝┑顔斤供閸撴繈骞楅弴銏♀拺闂傚牊渚楀褍鈹戦垾铏枠鐎规洏鍨介弻鍡楊吋閸″繑瀚奸梻鍌氬€搁悧濠囧礃閼姐倖顫曢柨鐔哄У閻撴洟鏌熼弶鑳闁瑰啿绻愰悾鐑芥偄閾忓湱锛濋梺绋挎湰閼归箖鍩€椤掑倸鍘存慨濠呮椤撳吋寰勬繝鍕垫Х闁诲骸绠嶉崕閬嵥囨导鏉戠；闁稿瞼鍋為悡銉╂煟閺傛寧鎯堢€涙繄绱撴担鍝勑ｉ柣妤佹礋濠€渚€姊虹紒妯忣亜螣婵犲洤纾块煫鍥ㄧ☉缁犳岸鏌ｉ弬鍨倯闁抽攱鍨块幃妤呭捶椤撶倫锝夋煏閸℃鏆ｉ柡宀嬬秮楠炴帡鎮欓悽鍨婵＄偑鍊戦崹鍝勎涢崘顔肩畺闁靛繈鍊曠粈鍌炴煠濞村娅呮鐐搭殜濮婄粯鎷呴搹鐟扮闂佹寧姘ㄩ埀顒侇問閸犳盯宕洪弽褜鍤楅柛鏇ㄥ灠缁€瀣亜閹烘垵鈧顢欓弴銏♀拺闁革富鍘剧敮娑㈡偨椤栨粌浠х紒顔剧帛缁绘繂顫濋鐘插箞闂備礁鐤囬～澶愬磿閾忣偆顩?/p>");
        callbackReject?.(new Error(error ? "OAuth authorization failed." : "OAuth callback was invalid."));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end("<h1>闂傚倸鍊搁崐鎼佸磹閹间礁纾圭€瑰嫭鍣磋ぐ鎺戠倞妞ゆ帊绀侀崜顓烆渻閵堝棗濮х紒鐘冲灴閻涱噣濮€閵堝棛鍘撻柡澶屽仦婢瑰棝宕濆鍡愪簻闁哄倸鐏濋顐ょ磼鏉堛劍宕岀€规洘甯掗～婵嬵敄閽樺澹曢梺鍛婄缚閸庢娊鎯岄幘缁樺€甸梻鍫熺⊕閹叉悂鏌ｉ鐔稿暗闁瑰弶鎮傞幃褔宕煎┑鍫剬闁诲氦顫夐幐椋庢濮樿泛绠栨俊銈呮噺閺呮煡骞栫划鐟板⒉闁诲繐鐗忕槐鎾存媴閸濆嫅锝囩磼鐎ｎ偄娴┑锛勬暬瀹曠喖顢涘槌栧敽闂備胶纭堕崜婵嬪Φ閻愬鐝堕柡鍥╁枍缁?/h1><p>闂傚倸鍊搁崐鎼佸磹閹间礁纾瑰瀣捣閻棗銆掑锝呬壕濡ょ姷鍋涢ˇ鐢稿极閹剧粯鍋愰柛鎰紦閻㈢粯淇婇悙顏勨偓鏍偋濠婂牆纾绘繛鎴欏灩閸ㄥ倿鏌涚仦鍓р棨濞存粍绮撻弻鈥愁吋閸愩劌顬嬮梺闈涙鐢濡甸崟顖氱厸闁稿本绮屽銊╂⒑閸濆嫮鐏遍柛鐘崇墵楠炲啫顭ㄩ崘鐐缓闂佺硶鍓濋…鍥汲閵壯呯＝闁稿本鐟ㄩ澶愭煕鐎ｎ偅宕岄柡灞剧☉閻ｆ繈鍩€椤掑嫬纾婚柣鎰劋閸嬪倹绻涢崱妯诲鞍闁绘挻鐟﹂妵鍕冀閵娧€濮囩紓浣瑰劶鐏忔瑩骞冮纰辨僵闁煎摜顣介幏娲⒑閸︻収鐒炬繛瀵稿厴閸╁﹪寮撮悢绋垮伎婵犵數濮撮崐鑽ょ矓閻戞﹩娈介柣鎰皺婢э箑鈹戦埄鍐╁€愬┑锛勫厴婵偓闁斥晛鍟鎴︽⒒閸屾瑧顦﹂柟娴嬧偓瓒佹椽鏁冮崒姘憋紱闂侀€炲苯澧撮柡灞剧〒閳ь剨缍嗛崑鍛焊椤撱垺鎳氶柡宥庡幗閻撴洘绻涢幋婵嗚埞闁哄绋戦湁闁绘ê鍟垮ù顔芥叏婵犲啯銇濇俊顐㈠暙閳藉娼忛妸鎰╁灲濮婃椽宕崟顒€娅ら梺鐑╂櫓閸ㄥ爼鐛崱娆庢勃閺夌偞瀵уΛ鍐ㄧ暦閵娾晩鏁婇柟顖嗗啯杈堟繝鐢靛Х閺佸憡绻涢埀顒佺箾娴ｅ啿鍚樺☉妯锋瀻闁规儳鍟块幆鐐烘⒑闁偛鑻晶鎾煛瀹€瀣ɑ闁诡垱妫冩慨鈧柕蹇婃櫆濞堝綊姊绘担钘夊惞闁哥喎娼″鎻掆槈閵忊晜鏅梺鎸庣箓椤︻垶鏌嬮崶顒佺厸闁搞儮鏅涙禒褔鏌涘Ο缁樺€愭慨濠呮缁瑩骞愭惔銏″缂傚倷绀侀鍡涘箲閸パ呮殾闁挎繂顦獮銏′繆閻愮數甯涢柡鍌楀亾闂傚倷鑳剁划顖炲礉閺嶎兙浜归柛鎰典簽濡垳鎲搁弮鍫濊摕闁挎繂鎲橀弮鈧粭鐔煎炊閵娧勬緬濠德板€楁慨鐑藉磻濞戞娑樷攽閸♀晛娈ㄥ銈嗘磵閸嬫挾鈧娲滈崢褔鍩為幋锕€閱囬柕蹇ョ磿缁夘噣姊婚崒姘偓鐑芥嚄閸洍鈧箓宕奸妷銉ョ彉濡炪倖甯掗崐濠氭儗濞嗘挻鐓欓柣鎴灻悘宥夋煛鐎ｎ偅顥堥柡灞炬礉缁犳稓鈧綆浜栭崑鎾诲冀椤撶偟鍘?/p>");
      callbackResolve?.(code);
    });
    const closeServer = async () => {
      if (!server.listening) return;
      await new Promise((resolve) => server.close(() => resolve()));
    };
    const abortPromise = new Promise((_, reject) => {
      if (controller.signal.aborted) reject(new Error("ChatGPT login cancelled."));
      else controller.signal.addEventListener("abort", () => reject(new Error("ChatGPT login cancelled.")), { once: true });
    });
    const timeout = new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("ChatGPT login timed out; please try again.")), timeoutMs);
      timer.unref();
    });
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(1455, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      const request = await createOpenAIOAuthRequest({
        clientId: DEFAULT_OPENAI_OAUTH_CLIENT_ID,
        issuer: DEFAULT_OPENAI_OAUTH_ISSUER,
        redirectUri,
        scope: DEFAULT_OPENAI_OAUTH_SCOPE,
        idTokenAddOrganizations: true,
        simplifiedFlow: true
      });
      expectedState = request.state;
      const authorizationUrl = new URL(request.authorizationUrl);
      authorizationUrl.searchParams.set("originator", "codex_cli_rs");
      const { shell: shell2 } = await import("electron");
      await shell2.openExternal(authorizationUrl.toString());
      const code = await Promise.race([callback, timeout, abortPromise]);
      const token = await exchangeOpenAIOAuthCode({
        code,
        clientId: DEFAULT_OPENAI_OAUTH_CLIENT_ID,
        issuer: DEFAULT_OPENAI_OAUTH_ISSUER,
        redirectUri,
        codeVerifier: request.codeVerifier,
        signal: controller.signal
      });
      await saveAuthTokens({ token, authFilePath: this.authFilePath });
    } catch (error) {
      if (controller.signal.aborted) throw new Error("ChatGPT login cancelled.");
      if (error instanceof Error && /EADDRINUSE|address already in use/i.test(error.message)) throw new Error("OAuth callback port 1455 is already in use.");
      throw error instanceof Error ? error : new Error("ChatGPT login failed; please try again.");
    } finally {
      controller.abort();
      this.loginAbortController = null;
      await closeServer();
    }
  }
}
const now = () => (/* @__PURE__ */ new Date()).toISOString();
class WorkbenchDatabase {
  db;
  constructor(databasePath) {
    this.db = new Database(databasePath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }
  migrate() {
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
        created_at TEXT NOT NULL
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
        status TEXT NOT NULL CHECK(status IN ('draft','queued','processing','completed','failed')),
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
    `);
    const columns = this.db.prepare("PRAGMA table_info(render_versions)").all();
    if (!columns.some((column) => column.name === "final_output_path")) {
      this.db.exec("ALTER TABLE render_versions ADD COLUMN final_output_path TEXT");
    }
    if (!columns.some((column) => column.name === "usage_json")) {
      this.db.exec("ALTER TABLE render_versions ADD COLUMN usage_json TEXT");
    }
  }
  close() {
    this.db.close();
  }
  getSetting(key) {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return row?.value ?? null;
  }
  setSetting(key, value) {
    this.db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
  }
  insertAsset(asset) {
    const transaction = this.db.transaction(() => {
      this.db.prepare(`INSERT INTO assets(id,name,kind,stored_path,source_path,hash,width,height,candidate_code,created_at)
        VALUES (@id,@name,@kind,@storedPath,@sourcePath,@hash,@width,@height,@candidateCode,@createdAt)`).run(asset);
      this.db.prepare(`INSERT INTO asset_versions(id,asset_id,version_number,hash,stored_path,created_at)
        VALUES (@versionId,@id,1,@hash,@storedPath,@createdAt)`).run(asset);
    });
    transaction();
  }
  createGroup(type, name, code, versionIds) {
    const id = randomUUID();
    const createdAt = now();
    const transaction = this.db.transaction(() => {
      this.db.prepare("INSERT INTO asset_groups(id,type,name,code,created_at) VALUES (?,?,?,?,?)").run(id, type, name, code, createdAt);
      const insert = this.db.prepare("INSERT INTO group_assets(group_id,asset_version_id,position) VALUES (?,?,?)");
      versionIds.forEach((versionId, position) => insert.run(id, versionId, position));
    });
    transaction();
    return id;
  }
  listGroups(type) {
    return this.db.prepare(`SELECT g.id,g.type,g.name,g.code,g.created_at as createdAt,
      COUNT(ga.asset_version_id) as assetCount,
      (SELECT a.id FROM group_assets cga JOIN asset_versions av ON av.id = cga.asset_version_id JOIN assets a ON a.id = av.asset_id WHERE cga.group_id = g.id ORDER BY cga.position LIMIT 1) as coverAssetId
      FROM asset_groups g LEFT JOIN group_assets ga ON ga.group_id = g.id
      WHERE g.type = ? GROUP BY g.id ORDER BY g.created_at DESC`).all(type);
  }
  getGroup(groupId) {
    return this.db.prepare(`SELECT g.id,g.type,g.name,g.code,g.created_at as createdAt,
      COUNT(ga.asset_version_id) as assetCount,
      (SELECT a.id FROM group_assets cga JOIN asset_versions av ON av.id = cga.asset_version_id JOIN assets a ON a.id = av.asset_id WHERE cga.group_id = g.id ORDER BY cga.position LIMIT 1) as coverAssetId
      FROM asset_groups g LEFT JOIN group_assets ga ON ga.group_id = g.id WHERE g.id = ? GROUP BY g.id`).get(groupId) ?? null;
  }
  updateGroup(groupId, patch) {
    const group = this.getGroup(groupId);
    if (!group) throw new Error("素材组不存在");
    this.db.prepare("UPDATE asset_groups SET name = ?, code = ? WHERE id = ?").run(patch.name ?? group.name, patch.code ?? group.code, groupId);
  }
  listGroupAssets(groupId) {
    return this.db.prepare(`SELECT a.id,av.id as versionId,a.name,a.kind,a.stored_path as storedPath,a.source_path as sourcePath,
      av.hash,a.width,a.height,a.candidate_code as candidateCode,a.created_at as createdAt
      FROM group_assets ga JOIN asset_versions av ON av.id = ga.asset_version_id JOIN assets a ON a.id = av.asset_id
      WHERE ga.group_id = ? ORDER BY ga.position`).all(groupId);
  }
  getAsset(assetId) {
    return this.db.prepare(`SELECT a.id,av.id as versionId,a.name,a.kind,a.stored_path as storedPath,a.source_path as sourcePath,
      av.hash,a.width,a.height,a.candidate_code as candidateCode,a.created_at as createdAt
      FROM assets a JOIN asset_versions av ON av.asset_id = a.id WHERE a.id = ? AND av.version_number = 1`).get(assetId) ?? null;
  }
  findAssetByHash(kind, hash) {
    return this.db.prepare(`SELECT a.id,av.id as versionId,a.name,a.kind,a.stored_path as storedPath,a.source_path as sourcePath,
      av.hash,a.width,a.height,a.candidate_code as candidateCode,a.created_at as createdAt
      FROM assets a JOIN asset_versions av ON av.asset_id = a.id
      WHERE a.kind = ? AND av.hash = ? ORDER BY av.version_number DESC LIMIT 1`).get(kind, hash) ?? null;
  }
  getGroupByName(type, name) {
    return this.db.prepare(`SELECT g.id,g.type,g.name,g.code,g.created_at as createdAt,COUNT(ga.asset_version_id) as assetCount,
      (SELECT a.id FROM group_assets cga JOIN asset_versions av ON av.id = cga.asset_version_id JOIN assets a ON a.id = av.asset_id WHERE cga.group_id = g.id ORDER BY cga.position LIMIT 1) as coverAssetId
      FROM asset_groups g LEFT JOIN group_assets ga ON ga.group_id = g.id
      WHERE g.type = ? AND g.name = ? GROUP BY g.id ORDER BY g.created_at DESC LIMIT 1`).get(type, name) ?? null;
  }
  getGroupVersionIds(groupId) {
    return this.db.prepare("SELECT asset_version_id as versionId FROM group_assets WHERE group_id = ? ORDER BY position").all(groupId).map((row) => row.versionId);
  }
  appendAssetsToGroup(groupId, versionIds) {
    if (!versionIds.length) return;
    const start = this.db.prepare("SELECT COALESCE(MAX(position), -1) as position FROM group_assets WHERE group_id = ?").get(groupId).position + 1;
    const insert = this.db.prepare("INSERT OR IGNORE INTO group_assets(group_id,asset_version_id,position) VALUES (?,?,?)");
    const transaction = this.db.transaction(() => versionIds.forEach((versionId, index) => insert.run(groupId, versionId, start + index)));
    transaction();
  }
  removeAssetFromGroup(groupId, versionId) {
    this.db.prepare("DELETE FROM group_assets WHERE group_id = ? AND asset_version_id = ?").run(groupId, versionId);
  }
  isAssetGrouped(versionId, type) {
    return Boolean(this.db.prepare(`SELECT 1 FROM group_assets ga JOIN asset_groups g ON g.id = ga.group_id WHERE ga.asset_version_id = ? AND g.type = ? LIMIT 1`).get(versionId, type));
  }
  isGroupReferenced(groupId) {
    return Boolean(this.db.prepare(`SELECT 1 FROM tasks WHERE baseline_group_id = ?
      UNION ALL SELECT 1 FROM task_material_groups WHERE material_group_id = ?
      UNION ALL SELECT 1 FROM render_items WHERE material_group_id = ? LIMIT 1`).get(groupId, groupId, groupId));
  }
  removeGroup(groupId) {
    const transaction = this.db.transaction(() => {
      this.db.prepare("DELETE FROM group_assets WHERE group_id = ?").run(groupId);
      this.db.prepare("DELETE FROM asset_groups WHERE id = ?").run(groupId);
    });
    transaction();
  }
  isAssetVersionGrouped(versionId) {
    return Boolean(this.db.prepare("SELECT 1 FROM group_assets WHERE asset_version_id = ? LIMIT 1").get(versionId));
  }
  isAssetReferenced(assetId) {
    return Boolean(this.db.prepare(`SELECT 1 FROM render_items WHERE baseline_asset_id = ? LIMIT 1`).get(assetId));
  }
  removeAsset(assetId) {
    const transaction = this.db.transaction(() => {
      this.db.prepare("DELETE FROM asset_versions WHERE asset_id = ?").run(assetId);
      this.db.prepare("DELETE FROM assets WHERE id = ?").run(assetId);
    });
    transaction();
  }
  countAssets() {
    return this.db.prepare("SELECT COUNT(*) as total FROM assets").get().total;
  }
  createTask(input) {
    const createdAt = now();
    const transaction = this.db.transaction(() => {
      this.db.prepare("INSERT INTO tasks(id,name,baseline_group_id,prompt_extra,status,created_at) VALUES (?,?,?,?,?,?)").run(input.id, input.name, input.baselineGroupId, input.promptExtra, "draft", createdAt);
      const link = this.db.prepare("INSERT INTO task_material_groups(task_id,material_group_id) VALUES (?,?)");
      input.materialGroupIds.forEach((materialGroupId) => link.run(input.id, materialGroupId));
    });
    transaction();
  }
  getTask(taskId) {
    return this.db.prepare(`SELECT id,name,baseline_group_id as baselineGroupId,prompt_extra as promptExtra,status,created_at as createdAt FROM tasks WHERE id = ?`).get(taskId) ?? null;
  }
  listTasks() {
    return this.db.prepare(`SELECT id,name,baseline_group_id as baselineGroupId,prompt_extra as promptExtra,status,created_at as createdAt FROM tasks ORDER BY created_at DESC`).all();
  }
  listTaskMaterialGroups(taskId) {
    return this.db.prepare(`SELECT g.id,g.type,g.name,g.code,g.created_at as createdAt,COUNT(ga.asset_version_id) as assetCount,
      (SELECT a.id FROM group_assets cga JOIN asset_versions av ON av.id=cga.asset_version_id JOIN assets a ON a.id=av.asset_id WHERE cga.group_id=g.id ORDER BY cga.position LIMIT 1) as coverAssetId
      FROM task_material_groups tm JOIN asset_groups g ON g.id=tm.material_group_id LEFT JOIN group_assets ga ON ga.group_id=g.id
      WHERE tm.task_id = ? GROUP BY g.id`).all(taskId);
  }
  createSnapshot(id, taskId, prompt, manifest) {
    this.db.prepare(`INSERT INTO task_snapshots(id,task_id,prompt,prompt_version,manifest_json,created_at) VALUES (?,?,?,?,?,?)`).run(id, taskId, prompt, "v1", JSON.stringify(manifest), now());
  }
  getLatestSnapshot(taskId) {
    const row = this.db.prepare(`SELECT id,task_id as taskId,prompt,prompt_version as promptVersion,manifest_json as manifestJson,created_at as createdAt
      FROM task_snapshots WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`).get(taskId);
    return row ? { ...row, manifest: JSON.parse(row.manifestJson) } : null;
  }
  insertRenderItem(record) {
    this.db.prepare(`INSERT INTO render_items(id,task_id,snapshot_id,baseline_asset_id,baseline_version_id,material_group_id,target_code,status,created_at)
      VALUES (@id,@taskId,@snapshotId,@baselineAssetId,@baselineVersionId,@materialGroupId,@targetCode,@status,@createdAt)`).run(record);
  }
  insertRenderVersion(record) {
    this.db.prepare(`INSERT INTO render_versions(id,render_item_id,version_number,source_asset_version_id,material_group_id,output_path,status,precheck_json,usage_json,created_at)
      VALUES (@id,@renderItemId,@versionNumber,@sourceAssetVersionId,@materialGroupId,@outputPath,@status,@precheckJson,@usageJson,@createdAt)`).run(record);
  }
  setTaskStatus(taskId, status) {
    this.db.prepare("UPDATE tasks SET status = ? WHERE id = ?").run(status, taskId);
  }
  setRenderItemStatus(itemId, status) {
    this.db.prepare("UPDATE render_items SET status = ? WHERE id = ?").run(status, itemId);
  }
  updateRenderVersion(id, patch) {
    const current = this.getRenderVersion(id);
    if (!current) throw new Error("生成版本不存在");
    this.db.prepare("UPDATE render_versions SET output_path = ?, final_output_path = ?, status = ?, precheck_json = ?, usage_json = ? WHERE id = ?").run(
      patch.outputPath ?? current.outputPath,
      patch.finalOutputPath === void 0 ? current.finalOutputPath : patch.finalOutputPath,
      patch.status ?? current.status,
      patch.precheck === void 0 ? current.precheckJson : JSON.stringify(patch.precheck),
      patch.usage === void 0 ? current.usageJson : JSON.stringify(patch.usage),
      id
    );
  }
  getRenderVersion(id) {
    return this.db.prepare(`SELECT id,render_item_id as renderItemId,version_number as versionNumber,source_asset_version_id as sourceAssetVersionId,
      material_group_id as materialGroupId,output_path as outputPath,final_output_path as finalOutputPath,status,precheck_json as precheckJson,usage_json as usageJson,created_at as createdAt FROM render_versions WHERE id = ?`).get(id) ?? null;
  }
  getRenderItem(id) {
    return this.db.prepare(`SELECT id,task_id as taskId,snapshot_id as snapshotId,baseline_asset_id as baselineAssetId,baseline_version_id as baselineVersionId,
      material_group_id as materialGroupId,target_code as targetCode,status,created_at as createdAt FROM render_items WHERE id = ?`).get(id) ?? null;
  }
  getRenderVersionInput(versionId) {
    const version = this.getRenderVersion(versionId);
    if (!version) return null;
    const item = this.getRenderItem(version.renderItemId);
    if (!item) return null;
    const source = this.getAsset(item.baselineAssetId);
    const materials = this.listGroupAssets(item.materialGroupId);
    const snapshot = this.db.prepare("SELECT prompt FROM task_snapshots WHERE id = ?").get(item.snapshotId);
    return source && snapshot ? { version, item, source, materials, prompt: snapshot.prompt } : null;
  }
  listQueuedVersions() {
    return this.db.prepare(`SELECT id FROM render_versions WHERE status IN ('queued','processing') ORDER BY created_at`).all().map((row) => row.id);
  }
  nextRenderVersion(itemId) {
    const row = this.db.prepare("SELECT COALESCE(MAX(version_number),0) as versionNumber FROM render_versions WHERE render_item_id = ?").get(itemId);
    return row.versionNumber + 1;
  }
  latestVersionForItem(itemId) {
    return this.db.prepare(`SELECT id,render_item_id as renderItemId,version_number as versionNumber,source_asset_version_id as sourceAssetVersionId,
      material_group_id as materialGroupId,output_path as outputPath,final_output_path as finalOutputPath,status,precheck_json as precheckJson,usage_json as usageJson,created_at as createdAt
      FROM render_versions WHERE render_item_id = ? ORDER BY version_number DESC LIMIT 1`).get(itemId) ?? null;
  }
  listRenderItems(taskId) {
    return this.db.prepare(`SELECT id,task_id as taskId,snapshot_id as snapshotId,baseline_asset_id as baselineAssetId,baseline_version_id as baselineVersionId,
      material_group_id as materialGroupId,target_code as targetCode,status,created_at as createdAt FROM render_items WHERE task_id = ? ORDER BY created_at`).all(taskId);
  }
  listRenderVersions(itemId) {
    return this.db.prepare(`SELECT id,render_item_id as renderItemId,version_number as versionNumber,source_asset_version_id as sourceAssetVersionId,
      material_group_id as materialGroupId,output_path as outputPath,final_output_path as finalOutputPath,status,precheck_json as precheckJson,created_at as createdAt
      FROM render_versions WHERE render_item_id = ? ORDER BY version_number DESC`).all(itemId);
  }
  taskStats(taskId) {
    return this.db.prepare(`SELECT COUNT(*) as renderCount,
      SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as approvedCount,
      SUM(CASE WHEN status = 'needs_review' THEN 1 ELSE 0 END) as reviewCount FROM render_items WHERE task_id = ?`).get(taskId);
  }
  setApproved(versionId, finalOutputPath) {
    const version = this.getRenderVersion(versionId);
    if (!version) throw new Error("生成版本不存在");
    const item = this.getRenderItem(version.renderItemId);
    if (!item) throw new Error("渲染项不存在");
    const transaction = this.db.transaction(() => {
      this.updateRenderVersion(versionId, { status: "approved", finalOutputPath });
      this.setRenderItemStatus(item.id, "approved");
      this.refreshTaskStatus(item.taskId);
    });
    transaction();
  }
  refreshTaskStatus(taskId) {
    const rows = this.listRenderItems(taskId);
    if (!rows.length) return;
    const statuses = rows.map((row) => row.status);
    const status = statuses.some((value) => value === "processing" || value === "queued") ? "processing" : statuses.some((value) => value === "failed") ? "failed" : "completed";
    this.setTaskStatus(taskId, status);
  }
  approvedVersionsByMaterial(taskId, materialGroupId) {
    return this.db.prepare(`SELECT rv.id,rv.render_item_id as renderItemId,rv.version_number as versionNumber,rv.source_asset_version_id as sourceAssetVersionId,
      rv.material_group_id as materialGroupId,COALESCE(rv.final_output_path,rv.output_path) as outputPath,rv.final_output_path as finalOutputPath,rv.status,rv.precheck_json as precheckJson,rv.created_at as createdAt,a.name as sourceName
      FROM render_items ri JOIN render_versions rv ON rv.render_item_id = ri.id JOIN assets a ON a.id = ri.baseline_asset_id
      WHERE ri.task_id = ? AND ri.material_group_id = ? AND rv.status = 'approved'
      AND rv.version_number = (SELECT MAX(v2.version_number) FROM render_versions v2 WHERE v2.render_item_id = ri.id AND v2.status = 'approved')`).all(taskId, materialGroupId);
  }
  listManagedOutputs(versionIds) {
    const uniqueIds = versionIds ? [...new Set(versionIds)] : [];
    if (uniqueIds.length > 900) throw new Error("一次最多导出 900 个输出文件");
    const filter = uniqueIds.length ? `AND rv.id IN (${uniqueIds.map(() => "?").join(",")})` : "";
    return this.db.prepare(`SELECT rv.id as versionId,ri.task_id as taskId,t.name as taskName,
      COALESCE(g.code,g.name) as targetCode,g.name as targetName,a.name as baselineName,
      COALESCE(rv.final_output_path,rv.output_path) as filePath,rv.created_at as createdAt
      FROM render_versions rv
      JOIN render_items ri ON ri.id = rv.render_item_id
      JOIN tasks t ON t.id = ri.task_id
      JOIN asset_groups g ON g.id = ri.material_group_id
      JOIN assets a ON a.id = ri.baseline_asset_id
      WHERE rv.status = 'approved' AND COALESCE(rv.final_output_path,rv.output_path) IS NOT NULL
      AND rv.version_number = (SELECT MAX(v2.version_number) FROM render_versions v2 WHERE v2.render_item_id = rv.render_item_id AND v2.status = 'approved')
      ${filter}
      ORDER BY rv.created_at DESC`).all(...uniqueIds);
  }
  insertExport(id, taskId, materialGroupId, outputPath) {
    this.db.prepare("INSERT INTO exports(id,task_id,material_group_id,output_path,created_at) VALUES (?,?,?,?,?)").run(id, taskId, materialGroupId, outputPath, now());
  }
}
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 15e4;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
class OpenAiImagesEditsProvider {
  jobs = /* @__PURE__ */ new Map();
  settings;
  constructor(settings) {
    this.settings = settings;
  }
  supportsImageEdit() {
    return this.settings.endpointProtocol === "edits";
  }
  async submit(request) {
    const externalId = `images-${randomUUID()}`;
    this.jobs.set(externalId, { status: { state: "queued" }, request });
    void this.process(externalId);
    return { externalId };
  }
  async getStatus(externalId) {
    const job = this.jobs.get(externalId);
    return job?.status ?? { state: "failed", error: "图像服务任务状态已丢失，请从该渲染项创建重跑版本。" };
  }
  async cancel(externalId) {
    const job = this.jobs.get(externalId);
    if (job && ["queued", "processing"].includes(job.status.state)) job.status = { state: "cancelled" };
  }
  async process(externalId) {
    const job = this.jobs.get(externalId);
    if (!job) return;
    try {
      job.status = { state: "processing" };
      const result = await this.requestImage(job.request);
      if (job.status.state === "cancelled") return;
      await promises.mkdir(path.dirname(job.request.outputPath), { recursive: true });
      const temporaryPath = `${job.request.outputPath}.part`;
      await promises.writeFile(temporaryPath, result.image);
      await promises.rename(temporaryPath, job.request.outputPath);
      job.status = { state: "completed", outputPath: job.request.outputPath, usage: result.usage };
    } catch (error) {
      if (job.status.state === "cancelled") return;
      job.status = { state: "failed", error: readableError(error) };
    }
  }
  async requestImage(request) {
    let lastError = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const { headers, body } = await buildRequest(this.settings, request);
        const response = await fetch(this.settings.endpointUrl, { method: "POST", headers, body, signal: controller.signal });
        const payloadText = await response.text();
        if (!response.ok) {
          lastError = new Error(`图像服务返回 HTTP ${response.status}：${compactMessage(payloadText)}`);
          if (isRetryableStatus(response.status) && attempt < MAX_ATTEMPTS - 1) {
            await delay$2(retryDelay(response, attempt));
            continue;
          }
          throw lastError;
        }
        let payload;
        try {
          payload = JSON.parse(payloadText);
        } catch {
          throw new Error("图像服务返回的不是可识别的 JSON 图片结果。");
        }
        const result = payload.data?.[0];
        const usage = parseUsage(payload.usage, this.settings.model, this.settings.pricePerImageUsd);
        if (result?.b64_json) return { image: decodeImage(result.b64_json), usage };
        if (result?.url) return { image: await downloadResult(result.url, controller.signal), usage };
        lastError = new Error(extractUpstreamError(payload) ?? "图像服务未返回图片数据。请确认接口地址与模型支持图片生成/编辑。");
        if (attempt < MAX_ATTEMPTS - 1) {
          await delay$2(2e3 * (attempt + 1));
          continue;
        }
        throw lastError;
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          lastError = new Error("图像服务响应超时（2.5 分钟），该渲染项已标记为失败。");
          if (attempt < MAX_ATTEMPTS - 1) {
            await delay$2(1e3);
            continue;
          }
          throw lastError;
        }
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    }
    throw lastError ?? new Error("图像服务在重试后仍未返回图片。");
  }
}
async function buildRequest(settings, request) {
  const headers = {};
  if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
  if (settings.endpointProtocol === "generations") {
    headers["Content-Type"] = "application/json";
    const payload = {
      model: settings.model,
      prompt: request.prompt,
      n: 1,
      size: "1024x1024",
      response_format: "b64_json"
    };
    return { headers, body: JSON.stringify(payload) };
  }
  if (settings.endpointProtocol !== "edits") {
    throw new Error("无法识别的图像接口地址，请使用以 /v1/images/edits 或 /v1/images/generations 结尾的完整地址。");
  }
  const form = new FormData();
  form.set("model", settings.model);
  form.set("prompt", `第一张输入图是基准标准图，后续输入图是目标膜色参考图。${request.prompt}`);
  form.set("response_format", "b64_json");
  form.set("size", "auto");
  if (settings.mode === "apikey") {
    form.set("output_format", "png");
    form.set("quality", "high");
  }
  for (const filePath of [request.sourceImagePath, ...request.materialReferencePaths]) {
    const bytes = await promises.readFile(filePath);
    form.append("image[]", new Blob([bytes], { type: await detectImageMime(filePath) }), path.basename(filePath));
  }
  return { headers, body: form };
}
function parseUsage(value, model, pricePerImageUsd) {
  const inputTokens = numberValue(value, ["input_tokens", "prompt_tokens", "inputTokens"]);
  const outputTokens = numberValue(value, ["output_tokens", "completion_tokens", "outputTokens"]);
  const totalTokens = numberValue(value, ["total_tokens", "totalTokens"]) ?? (inputTokens !== void 0 && outputTokens !== void 0 ? inputTokens + outputTokens : void 0);
  const reportedCost = numberValue(value, ["cost_usd", "costUsd", "cost"]);
  return { provider: "openai-compatible", model, inputTokens, outputTokens, totalTokens, raw: value, ...reportedCost !== void 0 ? { costUsd: reportedCost, costKind: "actual" } : pricePerImageUsd !== null ? { costUsd: pricePerImageUsd, costKind: "estimated" } : {} };
}
function numberValue(value, keys) {
  if (!value) return void 0;
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
  }
  return void 0;
}
async function downloadResult(url, signal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`无法下载图像服务结果（HTTP ${response.status}）。`);
  return Buffer.from(await response.arrayBuffer());
}
async function detectImageMime(filePath) {
  const handle = await promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead);
    if (head.length >= 8 && head.subarray(0, 8).equals(PNG_MAGIC)) return "image/png";
    if (head.length >= 3 && head[0] === 255 && head[1] === 216 && head[2] === 255) return "image/jpeg";
    if (head.length >= 12 && head.subarray(0, 4).toString("ascii") === "RIFF" && head.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
    if (head.length >= 4 && head.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
    if (head.length >= 2 && head[0] === 66 && head[1] === 77) return "image/bmp";
    if (head.length >= 4 && (head.subarray(0, 4).toString("latin1") === "II*\0" || head.subarray(0, 4).toString("latin1") === "MM\0*")) return "image/tiff";
    return extensionMime(filePath);
  } finally {
    await handle.close();
  }
}
function extensionMime(filePath) {
  switch (path.extname(filePath).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
    case ".jpe":
    case ".jfif":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    case ".tif":
    case ".tiff":
      return "image/tiff";
    default:
      return "application/octet-stream";
  }
}
function decodeImage(value) {
  const output = Buffer.from(value.startsWith("data:") ? value.slice(value.indexOf(",") + 1) : value, "base64");
  if (output.length < 64) throw new Error("图像服务返回的图片数据无效。");
  return output;
}
function compactMessage(value) {
  return value.replace(/\s+/g, " ").trim().slice(0, 360) || "未提供错误详情。";
}
function extractUpstreamError(payload) {
  const message = payload.error?.message;
  if (typeof message === "string" && message.length > 0) return `图像服务返回异常：${message}`;
  return null;
}
function isRetryableStatus(status) {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}
function retryDelay(response, attempt) {
  const retryAfter = Number(response.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1e3, 15e3);
  return 1e3 * (attempt + 1);
}
function readableError(error) {
  if (error instanceof Error && error.name === "AbortError") return "图像服务响应超时（2.5 分钟），该渲染项已标记为失败。";
  return error instanceof Error ? error.message : "图像服务生成失败。";
}
const delay$2 = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const DEFAULT_API_KEY_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_API_KEY_IMAGE_MODEL = "gpt-image-1";
const DEFAULT_CHATGPT_PROXY_PORT = 10531;
const DEFAULT_CHATGPT_IMAGE_MODEL = "gpt-image-2";
const DEFAULT_IMAGE_EDIT_PATH = "/images/edits";
function chatgptProxyBaseUrl(port) {
  return `http://127.0.0.1:${port}/v1`;
}
function detectEndpointProtocol(url) {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith("/images/edits")) return "edits";
    if (pathname.endsWith("/images/generations")) return "generations";
    return "unknown";
  } catch {
    return "unknown";
  }
}
class ProviderConfigStore {
  resolveConfigPath;
  resolveAuthFilePath;
  encryptValue;
  decryptValue;
  constructor(deps = {}) {
    this.resolveConfigPath = deps.configPath ?? (async () => path.join((await loadElectron()).app.getPath("userData"), "image-provider.json"));
    this.resolveAuthFilePath = deps.authFilePath ?? (async () => path.join((await loadElectron()).app.getPath("userData"), "chatgpt-auth.json"));
    this.encryptValue = deps.encrypt ?? encryptWithSafeStorage;
    this.decryptValue = deps.decrypt ?? decryptWithSafeStorage;
  }
  async chatgptAuthFilePath() {
    return this.resolveAuthFilePath();
  }
  async getStatus() {
    const config = await this.read();
    const mode = normalizeMode(config.mode);
    if (mode === "apikey") {
      const endpointUrl = config.endpointUrl ?? migrateLegacyBaseUrl(config.baseUrl) ?? `${DEFAULT_API_KEY_BASE_URL}${DEFAULT_IMAGE_EDIT_PATH}`;
      return {
        mode,
        configured: Boolean(await this.decryptValue(config.encryptedApiKey ?? "")),
        endpointUrl,
        endpointProtocol: detectEndpointProtocol(endpointUrl),
        endpointVerified: config.endpointVerified ?? false,
        model: config.model ?? DEFAULT_API_KEY_IMAGE_MODEL,
        chatgptLoggedIn: false,
        proxyRunning: false,
        proxyPort: null,
        pricePerImageUsd: config.pricePerImageUsd ?? null
      };
    }
    if (mode === "chatgpt") {
      const proxyPort = config.chatgptProxyPort ?? DEFAULT_CHATGPT_PROXY_PORT;
      const endpointUrl = `${chatgptProxyBaseUrl(proxyPort)}${DEFAULT_IMAGE_EDIT_PATH}`;
      return {
        mode,
        configured: true,
        endpointUrl,
        endpointProtocol: "edits",
        endpointVerified: false,
        model: config.model ?? DEFAULT_CHATGPT_IMAGE_MODEL,
        chatgptLoggedIn: false,
        proxyRunning: false,
        proxyPort,
        pricePerImageUsd: config.pricePerImageUsd ?? null
      };
    }
    return {
      mode: "simulated",
      configured: true,
      endpointUrl: null,
      endpointProtocol: null,
      endpointVerified: false,
      model: null,
      chatgptLoggedIn: false,
      proxyRunning: false,
      proxyPort: null,
      pricePerImageUsd: null
    };
  }
  async getActiveImageProviderSettings() {
    const config = await this.read();
    const mode = normalizeMode(config.mode);
    if (mode === "apikey") {
      const apiKey = await this.decryptValue(config.encryptedApiKey ?? "");
      if (!apiKey) return null;
      const endpointUrl = config.endpointUrl ?? migrateLegacyBaseUrl(config.baseUrl) ?? `${DEFAULT_API_KEY_BASE_URL}${DEFAULT_IMAGE_EDIT_PATH}`;
      return {
        mode,
        endpointUrl,
        endpointProtocol: detectEndpointProtocol(endpointUrl),
        model: config.model ?? DEFAULT_API_KEY_IMAGE_MODEL,
        apiKey,
        chatgptProxyPort: DEFAULT_CHATGPT_PROXY_PORT,
        pricePerImageUsd: config.pricePerImageUsd ?? null
      };
    }
    if (mode === "chatgpt") {
      const proxyPort = config.chatgptProxyPort ?? DEFAULT_CHATGPT_PROXY_PORT;
      const endpointUrl = `${chatgptProxyBaseUrl(proxyPort)}${DEFAULT_IMAGE_EDIT_PATH}`;
      return {
        mode,
        endpointUrl,
        endpointProtocol: "edits",
        model: config.model ?? DEFAULT_CHATGPT_IMAGE_MODEL,
        apiKey: null,
        chatgptProxyPort: proxyPort,
        pricePerImageUsd: config.pricePerImageUsd ?? null
      };
    }
    return null;
  }
  async saveImageProviderSettings(input) {
    const existing = await this.read();
    const mode = normalizeMode(input.mode);
    if (mode === "simulated") {
      await this.write({ ...existing, mode: "simulated" });
      return;
    }
    if (mode === "apikey") {
      const endpointUrl = normalizeEndpointUrl(input.endpointUrl || existing.endpointUrl || migrateLegacyBaseUrl(existing.baseUrl) || `${DEFAULT_API_KEY_BASE_URL}${DEFAULT_IMAGE_EDIT_PATH}`);
      const model2 = input.model?.trim() || DEFAULT_API_KEY_IMAGE_MODEL;
      const endpointProtocol = detectEndpointProtocol(endpointUrl);
      if (endpointProtocol === "edits" && isDallE3(model2)) {
        throw new Error("dall-e-3 does not support image editing.");
      }
      const suppliedApiKey = input.apiKey?.trim();
      const encryptedApiKey = suppliedApiKey ? await this.encryptValue(suppliedApiKey) : existing.encryptedApiKey;
      if (!encryptedApiKey || !await this.decryptValue(encryptedApiKey)) {
        throw new Error("Please enter a valid image API Key.");
      }
      const changed = endpointUrl !== (existing.endpointUrl ?? migrateLegacyBaseUrl(existing.baseUrl)) || model2 !== existing.model;
      await this.write({ mode, endpointUrl, endpointVerified: changed ? false : existing.endpointVerified ?? false, model: model2, encryptedApiKey, pricePerImageUsd: normalizePrice(input.pricePerImageUsd) });
      return;
    }
    const proxyPort = normalizePort(input.chatgptProxyPort ?? existing.chatgptProxyPort ?? DEFAULT_CHATGPT_PROXY_PORT);
    const model = input.model?.trim() || existing.model || DEFAULT_CHATGPT_IMAGE_MODEL;
    await this.write({ ...existing, mode: "chatgpt", model, chatgptProxyPort: proxyPort, pricePerImageUsd: normalizePrice(input.pricePerImageUsd ?? existing.pricePerImageUsd) });
  }
  async markEndpointVerified() {
    const existing = await this.read();
    if (existing.mode === "apikey") {
      await this.write({ ...existing, endpointVerified: true });
    }
  }
  async useSimulatedProvider() {
    const existing = await this.read();
    await this.write({ ...existing, mode: "simulated" });
  }
  configPath() {
    return this.resolveConfigPath();
  }
  async read() {
    try {
      const raw = await promises.readFile(await this.configPath(), "utf8");
      const value = JSON.parse(raw);
      return {
        mode: normalizeMode(value.mode),
        endpointUrl: typeof value.endpointUrl === "string" ? value.endpointUrl : void 0,
        baseUrl: typeof value.baseUrl === "string" ? value.baseUrl : void 0,
        endpointVerified: typeof value.endpointVerified === "boolean" ? value.endpointVerified : void 0,
        model: typeof value.model === "string" ? value.model : void 0,
        encryptedApiKey: typeof value.encryptedApiKey === "string" ? value.encryptedApiKey : void 0,
        chatgptProxyPort: typeof value.chatgptProxyPort === "number" ? value.chatgptProxyPort : void 0,
        pricePerImageUsd: typeof value.pricePerImageUsd === "number" ? value.pricePerImageUsd : void 0
      };
    } catch (error) {
      if (isMissingFile(error)) return { mode: "simulated" };
      return { mode: "simulated" };
    }
  }
  async write(config) {
    const filePath = await this.configPath();
    await promises.mkdir(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.tmp`;
    await promises.writeFile(temporaryPath, JSON.stringify(config), { encoding: "utf8", mode: 384 });
    await promises.rename(temporaryPath, filePath);
  }
}
let electronPromise = null;
function loadElectron() {
  electronPromise ??= import("electron");
  return electronPromise;
}
async function encryptWithSafeStorage(value) {
  const { safeStorage } = await loadElectron();
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Windows secure storage is unavailable.");
  }
  return safeStorage.encryptString(value).toString("base64");
}
async function decryptWithSafeStorage(value) {
  const { safeStorage } = await loadElectron();
  if (!safeStorage.isEncryptionAvailable()) return null;
  try {
    return safeStorage.decryptString(Buffer.from(value, "base64")) || null;
  } catch {
    return null;
  }
}
function normalizeMode(value) {
  return value === "apikey" || value === "chatgpt" ? value : "simulated";
}
function normalizePort(value) {
  const port = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("端口必须在 1-65535 之间。");
  }
  return port;
}
function normalizePrice(value) {
  if (value === void 0 || value === null || value === "") return void 0;
  const price = Number(value);
  if (!Number.isFinite(price) || price < 0 || price > 1e4) throw new Error("Price must be a number between 0 and 10000.");
  return Math.round(price * 1e4) / 1e4;
}
function normalizeEndpointUrl(value) {
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error("Invalid image service endpoint URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Endpoint URL must use http or https.");
  }
  return parsed.toString().replace(/\/$/, "");
}
function migrateLegacyBaseUrl(value) {
  if (!value) return void 0;
  const base = normalizeEndpointUrl(value);
  return `${base}${DEFAULT_IMAGE_EDIT_PATH}`;
}
function isDallE3(model) {
  return /(^|\/)dall-e-3$/i.test(model.trim());
}
function isMissingFile(error) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
class SimulatedMaterialProvider {
  jobs = /* @__PURE__ */ new Map();
  supportsImageEdit() {
    return true;
  }
  async submit(request) {
    const externalId = `mock-${randomUUID()}`;
    this.jobs.set(externalId, { status: { state: "queued" }, request });
    void this.process(externalId);
    return { externalId };
  }
  async getStatus(externalId) {
    const job = this.jobs.get(externalId);
    if (!job) return { state: "failed", error: "模拟服务任务不存在" };
    return job.status;
  }
  async cancel(externalId) {
    const job = this.jobs.get(externalId);
    if (job && ["queued", "processing"].includes(job.status.state)) job.status = { state: "cancelled" };
  }
  async process(externalId) {
    const job = this.jobs.get(externalId);
    if (!job) return;
    try {
      await delay$1(250);
      if (job.status.state === "cancelled") return;
      job.status = { state: "processing" };
      await delay$1(350);
      if (job.status.state === "cancelled") return;
      await promises.mkdir(path.dirname(job.request.outputPath), { recursive: true });
      const watermark = Buffer.from(`<svg width="760" height="88" xmlns="http://www.w3.org/2000/svg">
        <rect x="0" y="0" width="760" height="88" fill="#172033" fill-opacity="0.86"/>
        <text x="32" y="55" font-family="Arial, Microsoft YaHei" font-size="30" fill="#e5f2ff">模拟生成 · 接入真实 AI 后将替换此结果</text>
      </svg>`);
      await sharp(job.request.sourceImagePath).rotate().composite([{ input: watermark, gravity: "south" }]).png().toFile(job.request.outputPath);
      job.status = { state: "completed", outputPath: job.request.outputPath };
    } catch (error) {
      job.status = { state: "failed", error: error instanceof Error ? error.message : "模拟生成失败" };
    }
  }
}
const delay$1 = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const IMAGE_EXTENSIONS = /* @__PURE__ */ new Set([".jpg", ".jpeg", ".jpe", ".jfif", ".png", ".webp", ".bmp", ".tif", ".tiff"]);
const makeId = () => randomUUID();
async function sha256(filePath) {
  const data = await promises.readFile(filePath);
  return createHash("sha256").update(data).digest("hex");
}
function isSupportedImage(filePath) {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}
function extractCandidateCode(value) {
  const matches = value.match(/[A-Za-z0-9]+-[A-Za-z0-9]+-[A-Za-z0-9]+/g);
  return matches?.at(-1)?.toUpperCase() ?? null;
}
function leafGroupName(filePath) {
  const folder = path.basename(path.dirname(filePath));
  return folder || "未分组素材";
}
async function collectImages(inputPath) {
  const stat = await promises.stat(inputPath);
  if (stat.isFile()) {
    return isSupportedImage(inputPath) ? [{ path: inputPath, groupKey: leafGroupName(inputPath) }] : [];
  }
  const found = [];
  const visitedDirectories = /* @__PURE__ */ new Set();
  async function walk(folder) {
    let realFolder;
    try {
      realFolder = await promises.realpath(folder);
    } catch {
      realFolder = path.resolve(folder);
    }
    if (visitedDirectories.has(realFolder)) return;
    visitedDirectories.add(realFolder);
    const entries = await promises.readdir(folder, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(folder, entry.name);
      try {
        const entryStat = await promises.stat(entryPath);
        if (entryStat.isDirectory()) {
          await walk(entryPath);
        } else if (entryStat.isFile() && isSupportedImage(entryPath)) {
          found.push({ path: entryPath, groupKey: leafGroupName(entryPath) });
        }
      } catch {
      }
    }
  }
  await walk(inputPath);
  return found;
}
async function ensureDirectory(folder) {
  await promises.mkdir(folder, { recursive: true });
}
function safeFileName(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").trim() || "untitled";
}
const DEFAULT_DISPLAY_NAME = "本机使用者";
const WORKSPACE_FOLDERS = ["assets", "thumbnails", "tasks", "exports", "imports"];
const MAX_CONCURRENT_RENDERS = 2;
const SIMULATED_RENDER_DEADLINE_MS = 18e4;
const REAL_RENDER_DEADLINE_MS = 8 * 6e4;
const IMAGE_PROVIDER_TEST_TIMEOUT_MS = 8 * 6e4;
class WorkbenchService {
  db = null;
  workspacePath = null;
  provider = new SimulatedMaterialProvider();
  providerConfig = new ProviderConfigStore();
  chatgptProxy = null;
  pending = /* @__PURE__ */ new Set();
  activeRenderCount = 0;
  schedulingQueue = false;
  async initialize(workspacePath) {
    this.db?.close();
    this.workspacePath = workspacePath;
    await ensureDirectory(workspacePath);
    await Promise.all(WORKSPACE_FOLDERS.map((folder) => ensureDirectory(path.join(workspacePath, folder))));
    this.db = new WorkbenchDatabase(path.join(workspacePath, "workbench.sqlite"));
    if (!this.db.getSetting("displayName")) this.db.setSetting("displayName", DEFAULT_DISPLAY_NAME);
    await this.refreshImageProvider();
    this.resumeQueuedWork();
    return this.workspaceSummary();
  }
  isReady() {
    return this.db !== null && this.workspacePath !== null;
  }
  async close() {
    await this.chatgptProxy?.stop();
    this.chatgptProxy = null;
    this.db?.close();
    this.db = null;
    this.workspacePath = null;
    this.pending.clear();
  }
  async getImageProviderStatus() {
    const status = await this.providerConfig.getStatus();
    if (status.mode !== "chatgpt") return status;
    const proxy = await this.ensureChatgptProxy();
    const state = proxy ? await proxy.getState() : { proxyRunning: false, chatgptLoggedIn: false, proxyPort: status.proxyPort ?? 10531 };
    return { ...status, chatgptLoggedIn: state.chatgptLoggedIn, proxyRunning: state.proxyRunning, proxyPort: state.proxyPort };
  }
  async saveImageProviderSettings(settings) {
    await this.providerConfig.saveImageProviderSettings(settings);
    this.chatgptProxy = null;
    await this.refreshImageProvider();
    return this.getImageProviderStatus();
  }
  async useSimulatedProvider() {
    await this.providerConfig.useSimulatedProvider();
    this.provider = new SimulatedMaterialProvider();
    return this.getImageProviderStatus();
  }
  async chatgptLogin() {
    const proxy = await this.ensureChatgptProxy();
    if (!proxy) throw new Error("请先在设置中启用“ChatGPT 账号”模式。");
    await proxy.login();
    await this.refreshImageProvider();
  }
  async chatgptCancelLogin() {
    await this.chatgptProxy?.cancelLogin();
  }
  async chatgptLogout() {
    const proxy = await this.ensureChatgptProxy();
    if (proxy) await proxy.logout();
    await this.refreshImageProvider();
  }
  /**
   * Executes one disposable real image generation against the configured proxy.
   * It does not access a workspace, create a task, or retain input/output files.
   */
  async testImageProvider() {
    const startedAt = Date.now();
    const settings = await this.providerConfig.getActiveImageProviderSettings();
    if (!settings) {
      return { success: false, message: "尚未启用可用的真实图像服务配置。请先在设置中启用“API Key”或“ChatGPT 账号”模式。", durationMs: Date.now() - startedAt };
    }
    if (settings.mode === "chatgpt") {
      const proxy = await this.ensureChatgptProxy();
      if (!proxy || !await proxy.ensureRunning()) {
        return { success: false, message: "ChatGPT 本地代理未就绪。请先在设置中点击“登录 ChatGPT 账号”完成浏览器登录。", durationMs: Date.now() - startedAt };
      }
    }
    const folder = await promises.mkdtemp(path.join(os.tmpdir(), "ai-sku-image-test-"));
    try {
      const sourcePath = path.join(folder, "baseline.png");
      const materialPath = path.join(folder, "material.png");
      const outputPath = path.join(folder, "result.png");
      await Promise.all([
        sharp({ create: { width: 512, height: 512, channels: 3, background: "#DDE5EF" } }).composite([{ input: Buffer.from('<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg"><rect x="118" y="108" width="276" height="296" rx="22" fill="#9AA9B9"/><rect x="148" y="150" width="216" height="68" rx="10" fill="#7D8C9B"/><text x="256" y="334" text-anchor="middle" font-size="25" fill="#F7FAFC">TEST SKU</text></svg>') }]).png().toFile(sourcePath),
        sharp({ create: { width: 512, height: 512, channels: 3, background: "#BA7A4C" } }).png().toFile(materialPath)
      ]);
      const provider = new OpenAiImagesEditsProvider(settings);
      const generationsSelfTest = settings.endpointProtocol === "generations";
      const submitted = await provider.submit({
        renderCorrelationId: "image-provider-self-test",
        sourceImagePath: sourcePath,
        materialReferencePaths: generationsSelfTest ? [] : [materialPath],
        prompt: generationsSelfTest ? "生成一张简洁的测试图片：浅灰色背景上的红色圆形，扁平插画风格。" : "仅将基准图产品外壳替换为参考图的棕色材质，保持产品结构、画幅与背景不变。",
        outputPath
      });
      const status = await waitForProvider(provider, submitted.externalId, IMAGE_PROVIDER_TEST_TIMEOUT_MS);
      if (status.state !== "completed" || !status.outputPath) {
        return { success: false, message: sanitizeProviderMessage(status.error ?? "真实服务未返回可用图片。"), durationMs: Date.now() - startedAt };
      }
      const metadata = await sharp(status.outputPath).metadata();
      if (!metadata.width || !metadata.height) {
        return { success: false, message: "真实服务返回的数据不是可读取的图片。", durationMs: Date.now() - startedAt };
      }
      await this.providerConfig.markEndpointVerified();
      const verifiedMessage = generationsSelfTest ? "接口连通性验证成功（纯文生图）：该接口不支持图片改色任务。" : "测试生成成功，该接口可用于图片改色任务。";
      return { success: true, message: `${verifiedMessage} 返回 ${metadata.width} × ${metadata.height} 图片。`, durationMs: Date.now() - startedAt };
    } catch (error) {
      return { success: false, message: sanitizeProviderMessage(error instanceof Error ? error.message : "真实服务测试失败。"), durationMs: Date.now() - startedAt };
    } finally {
      await promises.rm(folder, { recursive: true, force: true });
    }
  }
  workspaceSummary() {
    const db = this.requireDb();
    const groups = db.listGroups("baseline").length + db.listGroups("material").length;
    return {
      workspacePath: this.workspacePath,
      displayName: db.getSetting("displayName") ?? DEFAULT_DISPLAY_NAME,
      assetCount: db.countAssets(),
      baselineGroupCount: db.listGroups("baseline").length,
      materialGroupCount: groups - db.listGroups("baseline").length,
      taskCount: db.listTasks().length
    };
  }
  async importPaths(kind, selectedPaths) {
    const db = this.requireDb();
    const workspace = this.requireWorkspace();
    const sourceFiles = [];
    const ignored = [];
    for (const selectedPath of selectedPaths) {
      try {
        if (path.extname(selectedPath).toLowerCase() === ".zip") {
          const extraction = path.join(workspace, "imports", `${Date.now()}-${makeId()}`);
          await this.extractZip(selectedPath, extraction);
          sourceFiles.push(...await collectImages(extraction));
        } else {
          const files = await collectImages(selectedPath);
          const stat = await promises.stat(selectedPath);
          const normalizedFiles = kind === "baseline" && stat.isDirectory() ? files.map((file) => ({ ...file, groupKey: path.basename(selectedPath) || file.groupKey })) : files;
          if (normalizedFiles.length) sourceFiles.push(...normalizedFiles);
          else ignored.push(selectedPath);
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`无法读取“${selectedPath}”：${reason}`);
      }
    }
    if (!sourceFiles.length) return { imported: 0, groupsCreated: 0, skippedDuplicates: 0, ignored };
    const byGroup = /* @__PURE__ */ new Map();
    let imported = 0;
    let skippedDuplicates = 0;
    for (const source of sourceFiles) {
      const importedAsset = await this.copyAsAsset(kind, source.path, source.groupKey);
      if (importedAsset.isNew) imported += 1;
      else skippedDuplicates += 1;
      const group = byGroup.get(source.groupKey) ?? [];
      group.push(importedAsset);
      byGroup.set(source.groupKey, group);
    }
    let groupsCreated = 0;
    if (kind === "material") {
      for (const asset of Array.from(byGroup.values()).flat()) {
        if (db.isAssetGrouped(asset.versionId, "material")) continue;
        const preferredName = path.basename(asset.name, path.extname(asset.name)) || "未命名目标膜色图";
        const groupName = this.nextAvailableGroupName("material", preferredName);
        db.createGroup("material", groupName, asset.candidateCode ?? extractCandidateCode(groupName), [asset.versionId]);
        groupsCreated += 1;
      }
    } else {
      for (const [groupName, assets] of byGroup) {
        const code = assets.map((asset) => asset.candidateCode).find(Boolean) ?? extractCandidateCode(groupName);
        const existing = db.getGroupByName("baseline", groupName);
        if (existing) {
          const existingIds = new Set(db.getGroupVersionIds(existing.id));
          db.appendAssetsToGroup(existing.id, assets.map((asset) => asset.versionId).filter((id) => !existingIds.has(id)));
        } else {
          db.createGroup("baseline", groupName, code, assets.map((asset) => asset.versionId));
          groupsCreated += 1;
        }
      }
    }
    return { imported, groupsCreated, skippedDuplicates, ignored };
  }
  listGroups(type) {
    return this.requireDb().listGroups(type);
  }
  listGroupAssets(groupId) {
    return this.requireDb().listGroupAssets(groupId);
  }
  updateGroup(groupId, patch) {
    this.requireDb().updateGroup(groupId, patch);
  }
  async deleteGroup(groupId) {
    const db = this.requireDb();
    const group = db.getGroup(groupId);
    if (!group) throw new Error("素材组不存在");
    if (db.isGroupReferenced(groupId)) throw new Error("该素材已用于任务，无法删除；请保留任务追溯记录");
    const assets = db.listGroupAssets(groupId);
    db.removeGroup(groupId);
    for (const asset of assets) {
      if (db.isAssetVersionGrouped(asset.versionId) || db.isAssetReferenced(asset.id)) continue;
      await promises.rm(path.dirname(asset.storedPath), { recursive: true, force: true });
      db.removeAsset(asset.id);
    }
  }
  splitMaterialGroup(groupId) {
    const db = this.requireDb();
    const group = db.getGroup(groupId);
    if (!group || group.type !== "material") throw new Error("目标膜色图不存在");
    const assets = db.listGroupAssets(groupId);
    if (assets.length <= 1) return;
    if (db.isGroupReferenced(groupId)) throw new Error("该多图素材已用于任务，无法拆分；请保留任务追溯记录");
    db.removeGroup(groupId);
    for (const asset of assets) {
      const name = this.nextAvailableGroupName("material", path.basename(asset.name, path.extname(asset.name)));
      db.createGroup("material", name, asset.candidateCode ?? group.code, [asset.versionId]);
    }
  }
  async appendBaselineImages(groupId, selectedPaths) {
    const db = this.requireDb();
    const group = db.getGroup(groupId);
    if (!group || group.type !== "baseline") throw new Error("基准图组不存在");
    if (db.isGroupReferenced(groupId)) throw new Error("该基准图组已用于任务，无法修改；请新建图组以保留历史追溯");
    const sourceFiles = [];
    const ignored = [];
    for (const selectedPath of selectedPaths) {
      const files = await collectImages(selectedPath);
      if (files.length) sourceFiles.push(...files);
      else ignored.push(selectedPath);
    }
    let imported = 0;
    let skippedDuplicates = 0;
    const versionIds = [];
    for (const source of sourceFiles) {
      const asset = await this.copyAsAsset("baseline", source.path, group.name);
      if (db.isAssetGrouped(asset.versionId, "baseline")) {
        skippedDuplicates += 1;
        continue;
      }
      if (asset.isNew) imported += 1;
      else skippedDuplicates += 1;
      versionIds.push(asset.versionId);
    }
    db.appendAssetsToGroup(groupId, versionIds);
    return { imported, groupsCreated: 0, skippedDuplicates, ignored };
  }
  async removeAssetFromGroup(groupId, assetId) {
    const db = this.requireDb();
    const group = db.getGroup(groupId);
    if (group?.type === "material") {
      const assets2 = db.listGroupAssets(groupId);
      const asset2 = assets2.find((item) => item.id === assetId);
      if (!asset2) throw new Error("素材图片不存在");
      if (assets2.length === 1) db.removeGroup(groupId);
      else db.removeAssetFromGroup(groupId, asset2.versionId);
      if (!db.isAssetVersionGrouped(asset2.versionId) && !db.isAssetReferenced(asset2.id)) {
        await promises.rm(path.dirname(asset2.storedPath), { recursive: true, force: true });
        db.removeAsset(asset2.id);
      }
      return;
    }
    if (!group || group.type !== "baseline") throw new Error("基准图组不存在");
    if (db.isGroupReferenced(groupId)) throw new Error("该基准图组已用于任务，无法修改；请新建图组以保留历史追溯");
    const assets = db.listGroupAssets(groupId);
    const asset = assets.find((item) => item.id === assetId);
    if (!asset) throw new Error("基准图不存在");
    if (assets.length === 1) db.removeGroup(groupId);
    else db.removeAssetFromGroup(groupId, asset.versionId);
    if (!db.isAssetVersionGrouped(asset.versionId) && !db.isAssetReferenced(asset.id)) {
      await promises.rm(path.dirname(asset.storedPath), { recursive: true, force: true });
      db.removeAsset(asset.id);
    }
  }
  createTask(input) {
    const db = this.requireDb();
    const baseline = db.getGroup(input.baselineGroupId);
    if (!baseline || baseline.type !== "baseline") throw new Error("请选择一个基准图组");
    if (!input.materialGroupIds.length) throw new Error("请至少选择一张目标膜色参考图");
    const validMaterials = input.materialGroupIds.map((id2) => db.getGroup(id2)).filter((group) => Boolean(group && group.type === "material"));
    if (validMaterials.length !== input.materialGroupIds.length) throw new Error("目标膜色参考图无效");
    const id = makeId();
    db.createTask({ id, name: input.name.trim() || `${baseline.name} 材质替换`, baselineGroupId: input.baselineGroupId, promptExtra: input.promptExtra, materialGroupIds: input.materialGroupIds });
    return id;
  }
  listTasks() {
    const db = this.requireDb();
    return db.listTasks().map((task) => {
      const baseline = db.getGroup(task.baselineGroupId);
      const stats = db.taskStats(task.id);
      return {
        ...task,
        baselineName: baseline?.name ?? "已删除基准图组",
        targetCount: db.listTaskMaterialGroups(task.id).length,
        renderCount: stats.renderCount,
        approvedCount: stats.approvedCount ?? 0,
        reviewCount: stats.reviewCount ?? 0
      };
    });
  }
  getTaskDetail(taskId) {
    const db = this.requireDb();
    const task = db.getTask(taskId);
    if (!task) throw new Error("任务不存在");
    const baseline = db.getGroup(task.baselineGroupId);
    const stats = db.taskStats(taskId);
    const snapshotRow = db.getLatestSnapshot(taskId);
    const snapshot = snapshotRow ? {
      id: snapshotRow.id,
      taskId: snapshotRow.taskId,
      prompt: snapshotRow.prompt,
      promptVersion: snapshotRow.promptVersion,
      manifest: snapshotRow.manifest,
      createdAt: snapshotRow.createdAt
    } : null;
    const renders = db.listRenderItems(taskId).map((item) => this.toRenderDetail(item));
    return {
      ...task,
      baselineName: baseline?.name ?? "已删除基准图组",
      targetCount: db.listTaskMaterialGroups(taskId).length,
      renderCount: stats.renderCount,
      approvedCount: stats.approvedCount ?? 0,
      reviewCount: stats.reviewCount ?? 0,
      snapshot,
      materialGroups: db.listTaskMaterialGroups(taskId),
      renders
    };
  }
  queueTask(taskId) {
    const db = this.requireDb();
    const task = db.getTask(taskId);
    if (!task) throw new Error("任务不存在");
    this.assertRenderQueueSupported();
    if (task.status !== "draft") throw new Error("该任务已提交，需对单张结果执行重跑");
    const baselineAssets = db.listGroupAssets(task.baselineGroupId);
    const materialGroups = db.listTaskMaterialGroups(taskId);
    if (!baselineAssets.length || !materialGroups.length) throw new Error("任务缺少基准图或目标膜色");
    const prompt = composePrompt(task.promptExtra);
    const manifest = {
      baselineGroupId: task.baselineGroupId,
      baselineAssets: baselineAssets.map(this.manifestAsset),
      materialGroups: materialGroups.map((group) => ({ ...group, assets: db.listGroupAssets(group.id).map(this.manifestAsset) })),
      promptVersion: "v1",
      queuedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    const snapshotId = makeId();
    const versionIds = [];
    const transaction = db.db.transaction(() => {
      db.createSnapshot(snapshotId, taskId, prompt, manifest);
      for (const materialGroup of materialGroups) {
        for (const baselineAsset of baselineAssets) {
          const itemId = makeId();
          const versionId = makeId();
          db.insertRenderItem({
            id: itemId,
            taskId,
            snapshotId,
            baselineAssetId: baselineAsset.id,
            baselineVersionId: baselineAsset.versionId,
            materialGroupId: materialGroup.id,
            targetCode: materialGroup.code,
            status: "queued",
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          });
          db.insertRenderVersion({
            id: versionId,
            renderItemId: itemId,
            versionNumber: 1,
            sourceAssetVersionId: baselineAsset.versionId,
            materialGroupId: materialGroup.id,
            outputPath: null,
            status: "queued",
            precheckJson: null,
            usageJson: null,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          });
          versionIds.push(versionId);
        }
      }
      db.setTaskStatus(taskId, "queued");
    });
    transaction();
    versionIds.forEach((id) => this.pending.add(id));
    void this.runQueue();
  }
  queueTasks(taskIds) {
    const uniqueIds = [...new Set(taskIds)];
    if (!uniqueIds.length) throw new Error("请至少选择一条草稿任务");
    const db = this.requireDb();
    const draftIds = uniqueIds.filter((taskId) => db.getTask(taskId)?.status === "draft");
    if (!draftIds.length) throw new Error("所选任务均不再是草稿，无法重复提交");
    for (const taskId of draftIds) this.queueTask(taskId);
    return { queuedTaskCount: draftIds.length, skippedTaskCount: uniqueIds.length - draftIds.length };
  }
  async approveRender(versionId) {
    const db = this.requireDb();
    const version = db.getRenderVersion(versionId);
    if (!version?.outputPath) throw new Error("生成文件不存在，无法确认");
    const item = db.getRenderItem(version.renderItemId);
    if (!item) throw new Error("渲染项不存在");
    const source = db.getAsset(item.baselineAssetId);
    if (!source) throw new Error("基准图不存在");
    const finalPath = this.finalOutputPath(item, source.name);
    await ensureDirectory(path.dirname(finalPath));
    const temporaryPath = `${finalPath}.${makeId()}.tmp`;
    await promises.copyFile(version.outputPath, temporaryPath);
    await promises.rename(temporaryPath, finalPath);
    db.setApproved(versionId, finalPath);
  }
  rerunRender(itemId) {
    const db = this.requireDb();
    const item = db.getRenderItem(itemId);
    if (!item) throw new Error("渲染项不存在");
    this.assertRenderQueueSupported();
    const latest = db.latestVersionForItem(itemId);
    if (!latest) throw new Error("渲染版本不存在");
    const versionId = makeId();
    db.insertRenderVersion({
      id: versionId,
      renderItemId: itemId,
      versionNumber: db.nextRenderVersion(itemId),
      sourceAssetVersionId: latest.sourceAssetVersionId,
      materialGroupId: latest.materialGroupId,
      outputPath: null,
      status: "queued",
      precheckJson: null,
      usageJson: null,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    db.setRenderItemStatus(itemId, "queued");
    db.setTaskStatus(item.taskId, "queued");
    this.pending.add(versionId);
    void this.runQueue();
  }
  async exportApproved(taskId) {
    const db = this.requireDb();
    const workspace = this.requireWorkspace();
    const task = db.getTask(taskId);
    if (!task) throw new Error("任务不存在");
    const results = [];
    for (const group of db.listTaskMaterialGroups(taskId)) {
      const versions = db.approvedVersionsByMaterial(taskId, group.id);
      if (!versions.length) continue;
      const code = group.code || group.name;
      const exportFolder = path.join(workspace, "exports", this.taskFolderName(task));
      await ensureDirectory(exportFolder);
      const zipPath = path.join(exportFolder, `${safeFileName(code)}-approved.zip`);
      const zip = new AdmZip();
      for (const version of versions) {
        if (!version.outputPath) continue;
        zip.addLocalFile(version.outputPath, safeFileName(code), path.basename(version.outputPath));
      }
      zip.writeZip(zipPath);
      db.insertExport(makeId(), taskId, group.id, zipPath);
      results.push({ targetCode: code, path: zipPath });
    }
    if (!results.length) throw new Error("当前没有可导出的已确认结果");
    return results;
  }
  listManagedOutputs() {
    return this.requireDb().listManagedOutputs();
  }
  async exportManagedOutputs(versionIds) {
    const outputs = this.requireDb().listManagedOutputs(versionIds);
    if (!outputs.length) throw new Error("请至少选择一张已确认的最终输出图");
    const workspace = this.requireWorkspace();
    const zip = new AdmZip();
    for (const output of outputs) {
      await promises.access(output.filePath);
      const folder = path.join(this.taskFolderName({ id: output.taskId, name: output.taskName }), safeFileName(output.targetCode));
      zip.addLocalFile(output.filePath, folder, path.basename(output.filePath));
    }
    const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
    const zipPath = path.join(workspace, "exports", `批量导出-${stamp}.zip`);
    zip.writeZip(zipPath);
    return { path: zipPath, itemCount: outputs.length };
  }
  async getTaskOutputFolder(taskId) {
    const task = this.requireDb().getTask(taskId);
    if (!task) throw new Error("任务不存在");
    const workspace = this.requireWorkspace();
    const preferred = path.join(workspace, "tasks", this.taskFolderName(task));
    try {
      await promises.access(preferred);
      return preferred;
    } catch {
      const legacy = path.join(workspace, "tasks", taskId);
      try {
        await promises.access(legacy);
        return legacy;
      } catch {
        await ensureDirectory(preferred);
        return preferred;
      }
    }
  }
  setDisplayName(name) {
    this.requireDb().setSetting("displayName", name.trim() || DEFAULT_DISPLAY_NAME);
  }
  async copyAsAsset(kind, sourcePath, groupKey) {
    const workspace = this.requireWorkspace();
    const hash = await sha256(sourcePath);
    const existing = this.requireDb().findAssetByHash(kind, hash);
    if (existing) return { ...existing, groupKey, isNew: false };
    const id = makeId();
    const versionId = makeId();
    const name = path.basename(sourcePath);
    const storedPath = path.join(workspace, "assets", kind, id, safeFileName(name));
    await ensureDirectory(path.dirname(storedPath));
    await promises.copyFile(sourcePath, storedPath);
    const metadata = await sharp(storedPath).metadata();
    const sourceHint = `${groupKey}/${name}`;
    const asset = {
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
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      groupKey,
      isNew: true
    };
    this.requireDb().insertAsset(asset);
    return asset;
  }
  async extractZip(zipPath, outputPath) {
    const zip = new AdmZip(zipPath);
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      const normalized = path.normalize(entry.entryName);
      if (normalized.startsWith("..") || path.isAbsolute(normalized) || !isSupportedImage(normalized)) continue;
      const destination = path.join(outputPath, normalized);
      if (!destination.startsWith(path.resolve(outputPath))) continue;
      await ensureDirectory(path.dirname(destination));
      await promises.writeFile(destination, entry.getData());
    }
  }
  runQueue() {
    if (this.schedulingQueue) return;
    this.schedulingQueue = true;
    try {
      while (this.activeRenderCount < this.maxConcurrentRenders() && this.pending.size) {
        const next = this.pending.values().next().value;
        if (!next) break;
        this.pending.delete(next);
        this.activeRenderCount += 1;
        void this.processRender(next).catch(() => void 0).finally(() => {
          this.activeRenderCount -= 1;
          this.runQueue();
        });
      }
    } finally {
      this.schedulingQueue = false;
    }
  }
  async processRender(versionId) {
    const db = this.requireDb();
    const input = db.getRenderVersionInput(versionId);
    if (!input) return;
    if (!this.provider.supportsImageEdit()) {
      db.updateRenderVersion(versionId, { status: "failed", precheck: { passed: false, checks: [{ name: "生成服务", passed: false, detail: "当前图像接口为纯文生图接口，不支持上传基准图进行材质替换。请在设置中改用 /v1/images/edits 接口，或切回本地模拟器。" }] } });
      db.setRenderItemStatus(input.item.id, "failed");
      db.refreshTaskStatus(input.item.taskId);
      return;
    }
    db.updateRenderVersion(versionId, { status: "processing" });
    db.setRenderItemStatus(input.item.id, "processing");
    db.setTaskStatus(input.item.taskId, "processing");
    try {
      const outputPath = this.resultPath(input.item, input.version.versionNumber, input.source.name);
      const submitted = await this.provider.submit({
        renderCorrelationId: input.item.id,
        sourceImagePath: input.source.storedPath,
        materialReferencePaths: input.materials.map((asset) => asset.storedPath),
        prompt: input.prompt,
        outputPath
      });
      const deadline = Date.now() + (this.provider instanceof OpenAiImagesEditsProvider ? REAL_RENDER_DEADLINE_MS : SIMULATED_RENDER_DEADLINE_MS);
      let status = await this.provider.getStatus(submitted.externalId);
      while (status.state === "queued" || status.state === "processing") {
        if (Date.now() >= deadline) {
          await this.provider.cancel(submitted.externalId);
          throw new Error(`图像服务在 ${Math.round(deadline / 6e4)} 分钟内未返回结果，任务已自动失败。`);
        }
        await delay(180);
        status = await this.provider.getStatus(submitted.externalId);
      }
      if (status.state !== "completed" || !status.outputPath) throw new Error(status.error ?? "图像服务未返回结果");
      const precheck = await this.runPrecheck(input.source, status.outputPath);
      db.updateRenderVersion(versionId, { outputPath: status.outputPath, status: "needs_review", precheck, usage: status.usage });
      db.setRenderItemStatus(input.item.id, "needs_review");
      db.refreshTaskStatus(input.item.taskId);
    } catch (error) {
      db.updateRenderVersion(versionId, { status: "failed", precheck: { passed: false, checks: [{ name: "生成服务", passed: false, detail: error instanceof Error ? error.message : "未知错误" }] } });
      db.setRenderItemStatus(input.item.id, "failed");
      db.refreshTaskStatus(input.item.taskId);
    }
  }
  resultPath(item, versionNumber, sourceName) {
    const workspace = this.requireWorkspace();
    const task = this.requireDb().getTask(item.taskId);
    if (!task) throw new Error("任务不存在");
    const target = safeFileName(item.targetCode || "未命名目标颜色");
    const base = safeFileName(path.basename(sourceName, path.extname(sourceName)));
    return path.join(workspace, "tasks", this.taskFolderName(task), "versions", target, `v${versionNumber}`, `${base}.png`);
  }
  finalOutputPath(item, sourceName) {
    const db = this.requireDb();
    const workspace = this.requireWorkspace();
    const task = db.getTask(item.taskId);
    const targetGroup = db.getGroup(item.materialGroupId);
    if (!task || !targetGroup || targetGroup.type !== "material") throw new Error("任务或目标膜色不存在");
    const baselineGroup = db.getGroup(task.baselineGroupId);
    const targetCode = targetGroup.code || targetGroup.name;
    const sourceStem = path.basename(sourceName, path.extname(sourceName));
    const baselineCode = baselineGroup?.code ?? extractCandidateCode(sourceStem);
    const outputStem = baselineCode && sourceStem.includes(baselineCode) ? sourceStem.replace(baselineCode, targetCode) : `${targetCode}_${sourceStem.replace(/^[\s_-]+/, "")}`;
    return path.join(workspace, "tasks", this.taskFolderName(task), "outputs", safeFileName(targetCode), `${safeFileName(outputStem)}.png`);
  }
  taskFolderName(task) {
    return `${safeFileName(task.name)}__${task.id.slice(0, 8)}`;
  }
  async runPrecheck(source, outputPath) {
    const checks = [];
    try {
      const metadata = await sharp(outputPath).metadata();
      checks.push({ name: "图片可读性", passed: Boolean(metadata.width && metadata.height), detail: metadata.format ? `${metadata.format} 可读取` : "无法读取图片格式" });
      checks.push({ name: "尺寸与画幅", passed: metadata.width === source.width && metadata.height === source.height, detail: `${metadata.width} × ${metadata.height}，原图 ${source.width} × ${source.height}` });
      const stats = await sharp(outputPath).stats();
      const lowVariation = stats.channels.every((channel) => channel.stdev < 1.2);
      const veryDark = stats.channels.every((channel) => channel.mean < 4);
      checks.push({ name: "空白或黑图", passed: !lowVariation && !veryDark, detail: !lowVariation && !veryDark ? "未检测到纯色或黑图" : "疑似空白图或黑图，请人工确认" });
    } catch (error) {
      checks.push({ name: "图片可读性", passed: false, detail: error instanceof Error ? error.message : "读取失败" });
    }
    return { passed: checks.every((check) => check.passed), checks };
  }
  toRenderDetail(item) {
    const db = this.requireDb();
    const baselineAsset = db.getAsset(item.baselineAssetId);
    const materialGroup = db.getGroup(item.materialGroupId);
    if (!baselineAsset || !materialGroup || materialGroup.type !== "material") throw new Error("渲染引用的资产不存在");
    const versions = db.listRenderVersions(item.id).map((version) => ({
      id: version.id,
      versionNumber: version.versionNumber,
      outputPath: version.outputPath,
      status: version.status,
      precheck: version.precheckJson ? JSON.parse(version.precheckJson) : null,
      usage: version.usageJson ? JSON.parse(version.usageJson) : null,
      createdAt: version.createdAt
    }));
    return { id: item.id, taskId: item.taskId, baselineAsset, materialGroup, status: item.status, versions };
  }
  maxConcurrentRenders() {
    return this.provider instanceof OpenAiImagesEditsProvider ? 1 : MAX_CONCURRENT_RENDERS;
  }
  async refreshImageProvider() {
    if (process.env.ELECTRON_RUN_AS_NODE === "1") {
      this.provider = new SimulatedMaterialProvider();
      return;
    }
    const settings = await this.providerConfig.getActiveImageProviderSettings();
    if (!settings) {
      this.provider = new SimulatedMaterialProvider();
      return;
    }
    if (settings.mode === "apikey") {
      this.provider = new OpenAiImagesEditsProvider(settings);
      return;
    }
    const proxy = await this.ensureChatgptProxy();
    this.provider = proxy && await proxy.ensureRunning() ? new OpenAiImagesEditsProvider(settings) : new SimulatedMaterialProvider();
  }
  assertRenderQueueSupported() {
    if (!this.provider.supportsImageEdit()) {
      throw new Error("当前图像接口为纯文生图接口，不支持上传基准图进行材质替换。请在设置中改用 /v1/images/edits 接口，或切回本地模拟器。");
    }
  }
  async ensureChatgptProxy() {
    if (this.chatgptProxy) return this.chatgptProxy;
    const settings = await this.providerConfig.getActiveImageProviderSettings();
    if (!settings || settings.mode !== "chatgpt") return null;
    this.chatgptProxy = new ChatgptProxyManager({
      port: settings.chatgptProxyPort,
      authFilePath: await this.providerConfig.chatgptAuthFilePath(),
      model: settings.model
    });
    return this.chatgptProxy;
  }
  resumeQueuedWork() {
    if (!this.db) return;
    for (const id of this.db.listQueuedVersions()) {
      const version = this.db.getRenderVersion(id);
      if (version?.status === "processing") this.db.updateRenderVersion(id, { status: "queued" });
      this.pending.add(id);
    }
    void this.runQueue();
  }
  manifestAsset(asset) {
    return { assetId: asset.id, versionId: asset.versionId, hash: asset.hash, name: asset.name, path: asset.storedPath };
  }
  nextAvailableGroupName(type, preferredName) {
    const db = this.requireDb();
    const base = preferredName.trim() || "未命名目标膜色图";
    if (!db.getGroupByName(type, base)) return base;
    let sequence = 2;
    while (db.getGroupByName(type, `${base} (${sequence})`)) sequence += 1;
    return `${base} (${sequence})`;
  }
  requireDb() {
    if (!this.db) throw new Error("请先选择本地工作区");
    return this.db;
  }
  requireWorkspace() {
    if (!this.workspacePath) throw new Error("请先选择本地工作区");
    return this.workspacePath;
  }
}
async function waitForProvider(provider, externalId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let status = await provider.getStatus(externalId);
  while (status.state === "queued" || status.state === "processing") {
    if (Date.now() >= deadline) {
      await provider.cancel(externalId);
      return { state: "failed", error: "真实服务测试在限定时间内未返回图片。" };
    }
    await delay(350);
    status = await provider.getStatus(externalId);
  }
  return status;
}
function sanitizeProviderMessage(value) {
  return value.replace(/Bearer\s+[^\s,;]+/gi, "Bearer [已隐藏]").replace(/(?:sk|key)-[A-Za-z0-9_-]+/gi, "[已隐藏]").slice(0, 500);
}
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const service = new WorkbenchService();
let mainWindow = null;
function createWindow() {
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.min(1460, Math.max(1e3, workArea.width - 48));
  const height = Math.min(920, Math.max(650, workArea.height - 72));
  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: 1e3,
    minHeight: 650,
    autoHideMenuBar: true,
    show: false,
    title: "AI SKU 材质替换工作台",
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  if (is.dev && process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
}
function registerIpc() {
  ipcMain.handle("workspace:select", async () => {
    const result = await dialog.showOpenDialog({ title: "选择 AI SKU 工作区", properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? null : service.initialize(result.filePaths[0]);
  });
  ipcMain.handle("workspace:current", () => service.isReady() ? service.workspaceSummary() : { workspacePath: null, displayName: "本地工作区", assetCount: 0, baselineGroupCount: 0, materialGroupCount: 0, taskCount: 0 });
  ipcMain.handle("assets:import", async (_event, kind, source) => {
    const result = await dialog.showOpenDialog({
      title: `${kind === "baseline" ? "导入基准图" : "导入目标材质"} · 选择来源`,
      properties: source === "folder" ? ["openDirectory", "multiSelections"] : ["openFile", "multiSelections"],
      filters: source === "files" ? [{ name: "图片或 ZIP", extensions: ["jpg", "jpeg", "jpe", "jfif", "png", "webp", "bmp", "tif", "tiff", "zip"] }] : void 0
    });
    if (result.canceled) return { imported: 0, groupsCreated: 0, skippedDuplicates: 0, ignored: [] };
    return service.importPaths(kind, result.filePaths);
  });
  ipcMain.handle("groups:list", (_event, type) => service.listGroups(type));
  ipcMain.handle("groups:assets", (_event, groupId) => service.listGroupAssets(groupId));
  ipcMain.handle("groups:update", (_event, groupId, patch) => service.updateGroup(groupId, patch));
  ipcMain.handle("groups:delete", (_event, groupId) => service.deleteGroup(groupId));
  ipcMain.handle("groups:split-material", (_event, groupId) => service.splitMaterialGroup(groupId));
  ipcMain.handle("groups:append-baseline-images", async (_event, groupId) => {
    const result = await dialog.showOpenDialog({ title: "向基准图组追加图片", properties: ["openFile", "multiSelections"], filters: [{ name: "图片", extensions: ["jpg", "jpeg", "jpe", "jfif", "png", "webp", "bmp", "tif", "tiff"] }] });
    if (result.canceled) return { imported: 0, groupsCreated: 0, skippedDuplicates: 0, ignored: [] };
    return service.appendBaselineImages(groupId, result.filePaths);
  });
  ipcMain.handle("groups:remove-asset", (_event, groupId, assetId) => service.removeAssetFromGroup(groupId, assetId));
  ipcMain.handle("tasks:create", (_event, input) => service.createTask(input));
  ipcMain.handle("tasks:list", () => service.listTasks());
  ipcMain.handle("tasks:get", (_event, taskId) => service.getTaskDetail(taskId));
  ipcMain.handle("tasks:queue", (_event, taskId) => service.queueTask(taskId));
  ipcMain.handle("tasks:queue-batch", (_event, taskIds) => service.queueTasks(taskIds));
  ipcMain.handle("renders:approve", (_event, versionId) => service.approveRender(versionId));
  ipcMain.handle("renders:rerun", (_event, renderItemId) => service.rerunRender(renderItemId));
  ipcMain.handle("exports:create", (_event, taskId) => service.exportApproved(taskId));
  ipcMain.handle("outputs:list", () => service.listManagedOutputs());
  ipcMain.handle("outputs:export", (_event, versionIds) => service.exportManagedOutputs(versionIds));
  ipcMain.handle("tasks:open-output-folder", async (_event, taskId) => {
    const error = await shell.openPath(await service.getTaskOutputFolder(taskId));
    if (error) throw new Error(`无法打开任务输出文件夹：${error}`);
  });
  ipcMain.handle("settings:display-name", (_event, name) => service.setDisplayName(name));
  ipcMain.handle("settings:image-provider-status", () => service.getImageProviderStatus());
  ipcMain.handle("settings:save-image-provider", (_event, settings) => service.saveImageProviderSettings(settings));
  ipcMain.handle("settings:use-simulated-provider", () => service.useSimulatedProvider());
  ipcMain.handle("settings:chatgpt-login", () => service.chatgptLogin());
  ipcMain.handle("settings:chatgpt-login-cancel", () => service.chatgptCancelLogin());
  ipcMain.handle("settings:chatgpt-logout", () => service.chatgptLogout());
  ipcMain.handle("settings:test-image-provider", () => service.testImageProvider());
}
app.whenReady().then(() => {
  registerIpc();
  if (process.argv.includes("--image-provider-self-test")) {
    void service.testImageProvider().then((result) => {
      console.log(JSON.stringify(result));
      app.exit(result.success ? 0 : 1);
    });
    return;
  }
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", () => {
  void service.close();
});
