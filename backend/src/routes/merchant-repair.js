const express = require('express')
const { ok } = require('../lib/response')
const { requireAuth } = require('../middleware/auth')
const { resolveStoreId } = require('../lib/merchant-request')
const repair = require('../services/repair-order.service')
const repairAi = require('../services/repair-ai.service')
const repairInspection = require('../services/repair-inspection.service')

const router = express.Router()

function ctx(req) {
  return {
    storeId: resolveStoreId(req),
    merchantId: req.auth.merchantId,
    storeName: req.auth.storeName || '',
    actorRole: 'merchant',
    actorName: req.auth.merchantName || req.auth.nickname || req.auth.name || '',
  }
}

router.get('/service-albums/:albumId/repair', requireAuth(['merchant']), async (req, res, next) => {
  try {
    const view = await repair.getRepairView(req.params.albumId, ctx(req))
    return ok(res, view)
  } catch (e) {
    next(e)
  }
})

router.put('/service-albums/:albumId/repair/order', requireAuth(['merchant']), async (req, res, next) => {
  try {
    const order = await repair.updateOrder(req.params.albumId, req.body || {}, ctx(req))
    return ok(res, order)
  } catch (e) {
    next(e)
  }
})

router.put('/service-albums/:albumId/repair/order/intake', requireAuth(['merchant']), async (req, res, next) => {
  try {
    const order = await repair.updateIntake(req.params.albumId, req.body || {}, ctx(req))
    return ok(res, order)
  } catch (e) {
    next(e)
  }
})

router.put('/service-albums/:albumId/repair/order/interview', requireAuth(['merchant']), async (req, res, next) => {
  try {
    const order = await repair.updateInterview(req.params.albumId, req.body || {}, ctx(req))
    return ok(res, order)
  } catch (e) {
    next(e)
  }
})

router.put(
  '/service-albums/:albumId/repair/order/authorization',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const order = await repair.requestAuthorization(req.params.albumId, req.body || {}, ctx(req))
      return ok(res, order)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/order/authorization/cancel',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const order = await repair.cancelAuthorization(req.params.albumId, ctx(req))
      return ok(res, order)
    } catch (e) {
      next(e)
    }
  },
)

router.put(
  '/service-albums/:albumId/repair/order/inspection',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const issues = await repair.saveInspection(req.params.albumId, req.body || {}, ctx(req))
      return ok(res, issues)
    } catch (e) {
      next(e)
    }
  },
)

router.put(
  '/service-albums/:albumId/repair/order/feasibility',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const order = await repair.saveFeasibility(req.params.albumId, req.body || {}, ctx(req))
      return ok(res, order)
    } catch (e) {
      next(e)
    }
  },
)

router.put(
  '/service-albums/:albumId/repair/order/restoration',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const order = await repair.saveRestoration(req.params.albumId, req.body || {}, ctx(req))
      return ok(res, order)
    } catch (e) {
      next(e)
    }
  },
)

router.post('/service-albums/:albumId/repair/issues', requireAuth(['merchant']), async (req, res, next) => {
  try {
    const issue = await repair.createIssue(req.params.albumId, req.body || {}, ctx(req))
    return ok(res, issue)
  } catch (e) {
    next(e)
  }
})

router.put(
  '/service-albums/:albumId/repair/issues/:issueId',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const issue = await repair.updateIssue(
        req.params.albumId,
        req.params.issueId,
        req.body || {},
        ctx(req),
      )
      return ok(res, issue)
    } catch (e) {
      next(e)
    }
  },
)

router.delete(
  '/service-albums/:albumId/repair/issues/:issueId',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const result = await repair.deleteIssue(req.params.albumId, req.params.issueId, ctx(req))
      return ok(res, result)
    } catch (e) {
      next(e)
    }
  },
)

router.post('/service-albums/:albumId/repair/quotes', requireAuth(['merchant']), async (req, res, next) => {
  try {
    const quote = await repair.createQuote(req.params.albumId, req.body || {}, ctx(req))
    return ok(res, quote)
  } catch (e) {
    next(e)
  }
})

router.put(
  '/service-albums/:albumId/repair/quotes/:quoteId',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const quote = await repair.updateQuoteDraft(
        req.params.albumId,
        req.params.quoteId,
        req.body || {},
        ctx(req),
      )
      return ok(res, quote)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/quotes/batch-send',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const body = req.body || {}
      const result = await repair.sendQuotesBatch(
        req.params.albumId,
        body.quoteIds || [],
        ctx(req),
      )
      return ok(res, result)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/quotes/:quoteId/send',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const quote = await repair.sendQuote(req.params.albumId, req.params.quoteId, ctx(req))
      return ok(res, quote)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/quotes/:quoteId/cancel',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const quote = await repair.cancelQuote(req.params.albumId, req.params.quoteId, ctx(req))
      return ok(res, quote)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/quotes/:quoteId/decisions',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const body = req.body || {}
      const quote = await repair.decideLines(
        req.params.albumId,
        req.params.quoteId,
        body.decisions || [],
        { ...ctx(req), channel: body.channel || 'merchant', channelNote: body.channelNote || '' },
      )
      return ok(res, quote)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/quotes/:quoteId/confirm',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const body = req.body || {}
      const quote = await repair.confirmQuote(req.params.albumId, req.params.quoteId, {
        ...ctx(req),
        channel: body.channel || 'merchant',
        channelNote: body.channelNote || '',
        decisions: body.decisions || [],
        authNote: body.authNote || '',
      })
      return ok(res, quote)
    } catch (e) {
      next(e)
    }
  },
)

router.put(
  '/service-albums/:albumId/repair/order/final-inspection',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const record = await repair.saveFinalInspection(
        req.params.albumId,
        req.body || {},
        ctx(req),
      )
      return ok(res, record)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/order/certificate',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const certificate = await repair.issueCertificate(
        req.params.albumId,
        req.body || {},
        ctx(req),
      )
      return ok(res, certificate)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/order/settlement/paid',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const record = await repair.confirmSettlementPaid(
        req.params.albumId,
        req.body || {},
        ctx(req),
      )
      return ok(res, record)
    } catch (e) {
      next(e)
    }
  },
)

router.put(
  '/service-albums/:albumId/repair/order/delivery',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const record = await repair.saveDelivery(req.params.albumId, req.body || {}, ctx(req))
      return ok(res, record)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/order/follow-up',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const record = await repair.recordFollowUp(req.params.albumId, req.body || {}, ctx(req))
      return ok(res, record)
    } catch (e) {
      next(e)
    }
  },
)

router.put(
  '/service-albums/:albumId/repair/works/dispatch',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const result = await repair.dispatchWorks(req.params.albumId, req.body || {}, ctx(req))
      return ok(res, result)
    } catch (e) {
      next(e)
    }
  },
)

router.put(
  '/service-albums/:albumId/repair/works/:workId/evidence',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const work = await repair.saveWorkEvidence(
        req.params.albumId,
        req.params.workId,
        req.body || {},
        ctx(req),
      )
      return ok(res, work)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/works/:workId/finish',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const work = await repair.finishWork(
        req.params.albumId,
        req.params.workId,
        req.body || {},
        ctx(req),
      )
      return ok(res, work)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/works/:workId/start',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const work = await repair.startWork(req.params.albumId, req.params.workId, ctx(req))
      return ok(res, work)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/works/:workId/complete',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const body = req.body || {}
      const work = await repair.completeWork(req.params.albumId, req.params.workId, {
        ...ctx(req),
        images: Array.isArray(body.images) ? body.images : undefined,
        evidenceNote: body.evidenceNote || '',
      })
      return ok(res, work)
    } catch (e) {
      next(e)
    }
  },
)

router.post('/service-albums/:albumId/repair/reworks', requireAuth(['merchant']), async (req, res, next) => {
  try {
    const rework = await repair.createRework(req.params.albumId, req.body || {}, ctx(req))
    return ok(res, rework)
  } catch (e) {
    next(e)
  }
})

router.post(
  '/service-albums/:albumId/repair/reworks/:reworkId/done',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const rework = await repair.finishRework(req.params.albumId, req.params.reworkId, ctx(req))
      return ok(res, rework)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/report/generate',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const report = await repair.generateReport(req.params.albumId, {
        ...ctx(req),
        warrantyPeriod: req.body && req.body.warrantyPeriod,
        warrantyNotes: req.body && req.body.warrantyNotes,
        conclusion: req.body && req.body.conclusion,
      })
      return ok(res, report)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/report/deliver',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const report = await repair.deliverReport(req.params.albumId, ctx(req))
      return ok(res, report)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/report/confirm',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const report = await repair.confirmReport(req.params.albumId, ctx(req))
      return ok(res, report)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/follow-up-album',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const result = await repair.createFollowUp(req.params.albumId, req.body || {}, ctx(req))
      return ok(res, result)
    } catch (e) {
      next(e)
    }
  },
)

/* ----------------------------- 检测清单（v1） ----------------------------- */

router.get(
  '/service-albums/:albumId/repair/inspection',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const result = await repairInspection.generateInspection(req.params.albumId, {
        ...ctx(req),
        ownerRequest: req.query && req.query.ownerRequest,
      })
      return ok(res, result)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/inspection/recognize',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const result = await repairInspection.recognizeInspection(req.params.albumId, req.body || {}, ctx(req))
      return ok(res, result)
    } catch (e) {
      next(e)
    }
  },
)

/* ----------------------------- AI 建议（P0） ----------------------------- */

router.get(
  '/service-albums/:albumId/repair/ai',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const list = await repairAi.listRepairAi(req.params.albumId, req.query || {})
      return ok(res, list)
    } catch (e) {
      next(e)
    }
  },
)

router.post(
  '/service-albums/:albumId/repair/ai/:stage',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const result = await repairAi.generateRepairAi(
        req.params.albumId,
        req.params.stage,
        req.body || {},
        ctx(req),
      )
      return ok(res, result)
    } catch (e) {
      next(e)
    }
  },
)

router.patch(
  '/service-albums/:albumId/repair/ai/:suggestionId',
  requireAuth(['merchant']),
  async (req, res, next) => {
    try {
      const body = req.body || {}
      const result = await repairAi.updateRepairAi(
        req.params.albumId,
        req.params.suggestionId,
        body.action,
        ctx(req),
      )
      return ok(res, result)
    } catch (e) {
      next(e)
    }
  },
)

module.exports = router
