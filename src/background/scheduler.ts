import {
  DEFAULT_AUTO_COOLDOWN_HOURS,
  DEFAULT_ONCE_DAILY_RESET_TIME,
  OFFLINE_RETRY_DELAYS_MINUTES,
  ONCE_DAILY_MIN_GAP_MS,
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

/** Per-install jitter is clamped to 0-15 minutes. */
export const MAX_SCHEDULE_JITTER_MINUTES = 15;

function clampJitterMs(jitterMinutes: number | undefined): number {
  const j = Number(jitterMinutes ?? 0);
  if (!Number.isFinite(j)) return 0;
  return Math.max(0, Math.min(MAX_SCHEDULE_JITTER_MINUTES, j)) * 60_000;
}

/** Random per-install jitter (0-10 minutes) so installs don't all hit Moodle at the same minute. */
export function generateScheduleJitterMinutes(random: () => number = Math.random): number {
  return Math.floor(random() * 11);
}

/** True for a well-formed 24-hour `HH:MM` string (what `<input type="time">` emits). */
export function isValidDailyTime(value: string): boolean {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  if (!m) return false;
  return Number(m[1]) <= 23 && Number(m[2]) <= 59;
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
  const jitterMs = clampJitterMs(jitterMinutes);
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
 * Returns true if today's scheduled local time (including the per-install jitter the daily
 * alarm actually uses) has already passed and no successful sync has occurred since then.
 * Ignoring jitter would treat 08:00..08:00+jitter as "missed" and double-sync with the alarm.
 */
export function isMissedTodaysSchedule(
  dailyTime: string,
  lastSuccessAt: number | null,
  now: Date = new Date(),
  jitterMinutes = 0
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
  ).getTime() + clampJitterMs(jitterMinutes);

  if (now.getTime() < todayScheduled) {
    return false;
  }
  if (lastSuccessAt === null) {
    return true;
  }
  return lastSuccessAt < todayScheduled;
}

function getLocalResetTimestamp(now: Date, dayOffset: number, resetTime: string, jitterMinutes: number): number {
  const { hours, minutes } = parseDailyTime(resetTime);
  return (
    new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + dayOffset,
      hours,
      minutes,
      0,
      0
    ).getTime() + clampJitterMs(jitterMinutes)
  );
}

/**
 * Returns the local academic-day key (`YYYY-MM-DD`) anchored at `resetTime` (default `05:00` local).
 * Timestamps between `00:00` and `04:59:59.999` belong to the previous calendar day so late-night
 * study sessions keep their synced list intact until the next 05:00 boundary.
 */
export function getAcademicDayKey(
  now: Date = new Date(),
  resetTime: string = DEFAULT_ONCE_DAILY_RESET_TIME
): string {
  const { hours, minutes } = parseDailyTime(resetTime);
  const todayReset = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    hours,
    minutes,
    0,
    0
  );
  const anchor =
    now.getTime() < todayReset.getTime()
      ? new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
      : now;
  const y = anchor.getFullYear();
  const m = String(anchor.getMonth() + 1).padStart(2, '0');
  const d = String(anchor.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Computes the next alarm timestamp for flexible once-a-day sync (`once_daily`).
 * Anchors to local 05:00 (+ per-install jitter) so late-night work (00:00–04:59) belongs to
 * the previous academic day, and once synced after today's reset it waits until tomorrow's reset.
 */
export function computeNextOnceDailyAlarmTimestamp(
  lastCheckAt: number | null,
  now: Date = new Date(),
  jitterMinutes = 0,
  resetTime: string = DEFAULT_ONCE_DAILY_RESET_TIME
): number {
  const nowMs = now.getTime();
  const todayReset = getLocalResetTimestamp(now, 0, resetTime, jitterMinutes);
  const tomorrowReset = getLocalResetTimestamp(now, 1, resetTime, jitterMinutes);
  const hasLastCheck = lastCheckAt !== null && Number.isFinite(lastCheckAt);

  if (nowMs < todayReset - 5_000) {
    if (hasLastCheck && todayReset - lastCheckAt < ONCE_DAILY_MIN_GAP_MS) {
      return Math.max(todayReset, lastCheckAt + ONCE_DAILY_MIN_GAP_MS);
    }
    return todayReset;
  }

  // After today's 05:00 reset: if a very recent sync (<2h ago, e.g. 04:00 AM) just deferred today's
  // morning slot, schedule right when the 2h grace window ends; otherwise wait until tomorrow's reset.
  if (hasLastCheck && lastCheckAt < todayReset && nowMs - lastCheckAt < ONCE_DAILY_MIN_GAP_MS) {
    return Math.min(tomorrowReset, Math.max(nowMs + 60_000, lastCheckAt + ONCE_DAILY_MIN_GAP_MS));
  }
  return tomorrowReset;
}

/**
 * True when flexible once-a-day sync (`once_daily`) has not yet run for the current academic day
 * (delimited by 05:00 local time + jitter) and at least 2 hours have elapsed since the last sync.
 */
export function isOnceDailyDue(
  lastCheckAt: number | null,
  now: Date = new Date(),
  jitterMinutes = 0,
  resetTime: string = DEFAULT_ONCE_DAILY_RESET_TIME
): boolean {
  if (lastCheckAt === null || !Number.isFinite(lastCheckAt)) {
    return true;
  }
  const nowMs = now.getTime();
  const todayReset = getLocalResetTimestamp(now, 0, resetTime, jitterMinutes);
  const activeDayReset =
    nowMs >= todayReset ? todayReset : getLocalResetTimestamp(now, -1, resetTime, jitterMinutes);

  if (lastCheckAt >= activeDayReset) {
    return false;
  }
  return nowMs - lastCheckAt >= ONCE_DAILY_MIN_GAP_MS;
}

export function clampAutoCooldownHours(hours: number | undefined): number {
  const n = Number(hours ?? DEFAULT_AUTO_COOLDOWN_HOURS);
  if (!Number.isFinite(n)) return DEFAULT_AUTO_COOLDOWN_HOURS;
  return Math.max(1, Math.min(24, Math.round(n)));
}

/**
 * Computes the next smart-auto sync timestamp: `lastCheckAt + cooldownHours (+ per-install jitter)`
 * if still in the future, otherwise `now + cooldownHours (+ jitter)` so background checks stay
 * cleanly bounded while the browser stays open.
 */
export function computeNextAutoAlarmTimestamp(
  lastCheckAt: number | null,
  cooldownHours: number = DEFAULT_AUTO_COOLDOWN_HOURS,
  now: Date = new Date(),
  jitterMinutes = 0
): number {
  const intervalMs = clampAutoCooldownHours(cooldownHours) * 3_600_000 + clampJitterMs(jitterMinutes);
  const nowMs = now.getTime();
  if (lastCheckAt !== null && Number.isFinite(lastCheckAt) && lastCheckAt + intervalMs > nowMs + 5_000) {
    return lastCheckAt + intervalMs;
  }
  return nowMs + intervalMs;
}

/**
 * True when smart-auto sync has never run yet or at least `cooldownHours (+ jitter)` has passed
 * since the last sync/attempt — triggers a quiet catch-up sync when opening or waking the browser.
 */
export function isAutoCooldownElapsed(
  lastCheckAt: number | null,
  cooldownHours: number = DEFAULT_AUTO_COOLDOWN_HOURS,
  now: Date = new Date(),
  jitterMinutes = 0
): boolean {
  if (lastCheckAt === null || !Number.isFinite(lastCheckAt)) {
    return true;
  }
  const intervalMs = clampAutoCooldownHours(cooldownHours) * 3_600_000 + clampJitterMs(jitterMinutes);
  return now.getTime() - lastCheckAt >= intervalMs;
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
