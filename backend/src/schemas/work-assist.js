const { z } = require('zod');
const { PHOTO_KINDS, NOTE_MAX, MAX_PHOTOS } = require('../../../constants/work-assist');

// 扫描与归属都允许带上页面正在编辑、尚未保存的内容；不带就按已保存的单据状态判断。
const workAssistItemsSchema = z.array(z.object({
  quoteLineId: z.string().trim().min(1).max(80),
  note: z.string().trim().max(1000).optional().default(''),
  oldPartsStatus: z.enum(['take', 'keep', 'not_applicable', '']).optional().default(''),
  station: z.string().trim().max(40).optional().default(''),
  photos: z.array(z.object({
    url: z.string().trim().min(1).max(2000),
    evidenceKind: z.enum(PHOTO_KINDS)
  })).max(100).optional().default([])
})).max(100).optional().default([]);

const workAssistScanSchema = z.object({
  items: workAssistItemsSchema
});

const workAssistNoteSchema = z.object({
  // 不传则为本单所有可施工项目起草；传了只起草该项目。
  quoteLineId: z.string().trim().max(80).optional().default('')
});

const workAssistAttributeSchema = z.object({
  photos: z.array(z.object({
    clientId: z.string().trim().min(1).max(100),
    url: z.string().trim().min(1).max(2000)
  })).min(1, '请先上传需要归属的照片').max(MAX_PHOTOS),
  items: workAssistItemsSchema
});

const workAssistDecisionSchema = z.object({
  action: z.enum(['accept', 'reject', 'override']),
  note: z.string().trim().max(300, '说明不能超过 300 个字').optional().default(''),
  // 改判时店员自己的处置：说明初稿写改后的说明，照片归属写改后的项目与用途。
  draftNote: z.string().trim().max(NOTE_MAX).optional().default(''),
  quoteLineId: z.string().trim().max(80).optional().default(''),
  evidenceKind: z.enum([...PHOTO_KINDS, '']).optional().default('')
});

module.exports = {
  workAssistScanSchema,
  workAssistNoteSchema,
  workAssistAttributeSchema,
  workAssistDecisionSchema
};
