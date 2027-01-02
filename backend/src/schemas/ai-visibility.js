'use strict';

const { z } = require('zod');

const confirmQuestionsSchema = z.object({
  questions: z.array(z.object({
    text: z.string().trim().min(1).max(60),
    category: z.enum(['specialty', 'brand', 'service', 'trust', 'custom']).optional().default('service'),
    isCore: z.boolean().optional().default(false)
  })).min(1).max(20)
});

module.exports = {
  confirmQuestionsSchema
};
