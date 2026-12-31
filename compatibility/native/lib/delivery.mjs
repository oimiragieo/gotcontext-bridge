import { REASONS } from './outcome.mjs';
import { publicTask } from './tasks.mjs';

/** Public projection only; the durable record and transport receipts stay internal. */
export function publicDelivery(record) {
  const endpoint = ({ kind, id, host_id }) => ({ app: kind, id, ...(host_id ? { host_id } : {}) });
  const error = record.error;
  const receipt = record.receipt;
  const acceptedIntoQueue = record.status === 'submitted' &&
    (receipt?.status === 'queued' || receipt?.queue_id || receipt?.queueId);
  return {
    message_id: record.id, from: endpoint(record.route.from), to: endpoint(record.route.to),
    message: record.message, status: record.status,
    ...(acceptedIntoQueue ? { accepted_into_queue: true } : {}),
    ...(typeof record.manual === 'boolean' ? { manual: record.manual } : {}),
    ...(record.task ? { task: publicTask(record.task) } : {}),
    ...(record.status === 'failed' && Object.hasOwn(REASONS, record.reason ?? '') ? { reason: record.reason, retry: record.retry ?? REASONS[record.reason].retry }
      : ['failed', 'uncertain'].includes(record.status) ? { retry: 'inspect' } : {}),
    created_at: record.createdAt,
    ...(record.updatedAt !== undefined ? { updated_at: record.updatedAt } : {}),
    ...(error !== undefined && error !== null ? { error: typeof error === 'string' ? error
      : typeof error.message === 'string' ? error.message : JSON.stringify(error) } : {}),
  };
}
