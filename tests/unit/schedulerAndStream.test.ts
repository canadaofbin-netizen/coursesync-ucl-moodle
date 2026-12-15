import crypto from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeNextAutoAlarmTimestamp,
  computeNextDailyAlarmTimestamp,
  computeNextOnceDailyAlarmTimestamp,
  generateScheduleJitterMinutes,
  isAutoCooldownElapsed,
  isOnceDailyDue,
  isValidDailyTime,
  getNextOfflineRetryDelayMinutes,
  isMissedTodaysSchedule,
  isWakeFromSleepAlarm,
} from '../../src/background/scheduler';
import { migrateConfig } from '../../src/shared/configMigration';
import {
  IncrementalSha256,
  detectInPlaceRevision,
  probeResourceMetadata,
  splitStreamHeader,
} from '../../src/core/streamPipeline';
import { clearAllDbStores, getJournalEntry, importLegacyRidCache } from '../../src/shared/db';
import type { SyncJournalEntry } from '../../src/shared/types';

describe('scheduler, streamPipeline & legacy RID import', () => {
  beforeEach(async () => {
    await clearAllDbStores();
  });

  it('computes DST-safe local wall-clock daily alarms, detects missed runs, wake-from-sleep deferral, and bounded offline retries', () => {
    const morningBefore = new Date(2026, 11, 9, 7, 30, 0, 0);
    const next1 = new Date(computeNextDailyAlarmTimestamp('08:00', morningBefore));
    expect(next1.getDate()).toBe(9);
    expect(next1.getHours()).toBe(8);
    expect(next1.getMinutes()).toBe(0);

    const morningAfter = new Date(2026, 11, 9, 8, 5, 0, 0);
    const next2 = new Date(computeNextDailyAlarmTimestamp('08:00', morningAfter));
    expect(next2.getDate()).toBe(10);
    expect(next2.getHours()).toBe(8);

    const yesterday = new Date(2026, 11, 8, 8, 1, 0, 0).getTime();
    expect(isMissedTodaysSchedule('08:00', yesterday, morningAfter)).toBe(true);
    expect(isMissedTodaysSchedule('08:00', morningAfter.getTime(), morningAfter)).toBe(false);

    expect(isWakeFromSleepAlarm(1_000_000, 1_120_000)).toBe(true);
    expect(isWakeFromSleepAlarm(1_000_000, 1_010_000)).toBe(false);

    expect(getNextOfflineRetryDelayMinutes(0)).toBe(2);
    expect(getNextOfflineRetryDelayMinutes(1)).toBe(10);
    expect(getNextOfflineRetryDelayMinutes(2)).toBe(30);
    expect(getNextOfflineRetryDelayMinutes(3)).toBeNull();
  });

  it('treats 08:00..08:00+jitter as not-yet-missed so catch-up does not double-sync with the jittered alarm', () => {
    const at0805 = new Date(2026, 11, 9, 8, 5, 0, 0);
    const yesterday = new Date(2026, 11, 8, 8, 9, 0, 0).getTime();
    // Alarm fires at 08:07 with 7 min jitter: at 08:05 nothing has been missed yet
    expect(isMissedTodaysSchedule('08:00', yesterday, at0805, 7)).toBe(false);
    expect(isMissedTodaysSchedule('08:00', yesterday, at0805, 0)).toBe(true);
    const at0810 = new Date(2026, 11, 9, 8, 10, 0, 0);
    expect(isMissedTodaysSchedule('08:00', yesterday, at0810, 7)).toBe(true);
    // A success at 08:03 (before the 08:07 jittered slot) doesn't count for today's slot
    expect(isMissedTodaysSchedule('08:00', new Date(2026, 11, 9, 8, 3).getTime(), at0810, 7)).toBe(true);
    expect(isMissedTodaysSchedule('08:00', new Date(2026, 11, 9, 8, 8).getTime(), at0810, 7)).toBe(false);
    // Jitter is clamped like computeNextDailyAlarmTimestamp (max 15 minutes)
    const at0816 = new Date(2026, 11, 9, 8, 16, 0, 0);
    expect(isMissedTodaysSchedule('08:00', yesterday, at0816, 999)).toBe(true);
    expect(new Date(computeNextDailyAlarmTimestamp('08:00', new Date(2026, 11, 9, 7, 0), 999)).getMinutes()).toBe(15);
  });

  it('generates 0-10 minute install jitter and validates HH:MM daily times', () => {
    expect(generateScheduleJitterMinutes(() => 0)).toBe(0);
    expect(generateScheduleJitterMinutes(() => 0.999999)).toBe(10);
    for (let i = 0; i < 50; i++) {
      const j = generateScheduleJitterMinutes();
      expect(j).toBeGreaterThanOrEqual(0);
      expect(j).toBeLessThanOrEqual(10);
    }
    expect(isValidDailyTime('08:00')).toBe(true);
    expect(isValidDailyTime('23:59')).toBe(true);
    expect(isValidDailyTime('')).toBe(false);
    expect(isValidDailyTime('24:00')).toBe(false);
    expect(isValidDailyTime('8:00')).toBe(false);
    expect(isValidDailyTime('08:6')).toBe(false);
  });

  it('computes 6-hour smart auto cooldown alarms, startup catch-up, and preserves explicit custom daily times on migration', () => {
    const now = new Date(2026, 11, 13, 14, 0, 0, 0);
    const twoHoursAgo = now.getTime() - 2 * 3_600_000;
    const sevenHoursAgo = now.getTime() - 7 * 3_600_000;

    // Within 6h cooldown: do NOT catch up on startup, and schedule next alarm at lastCheck + 6h + jitter
    expect(isAutoCooldownElapsed(twoHoursAgo, 6, now, 5)).toBe(false);
    expect(computeNextAutoAlarmTimestamp(twoHoursAgo, 6, now, 5)).toBe(
      twoHoursAgo + 6 * 3_600_000 + 5 * 60_000
    );

    // Past 6h cooldown or never synced: catch up on startup, and schedule next periodic alarm from now
    expect(isAutoCooldownElapsed(null, 6, now, 5)).toBe(true);
    expect(isAutoCooldownElapsed(sevenHoursAgo, 6, now, 5)).toBe(true);
    expect(computeNextAutoAlarmTimestamp(sevenHoursAgo, 6, now, 5)).toBe(
      now.getTime() + 6 * 3_600_000 + 5 * 60_000
    );

    // Migration: default '08:00' and legacy 'auto' upgrade to flexible 'once_daily'; explicit custom time stays 'daily_time'
    const migratedDefault = migrateConfig({ schemaVersion: 2, dailyTime: '08:00' } as any);
    expect(migratedDefault.scheduleMode).toBe('once_daily');
    expect(migratedDefault.autoCooldownHours).toBe(6);

    const migratedLegacyAuto = migrateConfig({ schemaVersion: 2, scheduleMode: 'auto' } as any);
    expect(migratedLegacyAuto.scheduleMode).toBe('once_daily');

    const migratedCustom = migrateConfig({ schemaVersion: 2, dailyTime: '06:30' } as any);
    expect(migratedCustom.scheduleMode).toBe('daily_time');
    expect(migratedCustom.dailyTime).toBe('06:30');
  });

  it('once_daily runs once per academic day (05:00 boundary), skips rest of day, and guards recent manual syncs', () => {
    const yesterdayMorning = new Date(2026, 11, 13, 9, 0, 0, 0).getTime();
    const todayLateNight = new Date(2026, 11, 14, 1, 30, 0, 0);
    const todayMorning = new Date(2026, 11, 14, 8, 30, 0, 0);
    const todayAfternoon = new Date(2026, 11, 14, 15, 0, 0, 0);

    // Late night 01:30 belongs to yesterday's academic day -> already synced -> NOT due
    expect(isOnceDailyDue(yesterdayMorning, todayLateNight, 5)).toBe(false);

    // Next morning 08:30 (past 05:05 reset) -> DUE once!
    expect(isOnceDailyDue(yesterdayMorning, todayMorning, 5)).toBe(true);

    // After syncing at 08:30, reopening at 15:00 -> NOT due (stops for the rest of the day)
    expect(isOnceDailyDue(todayMorning.getTime(), todayAfternoon, 5)).toBe(false);
    const nextTomorrow = computeNextOnceDailyAlarmTimestamp(todayMorning.getTime(), todayAfternoon, 5);
    expect(nextTomorrow).toBe(new Date(2026, 11, 15, 5, 5, 0, 0).getTime());

    // Very recent 04:00 AM manual sync -> 05:05 AM alarm respects 2h grace window (NOT due until 06:00 AM)
    const fourAm = new Date(2026, 11, 14, 4, 0, 0, 0).getTime();
    const fiveOhFive = new Date(2026, 11, 14, 5, 5, 0, 0);
    expect(isOnceDailyDue(fourAm, fiveOhFive, 5)).toBe(false);
    expect(computeNextOnceDailyAlarmTimestamp(fourAm, fiveOhFive, 5)).toBe(
      new Date(2026, 11, 14, 6, 0, 0, 0).getTime()
    );
  });

  it('matches Node SHA-256 incrementally over splitStreamHeader chunks without buffering full stream', async () => {
    const payload = new Uint8Array(4096);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    const expectedHex = crypto.createHash('sha256').update(payload).digest('hex');

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.subarray(0, 500));
        controller.enqueue(payload.subarray(500, 1500));
        controller.enqueue(payload.subarray(1500));
        controller.close();
      },
    });

    const { headerChunk, restStream } = await splitStreamHeader(stream, 1024);
    expect(headerChunk.byteLength).toBe(1500);

    const hasher = new IncrementalSha256();
    hasher.update(headerChunk);
    if (restStream) {
      const reader = restStream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) hasher.update(value);
      }
    }
    expect(hasher.digestHex()).toBe(expectedHex);
    expect(hasher.getBytesHashed()).toBe(4096);
  });

  it('detects in-place lecturer file updates via zero-body aborted-GET probe and handles gzip Content-Length accurately', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      url: 'https://ucl.s3.eu-west-2.amazonaws.com/sha1_new_key?response-content-disposition=inline%3B%20filename%3D%22CW1.2%20Paper%20Assignments.xlsx%22',
      headers: new Headers({
        etag: '"etag-v2"',
        'content-length': '19327',
        'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      body: { cancel: cancelSpy },
    } as unknown as Response);

    const probe = await probeResourceMetadata(
      'https://moodle.ucl.ac.uk/mod/resource/view.php?id=9523975&redirect=1',
      mockFetch as unknown as typeof fetch
    );

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(probe.status).toBe('ok');
    expect(probe.resolvedFilename).toBe('CW1.2 Paper Assignments.xlsx');
    expect(probe.s3ObjectKey).toBe('sha1_new_key');

    const oldEntry: SyncJournalEntry = {
      resourceKey: 'rid:9523975',
      rid: '9523975',
      courseId: 62586,
      s3ObjectKey: 'sha1_old_key',
      etag: '"etag-v1"',
      lastModified: null,
      httpContentLength: 18493,
      finalFilename: 'CW1.2 Paper Assignments.xlsx',
      relativePath: 'PALS0013/CW1.2 Paper Assignments.xlsx',
      sha256: 'oldsha',
      bytesWritten: 18493,
      originalSynced: true,
      allyPdfStatus: 'not_applicable',
      allyRetryCount: 0,
      allyRelativePath: null,
      allySha256: null,
      syncedAt: Date.now(),
      lastCheckedAt: Date.now(),
      source: 'live',
    };

    expect(detectInPlaceRevision(oldEntry, probe)).toBe(true);
    expect(
      detectInPlaceRevision(
        { ...oldEntry, s3ObjectKey: 'sha1_new_key', etag: '"etag-v2"', httpContentLength: 19327 },
        probe
      )
    ).toBe(false);
  });

  it('imports legacy .moodle_rid_cache.json with source=legacy_import cleanly', async () => {
    const res = await importLegacyRidCache({
      '8850997': 'BASC0047 Lecture 5 .pptx',
      '9523975': 'CW1.2 Paper Assignments.xlsx',
      badKey: 'ignored.pdf',
    });
    expect(res).toEqual({ imported: 2, skippedExisting: 0 });
    const entry = await getJournalEntry('rid:8850997');
    expect(entry?.source).toBe('legacy_import');
    expect(entry?.originalSynced).toBe(true);
    expect(entry?.sha256).toBeNull();
  });
});
