/**
 * Skill file I/O — the second half of the write funnel.
 *
 * Root layout: there is ONE root, `<dshHome>/skills`, and a skill lives at
 * `<root>/<name>/SKILL.md` — depth 1, which is exactly what the host's
 * filesystem provider scans (`isPotentialSkillPath()` rejects
 * `segments.length > 2`). Upstream wrote into a `learned/` subfolder and then
 * had to become a skill provider itself (`lib/provider.js`, rank 330) to make
 * that folder visible; the fork drops the indirection, so a created skill is
 * part of the real library with no registration at all.
 *
 * The two-root machinery (`flatRoot`, `migratable`, `adoptIntoRoot`,
 * `promoteFlat`) is retained for an explicitly configured second `skillsRoot`,
 * and is structurally inert when both roots resolve to the same directory —
 * `flatRoot` becomes null rather than two names for one folder, which is what
 * keeps the migration from "deduplicating" a file with itself.
 *
 * Every write goes through `screenSkillBody`. A caller cannot opt out: this is
 * where bytes land, and a learned skill is loaded into every future session.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { screenSkillBody, screenDescription, escapeBraces, MAX_DESCRIPTION_CHARS } from './sanitize.js';
import { detectLanguage } from './text.js';

/**
 * The HOST's authoritative skill-name rule, copied verbatim from
 * `@deepseek-ai/dsh-skill` (`const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/`).
 *
 * This must not be relaxed to "look reasonable": a name this plugin accepts but
 * the host rejects gets written to disk and then silently ignored by the
 * catalog, and the skill looks saved while being invisible. Underscores, dots,
 * leading/trailing hyphens and doubled hyphens are all invalid upstream.
 */
export const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_NAME_CHARS = 63;
/** The host's real catalog budget; overshooting it is reported, never silent. */
export const DESCRIPTION_LIMIT = MAX_DESCRIPTION_CHARS;
/**
 * The linter that decides whether a created skill may stay on disk.
 *
 * It is the same `skillctl` the rest of this machine uses (`lint --dir`), so a
 * create is checked by the tool that will also be run over the library later.
 * Named here, resolved once, overridable through the environment so a test can
 * point at a stub without editing the source.
 */
export const SKILLCTL_PATH = process.env.DSH_LEARN_SKILLCTL || '/root/bin/skillctl';

const RULE_MARKER = '## 规则';

/**
 * sha256 of a file's bytes — the identity a proposal is filed against.
 *
 * Bytes, not text: the whole point is to notice an intervening edit, and a
 * re-encoding or a line-ending change is an edit too. `null` (unreadable or
 * missing) is deliberately not the empty string: every caller must branch on
 * "I could not read it" instead of comparing it to a real hash.
 */
export function hashFile(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Split text into `{ content, eol }` lines, keeping each line's own terminator.
 *
 * A patch engine over a real skill file must not normalise what it did not
 * touch. This machine's library carries CRLF in parts of the frontmatter, and a
 * "re-render the lines" patcher would rewrite every untouched line's ending —
 * a whole-file diff in review, and a change the proposal never asked for.
 */
function splitEol(text) {
  const source = String(text ?? '');
  const lines = [];
  let start = 0;
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] !== '\n') continue;
    const crlf = i > start && source[i - 1] === '\r';
    lines.push({ content: source.slice(start, crlf ? i - 1 : i), eol: crlf ? '\r\n' : '\n' });
    start = i + 1;
  }
  if (start < source.length) lines.push({ content: source.slice(start), eol: '' });
  return lines;
}

/** `@@ -1,3 +1,4 @@`, with an omitted count meaning 1 and `,0` meaning an insertion. */
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse a unified diff into hunks, refusing anything that cannot be applied.
 *
 * Exported because the proposal store validates a diff's SHAPE when it is filed
 * — a proposal whose patch is unparseable is not a proposal, and finding that
 * out at approval time (after a human has read it) is the wrong moment.
 *
 * Deliberately strict: no fuzz, no offset search. Apply is only ever run after
 * the base hash matched, so an exact context match is provable; a hunk that
 * needs fuzz was generated against different text, and guessing where it goes
 * is how a patch lands somewhere nobody reviewed.
 */
export function parseUnifiedDiff(diff) {
  const text = String(diff ?? '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return { ok: false, reason: 'diff-empty' };
  const raw = text.split('\n');
  // A diff string conventionally ends with a newline; that final empty element
  // is not a line. (An empty CONTEXT line inside a hunk is written as a single
  // space by every diff tool, so nothing is lost by dropping only the last one.)
  if (raw.length > 1 && raw[raw.length - 1] === '') raw.pop();
  const hunks = [];
  let current = null;
  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i];
    if (line.startsWith('@@')) {
      const match = HUNK_HEADER_RE.exec(line);
      if (!match) return { ok: false, reason: 'diff-bad-hunk-header', line: i + 1 };
      current = {
        oldStart: Number(match[1]),
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newCount: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) {
      // File headers (`--- a/x`, `+++ b/x`, `diff --git`, `index`, mode lines).
      if (/^(?:---|\+\+\+|diff |index |old mode|new mode|similarity index|rename )/.test(line)) continue;
      if (!line.trim()) continue;
      return { ok: false, reason: 'diff-bad-preamble', line: i + 1 };
    }
    if (line.startsWith('\\')) {
      const prev = current.lines[current.lines.length - 1];
      if (!prev) return { ok: false, reason: 'diff-stray-no-newline', line: i + 1 };
      prev.noNewline = true;
      continue;
    }
    if (line === '') {
      // Tolerated: some writers strip the single-space prefix of an empty
      // CONTEXT line. Read it as context rather than refusing a usable patch.
      current.lines.push({ op: ' ', text: '', noNewline: false });
      continue;
    }
    const op = line[0];
    if (op !== ' ' && op !== '+' && op !== '-') return { ok: false, reason: 'diff-bad-line-prefix', line: i + 1 };
    current.lines.push({ op, text: line.slice(1), noNewline: false });
  }
  if (!hunks.length) return { ok: false, reason: 'diff-no-hunks' };
  for (const hunk of hunks) {
    const oldLines = hunk.lines.filter((line) => line.op !== '+').length;
    const newLines = hunk.lines.filter((line) => line.op !== '-').length;
    if (oldLines !== hunk.oldCount || newLines !== hunk.newCount) {
      return {
        ok: false,
        reason: 'diff-hunk-count-mismatch',
        at: hunk.oldStart,
        declared: [hunk.oldCount, hunk.newCount],
        actual: [oldLines, newLines],
      };
    }
  }
  return { ok: true, hunks };
}

/**
 * Apply a unified diff to TEXT. Returns the new text, or a refusal.
 *
 * This is the structural fix the fork exists for: a patch edits the existing
 * characters, so a `metadata:` block and `disable-model-invocation: true` that
 * the diff never mentions cannot be dropped. There is no frontmatter parser on
 * this path at all — parsing and re-rendering is exactly how the upstream
 * writer lost those keys from 242 of 243 skills.
 */
export function applyUnifiedDiff(text, diff) {
  const parsed = parseUnifiedDiff(diff);
  if (!parsed.ok) return parsed;
  const base = splitEol(text);
  const out = [];
  let cursor = 0;
  for (const hunk of parsed.hunks) {
    // `,0` means "insert after line oldStart": 0-based index = oldStart itself.
    // With lines present, oldStart is 1-based and the index is oldStart - 1.
    const start = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (start < cursor) return { ok: false, reason: 'diff-overlapping-hunks', at: hunk.oldStart };
    if (start > base.length) return { ok: false, reason: 'diff-hunk-past-eof', at: hunk.oldStart };
    for (let i = cursor; i < start; i += 1) out.push(base[i]);
    let at = start;
    for (const line of hunk.lines) {
      if (line.op === ' ') {
        const have = base[at];
        if (!have || have.content !== line.text) {
          return { ok: false, reason: 'diff-context-mismatch', line: at + 1, expected: line.text, actual: have ? have.content : null };
        }
        // A context line can carry the "\ No newline at end of file" marker too
        // (the last line of both files). Trimming the LAST line's terminator is
        // the only case where a patch legitimately changes a line it did not
        // rewrite; the post-pass below re-terminates any non-final line.
        out.push(line.noNewline ? { content: have.content, eol: '' } : have);
        at += 1;
      } else if (line.op === '-') {
        const have = base[at];
        if (!have || have.content !== line.text) {
          return { ok: false, reason: 'diff-context-mismatch', line: at + 1, expected: line.text, actual: have ? have.content : null };
        }
        at += 1;
      } else {
        // The inserted line adopts the file's ending style: the previous line's
        // when there is one, otherwise the line it is inserted before (an
        // insertion at the very top of a CRLF file must not introduce an LF).
        const previousEol = out.length ? out[out.length - 1].eol : base[at] ? base[at].eol : '\n';
        // A line from a file that had no trailing newline has eol ''; inserting
        // after it must terminate that line first, so the added line takes the
        // naive ending and the post-pass below repairs the pair.
        out.push({ content: line.text, eol: line.noNewline ? '' : previousEol || '\n' });
      }
    }
    cursor = at;
  }
  for (let i = cursor; i < base.length; i += 1) out.push(base[i]);
  // Only the last line may lack a terminator. Inserting after an unterminated
  // final line produced "bnew" before this pass existed.
  for (let i = 0; i < out.length - 1; i += 1) if (!out[i].eol) out[i].eol = '\n';
  return { ok: true, text: out.map((line) => line.content + line.eol).join(''), hunks: parsed.hunks.length };
}

/**
 * Build a unified diff between two texts (content-level; untouched endings are
 * preserved by the applier, not represented here).
 *
 * Lives beside the applier on purpose: proposing and applying are one format,
 * and a round-trip test between two implementations in two modules would test
 * the agreement rather than the format. Bounded — a file big enough to make the
 * LCS table expensive falls back to one common-prefix/suffix replacement, which
 * is coarser to read but still exact to apply. The one change that fallback
 * cannot express is a trailing-newline-only edit on a file past that size: it
 * compares line CONTENT, so it would return no diff and the caller refuses the
 * empty patch rather than writing something it did not describe.
 */
export function makeUnifiedDiff(before, after, { context = 3, from = 'a/SKILL.md', to = 'b/SKILL.md' } = {}) {
  const oldLines = splitEol(before);
  const newLines = splitEol(after);
  const a = oldLines.map((line) => line.content);
  const b = newLines.map((line) => line.content);
  const noEolOld = Boolean(before) && !String(before).endsWith('\n');
  const noEolNew = Boolean(after) && !String(after).endsWith('\n');
  const ops = lineOps(a, b, { noEolOld, noEolNew });
  const hunks = groupHunks(ops, Math.max(0, context));
  if (!hunks.length) return '';
  const lines = [`--- ${from}`, `+++ ${to}`];
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end);
    const oldCount = slice.filter((op) => op.op !== '+').length;
    const newCount = slice.filter((op) => op.op !== '-').length;
    lines.push(`@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@`);
    for (const op of slice) {
      lines.push(`${op.op}${op.text}`);
      // One marker per emitted line: a context line that is last on BOTH sides
      // is emitted once, so it gets one marker, not two.
      const lastOfOld = op.op !== '+' && op.oldIndex === a.length - 1 && noEolOld;
      const lastOfNew = op.op !== '-' && op.newIndex === b.length - 1 && noEolNew;
      if (lastOfOld || lastOfNew) lines.push('\\ No newline at end of file');
    }
  }
  return `${lines.join('\n')}\n`;
}

/** At most this many LCS cells before the coarse fallback takes over. */
const MAX_DIFF_CELLS = 4_000_000;

/**
 * A per-line edit script: ' ' context, '-' removed, '+' added.
 *
 * The trailing-newline status of the two files is part of the last line's
 * identity. "beta\nc" → "beta\nc\n" has no differing CONTENT, so a content-only
 * comparison would produce an empty diff for a real change; treating the final
 * pair as different makes it the ordinary "-last / +last" pair a unified diff
 * already knows how to express.
 */
function lineOps(a, b, { noEolOld = false, noEolNew = false } = {}) {
  const n = a.length;
  const m = b.length;
  const same = (i, j) => a[i] === b[j] && !(i === n - 1 && j === m - 1 && noEolOld !== noEolNew);
  if (n * m > MAX_DIFF_CELLS) {
    let prefix = 0;
    while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix += 1;
    const ops = [];
    for (let i = 0; i < prefix; i += 1) ops.push({ op: ' ', text: a[i], oldIndex: i, newIndex: i });
    for (let i = prefix; i < n - suffix; i += 1) ops.push({ op: '-', text: a[i], oldIndex: i });
    for (let i = prefix; i < m - suffix; i += 1) ops.push({ op: '+', text: b[i], newIndex: i });
    for (let i = n - suffix; i < n; i += 1) ops.push({ op: ' ', text: a[i], oldIndex: i, newIndex: m - (n - i) });
    return ops;
  }
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        same(i, j)
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (same(i, j)) {
      ops.push({ op: ' ', text: a[i], oldIndex: i, newIndex: j });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push({ op: '-', text: a[i], oldIndex: i });
      i += 1;
    } else {
      ops.push({ op: '+', text: b[j], newIndex: j });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ op: '-', text: a[i], oldIndex: i });
    i += 1;
  }
  while (j < m) {
    ops.push({ op: '+', text: b[j], newIndex: j });
    j += 1;
  }
  return ops;
}

/** Group an edit script into hunks with `context` lines around every change. */
function groupHunks(ops, context) {
  const changed = [];
  for (let i = 0; i < ops.length; i += 1) if (ops[i].op !== ' ') changed.push(i);
  if (!changed.length) return [];
  const ranges = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length, index + context + 1);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
  }
  // A hunk's header needs the 1-based line number on each side. A pure
  // insertion has no old line of its own, so its `oldStart` is the line it
  // follows (`,0` means "insert after this line", and 0 means "before the
  // first"), which is what `applyUnifiedDiff` reads back.
  return ranges.map((range) => {
    const oldBefore = ops.slice(0, range.start).filter((op) => op.op !== '+').length;
    const newBefore = ops.slice(0, range.start).filter((op) => op.op !== '-').length;
    const slice = ops.slice(range.start, range.end);
    const hasOld = slice.some((op) => op.op !== '+');
    return {
      start: range.start,
      end: range.end,
      oldStart: hasOld ? oldBefore + 1 : oldBefore,
      newStart: newBefore + 1,
    };
  });
}

/** Whether the host would actually advertise a skill under this name. */
export function isLegalName(name) {
  const value = String(name ?? '');
  return NAME_RE.test(value) && value.length <= MAX_NAME_CHARS;
}

export function nameRefusal(name) {
  return `技能名不合法：${JSON.stringify(name)}（宿主只接受小写字母/数字，段落之间用单个 "-"，且以字母或数字开头结尾；见 @deepseek-ai/dsh-skill 的 SKILL_NAME。别的名字宿主不会报错，只会静默忽略这个技能）`;
}

export function slugify(text, { fallback = 'learned-skill' } = {}) {
  const slug = String(text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, MAX_NAME_CHARS)
    .replace(/-+$/g, '');
  return slug && NAME_RE.test(slug) ? slug : fallback;
}

function yamlScalar(value) {
  const text = String(value ?? '');
  if (text === '' || /[:#\-?*&!|>%@`"'\[\]{}]/.test(text) || /^\s|\s$/.test(text)) {
    return JSON.stringify(text);
  }
  return text;
}

function unquote(value) {
  const text = String(value ?? '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    try {
      return text.startsWith('"') ? JSON.parse(text) : text.slice(1, -1).replace(/''/g, "'");
    } catch {
      return text.slice(1, -1);
    }
  }
  return text;
}

export function parseFrontmatter(text) {
  const source = String(text ?? '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
  if (!match) return { meta: {}, body: source };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    meta[kv[1]] = unquote(kv[2]);
  }
  return { meta, body: source.slice(match[0].length) };
}

/**
 * Clip a description to the host's budget. Returns whether clipping happened so
 * the tool can say so: the old silent 60-char chop removed the routing words
 * that are the whole reason a description exists.
 */
export function fitDescription(value, limit = DESCRIPTION_LIMIT) {
  const screened = screenDescription(value, limit);
  let text = screened.text;
  let clipped = false;
  if (text.length > limit) {
    text = `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
    clipped = true;
  }
  return {
    text,
    clipped,
    length: text.length,
    requested: screened.length,
    limit,
    issues: screened.issues,
    refused: screened.refused,
  };
}

export function buildSkillFile({ name, description, body, meta = {} }) {
  const fit = fitDescription(description);
  const lines = ['---', `name: ${yamlScalar(name)}`, `description: ${yamlScalar(fit.text)}`];
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined || value === null || key === 'name' || key === 'description') continue;
    // A plain object becomes a nested YAML mapping, which is the shape this
    // machine's skills already use for `metadata: { source, verified, tier }`.
    // `parseFrontmatter` stays a flat reader on purpose (the indent puts these
    // lines outside its `^key:` rule), so nothing here changes how an EXISTING
    // file is read — it only lets a creator emit the block.
    if (typeof value === 'object' && !Array.isArray(value)) {
      const nested = Object.entries(value).filter(([, inner]) => inner !== undefined && inner !== null);
      if (!nested.length) continue;
      lines.push(`${key}:`);
      for (const [innerKey, innerValue] of nested) lines.push(`  ${innerKey}: ${yamlScalar(innerValue)}`);
      continue;
    }
    lines.push(`${key}: ${yamlScalar(value)}`);
  }
  lines.push('---', '');
  const screened = screenSkillBody(body);
  return {
    text: `${lines.join('\n')}${screened.text}\n`,
    fit,
    issues: [...fit.issues, ...screened.issues],
    refused: [...new Set([...fit.refused, ...screened.refused])],
  };
}

export function buildSkillBody({ title, description, rules = [], sections = [] }) {
  const parts = [`# ${title || 'Learned skill'}`, ''];
  if (description) parts.push(description, '');
  for (const section of sections) {
    if (!section || !section.body) continue;
    parts.push(`## ${section.title || 'Notes'}`, '', String(section.body).trim(), '');
  }
  if (rules.length) {
    parts.push(RULE_MARKER, '');
    for (const rule of rules) parts.push(rule, '');
  }
  return parts.join('\n').trimEnd();
}

export function tokenize(text) {
  const source = String(text ?? '').toLowerCase();
  const words = source.match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{1,4}/g) || [];
  return words.filter((word) => word.length > 1 || /[\u4e00-\u9fff]/.test(word));
}

/** Stable id for a rule, used for anchors and the undo path. */
export function ruleId(seed) {
  const tokens = tokenize(seed).slice(0, 24).join('|');
  let hash = 0x811c9dc5;
  for (let i = 0; i < tokens.length; i += 1) {
    hash ^= tokens.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(6, '0').slice(0, 10);
}

function copyDir(source, target) {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else writeFileSync(to, readFileSync(from));
  }
}

/**
 * Stage beside the target and rename: a crash mid-write leaves the file it was
 * replacing, not a truncated SKILL.md the host would happily load. Used by the
 * apply path (and by the backup restoration), which must never `writeFileSync`
 * over a live skill file directly.
 */
function writeFileAtomic(file, data) {
  const staged = `${file}.tmp-${process.pid.toString(36)}`;
  try {
    // `data` may be a string or a Buffer (the rollback path restores bytes).
    writeFileSync(staged, data);
    renameSync(staged, file);
  } catch (error) {
    try {
      rmSync(staged, { force: true });
    } catch {
      /* the caller reports the failure; a leftover temp file is the lesser problem */
    }
    throw error;
  }
}

/** `zh` / `en` only when the value names one; `auto`, `und`, junk are not answers. */
function pinnedLanguage(value) {
  const text = String(value ?? '').toLowerCase();
  return text === 'zh' || text === 'en' ? text : null;
}

/**
 * The text a create's language may be detected from: the session evidence that
 * produced the lesson first, never the finished body first.
 *
 * A body is allowed to be mostly commands and paths, which `detectLanguage`
 * honestly calls `'und'`; the observations behind it are prose and say which
 * language the user actually works in. Accepts a plain string so a caller with
 * nothing structured still gives the detector something real.
 */
function provenanceSample(provenance) {
  if (typeof provenance === 'string') return provenance;
  if (!provenance || typeof provenance !== 'object') return '';
  for (const key of ['sample', 'statement', 'text', 'lesson', 'summary']) {
    const value = provenance[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

/**
 * Decide which language a created body is recorded as — never `'und'`.
 *
 * There is no "und-language body": a skill file is prose addressed to a future
 * session, and labelling it with a value that means "could not tell" would be a
 * guess dressed as a fact. The order is the documented one:
 *
 *   1. an explicit `language: 'zh' | 'en'` (the caller pinned it);
 *   2. a pinned `config.language.fallback`;
 *   3. detection over the session's own evidence (`provenance`);
 *   4. detection over the body (a Chinese body is still a Chinese body);
 *   5. English, the fork's documented last resort.
 *
 * Nothing here translates: the body is written exactly as given. The resolved
 * value is reported back so a mismatch is visible instead of silent.
 */
function resolveCreateLanguage({ language, provenance, body, fallback = 'auto' }) {
  const bodyLanguage = detectLanguage(body);
  let resolved = pinnedLanguage(language);
  let source = 'requested';
  if (!resolved) {
    resolved = pinnedLanguage(fallback);
    source = 'config-fallback';
  }
  if (!resolved) {
    const sampled = detectLanguage(provenanceSample(provenance));
    if (sampled !== 'und') {
      resolved = sampled;
      source = 'detected';
    }
  }
  if (!resolved && bodyLanguage !== 'und') {
    resolved = bodyLanguage;
    source = 'detected-body';
  }
  if (!resolved) {
    resolved = 'en';
    source = 'default';
  }
  return {
    language: resolved,
    source,
    bodyLanguage,
    // Only a real disagreement is reported; an `und` body carries no claim.
    mismatch: bodyLanguage !== 'und' && bodyLanguage !== resolved,
  };
}

/**
 * Run `skillctl lint --dir <dir>` and report its verdict.
 *
 * Exit code is the gate. `skillctl` prints its `E ...` lines on STDOUT (not
 * stderr), so the refusal reason takes the first non-empty line of whichever
 * stream actually spoke; claiming "stderr" while reading stdout is how a
 * diagnostic ends up empty. A missing linter fails CLOSED: a create that no
 * linter checked is exactly the skill this gate exists to keep out.
 */
function lintSkillDir(dir) {
  try {
    execFileSync(SKILLCTL_PATH, ['lint', '--dir', dir], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    });
    return { ok: true, reason: '' };
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {
        ok: false,
        reason: `找不到 skillctl（${SKILLCTL_PATH}）：创建没有落地（fail closed，未经 lint 的技能不进库；cannot lint, so nothing was written）`,
      };
    }
    const pick = (stream) =>
      String(stream || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)[0] || '';
    const reason =
      pick(error && error.stderr) ||
      pick(error && error.stdout) ||
      `skillctl lint 退出码 ${error && error.status !== undefined ? error.status : '未知'}`;
    return { ok: false, reason };
  }
}

export function createSkills({
  root,
  legacyRoot = null,
  protectedNames = [],
  managed = null,
  languageFallback = 'auto',
  ledger = null,
  proposals = null,
  backupRoot = null,
}) {
  // `root` is the skills directory itself — the one the host already scans.
  // There is no subfolder appended any more: `<root>/<name>/SKILL.md` is depth 1.
  const learnedDir = String(root ?? '');
  mkdirSync(learnedDir, { recursive: true });

  // Two roots only when the caller really configured two. Passing the same
  // directory twice (the defaults do) would otherwise make `inLearned` and
  // `inFlat` both true for every skill, and the migration's dedupe step would
  // then "prune" one copy of a file against itself — deleting the skill.
  // A null `flatRoot` is the honest representation of "there is no second root".
  const candidateFlat = legacyRoot ? String(legacyRoot) : null;
  const flatRoot = candidateFlat && resolve(candidateFlat) !== resolve(learnedDir) ? candidateFlat : null;
  const dedicatedRoot = flatRoot !== null;
  // `create` makes its directory with a non-recursive `mkdir` (the atomic
  // EEXIST race guard), so both roots must already exist.
  if (flatRoot) mkdirSync(flatRoot, { recursive: true });
  let live = false;

  const activeRoot = () => (dedicatedRoot && live ? learnedDir : flatRoot || learnedDir);
  const roots = () => (dedicatedRoot ? (live ? [learnedDir, flatRoot] : [flatRoot, learnedDir]) : [learnedDir]);

  const dirFor = (name) => {
    const found = locate(name);
    return found ? found.dir : join(activeRoot(), name);
  };
  const fileFor = (name) => join(dirFor(name), 'SKILL.md');

  /** Where a skill physically is right now, preferring the visible root. */
  function locate(name) {
    for (const rootDir of roots()) {
      if (!rootDir) continue;
      const dir = join(rootDir, name);
      if (existsSync(join(dir, 'SKILL.md'))) return { dir, file: join(dir, 'SKILL.md'), root: rootDir };
    }
    return null;
  }

  const inLearned = (name) => existsSync(join(learnedDir, name, 'SKILL.md'));
  const inFlat = (name) => Boolean(flatRoot && existsSync(join(flatRoot, name, 'SKILL.md')));
  /** Still in the shared root while a dedicated copy is absent: movable. */
  const migratable = (name) => inFlat(name) && !inLearned(name);

  const protectedSet = new Set(protectedNames);

  /** mtime as an ISO string, or '' when the file vanished under us. */
  const safeMtime = (file) => {
    try {
      return statSync(file).mtime.toISOString();
    } catch {
      return '';
    }
  };

  const exists = (name) => locate(name) !== null;
  const existsAnywhere = (name) => exists(name);

  const read = (name) => {
    const found = locate(name);
    if (!found) return null;
    const parsed = parseFrontmatter(readFileSync(found.file, 'utf8'));
    return { name, file: found.file, meta: parsed.meta, body: parsed.body, legacy: !inLearned(name) };
  };

  const list = ({ includeLegacy = true } = {}) => {
    const names = new Set();
    for (const rootDir of [learnedDir, includeLegacy ? flatRoot : null]) {
      if (!rootDir) continue;
      try {
        for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
          if (entry.isDirectory() && existsSync(join(rootDir, entry.name, 'SKILL.md'))) names.add(entry.name);
        }
      } catch {
        /* empty root */
      }
    }
    return [...names].sort().map((name) => {
      const record = read(name);
      return record
        ? { name, description: record.meta.description || '', file: record.file, legacy: record.legacy, updatedAt: safeMtime(record.file) }
        : null;
    }).filter(Boolean);
  };

  /**
   * Write a skill. Returns `{ ok, file, fit, issues, refused }`; a refusal
   * never touches disk, so a rejected body cannot half-land.
   *
   * The rule-count guard exists because keeping the `## 规则` HEADING is not the
   * same as keeping the rules. v0.2.3 rewrote a protected skill with the marker
   * intact and every bullet gone, and reported success — the heading is a label,
   * the bullets are the entire value of the file. `dropRules` is the explicit
   * way to say "yes, I mean to remove rules"; only `undo` and `consolidate`,
   * which remove rules ON PURPOSE and one at a time, pass it.
   */
  const write = (name, { description = '', body = '', meta = {}, dropRules = false } = {}) => {
    if (!isLegalName(name)) return { ok: false, refused: [nameRefusal(name)] };
    // Update in place: a skill that already lives somewhere is rewritten THERE,
    // never in `activeRoot()`. The two disagree for as long as the activation
    // probe is unanswered — `activeRoot()` is still the shared root while
    // `locate()` already finds the dedicated copy — and writing to the wrong
    // one creates a second copy that the migration then has to judge. v0.3.0
    // shipped that: activation wrote the plugin's own skill file into the
    // shared root, the probe then succeeded, and the migration deleted the
    // fresh copy as a duplicate of the stale one. The text was silently
    // reverted on every single start.
    const dir = dirFor(name);
    if (protectedSet.has(name) && exists(name)) {
      // Protected skills may be rewritten by the plugin itself, never gutted.
      const current = read(name);
      if (!String(body || '').includes(RULE_MARKER) && current && current.body.includes(RULE_MARKER)) {
        return { ok: false, refused: [`${name} 是常驻技能，写入必须保留「${RULE_MARKER}」段，否则会丢掉已学规则`] };
      }
      if (!dropRules && current) {
        const before = readRulesFromBody(current.body).length;
        const after = readRulesFromBody(body).length;
        if (after < before) {
          return {
            ok: false,
            refused: [
              `${name} 现在有 ${before} 条规则，这次写入只剩 ${after} 条——规则删掉就没了，所以拒绝静默缩水。` +
                `要撤掉单条用 learn action=undo ruleId=…；整体重写确实该减少，就在 learn_skill_manage 里显式传 dropRules=true。`,
            ],
          };
        }
      }
    }
    const built = buildSkillFile({ name, description, body, meta });
    if (built.refused.length) return { ok: false, refused: built.refused, issues: built.issues };
    mkdirSync(dir, { recursive: true });
    // tmp + rename: a crash mid-write must not leave a truncated SKILL.md, which
    // is a skill the host would happily load and the user would have to repair
    // by hand. v0.1 did this; the rewrite dropped it.
    const target = join(dir, 'SKILL.md');
    const staged = `${target}.tmp-${process.pid.toString(36)}`;
    writeFileSync(staged, built.text, 'utf8');
    try {
      renameSync(staged, target);
    } catch (error) {
      try {
        rmSync(staged, { force: true });
      } catch {
        /* nothing else to do */
      }
      return { ok: false, refused: [`写入 ${target} 失败：${error && error.message ? error.message : error}`] };
    }
    return { ok: true, file: target, fit: built.fit, issues: built.issues, refused: [] };
  };

  /**
   * Create a NEW skill at `<root>/<name>/SKILL.md` (depth 1), lint-gated.
   *
   * This is the fork's create funnel, as distinct from `write()` above (which
   * rewrites an existing skill and is what `learn_skill_manage update` and the
   * umbrellas use):
   *
   *   - an existing name is REFUSED — a lesson that fits an existing skill
   *     belongs in a proposal, not in an overwrite;
   *   - the new directory is created, written atomically, then handed to
   *     `skillctl lint`; a non-zero exit deletes the whole directory again, so a
   *     create either lands as a skill the linter accepted or leaves nothing;
   *   - `ruleBudgetChars` is deliberately NOT enforced. It is a ceiling on
   *     growing an umbrella, not on a new skill: 116 of the 243 skills in this
   *     machine's library exceed 9000 characters, and refusing to create one
   *     would be enforcing a rule about appends on a document that is not an
   *     append;
   *   - authorship AND consent are recorded together (`claim` + `setAdopted`).
   *     `claim()` never adopts, and `setAdopted()` is the only thing that may;
   *     creating a skill is its own vouching, so both are required.
   *
   * `setAdopted` takes the store lock and is NOT reentrant, so this function
   * must be called OUTSIDE any held lock (in particular never inside
   * `review.remember`'s transaction). It does not take a lock of its own.
   *
   * @param options - `{ name, description, body, language, provenance, meta }`.
   * @returns `{ ok: true, path, ... }` or `{ ok: false, reason }`.
   */
  const create = ({ name, description = '', body = '', language = 'auto', provenance = null, meta = {} } = {}) => {
    // Authorship + consent are part of creating, not an optional extra. A
    // `createSkills` with no sidecar cannot satisfy that, so it must not pretend
    // to: silently writing a skill nobody owns or adopted is the half-created
    // state this funnel exists to make impossible.
    if (!managed) {
      return { ok: false, reason: 'create 需要 managed（归属与采纳是创建的一部分），这个实例没有接上 sidecar（create needs the sidecar: authorship and consent are part of creating）' };
    }
    if (!isLegalName(name)) return { ok: false, reason: nameRefusal(name) };
    // Refuse when the name exists in ANY root, not just the target one.
    //
    // This is the data-loss guard. In a two-root install a user's own skill can
    // live in the legacy root while `learnedDir` is empty; creating there used
    // to write a second copy, claim the name as ours, and then let
    // `migrateOwnSkills` judge the user's copy a stale duplicate and delete it
    // (a prune, not an archive). `write()` already follows `locate()`; create
    // must refuse on the same evidence.
    const found = locate(name);
    if (found) {
      return {
        ok: false,
        reason: `技能已存在：${name}（${found.file}）。create 只建新技能——已有技能的改动要走 proposal，不能整份覆盖（already exists in ${found.root}: create only makes new skills; change an existing one with a proposal）`,
        path: found.file,
        exists: true,
      };
    }
    // A directory with no SKILL.md is not ours either: it may hold
    // `references/`, `assets/` or the user's own drafts. Check both roots, for
    // the same reason the skill check above does.
    const occupied = roots().find((rootDir) => rootDir && existsSync(join(rootDir, name)));
    if (occupied) {
      return {
        ok: false,
        reason: `目标目录已存在但不是技能：${join(occupied, name)}。create 只在空目录里落新技能，免得踩掉别人的文件（target directory exists and is not a skill: refusing to write over someone else's files）`,
        path: join(occupied, name, 'SKILL.md'),
        exists: true,
      };
    }
    // Follow `activeRoot()`, exactly like `write()`. Before the visibility probe
    // answers, that is the shared root the host already scans; a create must not
    // leave a skill in a folder the catalogue cannot load. After the probe, it
    // is the dedicated root.
    const dir = join(activeRoot(), name);
    const target = join(dir, 'SKILL.md');

    const resolved = resolveCreateLanguage({ language, provenance, body, fallback: languageFallback });
    const built = buildSkillFile({
      name,
      description,
      body,
      meta: {
        // Caller-supplied human-meaningful keys (`learn-when`, `learn-rule`).
        // `write()` has always carried these for an existing skill; a create
        // that silently dropped them would make the tool's documented
        // parameters behave differently for a new name than for an old one.
        // Spread FIRST so the convention block below cannot be clobbered, and
        // `buildSkillFile` filters the system keys itself.
        ...(meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {}),
        // The machine's own convention for a skill this loop wrote:
        // provenance, a timestamp, and which catalogue tier it starts in.
        metadata: {
          source: 'learn',
          verified: new Date().toISOString().slice(0, 10),
          tier: 'model',
        },
      },
    });
    if (built.refused.length) return { ok: false, reason: built.refused.join('；'), issues: built.issues };

    // Non-recursive `mkdir` is the atomic claim on the directory: two creates
    // racing for one name both pass the checks above, and only one may win.
    // `activeRoot()` exists whenever this factory is built (both roots are
    // created up front when the caller configured two).
    try {
      mkdirSync(dir);
    } catch (error) {
      if (error && error.code === 'EEXIST') {
        return {
          ok: false,
          reason: `目标目录已存在但不是技能：${dir}。create 只在空目录里落新技能，免得踩掉别人的文件（target directory exists and is not a skill: refusing to write over someone else's files）`,
          path: target,
          exists: true,
        };
      }
      return { ok: false, reason: `无法创建 ${dir}：${error && error.message ? error.message : error}` };
    }
    const staged = `${target}.tmp-${process.pid.toString(36)}`;
    try {
      writeFileSync(staged, built.text, 'utf8');
      renameSync(staged, target);
    } catch (error) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* the create already failed; a leftover temp dir is the lesser problem */
      }
      return { ok: false, reason: `写入 ${target} 失败：${error && error.message ? error.message : error}` };
    }

    // Fail closed: a skill the library's own linter refuses is not a skill.
    const gate = lintSkillDir(dir);
    if (!gate.ok) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        return {
          ok: false,
          reason: `${gate.reason}（并且回滚失败，目录留在 ${dir}：${error && error.message ? error.message : error}；rollback failed too）`,
          rolledBack: false,
        };
      }
      return { ok: false, reason: gate.reason, rolledBack: true, issues: built.issues };
    }

    // Ownership and consent, outside any lock. A brand-new name has no prior
    // record, so `claim` legitimately owns it (owner: dsh-learn) and the
    // explicit `createdBy` is what makes it archivable later (Task 7). An
    // EXISTING skill never reaches this point — refused above — so a create
    // cannot claim, or adopt, somebody else's original.
    const source =
      provenance && typeof provenance === 'object' && typeof provenance.source === 'string' && provenance.source
        ? provenance.source
        : 'create';
    managed.claim(name, { createdBy: 'learn', kind: 'class', source, file: target, rules: readRulesFromBody(built.text).length });
    // Built-in protected names are never adoption-gated by design; for every
    // other name this is the vouching step and its return value is reported.
    const protectedName = managed.isProtected(name);
    const adopted = protectedName ? false : managed.setAdopted(name, true);
    if (!protectedName && !adopted) {
      // A create that accepted authorship but not consent is the half-created
      // state this funnel refuses. Undo both halves rather than leave a skill
      // nothing may ever propose to.
      managed.release(name);
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* the refusal below still tells the caller where it is */
      }
      return { ok: false, reason: `归属已记录但采纳失败，创建已回滚（authorship was recorded but consent failed; rolled back rather than leave a half-created skill）` };
    }

    // Every write decision leaves a ledger row, exactly like the tool path
    // (`learn_skill_manage`). Without this, a create would be the one write the
    // ledger cannot explain. An observer must never break a write.
    if (typeof ledger === 'function') {
      try {
        ledger({
          action: 'skill.create',
          skill: name,
          file: target,
          description: built.fit.text,
          createdBy: 'learn',
          adopted,
          ...(protectedName ? { adoptionSkipped: true } : {}),
          language: resolved.language,
          languageSource: resolved.source,
          session: provenance && typeof provenance === 'object' && typeof provenance.session === 'string' ? provenance.session : '',
        });
      } catch {
        /* the ledger is a record, never a blocker */
      }
    }

    return {
      ok: true,
      path: target,
      file: target,
      name,
      language: resolved.language,
      languageSource: resolved.source,
      bodyLanguage: resolved.bodyLanguage,
      languageMismatch: resolved.mismatch,
      adopted,
      ...(protectedName ? { adoptionSkipped: 'protected' } : {}),
      issues: built.issues,
    };
  };

  /**
   * Apply a filed diff proposal to the skill it targets.
   *
   * THE ONLY WRITE PATH FOR AN EXISTING SKILL IN THIS FORK. `write()` rewrites a
   * whole document from parsed fields; this one edits the existing characters, so
   * every frontmatter key the diff does not mention survives by construction —
   * `metadata:` (242/243 skills) and `disable-model-invocation: true` (186/243)
   * included. There is no parsing of frontmatter anywhere on this path.
   *
   * Sequence, and why each step is where it is:
   *   1. resolve the record and its state (a rejected, applied, stale or expired
   *      proposal is not silently retried — it is reported);
   *   2. re-check consent: adoption may have been withdrawn since filing, and a
   *      write must reflect consent at the moment of writing;
   *   3. verify the BASE HASH before touching anything. A mismatch means the file
   *      changed after the proposal was filed (a hand edit, another session), so
   *      the proposal is marked stale and the file is left exactly as it is;
   *   4. apply the patch in memory; refuse before writing if it does not fit;
   *   5. BACK UP to `<home>/learn/backups/<name>/<ts>.md` and verify the backup's
   *      hash before the live file is touched;
   *   6. write atomically, lint the directory, and restore the backup if the
   *      linter refuses the result;
   *   7. record the apply in the ledger.
   *
   * The rule budget (`RULE_BUDGET_CHARS`) is deliberately NOT consulted. It is a
   * ceiling on growing a generated umbrella body; 116 of the 243 skills on this
   * machine already exceed 9000 characters, and a patch that appends a sentence
   * to one of them is an edit, not a regeneration. The linter, not a character
   * count, is what decides whether the result may stay.
   *
   * @param options - `{ id, allowExpired }`.
   * @returns `{ ok: true, path, ... }` or `{ ok: false, reason, message }`, where
   *   `reason` is a stable code (`stale`, `not-found`, `unadopted`, ...).
   */
  const applyProposal = ({ id, allowExpired = false } = {}) => {
    const refuse = (reason, message, extra = {}) => ({ ok: false, reason, message, ...extra });
    if (!proposals) {
      return refuse(
        'no-store',
        '没有接上提案存储，无法应用（no proposal store is wired: a diff cannot be resolved）',
      );
    }
    // Consent is the authorization for an apply, and it lives in the sidecar.
    // An instance without one cannot prove the owner ever adopted the target, so
    // it must not write — the same fail-closed stance `create` takes.
    if (!managed) {
      return refuse(
        'no-sidecar',
        '没有接上 managed，无法确认这个技能被采纳过，拒绝写入（no sidecar: consent cannot be verified, so nothing is written）',
      );
    }
    const key = String(id || '');
    if (!key) return refuse('id-required', '需要提案 id（a proposal id is required）');
    const proposal = proposals.get(key);
    if (!proposal) return refuse('not-found', `没有这条提案：${key}（no such proposal）`);
    if (proposal.status === 'applied') {
      return refuse('already-applied', `提案 ${key} 已经应用过（already applied）`, { path: proposal.appliedPath || '' });
    }
    if (proposal.status === 'rejected') {
      return refuse('rejected', `提案 ${key} 已被拒绝，不再应用（rejected proposals are never applied）`);
    }
    if (proposal.status === 'stale') {
      return refuse('stale', `提案 ${key} 已过期失效：技能文件在提出后被改过（stale base: refusing to clobber an intervening edit）`);
    }
    if (proposal.expired && !allowExpired) {
      return refuse(
        'expired',
        `提案 ${key} 超过 ${proposal.expiryDays} 天未确认，已过期；确认要应用请显式 allowExpired（expired after the retention window; pass allowExpired to apply it deliberately）`,
      );
    }
    const name = String(proposal.name || '');
    const found = locate(name);
    if (!found) {
      return refuse('missing', `技能不存在：${name}（the target skill is gone）`, { name });
    }
    // Consent at write time, not at filing time. The library owner may have
    // withdrawn adoption after the proposal was filed, and applying anyway
    // would be the permission widening this fork exists to prevent.
    if (!managed.isProtected(name) && !managed.isAdopted(name)) {
      return refuse(
        'unadopted',
        `${name} 现在没有被采纳，不能写入（not adopted any more: adopt it before applying）`,
        { name },
      );
    }
    // One read: the hash and the text the patch is applied to must describe the
    // SAME bytes. Reading twice leaves a window in which the hash checks one
    // version and the patch edits another.
    let beforeBytes;
    try {
      beforeBytes = readFileSync(found.file);
    } catch (error) {
      return refuse('unreadable', `读不到 ${found.file}，未作任何改动（the skill file is unreadable; nothing was written）`, { file: found.file });
    }
    const beforeHash = createHash('sha256').update(beforeBytes).digest('hex');
    if (String(proposal.baseHash || '') !== beforeHash) {
      proposals.markStale(key, { hash: beforeHash });
      if (typeof ledger === 'function') {
        try {
          ledger({
            action: 'proposal.stale',
            skill: name,
            proposalId: key,
            baseHash: proposal.baseHash,
            hash: beforeHash,
          });
        } catch {
          /* the ledger is a record, never a blocker */
        }
      }
      return refuse(
        'stale',
        `${name} 在提案提出后又被改过（基线与现在不一致），拒绝应用以免覆盖别人的改动；文件未动（stale base: the skill changed after the proposal was filed, so nothing was written）`,
        { file: found.file, baseHash: proposal.baseHash, hash: beforeHash },
      );
    }
    const before = beforeBytes.toString('utf8');
    if (!Buffer.from(before, 'utf8').equals(beforeBytes)) {
      // A textual patch cannot preserve bytes it cannot round-trip. Refusing is
      // the honest answer; a lossy rewrite of the parts nobody reviewed is not.
      return refuse('unreadable', `${found.file} 不是有效的 UTF-8，文本补丁会损坏未改动的字节，未写入（not valid UTF-8: a textual patch would corrupt bytes it did not touch）`, { file: found.file });
    }
    const patched = applyUnifiedDiff(before, proposal.diff);
    if (!patched.ok) {
      // Only reachable when the diff does not fit its own declared base — a
      // malformed or hand-edited proposal. The file is untouched.
      return refuse(
        'patch-failed',
        `提案的补丁对不上现有正文（${patched.reason}），文件未动（the patch does not apply to this text; nothing was written）`,
        { file: found.file, detail: patched },
      );
    }
    if (patched.text === before) {
      return refuse('no-change', '这条提案应用后正文没有任何变化，未写入（the patch changes nothing; nothing was written）', { file: found.file });
    }

    // ---- backup BEFORE the write, and prove the backup is good -------------
    if (!backupRoot) {
      return refuse(
        'no-backup-root',
        '没有备份目录，拒绝写入：没有备份的改动不可回滚（no backup root configured: refusing to write without a rollback copy）',
      );
    }
    const backupDir = join(backupRoot, name);
    let backup = '';
    try {
      mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backup = join(backupDir, `${stamp}.md`);
      for (let n = 2; existsSync(backup); n += 1) backup = join(backupDir, `${stamp}-${n}.md`);
      writeFileSync(backup, beforeBytes);
    } catch (error) {
      return refuse(
        'backup-failed',
        `备份失败，未写入任何改动（the backup could not be written, so the skill was left untouched）：${backup || backupDir} ${error && error.message ? error.message : error}`,
        { file: found.file },
      );
    }
    if (hashFile(backup) !== beforeHash) {
      return refuse('backup-failed', `备份内容与原文不一致，未写入（the backup does not match the original bytes; nothing was written）`, {
        file: found.file,
        backup,
      });
    }

    try {
      writeFileAtomic(found.file, patched.text);
    } catch (error) {
      return refuse(
        'write-failed',
        `写入 ${found.file} 失败，文件保持原样（the atomic write failed; the old bytes are still in place）：${error && error.message ? error.message : error}`,
        { file: found.file, backup },
      );
    }

    // ---- the library's own linter decides whether the result may stay ------
    const gate = lintSkillDir(found.dir);
    if (!gate.ok) {
      let rolledBack = false;
      let restoreNote = '';
      try {
        writeFileAtomic(found.file, readFileSync(backup));
        rolledBack = hashFile(found.file) === beforeHash;
        if (!rolledBack) restoreNote = '（恢复后的内容与原文哈希不一致）';
      } catch (error) {
        restoreNote = `（恢复失败：${error && error.message ? error.message : error}）`;
      }
      if (typeof ledger === 'function') {
        try {
          ledger({ action: 'proposal.rollback', skill: name, proposalId: key, reason: gate.reason, rolledBack, backup });
        } catch {
          /* the ledger is a record, never a blocker */
        }
      }
      return refuse(
        'lint-failed',
        `${gate.reason}｜${rolledBack ? '已回滚到应用前的字节' : '回滚未完成'}${restoreNote}（the linter refused the patched skill; ${rolledBack ? 'restored from the backup' : 'rollback incomplete'}）`,
        { rolledBack, backup, file: found.file },
      );
    }

    const appliedHash = hashFile(found.file);
    proposals.markApplied(key, { hash: appliedHash, backup, path: found.file });
    if (typeof ledger === 'function') {
      try {
        ledger({
          action: 'proposal.apply',
          skill: name,
          proposalId: key,
          file: found.file,
          backup,
          baseHash: proposal.baseHash,
          hash: appliedHash,
          hunks: patched.hunks,
        });
      } catch {
        /* the ledger is a record, never a blocker */
      }
    }
    return {
      ok: true,
      path: found.file,
      file: found.file,
      name,
      backup,
      hunks: patched.hunks,
      hash: appliedHash,
      descriptionChanged: false,
    };
  };

  /** Move a legacy skill into the learned root, preserving its content. */
  const adoptIntoRoot = (name) => {
    if (!flatRoot) return { ok: false, reason: '未配置旧技能根' };
    const source = join(flatRoot, name);
    const target = join(learnedDir, name);
    if (!existsSync(join(source, 'SKILL.md'))) return { ok: false, reason: `旧根里没有 ${name}` };
    if (existsSync(target)) return { ok: false, reason: `目标已存在：${target}` };
    try {
      mkdirSync(learnedDir, { recursive: true });
      try {
        renameSync(source, target);
      } catch {
        // Cross-device or locked: copy then remove, so the skill survives.
        copyDir(source, target);
        rmSync(source, { recursive: true, force: true });
      }
    } catch (error) {
      return { ok: false, reason: `迁移失败：${error && error.message ? error.message : error}` };
    }
    return { ok: true, from: source, to: target, file: join(target, 'SKILL.md') };
  };

  /**
   * Archive = move out of the live root into the plugin's archive directory.
   * Never a delete; a bad archive is recoverable by moving the directory back.
   */
  const archive = (name, { archiveDir, adopt = false, managed = () => false } = {}) => {
    if (!isLegalName(name)) return { ok: false, reason: nameRefusal(name) };
    if (protectedSet.has(name)) {
      return { ok: false, reason: `${name} 在受保护名单里（插件自身的常驻技能），不能归档` };
    }
    const found = locate(name);
    if (!found) return { ok: false, reason: `技能不存在：${name}` };
    const dir = found.dir;
    if (!managed(name) && !adopt) {
      return { ok: false, reason: `${name} 不在 managed.json 里（不是本插件创建的技能）。共享技能根里的其他技能不会被自动流程碰；确要归档请显式 adopt=true` };
    }
    if (!archiveDir) return { ok: false, reason: '未提供归档目录' };
    mkdirSync(archiveDir, { recursive: true });
    let target = join(archiveDir, name);
    if (existsSync(target)) target = `${target}-${Date.now().toString(36)}`;
    try {
      try {
        renameSync(dir, target);
      } catch {
        copyDir(dir, target);
        rmSync(dir, { recursive: true, force: true });
      }
    } catch (error) {
      return { ok: false, reason: `归档失败：${error && error.message ? error.message : error}` };
    }
    return { ok: true, from: dir, to: target, adopted: !managed(name) };
  };

  const remove = (name, { managed = () => false, adopt = false } = {}) => {
    if (protectedSet.has(name)) return { ok: false, reason: `${name} 在受保护名单里，不能删除` };
    const found = locate(name);
    if (!found) return { ok: false, reason: `技能不存在：${name}` };
    const dir = found.dir;
    if (!managed(name) && !adopt) {
      return { ok: false, reason: `${name} 不是本插件创建的技能（不在 managed.json）。删除是不可逆的，确要删除请显式 adopt=true` };
    }
    rmSync(dir, { recursive: true, force: true });
    return { ok: true, dir };
  };

  /**
   * Remove the shared-root copy of a skill that now also lives in the dedicated
   * root. Only ever called for a skill this plugin owns: the dedicated copy is
   * authoritative, and leaving both would let the older one shadow it.
   */
  const dropFlatCopy = (name) => {
    if (!flatRoot) return { ok: false, reason: '未配置共享技能根' };
    const dir = join(flatRoot, name);
    if (!existsSync(join(dir, 'SKILL.md'))) return { ok: false, reason: `共享根里没有 ${name}` };
    if (!inLearned(name)) return { ok: false, reason: `专用目录里没有 ${name} 的副本，不能删共享根里的那份` };
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      return { ok: false, reason: `移除共享根副本失败：${error && error.message ? error.message : error}` };
    }
    return { ok: true, dir };
  };

  /**
   * Both copies of one skill, with the text and the mtime of each.
   *
   * The dedupe decision cannot be made from "which root is which": during the
   * activation window the SHARED copy is routinely the newer one, because that
   * is where a not-yet-live plugin writes. Only the bytes and their timestamps
   * say which one the user would miss.
   */
  const copies = (name) => {
    const at = (rootDir) => {
      if (!rootDir) return null;
      const dir = join(rootDir, name);
      const file = join(dir, 'SKILL.md');
      if (!existsSync(file)) return null;
      let text = '';
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        // Unreadable is not the same as absent: report it with empty text and no
        // mtime, so the caller keeps the OTHER copy rather than deleting a file
        // it could not even read.
        return { dir, file, text: '', mtime: '', unreadable: true };
      }
      return { dir, file, text, mtime: safeMtime(file) };
    };
    return { learned: at(learnedDir), flat: at(flatRoot) };
  };

  /**
   * Move the shared copy into the dedicated root, replacing whatever is there.
   *
   * Used when the shared copy turns out to be the newer one. A move, not a
   * copy: a failed rename falls back to copy-then-remove, so the text is in the
   * destination before it leaves the source.
   */
  const promoteFlat = (name) => {
    if (!flatRoot) return { ok: false, reason: '未配置共享技能根' };
    const source = join(flatRoot, name);
    const target = join(learnedDir, name);
    if (!existsSync(join(source, 'SKILL.md'))) return { ok: false, reason: `共享根里没有 ${name}` };
    try {
      mkdirSync(learnedDir, { recursive: true });
      rmSync(target, { recursive: true, force: true });
      try {
        renameSync(source, target);
      } catch {
        copyDir(source, target);
        rmSync(source, { recursive: true, force: true });
      }
    } catch (error) {
      return { ok: false, reason: `提升共享根副本失败：${error && error.message ? error.message : error}` };
    }
    return { ok: true, from: source, to: join(target, 'SKILL.md') };
  };

  const search = (query, { limit = 10 } = {}) => {
    const tokens = new Set(tokenize(query));
    if (!tokens.size) return [];
    const scored = [];
    for (const entry of list()) {
      const record = read(entry.name);
      if (!record) continue;
      const haystack = new Set(tokenize(`${record.meta.description || ''} ${record.body}`));
      let overlap = 0;
      for (const token of tokens) if (haystack.has(token)) overlap += 1;
      if (overlap > 0) scored.push({ name: entry.name, score: overlap / tokens.size, description: record.meta.description || '' });
    }
    return scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
  };

  // ------------------------------------------------------------- rule helpers
  /**
   * Split a `## 规则` body section into individual bullet rules.
   *
   * Pure, and takes the BODY rather than a skill name, so the write guard can
   * count the rules in a rewrite that is not on disk yet — which is the whole
   * point of having the guard.
   */
  const readRulesFromBody = (bodyText) => {
    const body = String(bodyText || '');
    const index = body.indexOf(RULE_MARKER);
    if (index === -1) return [];
    const section = body.slice(index + RULE_MARKER.length);
    const stop = section.search(/\n##\s/);
    const text = stop === -1 ? section : section.slice(0, stop);
    const rules = [];
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line.startsWith('- ') && !line.startsWith('* ')) continue;
      const ruleText = line.slice(2).trim();
      const anchor = /<!--\s*(?:r:)?([A-Za-z0-9_-]+)\s*-->/.exec(ruleText);
      rules.push({ id: anchor ? anchor[1] : ruleId(ruleText), text: ruleText.replace(/<!--[\s\S]*?-->/g, '').trim(), raw: line });
    }
    return rules;
  };

  /** Split the `## 规则` section of a stored skill into individual bullet rules. */
  const readRules = (name) => {
    const record = read(name);
    return record ? readRulesFromBody(record.body) : [];
  };

  /**
   * Remove one rule by id, leaving the rest of the file (and other sections)
   * untouched. This is what makes a single learning undoable instead of the
   * user having to hand-edit an always-on file.
   */
  const removeRule = (name, id) => {
    const record = read(name);
    if (!record) return { ok: false, reason: `技能不存在：${name}` };
    const rules = readRules(name);
    const target = rules.find((rule) => rule.id === id);
    if (!target) return { ok: false, reason: `没找到规则 ${id}（现有：${rules.map((r) => r.id).join(', ') || '无'}）` };
    const lines = record.body.split('\n');
    const at = lines.findIndex((line) => line.trim() === target.raw);
    if (at === -1) return { ok: false, reason: `规则 ${id} 在文件中已变化，未改动` };
    lines.splice(at, 1);
    const body = lines.join('\n').replace(/\n{3,}/g, '\n\n');
    // Removing one rule is the whole purpose here, so the shrink guard is told
    // to stand down — explicitly, one rule, by id.
    const written = write(name, { description: record.meta.description || '', body, meta: metaOf(record), dropRules: true });
    if (!written.ok) return { ok: false, reason: written.refused.join('；') };
    return { ok: true, removed: target, remaining: rules.length - 1 };
  };

  /** Replace one rule's text in place (used by consolidate). */
  const replaceRule = (name, id, nextText) => {
    const record = read(name);
    if (!record) return { ok: false, reason: `技能不存在：${name}` };
    const rules = readRules(name);
    const target = rules.find((rule) => rule.id === id);
    if (!target) return { ok: false, reason: `没找到规则 ${id}` };
    const lines = record.body.split('\n');
    const at = lines.findIndex((line) => line.trim() === target.raw);
    if (at === -1) return { ok: false, reason: `规则 ${id} 在文件中已变化，未改动` };
    lines[at] = `- ${String(nextText).trim()}`;
    const body = lines.join('\n');
    const written = write(name, { description: record.meta.description || '', body, meta: metaOf(record) });
    return written.ok ? { ok: true, from: target, to: nextText } : { ok: false, reason: written.refused.join('；') };
  };

  /** Frontmatter worth preserving across a rewrite. */
  const metaOf = (record) => {
    const keep = ['session', 'learned-at', 'source'];
    const meta = {};
    for (const key of keep) if (record.meta[key]) meta[key] = record.meta[key];
    return meta;
  };

  return {
    root,
    learnedDir,
    legacyRoot: flatRoot,
    /** True only when a second, distinct root was configured. */
    hasDedicatedRoot: () => dedicatedRoot,
    activeRoot,
    setLive: (value) => {
      live = value === true;
      return live;
    },
    isLive: () => live,
    inLearned,
    inFlat,
    migratable,
    locate,
    dirFor,
    fileFor,
    exists,
    existsAnywhere,
    read,
    list,
    create,
    applyProposal,
    write,
    adoptIntoRoot,
    dropFlatCopy,
    promoteFlat,
    copies,
    archive,
    remove,
    search,
    readRules,
    removeRule,
    replaceRule,
    tokenize,
    slugify,
    escapeBraces,
    relativeToLearned: (file) => relative(learnedDir, file),
  };
}
