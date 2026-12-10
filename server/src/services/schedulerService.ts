import { redis } from "../lib/redis.js";
import { claimDueDeadlinesAtomic } from "../lib/redisScripts.js";

export const TIMERS_ZSET_KEY = "timers:deadlines";

let schedulerInterval: NodeJS.Timeout | null = null;
let isPolling = false;

/**
 * Schedules a deadline in the shared Redis Sorted Set (survives node crashes & works cross-node).
 */
export async function scheduleDeadline(jobKey: string, dueAtMs: number): Promise<void> {
  await redis.zadd(TIMERS_ZSET_KEY, dueAtMs, jobKey);
}

/**
 * Cancels one or more scheduled deadlines across all server instances.
 */
export async function cancelDeadlines(jobKeys: string[]): Promise<void> {
  if (jobKeys.length === 0) return;
  await redis.zrem(TIMERS_ZSET_KEY, ...jobKeys);
}

/**
 * Starts the cluster-safe distributed timer poller.
 * Uses an atomic Lua ZRANGEBYSCORE + ZREM so only ONE server instance processes each expired job.
 */
export function startDeadlineScheduler(
  onJobDue: (jobKey: string) => Promise<void>,
  pollIntervalMs: number = 500
): void {
  stopDeadlineScheduler();

  schedulerInterval = setInterval(async () => {
    if (isPolling) return;
    isPolling = true;

    try {
      const dueJobs = await claimDueDeadlinesAtomic(TIMERS_ZSET_KEY, Date.now(), 25);
      for (const jobKey of dueJobs) {
        try {
          await onJobDue(jobKey);
        } catch (err) {
          console.error(`❌ Error processing scheduled job "${jobKey}":`, err);
        }
      }
    } catch (err) {
      console.error("❌ Deadline scheduler poll error:", err);
    } finally {
      isPolling = false;
    }
  }, pollIntervalMs);

  console.log(`⏱️ Distributed Redis ZSET deadline scheduler started (${pollIntervalMs}ms poll)`);
}

export function stopDeadlineScheduler(): void {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
  }
}
