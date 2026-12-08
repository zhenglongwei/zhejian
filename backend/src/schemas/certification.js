const { z } = require('zod');

const imageKind = z.enum(['license', 'idFront', 'idBack']).optional();

const submitCertificationSchema = z.object({
  licenseImage: imageKind,
  idFrontImage: imageKind,
  idBackImage: imageKind
}).refine((value) => Object.values(value).some(Boolean), '请先上传证件图片');

module.exports = { submitCertificationSchema };
