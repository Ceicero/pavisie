import type { ZodFastifyInstance } from '../lib/http';
import { z } from 'zod';
import {
  AppError,
  AuditAction,
  NotFoundError,
  ValidationError,
  buildPaginated,
  paginate,
} from '@pavisie/core';
import { defaultRetentionPolicy, type DataRequest } from '@pavisie/database';
import type { DataRequestDto, Paginated, RetentionPolicyDto } from '@pavisie/types';
import { writeDashboardAudit } from '../lib/audit';
import { toDataRequestDto, toRetentionPolicyDto } from '../lib/dto';
import { requireGuildAccess } from '../lib/guild-access';
import { guildIdParamSchema, paginationQuerySchema } from '../lib/schemas';

const dataRequestParamSchema = guildIdParamSchema.extend({ requestId: z.string().min(1) });

// Body keys match `RetentionPolicyDto` (what GET returns and what apps/dashboard's useUpdateRetention sends),
// not the underlying Prisma `DataRetentionPolicy` column names directly — mapped onto those columns below.
const retentionPatchSchema = z.object({
  auditLogRetentionDays: z.number().int().min(1).max(3650).optional(),
  logRetentionDays: z.number().int().min(1).max(3650).optional(),
  moderationRetentionDays: z.number().int().min(1).max(3650).nullable().optional(),
  automodEventRetentionDays: z.number().int().min(1).max(3650).optional(),
  ticketTranscriptRetentionDays: z.number().int().min(1).max(3650).optional(),
  levelInactivityRetentionDays: z.number().int().min(1).max(3650).nullable().optional(),
  analyticsRetentionDays: z.number().int().min(1).max(3650).optional(),
});

const deleteBodySchema = z.object({ confirm: z.string().min(1) });

const QUEUE_ADD_TIMEOUT_MS = 5000;

/** Rejects if `add` hasn't settled in time: the shared Redis client retries forever, so an outage never rejects by itself. */
async function addWithTimeout(add: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('Timed out adding the job to the queue.')),
      QUEUE_ADD_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([add, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Records a data request together with its audit row, then queues the job that carries it out.
 *
 * The job is added only after the transaction commits: a deletion must never run without its request having been
 * recorded, and the worker must be able to find the row it is given. If the add is rejected or times out, the
 * request is marked FAILED, and the worker refuses FAILED requests (`claimDataRequest` in
 * `apps/bot/src/host/data-requests.ts`), so a late add can't carry out a request the admin was told had failed.
 * Not covered: the API process dying between the commit and the add leaves the request PENDING.
 */
async function submitDataRequest(
  app: ZodFastifyInstance,
  input: { guildId: string; requestedBy: string; type: 'EXPORT' | 'DELETE' },
): Promise<DataRequest> {
  const { guildId, requestedBy, type } = input;

  const row = await app.prisma.$transaction(async (tx) => {
    const created = await tx.dataRequest.create({
      data: { guildId, type, status: 'PENDING', requestedBy },
    });
    await writeDashboardAudit(tx, {
      guildId,
      actorId: requestedBy,
      action: type === 'EXPORT' ? AuditAction.DataExportRequest : AuditAction.DataDeleteRequest,
      targetType: 'data_request',
      targetId: created.id,
    });
    return created;
  });

  try {
    await addWithTimeout(
      app.queues
        .dataRequests()
        .add(type === 'EXPORT' ? 'export' : 'delete', { requestId: row.id, guildId, requestedBy }),
    );
  } catch (err) {
    app.log.error({ err, guildId, requestId: row.id, type }, 'privacy: failed to queue a data request');
    const failed = await app.prisma.dataRequest.updateMany({
      where: { id: row.id, guildId, status: 'PENDING' },
      data: { status: 'FAILED', error: 'The request could not be queued.' },
    });
    // No longer PENDING: the job did reach Redis and a worker has already started it, so the request was accepted.
    if (failed.count === 0) return row;
    throw new AppError(
      'data_request_not_queued',
      'Your request could not be queued right now. Please try again in a few minutes.',
      { status: 503, expose: true },
    );
  }

  return row;
}

/** `/guilds/:guildId/privacy` — retention policy, and data export/delete requests (ARCHITECTURE.md §10). */
export default async function privacyRoutes(app: ZodFastifyInstance): Promise<void> {
  app.get(
    '/:guildId/privacy/retention',
    { schema: { params: guildIdParamSchema }, preHandler: requireGuildAccess() },
    async (request): Promise<RetentionPolicyDto> => {
      const guildId = request.guildId!;
      const row = await app.prisma.dataRetentionPolicy.upsert({
        where: { guildId },
        create: { guildId, ...defaultRetentionPolicy },
        update: {},
      });
      return toRetentionPolicyDto(row);
    },
  );

  app.put(
    '/:guildId/privacy/retention',
    { schema: { params: guildIdParamSchema, body: retentionPatchSchema }, preHandler: requireGuildAccess() },
    async (request): Promise<RetentionPolicyDto> => {
      const guildId = request.guildId!;
      const session = request.session!;
      const {
        auditLogRetentionDays,
        logRetentionDays,
        moderationRetentionDays,
        automodEventRetentionDays,
        ticketTranscriptRetentionDays,
        levelInactivityRetentionDays,
        analyticsRetentionDays,
      } = request.body;
      const data = {
        ...(auditLogRetentionDays !== undefined && { auditLogDays: auditLogRetentionDays }),
        ...(logRetentionDays !== undefined && { logEventDays: logRetentionDays }),
        ...(moderationRetentionDays !== undefined && { moderationCaseDays: moderationRetentionDays }),
        ...(automodEventRetentionDays !== undefined && { automodEventDays: automodEventRetentionDays }),
        ...(ticketTranscriptRetentionDays !== undefined && {
          ticketTranscriptDays: ticketTranscriptRetentionDays,
        }),
        ...(levelInactivityRetentionDays !== undefined && {
          levelInactivityDays: levelInactivityRetentionDays,
        }),
        ...(analyticsRetentionDays !== undefined && { analyticsDays: analyticsRetentionDays }),
      };

      const after = await app.prisma.$transaction(async (tx) => {
        const before = await tx.dataRetentionPolicy.upsert({
          where: { guildId },
          create: { guildId, ...defaultRetentionPolicy },
          update: {},
        });
        const updated = await tx.dataRetentionPolicy.update({
          where: { guildId },
          data: { ...data, updatedBy: session.userId },
        });
        await writeDashboardAudit(tx, {
          guildId,
          actorId: session.userId,
          action: AuditAction.RetentionUpdate,
          targetType: 'data_retention_policy',
          targetId: guildId,
          before,
          after: updated,
        });
        return updated;
      });

      return toRetentionPolicyDto(after);
    },
  );

  app.post(
    '/:guildId/data/export',
    { schema: { params: guildIdParamSchema }, preHandler: requireGuildAccess() },
    async (request, reply): Promise<DataRequestDto> => {
      const guildId = request.guildId!;
      const session = request.session!;

      const row = await submitDataRequest(app, { guildId, requestedBy: session.userId, type: 'EXPORT' });

      reply.status(202);
      return toDataRequestDto(row);
    },
  );

  app.post(
    '/:guildId/data/delete',
    { schema: { params: guildIdParamSchema, body: deleteBodySchema }, preHandler: requireGuildAccess() },
    async (request, reply): Promise<DataRequestDto> => {
      const guildId = request.guildId!;
      const session = request.session!;
      const guild = await app.prisma.guild.findUnique({ where: { id: guildId } });
      const expected = [guild?.name, guildId].filter(Boolean);
      if (!expected.some((value) => value === request.body.confirm)) {
        throw new ValidationError("Confirmation phrase must exactly match this server's name or id.");
      }

      const row = await submitDataRequest(app, { guildId, requestedBy: session.userId, type: 'DELETE' });

      reply.status(202);
      return toDataRequestDto(row);
    },
  );

  app.get(
    '/:guildId/data/requests',
    {
      schema: { params: guildIdParamSchema, querystring: paginationQuerySchema },
      preHandler: requireGuildAccess(),
    },
    async (request): Promise<Paginated<DataRequestDto>> => {
      const guildId = request.guildId!;
      const { cursor, limit: rawLimit } = request.query;
      const { limit, offset } = paginate({ cursor, limit: rawLimit });
      const rows = await app.prisma.dataRequest.findMany({
        where: { guildId },
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit + 1,
      });
      return buildPaginated(rows.map(toDataRequestDto), limit, offset);
    },
  );

  app.get(
    '/:guildId/data/requests/:requestId/download',
    { schema: { params: dataRequestParamSchema }, preHandler: requireGuildAccess() },
    async (request, reply) => {
      const { guildId, requestId } = request.params;

      const dataRequest = await app.prisma.dataRequest.findFirst({
        where: { id: requestId, guildId, type: 'EXPORT' },
      });
      if (!dataRequest) throw new NotFoundError('That export could not be found.');
      if (dataRequest.status !== 'DONE') throw new ValidationError('That export is not ready yet.');
      if (dataRequest.resultExpiresAt && dataRequest.resultExpiresAt.getTime() < Date.now()) {
        throw new ValidationError('This export link has expired. Request a new export.');
      }

      const blob = await app.prisma.dataExportBlob.findUnique({ where: { requestId } });
      if (!blob) throw new NotFoundError('That export could not be found.');

      // Exports contain member data for the whole server — record who pulled one so other admins can see it.
      await writeDashboardAudit(app.prisma, {
        guildId,
        actorId: request.session!.userId,
        action: AuditAction.DataExportDownload,
        targetType: 'data_request',
        targetId: requestId,
      });

      reply.header('Content-Type', 'application/json; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="pavisie-export-${guildId}.json"`);
      return blob.content;
    },
  );
}
