import {
  OFFLINE_RETRY_DELAYS_MINUTES,
  WAKE_LATE_THRESHOLD_MS,
} from '../shared/constants';

export interface ParsedTimeOfDay {
  hours: number;
  minutes: number;
}

export function parseDailyTime(dailyTime: string): ParsedTimeOfDay {
  const m = dailyTime.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { hours: 8, minutes: 0 };
  const hours = Math.min(23, Math.max(0, Number(m[1])));
  const minutes = Math.min(59, Math.max(0, Number(m[2])));
  return { hours, minutes };
}

/**
 * Computes the next local-time timestamp for `HH:MM` safely across DST transitions
 * (never relies on fixed 1440-minute drift intervals).
 */
export function computeNextDailyAlarmTimestamp(
  dailyTime: string,
  now: Date = new Date(),
  jitterMinutes = 0
): number {
  const { hours, minutes } = parseDailyTime(dailyTime);
  const jitterMs = Math.max(0, Math.min(15, jitterMinutes)) * 60_000;
  const candidate = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    hours,
    minutes,
    0,
    0
  );
  if (candidate.getTime() + jitterMs <= now.getTime() + 5_000) {
    // Schedule for tomorrow at the exact same local wall-clock time (+ per-install jitter)
    const tomorrow = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1,
      hours,
      minutes,
      0,
      0
    );
    return tomorrow.getTime() + jitterMs;
  }
  return candidate.getTime() + jitterMs;
}

/**
 * Returns true if today's scheduled local time has already passed and no successful
 * sync has occurred since that scheduled wall-clock time.
 */
export function isMissedTodaysSchedule(
  dailyTime: string,
  lastSuccessAt: number | null,
  now: Date = new Date()
): boolean {
  const { hours, minutes } = parseDailyTime(dailyTime);
  const todayScheduled = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    hours,
    minutes,
    0,
    0
  ).getTime();

  if (now.getTime() < todayScheduled) {
    return false;
  }
  if (lastSuccessAt === null) {
    return true;
  }
  return lastSuccessAt < todayScheduled;
}

/**
 * Detects wake-from-sleep overdue alarm firing (>60s late), where Wi-Fi may still be
 * associating and an immediate fetch would fail offline.
 */
export function isWakeFromSleepAlarm(scheduledTimeMs: number, nowMs = Date.now()): boolean {
  return nowMs - scheduledTimeMs > WAKE_LATE_THRESHOLD_MS;
}

/**
 * Bounded transient offline retry delays: +2m, +10m, +30m (max 3 retries).
 */
export function getNextOfflineRetryDelayMinutes(attemptIndex: number): number | null {
  if (attemptIndex < 0 || attemptIndex >= OFFLINE_RETRY_DELAYS_MINUTES.length) {
    return null;
  }
  return OFFLINE_RETRY_DELAYS_MINUTES[attemptIndex];
}
