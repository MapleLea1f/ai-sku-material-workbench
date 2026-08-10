import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyBaselineImage, composePrompt, FIXED_MATERIAL_PROMPT, SCENE_MATERIAL_PROMPT, membraneCodeFrom, parseProductCode, replaceMembraneCode } from '../src/shared/domain.ts'
import { extractCandidateCode, isSupportedImage, safeFileName } from '../src/main/utils.ts'

test('从文件名或路径中提取最后一个候选 SKU 编码', () => {
  assert.equal(extractCandidateCode('资料/SJF001-HFK-FZ71/主图/SJF001-HFK-FZ72.jpg'), 'SJF001-HFK-FZ72')
  assert.equal(extractCandidateCode('没有编码的膜色参考图'), null)
})

test('固定保真提示词始终保留，并拼接用户补充要求', () => {
  assert.equal(composePrompt(''), FIXED_MATERIAL_PROMPT)
  const prompt = composePrompt('保留金属把手原色')
  assert.match(prompt, /不得新增、删除、变形任何产品部件/)
  assert.match(prompt, /补充要求：保留金属把手原色/)
})

test('自动识别截面图、场景图和标准产品图角色', () => {
  assert.equal(classifyBaselineImage('SJF002_截面图.jpg'), 'design')
  assert.equal(classifyBaselineImage('SJF002_场景图1.png'), 'scene')
  assert.equal(classifyBaselineImage('SJF002_45度立面图.png'), 'standard')
  assert.match(composePrompt('', 'scene'), new RegExp(SCENE_MATERIAL_PROMPT.slice(0, 12)))
})

test('仅允许常用图片格式，并清理 Windows 不允许的文件名字符', () => {
  assert.equal(isSupportedImage('sample.JPG'), true)
  assert.equal(isSupportedImage('sample.gif'), false)
  assert.equal(safeFileName('FZ72: 亮面/膜色'), 'FZ72_ 亮面_膜色')
})
