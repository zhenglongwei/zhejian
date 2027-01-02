const { z } = require('zod');
const { REMINDER_TYPE_KEYS, NOTE_MAX, TITLE_MAX, RESULT_NOTE_MAX } = require('../domain/reminder');

const dueAtField = z.union([z.string().trim().max(40), z.number()]).optional();
const mileageField = z.union([z.number(), z.string().trim().max(12), z.null()]).optional();
const notifyField = z.array(z.union([z.number(), z.string().trim().max(4)])).max(8).optional();

const createReminderSchema = z.object({
  type: z.enum(REMINDER_TYPE_KEYS),
  orderId: z.string().trim().max(191).optional().default(''),
  vehicleId: z.string().trim().max(191).optional().default(''),
  plate: z.string().trim().max(20).optional().default(''),
  dueAt: dueAtField,
  dueMileage: mileageField,
  notifyBefore: notifyField,
  note: z.string().trim().max(NOTE_MAX, `备注不能超过 ${NOTE_MAX} 个字`).optional().default(''),
  title: z.string().trim().max(TITLE_MAX, `标题不能超过 ${TITLE_MAX} 个字`).optional().default(''),
  recipientEmployeeId: z.string().trim().max(191).optional()
});

const updateReminderSchema = z.object({
  dueAt: dueAtField,
  dueMileage: mileageField,
  notifyBefore: notifyField,
  note: z.string().trim().max(NOTE_MAX, `备注不能超过 ${NOTE_MAX} 个字`).optional(),
  title: z.string().trim().max(TITLE_MAX, `标题不能超过 ${TITLE_MAX} 个字`).optional(),
  recipientEmployeeId: z.string().trim().max(191).optional()
});

const completeReminderSchema = z.object({
  resultNote: z.string().trim().max(RESULT_NOTE_MAX, `跟进记录不能超过 ${RESULT_NOTE_MAX} 个字`).optional().default('')
});

const ignoreReminderSchema = z.object({
  reason: z.string().trim().max(RESULT_NOTE_MAX, `原因不能超过 ${RESULT_NOTE_MAX} 个字`).optional().default('')
});

module.exports = {
  createReminderSchema,
  updateReminderSchema,
  completeReminderSchema,
  ignoreReminderSchema
};
