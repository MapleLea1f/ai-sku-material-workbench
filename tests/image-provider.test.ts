import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { ChatgptProxyManager } from '../src/main/chatgpt-proxy.ts'
import { normalizeImageForUpload, OpenAiImagesEditsProvider } from '../src/main/images-edits-provider.ts'
import { DEFAULT_CHATGPT_IMAGE_MODEL, DEFAULT_CHATGPT_PROXY_PORT, ProviderConfigStore } from '../src/main/provider-config.ts'
import type { ProviderStatus } from '../src/main/provider.ts'

const encode = (value: string): string => `enc:${Buffer.from(value, 'utf8').toString('base64')}`
const decode = (value: string): string | null => (value.startsWith('enc:') ? Buffer.from(value.slice(4), 'base64').toString('utf8') : null)

async function tempFolder(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'ai-sku-image-provider-test-'))
}

function storeIn(folder: string): ProviderConfigStore {
  return new ProviderConfigStore({
    configPath: () => path.join(folder, 'image-provider.json'),
    authFilePath: () => path.join(folder, 'chatgpt-auth.json'),
    encrypt: encode,
    decrypt: decode
  })
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return address.port
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
}

async function waitForCompleted(provider: OpenAiImagesEditsProvider, externalId: string, timeoutMs = 8000): Promise<ProviderStatus> {
  const deadline = Date.now() + timeoutMs
  let status = await provider.getStatus(externalId)
  while (status.state === 'queued' || status.state === 'processing') {
    if (Date.now() > deadline) break
    await new Promise((resolve) => setTimeout(resolve, 30))
    status = await provider.getStatus(externalId)
  }
  return status
}

test('ProviderConfigStore 默认模拟器，API Key 模式加密保存密钥且不回显明文', async () => {
  const folder = await tempFolder()
  const store = storeIn(folder)
  try {
    const initial = await store.getStatus()
    assert.equal(initial.mode, 'simulated')
    assert.equal(initial.configured, true)

    await store.saveImageProviderSettings({ mode: 'apikey', apiKey: 'sk-secret' })
    const status = await store.getStatus()
    assert.equal(status.mode, 'apikey')
    assert.equal(status.configured, true)
    assert.equal(status.endpointUrl, 'https://tokenx24.com/v1')
    assert.equal(status.model, 'gpt-image-2')

    const active = await store.getActiveImageProviderSettings()
    assert.equal(active?.mode, 'apikey')
    assert.equal(active?.apiKey, 'sk-secret')
    const raw = await fs.readFile(path.join(folder, 'image-provider.json'), 'utf8')
    assert.ok(!raw.includes('sk-secret'), '明文密钥不得写入配置')
    assert.ok(raw.includes('enc:'), '密钥应以加密形式落盘')
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('ProviderConfigStore accepts any valid HTTP endpoint URL', async () => {
  const folder = await tempFolder()
  const store = storeIn(folder)
  try {
    await store.saveImageProviderSettings({ mode: 'apikey', endpointUrl: 'https://example.com/custom/gateway', apiKey: 'sk-test' })
    const status = await store.getStatus()
    assert.equal(status.endpointUrl, 'https://example.com/custom/gateway')
    assert.equal(status.endpointProtocol, 'responses')
    assert.equal(status.fallbackEndpointUrl, null)
    assert.equal(status.fallbackEndpointProtocol, null)
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('ProviderConfigStore ChatGPT 模式不保存密钥，使用默认模型与代理端口', async () => {
  const folder = await tempFolder()
  const store = storeIn(folder)
  try {
    await store.saveImageProviderSettings({ mode: 'chatgpt' })
    const status = await store.getStatus()
    assert.equal(status.mode, 'chatgpt')
    assert.equal(status.configured, true)
    assert.equal(status.model, DEFAULT_CHATGPT_IMAGE_MODEL)
    assert.equal(status.proxyPort, DEFAULT_CHATGPT_PROXY_PORT)
    assert.equal(status.endpointUrl, `http://127.0.0.1:${DEFAULT_CHATGPT_PROXY_PORT}/v1/images/edits`)

    const active = await store.getActiveImageProviderSettings()
    assert.equal(active?.mode, 'chatgpt')
    assert.equal(active?.apiKey, null)
    const raw = await fs.readFile(path.join(folder, 'image-provider.json'), 'utf8')
    assert.ok(!raw.includes('enc:'), 'ChatGPT 模式不应写入任何密钥字段')
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('ProviderConfigStore 拒绝 dall-e-3、无效 Base URL 与非法端口', async () => {
  const folder = await tempFolder()
  const store = storeIn(folder)
  try {
    
    await assert.rejects(() => store.saveImageProviderSettings({ mode: 'apikey', endpointUrl: 'ftp://bad', model: 'gpt-image-2', apiKey: 'sk-x' }), /Endpoint URL/)
    await assert.rejects(() => store.saveImageProviderSettings({ mode: 'apikey', model: 'gpt-image-2' }), /API Key/)
    await assert.rejects(() => store.saveImageProviderSettings({ mode: 'chatgpt', chatgptProxyPort: 99999 }), /端口/)
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('ProviderConfigStore 保存主接口协议与降级接口配置', async () => {
  const folder = await tempFolder()
  const store = storeIn(folder)
  try {
    await store.saveImageProviderSettings({ mode: 'apikey', endpointUrl: 'https://a.example.com/v1/custom', endpointProtocol: 'responses', fallbackEndpointUrl: 'https://b.example.com/v1/edits', fallbackEndpointProtocol: 'edits', apiKey: 'sk-test' })
    const status = await store.getStatus()
    assert.equal(status.endpointUrl, 'https://a.example.com/v1/custom')
    assert.equal(status.endpointProtocol, 'responses')
    assert.equal(status.fallbackEndpointUrl, 'https://b.example.com/v1/edits')
    assert.equal(status.fallbackEndpointProtocol, 'edits')
    const active = await store.getActiveImageProviderSettings()
    assert.equal(active?.endpointProtocol, 'responses')
    assert.equal(active?.fallbackEndpointUrl, 'https://b.example.com/v1/edits')
    assert.equal(active?.fallbackEndpointProtocol, 'edits')
    await assert.rejects(() => store.saveImageProviderSettings({ mode: 'apikey', endpointUrl: 'https://a.example.com/v1', fallbackEndpointUrl: 'https://a.example.com/v1', apiKey: 'sk-test' }), /不能与主接口地址相同/)
    await assert.rejects(() => store.saveImageProviderSettings({ mode: 'apikey', endpointUrl: 'https://a.example.com/v1', fallbackEndpointUrl: 'ftp://bad', apiKey: 'sk-test' }), /Endpoint URL/)
    await store.saveImageProviderSettings({ mode: 'apikey', endpointUrl: 'https://a.example.com/v1', fallbackEndpointUrl: '', apiKey: 'sk-test' })
    assert.equal((await store.getStatus()).fallbackEndpointUrl, null)
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider 以 multipart 调用 /images/edits 并携带 Authorization（API Key 模式）', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  const resultPng = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#884422' } }).png().toBuffer()
  const received: Array<{ headers: Record<string, string | string[] | undefined>; url: string; body: Buffer }> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      received.push({ headers: req.headers, url: req.url ?? '', body: Buffer.concat(chunks) })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: resultPng.toString('base64') }] }))
    })
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({
      mode: 'apikey',
       endpointProtocol: 'edits',
      endpointUrl: `http://127.0.0.1:${port}/v1/images/edits`,
      model: 'gpt-image-1',
      apiKey: 'sk-test',
      chatgptProxyPort: 10531
    })
    const outputPath = path.join(folder, 'out.png')
    const submitted = await provider.submit({
      renderCorrelationId: 'unit-test',
      sourceImagePath: baseline,
      materialReferencePaths: [material],
      prompt: '替换为参考图材质',
      outputPath
    })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'completed')
    assert.equal(received.length, 1)
    assert.equal(received[0].url, '/v1/images/edits')
    assert.equal(received[0].headers.authorization, 'Bearer sk-test')
    assert.ok((received[0].headers['content-type'] ?? '').includes('multipart/form-data'))
    const bodyText = received[0].body.toString('latin1')
    assert.ok(bodyText.includes('name="model"'))
    assert.ok(bodyText.includes('gpt-image-1'))
    assert.ok(bodyText.includes('baseline.png'))
    assert.ok(bodyText.includes('material.png'))
    const out = await fs.readFile(outputPath)
    assert.ok(out.equals(resultPng))
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider preserves scene multi-image order for edits', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const scene = path.join(folder, 'scene.png')
  const material = path.join(folder, 'material.png')
  const product = path.join(folder, 'product.png')
  const detail = path.join(folder, 'detail.png')
  await Promise.all([fs.writeFile(scene, png), fs.writeFile(material, png), fs.writeFile(product, png), fs.writeFile(detail, png)])
  let requestBody = ''
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      requestBody = Buffer.concat(chunks).toString('latin1')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
    })
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({ mode: 'apikey', endpointProtocol: 'edits', endpointUrl: 'http://127.0.0.1:' + port + '/v1/images/edits', model: 'gpt-image-2', apiKey: 'sk-test', chatgptProxyPort: 10531 })
    const submitted = await provider.submit({ renderCorrelationId: 'unit-test-scene-order', sourceImagePath: scene, sourceImageRole: 'scene', materialReferencePaths: [material], productReferencePaths: [product, detail], prompt: 'replace scene product material', outputPath: path.join(folder, 'out.png') })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'completed')
    assert.ok(requestBody.indexOf('0_scene.png') < requestBody.indexOf('1_material.png'))
    assert.ok(requestBody.indexOf('1_material.png') < requestBody.indexOf('2_product.png'))
    assert.ok(requestBody.indexOf('2_product.png') < requestBody.indexOf('3_product.png'))
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider ChatGPT 模式不发送 Authorization，并支持 URL 结果下载', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  await fs.writeFile(baseline, png)
  const resultPng = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#884422' } }).png().toBuffer()
  let capturedAuthorization: string | undefined
  const server = createServer((req, res) => {
    if (req.url === '/v1/images/edits') {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        capturedAuthorization = req.headers.authorization
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/result.png` }] }))
      })
      return
    }
    if (req.url === '/result.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end(resultPng)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({
      mode: 'chatgpt',
       endpointProtocol: 'edits',
      endpointUrl: `http://127.0.0.1:${port}/v1/images/edits`,
      model: 'gpt-image-2',
      apiKey: null,
      chatgptProxyPort: port
    })
    const outputPath = path.join(folder, 'out.png')
    const submitted = await provider.submit({
      renderCorrelationId: 'unit-test-chatgpt',
      sourceImagePath: baseline,
      materialReferencePaths: [baseline],
      prompt: '替换为参考图材质',
      outputPath
    })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'completed')
    assert.equal(capturedAuthorization, undefined)
    const out = await fs.readFile(outputPath)
    assert.ok(out.equals(resultPng))
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('ChatgptProxyManager 复用已运行端口；无令牌时不启动代理', async () => {
  const folder = await tempFolder()
  const authPath = path.join(folder, 'auth.json')
  const server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"object":"list","data":[]}')
      return
    }
    res.writeHead(404)
    res.end()
  })
  const port = await listen(server)
  try {
    const manager = new ChatgptProxyManager({ port, authFilePath: authPath, model: 'gpt-image-2' })
    assert.equal(await manager.ensureRunning(), true, '端口已有代理时应直接复用')
    const state = await manager.getState()
    assert.equal(state.proxyRunning, true)
    assert.equal(state.chatgptLoggedIn, false)
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('ChatgptProxyManager 登录态识别与退出登录清理令牌', async () => {
  const folder = await tempFolder()
  const authPath = path.join(folder, 'auth.json')
  try {
    await fs.writeFile(authPath, JSON.stringify({ tokens: { access_token: 'abc', refresh_token: 'def', account_id: 'u1' } }))
    const manager = new ChatgptProxyManager({ port: 1, authFilePath: authPath, model: 'gpt-image-2' })
    assert.equal((await manager.getState()).chatgptLoggedIn, true)
    await manager.logout()
    await assert.rejects(() => fs.access(authPath))
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('ChatgptProxyManager 未运行时可启动内置代理并暴露 /v1/models', async () => {
  const folder = await tempFolder()
  const authPath = path.join(folder, 'auth.json')
  const probe = createServer()
  await listen(probe)
  const port = (probe.address() as { port: number }).port
  await close(probe)
  try {
    await fs.writeFile(authPath, JSON.stringify({ tokens: { access_token: 'fake', refresh_token: 'fake', account_id: 'u1' } }))
    const manager = new ChatgptProxyManager({ port, authFilePath: authPath, model: 'gpt-image-2' })
    assert.equal(await manager.ensureRunning(), true)
    const state = await manager.getState()
    assert.equal(state.proxyRunning, true)
    assert.equal(state.chatgptLoggedIn, true)
    const response = await fetch(`http://127.0.0.1:${port}/v1/models`)
    assert.equal(response.status, 200)
    const payload = (await response.json()) as { data: Array<{ id: string }> }
    assert.deepEqual(payload.data.map((item) => item.id), ['gpt-image-2'])
    await manager.stop()
    assert.equal((await manager.getState()).proxyRunning, false, 'stop 后代理应停止')
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider 按 token 价格表估算费用并解析缓存 token', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  const resultPng = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#884422' } }).png().toBuffer()
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        data: [{ b64_json: resultPng.toString('base64') }],
        usage: {
          input_tokens: 9073,
          input_tokens_details: { cache_write_tokens: 0, cached_tokens: 4224 },
          output_tokens: 211,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 9284
        }
      }))
    })
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({
      mode: 'apikey',
      endpointProtocol: 'edits',
      endpointUrl: 'http://127.0.0.1:' + port + '/v1/images/edits',
      model: 'gpt-image-2',
      apiKey: 'sk-test',
      chatgptProxyPort: 10531,
      priceSheet: { inputPricePer1M: 8, cachedInputPricePer1M: 2, outputPricePer1M: 30 }
    })
    const submitted = await provider.submit({
      renderCorrelationId: 'unit-test-usage',
      sourceImagePath: baseline,
      materialReferencePaths: [material],
      prompt: '替换为参考图材质',
      outputPath: path.join(folder, 'out.png')
    })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'completed')
    assert.equal(status.usage?.inputTokens, 9073)
    assert.equal(status.usage?.cachedInputTokens, 4224)
    assert.equal(status.usage?.outputTokens, 211)
    assert.equal(status.usage?.totalTokens, 9284)
    assert.equal(status.usage?.costKind, 'estimated')
    const expected = (9073 - 4224) * 8 / 1_000_000 + 4224 * 2 / 1_000_000 + 211 * 30 / 1_000_000
    assert.ok(status.usage?.costUsd !== undefined)
    assert.ok(Math.abs((status.usage?.costUsd ?? 0) - expected) < 1e-9, '估算费用应接近 ' + expected + '，实际 ' + String(status.usage?.costUsd))
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider HTTP 错误时返回状态码与 API 错误码', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'The model gpt-image-2 does not support image editing', type: 'invalid_request_error', code: 'unsupported_model' } }))
    })
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({
      mode: 'apikey',
      endpointProtocol: 'edits',
      endpointUrl: 'http://127.0.0.1:' + port + '/v1/images/edits',
      model: 'gpt-image-2',
      apiKey: 'sk-test',
      chatgptProxyPort: 10531
    })
    const submitted = await provider.submit({
      renderCorrelationId: 'unit-test-error',
      sourceImagePath: baseline,
      materialReferencePaths: [material],
      prompt: '替换为参考图材质',
      outputPath: path.join(folder, 'out.png')
    })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'failed')
    assert.ok(status.error, '失败时应带有错误信息')
    assert.ok(status.error?.includes('HTTP 400'), '应包含 HTTP 状态码，实际：' + String(status.error))
    assert.ok(status.error?.includes('unsupported_model'), '应包含 API 错误码，实际：' + String(status.error))
    assert.ok(status.error?.includes('does not support image editing'), '应包含错误描述，实际：' + String(status.error))
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider falls back from Responses HTTP 426 to WebSocket', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  const server = createServer((_req, res) => {
    res.writeHead(426, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'WebSocket upgrade required' } }))
  })
  const port = await listen(server)
  const originalWebSocket = (globalThis as any).WebSocket
  let sentBody: any
  class FakeWebSocket {
    private readonly listeners = new Map<string, Array<(event: any) => void>>()
    addEventListener(type: string, listener: (event: any) => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
      if (type === 'open') queueMicrotask(() => listener({}))
    }
    send(body: string): void {
      sentBody = JSON.parse(body)
      queueMicrotask(() => this.listeners.get('message')?.forEach((listener) => listener({ data: JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'image_generation_call', result: png.toString('base64') }] } }) })))
    }
    close(): void {}
  }
  ;(globalThis as any).WebSocket = FakeWebSocket
  try {
    const provider = new OpenAiImagesEditsProvider({ mode: 'apikey', endpointProtocol: 'responses', endpointUrl: 'http://127.0.0.1:' + port + '/v1/responses', model: 'gpt-image-2', apiKey: 'sk-test', chatgptProxyPort: 10531 })
    const submitted = await provider.submit({ renderCorrelationId: 'unit-test-responses-websocket', sourceImagePath: baseline, materialReferencePaths: [material], prompt: 'replace material', outputPath: path.join(folder, 'out.png') })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'completed')
    assert.equal(sentBody.input[0].role, 'user')
    assert.deepEqual(sentBody.tools, [{ type: 'image_generation' }])
    assert.deepEqual(sentBody.tool_choice, { type: 'image_generation' })
    assert.equal(sentBody.stream, false)
    assert.equal(sentBody.input[0].content[0].type, 'input_text')
    assert.equal(sentBody.input[0].content[1].type, 'input_image')
    assert.ok(await fs.stat(path.join(folder, 'out.png')))
  } finally {
    ;(globalThis as any).WebSocket = originalWebSocket
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider 主接口失败时降级到手工配置的降级接口（responses → edits）', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  const paths: string[] = []
  const server = createServer((req, res) => {
    paths.push(req.url ?? '')
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      if (req.url === '/v1/images/edits') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
        return
      }
      if (req.url === '/v1/responses') {
        res.writeHead(502, { 'Content-Type': 'text/html' })
        res.end('<!doctype html><html><body>Bad gateway</body></html>')
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'not found' } }))
    })
  })
  const port = await listen(server)
  const originalWebSocket = (globalThis as any).WebSocket
  class FailingWebSocket {
    private readonly listeners = new Map<string, Array<(event: any) => void>>()
    addEventListener(type: string, listener: (event: any) => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
      if (type === 'open') queueMicrotask(() => listener({}))
    }
    send(_body: string): void {
      queueMicrotask(() => this.listeners.get('close')?.forEach((listener) => listener({ code: 1013, reason: 'no available account' })))
    }
    close(): void {}
  }
  ;(globalThis as any).WebSocket = FailingWebSocket
  try {
    const provider = new OpenAiImagesEditsProvider({ mode: 'apikey', endpointProtocol: 'responses', endpointUrl: 'http://127.0.0.1:' + port + '/v1/responses', fallbackEndpointUrl: 'http://127.0.0.1:' + port + '/v1/images/edits', fallbackEndpointProtocol: 'edits', model: 'gpt-image-2', apiKey: 'sk-test', chatgptProxyPort: 10531 })
    const submitted = await provider.submit({ renderCorrelationId: 'unit-test-fallback-chain', sourceImagePath: baseline, materialReferencePaths: [material], prompt: 'replace material', outputPath: path.join(folder, 'out.png') })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'completed')
    assert.deepEqual(paths, ['/v1/responses', '/v1/images/edits'])
    assert.ok(await fs.stat(path.join(folder, 'out.png')))
  } finally {
    ;(globalThis as any).WebSocket = originalWebSocket
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider tries user-entered full /responses URL first', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  const paths: string[] = []
  const server = createServer((req, res) => {
    paths.push(req.url ?? '')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ output: [{ type: 'image_generation_call', result: png.toString('base64') }] }))
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({ mode: 'apikey', endpointProtocol: 'responses', endpointUrl: 'http://127.0.0.1:' + port + '/v1/responses', model: 'gpt-image-2', apiKey: 'sk-test', chatgptProxyPort: 10531 })
    const submitted = await provider.submit({ renderCorrelationId: 'unit-test-entered-responses-first', sourceImagePath: baseline, materialReferencePaths: [material], prompt: 'replace material', outputPath: path.join(folder, 'out.png') })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'completed')
    assert.deepEqual(paths, ['/v1/responses'])
    assert.ok(await fs.stat(path.join(folder, 'out.png')))
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider 主接口 500 时降级到手工配置的降级接口', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  const paths: string[] = []
  const server = createServer((req, res) => {
    paths.push(req.url ?? '')
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      if (req.url === '/v1/responses') {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'upstream error' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
    })
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({ mode: 'apikey', endpointProtocol: 'responses', endpointUrl: 'http://127.0.0.1:' + port + '/v1/responses', fallbackEndpointUrl: 'http://127.0.0.1:' + port + '/v1/images/edits', fallbackEndpointProtocol: 'edits', model: 'gpt-image-2', apiKey: 'sk-test', chatgptProxyPort: 10531 })
    const submitted = await provider.submit({ renderCorrelationId: 'unit-test-entered-responses-fallback', sourceImagePath: baseline, materialReferencePaths: [material], prompt: 'replace material', outputPath: path.join(folder, 'out.png') })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'completed')
    assert.deepEqual(paths, ['/v1/responses', '/v1/images/edits'])
    assert.ok(await fs.stat(path.join(folder, 'out.png')))
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider 503 瞬时上游错误会重试并在恢复后完成', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  let attempts = 0
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      attempts += 1
      if (attempts < 3) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'upstream_error', message: 'upstream failed' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
    })
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({
      mode: 'apikey',
      endpointProtocol: 'responses',
      endpointUrl: 'http://127.0.0.1:' + port + '/v1/responses',
      model: 'gpt-image-2',
      apiKey: 'sk-test',
      chatgptProxyPort: 10531
    })
    const submitted = await provider.submit({
      renderCorrelationId: 'unit-test-503-retry',
      sourceImagePath: baseline,
      materialReferencePaths: [material],
      prompt: '替换为参考图材质',
      outputPath: path.join(folder, 'out.png')
    })
    const status = await waitForCompleted(provider, submitted.externalId, 30000)
    assert.equal(status.state, 'completed')
    assert.equal(attempts, 3)
    assert.ok(await fs.stat(path.join(folder, 'out.png')))
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})
test('OpenAiImagesEditsProvider 显式 edits 协议的自定义接口路径仍按 multipart 提交', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  let contentType = ''
  let requestBody = ''
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      contentType = req.headers['content-type'] ?? ''
      requestBody = Buffer.concat(chunks).toString('latin1')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
    })
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({ mode: 'apikey', endpointProtocol: 'edits', endpointUrl: 'http://127.0.0.1:' + port + '/v1/custom-edit-endpoint', fallbackEndpointUrl: null, fallbackEndpointProtocol: null, model: 'gpt-image-2', apiKey: 'sk-test', chatgptProxyPort: 10531 })
    const submitted = await provider.submit({ renderCorrelationId: 'unit-test-custom-edits', sourceImagePath: baseline, materialReferencePaths: [material], prompt: 'replace material', outputPath: path.join(folder, 'out.png') })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'completed')
    assert.ok(contentType.includes('multipart/form-data'), '自定义路径 + 显式 edits 协议应发送 multipart，实际 Content-Type：' + contentType)
    assert.ok(requestBody.includes('name="image"'), 'multipart 首次应使用标准 image 字段')
    assert.ok(requestBody.includes('0_baseline.png') && requestBody.includes('1_material.png'), '应包含 0_baseline 与 1_material 图片')
    assert.ok(!requestBody.includes('"input_image"'), 'edits 协议不应发送 responses JSON 输入')
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider edits 502 后切换到 image[] 字段重试', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  const fieldNames: string[] = []
  let attempts = 0
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      attempts += 1
      const body = Buffer.concat(chunks).toString('latin1')
      fieldNames.push(body.includes('name="image[]"') ? 'image[]' : body.includes('name="image"') ? 'image' : 'unknown')
      if (attempts === 1) {
        res.writeHead(502, { 'Content-Type': 'text/html' })
        res.end('<!doctype html><html><body>Bad Gateway</body></html>')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
    })
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({ mode: 'apikey', endpointProtocol: 'edits', endpointUrl: 'http://127.0.0.1:' + port + '/v1/images/edits', model: 'gpt-image-2', apiKey: 'sk-test', chatgptProxyPort: 10531 })
    const submitted = await provider.submit({ renderCorrelationId: 'unit-test-edits-field-fallback', sourceImagePath: baseline, materialReferencePaths: [material], prompt: 'replace material', outputPath: path.join(folder, 'out.png') })
    const status = await waitForCompleted(provider, submitted.externalId, 30000)
    assert.equal(status.state, 'completed')
    assert.deepEqual(fieldNames, ['image', 'image[]'])
    assert.ok(await fs.stat(path.join(folder, 'out.png')))
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider 降级接口按显式 responses 协议发送 JSON', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  const paths: string[] = []
  let fallbackBody = ''
  const server = createServer((req, res) => {
    paths.push(req.url ?? '')
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      if (req.url === '/v1/edits-endpoint') {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'upstream error' } }))
        return
      }
      fallbackBody = Buffer.concat(chunks).toString('utf8')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ output: [{ type: 'image_generation_call', result: png.toString('base64') }] }))
    })
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({ mode: 'apikey', endpointProtocol: 'edits', endpointUrl: 'http://127.0.0.1:' + port + '/v1/edits-endpoint', fallbackEndpointUrl: 'http://127.0.0.1:' + port + '/v1/custom-responses', fallbackEndpointProtocol: 'responses', model: 'gpt-image-2', apiKey: 'sk-test', chatgptProxyPort: 10531 })
    const submitted = await provider.submit({ renderCorrelationId: 'unit-test-fallback-responses', sourceImagePath: baseline, materialReferencePaths: [material], prompt: 'replace material', outputPath: path.join(folder, 'out.png') })
    const status = await waitForCompleted(provider, submitted.externalId)
    assert.equal(status.state, 'completed')
    assert.deepEqual(paths, ['/v1/edits-endpoint', '/v1/custom-responses'])
    const parsed = JSON.parse(fallbackBody) as { input: Array<{ role: string; content: Array<{ type: string }> }>; tools: Array<{ type: string }> }
    assert.equal(parsed.input[0].role, 'user')
    assert.deepEqual(parsed.tools, [{ type: 'image_generation' }])
    assert.ok(parsed.input[0].content.some((item) => item.type === 'input_image'), '降级接口应发送 responses JSON input_image')
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('OpenAiImagesEditsProvider 502 HTML 错误页时返回可读提示而非原始 HTML', async () => {
  const folder = await tempFolder()
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png().toBuffer()
  const baseline = path.join(folder, 'baseline.png')
  const material = path.join(folder, 'material.png')
  await Promise.all([fs.writeFile(baseline, png), fs.writeFile(material, png)])
  const htmlBody = '<!doctype html><html lang="en"><head><title>Server error</title></head><body>Bad gateway</body></html>'
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      res.writeHead(502, { 'Content-Type': 'text/html' })
      res.end(htmlBody)
    })
  })
  const port = await listen(server)
  try {
    const provider = new OpenAiImagesEditsProvider({
      mode: 'apikey',
      endpointProtocol: 'edits',
      endpointUrl: 'http://127.0.0.1:' + port + '/v1/images/edits',
      model: 'gpt-image-2',
      apiKey: 'sk-test',
      chatgptProxyPort: 10531
    })
    const submitted = await provider.submit({
      renderCorrelationId: 'unit-test-502-html',
      sourceImagePath: baseline,
      materialReferencePaths: [material],
      prompt: '替换为参考图材质',
      outputPath: path.join(folder, 'out.png')
    })
    const status = await waitForCompleted(provider, submitted.externalId, 30000)
    assert.equal(status.state, 'failed')
    assert.ok(status.error, '失败时应带有错误信息')
    assert.ok(status.error?.includes('HTTP 502'), '应包含 HTTP 状态码，实际：' + String(status.error))
    assert.ok(!/<html|<!doctype/i.test(status.error ?? ''), '不应把原始 HTML 拼进错误信息')
    assert.ok(status.error?.includes('服务端错误页'), '应包含可读提示，实际：' + String(status.error))
  } finally {
    await close(server)
    await fs.rm(folder, { recursive: true, force: true })
  }
})

test('normalizeImageForUpload 将超过 1536px 的大图压缩后再上传', async () => {
  const folder = await tempFolder()
  const bigPath = path.join(folder, 'big.png')
  await sharp({ create: { width: 3200, height: 2400, channels: 3, background: '#884422' } }).png().toBuffer().then((buf) => fs.writeFile(bigPath, buf))
  try {
    const result = await normalizeImageForUpload(bigPath)
    const metadata = await sharp(result.buffer).metadata()
    assert.ok((metadata.width ?? 0) <= 1536, '宽度应被压缩到 1536 以内，实际：' + String(metadata.width))
    assert.ok((metadata.height ?? 0) <= 1536, '高度应被压缩到 1536 以内，实际：' + String(metadata.height))
    assert.equal(metadata.width, 1536)
    assert.equal(metadata.height, 1152)
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
})
