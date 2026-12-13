import {
  DEFAULT_AUTO_COOLDOWN_HOURS,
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
