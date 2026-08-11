import assert from 'node:assert/strict'
import test from 'node:test'
import { membraneCodeFrom, parseProductCode, replaceMembraneCode } from '../src/shared/domain.ts'

test('product codes support missing process or membrane segments', () => {
  assert.deepEqual(parseProductCode('SJF002-HFK-FZ71'), { moldCode: 'SJF002', processCode: 'HFK', membraneCode: 'FZ71', rawCode: 'SJF002-HFK-FZ71' })
  assert.deepEqual(parseProductCode('SJF002-HFK'), { moldCode: 'SJF002', processCode: 'HFK', membraneCode: null, rawCode: 'SJF002-HFK' })
  assert.deepEqual(parseProductCode('SJF002-FZ71'), { moldCode: 'SJF002', processCode: null, membraneCode: 'FZ71', rawCode: 'SJF002-FZ71' })
  assert.deepEqual(parseProductCode('SJF002'), { moldCode: 'SJF002', processCode: null, membraneCode: null, rawCode: 'SJF002' })
  assert.equal(membraneCodeFrom('SJF002-HFK-FZ72'), 'FZ72')
  assert.equal(membraneCodeFrom('FZ72'), 'FZ72')
  assert.deepEqual(parseProductCode('SJF002-HFK-SZ110'), { moldCode: 'SJF002', processCode: 'HFK', membraneCode: 'SZ110', rawCode: 'SJF002-HFK-SZ110' })
  assert.deepEqual(parseProductCode('SJF002-SZ110'), { moldCode: 'SJF002', processCode: null, membraneCode: 'SZ110', rawCode: 'SJF002-SZ110' })
  assert.equal(membraneCodeFrom('SZ110'), 'SZ110')
  assert.equal(replaceMembraneCode('SJF002-HFK-FZ71', 'SZ110'), 'SJF002-HFK-SZ110')
  assert.equal(replaceMembraneCode('SJF002-HFK-FZ71', 'FZ72'), 'SJF002-HFK-FZ72')
  assert.equal(replaceMembraneCode('SJF002-HFK', 'FZ72'), 'SJF002-HFK-FZ72')
  assert.equal(replaceMembraneCode('SJF002', 'FZ72'), 'SJF002-FZ72')
})
