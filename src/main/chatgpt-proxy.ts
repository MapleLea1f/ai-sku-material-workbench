import { promises as fs } from 'node:fs'
import { createServer, type Server } from 'node:http'
import path from 'node:path'
import {
  createOpenAIOAuthRequest,
  DEFAULT_OPENAI_OAUTH_CLIENT_ID,
  DEFAULT_OPENAI_OAUTH_ISSUER,
  DEFAULT_OPENAI_OAUTH_SCOPE,
  exchangeOpenAIOAuthCode
} from '@openai-oauth/core'
import { saveAuthTokens } from '@openai-oauth/local/auth-file'
import { startOpenAIOAuthServer, type RunningOpenAIOAuthServer } from 'openai-oauth'

export interface ChatgptProxyOptions {
  port: number
  authFilePath: string
  model: string
  startTimeoutMs?: number
}

export interface ChatgptProxyState {
  proxyRunning: boolean
  chatgptLoggedIn: boolean
  proxyPort: number
}

/**
 * Owns the in-process openai-oauth proxy used by ChatGPT mode. It reuses an
 * already running proxy on the same port, starts one when credentials exist,
 * and never persists ChatGPT account passwords: OAuth tokens live in the auth
 * file managed by this class and are refreshed by openai-oauth automatically.
 */
export class ChatgptProxyManager {
  private server: RunningOpenAIOAuthServer | null = null
  private readonly port: number
  private readonly authFilePath: string
  private readonly model: string
  private loginTask: Promise<void> | null = null
  private loginAbortController: AbortController | null = null

  constructor(options: ChatgptProxyOptions) {
    this.port = options.port
    this.authFilePath = options.authFilePath
    this.model = options.model
  }

  async ensureRunning(): Promise<boolean> {
    if (this.server) return true
    if (await this.portServesModels(this.port)) return true
    if (!(await this.isLoggedIn())) return false
    try {
      const server = await startOpenAIOAuthServer({
        host: '127.0.0.1',
        port: this.port,
        authFilePath: this.authFilePath,
        models: [this.model]
      })
      this.server = server
      return true
    } catch {
      // Another instance may have started between the check and listen.
      return this.portServesModels(this.port)
    }
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    if (server) await server.close().catch(() => undefined)
  }

  async login(timeoutMs = 300_000): Promise<void> {
    if (this.loginTask) return this.loginTask
    this.loginTask = this.performLogin(timeoutMs)
    try { await this.loginTask } finally { this.loginTask = null }
  }

  async cancelLogin(): Promise<void> {
    this.loginAbortController?.abort()
    const task = this.loginTask
    if (task) await task.catch(() => undefined)
  }

  async logout(): Promise<void> {
    await this.stop()
    await fs.rm(this.authFilePath, { force: true })
  }

  async getState(): Promise<ChatgptProxyState> {
    const [proxyRunning, chatgptLoggedIn] = await Promise.all([
      this.portServesModels(this.port),
      this.isLoggedIn()
    ])
    return { proxyRunning, chatgptLoggedIn, proxyPort: this.port }
  }

  private async portServesModels(port: number): Promise<boolean> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 1_500)
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: controller.signal })
      return response.ok
    } catch {
      return false
    } finally {
      clearTimeout(timeout)
    }
  }

  private async isLoggedIn(): Promise<boolean> {
    try {
      const raw = await fs.readFile(this.authFilePath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const tokens = parsed.tokens as Record<string, unknown> | undefined
      if (typeof tokens?.access_token === 'string' && tokens.access_token.length > 0) return true
      const apiKey = parsed.OPENAI_API_KEY
      if (typeof apiKey === 'object' && apiKey !== null) {
        const value = (apiKey as Record<string, unknown>).value
        if (typeof value === 'string' && value.length > 0) return true
      }
      return false
    } catch {
      return false
    }
  }

  private async performLogin(timeoutMs: number): Promise<void> {
    await fs.mkdir(path.dirname(this.authFilePath), { recursive: true })
    const controller = new AbortController()
    this.loginAbortController = controller
    const redirectUri = 'http://localhost:1455/auth/callback'
    let expectedState = ''
    let callbackResolve: ((code: string) => void) | null = null
    let callbackReject: ((error: Error) => void) | null = null
    const callback = new Promise<string>((resolve, reject) => { callbackResolve = resolve; callbackReject = reject })
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', redirectUri)
      if (url.pathname !== '/auth/callback') { response.writeHead(404); response.end('Not found'); return }
      const error = url.searchParams.get('error')
      const code = url.searchParams.get('code')
      const state = url.searchParams.get('state')
      if (error || !code || state !== expectedState) {
        response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        response.end('<h1>闂傚倸鍊搁崐鎼佸磹閹间礁纾圭€瑰嫭鍣磋ぐ鎺戠倞妞ゆ帊绀侀崜顓烆渻閵堝棗濮х紒鐘冲灴閻涱噣濮€閵堝棛鍘撻柡澶屽仦婢瑰棝宕濆鍡愪簻闁哄倸鐏濋顐ょ磼鏉堛劍宕岀€规洘甯掗～婵嬵敄閽樺澹曢梺鍛婄缚閸庢娊鎯岄幘缁樺€甸梻鍫熺⊕閹叉悂鏌ｉ鐔稿磳婵﹤顭峰畷濂告偄閸撲胶绠掗梻浣规偠閸婃牠銆冩繝鍥ц摕婵炴垯鍨归崡鎶芥煏婵炲灝鍔氭い顐簽缁辨捇宕掑姣欍垺绻涚拠褏鐣靛┑锛勬暬瀹曠喖顢涘杈╂澑闂備礁鐤囧銊х矆娴ｅ湱鐝?/h1><p>闂傚倸鍊搁崐鎼佸磹瀹勬噴褰掑炊瑜忛弳锕傛煕椤垵浜濋柛娆忕箻閺屸剝寰勭€ｎ亝顔呭┑鐐叉▕娴滄粌娲垮┑鐘灱濞夋盯鏁冮妶鍥С闁靛鏅滈埛鎴︽煕濠靛棗顏い顐畵閺屾稒鎯旈妸銈嗗枤闂佽鍨伴懟顖濈亙闂佸憡鍔忛弲娑㈠几閹达附鈷戦柛婵嗗閳ь剙缍婇、鏍р枎韫囷絿鍔烽梺鍝勮癁閳ь剟寮ㄦ禒瀣厽婵☆垰鎼弳閬嶆煕閵堝骸澧撮柡灞稿墲閹峰懘宕ㄦ繝鍌涚亷闂備礁鎼惌澶岀礊娴ｅ壊鍤曢柡澶嬪焾濞尖晛危鐏炲墽澧悮锔界節閻㈤潧啸妞わ絼绮欏畷婊冣攽閸モ晝褰鹃梺绯曞墲閻燂箓锝為弴銏＄厵闁诡垎鍛喖婵犳鍨遍幐鎶藉蓟閿濆鍋勯柛娑橈功閸戔€愁渻閵堝骸浜滅紒澶嬫尦閳ユ棃宕橀鍢壯囨煕閹扳晛濡兼い顒€鐗撳铏规兜閸涱喚褰ч梺鍦嚀濞诧附绌辨繝鍥ㄥ仺缂佸娉曢悿鈧俊鐐€栭崹鍏兼叏閵堝缍栫€广儱顦伴埛鎴︽⒒閸喓銆掔紒鐘靛仱閺屾盯濡搁妷锕佺缂備緡鍠栭敃顏堝极閸愵喖纾兼繛鎴炲笚鐎氬ジ姊洪懡銈呅㈡繛鑼█閸┾偓妞ゆ巻鍋撶痪缁㈠幗缁傛帡顢橀悢铏圭槇闂侀潧绻堥崹娲吹閳ь剙鈹戦埥鍡椾簼缂佸鎹囧畷姘跺箳閹惧墎鐦堝┑顔斤供閸撴繈骞楅弴銏♀拺闂傚牊渚楀褍鈹戦垾铏枠鐎规洏鍨介弻鍡楊吋閸″繑瀚奸梻鍌氬€搁悧濠囧礃閼姐倖顫曢柨鐔哄У閻撴洟鏌熼弶鑳闁瑰啿绻愰悾鐑芥偄閾忓湱锛濋梺绋挎湰閼归箖鍩€椤掑倸鍘存慨濠呮椤撳吋寰勬繝鍕垫Х闁诲骸绠嶉崕閬嵥囨导鏉戠；闁稿瞼鍋為悡銉╂煟閺傛寧鎯堢€涙繄绱撴担鍝勑ｉ柣妤佹礋濠€渚€姊虹紒妯忣亜螣婵犲洤纾块煫鍥ㄧ☉缁犳岸鏌ｉ弬鍨倯闁抽攱鍨块幃妤呭捶椤撶倫锝夋煏閸℃鏆ｉ柡宀嬬秮楠炴帡鎮欓悽鍨婵＄偑鍊戦崹鍝勎涢崘顔肩畺闁靛繈鍊曠粈鍌炴煠濞村娅呮鐐搭殜濮婄粯鎷呴搹鐟扮闂佹寧姘ㄩ埀顒侇問閸犳盯宕洪弽褜鍤楅柛鏇ㄥ灠缁€瀣亜閹烘垵鈧顢欓弴銏♀拺闁革富鍘剧敮娑㈡偨椤栨粌浠х紒顔剧帛缁绘繂顫濋鐘插箞闂備礁鐤囬～澶愬磿閾忣偆顩?/p>')
        callbackReject?.(new Error(error ? 'OAuth authorization failed.' : 'OAuth callback was invalid.'))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end('<h1>闂傚倸鍊搁崐鎼佸磹閹间礁纾圭€瑰嫭鍣磋ぐ鎺戠倞妞ゆ帊绀侀崜顓烆渻閵堝棗濮х紒鐘冲灴閻涱噣濮€閵堝棛鍘撻柡澶屽仦婢瑰棝宕濆鍡愪簻闁哄倸鐏濋顐ょ磼鏉堛劍宕岀€规洘甯掗～婵嬵敄閽樺澹曢梺鍛婄缚閸庢娊鎯岄幘缁樺€甸梻鍫熺⊕閹叉悂鏌ｉ鐔稿暗闁瑰弶鎮傞幃褔宕煎┑鍫剬闁诲氦顫夐幐椋庢濮樿泛绠栨俊銈呮噺閺呮煡骞栫划鐟板⒉闁诲繐鐗忕槐鎾存媴閸濆嫅锝囩磼鐎ｎ偄娴┑锛勬暬瀹曠喖顢涘槌栧敽闂備胶纭堕崜婵嬪Φ閻愬鐝堕柡鍥╁枍缁?/h1><p>闂傚倸鍊搁崐鎼佸磹閹间礁纾瑰瀣捣閻棗銆掑锝呬壕濡ょ姷鍋涢ˇ鐢稿极閹剧粯鍋愰柛鎰紦閻㈢粯淇婇悙顏勨偓鏍偋濠婂牆纾绘繛鎴欏灩閸ㄥ倿鏌涚仦鍓р棨濞存粍绮撻弻鈥愁吋閸愩劌顬嬮梺闈涙鐢濡甸崟顖氱厸闁稿本绮屽銊╂⒑閸濆嫮鐏遍柛鐘崇墵楠炲啫顭ㄩ崘鐐缓闂佺硶鍓濋…鍥汲閵壯呯＝闁稿本鐟ㄩ澶愭煕鐎ｎ偅宕岄柡灞剧☉閻ｆ繈鍩€椤掑嫬纾婚柣鎰劋閸嬪倹绻涢崱妯诲鞍闁绘挻鐟﹂妵鍕冀閵娧€濮囩紓浣瑰劶鐏忔瑩骞冮纰辨僵闁煎摜顣介幏娲⒑閸︻収鐒炬繛瀵稿厴閸╁﹪寮撮悢绋垮伎婵犵數濮撮崐鑽ょ矓閻戞﹩娈介柣鎰皺婢э箑鈹戦埄鍐╁€愬┑锛勫厴婵偓闁斥晛鍟鎴︽⒒閸屾瑧顦﹂柟娴嬧偓瓒佹椽鏁冮崒姘憋紱闂侀€炲苯澧撮柡灞剧〒閳ь剨缍嗛崑鍛焊椤撱垺鎳氶柡宥庡幗閻撴洘绻涢幋婵嗚埞闁哄绋戦湁闁绘ê鍟垮ù顔芥叏婵犲啯銇濇俊顐㈠暙閳藉娼忛妸鎰╁灲濮婃椽宕崟顒€娅ら梺鐑╂櫓閸ㄥ爼鐛崱娆庢勃閺夌偞瀵уΛ鍐ㄧ暦閵娾晩鏁婇柟顖嗗啯杈堟繝鐢靛Х閺佸憡绻涢埀顒佺箾娴ｅ啿鍚樺☉妯锋瀻闁规儳鍟块幆鐐烘⒑闁偛鑻晶鎾煛瀹€瀣ɑ闁诡垱妫冩慨鈧柕蹇婃櫆濞堝綊姊绘担钘夊惞闁哥喎娼″鎻掆槈閵忊晜鏅梺鎸庣箓椤︻垶鏌嬮崶顒佺厸闁搞儮鏅涙禒褔鏌涘Ο缁樺€愭慨濠呮缁瑩骞愭惔銏″缂傚倷绀侀鍡涘箲閸パ呮殾闁挎繂顦獮銏′繆閻愮數甯涢柡鍌楀亾闂傚倷鑳剁划顖炲礉閺嶎兙浜归柛鎰典簽濡垳鎲搁弮鍫濊摕闁挎繂鎲橀弮鈧粭鐔煎炊閵娧勬緬濠德板€楁慨鐑藉磻濞戞娑樷攽閸♀晛娈ㄥ銈嗘磵閸嬫挾鈧娲滈崢褔鍩為幋锕€閱囬柕蹇ョ磿缁夘噣姊婚崒姘偓鐑芥嚄閸洍鈧箓宕奸妷銉ョ彉濡炪倖甯掗崐濠氭儗濞嗘挻鐓欓柣鎴灻悘宥夋煛鐎ｎ偅顥堥柡灞炬礉缁犳稓鈧綆浜栭崑鎾诲冀椤撶偟鍘?/p>')
      callbackResolve?.(code)
    })
    const closeServer = async (): Promise<void> => {
      if (!server.listening) return
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    const abortPromise = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) reject(new Error('ChatGPT login cancelled.'))
      else controller.signal.addEventListener('abort', () => reject(new Error('ChatGPT login cancelled.')), { once: true })
    })
    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('ChatGPT login timed out; please try again.')), timeoutMs)
      timer.unref()
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(1455, '127.0.0.1', () => { server.off('error', reject); resolve() })
      })
      const request = await createOpenAIOAuthRequest({
        clientId: DEFAULT_OPENAI_OAUTH_CLIENT_ID,
        issuer: DEFAULT_OPENAI_OAUTH_ISSUER,
        redirectUri,
        scope: DEFAULT_OPENAI_OAUTH_SCOPE,
        idTokenAddOrganizations: true,
        simplifiedFlow: true
      })
      expectedState = request.state
      const authorizationUrl = new URL(request.authorizationUrl)
      authorizationUrl.searchParams.set('originator', 'codex_cli_rs')
      const { shell } = await import('electron')
      await shell.openExternal(authorizationUrl.toString())
      const code = await Promise.race([callback, timeout, abortPromise])
      const token = await exchangeOpenAIOAuthCode({
        code,
        clientId: DEFAULT_OPENAI_OAUTH_CLIENT_ID,
        issuer: DEFAULT_OPENAI_OAUTH_ISSUER,
        redirectUri,
        codeVerifier: request.codeVerifier,
        signal: controller.signal
      })
      await saveAuthTokens({ token, authFilePath: this.authFilePath })
    } catch (error) {
      if (controller.signal.aborted) throw new Error('ChatGPT login cancelled.')
      if (error instanceof Error && /EADDRINUSE|address already in use/i.test(error.message)) throw new Error('OAuth callback port 1455 is already in use.')
      throw error instanceof Error ? error : new Error('ChatGPT login failed; please try again.')
    } finally {
      controller.abort()
      this.loginAbortController = null
      await closeServer()
    }
  }
}
