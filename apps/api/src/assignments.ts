import { randomUUID } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import type { Repositories } from '@hongbi/db';
import { publishAssignment, submitAssignment, z } from '@hongbi/schema';
import type { Assignment, PublishAssignment } from '@hongbi/schema';
import { now } from '@hongbi/worker';
import { removeFiles, saveUploads } from './assets.js';
import { bad, deny, exists, one, prefix, requireState, sha256Json } from './context.js';
import type { Actor, Context } from './context.js';

export function assignmentRoutes({ app, workflow, auth, teacher, own, limitUpload }: Context) {
  const { db, storage } = workflow.deps;
  async function authorizeClass(actor: Actor, classId: string) {
    if (actor.role === 'student') {
      if (!(await db.list('memberships', { classId, studentId: actor.id })).length) deny();
    } else {
      own(actor, exists(await db.get('classes', classId)).ownerId);
    }
  }

  async function withFiles<T>(
    dir: string,
    uploads: NonNullable<PublishAssignment['files']>,
    write: (tx: Repositories, save: () => Promise<Assignment['files']>) => Promise<T>,
  ) {
    let saved: Assignment['files'] = [];
    try {
      return await db.transaction((tx) => write(tx, async () => {
        saved = await saveUploads(storage, uploads, dir);
        return saved;
      }));
    } catch (err) {
      await removeFiles(storage, saved);
      throw err;
    }
  }

  app.get(prefix + '/classes/:id/assignments', { schema: { params: one } }, async (req) => {
    const actor = await teacher(req);
    await authorizeClass(actor, req.params.id);
    return (await db.list('assignments', { classId: req.params.id }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });

  app.post(prefix + '/classes/:id/assignments', { schema: { params: one, body: publishAssignment } }, async (req, reply) => {
    const actor = await teacher(req);
    limitUpload(actor.id);
    const classId = req.params.id;
    const { requestId, title, instructions, files } = req.body;
    const assignment = await withFiles('assignments/' + classId, files, async (tx, save) => {
      own(actor, exists(await tx.lock('classes', classId)).ownerId);
      const [existing] = await tx.list('assignments', { classId, requestId });
      const requestFingerprint = sha256Json(req.body);
      if (existing) {
        requireState(existing.requestFingerprint === requestFingerprint, '作业已经发布，请关闭窗口查看已发布的内容');
        return existing;
      }
      return tx.put('assignments', { id: randomUUID(), classId, requestId, requestFingerprint, title, instructions, files: await save(), createdAt: now() });
    });
    return reply.code(201).send(assignment);
  });

  app.get(prefix + '/me/assignments', async (req) => {
    const actor = await auth(req);
    if (actor.role !== 'student') return deny();
    const [memberships, turnIns] = await Promise.all([
      db.list('memberships', { studentId: actor.id }),
      db.list('assignmentTurnIns', { studentId: actor.id }),
    ]);
    const byAssignment = new Map(turnIns.map((s) => [s.assignmentId, s]));
    const groups = await Promise.all(memberships.map(async ({ classId }) => {
      const [room, assignments] = await Promise.all([db.get('classes', classId), db.list('assignments', { classId })]);
      return assignments.map((a) => ({ ...a, className: exists(room).name, submission: byAssignment.get(a.id) ?? null }));
    }));
    return groups.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });

  app.get(prefix + '/assignments/:id/turn-ins', { schema: { params: one } }, async (req) => {
    const actor = await teacher(req);
    const assignment = exists(await db.get('assignments', req.params.id));
    await authorizeClass(actor, assignment.classId);
    return db.list('assignmentTurnIns', { assignmentId: assignment.id });
  });

  app.post(prefix + '/assignments/:id/turn-ins', { schema: { params: one, body: submitAssignment } }, async (req) => {
    const actor = await auth(req);
    if (actor.role !== 'student') return deny();
    limitUpload(actor.id);
    const assignment = exists(await db.get('assignments', req.params.id));
    const { requestId, previousRequestId, answer, files, keepFiles } = req.body;
    let superseded: Assignment['files'] = [];
    const result = await withFiles('turn-ins/' + assignment.id, files, async (tx, save) => {
      const [member] = await tx.list('memberships', { classId: assignment.classId, studentId: actor.id });
      if (!member || !(await tx.lock('memberships', member.id))) return deny();
      const scope = { assignmentId: assignment.id, studentId: actor.id };
      const [previous] = await tx.list('assignmentTurnIns', scope);
      const prev = previous && exists(await tx.lock('assignmentTurnIns', previous.id));
      const requestFingerprint = sha256Json(req.body);
      if (prev?.requestId === requestId) {
        requireState(prev.requestFingerprint === requestFingerprint, '上次答案已提交，请关闭窗口再修改提交');
        return prev;
      }
      requireState((prev?.requestId ?? null) === previousRequestId, '答案已更新，请查看最新提交后再修改');
      const attachments = keepFiles ? prev?.files ?? [] : await save();
      if (!answer && !attachments.length) return bad('请填写答案或上传附件');
      const reviews = prev?.reviews ?? [];
      if (!keepFiles && prev) {
        const retained = new Set(reviews.flatMap((review) => review.files.map((file) => file.key)));
        superseded = prev.files.filter((file) => !retained.has(file.key));
      }
      return tx.put('assignmentTurnIns', {
        ...scope, id: prev?.id ?? randomUUID(), requestId, requestFingerprint, answer, files: attachments, submittedAt: now(), reviews,
      });
    });
    await removeFiles(storage, superseded);
    return result;
  });

  const fileParams = one.extend({ fileId: z.uuid() });
  async function download(reply: FastifyReply, files: Assignment['files'], fileId: string) {
    const file = exists(files.find((f) => f.key.endsWith('/' + fileId)));
    return reply.type(file.mime).header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(file.name))
      .send(await storage.get(file.key));
  }
  app.get(prefix + '/assignments/:id/files/:fileId', { schema: { params: fileParams } }, async (req, reply) => {
    const actor = await auth(req);
    const assignment = exists(await db.get('assignments', req.params.id));
    await authorizeClass(actor, assignment.classId);
    return download(reply, assignment.files, req.params.fileId);
  });
  app.get(prefix + '/turn-ins/:id/files/:fileId', { schema: { params: fileParams } }, async (req, reply) => {
    const actor = await auth(req);
    const turnIn = exists(await db.get('assignmentTurnIns', req.params.id));
    if (actor.role === 'student' && actor.id !== turnIn.studentId) return deny();
    const assignment = exists(await db.get('assignments', turnIn.assignmentId));
    await authorizeClass(actor, assignment.classId);
    return download(reply, [...turnIn.files, ...turnIn.reviews.flatMap((r) => r.files)], req.params.fileId);
  });
}
