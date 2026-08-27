import { z } from 'zod';

export const captureModeSchema = z.enum(['full', 'region']);
export type CaptureMode = z.infer<typeof captureModeSchema>;

export const captureSourceSchema = z.object({
  tabId: z.number().int().positive(),
  url: z.string(),
  title: z.string(),
  capturedAt: z.string(),
  mode: captureModeSchema,
  width: z.number().positive(),
  height: z.number().positive(),
});

export type CaptureSource = z.infer<typeof captureSourceSchema>;

export const captureRecordSchema = captureSourceSchema.extend({
  id: z.string().min(1),
  imageDataUrl: z.string().min(1),
});

export type CaptureRecord = z.infer<typeof captureRecordSchema>;

export const regionRectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
  devicePixelRatio: z.number().positive(),
});

export type RegionRect = z.infer<typeof regionRectSchema>;

export const pageMetricsSchema = z.object({
  scrollWidth: z.number().nonnegative(),
  scrollHeight: z.number().nonnegative(),
  viewportWidth: z.number().positive(),
  viewportHeight: z.number().positive(),
  devicePixelRatio: z.number().positive(),
  scrollX: z.number(),
  scrollY: z.number(),
});

export type PageMetrics = z.infer<typeof pageMetricsSchema>;

export const exportFormatSchema = z.enum(['jpeg', 'png', 'pdf']);
export type ExportFormat = z.infer<typeof exportFormatSchema>;

export const qualityPresetSchema = z.enum(['compact', 'balanced', 'ocr']);
export type QualityPreset = z.infer<typeof qualityPresetSchema>;

export const messageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('OPEN_URL'), url: z.string().min(1) }),
  z.object({ type: z.literal('CAPTURE_FULL') }),
  z.object({ type: z.literal('CAPTURE_REGION') }),
  z.object({ type: z.literal('REGION_SELECTED'), rect: regionRectSchema }),
  z.object({ type: z.literal('REGION_CANCELLED') }),
  z.object({ type: z.literal('GET_CAPTURE'), id: z.string().min(1) }),
  z.object({ type: z.literal('GET_PAGE_METRICS') }),
  z.object({
    type: z.literal('SCROLL_TO'),
    x: z.number(),
    y: z.number(),
  }),
  z.object({ type: z.literal('PREPARE_CAPTURE') }),
  z.object({ type: z.literal('RESTORE_CAPTURE') }),
  z.object({ type: z.literal('GET_FIXED_CHROME') }),
]);

export type ExtensionMessage = z.infer<typeof messageSchema>;
