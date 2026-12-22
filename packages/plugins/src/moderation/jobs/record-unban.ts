import type { PluginJob } from '../../sdk';
import { ModerationServiceImpl, type RecordUnbanJobData } from '../service';

/**
 * Writes the case and audit row for an unban that Discord applied but the database could not record at the time.
 * Queued by `ModerationServiceImpl.unban()`; a failure is rethrown so BullMQ retries it with backoff.
 */
export const recordUnbanJob: PluginJob<RecordUnbanJobData> = {
  name: 'record-unban',
  async processor(ctx, job) {
    await new ModerationServiceImpl(ctx).recordLiftedBan(job.data);
    ctx.logger.info(
      { guildId: job.data.guildId, caseId: job.data.caseId },
      'moderation: recorded an unban whose case could not be written at the time',
    );
  },
};
