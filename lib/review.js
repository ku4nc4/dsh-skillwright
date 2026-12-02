/**
 * The post-turn review — the heart of the plugin.
 *
 * The obvious way to ask "should any skill be saved after this turn?" is to
 * spend another model call on it. DSH gives us a cheaper primitive for the same
 * job: the session event feed plus a bounded, already-distilled observation
 * window (see `capture.js`). So the reviewer runs with ZERO extra model calls
 * and never mutates the conversation or the prompt — the two invariants that
 * matter (the prefix cache is never invalidated, self-improvement never blocks
 * a turn). The price is that a regex cannot judge meaning, which is why the
 * deterministic path proposes and only the model writes.
 *
 * What changed after the first version wrote its own debug monologue into the
 * user's preference skill:
 *
 *   The deterministic path no longer WRITES. It proposes. A regex can recall
 *   and score — it cannot judge whether a sentence is a transferable rule, and
 *   pretending otherwise put the policy text in the tool description while a
 *   pattern bank sat in the judgement seat. Proposals land in `pending.json`
 *   with the gate verdict attached, and the model promotes them through the
 *   validated `learn_skill_manage` path. The one path where the model IS present
 *   (`learn action=note`) writes immediately, because there the judgement has
 *   already been made by the thing that is actually qualified to make it.
 *
 * Every decision — proposed, promoted, merged, dropped, undone — lands in the
 * ledger with its reason and its session, so "why does this skill exist" and
 * "who wrote this rule" are always answerable.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { KIND_LABEL } from './capture.js';
import { KIND_LABEL_EN, proseLanguage } from './text.js';
import { screenSkillBody, screenStatement } from './sanitize.js';
import { RULE_MARKER, applyUnifiedDiff, buildSkillBody, makeUnifiedDiff, writeFileAtomic } from './skills.js';
import { diffTargetProblem, isLegalName, nameRefusal, parseUnifiedDiff, ruleId } from './skills.js';
import { SHAPE_REFUSALS, SIGNAL, classifyText, condense, fingerprint, gateObservation, looksLikeIncidentReport, outputLanguage, tokenize, userDirectiveOk } from './text.js';

/** Class-level umbrellas. A lesson must fit one of these, or nothing is written. */
export const UMBRELLAS = Object.freeze({
  'durable-preferences': {
    title: '用户长期偏好',
    description: '用户对协作方式的长期要求：语言、格式、详略、流程与验证标准。命中「记住」「以后」时加载。',
    whenToUse: '当任务是按用户偏好交付（写代码、解释、汇报、排版）且不确定格式或详略取舍时',
  },
  'tool-recovery': {
    title: '工具/命令失败后的排查与恢复',
    description: '工具、命令或构建失败后真正修好它的做法：先看什么、按什么顺序排查、哪条命令能复原。命中「报错」时加载。',
    whenToUse: '当命令或工具报错、构建失败、行为不符合预期且需要恢复而不是绕开时',
  },
  'environment-facts': {
    title: '环境与项目约定',
    description: '当前环境与项目的持久事实：版本约束、路径与配置约定、只支持某种用法的限制。命中「必须」时加载。',
    whenToUse: '当要写配置、选依赖版本、决定路径或判断某个做法在本项目是否可行时',
  },
  // The fourth home, added because the third one was absorbing rules that are not about a
  // tool at all. Hermes's review found this on disk: `tool-recovery/SKILL.md` carried a rule
  // whose first half is a real technique ("put the expectation before the refusal list") and
  // whose second half is this plugin's own implementation detail. A rule about designing a
  // review loop is not a rule about recovering from a failed command, and a skill loaded to
  // fix a broken build should not have to carry it.
  'agent-engineering': {
    title: 'agent 回路与提示词设计',
    description: '关于 agent 回路本身的经验：提示词与纪律段怎么写、门槛与拒绝清单怎么排、审查与记忆回路的取舍。命中「提示词」「门槛」「回路」时加载。',
    whenToUse: '当要设计或修改一个 agent 的提示词、判定门槛、学习/审查回路，或判断某段自指经验该不该写下来时',
  },
});

/**
 * Does this statement talk about the learning loop itself?
 *
 * Checked before the kind-based route, because `classifyRoute` is asked with a KIND and this
 * is a property of the SUBJECT. A technique about the loop is still routed by kind when it
 * says nothing about the loop, which is the common case; only a statement that names this
 * plugin's own surface — or the generic machinery of a review loop — is redirected.
 *
 * Deliberately narrow, but not so narrow that it only matches this plugin's own identifiers.
 *
 * The first draft listed filenames and function names (`assistantObservationOk`,
 * `SHAPE_REFUSALS`, `RULE_BUDGET`) and nothing else, which routed only rules that happened to
 * quote the code. A rule written the way the discipline section actually asks for — 「拒绝清单
 * 要按『有没有具体对象』排，不能只按长度」 — names none of them and landed in a task umbrella
 * instead. So the list carries the loop's working vocabulary too: the prompt, the gate, the
 * refusal list, the queue, the recap. `prompt` alone stays out because it is ordinary English
 * in this domain ("ask for the install prompt first"); the compounds below are not.
 *
 * ENGLISH PARITY (fork). The bank was Chinese-only, so an English rule about a review loop
 * landed in a TASK umbrella — `tool-recovery` or `environment-facts` — which is exactly the
 * misrouting the fourth home was added to stop. The English alternatives below are ADDED and
 * keep every Chinese one. They are compounds for the same reason `prompt` alone stays out:
 * `gate` / `queue` / `rule` are ordinary words here, so each alternative names the loop's
 * machinery (`refusal list`, `review prompt`, `learned rules`, `learning loop`) rather than a
 * word that happens to appear in it. `tests` and `branch` are NOT in the list on purpose —
 * they are how a task umbrella says "do the work", not how a loop describes itself.
 */
export const SELF_REFERENCE_RE =
  /(?:dsh-learn|learn_review|learn_curator|learn_skill_manage|assistantObservationOk|DISCIPLINE_SECTION|SHAPE_REFUSALS|RULE_BUDGET|学习回路|审查回路|纪律段|伞形技能|提示词|判定门槛|拒绝清单|拒绝理由|自动审查|观测窗口|规则正文|复核|回执|\blearning\s+loop\b|\breview\s+(?:loop|prompt|pass)\b|\brefusal(?:\s+list|\s+reason|\s+wording)\b|\brejection\s+list\b|\bdiscipline\s+section\b|\bumbrella\s+skill\b|\bjudgement\s+gate\b|\bjudgment\s+gate\b|\bobservation\s+window\b|\blearned\s+rules?\b|\brule\s+(?:id|budget|body)\b|\bauto-?review\b)/i;

/** Kinds an explicit `note` may declare (the model knows better than a regex). */
const DECLARABLE_KINDS = new Set([
  SIGNAL.REMEMBER_REQUEST,
  SIGNAL.USER_PREFERENCE,
  SIGNAL.USER_CORRECTION,
  SIGNAL.DURABLE_FACT,
  SIGNAL.TECHNIQUE,
  SIGNAL.RECOVERED_FAILURE,
  SIGNAL.SKILL_WRONG,
]);

/**
 * The ADVISORY rule count per umbrella.
 *
 * This used to be the hard gate. It was measured to be the wrong quantity: a rule's
 * real cost is its characters, not its number, and a count-based wall froze two
 * umbrellas (`tool-recovery` 37, `environment-facts` 27) in a state the plugin could
 * not get out of — the refusal said "consolidate first", `consolidate` found zero
 * near-duplicates among genuinely distinct sentences, and a full queue's own
 * `restore-pending` command was refused by the same gate. A wall with no door is not
 * a limit, it is an outage. The count is now reported, and `RULE_BUDGET_CHARS` is the
 * gate.
 */
export const RULE_BUDGET = 24;
/**
 * The HARD ceiling, in characters of the umbrella's own body.
 *
 * Characters are what "load it and you can do the task" actually costs. 9000 is
 * roughly 2.2k tokens: still a skill a model can read in full, which is the property
 * the count was a proxy for. Measured on the real library when this was written:
 * `tool-recovery` 37 rules / 7786 chars, `environment-facts` 27 rules / ~5000 chars —
 * both past the count and both under the ceiling, which is the point.
 */
export const RULE_BUDGET_CHARS = 9000;
/** Duplicate detection on the proposal path. */
export const SIMILARITY_THRESHOLD = 0.6;

export function tokenSimilarity(a, b) {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));
  if (!left.size || !right.size) return 0;
  let overlap = 0;
  for (const token of left) if (right.has(token)) overlap += 1;
  return overlap / Math.min(left.size, right.size);
}

/**
 * Pick the EXISTING skill a lesson is about, by subject.
 *
 * WHY THIS EXISTS (fork fix). `classifyRoute` can only ever answer one of three
 * fixed umbrellas. The automatic review passes no `umbrella`, so every lesson the
 * loop derived on its own — whatever it was about — landed in one of those three.
 * A lesson about MC bleed went to `tool-recovery`; so did one about POS printing,
 * and one about roll-gang widths. The user's own adopted skills were structurally
 * unreachable by the automatic path: they could only be targeted by a model that
 * already knew to pass `umbrella=<name>`, which is exactly the work the loop is
 * supposed to do. That is the "it keeps creating its own skills and never updates
 * the ones I adopted" complaint, and it is a routing bug, not a preference.
 *
 * The rule: if the statement plainly names one adopted skill's subject, target
 * THAT skill (which files a proposal, never a write). Otherwise keep the umbrella
 * behaviour untouched, so nothing about the existing behaviour moves.
 *
 * Deliberately conservative — a wrong target is a proposal a human must reject,
 * and a flood of those is worse than none:
 *  - candidates are restricted to skills the user ADOPTED. An unadopted skill
 *    would only answer `candidate` anyway; searching them would let a near-miss
 *    silently swallow a lesson that had a real home.
 *  - the winning score must clear `TARGETING_MIN` AND beat the runner-up by
 *    `TARGETING_MARGIN`, so an ambiguous statement is left to the umbrella rather
 *    than being guessed.
 *  - the description is weighted above the body, because a description is written
 *    to say what the skill is FOR and a body contains everything it ever touched.
 */
export const TARGETING_MIN = 0.45;
export const TARGETING_MARGIN = 0.15;

/**
 * How much of a skill's own IDENTITY the statement names.
 *
 * Normalised by the TARGET, not by the statement: a Chinese sentence marrying a
 * skill's English name to Chinese prose carries one or two name tokens and a
 * dozen CJK tokens, so dividing by the statement's token count scored a perfectly
 * clear hit at 0.17 and dropped it. What matters is "which skill is this about",
 * and the answer is a property of the skill.
 *
 * Three signals, best-wins:
 *  - the skill NAME (`mc-approval-generation` → mc / approval / generation), the
 *    strongest evidence: a lesson that quotes a skill's name is about that skill;
 *  - its description, which is written to say what the skill is FOR;
 *  - its body, weighted below both, because a body names everything it ever
 *    touched and would otherwise match almost anything in its domain.
 */
const NAME_WEIGHT = 1;
const DESCRIPTION_WEIGHT = 1;
const BODY_WEIGHT = 0.8;

/** Share of `target`'s tokens that also appear in the statement. */
function coverage(targetTokens, statementTokens) {
  if (!targetTokens.size) return 0;
  let hit = 0;
  for (const token of targetTokens) if (statementTokens.has(token)) hit += 1;
  return hit / targetTokens.size;
}

export function targetBySubject(statement, candidates) {
  const text = String(statement ?? '');
  const list = Array.isArray(candidates) ? candidates.filter((entry) => entry && typeof entry.name === 'string') : [];
  if (!text || !list.length) return null;
  const statementTokens = new Set(tokenize(text));
  if (!statementTokens.size) return null;
  const scored = [];
  for (const entry of list) {
    // `mc-approval-generation` splits into the words the caller actually writes.
    const nameTokens = new Set(tokenize(entry.name.replace(/[-_.]/g, ' ')));
    const descriptionTokens = new Set(tokenize(entry.description || ''));
    const bodyTokens = new Set(tokenize(entry.body || ''));
    const byName = coverage(nameTokens, statementTokens) * NAME_WEIGHT;
    const byDescription = coverage(descriptionTokens, statementTokens) * DESCRIPTION_WEIGHT;
    const byBody = coverage(bodyTokens, statementTokens) * BODY_WEIGHT;
    const score = Math.max(byName, byDescription, byBody);
    if (score <= 0) continue;
    // Report WHICH signal won, because a name hit and a body hit deserve
    // different amounts of trust when someone reads the ledger later.
    const via = score === byName ? 'name' : score === byDescription ? 'description' : 'body';
    scored.push({ name: entry.name, description: entry.description || '', score, via });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const [best, runnerUp] = scored;
  if (best.score < TARGETING_MIN) return null;
  if (runnerUp && best.score - runnerUp.score < TARGETING_MARGIN) return null;
  return { name: best.name, score: Math.round(best.score * 100) / 100, via: best.via };
}

/** Map a signal to its umbrella. Unknown ⇒ no home ⇒ no write. */
export function classifyRoute(kind, statement = '') {
  // Subject beats kind. A rule about how the loop is built is not a rule about a broken
  // command, however it was classified, and the third umbrella was collecting exactly those.
  if (SELF_REFERENCE_RE.test(statement)) return 'agent-engineering';
  switch (kind) {
    case SIGNAL.REMEMBER_REQUEST:
    case SIGNAL.USER_PREFERENCE:
    case SIGNAL.USER_CORRECTION:
      return 'durable-preferences';
    case SIGNAL.SKILL_WRONG:
      return 'tool-recovery';
    case SIGNAL.DURABLE_FACT:
      return 'environment-facts';
    case SIGNAL.RECOVERED_FAILURE:
    case SIGNAL.TOOL_FAILURE_OPEN:
      return 'tool-recovery';
    case SIGNAL.TECHNIQUE:
      return /\b(?:版本|路径|配置|必须|只能|依赖|version|path|config)\b/i.test(statement)
        ? 'environment-facts'
        : 'tool-recovery';
    default:
      return null;
  }
}

/**
 * Render one rule line with its stable anchor. The anchor is what makes a rule
 * addressable: `learn action=undo` and consolidate need to name a rule that
 * survives edits elsewhere in the file, which a line number cannot do.
 *
 * The provenance marker follows the language of the body it is being written
 * into (`meta.language`, or detected from `meta.targetText` — the existing skill
 * body). It used to be unconditional Chinese, which put `（来自 …）` on English
 * rules in English skills; see `KIND_LABEL_EN` in `lib/text.js`.
 */
export function renderRule({ text, meta = {} }) {
  const id = meta.id || ruleId(text);
  // Resolve the marker's language: an explicit `meta.language` wins (a caller
  // that already knows the target's language), otherwise the evidence in
  // `meta.targetText` does. `und` keeps Chinese, the library's majority script.
  const lang =
    meta.language === 'en' || meta.language === 'zh'
      ? meta.language
      : proseLanguage(String(meta.targetText ?? '')) === 'en'
        ? 'en'
        : 'zh';
  const labels = lang === 'en' ? KIND_LABEL_EN : KIND_LABEL;
  // Each slot carries its own prefix so the line can be read back without
  // assuming which slots are present. The old format was positional
  // (`at · session · kind` with `session` sometimes missing), which made a
  // sessionless rule read back as `session: '有效做法'` and, when `at` was also
  // absent, as `at: '会话 sess-2'`. The prefixes are the same words, so a rule
  // still reads as a sentence to a human; they just cannot be confused for one
  // another by the parser.
  const atPart = meta.at ? String(meta.at).slice(0, 10) : '';
  const sessionPart = meta.session ? (lang === 'en' ? `session ${meta.session}` : `会话 ${meta.session}`) : '';
  const kindPart = meta.kind ? labels[meta.kind] || meta.kind : '';
  const where = [atPart, sessionPart, kindPart].filter(Boolean).join(' · ');
  const provenance = where ? (lang === 'en' ? ` (from ${where})` : `（来自 ${where}）`) : '';
  // Rule anchors are HTML comments. A learned sentence containing `<!--` or
  // `-->` must not be able to swallow its provenance/anchor (or an entire tail
  // of the skill file), so keep the wording readable while breaking the markup.
  const safeText = condense(text, 400).replace(/<!--/g, '< !--').replace(/-->/g, '-- >');
  return `- ${safeText}${provenance} <!-- r:${id} -->`;
}

/** Inverse of `renderRule`, for reading a stored line back. */
export function parseRuleLine(line) {
  const body = String(line || '').replace(/^\s*[-*]\s+/, '').trim();
  const anchor = /<!--\s*(?:r:)?([A-Za-z0-9_-]+)\s*-->/.exec(body);
  const withoutAnchor = body.replace(/<!--[\s\S]*?-->/g, '').trim();
  // TWO provenance forms, because `renderRule` writes the marker in the target
  // body's language: the Chinese `（来自 …）` and the English `(from …)`. Reading
  // only the Chinese one would leave an English marker glued onto the rule's own
  // text — so `undo` would show it, and a `fingerprint` would treat it as part of
  // the sentence.
  const prov = /（来自\s*([^）]*)）\s*$/.exec(withoutAnchor) ?? /\s*\(from\s+([^)]*)\)\s*$/.exec(withoutAnchor);
  const text = prov ? withoutAnchor.slice(0, prov.index).trim() : withoutAnchor;
  const parts = prov ? prov[1].split('·').map((part) => part.trim()) : [];
  // The slots are identified by their own leading word, never by position: only
  // `at` may be absent, and only `session` carries a prefix of its own. The
  // positional read this replaces turned a sessionless rule into
  // `session: '有效做法'`, and a rule with neither `at` nor `session` into
  // `at: '会话 sess-2'` — both of which `history` then printed as fact.
  const sessionPart = parts.find((part) => /^会话\s|^session\s/.test(part)) || '';
  const atPart = parts.find((part) => /^\d{4}-\d{2}-\d{2}$/.test(part)) || '';
  const kindLabel = parts.find((part) => part !== sessionPart && part !== atPart) || '';
  return {
    id: anchor ? anchor[1] : ruleId(text),
    text,
    at: atPart,
    session: sessionPart.replace(/^会话\s*/, '').replace(/^session\s+/, ''),
    kindLabel,
    raw: String(line || '').trim(),
  };
}

/**
 * The review knobs the README documents as tunable, resolved once.
 *
 * v0.2.3 shipped three of these as placebos — `normalizeConfig` produced them,
 * the README's config table sold them, and nothing ever read them, which is the
 * exact shape this plugin's own rule forbids ("加一个键，必须同时加它的读者").
 * Reading them at the one place that owns the limits is what makes the table
 * true.
 *
 * Exported because there is now a SECOND owner of two of the numbers: the diff
 * proposal queue (`createProposals`) enforces the same `queueCap` and
 * `queueExpiryDays` over a different list. Two clamps over one pair of config
 * keys is two truths, and they drift; this function is the single table both
 * read.
 */
export function reviewLimits(config) {
  const reviewConfig = (config && config.review) || {};
  return {
    ruleBudget: Math.max(5, Number(reviewConfig.ruleBudget) || RULE_BUDGET),
    ruleBudgetChars: Math.max(2000, Number(reviewConfig.ruleBudgetChars) || RULE_BUDGET_CHARS),
    similarity: Math.min(0.95, Math.max(0.3, Number(reviewConfig.similarity) || SIMILARITY_THRESHOLD)),
    maxProposals: Math.max(1, Number(reviewConfig.maxProposals) || 8),
    /** How many unconfirmed items a queue holds before it drops its oldest. */
    queueCap: Math.max(3, Number(reviewConfig.queueCap) || 10),
    /** How long an unconfirmed item stays actionable before it reads as expired. */
    queueExpiryDays: Math.max(1, Number(reviewConfig.queueExpiryDays) || 7),
    /** The minimum weight the automatic path looks at; `sessionView` reports against it. */
    minWeight: Math.max(1, Number(reviewConfig.minWeight) || 2),
    /**
     * Which language a generated body is written in — the reader for
     * `config.language.fallback`. `'auto'` is allowed to answer `'und'`, and then
     * the caller decides rather than being handed a guess.
     */
    language: String(((config && config.language) || {}).fallback || 'auto'),
  };
}

export function createReview({ config, store, skills, managed, curator, logger, capture, onAction, proposals = null }) {
  const limits = reviewLimits(config);
  const ruleBudget = limits.ruleBudget;
  const ruleBudgetChars = limits.ruleBudgetChars;
  const similarityThreshold = limits.similarity;
  const maxProposalsPerRun = limits.maxProposals;
  const queueCap = limits.queueCap;
  const queueExpiryDays = limits.queueExpiryDays;
  const minWeightDefault = limits.minWeight;
  const languageFallback = limits.language;
  const languageFor = (sample) => outputLanguage({ fallback: languageFallback }, sample);
  /** The PINNED language, or null when the knob is `auto` (evidence decides). */
  const pinnedLanguage = () => (languageFallback === 'en' || languageFallback === 'zh' ? languageFallback : null);

  /**
   * Post-write bookkeeping may only TOUCH a record that already exists.
   *
   * `managed.claim()` defaults an UNRECORDED name to `owner: dsh-learn` (its
   * own docstring calls the fallback "TAKEN, never assumed"). That is right for
   * create and for an explicit adopt-and-overwrite, and wrong for a quiet rule
   * count update: claiming a skill the user wrote and never adopted made
   * `isManaged` true, `canDestroy` reach `ok: true`, and the curator treat a
   * foreign file as its own. Rule surgery is bookkeeping, not authorship, so it
   * updates the sidecar only where the sidecar already knows the skill
   * (created by this loop, migrated, or explicitly adopted — those records
   * already exist and `claim` preserves their `owner`). Anywhere else the call
   * is skipped and the skill keeps no record, i.e. `owner: null` at most, so it
   * stays undestroyable.
   */
  const claimRecorded = (name, facts = {}) => {
    if (!managed) return null;
    if (!managed.facts(name)) return null;
    return managed.claim(name, facts);
  };

  /**
   * The last window revision judged automatically, per session.
   *
   * In memory on purpose. It is a de-duplication device for the current process, not a
   * durable record: after a restart the first review of an old window is one wasted pass,
   * which is cheaper than keeping a second copy of the capture state on disk. See
   * `runReview` for why the window itself is not the thing being pruned.
   */
  const reviewedRevision = new Map();

  /**
   * @param {object} lesson
   * @param {{checkNovel?: boolean}} [options] `checkNovel` is on for the proposal
   * path and off for the decision path. "This is already a rule" is a reason not
   * to queue a SECOND candidate; it is not a reason to refuse writing the rule,
   * because `remember` reinforces the existing line in exactly that case. Leaving
   * the check on there would turn the most ordinary event in the plugin — the
   * same lesson twice — into a refusal.
   */
  const gatesFor = (lesson, { checkNovel = true } = {}) => {
    const checks = [];
    const text = String(lesson.statement || '');
    const push = (id, ok, reason, code = id) => checks.push({ id, ok, reason: ok ? '' : reason, code: ok ? '' : code });
    // `resolved` used to be passed here and read by nobody: whether a failure was
    // since fixed is decided at the observation window (`capture.js` rewrites the
    // item's `kind` to TOOL_FAILURE_OPEN), so by the time a lesson reaches the gate
    // the answer is already in `kind`. One parameter nobody reads is one more place
    // a future change can look wired up and not be.
    const gate = gateObservation(
      { statement: text, kind: lesson.kind },
      { maxChars: 400, source: lesson.source },
    );

    push(
      'general',
      text.length >= 8 && text.length <= 400,
      text.length > 400 ? '陈述过长（>400 字）' : '陈述过短',
      text.length > 400 ? 'long' : 'short',
    );
    // Shape, not kind: the old `directive ⇒ actionable` shortcut is gone, since
    // it made every length-passing ramble "actionable" by construction.
    //
    // This used to call `isActionable` by PROXY — it read the gate's refusal
    // reasons and matched them against `/可迁移|具体对象/`. v0.1's own comment
    // warned about exactly that shape ("a prefix match silently rots the moment
    // the other message is reworded"), and then v0.3.0 rewrote one of those
    // messages to explain backticks. It still happened to match, which is worse
    // than breaking: the two would have drifted apart with nothing to notice.
    // The gate now says which refusals mean "not a followable rule" BY CODE.
    // The code, not just the boolean: the recap prints the code and the reason is
    // far too long for a footnote. `gate.codes` is ordered by the gate's own
    // evaluation, so the first shape refusal in it is the one worth naming.
    push(
      'actionable',
      !gate.codes.some((code) => SHAPE_REFUSALS.has(code)),
      '读不出可迁移的做法或具体对象',
      gate.codes.find((code) => SHAPE_REFUSALS.has(code)) || 'not-actionable',
    );
    push('durable', true, '');
    push(
      'no-incident',
      !/\b(?:PR|issue|ticket)\s*#?\d+/i.test(text) && !/\b\d{4}-\d{2}-\d{2}\b/.test(text) && !looksLikeIncidentReport(text),
      '含日期、工单号，或是在复述一次具体事故',
      'incident',
    );
    const umbrella = lesson.umbrella || classifyRoute(lesson.kind, text);
    push('routed', Boolean(umbrella), '没有匹配的类级技能（不新建技能）');
    // Was `push('novel', true, '')` — a gate that could not fail, printed as if
    // it had been checked. It answers one question: is this already a rule?
    // A repeat of a still-PENDING candidate is not "not novel"; that path is
    // handled after the gates, where the item's hit count goes up instead.
    push('novel', !checkNovel || !writtenFingerprints().has(fingerprint(text)), '这条已经写成规则了（同样的候选不会再提一次）');
    return { checks, gate, umbrella };
  };

  /** Why a lesson was refused, in human terms. Shared by every capture path. */
  const gateReasons = (gate, checks) => {
    const failed = checks.filter((check) => !check.ok).map((check) => check.reason || check.id);
    const reasons = [...new Set([...(gate && !gate.ok ? gate.reasons : []), ...failed])].filter(Boolean);
    // Passing every gate must read as "no objection" — not as the generic
    // refusal text, which made a clean proposal look rejected on inspection.
    return reasons.join('；');
  };

  /** Existing rules across the umbrellas, for dedup and consolidation. */
  const allRules = () => {
    const out = [];
    for (const name of Object.keys(UMBRELLAS)) {
      if (!skills.exists(name)) continue;
      for (const rule of skills.readRules(name)) {
        const parsed = parseRuleLine(rule.raw);
        out.push({ umbrella: name, ...parsed, id: rule.id });
      }
    }
    return out;
  };

  /**
   * The fingerprints already written down as rules — as opposed to merely seen.
   *
   * This used to read the whole ledger and collect `fp` fields, which made it the
   * only unbounded reader in the plugin (399 rows / 857KB / 23 hours, and growing
   * without limit). It was also exported and never called, so the `novel` gate
   * above it was hardcoded `true` — every candidate the doctor ever printed said
   * `novel=ok`, including the ones it had refused a dozen times before. The
   * question it was trying to answer is narrower than "what have I ever seen":
   * it is "is this already a rule", and the answer lives in the sidecar plus the
   * rules on disk, both of which are bounded and cheap.
   */
  const writtenFingerprints = () => {
    const set = store.seenFingerprints();
    for (const rule of allRules()) set.add(fingerprint(rule.text));
    return set;
  };

  /** Everything already accounted for: rules, the sidecar, and the live queue. */
  const knownFingerprints = () => {
    const set = writtenFingerprints();
    for (const item of store.loadPending()) if (item.fp) set.add(item.fp);
    return set;
  };

  /** Nearest existing rule for a candidate, if it is close enough to be a dup. */
  const nearestRule = (statement, umbrella = null) => {
    let best = null;
    for (const rule of allRules()) {
      if (umbrella && rule.umbrella !== umbrella) continue;
      const score = tokenSimilarity(statement, rule.text);
      if (score >= similarityThreshold && (!best || score > best.score)) best = { ...rule, score };
    }
    return best;
  };

  // ------------------------------------------------------------- proposals

  /**
   * File a candidate as a PROPOSAL. Never writes a skill file. The return value
   * distinguishes a fresh proposal from a repeat, because "an existing proposal
   * was reinforced" is information the model needs to decide.
   */
  /**
   * The skill a lesson is about, when the caller did not name one.
   *
   * Only ADOPTED skills are searched, and only when no umbrella was passed
   * explicitly: an explicit name is the caller's decision and must win, and an
   * unadopted skill can only answer `candidate` anyway. Returns `null` whenever
   * the answer is not clear-cut, so the caller falls back to `classifyRoute` and
   * nothing about the three-umbrella behaviour changes.
   *
   * Read order matters: `managed.allAdopted()` is the cheap filter, and the
   * description+body read is the expensive part. A library of 247 skills is 247
   * file reads per lesson if this is done eagerly, so the adopted set (usually
   * small) gates it.
   */
  const subjectTarget = (statement) => {
    if (!managed || typeof managed.allAdopted !== 'function') return null;
    let names = [];
    try {
      names = managed.allAdopted();
    } catch {
      return null;
    }
    if (!names.length) return null;
    const candidates = [];
    for (const name of names) {
      try {
        const record = skills.read(name);
        if (!record) continue;
        candidates.push({ name, description: record.meta?.description || '', body: record.body || '' });
      } catch {
        /* a skill that will not read is not a target */
      }
    }
    return targetBySubject(statement, candidates);
  };

  const propose = ({ statement, kind, source = 'auto', session = '', tool = '', weight = 1, umbrella = null, notes = [] }) => {
    const screened = screenStatement(statement, { maxChars: 400 });
    const text = condense(screened.text, 400);
    if (!text) return { ok: false, reason: '没有陈述' };
    if (screened.injection) {
      const reason = `陈述命中指令注入特征（${screened.injection}），未进入候选队列`;
      store.appendLedger({ action: 'review.refuse', kind, statement: text, reason, session, source });
      return { ok: false, refused: true, statement: text, reason, checks: [{ id: 'injection', ok: false, reason, code: 'injection' }] };
    }
    const subject = umbrella ? null : subjectTarget(text);
    const decidedUmbrella = umbrella || (subject && subject.name) || classifyRoute(kind, text);
    const lesson = { statement: text, kind, umbrella: decidedUmbrella, source };
    const { checks, gate } = gatesFor(lesson);
    const reason = gateReasons(gate, checks);
    const passed = gate.ok && checks.every((check) => check.ok);
    // A candidate that cannot pass the gates is REFUSED, not queued. Filing it
    // anyway would leave the model reading through noise it can only reject —
    // and the gate exists precisely to keep that noise out of the queue.
    if (!passed) {
      store.appendLedger({
        action: 'review.refuse',
        umbrella: decidedUmbrella,
        kind,
        statement: condense(text, 200),
        reason,
        session,
        source,
      });
      return {
        ok: false,
        refused: true,
        statement: text,
        umbrella: decidedUmbrella,
        reason,
        checks: checks.map((check) => ({ id: check.id, ok: check.ok, reason: check.reason, code: check.code })),
      };
    }
    const fp = fingerprint(text);
    // Nothing is recorded in the sidecar here, on purpose. A queued candidate is
    // already persisted in `pending.json`, and re-proposing it must INCREMENT its
    // hit count rather than be refused for not being novel — that is what "the
    // same lesson twice merges" means. The sidecar holds written rules only, so
    // `novel` can answer its one question without ever silencing a repeat.
    // Resolve the duplicate BEFORE filing: the nearest-rule search reads the
    // skill files, and doing it afterwards would be a race with our own write.
    const duplicate = nearestRule(text, decidedUmbrella);
    const duplicateOf = duplicate
      ? {
          umbrella: duplicate.umbrella,
          id: duplicate.id,
          text: duplicate.text,
          score: Math.round((duplicate.score || 0) * 100) / 100,
        }
      : null;
    const duplicateNote = duplicate
      ? `与既有规则相似（${Math.round((duplicate.score || 0) * 100)}%）：${condense(duplicate.text, 80)}`
      : '';

    const filed = store.updatePending((items) => {
      // The queue needs a way OUT that is not the model's attention.
      //
      // Hermes's review put it exactly right: `host.js`'s nudge asks the model every turn not
      // to leave the queue for later, and a queue with no ceiling is a queue that dilutes its
      // own reminder until the model stops reading it. Two exits, both recorded: an
      // `auto-*` candidate seen exactly once and older than the window is dropped as stale
      // (the session is over, nobody is coming back for it), and the oldest are dropped when
      // the queue is over its cap. A candidate the USER's own words produced is never expired
      // — that is a verdict waiting to be honoured, not a suggestion.
      const cutoff = Date.now() - queueExpiryDays * 86_400_000;
      const stale = [];
      const kept = items.filter((item) => {
        const auto = String(item.source || '').startsWith('auto-');
        const old = Date.parse(item.at || '') < cutoff;
        const once = (item.hits || 1) <= 1;
        if (auto && once && old) {
          stale.push(item);
          return false;
        }
        return true;
      });
      if (stale.length) {
        items.length = 0;
        items.push(...kept);
        for (const item of stale) {
          store.appendLedger({
            action: 'review.drop',
            proposalId: item.id,
            reason: `过期未确认（${queueExpiryDays} 天、只出现 1 次、来自自动路径）`,
            statement: condense(item.statement, 200),
          });
        }
      }
      const existing = items.find((item) => item.fp === fp);
      if (existing) {
        // Real hit counting. The old `defer()` wrote a constant 1, so the
        // advertised "same lesson twice merges" never actually happened.
        existing.hits = (existing.hits || 1) + 1;
        existing.lastAt = new Date().toISOString();
        existing.sessions = [...new Set([...(existing.sessions || []), session].filter(Boolean))].slice(-10);
        if (duplicateOf) existing.duplicateOf = duplicateOf;
        if (duplicateNote) existing.notes = [...new Set([...(existing.notes || []), duplicateNote])];
        return items;
      }
      items.push({
        id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        at: new Date().toISOString(),
        lastAt: new Date().toISOString(),
        kind,
        source,
        session,
        tool,
        weight,
        umbrella: decidedUmbrella,
        statement: text,
        fp,
        hits: 1,
        sessions: session ? [session] : [],
        ok: true,
        reason: '',
        checks: checks.map((check) => ({ id: check.id, ok: check.ok, reason: check.reason, code: check.code })),
        duplicateOf,
        notes: [...new Set([...notes, ...(duplicateNote ? [duplicateNote] : [])])],
      });
      // The cap runs AFTER the push, not before it. Placed before, the sweep bounded the queue
      // at `queueCap` and then the caller added one more — a cap of 10 held 11 entries, which
      // the selftest caught. The newest entry is the one the model was just told about, so it
      // is the one that must survive; the oldest is what goes.
      const overflow = items.length - queueCap;
      if (overflow > 0) {
        const dropped = items.splice(0, overflow);
        for (const item of dropped) {
          store.appendLedger({
            action: 'review.drop',
            proposalId: item.id,
            reason: `队列超过 ${queueCap} 条，丢弃最旧的一条`,
            statement: condense(item.statement, 200),
          });
        }
      }
      return items;
    });
    const item = filed.find((entry) => entry.fp === fp);
    if (!item) return { ok: false, reason: '提案入队失败' };
    return { ...item, ok: true, reason: '', checks: item.checks };
  };

  /**
   * The automatic path: turn the capture window into proposals. Deterministic,
   * zero model calls, and — critically — unable to write.
   */
  const runReview = (sessionId, { dryRun = true, minWeight = 2, maxProposals = maxProposalsPerRun } = {}) => {
    const win = capture.window(sessionId);
    if (!win) return { ok: true, session: sessionId, proposals: [], note: '没有该会话的观测窗口' };
    // An AUTOMATIC re-review of a window that has not changed since the last one is the
    // no-op that produced 482 `filedCount: 0` ledger rows and inflated `state.reviews` to 863
    // while 15 runs filed anything. The window itself stays in memory — that is what makes
    // "learning quietly stopped" visible — but re-judging it is not a review, so it is not
    // recorded as one.
    //
    // A manual run is never skipped: the model asked, and `learn_review`'s whole purpose is
    // to show what this session looks like right now, including "nothing new since last time".
    const revision = win.revision || 0;
    if (!dryRun) {
      if (reviewedRevision.get(sessionId) === revision) {
        return { ok: true, session: sessionId, proposals: [], filed: [], skipped: [], promoted: [], unchanged: true, revision, note: '窗口自上次审查后没有变化，不重复提出' };
      }
    }
    const candidates = capture.proposals(sessionId, { minWeight, maxProposals });
    const filed = [];
    const skipped = [];
    const promoted = [];
    for (const candidate of candidates) {
      if (dryRun) {
        filed.push({ dryRun: true, ...candidate, umbrella: classifyRoute(candidate.kind, candidate.statement) });
        continue;
      }
      // Audit (a): the queue had no consumer. It filled with candidates nobody
      // ever promoted, because promotion needed a second model call that nothing
      // in the loop ever summoned — 4 perfect candidates sat a full day and the
      // umbrellas stayed empty. ONE class does not need that call: a
      // REMEMBER_REQUEST that came out of the USER's own message. "用户明确要求
      // 记住" IS the verdict the model would give, so queueing it and waiting for
      // a confirmation produces latency without producing judgement. Everything
      // else still queues, because everything else still needs a decision.
      //
      // Audit (b): that shortcut had no shape check, and the bill arrived as
      // garbage in the user's own skill library. `REMEMBER_RE` accepted the bare
      // verb 记住, so five messages that merely MENTIONED it — this plugin's own
      // recap copy quoted back as a complaint, a pasted audit report, a 10 KB
      // injected job prompt — were written into `durable-preferences/SKILL.md`
      // tagged 「用户要求记住」, one of them landing inside an unclosed `<!--`
      // comment that left an orphaned line no rule id could ever reach. The bank
      // is tightened now, but the gate belongs here regardless: this is the only
      // path that writes with no confirmation, so it is the only path where a
      // wrong classification is unrecoverable. `userDirectiveOk` asks only
      // whether these are the user's own words aimed at the agent.
      const userAsked =
        candidate.source === 'user' &&
        candidate.kind === SIGNAL.REMEMBER_REQUEST &&
        userDirectiveOk(candidate.statement);
      const result = userAsked
        ? remember({
            statement: candidate.statement,
            kind: candidate.kind,
            source: 'user-request',
            session: sessionId,
            note: '用户在本会话里明确要求记住：直接落盘，不等二次确认',
          })
        : propose({
            statement: candidate.statement,
            kind: candidate.kind,
            source: candidate.source === 'user' ? 'auto-user' : candidate.source === 'tool' ? 'auto-tool' : 'auto-assistant',
            session: sessionId,
            tool: candidate.tool || '',
            weight: candidate.weight,
            notes: candidate.notes,
          });
      // Either way the observation is DONE with: a filed proposal must not be
      // filed again next tick (that is what inflated `hits`), and a refusal must
      // not be re-litigated every tick (that is what produced 124 ledger rows
      // saying the same thing). A later state change re-opens it explicitly.
      if (candidate.id) {
        const filedObservation = { id: candidate.id, proposalId: (result && result.id) || null };
        // Commit each observation as soon as its own persistence decision has
        // completed. If a later candidate throws, retrying the window must not
        // count the earlier candidate as a second independent hit.
        if (typeof capture.markFiled === 'function') capture.markFiled(sessionId, [filedObservation]);
      }
      if (result && result.ok) {
        if (userAsked) promoted.push({ statement: candidate.statement, umbrella: result.umbrella, ruleId: result.ruleId, reinforced: result.reinforced === true });
        else filed.push(result);
      } else {
        skipped.push({ statement: candidate.statement, reason: result ? result.reason : '未记录' });
      }
    }
    const report = {
      ok: true,
      session: sessionId,
      dryRun,
      observations: win.items.length,
      filed: filed.length,
      promoted,
      skipped,
      proposals: filed,
      // Every queued candidate carries the exact command that promotes it, so
      // "what do I do with these" has an answer inside the report itself.
      pending: store.loadPending().map((item) => ({ id: item.id, fp: item.fp, umbrella: item.umbrella, kind: item.kind, hits: item.hits, statement: condense(item.statement, 160), promote: `learn action=restore-pending fp=${item.fp}` })),
      pendingTotal: store.loadPending().length,
    };
    if (!dryRun) {
      // Counts plus a few samples, not the whole run.
      //
      // This row used to embed every filed proposal and every skipped statement,
      // and it was 78% of an 857KB ledger after 23 hours — `filed` alone carried
      // an id, an umbrella, an ok flag and a reason per candidate. The row exists
      // so that "what did the review do at 14:02" stays answerable; nobody has
      // ever needed the full roster in the ledger, because the queue itself is on
      // disk and the refused ones are one `learn action=pending` away. Samples
      // keep the row readable AND keep it from being the only record of a shape
      // that has since changed.
      store.appendLedger({
        action: 'review.propose',
        session: sessionId,
        dryRun: false,
        filedCount: filed.length,
        filed: filed.slice(0, 5).map((item) => ({ id: item.id, umbrella: item.umbrella, ok: item.ok })),
        promotedCount: promoted.length,
        promoted: promoted.slice(0, 5),
        skippedCount: skipped.length,
        skipped: skipped.slice(0, 5).map((item) => ({
          statement: condense(item.statement ?? item, 120),
          reason: item.reason || '',
        })),
      });
    }
    store.updateState((state) => {
      state.last_review_at = new Date().toISOString();
      state.reviews = (state.reviews || 0) + 1;
      state.proposals_filed = (state.proposals_filed || 0) + (dryRun ? 0 : filed.length);
      state.rules_written = (state.rules_written || 0) + (dryRun ? 0 : promoted.length);
      return state;
    });
    // Commit the de-dup marker last. If proposal persistence, skill writing or
    // state/ledger IO throws, the same window must be eligible for retry instead
    // of being silently labelled "already reviewed" forever.
    if (!dryRun) reviewedRevision.set(sessionId, revision);
    return report;
  };

  /** Explicit promotion of a queued proposal, with the model's own wording. */
  const promoteProposal = (id, { statement = '', session = '' } = {}) => {
    const items = store.loadPending();
    const item = items.find((entry) => entry.id === id || entry.fp === id);
    if (!item) return { ok: false, reason: `没有待定提案 ${id}` };
    return remember({
      statement: statement || item.statement,
      kind: item.kind,
      source: 'promoted',
      session: session || item.session,
      proposalId: item.id,
      note: '来自模型确认的提案',
    });
  };

  const dropProposal = (id, { reason = '' } = {}) => {
    let dropped = null;
    store.updatePending((items) => {
      const at = items.findIndex((entry) => entry.id === id || entry.fp === id);
      if (at === -1) return items;
      dropped = items[at];
      items.splice(at, 1);
      return items;
    });
    if (!dropped) return { ok: false, reason: `没有待定提案 ${id}` };
    store.appendLedger({ action: 'review.drop', proposalId: dropped.id, reason, statement: condense(dropped.statement, 200) });
    return { ok: true, dropped: { id: dropped.id, statement: dropped.statement } };
  };

  // -------------------------------------------------------------- decisions

  /**
   * Name an exit that actually exists for a full umbrella.
   *
   * The old budget refusal ended with 「先 learn action=consolidate 合并同类规则，腾出位置再写这
   * 一条」 — an instruction the caller could follow and still fail, because on the real library
   * `consolidate` finds ZERO near-duplicates among 37 and 27 genuinely distinct rules. Telling
   * someone to open a door that is walled over is worse than saying nothing: it costs them a
   * round trip and teaches them the refusal is noise.
   *
   * So the refusal asks the question itself (`consolidate --dry-run`, read-only, cheap — the same
   * call `learn action=consolidate dryRun=true` makes) and then names one of two exits:
   *
   *   - mergeable duplicates exist  → the exact `dryRun=false` command, with the count.
   *   - none exist                  → the honest answer plus the two real doors: retire the
   *                                   oldest rule, or accept that one umbrella cannot hold this
   *                                   class and split it with `learn_skill_manage create`.
   *
   * Read-only by construction: this runs inside a REFUSAL, and a refusal must not write.
   */
  const budgetExits = (name) => {
    let merges = 0;
    try {
      const probe = consolidate({ umbrella: name, dryRun: true });
      const first = Array.isArray(probe?.report) ? probe.report[0] : null;
      merges = Array.isArray(first?.merges) ? first.merges.length : 0;
    } catch {
      // A probe must never turn a refusal into a crash; fall through to the honest answer.
      merges = 0;
    }
    if (merges > 0) {
      return `这条路现在就能走：learn action=consolidate umbrella=${name} dryRun=false（有 ${merges} 处近似重复，合并之后就腾出位置了）。`;
    }
    const rules = skills.exists(name) ? skills.readRules(name) : [];
    const oldest = rules[0];
    const retire = oldest
      ? `退掉最旧的一条：learn action=undo name=${name} ruleId=${oldest.id}。`
      : '';
    return [
      `我替你跑了一次只读的 consolidate --dry-run：${name} 里没有近似重复可合并，所以「先合并」这扇门是堵死的。`,
      `${retire}或者承认一把伞装不下这一类，用 learn_skill_manage create 给这条建一个更专门的类级技能——满了就该分家，不是继续塞。`,
    ].join('');
  };

  // -------------------------------------------------------------- producer

  /**
   * Put one rule INSIDE the `## 规则` section, creating the section at the end of
   * the body when it is absent.
   *
   * Literal-EOF anchoring was wrong, and the measurement is why: `readRules`
   * (`lib/skills.js`, `readRulesFromBody`) only reads bullets after a `## 规则`
   * heading and stops at the next `\n## `. Zero of the 243 skills in the real
   * library carry that heading and 240 carry some other `## ` section, so an
   * EOF-anchored rule is invisible to `readRules`, `historyOf`, the budget and
   * `undoRule` — every proposal would have produced an unmanageable artifact,
   * stacked invisibly by the next append. The anchor is therefore the END OF THE
   * SECTION, and the heading is created when there is none.
   *
   * Pure text surgery on the BODY SUFFIX of the file: the frontmatter and every
   * other byte are passed through untouched, and the surrounding text is only
   * re-spaced around the heading. `RULE_MARKER` comes from `skills.js` so the
   * writer and the reader cannot drift onto two different headings.
   */
  const insertRuleIntoBody = (body, line) => {
    const text = String(body ?? '');
    const at = text.indexOf(RULE_MARKER);
    if (at === -1) {
      // No rules section: add one at the end of the body.
      const kept = text.replace(/\s+$/, '');
      return `${kept ? `${kept}\n\n` : ''}${RULE_MARKER}\n\n${line}\n`;
    }
    const sectionStart = at + RULE_MARKER.length;
    const rest = text.slice(sectionStart);
    const stop = rest.search(/\n##\s/);
    const beforeNext = stop === -1 ? rest : rest.slice(0, stop);
    const tail = stop === -1 ? '' : rest.slice(stop);
    const kept = beforeNext.replace(/\s+$/, '');
    // `kept` starts with the newline(s) after the heading; an EMPTY section gets
    // the conventional blank line instead of a bullet jammed under the heading.
    const spacing = kept ? '' : '\n';
    return `${text.slice(0, sectionStart)}${kept}${spacing}\n${line}\n${tail ? `\n${tail.replace(/^\n+/, '')}` : ''}`;
  };

  /**
   * One rule, expressed as the only thing the producer may do to an EXISTING
   * skill: insert it into that skill's rules section as text.
   *
   * This is the fork's whole point in one function. It never parses frontmatter,
   * never re-renders it, and never rebuilds the body from a spec — `before` is
   * the file's own bytes, the only changed region is the rules section (or the
   * appended section at EOF), and the diff between them is what a human
   * approves. The proposal path and the direct write of a loop-created skill
   * share ONE composer and cannot drift into two ideas of "append a rule".
   *
   * `baseHash` is the sha256 of the bytes that were read, taken from the SAME
   * buffer the patch is composed against. Hashing a second read would leave a
   * window in which the hash and the patch describe different files.
   */
  const composeRulePatch = (name, line) => {
    // `skills.read` is a plain read: a SKILL.md that is a directory, or a file
    // the process cannot read, THROWS. That is an unreadable target, not a
    // missing one, and callers branch on the difference.
    let skill = null;
    try {
      skill = skills.read(name);
    } catch {
      skill = null;
    }
    if (!skill) {
      const missing = !skills.exists(name);
      return {
        ok: false,
        reason: missing ? 'missing' : 'unreadable',
        name,
        file: skills.fileFor(name),
        message: missing
          ? `技能不存在：${name}（no such skill）`
          : `读不到 ${skills.fileFor(name)}，未做任何改动（the skill file is unreadable; nothing was written）`,
      };
    }
    let bytes;
    let before;
    try {
      bytes = readFileSync(skill.file);
      before = bytes.toString('utf8');
    } catch {
      return {
        ok: false,
        reason: 'unreadable',
        name,
        file: skill.file,
        message: `读不到 ${skill.file}，未做任何改动（the skill file is unreadable; nothing was written）`,
      };
    }
    // A textual patch cannot preserve bytes it cannot round-trip. Refusing is the
    // honest answer; a lossy rewrite of the parts nobody reviewed is not.
    if (!Buffer.from(before, 'utf8').equals(bytes)) {
      return {
        ok: false,
        reason: 'unreadable',
        name,
        file: skill.file,
        message: `${skill.file} 不是有效的 UTF-8，文本补丁会损坏未改动的字节，未写入（not valid UTF-8: a textual patch would corrupt bytes it did not touch）`,
      };
    }
    // `skills.read()` returns the parsed body as a SUFFIX of the file text, so
    // this split is exact and the frontmatter bytes are never re-rendered.
    const head = before.slice(0, before.length - String(skill.body || '').length);
    const after = `${head}${insertRuleIntoBody(skill.body, line)}`;
    const diff = makeUnifiedDiff(before, after, { from: `a/${name}/SKILL.md`, to: `b/${name}/SKILL.md` });
    return {
      ok: true,
      name,
      file: skill.file,
      before,
      after,
      diff,
      baseHash: createHash('sha256').update(bytes).digest('hex'),
    };
  };

  /**
   * The direct counterpart of an approved proposal: the same bytes, right now.
   *
   * The patch is applied through `applyUnifiedDiff`, verified against the text
   * the composer intended (line endings aside — the applier materialises an
   * added line's terminator from its context), and then handed to the SHARED
   * atomic writer. That writer is what preserves a 0600 mode (a `rename` replaces
   * the inode, so without it the result carried the process umask); the apply
   * path already relies on it, and a private staging loop here lost the property.
   *
   * A symlinked SKILL.md is REFUSED here, exactly like the apply path — the
   * writer would follow the link and update its target, but `skillctl lint` cannot
   * see through a link at all, and refilling a file the linter never saw is not a
   * write this loop should make on its own.
   */
  const writeComposedRule = (patch) => {
    const applied = applyUnifiedDiff(patch.before, patch.diff);
    if (!applied.ok) {
      return {
        ok: false,
        reason: 'patch-failed',
        message: `追加的补丁对不上现有正文（${applied.reason || 'mismatch'}），未写入（the append does not apply; nothing was written）`,
      };
    }
    const normalise = (value) => String(value).replace(/\r\n?/g, '\n');
    if (normalise(applied.text) !== normalise(patch.after)) {
      return {
        ok: false,
        reason: 'patch-failed',
        message: '追加的结果与预期不一致，未写入（the applied text does not match the composed edit; nothing was written）',
      };
    }
    let symlinked = false;
    try {
      symlinked = lstatSync(patch.file).isSymbolicLink();
    } catch {
      return { ok: false, reason: 'missing', message: `${patch.file} 已不在，未写入（the skill file vanished; nothing was written）` };
    }
    if (symlinked) {
      return {
        ok: false,
        reason: 'symlinked',
        message: `${patch.file} 是指向别处的符号链接：直接写入会把链接换成普通文件，拒绝（a symlinked SKILL.md cannot be linted and would be replaced by a regular file; refusing）`,
      };
    }
    try {
      writeFileAtomic(patch.file, applied.text);
    } catch (error) {
      return {
        ok: false,
        reason: 'write-failed',
        message: `写入 ${patch.file} 失败：${error && error.message ? error.message : error}（failed to write the skill file）`,
      };
    }
    return { ok: true, text: applied.text };
  };

  /**
   * THE PRODUCER — route one reviewed rule to an EXISTING, named skill.
   *
   * Task 5 built the proposal queue and the applier, but nothing called
   * `proposals.add`, so no proposal could ever exist and the recap, the remote
   * face and the panel would all have read a file nobody wrote. This is the
   * missing caller, and its decisions are the design's behaviour table:
   *
   *   loop-created (`createdBy: 'learn'`)  → append directly; the loop may
   *                                          update what it made;
   *   user-authored + adopted              → file a diff; nothing is written;
   *   user-authored + unadopted            → return the candidate refusal, so a
   *                                          recap can say "adopt to collect".
   *
   * Built-in umbrellas are NOT handled here: their writer owns de-duplication,
   * the character budget and the body rebuild, and a second named-target path to
   * the same file would be a second policy. `remember` routes them there.
   *
   * Consent is answered BEFORE the file is read (`unadoptedRefusal`, the same
   * function `proposals.add` uses, so there is one wording and one definition of
   * what adoption authorizes) and checked again by `add` at filing time. This
   * function composes the patch and nothing else — in particular it does NOT
   * re-screen the patch's content, because the apply path
   * (`skills.applyProposal`) is the single authoritative screen (injection,
   * description budget, frontmatter-key loss, closer integrity) and a second copy
   * would drift.
   *
   * Takes the store lock (through `proposals.add`), so it must be called OUTSIDE
   * `remember`'s rule-write transaction: `store.withLock` is not reentrant.
   */
  const proposeFor = ({ name, rule, rationale = '', evidence = [], session = '', source = 'note', kind = SIGNAL.TECHNIQUE } = {}) => {
    const target = String(name || '').trim();
    // The hard safety screen, not a second copy of the apply path's content
    // screen: an injected string must never be STORED, and the direct branch
    // below writes without passing through `applyProposal`. `remember` has
    // already screened the same text; screening again is idempotent, and it is
    // what makes `proposeFor` safe when the remote face calls it directly.
    if (!target) return { ok: false, reason: 'no-target', message: 'proposeFor 需要目标技能名（a target skill name is required）' };
    const screened = screenStatement(rule, { maxChars: 400 });
    const text = condense(screened.text, 400);
    if (!text) return { ok: false, reason: 'no-rule', message: '没有规则正文（no rule text）' };
    if (screened.injection) {
      return {
        ok: false,
        reason: 'injection',
        name: target,
        message: `陈述命中指令注入特征（${screened.injection}），未写入（an instruction-injection shape was found; nothing was written）`,
      };
    }
    if (!proposals) {
      return { ok: false, reason: 'no-store', message: '没有接上提案存储，无法提提案（no proposal store is wired）' };
    }
    if (!managed) {
      return { ok: false, reason: 'no-sidecar', message: '没有接上 managed，无法确认技能归属与采纳状态（no sidecar: ownership and consent cannot be verified）' };
    }
    // `Object.hasOwn`, never truthiness: `constructor` and `prototype` are LEGAL
    // skill names and `UMBRELLAS['constructor']` is the `Object` constructor —
    // truthy. A truthiness test called a user's `constructor` skill a built-in
    // umbrella, which is the wrong answer AND sends it to the umbrella writer.
    if (Object.hasOwn(UMBRELLAS, target)) {
      return {
        ok: false,
        reason: 'umbrella-target',
        name: target,
        message: `${target} 是内置伞形技能：它走类级写入通道（去重与字符预算在那里），不走具名提案（a built-in umbrella is maintained by the umbrella writer, not the named-target producer）`,
      };
    }
    if (!skills.exists(target)) {
      return {
        ok: false,
        reason: 'missing',
        name: target,
        message: `技能不存在：${target}。proposeFor 只处理已存在的技能，新建技能走 learn_skill_manage create（no such skill: a proposal needs an existing target）`,
      };
    }
    // Consent BEFORE anything is read or composed. An unadopted target answers
    // `candidate` even when its file is unreadable or odd: the owner was never
    // going to receive this lesson, so a read error is not the interesting fact.
    const loopMade = managed.createdBy(target) === 'learn';
    if (!loopMade && !managed.isAdopted(target)) return unadoptedRefusal(target);

    const id = ruleId(text);
    // The rule line goes INTO this skill's body, so its provenance marker takes
    // that body's language. The config's pinned value (if any) wins, because a
    // user who pinned `language.fallback` asked for it; otherwise the target's own
    // prose decides — via `proseLanguage`, NOT `detectLanguage`, whose 30% CJK
    // share is a ROUTING threshold and reads a short Chinese body full of ASCII
    // identifiers as English.
    // Reading is BEST EFFORT here: this call is only choosing the provenance
    // marker's language, and an unreadable target has its own, more important
    // refusal (`composeRulePatch` answers `unreadable`). A read that throws must
    // not pre-empt that verdict.
    let targetBody = '';
    try {
      targetBody = String(skills.read(target)?.body ?? '');
    } catch {
      /* unreadable: composeRulePatch decides */
    }
    const line = renderRule({
      text,
      meta: {
        id,
        at: new Date().toISOString(),
        session,
        kind,
        language: pinnedLanguage() ?? (proseLanguage(targetBody) === 'en' ? 'en' : 'zh'),
      },
    });
    const patch = composeRulePatch(target, line);
    if (!patch.ok) return patch;
    const why = String(rationale || '').trim() || `${KIND_LABEL[kind] || kind || 'lesson'}（source=${source || 'review'}）`;

    /**
     * AUTO-LEARN: the one place a proposal becomes a write without a human.
     *
     * The owner opted in per skill (`managed.isAutoLearn`), which requires
     * adoption first — so the permission being exercised was granted explicitly,
     * for this skill, after the narrower one. It goes through the SAME composer
     * and the SAME guards as an applied proposal: the patch is textual, the
     * content screen already ran above, and the backup is taken by
     * `writeComposedRule`. Nothing about the safety chain is skipped; only the
     * click is.
     *
     * It deliberately does NOT cover a skill the loop made (`loopMade` writes
     * directly anyway) or one merely adopted (`proposals` branch below, unchanged).
     */
    const autoLearn = !loopMade && managed.isAdopted(target) && managed.isAutoLearn(target);
    if (autoLearn) {
      const written = writeComposedRule(patch);
      if (!written.ok) return { ...written, name: target, auto: true };
      const budget = skills.readRules(target).length;
      const bodyChars = String((skills.read(target) || {}).body || '').length;
      claimRecorded(target, { rules: budget });
      store.rememberFingerprints([fingerprint(text)]);
      store.appendLesson({ umbrella: target, rule: text, statement: text, reason: why, kind, session, source, ruleId: id, action: 'auto-apply' });
      store.appendLedger({
        action: 'review.autoApply',
        umbrella: target,
        ruleId: id,
        kind,
        source,
        session,
        statement: condense(text, 200),
        budget,
        overBudget: bodyChars > ruleBudgetChars,
        auto: true,
        reason: why,
      });
      if (onAction) {
        try {
          onAction({ action: 'auto-apply', umbrella: target, ruleId: id, kind });
        } catch {
          /* an observer must never break a write */
        }
      }
      return { ok: true, applied: true, auto: true, name: target, ruleId: id, rule: text, rules: budget };
    }

    // The loop may update what it made — and it does so through the SAME composer,
    // so nothing about the file is regenerated on the way in.
    if (loopMade) {
      const written = writeComposedRule(patch);
      if (!written.ok) return { ...written, name: target };
      const budget = skills.readRules(target).length;
      const bodyChars = String((skills.read(target) || {}).body || '').length;
      // Reported, not enforced: this is an EDIT of an existing document, exactly
      // like an applied proposal, and 116 of the 243 real skills already exceed
      // the umbrella ceiling. Hiding it behind a hard-coded `false` was a lie.
      const overBudget = bodyChars > ruleBudgetChars;
      // The direct write changes the rule count, so the sidecar's bookkeeping
      // has to move with it. `claimRecorded` touches only a record that already
      // exists (a loop-made skill always has one) and never turns bookkeeping
      // into a claim of ownership: `claim` would hand an unrecorded user skill
      // `owner: dsh-learn`, i.e. make it destroyable.
      claimRecorded(target, { rules: budget });
      store.rememberFingerprints([fingerprint(text)]);
      store.appendLesson({ umbrella: target, rule: text, statement: text, reason: why, kind, session, source, ruleId: id, action: 'create' });
      store.appendLedger({
        action: 'review.write',
        umbrella: target,
        ruleId: id,
        kind,
        source,
        session,
        statement: condense(text, 200),
        budget,
        overBudget,
        direct: true,
        reason: why,
      });
      if (onAction) {
        try {
          onAction({ action: 'learn', umbrella: target, ruleId: id, kind });
        } catch {
          /* an observer must never break a write */
        }
      }
      return {
        ok: true,
        written: true,
        name: target,
        umbrella: target,
        ruleId: id,
        rule: text,
        file: patch.file,
        budget,
        bodyChars,
        overBudget,
        baseHash: patch.baseHash,
        ...(overBudget
          ? { warning: `${target} 正文 ${bodyChars} 字符，超过上限 ${ruleBudgetChars}（具名追加和提案应用一样不受这个上限约束，只报告不拒绝；the named append ignores the umbrella ceiling, like an applied patch）` }
          : {}),
      };
    }

    // A user-authored skill changes only through a reviewed diff.
    const sessions = [...new Set([].concat(evidence ?? [])
      .map((item) => String(item ?? '').trim())
      .filter(Boolean))];
    const filed = proposals.add({
      name: target,
      diff: patch.diff,
      rationale: why,
      evidence: sessions.length ? sessions : session ? [session] : [],
      baseHash: patch.baseHash,
    });
    // `unadopted` is not a rejected lesson — it is the recap's "candidate for
    // <name> — adopt to collect" line, so it is passed through untouched and
    // nothing is recorded as a refusal.
    if (!filed.ok) return filed;
    // An identical patch against the same base is the SAME proposal, and filing
    // it twice must not write a second lesson row either.
    if (!filed.duplicate) {
      store.appendLesson({ umbrella: target, rule: text, statement: text, reason: why, kind, session, source, ruleId: id, action: 'propose' });
    }
    return {
      ok: true,
      name: target,
      id: filed.id,
      rule: text,
      ruleId: id,
      baseHash: patch.baseHash,
      file: patch.file,
      diff: patch.diff,
      proposal: filed.proposal,
      duplicate: filed.duplicate === true,
    };
  };

  /**
   * Write or reinforce a rule. This is the ONE path that touches a skill file
   * for a lesson, and it is only reached with a statement the model chose.
   */
  const remember = ({ statement, kind = SIGNAL.TECHNIQUE, source = 'note', session = '', umbrella = null, proposalId = '', note = '' }) => {
    const screened = screenStatement(statement, { maxChars: 400 });
    const text = condense(screened.text, 400);
    if (!text) return { ok: false, reason: '没有陈述' };
    if (screened.injection) {
      const reason = `陈述命中指令注入特征（${screened.injection}），未写入技能`;
      store.appendLedger({ action: 'review.refuse', kind, statement: text, reason, session, source });
      return { ok: false, refused: true, reason, checks: [{ id: 'injection', ok: false, reason, code: 'injection' }] };
    }
    if (kind && !DECLARABLE_KINDS.has(kind)) return { ok: false, reason: `kind 不可声明：${kind}` };
    // ---- target resolution -------------------------------------------------
    // `umbrella` is the explicit name the caller passed; the router answers when
    // it did not. An EXPLICIT name may be any EXISTING skill, because "the loop
    // learned something about the skill named X" is the fork's central case: the
    // four umbrellas can only carry class-level lessons, and proposing into the
    // user's own skills needs a way to say WHICH skill. A name that is neither an
    // umbrella nor an existing skill is refused rather than invented here —
    // creating one needs a description and a body this path has no business
    // guessing, and `learn_skill_manage create` is the funnel for that.
    const requested = umbrella ? String(umbrella).trim() : '';
    // Syntax, before anything is read. `tools.js` checks the same rule on the
    // model's surface; this copy covers the callers that come straight here
    // (the remote face files lessons through `remember`). The order is the
    // contract: an illegal name is a NAME problem, so it must never be answered
    // as `技能不存在` — that would send the caller back with the same illegal
    // string — and it must never reach `skills.exists`, which joins the string
    // onto a skills root and would treat `../x` as a path.
    if (requested !== '' && !isLegalName(requested)) {
      return { ok: false, reason: nameRefusal(requested), refused: true };
    }
    // An EXPLICIT name wins outright. With none, try the subject first: a lesson
    // about an adopted skill belongs in that skill, and filing it into a fixed
    // umbrella is what made the user's own library unreachable by the automatic
    // path. `subjectTarget` returns null unless the match is unambiguous, so the
    // umbrella behaviour is unchanged wherever it cannot decide.
    const subject = requested ? null : subjectTarget(text);
    const decidedTarget = requested || (subject && subject.name) || classifyRoute(kind, text);
    if (!decidedTarget) {
      return { ok: false, reason: `没有匹配的类级技能：kind=${kind}。长期落点只有 ${Object.keys(UMBRELLAS).join(' / ')}，其余留在账本里。` };
    }
    // Same trap as `proposeFor`: `UMBRELLAS['constructor']` is truthy but not a
    // spec. Without the own-property test, a legal user skill named
    // `constructor` took the built-in branch and crashed in `ensureUmbrella`.
    const builtinTarget = Object.hasOwn(UMBRELLAS, decidedTarget);
    if (!builtinTarget && !skills.exists(decidedTarget)) {
      return {
        ok: false,
        reason: `技能不存在：${decidedTarget}。已有技能走 proposal，新技能走 learn_skill_manage create（no such skill: an existing target gets a proposal; a new one is created through the create funnel）`,
      };
    }
    const lesson = { statement: text, kind, umbrella: decidedTarget, source };
    const { checks, gate } = gatesFor(lesson, { checkNovel: false });
    if (!gate.ok || checks.some((check) => !check.ok)) {
      const reason = gateReasons(gate, checks);
      store.appendLedger({ action: 'review.refuse', umbrella: decidedTarget, kind, statement: condense(text, 200), reason, session, source });
      return { ok: false, reason, checks, refused: true };
    }

    // One transaction owns every decision derived from the current skill file:
    // de-duplication, projected budget and read-modify-write. Checking any of
    // those before the lock lets two sessions both see the old file, both pass,
    // and then either create twins or silently lose one rule.
    const explicit = source === 'user-request' || source === 'promoted';
    const id = ruleId(text);

    // The target resolution's OTHER two outcomes, and both run OUTSIDE the
    // transaction below. `proposeFor` takes the store lock through
    // `proposals.add`; `skills.create` takes it through `setAdopted`; and
    // `store.withLock` is NOT reentrant — filing or creating inside the
    // rule-write transaction spins for the lock timeout and then throws.
    if (!builtinTarget) {
      // A named target that is not one of the four umbrellas: proposal, direct
      // append for a loop-created skill, or the candidate refusal. The producer
      // owns all three, so `remember` does not grow a second copy of the rule.
      return proposeFor({
        name: decidedTarget,
        rule: text,
        rationale: note,
        evidence: session ? [session] : [],
        session,
        source,
        kind,
      });
    }

    // A built-in umbrella that does not exist yet is created through the fork's
    // ONE create funnel: depth 1, lint-gated, authorship recorded. Still outside
    // the lock, for the re-entrancy reason above.
    if (!skills.exists(decidedTarget)) {
      const spec = UMBRELLAS[decidedTarget];
      const created = skills.create({
        name: decidedTarget,
        description: spec.description,
        body: buildSkillBody({
          title: spec.title,
          description: spec.description,
          rules: [renderRule({ text, meta: { id, at: new Date().toISOString(), session, kind } })],
        }),
        language: 'auto',
        provenance: { source, session },
        meta: { 'learn-when': spec.whenToUse },
      });
      if (created.ok) {
        const budget = skills.readRules(decidedTarget).length;
        const bodyChars = String((skills.read(decidedTarget) || {}).body || '').length;
        if (proposalId) dropProposal(proposalId, { reason: '已提升为规则' });
        store.rememberFingerprints([fingerprint(text)]);
        store.appendLesson({ umbrella: decidedTarget, rule: text, statement: text, reason: note, kind, session, source, ruleId: id, action: 'create' });
        store.appendLedger({
          action: 'review.write',
          umbrella: decidedTarget,
          ruleId: id,
          kind,
          source,
          session,
          statement: condense(text, 200),
          budget,
          overBudget: false,
          created: true,
          reason: note || '',
        });
        if (onAction) {
          try {
            onAction({ action: 'learn', umbrella: decidedTarget, ruleId: id, kind });
          } catch {
            /* an observer must never break a write */
          }
        }
        return {
          ok: true,
          created: true,
          umbrella: decidedTarget,
          ruleId: id,
          rule: text,
          file: created.path,
          budget,
          bodyChars,
          overBudget: false,
        };
      }
      if (!created.exists) {
        const reason = created.reason || '创建失败（create failed）';
        store.appendLedger({ action: 'review.refuse', umbrella: decidedTarget, kind, statement: condense(text, 200), reason, session, source, code: 'create' });
        return { ok: false, reason, refused: true };
      }
      // Lost a create race with another session: it exists now, so fall through
      // to the ordinary write path, which re-reads under the lock.
    }

    const transaction = store.withLock(() => {
      const duplicate = nearestRule(text, decidedTarget);
      if (duplicate && tokenSimilarity(text, duplicate.text) >= similarityThreshold) {
        return { kind: 'duplicate', duplicate };
      }

      const rules = ensureUmbrella(decidedTarget);
      const line = renderRule({ text, meta: { id, at: new Date().toISOString(), session, kind } });
      const body = buildSkillBody({
        title: UMBRELLAS[decidedTarget].title,
        description: UMBRELLAS[decidedTarget].description,
        rules: [...rules.map((rule) => rule.raw), line],
      });
      const budget = rules.length;
      const currentBodyChars = String(skills.read(decidedTarget)?.body || '').length;
      // The ceiling is about what reaches disk, not the pre-sanitised string.
      // Brace neutralisation and wrapping can change its length; `skills.write`
      // applies the same idempotent screen again before the atomic rename.
      const bodyChars = screenSkillBody(body).text.length + 1;
      const overBudget = bodyChars > ruleBudgetChars;
      if (overBudget && !explicit) {
        return { kind: 'budget', budget, currentBodyChars, bodyChars, overBudget };
      }
      const written = writeUmbrella(decidedTarget, body, { session, source });
      return { kind: 'write', written, budget, currentBodyChars, bodyChars, overBudget };
    });

    if (transaction.kind === 'duplicate') {
      const { duplicate } = transaction;
      store.appendLedger({
        action: 'review.reinforce',
        umbrella: duplicate.umbrella,
        ruleId: duplicate.id,
        statement: condense(text, 200),
        similarity: Math.round(tokenSimilarity(text, duplicate.text) * 100) / 100,
        session,
        source,
      });
      // Counted, not asserted. This reported a literal `hits: 2` — the same class
      // of lie as the constant-1 hit counter fixed in v0.2.0, just relocated to
      // the other side of the same decision: it said "twice" whether this was the
      // second time or the twentieth. The ledger is the record of how many times
      // a rule has been reinforced, and the row for THIS one was appended just
      // above, so a simple count is exact. It counts back only as far as the last
      // ledger rotation, which is why the number is reported as a floor.
      const hits = store.readLedger({ limit: 500 })
        .filter((row) => row.action === 'review.reinforce' && row.ruleId === duplicate.id).length;
      if (proposalId) dropProposal(proposalId, { reason: '已并入既有规则' });
      store.appendLesson({ umbrella: duplicate.umbrella, rule: duplicate.text, statement: text, reason: note, kind, session, source, action: 'reinforce', hits });
      store.rememberFingerprints([fingerprint(duplicate.text), fingerprint(text)]);
      return { ok: true, reinforced: true, umbrella: duplicate.umbrella, ruleId: duplicate.id, rule: duplicate.text, hits };
    }

    // A ceiling, but a door in it.
    //
    // Hermes's review found `tool-recovery` at 35 rules and `environment-facts` at 23 against a
    // counted budget of 24, written under a discipline that asked for a line most turns. The
    // count-based wall that answered that had three defects, all measured on the live library:
    //
    //   1. It was the wrong quantity. A rule costs its characters, not its number: "37" is a
    //      proxy for ~7.8 KB of body text, and it is the body the model has to read.
    //   2. It had no door. The refusal said "consolidate first"; `consolidate` on the real
    //      library found ZERO near-duplicates in all four umbrellas (the rules are genuinely
    //      distinct sentences) and the ledger had 0 `review.consolidate` rows — so the loop was
    //      write → refused → told to merge → nothing to merge → write → refused.
    //   3. It sealed the queue's own exit. `source: 'promoted'` was refused too, so
    //      `learn action=restore-pending <fp>` — the command `learn action=pending` prints
    //      itself — was guaranteed to fail on a full umbrella.
    //
    // So: the gate is characters; the count is reported; `promoted` is exempt (a human or model
    // explicitly picked that candidate, it is not an automatic signal); and the refusal runs
    // `consolidate --dry-run` itself so it can name an exit that actually exists. The user's own
    // 「记住」 was already the other exception: a decision, not a signal.
    const { budget, bodyChars, overBudget } = transaction;
    if (transaction.kind === 'budget') {
      const reason = `未写入：加入这一条后 ${decidedTarget} 正文会到 ${bodyChars} 字符，超过硬上限 ${ruleBudgetChars}（现在 ${budget} 条规则）。${budgetExits(decidedTarget)}`;
      store.appendLedger({
        action: 'review.refuse',
        umbrella: decidedTarget,
        kind,
        statement: condense(text, 200),
        reason,
        session,
        source,
        code: 'budget',
      });
      return { ok: false, reason, refused: true, budget, overBudget: true, bodyChars, code: 'budget' };
    }
    const { written } = transaction;
    if (!written.ok) return { ok: false, reason: (written.refused || []).join('；') || '写入失败' };

    if (proposalId) dropProposal(proposalId, { reason: '已提升为规则' });
    // The sidecar is what makes `novel` answerable without re-reading the ledger:
    // a rule that has been written is a fingerprint nobody needs to propose again.
    store.rememberFingerprints([fingerprint(text)]);
    store.appendLesson({ umbrella: decidedTarget, rule: text, statement: text, reason: note, kind, session, source, ruleId: id, action: 'create' });
    store.appendLedger({
      action: 'review.write',
      umbrella: decidedTarget,
      ruleId: id,
      kind,
      source,
      session,
      statement: condense(text, 200),
      budget,
      overBudget,
      reason: note || '',
    });
    if (onAction) {
      try {
        onAction({ action: 'learn', umbrella: decidedTarget, ruleId: id, kind });
      } catch {
        /* an observer must never break a write */
      }
    }
    return {
      ok: true,
      created: true,
      umbrella: decidedTarget,
      ruleId: id,
      rule: text,
      file: skills.fileFor(decidedTarget),
      budget,
      bodyChars,
      overBudget,
      ...(overBudget ? { warning: `${decidedTarget} 正文 ${bodyChars} 字符，超过硬上限 ${ruleBudgetChars}（${budget} 条规则）。这一条还是写了，因为${source === 'promoted' ? '它是你亲手挑出来的候选' : '「记住」是决定，不是信号'}——上限不是不听话的理由。但下一 Write 之前得给它腾地方：${budgetExits(decidedTarget)}` } : {}),
    };
  };

  /** Ensure an umbrella skill exists with its own frontmatter. */
  /**
   * Adopt an umbrella that this plugin made with an older version.
   *
   * v0.1.0 had no ownership sidecar, so `durable-preferences` exists on disk with
   * no record of who wrote it — and the migration path refuses to move a skill it
   * cannot prove it made. Which is correct: a plugin must not relocate files it
   * did not author. So we prove it instead of assuming it, by comparing the
   * description against the template this plugin ships. A user who happened to
   * name their own skill `durable-preferences` would have written their own
   * description, and is left alone.
   */
  const claimExisting = (name) => {
    if (!managed || managed.isManaged(name)) return false;
    // Own property or nothing: `UMBRELLAS[name]` on a name like `constructor`
    // inherits a function from `Object.prototype`, and `spec.description` would
    // then throw instead of answering false.
    const spec = Object.hasOwn(UMBRELLAS, name) ? UMBRELLAS[name] : null;
    if (!spec) return false;
    const skill = skills.read(name);
    if (!skill) return false;
    // `skills.read()` returns the parsed frontmatter under `meta`; the flat
    // `description` only exists on `skills.list()` rows. Reading the wrong one
    // here compared `''` against the template and silently refused every
    // adoption, which is how a plugin-authored umbrella stayed "external".
    const described = String(skill.meta?.description ?? skill.description ?? '').trim();
    if (described !== spec.description.trim()) return false;
    managed.claim(name, {
      // Proven authorship (the description matches the template this plugin
      // shipped), so this is one of the two call sites allowed to take
      // ownership. It is NOT adoption: consent to be proposed to is a separate
      // flag written only by `managed.setAdopted`.
      owner: true,
      kind: 'umbrella',
      source: 'adopted',
      rules: skills.readRules(name).length,
      file: skill.file,
    });
    return true;
  };

  const ensureUmbrella = (name) => {
    // Guarded here as well as at the call site: this function builds the body
    // from the umbrella spec, so any name that is not one of the four would
    // crash on `spec.title`. Fail closed (no rules) rather than throw — a skill
    // named `constructor` is a normal user skill, not an umbrella.
    if (!Object.hasOwn(UMBRELLAS, name)) return [];
    if (!skills.exists(name)) {
      const spec = UMBRELLAS[name];
      const body = buildSkillBody({ title: spec.title, description: spec.description, rules: [] });
      const written = skills.write(name, {
        description: spec.description,
        body,
        meta: { 'learn-when': spec.whenToUse },
      });
      if (!written.ok) return [];
      if (managed) managed.claim(name, { kind: 'umbrella', source: 'builtin', rules: 0, file: written.file });
      return [];
    }
    // It already exists — possibly from a version that kept no ownership record.
    claimExisting(name);
    return skills.readRules(name);
  };

  const writeUmbrella = (name, body, { session = '', source = '', dropRules = false } = {}) => {
    if (!Object.hasOwn(UMBRELLAS, name)) {
      return { ok: false, refused: [`${name} 不是内置伞形技能，不能走伞形写入通道（not a built-in umbrella）`] };
    }
    const written = skills.write(name, {
      description: UMBRELLAS[name].description,
      body,
      dropRules,
      meta: { 'learn-when': UMBRELLAS[name].whenToUse, ...(session ? { session } : {}) },
    });
    if (written.ok && managed) {
      managed.claim(name, { kind: 'umbrella', source: source || 'learn', rules: skills.readRules(name).length, file: written.file });
    }
    return written;
  };

  /**
   * Fold near-duplicate rules in one umbrella into the newest wording. Token
   * similarity is enough here — merging two phrasings of one preference is not
   * a judgement call that needs a model, and asking for one would make the
   * action unusable during an unattended curator pass.
   */
  const consolidate = ({ umbrella = null, dryRun = true, threshold = similarityThreshold, maxMerges = 20 } = {}) => {
    const targets = umbrella ? [umbrella] : Object.keys(UMBRELLAS);
    const report = [];
    for (const name of targets) {
      if (!skills.exists(name)) continue;
      const rules = skills.readRules(name).map((rule) => ({ ...parseRuleLine(rule.raw), id: rule.id }));
      const removed = new Set();
      const merges = [];
      for (let i = 0; i < rules.length && merges.length < maxMerges; i += 1) {
        if (removed.has(rules[i].id)) continue;
        for (let j = i + 1; j < rules.length; j += 1) {
          if (removed.has(rules[j].id)) continue;
          const score = tokenSimilarity(rules[i].text, rules[j].text);
          if (score < threshold) continue;
          // Keep the longer wording: it usually carries the qualifier that made
          // the rule useful, and dropping it loses the reason it was learned.
          const [keep, drop] = rules[i].text.length >= rules[j].text.length ? [rules[i], rules[j]] : [rules[j], rules[i]];
          removed.add(drop.id);
          merges.push({ umbrella: name, into: keep.id, dropped: drop.id, droppedText: drop.text, score: Math.round(score * 100) / 100 });
        }
      }
      if (!merges.length) {
        report.push({ umbrella: name, rules: rules.length, merges: [] });
        continue;
      }
      if (dryRun) {
        report.push({ umbrella: name, rules: rules.length, merges, dryRun: true });
        continue;
      }
      const kept = rules.filter((rule) => !removed.has(rule.id));
      const dropped = rules.filter((rule) => removed.has(rule.id));
      // TEXTUAL surgery, like the proposal applier: only the dropped rule lines
      // leave the file. Rebuilding the body from `buildSkillBody` re-rendered the
      // whole document — dropping `metadata:`/`disable-model-invocation:` and any
      // prose section — and a named user-authored skill has no umbrella spec to
      // rebuild from in the first place.
      const written = skills.dropRules(name, dropped.map((rule) => rule.raw));
      if (!written.ok) {
        report.push({ umbrella: name, rules: rules.length, merges: [], error: written.reason });
        continue;
      }
      // Bookkeeping only: a never-recorded user skill is consolidated when the
      // caller asks, but that must not create an ownership record for it.
      claimRecorded(name, { rules: skills.readRules(name).length });
      store.appendLedger({ action: 'review.consolidate', umbrella: name, kept: kept.length, dropped: removed.size, merges });
      report.push({ umbrella: name, rules: rules.length, after: kept.length, merges });
    }
    return { ok: true, dryRun, report };
  };

  /** What this plugin learned about one skill: rules, provenance, usage. */
  const historyOf = (name) => {
    const skillName = String(name || '');
    if (!skills.exists(skillName)) return { ok: false, reason: `技能不存在：${skillName}` };
    const rules = skills.readRules(skillName).map((rule) => ({ ...parseRuleLine(rule.raw), id: rule.id }));
    // Bounded on purpose. This read the whole ledger and then kept the last 40
    // matches, so a 857KB file was parsed in full to produce 40 rows — and it is
    // the call behind `learn action=history`, i.e. the one a user makes while
    // something looks wrong. 2000 rows back is far more than 40 matching events
    // for any single skill, and it is a constant instead of a growth curve.
    const events = store.readLedger({ limit: 2000 }).filter((entry) => {
      if (entry.umbrella !== skillName) return false;
      return ['review.write', 'review.reinforce', 'review.consolidate', 'review.undo', 'review.drop', 'review.refuse'].includes(entry.action);
    });
    const lessons = store.readLessons({ limit: 500 }).filter((lesson) => lesson.umbrella === skillName);
    const usageRecord = managed ? managed.usageOf(skillName) : { loads: 0, sessions: [] };
    return {
      ok: true,
      name: skillName,
      file: skills.fileFor(skillName),
      description: (skills.read(skillName) || {}).meta?.description || '',
      rules,
      usage: { loads: usageRecord.loads || 0, lastLoadAt: usageRecord.lastAt || '', sessions: (usageRecord.sessions || []).length },
      events: events.slice(-40).reverse(),
      lessons: lessons.slice(-20).reverse(),
      budget: { used: rules.length, limit: ruleBudget, chars: String((skills.read(skillName) || {}).body || '').length, charLimit: ruleBudgetChars },
    };
  };

  /**
   * Remove one rule, leaving the rest of the skill untouched.
   *
   * This is RULE SURGERY on a shared file, so it is gated on the same consent the
   * write path uses. It was not, and the hole was measured on 2026-12-02: driven
   * against a HAND-WRITTEN skill the owner had never adopted,
   * `learn action=undo name=user-skill id=handmade` deleted the rule and reported
   * 剩余 0 条规则 — with no backup anywhere. "An unadopted skill is invisible to
   * the loop" has to mean invisible to its deletions too, or the adopt list only
   * guards the writes that are easy to review.
   *
   * The rule: on a skill this loop did not create and the owner has not adopted,
   * ONLY a rule the loop itself wrote may be withdrawn — and a rule counts as the
   * loop's when a ledger row records that exact `ruleId` for that skill. An
   * adopted skill (or one the loop created) may lose any rule, but the bytes are
   * backed up first, because an undo is not a reviewed diff.
   *
   * @param name - the skill.
   * @param id - the rule id.
   * @param options - `{ reason }` recorded on the row.
   * @returns `{ ok: true, umbrella, removed, remaining, backup? }` or
   *   `{ ok: false, reason, code }`; `code` is stable (`unadopted`,
   *   `not-loop-written`, `not-found`, `backup-failed`).
   */
  const undoRule = (name, id, { reason = '' } = {}) => {
    const skillName = String(name || '');
    if (!skills.exists(skillName)) return { ok: false, reason: `技能不存在：${skillName}`, code: 'missing' };

    // Consent, asked BEFORE anything is removed.
    const loopMade = typeof managed?.createdBy === 'function' && managed.createdBy(skillName) === 'learn';
    const adopted = typeof managed?.isAdopted === 'function' && managed.isAdopted(skillName) === true;
    const rule = skills.readRules(skillName).find((entry) => entry.id === id);
    if (!rule) {
      return {
        ok: false,
        code: 'not-found',
        reason: `没找到规则 ${id}（现有：${skills.readRules(skillName).map((entry) => entry.id).join(', ') || '无'}）`,
      };
    }
    if (!loopMade && !adopted) {
      // Unadopted and not ours: only the loop's own rules are withdrawable.
      const wroteIt = store
        .readLedger({ limit: 2000 })
        .some((row) => row.umbrella === skillName && row.ruleId === id && ['review.write', 'review.reinforce'].includes(row.action));
      if (!wroteIt) {
        return {
          ok: false,
          code: 'not-loop-written',
          reason:
            `${skillName} 没有被采纳，规则 ${id} 也不是本回路写的，按纪律不为它做规则手术：` +
            `先把这个技能加进采纳清单，撤回才会被允许（unadopted skill, and this rule was not written by the loop: no rule surgery）`,
        };
      }
    }

    // Back up first. An undo is not a reviewed diff, so the previous bytes have to
    // exist somewhere before they are gone.
    let backup = '';
    try {
      // The FILE's bytes, not the parsed record: `read()` returns a parsed body,
      // and a backup of the parse cannot restore the frontmatter. `fileFor` is
      // the same path the write path uses.
      const sourceFile = skills.fileFor(skillName);
      if (sourceFile && existsSync(sourceFile)) {
        const currentText = readFileSync(sourceFile, 'utf8');
        const dir = join(store.backups, 'undo', skillName);
        mkdirSync(dir, { recursive: true });
        backup = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${id}.SKILL.md`);
        writeFileSync(backup, currentText, 'utf8');
      }
    } catch (error) {
      return {
        ok: false,
        code: 'backup-failed',
        reason: `备份失败，规则未撤回（the backup could not be written, so nothing was removed）：${error && error.message ? error.message : error}`,
      };
    }

    const result = skills.removeRule(skillName, id);
    if (!result.ok) return { ...result, code: result.code || 'remove-failed' };
    // Bookkeeping only; see `claimRecorded`. Removing a rule from a skill this
    // loop never wrote and the owner never adopted must not hand it to the
    // curator.
    claimRecorded(skillName, { rules: skills.readRules(skillName).length });
    store.appendLedger({
      action: 'review.undo',
      umbrella: skillName,
      ruleId: id,
      statement: condense(result.removed.text, 200),
      remaining: result.remaining,
      reason: reason || '用户/模型要求撤回',
      ...(backup ? { backup } : {}),
    });
    return { ok: true, umbrella: skillName, removed: result.removed, remaining: result.remaining, ...(backup ? { backup } : {}) };
  };

  /** The plain answer to "what did you learn this time?". */
  const summary = ({ session = '', limit = 10 } = {}) => {
    // `limit` argues for itself. The summary counts writes and shows the last few;
    // it does not need the beginning of time, and reading it should not get slower
    // every day the plugin runs.
    const ledger = store.readLedger({ limit: 1000 });
    const writes = ledger.filter((entry) => entry.action === 'review.write' && (!session || entry.session === session));
    const proposals = store.loadPending();
    const usage = curator ? curator.usage() : {};
    const perUmbrella = {};
    for (const name of Object.keys(UMBRELLAS)) {
      if (!skills.exists(name)) continue;
      perUmbrella[name] = {
        rules: skills.readRules(name).length,
        loads: (usage[name] && usage[name].loads) || 0,
        protected: true,
      };
    }
    const archived = ledger.filter((entry) => entry.action === 'curator.run').slice(-1)[0] || null;
    return {
      ok: true,
      learned: writes.slice(-limit).reverse().map((entry) => ({
        at: entry.at,
        umbrella: entry.umbrella,
        ruleId: entry.ruleId,
        statement: entry.statement,
        session: entry.session || '',
        source: entry.source || '',
      })),
      totalRules: Object.values(perUmbrella).reduce((sum, item) => sum + item.rules, 0),
      totalWritesInLedgerWindow: writes.length,
      pending: proposals.length,
      pendingReady: proposals.filter((item) => item.ok).length,
      umbrellas: perUmbrella,
      lastCurator: archived ? { at: archived.at, reason: archived.reason || '', moved: (archived.moved || []).length } : null,
      files: Object.keys(perUmbrella).map((name) => skills.fileFor(name)),
    };
  };

  /** Honest check of whether the plugin is wired into the host correctly. */
  // `dedicatedRoot` defaults to FALSE because one root is the shipped mode. A
  // caller that forgets to pass it must not be told a healthy install is broken
  // — the old `true` default made `host-root` fail (ok:false) on every default
  // install for any caller that only asked `doctor()`. The two-root mode is the
  // opt-in one, so it has to name itself.
  const doctor = ({ sessionId = '', skillsRoot = null, learnedDir = null, customRoots = [], live = false, activeRoot = null, dedicatedRoot = false, hostHooks = null } = {}) => {
    const issues = [];
    const warnings = [];
    const checks = [];
    // Two levels, because "this is wrong" and "this is bigger than it should be" are not the
    // same claim. The budget check below is the reason: it used to be an unconditional failure
    // once an umbrella passed 24 rules, so `learn action=doctor` said 「自检发现问题」 forever
    // with no action that could clear it. A self-check that can never pass is a self-check
    // everyone learns to scroll past — the defect v0.2.3 #27 fixed once already.
    const add = (id, ok, detail, level = 'error') => {
      checks.push({ id, ok, detail, level: ok ? 'ok' : level });
      if (!ok) {
        if (level === 'warn') warnings.push(detail);
        else issues.push(detail);
      }
    };
    // "Is this session being observed?" — the question `host-hooks` cannot answer.
    //
    // A build can have every extension point attached and still collect nothing from THIS
    // conversation, and the two failures look identical from the global counters. This is the
    // session-scoped half of `host-hooks`, and it is reported, never asserted: a brand-new
    // session legitimately has no window yet, and failing the whole doctor run over that would
    // teach the model to ignore the check.
    if (sessionId) {
      const view = sessionView(sessionId);
      add(
        'host-session',
        Boolean(view?.watched),
        view?.watched
          ? `本会话已被观测：${view.observations} 条观测、${view.turns} 轮，${view.candidates} 条待判`
          : '本会话还没有任何观测进入学习回路。若这个会话已经聊了几轮，说明采集没挂上（看 host-hooks）',
      );
    }
    const roots = skills.list();
    add(
      'root',
      true,
      dedicatedRoot
        ? `技能写入位置：${activeRoot || skills.activeRoot()}${live ? '（专用目录已生效）' : `（专用目录还没被技能目录覆盖，专用目标 ${skills.learnedDir}）`}`
        : `技能写入位置：${activeRoot || skills.activeRoot()}（宿主默认技能根，创建直接写一层）`,
    );
    add('skills', roots.length > 0, roots.length ? `可见技能 ${roots.length} 个：${roots.map((entry) => entry.name).join(', ')}` : '技能根里没有技能');
    const hostSeesRoot = customRoots.some((root) => String(root).replace(/[\\/]+$/, '').toLowerCase() === String(skills.learnedDir).replace(/[\\/]+$/, '').toLowerCase());
    add(
      'host-root',
      // A patched profile is not the same thing as a host that can see the
      // folder: the loader reads skill roots at startup, so only the live probe
      // (a throwaway skill reported back by the host's own catalog) counts.
      // With one root — the host's own skills directory — there is nothing to
      // prove: the host scans it by construction, and this plugin registers no
      // provider there.
      dedicatedRoot ? live : true,
      dedicatedRoot
        ? live
          ? `宿主已把 ${skills.learnedDir} 编入原生技能目录（探测通过）`
          : hostSeesRoot
            ? `本插件已注册技能提供者（${skills.learnedDir}），但宿主技能目录里还没看到探针技能：重启 DSH 后再跑一次自检。`
            : `宿主还不知道 ${skills.learnedDir}：技能文件在，但不会出现在原生技能目录里，也不会被 /名字 加载。这个根由本插件在激活时用 ctx.skills.registerProvider() 自注册——先重启 DSH；重启后仍然如此，说明宿主的 skills 服务没有就绪。`
        : `技能写入位置就是宿主自己的技能根 ${skills.learnedDir}（深度 1），不需要额外提供者或可见性探针。`,
    );
    const stranded = skills.list({ includeLegacy: true }).filter((entry) => entry.legacy);
    // A skill the user wrote by hand belongs in the shared root and will never be
    // moved, so its presence there is not a fault to report. Only our own
    // leftovers are — otherwise the self-check stays red forever and stops
    // meaning anything.
    const legacy = stranded.filter(
      (entry) => managed?.isManaged?.(entry.name) === true || managed?.BUILTIN_PROTECTED?.includes(entry.name) === true,
    );
    add(
      'legacy',
      legacy.length === 0,
      legacy.length
        ? `还有 ${legacy.length} 个本插件自己的技能留在共享根（<dshHome>/skills）：${legacy.map((entry) => entry.name).join(', ')}。专用目录生效后 learn action=organize 会把它们收拢过去；手工写的技能不动。`
        : stranded.length
          ? `共享根里还有 ${stranded.length} 个技能（${stranded.map((entry) => entry.name).join(', ')}），不是本插件创建的，位置由你说了算，不动`
          : '没有遗留技能',
    );
    for (const name of Object.keys(UMBRELLAS)) {
      if (!skills.exists(name)) continue;
      const count = skills.readRules(name).length;
      const chars = String(skills.read(name)?.body || '').length;
      // The hard limit is the body size, and it is the only thing here that fails the doctor.
      // The count is a warning on purpose: it has no exit when there are no duplicates to merge,
      // so failing on it would make this check permanently red on a real library.
      if (chars >= ruleBudgetChars) {
        const exits = budgetExits(name);
        add(`budget:${name}`, false, `${name} 正文 ${chars} 字符，到硬上限 ${ruleBudgetChars} 了（${count} 条规则）：新的自动写入会被拒。${exits}`);
      } else if (count > ruleBudget) {
        add(`budget:${name}`, false, `${name} 有 ${count} 条规则（提示线 ${ruleBudget}），正文 ${chars}/${ruleBudgetChars} 字符——还没到硬上限，新的写法仍然写得进去，但该考虑 consolidate 或分家了`, 'warn');
      } else {
        add(`budget:${name}`, true, `${name}：${count} 条规则，正文 ${chars}/${ruleBudgetChars} 字符`);
      }
    }
    if (managed) {
      const tracked = managed.names();
      // Ownership is not adoption, and a record is not authorship. An
      // adoption-only record (`owner: null`) is a permission the owner granted
      // for a file this plugin did NOT write; printing it under one
      // 「跟踪 N 个技能」 line read as “managed skill” — the same
      // over-claim `learn action=status` fixed for its own count.
      const owned = tracked.filter((name) => managed.isManaged(name));
      const adoptedOnly = tracked.filter((name) => managed.isAdopted(name) && !managed.isManaged(name));
      const missing = tracked.filter((name) => !skills.exists(name));
      add(
        'sidecar',
        missing.length === 0,
        missing.length
          ? `managed.json 记录了不存在的技能：${missing.join(', ')}（可能是手工删除）`
          : `managed.json 跟踪本插件创建的 ${owned.length} 个技能：${owned.join(', ') || '（空）'}${adoptedOnly.length ? `；另有 ${adoptedOnly.length} 个只记着采纳状态、不是本插件创建的技能：${adoptedOnly.join(', ')}` : ''}`,
      );
    }
    // The host extension points are reported, not asserted — with ONE exception.
    // The prompt section/contexts are advisory: a build whose `systemPrompt` service is
    // missing still works, it just cannot be told the criteria. But `tools.guard`
    // is what makes the discipline section's own sentence true — 「技能是唯一被校
    // 验的写入口」. Without the guard that sentence is a claim the plugin cannot
    // back, and the model can `edit` a SKILL.md straight past every check and the
    // ledger. So the guard is load-bearing and the sections are not.
    if (hostHooks !== null) {
      const applied = Array.isArray(hostHooks?.applied) ? hostHooks.applied : [];
      const guarded = applied.includes('tools.guard');
      add(
        'host-hooks',
        guarded,
        applied.length
          ? `宿主扩展点已挂上 ${applied.length} 个：${applied.join('、')}${guarded ? '' : '——但 tools.guard 不在其中，「技能只能经 learn_skill_manage 修改」这句话就只是提示词里的说法，拦不住直接 write / edit / str_replace_editor'}`
          : `宿主扩展点一个都没挂上${hostHooks?.reason ? `：${hostHooks.reason}` : ''}——判断标准没进提示词，技能文件也拦不住直接编辑`,
      );
    }
    return { ok: issues.length === 0, checks, issues, warnings };
  };

  /**
   * What the loop sees of ONE session.
   *
   * `learn action=status` used to answer only in global counters — `reviews: 863`,
   * `proposals_filed: 713` — which is exactly the wrong resolution for the question a user
   * actually asks. Hermes's review diagnosed the resulting confusion precisely: 「现在 status
   * 只有全局数字，你在会话里根本没法知道『这个对话被看见了吗』」. A session that produced no
   * observations and a session that was never wired up look identical from the outside, and
   * the second one is a bug.
   *
   * `watched` is the answer to that: whether `capture` holds a window for this session at
   * all. A live session with `observations: 0` is quiet, which is normal; `watched: false` in
   * a session that has been talking for a while means nothing is reaching the loop.
   *
   * @param sessionId - the session to describe.
   * @returns the view, or `null` when there is no id to describe.
   */
  const sessionView = (sessionId) => {
    const id = String(sessionId || '');
    if (!id) return null;
    const win = capture.window(id);
    const rows = store.readLedger({ limit: 500 }).filter((row) => row.session === id);
    const lastPropose = rows.filter((row) => row.action === 'review.propose').pop();
    return {
      session: id,
      watched: win !== null,
      observations: win ? win.items.length : 0,
      turns: win ? win.turn : 0,
      revision: win ? win.revision || 0 : 0,
      judged: reviewedRevision.get(id) || 0,
      candidates: win ? capture.proposals(id, { minWeight: minWeightDefault }).length : 0,
      written: rows.filter((row) => row.action === 'review.write').length,
      reinforced: rows.filter((row) => row.action === 'review.reinforce').length,
      refused: rows.filter((row) => row.action === 'review.refuse').length,
      lastReviewAt: lastPropose ? lastPropose.at || '' : '',
    };
  };

  return {
    UMBRELLAS,
    /**
     * The diff proposal store, when one was injected. Exposed rather than
     * imported so the recap and the sidebar face read ONE queue instead of
     * building a second view of the same file.
     */
    proposals,
    /** The limits actually in force, so callers report them instead of guessing. */
    limits: { ruleBudget, ruleBudgetChars, similarity: similarityThreshold, maxProposals: maxProposalsPerRun, queueCap, queueExpiryDays, language: languageFallback },
    /**
     * The language a generated body should be written in, for a given sample of
     * evidence. Exposed because the create path (a later task) is a different
     * module and would otherwise have to read `config.language` a second time —
     * the exact duplication that makes two views of one table drift.
     */
    languageFor,
    sessionView,
    // Routing is part of the contract, not an internal: the discipline section tells the model
    // to pass `umbrella=agent-engineering` for self-referential rules, and the selftest proves
    // that route exists and wins over the task umbrellas.
    classifyRoute,
    SELF_REFERENCE_RE,
    gatesFor,
    gateReasons,
    allRules,
    nearestRule,
    knownFingerprints,
    propose,
    runReview,
    promoteProposal,
    dropProposal,
    remember,
    /**
     * The producer for a NAMED, existing target: a diff into the review queue for
     * an adopted user-authored skill, the candidate refusal for an unadopted one,
     * and a direct append for a skill the loop created. Exposed so the remote
     * face and the panel file lessons without re-deriving the fork's rules, and
     * so the selftest can exercise the three outcomes directly.
     */
    proposeFor,
    consolidate,
    historyOf,
    undoRule,
    summary,
    doctor,
    ensureUmbrella,
    claimExisting,
    claimUnowned: () => Object.keys(UMBRELLAS).filter((name) => claimExisting(name)),
  };
}

/**
 * The ONE refusal for a skill the owner has not adopted.
 *
 * Two callers need it — `proposals.add` (filing) and `review.proposeFor` (the
 * producer's early consent check, which must answer `candidate` WITHOUT reading
 * or composing anything, so an unreadable unadopted file is still a candidate
 * rather than an error). The English half is the exact line the recap renders,
 * so it lives here once instead of being re-derived at each call site.
 */
function unadoptedRefusal(name) {
  const skill = String(name || '');
  return {
    ok: false,
    reason: 'unadopted',
    name: skill,
    candidate: true,
    message: `${skill} 没有被采纳，按纪律不为它提提案；把它加进采纳清单就能收集这条教训（candidate for ${skill} — adopt to collect）`,
  };
}

/**
 * The diff proposal store — the fork's only route to CHANGING an existing skill.
 *
 * Why this is not the same thing as `pending.json`:
 *
 *   `propose()` above stores candidate LESSONS: a sentence, a gate verdict, and
 *   a promotion command. A proposal here stores a PATCH: a unified diff, the
 *   sha256 of the file it was made against, who it is for, and why. The exits
 *   differ too (promote/drop vs apply/reject), and so does the meaning of an
 *   old entry. Two shapes in one list would make every reader branch on which
 *   kind of row it was holding, so they live in two files.
 *
 * The store deliberately knows NOTHING about skill files. It validates the
 * diff's SHAPE (a patch nobody can parse is not a proposal), the target's name,
 * and the owner's consent — but locating the file and computing its hash is
 * `skills.applyProposal`'s job, and keeping that split is what lets this module
 * be created before the skills instance without a dependency cycle.
 *
 * CONSENT IS CHECKED HERE, at filing time, and again in `applyProposal` at write
 * time. An unadopted target is refused with `candidate: true`; that refusal is
 * what the recap turns into "candidate for <name> — adopt to collect". Filing a
 * diff for a skill the owner never adopted would be the loop widening its own
 * permission one proposal at a time.
 *
 * Built-in protected names are exempt: adoption is not applicable to them by
 * design (`managed.setAdopted` refuses them), so demanding it would make the
 * plugin's own umbrellas permanently unproposable — the opposite of the intent.
 */
export function createProposals({ store, managed, config = {}, clock = () => Date.now() }) {
  const limits = reviewLimits(config);
  const queueCap = limits.queueCap;
  const expiryDays = limits.queueExpiryDays;

  const iso = () => new Date(clock()).toISOString();
  const nextId = () => `d${clock().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const record = (row) => {
    try {
      store.appendLedger(row);
    } catch {
      /* the ledger is a record, never a blocker */
    }
  };

  /**
   * One stored row as a caller sees it. `expired` is COMPUTED on read, never
   * written: the requirement is that an old proposal is reported as expired
   * rather than silently deleted, and a status field would have to be migrated
   * by whatever wakes up next.
   */
  const view = (item) => {
    const at = Date.parse(item.createdAt || '');
    const ageDays = Number.isFinite(at) ? Math.max(0, (clock() - at) / 86_400_000) : 0;
    return {
      ...item,
      ageDays: Math.round(ageDays * 100) / 100,
      expired: item.status === 'pending' && ageDays > expiryDays,
      expiryDays,
    };
  };

  const refuse = (reason, message, extra = {}) => ({ ok: false, reason, message, ...extra });

  const list = ({ status = '' } = {}) => {
    const rows = store.loadProposals().map(view);
    return status ? rows.filter((row) => row.status === status) : rows;
  };
  const get = (id) => {
    const row = store.loadProposals().find((item) => item.id === String(id || ''));
    return row ? view(row) : null;
  };
  const counts = () => {
    const rows = list();
    return {
      pending: rows.filter((row) => row.status === 'pending' && !row.expired).length,
      expired: rows.filter((row) => row.expired).length,
      applied: rows.filter((row) => row.status === 'applied').length,
      rejected: rows.filter((row) => row.status === 'rejected').length,
      stale: rows.filter((row) => row.status === 'stale').length,
      total: rows.length,
    };
  };

  /**
   * File a proposal. Returns `{ ok: true, id, proposal }`, or a refusal object
   * whose `reason` is a stable code. The refusal for an unadopted skill carries
   * `candidate: true` and the skill's name, which is all the recap needs.
   */
  const add = ({ name, diff, rationale = '', evidence = [], baseHash = '' } = {}) => {
    const skill = String(name || '').trim();
    if (!isLegalName(skill)) return refuse('bad-name', nameRefusal(skill));
    if (!managed) {
      return refuse('no-sidecar', '没有接上 managed（采纳状态是提案的前提）：不能为任何技能提提案（no sidecar: adoption state is what authorizes a proposal）');
    }
    if (!managed.isProtected(skill) && !managed.isAdopted(skill)) return unadoptedRefusal(skill);
    const parsed = parseUnifiedDiff(diff);
    if (!parsed.ok) {
      return refuse('invalid-diff', `提案的补丁无法解析（${parsed.reason}）：不是可应用的统一 diff（the diff is not a usable unified diff）`, { name: skill, detail: parsed });
    }
    // The `---`/`+++` lines are what the approver reads; a patch labelled for a
    // different skill is misleading even when it applies. Checked HERE, at
    // filing, because the misleading label is what the human sees in the panel;
    // the apply path checks it again.
    const targetProblem = diffTargetProblem(diff, skill);
    if (targetProblem) {
      return refuse(
        'target-mismatch',
        `提案的补丁头写的是别的技能（${targetProblem.label}），与 ${skill} 不符（the diff's ---/+++ label names ${targetProblem.dir}, not ${skill}）`,
        { name: skill, diffTarget: targetProblem },
      );
    }
    const base = String(baseHash || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(base)) {
      return refuse('bad-base-hash', `提案缺少有效的基线哈希（sha256）：没有它就无法判断文件是否被改过（a sha256 base hash is required）`, { name: skill });
    }
    const screened = screenStatement(String(rationale || ''), { maxChars: 600 });
    const source = String(diff).replace(/\r\n?/g, '\n');
    const sessions = [...new Set([].concat(evidence ?? [])
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
      .map((item) => screenStatement(item, { maxChars: 200 }).text))].slice(0, 10);

    // Idempotence: the same patch against the same base for the same skill is
    // the same proposal. Filing it twice would spend one of ten queue slots on
    // a duplicate and make the count misleading.
    const existing = store.loadProposals().find(
      (item) => item.status === 'pending' && item.name === skill && item.baseHash === base && String(item.diff) === source,
    );
    if (existing) return { ok: true, id: existing.id, duplicate: true, proposal: view(existing) };

    const row = {
      id: nextId(),
      // Monotonic sequence, assigned under the lock below. `createdAt` is a
      // millisecond timestamp and ids carry a random suffix, so "oldest" used to
      // be decided by a value that can tie; the sequence cannot.
      seq: 0,
      name: skill,
      diff: source,
      rationale: screened.text,
      evidence: sessions,
      baseHash: base,
      createdAt: iso(),
      status: 'pending',
      source: 'learn',
    };
    const dropped = [];
    store.updateProposals((items) => {
      row.seq = items.reduce((max, item) => Math.max(max, Number(item.seq) || 0), 0) + 1;
      items.push(row);
      // The cap runs AFTER the push and drops the OLDEST unconfirmed entry, so
      // the one the owner was just told about is the one that survives. Applied
      // and rejected rows are history, never candidates for the cap — dropping
      // an approved proposal would delete the record of a write that happened.
      const pending = items
        .filter((item) => item.status === 'pending')
        .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0) || String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
      const overflow = pending.length - queueCap;
      if (overflow <= 0) return items;
      const victims = new Set(pending.slice(0, overflow).map((item) => item.id));
      for (const item of items) if (victims.has(item.id)) dropped.push({ id: item.id, name: item.name });
      return items.filter((item) => !victims.has(item.id));
    });
    for (const item of dropped) {
      record({
        action: 'proposal.drop',
        proposalId: item.id,
        skill: item.name,
        reason: `未确认的提案超过 ${queueCap} 条，丢弃最旧的一条（unconfirmed queue full: the oldest was dropped, never an approved one）`,
      });
    }
    record({ action: 'proposal.add', proposalId: row.id, skill, rationale: row.rationale, baseHash: row.baseHash, hunks: parsed.hunks.length });
    return { ok: true, id: row.id, proposal: view(row), dropped: dropped.length };
  };

  /** Reject a proposal. Applied ones are refused; rejecting twice is a no-op. */
  const reject = (id, { reason = '' } = {}) => {
    const key = String(id || '');
    let result = null;
    store.updateProposals((items) => {
      const item = items.find((entry) => entry.id === key);
      if (!item) {
        result = refuse('not-found', `没有这条提案：${key}（no such proposal）`);
        return items;
      }
      if (item.status === 'applied') {
        result = refuse('already-applied', `提案 ${key} 已经应用过，不能拒绝（an applied proposal is a record of a write, not a candidate）`);
        return items;
      }
      if (item.status === 'rejected') {
        result = { ok: true, id: key, alreadyRejected: true, proposal: view(item) };
        return items;
      }
      item.status = 'rejected';
      item.rejectedAt = iso();
      item.rejectReason = screenStatement(String(reason || ''), { maxChars: 400 }).text;
      result = { ok: true, id: key, proposal: view(item) };
      return items;
    });
    if (result && result.ok && !result.alreadyRejected) {
      record({ action: 'proposal.reject', proposalId: key, skill: result.proposal.name, reason: result.proposal.rejectReason || '' });
    }
    return result || refuse('not-found', `没有这条提案：${key}（no such proposal）`);
  };

  /** Called by `skills.applyProposal` once the patched file passed the linter. */
  const markApplied = (id, { hash = '', backup = '', path = '' } = {}) => {
    const key = String(id || '');
    let result = null;
    store.updateProposals((items) => {
      const item = items.find((entry) => entry.id === key);
      if (!item) {
        result = refuse('not-found', `没有这条提案：${key}（no such proposal）`);
        return items;
      }
      if (item.status === 'applied') {
        result = { ok: true, id: key, alreadyApplied: true, proposal: view(item) };
        return items;
      }
      item.status = 'applied';
      item.appliedAt = iso();
      item.appliedHash = String(hash || '');
      item.appliedPath = String(path || '');
      item.backup = String(backup || '');
      result = { ok: true, id: key, proposal: view(item) };
      return items;
    });
    return result || refuse('not-found', `没有这条提案：${key}（no such proposal）`);
  };

  /**
   * Mark a proposal stale because its base file changed. Called by the apply
   * path BEFORE it refuses, so the panel shows the proposal as dead instead of
   * offering an Apply button that can only fail.
   */
  const markStale = (id, { hash = '' } = {}) => {
    const key = String(id || '');
    let result = null;
    store.updateProposals((items) => {
      const item = items.find((entry) => entry.id === key);
      if (!item) {
        result = refuse('not-found', `没有这条提案：${key}（no such proposal）`);
        return items;
      }
      if (item.status === 'applied') {
        result = refuse('already-applied', `提案 ${key} 已经应用过（already applied）`);
        return items;
      }
      item.status = 'stale';
      item.staleAt = iso();
      item.staleHash = String(hash || '');
      result = { ok: true, id: key, proposal: view(item) };
      return items;
    });
    return result || refuse('not-found', `没有这条提案：${key}（no such proposal）`);
  };

  return { add, list, get, reject, markApplied, markStale, counts, limits: { queueCap, queueExpiryDays: expiryDays } };
}
