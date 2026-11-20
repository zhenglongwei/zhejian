const test = require('node:test')
const assert = require('node:assert/strict')

let pageDefinition
global.Page = (definition) => {
  pageDefinition = definition
}
global.getApp = () => ({ globalData: {} })
const toasts = []
global.wx = {
  getStorageSync: () => '',
  setStorageSync: () => {},
  showToast: (options) => toasts.push(options && options.title),
}
require('./index')

function context(docs, openDoc) {
  return Object.assign(Object.create(pageDefinition), {
    albumId: 'album-test',
    data: { openDoc, ownerFlowDocs: docs },
    setData(patch) {
      this.data = { ...this.data, ...patch }
    },
  })
}

test('交车凭证的相关报告入口在同一层打开，返回时回到交车凭证', () => {
  const finish = {
    id: 'f0',
    kind: 'repair_report',
    title: '交车报告',
    needsConfirm: true,
    reportLinks: [{ nodeId: 'q0', kind: 'quote_confirm', title: '报价单' }],
  }
  const quote = { id: 'q0', kind: 'quote_confirm', title: '报价单', lines: [] }
  const page = context([finish, quote], finish)

  page.onOpenOwnerDocLink({ detail: { nodeId: 'q0' } })
  assert.equal(page.data.openDoc.id, 'q0')
  assert.equal(page.data.openDoc.backTitle, '交车报告')
  assert.equal(quote.backTitle, undefined)

  page.onCloseOwnerDoc()
  assert.equal(page.data.openDoc.id, 'f0')
  assert.equal(page.data.openDoc.backTitle, undefined)

  page.onCloseOwnerDoc()
  assert.equal(page.data.openDoc, null)
})

test('相关报告看不到时留在交车凭证，只提示', () => {
  const finish = { id: 'f0', title: '交车报告' }
  const cancelled = { id: 'c0', title: '报价单', locked: true }
  const page = context([finish, cancelled], finish)

  page.onOpenOwnerDocLink({ detail: { nodeId: 'c0' } })
  assert.equal(page.data.openDoc.id, 'f0')
  page.onCloseOwnerDoc()
  assert.equal(page.data.openDoc, null)
  assert.equal(toasts[toasts.length - 1], '该报告暂不可查看')
})
