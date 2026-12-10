import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clampRelativePath,
  parseContentDispositionFilename,
  sanitizePathSegment,
  splitFilenameExt,
  truncateCodePoints,
} from '../../src/core/filenameResolver';
import { buildCourseRootFolder, organizeItemPath } from '../../src/core/fileOrganizer';
import { buildCourseIndexMarkdown, buildMasterIndexAndManifest } from '../../src/core/indexGenerator';
import { validateHeaderBytes } from '../../src/core/magicByteValidator';
import { RateLimiter, parseRetryAfterMs } from '../../src/core/rateLimiter';
import type { DiscoveredCourse, DiscoveredItem, SyncJournalEntry } from '../../src/shared/types';

const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/'));
const fileOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const hasLoneSurrogate = (s: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe('clampRelativePath: deterministic directory truncation (fix 1)', () => {
  const longDirs =
    '01_BASC0047_Machine_Reasoning_and_Expert_Systems_Advanced/02_Lectures/Week_04_Modal_and_Deontic_Logics_Very_Long_Subtitle/Supplementary_Material_Folder';

  it('puts sibling files with very different filename lengths in the same directory', () => {
    const names = [
      'a.pdf',
      'Notes.pptx',
      'Understanding_Child_Language_Acquisition_Extremely_Long_Filename_That_Exceeds_rid9314794.pdf',
      'Medium length lecture handout.docx',
    ];
    const dirs = new Set(names.map((n) => dirOf(clampRelativePath(`${longDirs}/${n}`, 130, 65))));
    expect(dirs.size).toBe(1);
    for (const n of names) {
      const out = clampRelativePath(`${longDirs}/${n}`, 130, 65);
      expect(out.length).toBeLessThanOrEqual(130);
      for (const seg of out.split('/')) expect(seg.length).toBeLessThanOrEqual(65);
    }
  });

  it('keeps the course root folder intact and trims deepest directories first', () => {
    const out = clampRelativePath(`${longDirs}/x.pdf`, 130, 65);
    expect(out.startsWith('01_BASC0047_Machine_Reasoning_and_Expert_Systems_Advanced/02_Lectures/')).toBe(true);
  });

  it('is idempotent on its own output (ally/candidate copies re-clamped from directoryPath stay in that dir)', () => {
    const first = clampRelativePath(`${longDirs}/Lecture 4 slides.pptx`, 130, 65);
    expect(clampRelativePath(first, 130, 65)).toBe(first);
    const ally = clampRelativePath(`${dirOf(first)}/Lecture 4 slides_Ally.pdf`, 130, 65);
    expect(dirOf(ally)).toBe(dirOf(first));
  });

  it('never exceeds maxTotalLength even for tiny limits or very deep trees, preserving suffix + ext', () => {
    const deep = Array.from({ length: 30 }, (_, i) => `Folder_Level_${i}_With_Long_Name`).join('/');
    const out = clampRelativePath(`${deep}/Report_rid123.pdf`, 130, 65);
    expect(out.length).toBeLessThanOrEqual(130);
    expect(out.endsWith('_rid123.pdf')).toBe(true);

    for (const limit of [20, 30, 40]) {
      const small = clampRelativePath(`${longDirs}/Some_Long_Filename_Here_rid42.pdf`, limit, 65);
      expect(small.length).toBeLessThanOrEqual(limit);
      expect(small.endsWith('.pdf')).toBe(true);
    }
  });

  it('organizeItemPath: two files in the same section share a directory regardless of filename length', () => {
    const course: DiscoveredCourse = {
      id: 1,
      fullname: 'PALS0045 Intermediate Statistical Methods and Very Long Course Title Extension',
      shortname: 'PALS0045',
      viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=1',
      courseCategory: 'PALS',
      hidden: false,
      isInProgress: true,
      codes: ['PALS0045'],
      primaryCode: 'PALS0045',
      academicYear: '26/27',
      cleanTitle: 'Intermediate Statistical Methods and Very Long Course Title Extension',
      categoryType: 'credit',
    };
    const root = buildCourseRootFolder(course, 'clean_mirror', 1, 0);
    const base: DiscoveredItem = {
      resourceKey: 'rid:1',
      rid: '1',
      courseId: 1,
      sectionNumber: 7,
      sectionTitle: 'Week 7: Mixed Models, Random Effects and Hierarchical Structures',
      kind: 'folder_file',
      activityName: 'x',
      folderName: 'Week 7 Practical Materials and Supplementary Datasets',
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/x',
      allyContentHash: null,
    };
    const plan = (name: string) =>
      organizeItemPath({
        course,
        courseRootFolder: root,
        item: base,
        resolvedFilename: name,
        preset: 'clean_mirror',
        candidateNumber: '',
        allyAlwaysKeepCopy: false,
        maxRelativePathLength: 130,
        maxSegmentLength: 65,
      });
    const short = plan('a.R');
    const long = plan('A very long dataset description file name for the mixed models practical.csv');
    expect(short.directoryPath).toBe(long.directoryPath);
    expect(short.directoryPath.startsWith(`${root}/`)).toBe(true);
    expect(long.relativePath.length).toBeLessThanOrEqual(130);
  });

  it('never leaves a trailing dot on truncated Windows reserved directory names (guardReservedWithin)', () => {
    for (const seg of ['CON.abcdef', 'COM1.abcdef', 'PRN.xyz', 'LPT9.data']) {
      for (let maxSeg = 3; maxSeg <= 10; maxSeg++) {
        const out = clampRelativePath(`${seg}/notes.pdf`, 80, maxSeg);
        const dir = dirOf(out);
        expect(dir.endsWith('.')).toBe(false);
        expect(dir.endsWith(' ')).toBe(false);
        expect(dir.length).toBeLessThanOrEqual(maxSeg);
      }
    }
  });

  it('preserves numbered _Ally2.._Ally49 suffixes when clamping near MAX_PATH', () => {
    const dir = '01_BASC0047_Machine_Reasoning/02_Lectures/Week_01_Foundations';
    const base = 'Very_Long_Lecture_Slides_Deck_Title_That_Exceeds_Budget';
    const p1 = clampRelativePath(`${dir}/${base}_Ally.pdf`, 105, 65);
    const p2 = clampRelativePath(`${dir}/${base}_Ally2.pdf`, 105, 65);
    const p49 = clampRelativePath(`${dir}/${base}_Ally49.pdf`, 105, 65);
    expect(p1.endsWith('_Ally.pdf')).toBe(true);
    expect(p2.endsWith('_Ally2.pdf')).toBe(true);
    expect(p49.endsWith('_Ally49.pdf')).toBe(true);
    expect(new Set([p1, p2, p49]).size).toBe(3);
  });

  it('shortens deep nested subfolders before splitting parent Week folders', () => {
    const nested =
      '01_BASC0047_Machine_Reasoning/02_Lectures/Week_01_Foundations/Nested_Lab_Folder/Lab1/SubA/BASC0047_Week_01_notes.pdf';
    const out = clampRelativePath(nested, 116, 65, 1);
    expect(out.length).toBeLessThanOrEqual(116);
    expect(out.startsWith('01_BASC0047_Machine_Reasoning/02_Lectures/Week_01_Foundations/')).toBe(true);
  });
});

describe('surrogate-safe truncation (fix 2)', () => {
  it('never splits a UTF-16 surrogate pair', () => {
    expect(truncateCodePoints('ab😀', 3)).toBe('ab');
    expect(truncateCodePoints('ab😀', 4)).toBe('ab😀');
    const emojiName = `${'😀'.repeat(40)}.pdf`;
    const seg = sanitizePathSegment(emojiName, { isFile: true, maxLength: 20 });
    expect(seg.length).toBeLessThanOrEqual(20);
    expect(seg.endsWith('.pdf')).toBe(true);
    expect(hasLoneSurrogate(seg)).toBe(false);

    const dir = sanitizePathSegment('😀'.repeat(40), { maxLength: 21 });
    expect(dir.length).toBeLessThanOrEqual(21);
    expect(hasLoneSurrogate(dir)).toBe(false);

    for (let limit = 60; limit <= 70; limit++) {
      const out = clampRelativePath(`${'😀'.repeat(30)}/${'😀'.repeat(30)}/${'😀'.repeat(30)}.pdf`, limit, 65);
      expect(out.length).toBeLessThanOrEqual(limit);
      expect(hasLoneSurrogate(out)).toBe(false);
    }
  });
});

describe('Windows reserved names (fix 3)', () => {
  it.each(['COM0', 'LPT0', 'COM\u00B9', 'COM\u00B2', 'COM\u00B3', 'LPT\u00B9', 'LPT\u00B2', 'LPT\u00B3', 'CONIN$', 'CONOUT$'])(
    'guards %s for files and folders',
    (name) => {
      expect(sanitizePathSegment(`${name}.txt`, { isFile: true })).toBe(`${name}_file.txt`);
      expect(sanitizePathSegment(name.toLowerCase())).toBe(`${name.toLowerCase()}_dir`);
    }
  );
});

describe('leading dots and shell-dangerous extensions (fix 4)', () => {
  it('replaces leading dots with _ for files and folders', () => {
    expect(sanitizePathSegment('.Rprofile', { isFile: true })).toBe('_Rprofile');
    expect(sanitizePathSegment('.RData', { isFile: true })).toBe('_RData');
    expect(sanitizePathSegment('...hidden.txt', { isFile: true })).toBe('_hidden.txt');
    expect(sanitizePathSegment('.git')).toBe('_git');
    expect(splitFilenameExt('.RData')).toEqual({ stem: '.RData', ext: '' });
    expect(clampRelativePath('Course/.config/.Rprofile')).toBe('Course/_config/_Rprofile');
  });

  it('neutralizes .lnk/.local/.scf/.url/.desktop and CLSID tails deterministically', () => {
    expect(sanitizePathSegment('x.lnk', { isFile: true })).toBe('x_lnk');
    expect(sanitizePathSegment('Shortcut.URL', { isFile: true })).toBe('Shortcut_URL');
    expect(sanitizePathSegment('app.local', { isFile: true })).toBe('app_local');
    expect(sanitizePathSegment('explorer.scf', { isFile: true })).toBe('explorer_scf');
    expect(sanitizePathSegment('launcher.desktop', { isFile: true })).toBe('launcher_desktop');
    expect(sanitizePathSegment('evil.{20D04FE0-3AEA-1069-A2D8-08002B30309D}', { isFile: true })).toBe(
      'evil_{20D04FE0-3AEA-1069-A2D8-08002B30309D}'
    );
    expect(sanitizePathSegment('Links.url')).toBe('Links_url');
    // idempotent
    expect(sanitizePathSegment(sanitizePathSegment('x.lnk', { isFile: true }), { isFile: true })).toBe('x_lnk');
    // ordinary extensions untouched
    expect(sanitizePathSegment('notes.pdf', { isFile: true })).toBe('notes.pdf');
  });
});

describe('RFC 5987 non-UTF-8 charsets (fix 5)', () => {
  it('decodes iso-8859-1 percent bytes as latin1 and keeps UTF-8 working', () => {
    expect(parseContentDispositionFilename("attachment; filename*=iso-8859-1''%C9conomie%20%E9t%E9.pdf")).toBe(
      'Économie été.pdf'
    );
    expect(parseContentDispositionFilename("attachment; filename*=ISO-8859-1'fr'caf%E9.txt")).toBe('café.txt');
    expect(parseContentDispositionFilename("attachment; filename*=UTF-8''%C3%89conomie.pdf")).toBe('Économie.pdf');
    expect(
      parseContentDispositionFilename('attachment; filename="fallback.pdf"; filename*=UTF-8\'\'real%20name.pdf')
    ).toBe('real name.pdf');
  });
});

describe('candidate copy name includes template stem (fix 6)', () => {
  it('gives two blank templates in the same folder distinct candidate copies', () => {
    const course: DiscoveredCourse = {
      id: 2,
      fullname: 'PALS0045 Stats',
      shortname: 'PALS0045',
      viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=1',
      courseCategory: 'PALS',
      hidden: false,
      isInProgress: true,
      codes: ['PALS0045'],
      primaryCode: 'PALS0045',
      academicYear: '26/27',
      cleanTitle: 'Stats',
      categoryType: 'credit',
    };
    const item: DiscoveredItem = {
      resourceKey: 'rid:5',
      rid: '5',
      courseId: 2,
      sectionNumber: 3,
      sectionTitle: 'Week 3',
      kind: 'resource',
      activityName: 'Homework blank template',
      folderName: null,
      subfolderSegments: [],
      url: 'https://moodle.ucl.ac.uk/x',
      allyContentHash: null,
    };
    const plan = (name: string) =>
      organizeItemPath({
        course,
        courseRootFolder: buildCourseRootFolder(course, 'ucl_strict', 1, 0),
        item,
        resolvedFilename: name,
        preset: 'ucl_strict',
        candidateNumber: 'ABCD1',
        allyAlwaysKeepCopy: false,
        maxRelativePathLength: 130,
        maxSegmentLength: 65,
      });
    const a = plan('homework_blank_A.Rmd');
    const b = plan('homework_blank_B.Rmd');
    expect(a.isHomeworkBlankTemplate).toBe(true);
    expect(a.candidateCopyRelativePath).not.toBeNull();
    expect(a.candidateCopyRelativePath).not.toBe(b.candidateCopyRelativePath);
    expect(a.candidateCopyRelativePath).toBe(`${a.directoryPath}/ABCD1_${a.filename.replace(/\.Rmd$/, '')}.Rmd`);
    expect(dirOf(b.candidateCopyRelativePath!)).toBe(b.directoryPath);
    expect(fileOf(b.candidateCopyRelativePath!).startsWith('ABCD1_')).toBe(true);
  });
});

describe('ISO BMFF leading boxes (fix 7)', () => {
  const box = (type: string) => {
    const h = new Uint8Array(16);
    h.set([0, 0, 0, 16], 0);
    h.set(new TextEncoder().encode(type), 4);
    return h;
  };
  it.each(['ftyp', 'styp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot', 'uuid'])('accepts first box %s', (t) => {
    expect(validateHeaderBytes('clip.mov', box(t)).valid).toBe(true);
    expect(validateHeaderBytes('clip.mp4', box(t)).valid).toBe(true);
  });
  it('still rejects HTML/garbage', () => {
    expect(validateHeaderBytes('clip.mp4', box('html')).valid).toBe(false);
  });
});

describe('indexGenerator escaping & fingerprints (fix 8)', () => {
  const course: DiscoveredCourse = {
    id: 9,
    fullname: 'COMP0009 Test',
    shortname: 'COMP0009',
    viewUrl: 'https://moodle.ucl.ac.uk/course/view.php?id=1',
    courseCategory: 'CS',
    hidden: false,
    isInProgress: true,
    codes: ['COMP0009'],
    primaryCode: 'COMP0009',
    academicYear: '26/27',
    cleanTitle: 'Test',
    categoryType: 'credit',
  };
  const entry = (over: Partial<SyncJournalEntry> = {}): SyncJournalEntry =>
    ({
      resourceKey: 'rid:1',
      courseId: 9,
      relativePath: 'Root/a|b`c.pdf',
      originalSynced: true,
      bytesWritten: 100,
      sha256: 'f'.repeat(64),
      allyPdfStatus: 'synced',
      allyRelativePath: 'Root/a|b`c_Ally.pdf',
      allySha256: 'e'.repeat(64),
      allyRetryCount: 0,
      ...over,
    }) as SyncJournalEntry;

  it('escapes pipes/backticks in master manifest code spans', () => {
    const { masterManifest } = buildMasterIndexAndManifest([{ course, rootFolder: 'Root' }], [entry()]);
    expect(masterManifest.content).toContain('| `Root/a\\|b\'c.pdf` |');
    expect(masterManifest.content).toContain('| `Root/a\\|b\'c_Ally.pdf` |');
    expect(masterManifest.content).not.toContain('a|b`c');
  });

  it('master fingerprint changes with effectiveCategory, cleanTitle and bytesWritten', () => {
    const h = (c: DiscoveredCourse, cat?: 'credit' | 'support', e = entry()) =>
      buildMasterIndexAndManifest([{ course: c, rootFolder: 'Root', effectiveCategory: cat }], [e]).masterIndex
        .inventoryHash;
    const base = h(course, 'credit');
    expect(h(course, 'support')).not.toBe(base);
    expect(h({ ...course, cleanTitle: 'Renamed' }, 'credit')).not.toBe(base);
    expect(h(course, 'credit', entry({ bytesWritten: 200 }))).not.toBe(base);
    expect(h(course, 'credit')).toBe(base);
  });

  it('course fingerprint changes with bytesWritten', () => {
    const a = buildCourseIndexMarkdown(course, 'Root', [entry()]).inventoryHash;
    const b = buildCourseIndexMarkdown(course, 'Root', [entry({ bytesWritten: 101 })]).inventoryHash;
    expect(a).not.toBe(b);
    expect(buildCourseIndexMarkdown(course, 'Root', [entry()]).inventoryHash).toBe(a);
  });
});

describe('RateLimiter & parseRetryAfterMs (fix 9)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('never exceeds maxConcurrency when a new caller arrives as a slot is released', async () => {
    const limiter = new RateLimiter(1, 0, 0);
    let active = 0;
    let peak = 0;
    const task = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 1));
      active--;
    };
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    const p1 = limiter.schedule(async () => {
      active++;
      peak = Math.max(peak, active);
      await gate;
      active--;
    });
    const p2 = limiter.schedule(task); // queued waiter
    // Late callers arriving at every microtask offset after release: one lands in the window between
    // p1 releasing its slot and the queued p2 resuming (old code let it steal the slot).
    const lateCalls: Array<Promise<void>> = [];
    const spawners: Array<Promise<void>> = [];
    for (let k = 0; k < 20; k++) {
      let chain: Promise<void> = gate;
      for (let j = 0; j < k; j++) chain = chain.then(() => undefined);
      spawners.push(chain.then(() => void lateCalls.push(limiter.schedule(task))));
    }
    finish();
    await Promise.all(spawners);
    await Promise.all([p1, p2, ...lateCalls]);
    expect(peak).toBe(1);
  });

  it('handles bursts with concurrency 2 without exceeding the cap and runs FIFO', async () => {
    const limiter = new RateLimiter(2, 0, 0);
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    const tasks = Array.from({ length: 8 }, (_, i) =>
      limiter.schedule(async () => {
        active++;
        peak = Math.max(peak, active);
        order.push(i);
        await new Promise((r) => setTimeout(r, 1));
        active--;
      })
    );
    // Sync late arrivals as tasks finish
    const late = tasks[0].then(() => limiter.schedule(async () => { active++; peak = Math.max(peak, active); active--; }));
    await Promise.all([...tasks, late]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('spaces parallel launches by the jitter gap (atomic launch-time reservation)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const limiter = new RateLimiter(3, 100, 100);
    const launches: number[] = [];
    const run = () => limiter.schedule(async () => void launches.push(Date.now()));
    await run(); // establishes lastLaunchAt
    const all = Promise.all([run(), run(), run()]);
    await vi.advanceTimersByTimeAsync(1000);
    await all;
    vi.restoreAllMocks();
    expect(launches).toHaveLength(4);
    for (let i = 1; i < launches.length; i++) {
      expect(launches[i] - launches[i - 1]).toBeGreaterThanOrEqual(100);
    }
  });

  it('releases the slot when a waiter aborts or a sleeping task aborts', async () => {
    const limiter = new RateLimiter(1, 0, 0);
    let unblock!: () => void;
    const blocker = limiter.schedule(() => new Promise<void>((r) => (unblock = r)));
    const ac = new AbortController();
    const waiter = limiter.schedule(async () => 'never', ac.signal);
    ac.abort();
    await expect(waiter).rejects.toBeDefined();
    unblock();
    await blocker;
    await expect(limiter.schedule(async () => 'ok')).resolves.toBe('ok');
  });

  it('parseRetryAfterMs rejects blank values and clamps to [500ms, 60s]', () => {
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs('')).toBeNull();
    expect(parseRetryAfterMs('   ')).toBeNull();
    expect(parseRetryAfterMs('abc')).toBeNull();
    expect(parseRetryAfterMs('-5')).toBeNull();
    expect(parseRetryAfterMs('0x10')).toBeNull();
    expect(parseRetryAfterMs('0')).toBe(500);
    expect(parseRetryAfterMs('0.1')).toBe(500);
    expect(parseRetryAfterMs(' 2 ')).toBe(2000);
    expect(parseRetryAfterMs('3600')).toBe(60_000);
    expect(parseRetryAfterMs(new Date(Date.now() - 10_000).toUTCString())).toBe(500);
    const future = parseRetryAfterMs(new Date(Date.now() + 30_000).toUTCString())!;
    expect(future).toBeGreaterThan(25_000);
    expect(future).toBeLessThanOrEqual(30_000);
  });
});
