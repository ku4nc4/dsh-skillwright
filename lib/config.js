/**
 * Configuration.
 *
 * Every option here has a reader. The previous version shipped five keys
 * (`review.promoteScore`, `review.cooldownMs`, `generate.requireGates`,
 * `generate.namePrefix`, `generate.updateOwnOnly`) that existed only in
 * `DEFAULTS` and `normalizeConfig` — two references each, zero readers. A knob
 * that does nothing is worse than a missing knob: it makes the config file a
 * description of the system that is not true. If a key is added here, wire it
 * or delete it.
 */

import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';

/** Resolve the DSH home the same way the host does. */
export function resolveDshHome(config = {}) {
  const explicit = config.dshHome || config.dsh_home || process.env.DSH_HOME;
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  return join(homedir(), '.dsh');
}

/**
 * Where skills are written: the HOST's own skill root.
 *
 * The host's filesystem provider scans exactly one level below a root
 * (`isPotentialSkillPath` rejects `segments.length > 2`), so a created skill
 * must live at `<DSH_HOME>/skills/<name>/SKILL.md` — depth 1. The upstream
 * `learned/` subfolder was a second root that needed this plugin's own provider
 * (`lib/provider.js`, rank 330) to be visible at all; the fork removes that
 * indirection and writes straight into the library the host already scans.
 *
 * `legacySkillsRoot` keeps the same value so `createSkills` has no second root
 * to reconcile. Setting `skillsRoot` to a DIFFERENT directory restores the
 * two-root mode (provider + probe + migration), which is why that machinery is
 * still in the tree and still tested.
 */
export const SKILLS_SUBPATH = 'skills';

export const DEFAULTS = Object.freeze({
  skillsRoot: SKILLS_SUBPATH,
  legacySkillsRoot: 'skills',
  dataDir: join('learn', 'data'),
  capture: {
    maxSessions: 8,
    maxItemsPerSession: 120,
    maxItemChars: 400,
    /**
     * Tool names whose results are never observed. Empty by default: a tool
     * result only reaches the window when it classifies as a failure/success
     * signal AND carries a concrete handle, so a blanket deny-list would hide
     * real recoveries. Set it to quiet a chatty read-only tool.
     */
    ignoreTools: [],
    /**
     * Whether a *successful* call with no failure signal is still recorded as a
     * technique. Off by default: "the command worked" is not a lesson, and
     * turning it on floods the window with routine calls.
     */
    recordSuccesses: false,
  },
  /**
   * Which language a generated body is written in.
   *
   * `'auto'` follows the evidence (the observations that produced the lesson,
   * or the existing body of the skill being edited) via `outputLanguage` /
   * `detectLanguage`; pinning `'zh'` or `'en'` overrides the evidence. There is
   * deliberately no `'und'` value: `und` is what detection may RETURN when it
   * cannot tell, not a thing a user can ask for.
   */
  language: {
    fallback: 'auto',
  },
  review: {
    /** Minimum observation weight the automatic path will even look at. */
    minWeight: 2,
    /** Proposals filed per review pass. */
    maxProposals: 8,
    /** Review a session once this many observations have accumulated. */
    triggerObservations: 3,
    /** Advisory rule count per umbrella; crossed it is reported, never enforced. */
    ruleBudget: 24,
    /** Hard ceiling on an umbrella's body in characters; the write is refused at it. */
    ruleBudgetChars: 9000,
    /** Token similarity above which a statement reinforces an existing rule. */
    similarity: 0.6,
    /** Unconfirmed proposals the queue holds before it drops its oldest. */
    queueCap: 10,
    /** Days an `auto-*` candidate seen exactly once stays worth a reminder. */
    queueExpiryDays: 7,
  },
  retrospect: {
    /** Off by default: this pass costs a (cached) model call, so it is opt-in. */
    enabled: false,
    /**
     * TOOL ITERATIONS between reviews — the same unit Hermes gates on, and the
     * reason it is not "every turn": a short chat turn does nothing, and a long
     * working turn is where the lessons actually are.
     *
     * An iteration is one tool round, not one user turn; the counter resets when
     * a review runs or when `learn_skill_manage` is used. `0` disables the
     * automatic pass without disabling the tool.
     */
    everyIterations: 10,
    /**
     * Model used for the review. `'session'` (default) uses the session's own
     * resolved provider/model, which is the only choice that is transparent about
     * what the review costs. Any `provider/model` string overrides it — e.g. a
     * cheap reviewer — and the override is recorded in the ledger so the spend is
     * never anonymous.
     */
    model: 'session',
    /** Proposals one run may file. */
    maxProposals: 3,
    /** Skills the review is told were loaded this session. A hint for the model, not a filter. */
    maxSkills: 8,
    /** Retrospective records kept on disk for the panel and `learn action=status`. */
    keepRuns: 20,
  },
  /**
   * The two per-skill switches, as defaults. Both are OFF: this fork is
   * propose-only until the owner says otherwise, per skill.
   *
   * - `adopt`      — may the loop file proposals against this skill at all.
   * - `autoLearn`  — may it apply them without asking. This is the dangerous
   *                  one, and it is deliberately separate from `adopt` so
   *                  granting "yes, suggest changes" never implies "yes, write
   *                  them".
   */
  consent: {
    autoLearnEnabled: false,
  },
  curator: {
    /** Days of no writes before a skill is reported stale (not touched). */
    staleAfterDays: 14,
    /**
     * Days of no writes before a skill this loop CREATED is archived.
     *
     * Not a general licence: the code gates the move on `createdBy === 'learn'`,
     * so an original — however old, however many records mention it — is at
     * most reported stale. There is deliberately no `archiveAdopted`-style key
     * here: a knob that widened the move to skills the loop did not author is
     * the one setting this fork exists to make impossible, and a config file is
     * a place to ask for permissions as much as a place to tune them.
     */
    archiveAfterDays: 30,
    /** Hours of user inactivity required before the automatic pass runs. */
    minIdleHours: 2,
    /** Minimum hours between automatic passes. */
    intervalHours: 24,
    /** Extra pinned names, on top of the persistence in state.json. */
    pinned: [],
  },
});

/**
 * The same table again, typed — the ONLY other copy of it, and the one a test
 * holds against `normalizeConfig`.
 *
 * This exists so the plugin can hand the host a real schemastery `Config` (see
 * `loadConfigSchema` in index.js) without making schemastery a hard dependency:
 * the descriptor is plain data, so the selftest can prove it covers exactly the
 * leaves `normalizeConfig` produces WITHOUT the schema library being installed
 * at all. `loadConfigSchema` walks this object and calls the matching
 * `Schema.<type>()`; it does not carry its own list of keys.
 *
 * `default` is documentation here, not the live default — `DEFAULTS` above is
 * the live one, and the `config — every knob has a reader` section asserts this
 * table and `normalizeConfig({})` agree key for key. If they ever disagree, one
 * of them is lying to somebody.
 */
export const CONFIG_SHAPE = Object.freeze({
  enabled: { type: 'boolean' },
  dshHome: { type: 'string' },
  skillsRoot: { type: 'string' },
  legacySkillsRoot: { type: 'string' },
  dataDir: { type: 'string' },
  capture: {
    maxSessions: { type: 'number' },
    maxItemsPerSession: { type: 'number' },
    maxItemChars: { type: 'number' },
    ignoreTools: { type: 'string[]' },
    recordSuccesses: { type: 'boolean' },
  },
  language: {
    fallback: { type: 'string' },
  },
  retrospect: {
    enabled: { type: 'boolean' },
    everyIterations: { type: 'number' },
    model: { type: 'string' },
    maxProposals: { type: 'number' },
    maxSkills: { type: 'number' },
    keepRuns: { type: 'number' },
  },
  consent: {
    autoLearnEnabled: { type: 'boolean' },
  },
  review: {
    minWeight: { type: 'number' },
    maxProposals: { type: 'number' },
    triggerObservations: { type: 'number' },
    ruleBudget: { type: 'number' },
    ruleBudgetChars: { type: 'number' },
    similarity: { type: 'number' },
    queueCap: { type: 'number' },
    queueExpiryDays: { type: 'number' },
  },
  curator: {
    staleAfterDays: { type: 'number' },
    archiveAfterDays: { type: 'number' },
    minIdleHours: { type: 'number' },
    intervalHours: { type: 'number' },
    pinned: { type: 'string[]' },
  },
});

const num = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
const str = (value, fallback) => (typeof value === 'string' && value.trim() ? value.trim() : fallback);
const list = (value, fallback) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()) : fallback);

/**
 * The values `language.fallback` may hold.
 *
 * `und` is absent on purpose: detection RETURNS `und` when it cannot tell, but a
 * user cannot ASK for it — "write this body in an undetermined language" is not
 * a request anyone makes, and allowing it would turn the honest answer into a
 * configuration mistake. Keep this next to `DEFAULTS.language`; the selftest
 * asserts the default is in it.
 */
export const LANGUAGE_FALLBACKS = new Set(['auto', 'zh', 'en']);

/** Merge user config over defaults, dropping nothing and inventing nothing. */
export function normalizeConfig(raw = {}) {
  const config = raw && typeof raw === 'object' ? raw : {};
  const dshHome = resolveDshHome(config);
  const skillsRootRaw = str(config.skillsRoot, DEFAULTS.skillsRoot);
  const legacyRaw = str(config.legacySkillsRoot, DEFAULTS.legacySkillsRoot);
  const dataDirRaw = str(config.dataDir, DEFAULTS.dataDir);
  const capture = config.capture && typeof config.capture === 'object' ? config.capture : {};
  const language = config.language && typeof config.language === 'object' ? config.language : {};
  const review = config.review && typeof config.review === 'object' ? config.review : {};
  const curator = config.curator && typeof config.curator === 'object' ? config.curator : {};
  const retrospect = config.retrospect && typeof config.retrospect === 'object' ? config.retrospect : {};
  const consent = config.consent && typeof config.consent === 'object' ? config.consent : {};

  return {
    dshHome,
    skillsRoot: isAbsolute(skillsRootRaw) ? skillsRootRaw : join(dshHome, skillsRootRaw),
    legacySkillsRoot: isAbsolute(legacyRaw) ? legacyRaw : join(dshHome, legacyRaw),
    dataDir: isAbsolute(dataDirRaw) ? dataDirRaw : join(dshHome, dataDirRaw),
    enabled: bool(config.enabled, true),
    capture: {
      maxSessions: Math.max(1, num(capture.maxSessions, DEFAULTS.capture.maxSessions)),
      maxItemsPerSession: Math.max(10, num(capture.maxItemsPerSession, DEFAULTS.capture.maxItemsPerSession)),
      maxItemChars: Math.max(80, num(capture.maxItemChars, DEFAULTS.capture.maxItemChars)),
      ignoreTools: list(capture.ignoreTools, DEFAULTS.capture.ignoreTools).map((tool) => tool.toLowerCase()),
      recordSuccesses: bool(capture.recordSuccesses, DEFAULTS.capture.recordSuccesses),
    },
    language: {
      // Only the two languages a body can be written in, plus `auto`. An unknown
      // value is not an error to throw on — a config file with a typo should
      // still boot — but it must not silently become a claim, so it degrades to
      // the default and detection decides per lesson.
      fallback: LANGUAGE_FALLBACKS.has(String(language.fallback ?? '').toLowerCase())
        ? String(language.fallback).toLowerCase()
        : DEFAULTS.language.fallback,
    },
    review: {
      minWeight: Math.max(1, num(review.minWeight, DEFAULTS.review.minWeight)),
      maxProposals: Math.max(1, num(review.maxProposals, DEFAULTS.review.maxProposals)),
      triggerObservations: Math.max(1, num(review.triggerObservations, DEFAULTS.review.triggerObservations)),
      ruleBudget: Math.max(5, num(review.ruleBudget, DEFAULTS.review.ruleBudget)),
      ruleBudgetChars: Math.max(2000, num(review.ruleBudgetChars, DEFAULTS.review.ruleBudgetChars)),
      similarity: Math.min(0.95, Math.max(0.3, num(review.similarity, DEFAULTS.review.similarity))),
      queueCap: Math.max(3, num(review.queueCap, DEFAULTS.review.queueCap)),
      queueExpiryDays: Math.max(1, num(review.queueExpiryDays, DEFAULTS.review.queueExpiryDays)),
    },
    retrospect: {
      enabled: bool(retrospect.enabled, DEFAULTS.retrospect.enabled),
      // 0 is a real value here (automatic pass off) so the floor is 0, not 1.
      everyIterations: Math.max(0, num(retrospect.everyIterations, DEFAULTS.retrospect.everyIterations)),
      model: str(retrospect.model, DEFAULTS.retrospect.model),
      maxProposals: Math.max(1, num(retrospect.maxProposals, DEFAULTS.retrospect.maxProposals)),
      maxSkills: Math.max(1, num(retrospect.maxSkills, DEFAULTS.retrospect.maxSkills)),
      keepRuns: Math.max(1, num(retrospect.keepRuns, DEFAULTS.retrospect.keepRuns)),
    },
    consent: {
      autoLearnEnabled: bool(consent.autoLearnEnabled, DEFAULTS.consent.autoLearnEnabled),
    },
    curator: {
      staleAfterDays: Math.max(1, num(curator.staleAfterDays, DEFAULTS.curator.staleAfterDays)),
      archiveAfterDays: Math.max(2, num(curator.archiveAfterDays, DEFAULTS.curator.archiveAfterDays)),
      minIdleHours: Math.max(0, num(curator.minIdleHours, DEFAULTS.curator.minIdleHours)),
      intervalHours: Math.max(1, num(curator.intervalHours, DEFAULTS.curator.intervalHours)),
      pinned: list(curator.pinned, DEFAULTS.curator.pinned),
    },
  };
}
