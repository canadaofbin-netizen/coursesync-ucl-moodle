/**
 * Normalizes inconsistent lecturer file names into one consistent style:
 * `<Canonical token(s)> - <Title>.<ext>`, e.g. `L2_core_concepts_v2_FINAL.pptx` -> `Lecture 02 - Core Concepts.pptx`.
 * Pure and deterministic.
 */
import { KEEP_ORIGINAL_EXTENSIONS } from '../shared/constants';
import type { MoodleItemKind } from '../shared/types';
import { splitFilenameExt } from './filenameResolver';

export interface NormalizeFilenameInput {
  /** Name Moodle served (Content-Disposition / URL), including extension. */
  resolvedFilename: string;
  /** Moodle activity / link text (for `/mod/resource` usually the most readable title). */
  activityName: string;
  kind: MoodleItemKind;
  /** All UCL module codes of the course (stripped from names). */
  courseCodes: string[];
  /** Week number of the enclosing section, if any. */
  sectionWeek: number | null;
}

const TEMPLATE_RE = /\b(blank|template|starter|worksheet|form)\b/i;

function words(text: string): string {
  return text.replace(/[_.+\-]+/g, ' ');
}

/** True when the file must keep its exact original name (code, datasets, notebooks, editable templates). */
export function mustKeepOriginalFilename(resolvedFilename: string, activityName: string): boolean {
  const { ext } = splitFilenameExt(resolvedFilename);
  if (KEEP_ORIGINAL_EXTENSIONS.has(ext.toLowerCase())) return true;
  return TEMPLATE_RE.test(words(`${resolvedFilename} ${activityName}`));
}

// ---------------------------------------------------------------------------
// Canonical tokens
// ---------------------------------------------------------------------------

interface TokenRule {
  label: string;
  /** Matches anywhere (case-insensitive). Group 1 = number, group 2 = optional range end. */
  re: RegExp;
  /** Optional extra pattern only valid at the very start of the stem (`L3`, `W3`). */
  startRe?: RegExp;
}

/**
 * Number (group 1) with an optional decimal sub-number (group 2, e.g. `CW1.1`) or range end (group 3).
 * Ranges need a tight separator (`1-3`, `1–3`, `1&2`; `Lecture 1 - 3D Vision` is lecture 1), and the
 * number must not run into a letter/digit (`W3C`, `10a`) or further decimal digits.
 */
const NUM = '0*(\\d{1,3})(?:(\\.\\d{1,2})|[-–&]0*(\\d{1,3}))?(?![A-Za-z0-9]|\\.\\d)';
/** Largest span still read as a range (`Weeks 1-4`); `Lecture 1-30` is not a lecture range. */
const MAX_RANGE_SPAN = 6;

const CHEMISTRY_CONTEXT_RE =
  /\b(?:methane|methyl\w*|ethane|carbon|hydro\w*|alkan\w*|molecul\w*|emissions?|greenhouse|combustion|flux(?:es)?|gas(?:es)?|atmospher\w*|chemi\w*|oxid\w*|reactions?)\b/i;

/**
 * Matches that are not document tokens at all: chemical formulas such as `CH4_Methane` / `CH4 emissions`
 * (uppercase `CH` glued to digits next to chemistry words). `CH3 Intro to Probability` stays Chapter 03.
 */
function isFalseToken(label: string, matched: string, text: string): boolean {
  return label === 'Chapter' && /^\s*CH\d/.test(matched) && CHEMISTRY_CONTEXT_RE.test(text);
}

function rule(label: string, alternatives: string, startOnly?: string): TokenRule {
  return {
    label,
    re: new RegExp(`\\b(?:${alternatives})(?:\\s*[#.]?\\s*|[-–])${NUM}`, 'i'),
    startRe: startOnly ? new RegExp(`^\\s*(?:${startOnly})(?:\\s*[#.]?\\s*|[-–])${NUM}`, 'i') : undefined,
  };
}

const TOKEN_RULES: TokenRule[] = [
  rule('Lecture', 'lectures?|lect|lec', 'l'),
  rule('Week', 'weeks?|wk', 'w'),
  rule('Seminar', 'seminars?|sem'),
  rule('Tutorial', 'tutorials?|tut'),
  rule('Lab', 'labs?'),
  rule('Problem Set', 'problem\\s*sets?|psets?|ps'),
  rule('Homework', 'homeworks?|hw'),
  rule('Coursework', 'courseworks?|cw'),
  rule('Chapter', 'chapters?|chap|ch'),
];

/** Bare words made redundant by a canonical token of the same kind (`Lecture 03 - Lecture slides`). */
const BARE_WORD_FOR: Record<string, RegExp> = {
  Lecture: /\b(?:lectures?|lect|lec)\b/gi,
  Week: /\b(?:weeks?|wk)\b/gi,
  Seminar: /\bseminars?\b/gi,
  Tutorial: /\btutorials?\b/gi,
  Lab: /\blabs?\b/gi,
  'Problem Set': /\bproblem\s*sets?\b/gi,
  Homework: /\bhomeworks?\b/gi,
  Coursework: /\bcourseworks?\b/gi,
  Chapter: /\bchapters?\b/gi,
};

/** Tokens that already say what kind of document it is, so a generic `slides` title adds nothing. */
const DOC_TYPE_TOKENS = new Set(['Lecture', 'Seminar', 'Tutorial', 'Lab']);

interface CanonicalToken {
  label: string;
  num: number;
  decimal: string | null;
  end: number | null;
  pos: number;
}

function formatToken(t: CanonicalToken): string {
  if (t.decimal) return `${t.label} ${t.num}${t.decimal}`;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${t.label} ${pad(t.num)}${t.end !== null ? `-${pad(t.end)}` : ''}`;
}

function extractTokens(text: string): { tokens: CanonicalToken[]; rest: string } {
  const tokens: CanonicalToken[] = [];
  let rest = text;
  for (const r of TOKEN_RULES) {
    const patterns = r.startRe ? [r.startRe, r.re] : [r.re];
    for (const pattern of patterns) {
      // Repeatedly take matches of this rule (`Lecture 03 - Lecture 3 slides`)
      for (let guard = 0; guard < 4; guard++) {
        const m = rest.match(pattern);
        if (!m || m.index === undefined) break;
        if (isFalseToken(r.label, m[0], text)) break;
        const num = Number(m[1]);
        const decimal = m[2] ?? null;
        let end = m[3] !== undefined ? Number(m[3]) : null;
        let matchLen = m[0].length;
        if (end !== null && (end <= num || end - num > MAX_RANGE_SPAN)) {
          // Not an ascending, small range (`Week 3-1`, `Lecture 1-30`): keep only the first number
          matchLen = m[0].replace(/[-–&]0*\d{1,3}$/, '').length;
          end = null;
        }
        if (!tokens.some((t) => t.label === r.label && t.num === num && t.decimal === decimal && t.end === end)) {
          tokens.push({ label: r.label, num, decimal, end, pos: m.index });
        }
        rest = `${rest.slice(0, m.index)} - ${rest.slice(m.index + matchLen)}`;
        if (pattern === r.startRe) break; // start-only pattern applies once
      }
    }
  }
  return { tokens, rest };
}

// ---------------------------------------------------------------------------
// Cleaning
// ---------------------------------------------------------------------------

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Removes consecutive academic-year tokens (`2026-27`, `26/27`, `2026_27`, `2026-2027`). */
function stripAcademicYears(text: string): string {
  return text
    .replace(/(^|[^0-9])(20(\d{2}))\s*[-/_]\s*(?:20)?(\d{2})(?![0-9])/g, (all, pre: string, _y: string, y1: string, y2: string) =>
      Number(y2) === (Number(y1) + 1) % 100 ? `${pre} ` : all
    )
    .replace(/(^|[^0-9])(\d{2})\s*[-/_]\s*(\d{2})(?![0-9])/g, (all, pre: string, y1: string, y2: string) => {
      const a = Number(y1);
      return a >= 18 && a <= 40 && Number(y2) === (a + 1) % 100 ? `${pre} ` : all;
    });
}

/**
 * Strips full date tokens (`06/10/2026`, `13/10/26`, `27_10_2026`, `2026-10-06`, `10/27/2026`) BEFORE
 * separator replacement and lecture-number extraction so `Week 1 - Lecture 06/10/2026`
 * never becomes `Lecture 06`, while preserving dotted version numbers like `v1.2.24`.
 */
function stripFullDates(text: string): string {
  return text
    .replace(/(^|[^0-9])(?:19|20)\d{2}([-/._])(?:0?[1-9]|1[0-2])\2(?:0?[1-9]|[12]\d|3[01])(?![0-9])/g, '$1 ')
    .replace(/(^|[^0-9])(?:0?[1-9]|[12]\d|3[01])([-/._])(?:0?[1-9]|1[0-2])\2(?:19|20)\d{2}(?![0-9])/g, '$1 ')
    .replace(/(^|[^0-9])(?:0?[1-9]|1[0-2])([-/._])(?:1[3-9]|2\d|3[01])\2(?:19|20)\d{2}(?![0-9])/g, '$1 ')
    .replace(/(^|[^0-9])(?:0?[1-9]|[12]\d|3[01])([-/_])(?:0?[1-9]|1[0-2])\2(?:1[89]|[23]\d)(?![0-9])/g, '$1 ');
}

const OFFICE_FORMAT_WORDS = 'pptx?|ppsx?|docx?|powerpoint';
const ALL_FORMAT_WORDS = `pdf|${OFFICE_FORMAT_WORDS}`;
const MATH_PDF_PRECEDING_RE =
  /\b(?:normal|joint|marginal|conditional|gaussian|prior|posterior|binomial|poisson|exponential|cumulative|empirical|continuous|discrete|probability|density|distributions?|functions?|curves?|estimates?|estimation|estimators?|kernels?|cdfs?|pmfs?|univariate|multivariate|beta|gamma|chi|student|uniform|and|or)\s*$/i;
const MATH_PDF_CONTEXT_RE =
  /\b(?:probability|density|distributions?|cdfs?|pmfs?|gaussian|normal|binomial|poisson|exponential|cumulative|random\s+variable)\b/i;

function stripNoise(text: string): string {
  const hasLower = /[a-z]/.test(text);
  let t = text;
  t = t.replace(/\s*[([]\s*\d{1,2}\s*[)\]]\s*$/, ' '); // browser duplicate markers `(1)`, `[2]` (end of stem only)
  // Strip entire parenthetical/bracketed format phrases (`(pdf version)`, `(pptx format)`, `(powerpoint slides)`, `(PDF)`)
  t = t.replace(
    new RegExp(
      `[([]\\s*(?:(?:as|in)\\s+)?(?:${ALL_FORMAT_WORDS})(?:\\s+(?:version|format|file|slides?|copy|only))?\\s*[)\\]]`,
      'gi'
    ),
    ' '
  );
  // Also strip unclosed trailing format parentheticals (`Lecture 1 (pdf version`)
  t = t.replace(
    new RegExp(
      `[([]\\s*(?:(?:as|in)\\s+)?(?:${ALL_FORMAT_WORDS})(?:\\s+(?:version|format|file|slides?|copy|only))?\\s*$`,
      'gi'
    ),
    ' '
  );
  // Parenthetical noise / version markers (`(final)`, `(v2)`, `(version 2)`, `(updated)`)
  t = t.replace(
    /[([]\s*(?:final|new|updated|revised|draft|copy|v\d+(?:\.\d+)?|ver(?:sion)?\s*\d+(?:\.\d+)?)\s*[)\]]/gi,
    ' '
  );
  t = t.replace(/\bcopy\s+of\b/gi, ' ');
  // Do NOT strip words directly following a possessive (`Catherine Barrows' copy`, `Author's revised`)
  t = t.replace(/((?:['\u2019]s?)\s+)?\b(?:updated|revised|uploaded|upload|copy)\b/gi, (m, poss?: string) =>
    poss ? m : ' '
  );
  // Strip explicit inline format phrases (`pdf version`, `pptx format`, `as pdf`) and non-PDF office format words
  // (never stripping a format noun owned by a possessive like `Catherine Barrows' PowerPoint, October 2019`).
  t = t.replace(new RegExp(`\\b(?:${ALL_FORMAT_WORDS})\\s+(?:version|format|file|copy)\\b`, 'gi'), ' ');
  t = t.replace(new RegExp(`\\b(?:as|in)\\s+(?:${ALL_FORMAT_WORDS})\\b`, 'gi'), ' ');
  t = t.replace(
    new RegExp(`((?:['\u2019]s?)\\s+(?:(?:updated|revised|new|final)\\s+)?)?\\b(?:${OFFICE_FORMAT_WORDS})\\b`, 'gi'),
    (m, poss?: string) => (poss ? m : ' ')
  );
  // Strip trailing standalone `pdf` ONLY when not part of a mathematical/statistical phrase (`Normal PDF and CDF`, `Probability Distribution PDF`)
  t = t.replace(/([\s\-]+)\bpdf\s*$/i, (match, _sep: string, offset: number, whole: string) => {
    const before = whole.slice(0, offset);
    return MATH_PDF_PRECEDING_RE.test(before) || MATH_PDF_CONTEXT_RE.test(before) ? match : '';
  });
  // `final` / `new` are real words (`Final Exam`, `New Keynesian`): only drop shouted or trailing ones
  if (hasLower) t = t.replace(/\b(?:FINAL|NEW)\b/g, ' ');
  // Trailing `final` / `new` and trailing version markers (`_v2`, `v1.3`, `version 2`). Only a lowercase
  // `v<digits>` counts: `Visual Cortex V1 and V2` names brain areas, not versions.
  for (let i = 0; i < 4; i++) {
    const next = t
      .replace(/[\s\-]*\b(?:final|new)\s*$/i, '')
      .replace(/[\s\-]*\bv\d+(?:\.\d+)?\s*$/, '')
      .replace(/[\s\-]*\b(?:ver|version)\s*\d+(?:\.\d+)?\s*$/i, '');
    if (next === t) break;
    t = next;
  }
  return t;
}

/** Collapses whitespace and separator runs, turns `:`/`|`/en-dash into ` - `, trims edge separators & inner paren spaces. */
function tidy(input: string): string {
  return input
    .replace(/[([][\s\-–—:|]*[)\]]/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\[\s+/g, '[')
    .replace(/\s+\]/g, ']')
    .replace(/\s+([,;!?])/g, '$1')
    .replace(/\s*[:|–—]\s*/g, ' - ')
    .replace(/\s+-\s+/g, ' - ')
    .replace(/(?:\s*-\s*){2,}/g, ' - ')
    .replace(/[([][\s\-]*[)\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-,.;&]+|[\s\-,.;&]+$/g, '')
    .trim();
}

/** Separators in file names: `_`, `+`, dots that are not decimals; hyphens too when the stem has no spaces. */
function separatorsToSpaces(text: string): string {
  let t = text.replace(/[_+]+/g, ' ').replace(/(?<!\d)\.|\.(?!\d)/g, ' ');
  if (!/\s/.test(t.trim()) && t.includes('-')) t = t.replace(/-+/g, ' ');
  return t;
}

// ---------------------------------------------------------------------------
// Case
// ---------------------------------------------------------------------------

const SMALL_WORDS = new Set(['and', 'or', 'of', 'the', 'in', 'on', 'for', 'to', 'a', 'an', 'vs', 'at', 'by', 'with']);
const KNOWN_ACRONYMS = new Set([
  'AI', 'ML', 'NLP', 'UCL', 'PCA', 'ANOVA', 'SQL', 'API', 'GDP', 'UK', 'EU', 'USA', 'DNA', 'RNA', 'LLM', 'LLMS',
  'R', 'CPU', 'GPU', 'OLS', 'MCMC', 'HTML', 'CSS', 'NHS', 'UN', 'WHO', 'SPSS', 'GLM', 'SEM', 'FAQ', 'PhD', 'MSc', 'BSc',
  'PDF', 'CDF', 'PMF',
]);

function titleCaseWord(word: string, isFirst: boolean): string {
  if (/\d/.test(word)) return word;
  const upper = word.toUpperCase();
  for (const a of KNOWN_ACRONYMS) if (a.toUpperCase() === upper) return a;
  const lower = word.toLowerCase();
  if (!isFirst && SMALL_WORDS.has(lower)) return lower;
  return lower.replace(/^(\p{L})/u, (c) => c.toUpperCase());
}

/** Title Case only for all-lowercase or ALL-CAPS text; mixed-case input keeps the lecturer's casing. */
function fixCase(title: string): string {
  const hasLower = /\p{Ll}/u.test(title);
  const hasUpper = /\p{Lu}/u.test(title);
  if (hasLower && hasUpper) return title;
  return title
    .split(' - ')
    .map((chunk) =>
      chunk
        .split(' ')
        .map((w, i) => titleCaseWord(w, i === 0))
        .join(' ')
    )
    .join(' - ');
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/**
 * Words that say nothing about a deck's content. `notes`, `handout(s)` and `material(s)` are NOT generic:
 * `Lecture 3 Slides` / `Lecture 3 Notes` / `Lecture 3 Handout` are different documents.
 */
const GENERIC_TITLE_WORDS = new Set(['lecture', 'lectures', 'slides', 'slide', 'deck', 'presentation', 'week', 'file', 'document']);
const REDUNDANT_SLIDES_RE =
  /((?:['\u2019]s?)\s+(?:(?:updated|revised|new|final)\s+)?)?\b(?:slide\s+deck|slides?|presentation)\b/gi;

function isMeaningfulTitle(title: string): boolean {
  return title
    .toLowerCase()
    .split(/[\s-]+/)
    // Short digit tokens count (`Lecture 1 1` vs `Lecture 1 2`); long numbers (dates, ids) do not
    .filter((w) => /\p{L}/u.test(w) || /^\d{1,3}$/.test(w))
    .some((w) => !GENERIC_TITLE_WORDS.has(w));
}

/** Activity names that carry no information (`Slides`, `File`, `Resource 123`, ids, hashes). */
function isGenericActivityName(name: string): boolean {
  const n = name.trim();
  if (!n) return true;
  if (/^(?:slides?|file|files|download|resource(?:\s*\d+)?|document|pdf|handout|lecture|untitled|link|here|click\s+here|view|open|(?:(?:essential|required|recommended|further|background|optional|key|core|supplementary|additional)\s+)?readings?)$/i.test(n)) {
    return true;
  }
  if (/^[\d\s_.\-#]+$/.test(n)) return true;
  if (/^[a-f0-9]{8,}$/i.test(n.replace(/[\s_-]/g, ''))) return true;
  return (n.match(/\p{L}/gu) ?? []).length < 2;
}

function stripCourseCodes(text: string, codes: string[]): string {
  let t = text;
  for (const code of codes) {
    if (!code) continue;
    t = t.replace(new RegExp(`\\b${escapeRe(code)}\\b[\\s\\-:–_]*`, 'gi'), ' ');
  }
  return t;
}

function normalizeStem(source: string, input: NormalizeFilenameInput): string {
  let text = stripFullDates(stripAcademicYears(source));
  text = separatorsToSpaces(text);
  text = stripCourseCodes(text, input.courseCodes);
  text = stripNoise(text);
  text = tidy(text);
  if (!text) return '';

  const { tokens, rest } = extractTokens(text);
  let title = tidy(rest);

  // Bare words made redundant by a token of the same kind
  for (const t of tokens) {
    const bare = BARE_WORD_FOR[t.label];
    if (bare) title = tidy(title.replace(bare, ' '));
  }

  // Trailing/inline `slides` / `presentation` only when the title still says something without it
  // AND never when owned by a possessive (`Catherine Barrows' Presentation, October 2019`, `Dr Smith's updated slides`)
  const withoutSlides = tidy(
    title.replace(REDUNDANT_SLIDES_RE, (m, poss?: string) => (poss ? m : ' '))
  );
  if (withoutSlides && isMeaningfulTitle(withoutSlides)) title = withoutSlides;
  // Generic-only title (`slides`) adds nothing next to a document-type token (`Lecture 03`)
  if (title && !isMeaningfulTitle(title) && tokens.some((t) => DOC_TYPE_TOKENS.has(t.label))) title = '';

  // Lecture is the primary token; the others follow in order of appearance
  const ordered = [...tokens].sort((a, b) => {
    const pa = a.label === 'Lecture' ? -1 : 0;
    const pb = b.label === 'Lecture' ? -1 : 0;
    return pa !== pb ? pa - pb : a.pos - b.pos;
  });

  // The week folder already names the week: drop a matching Week token when something meaningful remains
  let kept = ordered;
  if (input.sectionWeek !== null) {
    const withoutWeek = ordered.filter((t) => !(t.label === 'Week' && t.num === input.sectionWeek && t.end === null));
    if (withoutWeek.length !== ordered.length && (withoutWeek.length > 0 || (title && isMeaningfulTitle(title)))) {
      kept = withoutWeek;
    }
  }

  title = title ? capitalizePartLetters(fixCase(title)) : '';
  const head = kept.map(formatToken).join(' - ');
  return tidy(head && title ? `${head} - ${title}` : head || title);
}

/** `Part a` / `part A` -> `Part A`, so the same part never yields two spellings. */
function capitalizePartLetters(title: string): string {
  return title.replace(/\b(part)\s+([a-z])\b/gi, (_all, p: string, letter: string) =>
    `${p.charAt(0).toUpperCase()}${p.slice(1).toLowerCase()} ${letter.toUpperCase()}`
  );
}

/** Returns the normalized filename (with lowercase extension). Never returns an empty stem. */
export function normalizeLectureFilename(input: NormalizeFilenameInput): string {
  const { resolvedFilename, activityName, kind } = input;
  if (mustKeepOriginalFilename(resolvedFilename, activityName)) return resolvedFilename;

  const { stem, ext } = splitFilenameExt(resolvedFilename);
  const lowerExt = ext.toLowerCase();

  const sources: string[] = [];
  if (kind === 'resource') {
    let title = stripActivitySuffix(activityName);
    // Activity names sometimes repeat the file extension (`notes.pdf`)
    if (lowerExt && title.toLowerCase().endsWith(lowerExt)) title = title.slice(0, -lowerExt.length).trim();
    if (!isGenericActivityName(title)) sources.push(title);
  }
  sources.push(stem);

  for (const src of sources) {
    const out = normalizeStem(src, input);
    if (out) return `${out}${lowerExt}`;
  }
  const fallback = tidy(separatorsToSpaces(stem)) || stem || 'file';
  return `${fallback}${lowerExt}`;
}

/** Moodle appends an accesshide type label to activity link text (`Week 3 slides File`). */
function stripActivitySuffix(name: string): string {
  return name.replace(/\s+/g, ' ').trim().replace(/\s+(?:File|URL|Folder|Page|Assignment)$/, '').trim();
}
