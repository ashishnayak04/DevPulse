const { z } = require('zod');
const { isValidHttpTarget } = require('../../lib/public-http-target');

const webhookType = z.enum(['GENERIC', 'SLACK', 'DISCORD']).default('GENERIC');

const urlValidation = z
  .string()
  .url('Must be a valid URL')
  .refine(isValidHttpTarget, 'Use a public HTTP(S) URL without embedded credentials');

const createWebhookSchema = z.object({
  url: urlValidation,
  type: webhookType,
});

const updateWebhookSchema = z.object({
  url: urlValidation.optional(),
  type: z.enum(['GENERIC', 'SLACK', 'DISCORD']).optional(),
});

module.exports = { createWebhookSchema, updateWebhookSchema };
