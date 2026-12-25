import { z } from 'zod';

export const amountSchema = z.number()
  .min(0, "Beloppet kan inte vara negativt")
  .max(1000000000, "Beloppet är orimligt stort");

export const accountSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1, "Kontonamn kan inte vara tomt").max(100, "Kontonamn för långt"),
  type: z.enum(['shared', 'person']),
  transferMethod: z.enum(['swish', 'transfer', 'none']).optional()
});

export const intervalSchema = z.enum(['all', 'odd', 'even', 'custom']);

export const customSplitSchema = z.record(
  z.string().min(1),
  z.number().min(0, "Andel kan inte vara negativ").max(100, "Andel kan inte överstiga 100%")
);

const validateMonthRange = (
  data: { startMonth?: string; endMonth?: string },
  ctx: z.RefinementCtx
) => {
  if (data.startMonth && data.endMonth && data.startMonth > data.endMonth) {
    ctx.addIssue({
      code: 'custom',
      path: ['endMonth'],
      message: 'Startmånad kan inte vara efter stoppmånad'
    });
  }
};

export const billBaseSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1, "Räkningsnamn kan inte vara tomt").max(100, "Räkningsnamn för långt"),
  defaultAmount: amountSchema,
  interval: intervalSchema,
  customMonths: z.array(z.number().min(1).max(12)).optional(),
  warnIfZero: z.boolean().optional(),
  isLoan: z.boolean().optional(),
  totalDebt: amountSchema.optional(),
  fixedFee: amountSchema.optional(),
  isArchived: z.boolean().optional(),
  startMonth: z.string().optional(),
  endMonth: z.string().optional()
});

export const billSchema = billBaseSchema.extend({
  accountId: z.string().min(1, "Ett konto måste väljas"),
  splitType: z.string().min(1),
  customSplit: customSplitSchema.optional(),
  isAutoTransfer: z.string().optional()
}).superRefine((data, ctx) => {
  validateMonthRange(data, ctx);
  if (data.splitType === 'custom') {
    const entries = Object.values(data.customSplit || {});
    if (entries.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['customSplit'],
        message: 'Anpassad fördelning måste anges'
      });
      return;
    }
    const sum = Math.round(entries.reduce((acc, v) => acc + v, 0) * 100) / 100;
    if (sum !== 100) {
      ctx.addIssue({
        code: 'custom',
        path: ['customSplit'],
        message: 'Anpassad fördelning måste summera till exakt 100%'
      });
    }
  }
});

export const privateBillSchema = billBaseSchema.extend({
  userId: z.string().min(1),
  isShared: z.boolean().optional()
}).superRefine(validateMonthRange);

// Helper functions for easy validation without throwing
export const safeParseAmount = (val: unknown) => amountSchema.safeParse(val);
export const safeParseAccount = (val: unknown) => accountSchema.safeParse(val);
export const safeParseBill = (val: unknown) => billSchema.safeParse(val);
export const safeParsePrivateBill = (val: unknown) => privateBillSchema.safeParse(val);
