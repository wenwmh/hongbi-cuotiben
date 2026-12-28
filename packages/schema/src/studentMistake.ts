import { z } from 'zod';
import { id } from './fields.js';

export const snapshotFigureUrl = z.string()
  .regex(/^\/api\/student\/assignments\/[a-zA-Z0-9_-]+\/snapshot-figures\/\d+(?:\?[^#]*)?$/)
  .nullable()
  .optional();

export const studentMistakeSource = z.object({
  classId: id.nullable(),
  className: z.string(),
  assignmentId: id.nullable(),
  assignmentTitle: z.string(),
  questionResultId: id.nullable(),
  questionNo: z.string(),
  page: z.number().int().min(1).nullable(),
  showAnswers: z.boolean(),
});
