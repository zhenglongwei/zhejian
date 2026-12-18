const { z } = require('zod');

const rolesSchema = z.array(z.enum(['owner', 'staff', 'advisor', 'technician', 'tech']))
  .min(1, '请选择一个角色');

const createEmployeeSchema = z.object({
  name: z.string().trim().min(1, '请填写员工姓名').max(40),
  phone: z.string().trim().max(20).optional().default(''),
  roles: rolesSchema
});

const updateEmployeeSchema = z.object({
  name: z.string().trim().min(1, '请填写员工姓名').max(40).optional(),
  phone: z.string().trim().max(20).optional(),
  roles: rolesSchema.optional(),
  status: z.enum(['active', 'disabled']).optional()
}).refine((value) => Object.keys(value).length > 0, '没有需要更新的内容');

module.exports = { createEmployeeSchema, updateEmployeeSchema };
