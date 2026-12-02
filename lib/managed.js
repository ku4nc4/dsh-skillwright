/**
 * Ownership and usage telemetry — kept OUT of SKILL.md.
 *
 * The previous version stamped `managed-by: '@dsh/learn'` into the user-visible
 * frontmatter of every learned skill. That is a design error with three
 * consequences, all real:
 *   - it puts plugin bookkeeping into a file the user authors and reads;
 *   - a hand edit silently drops it (the skill becomes "external" and the
 *     curator stops maintaining it);
 *   - it is trivially forgeable, so it can never be the authority for a
 *     destructive operation.
 *
 * So ownership lives in a sidecar next to the plugin's own state, and SKILL.md
 * keeps only human-meaningful provenance (which session a rule came from).
 * Same discipline as keeping telemetry out of a user-authored file: the guard
 * reads state the user never has to see or maintain.
 *
 * The fork adds a SECOND axis to the same sidecar: adoption. Ownership answers
 * "did this plugin write the file"; adoption answers "may this loop propose
 * changes to it at all". The fork's whole safety story is that the second
 * question is answered only by the owner of the library — never inferred from
 * the first, never from a skill being claimed, and never from a record merely
 * existing. `createdBy` answers a third question — "may this skill one day be
 * archived" — and defaults to `null` for every pre-fork record, because a
 * record proves bookkeeping, not authorship.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

import { DEFAULT_SKILL_NAME } from './skillfile.js';
import { UMBRELLAS } from './review.js';

export const OWNER = 'dsh-learn';

/**
 * The plugin shipped under this name before it was published. Records written
 * back then name the old owner, and a rename must never orphan a skill the
 * plugin really did create — ownership is the authority for destructive
 * operations, so losing it would leave the skill permanently unmaintainable.
 */
export const LEGACY_OWNERS = ['@dsh/learn'];

export function isOurOwner(value) {
  const owner = String(value || '');
  return owner === OWNER || LEGACY_OWNERS.includes(owner);
}

/**
 * Umbrella skills this plugin owns by construction: never archivable.
 *
 * DERIVED, not written out. This list used to be a hand-copied array of four names, and
 * when `agent-engineering` became the fourth umbrella the array was not updated — so the
 * new umbrella was archivable after 30 idle days, deletable through
 * `learn_skill_manage delete`, and invisible to the by-construction ownership test in
 * `migrateOwnSkills`. Nothing failed loudly; the protection was simply absent for the one
 * skill the plugin had just invented. A second copy of a list is a second truth, and this
 * plugin spends its whole life catching those.
 *
 * `UMBRELLAS` is the one source; `DEFAULT_SKILL_NAME` is the other member. Both modules
 * are leaves in the import graph (`review.js` does not import this file), so there is no
 * cycle.
 */
export const BUILTIN_PROTECTED = Object.freeze([DEFAULT_SKILL_NAME, ...Object.keys(UMBRELLAS)]);

export function createManaged({ store }) {
  const file = join(store.dirs.root, 'managed.json');
  const usageFile = join(store.dirs.root, 'usage.json');
  let cache = null;
  let usageCache = null;

  /**
   * The only shape `createdBy` may take.
   *
   * Anything else — a missing key on a pre-fork record, a hand-edited string, a
   * future value — collapses to `null`, which is the fail-closed direction:
   * `null` means "this loop may not archive it". A reader that guessed would
   * eventually guess in favour of deleting a skill the plugin did not write.
   */
  const normalizeCreatedBy = (value) => (value === 'learn' ? 'learn' : null);

  /**
   * Keys a plain object cannot hold as its own properties.
   *
   * `data.skills[name] = record` with `name === '__proto__'` assigns the
   * prototype instead of adding an entry: the call returned success while
   * persisting nothing. Skill names reach this module from tool arguments and,
   * from Task 8 on, from the sidebar's remote face — an untrusted string —
   * so the guard belongs at the writer, not at one caller. Every legal skill
   * name is kebab-case and can never be one of these.
   */
  const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const isRecordKey = (key) => key.length > 0 && !UNSAFE_RECORD_KEYS.has(key);

  /**
   * Adopted means: the record says `adopted === true` AND carries the
   * `adoptedAt` that `setAdopted` wrote. Both are required because a pre-fork
   * record can already say `adopted: true` — v0.1.0's migration used that flag
   * as an ownership proof (“we proved this old file is ours”), not as the
   * owner's consent. Requiring the timestamp degrades every such record to
   * “unadopted”, the safe reading, and keeps the one meaning of the flag: it
   * came from an explicit action by the owner of the library.
   *
   * Returns the stamp, or `null` when the record is not adopted. One predicate
   * for `claim`, `isAdopted`, `allAdopted` and `setAdopted`, so no reader can
   * drift to a looser test than another.
   */
  const adoptionStamp = (record) => {
    if (!record || typeof record !== 'object') return null;
    const stamped = typeof record.adoptedAt === 'string' && record.adoptedAt.length > 0;
    return record.adopted === true && stamped ? record.adoptedAt : null;
  };

  /**
   * Auto-learn means: adopted AND a dated auto-learn stamp.
   *
   * Strictly stronger than adoption, on purpose. Adoption says "the loop may
   * PROPOSE changes to this skill"; auto-learn says "it may APPLY them without
   * asking". Folding the two into one flag would mean that granting the safe one
   * silently granted the dangerous one, so the dangerous one gets its own
   * explicit toggle, its own timestamp, and its own predicate.
   *
   * The adoption requirement is not decoration: auto-learn on a skill the owner
   * never adopted would let the loop write to a file it was only ever allowed to
   * read, which is the permission widening this fork exists to prevent.
   */
  const autoLearnStamp = (record) => {
    if (!adoptionStamp(record)) return null;
    const stamped = typeof record.autoLearnAt === 'string' && record.autoLearnAt.length > 0;
    return record.autoLearn === true && stamped ? record.autoLearnAt : null;
  };

  const load = () => {
    if (cache) return cache;
    const raw = store.readJson(file, {});
    const skills = raw && typeof raw.skills === 'object' && raw.skills ? raw.skills : {};
    cache = { version: 1, owner: OWNER, skills };
    return cache;
  };

  const save = () => {
    if (!cache) return;
    store.writeAtomic(file, `${JSON.stringify(cache, null, 2)}\n`);
  };

  /**
   * Record ownership. Called on every write path, so a skill created by this
   * plugin is always attributable even if the process dies mid-turn.
   */
  const claim = (name, facts = {}) => {
    const key = String(name || '');
    if (!isRecordKey(key)) return null;
    const data = load();
    const prev = data.skills[key] || {};
    // Adoption is PRESERVED here, never granted. This function runs on every
    // write path and at boot. `facts.adopted` is deliberately ignored: the old
    // migration used it to mean “we proved this old file is ours”, which is an
    // ownership proof (`owner`) and not the owner's consent. Honouring it would
    // let the loop widen its own permissions, a spec non-goal, so only
    // `setAdopted` — an explicit action by the owner of the library — writes it.
    const adoptedAt = adoptionStamp(prev);
    data.skills[key] = {
      // Ownership is TAKEN, never assumed. A record that already says nobody
      // owns this file (`owner: null`, written by `setAdopted` for a skill the
      // plugin did not create) must survive every bookkeeping write: `claim()`
      // runs after a rule write or an applied proposal too, and capturing an
      // adopted original here would make it destroyable — the exact widening
      // this fork exists to prevent. The only legitimate takers pass
      // `owner: true`: `learn_skill_manage`'s explicit adopt-and-overwrite, and
      // `review.claimExisting`'s proof of authorship.
      owner: facts.owner === true ? OWNER : prev.owner === null ? null : OWNER,
      created: prev.created || facts.created || new Date().toISOString(),
      updated: new Date().toISOString(),
      adopted: adoptedAt !== null,
      adoptedAt,
      // Only the caller may say the loop created a skill. A record that exists —
      // even one this plugin wrote — is not evidence that the loop created it:
      // pre-fork records were imported, adopted, or migrated, and none of those
      // is authorship. `null` is the safe default and the archivable gate.
      createdBy: normalizeCreatedBy(facts.createdBy !== undefined ? facts.createdBy : prev.createdBy),
      ...(facts.source ? { source: facts.source } : prev.source ? { source: prev.source } : {}),
      // Every field falls back to what was already recorded: re-claiming a skill
      // must never quietly erase what the previous claim knew about it.
      ...(facts.kind ? { kind: facts.kind } : prev.kind ? { kind: prev.kind } : {}),
      ...(facts.rules !== undefined ? { rules: facts.rules } : prev.rules !== undefined ? { rules: prev.rules } : {}),
      ...(facts.file ? { file: facts.file } : {}),
      ...(facts.legacyPath ? { legacyPath: facts.legacyPath } : prev.legacyPath ? { legacyPath: prev.legacyPath } : {}),
    };
    save();
    return data.skills[key];
  };

  const release = (name) => {
    const data = load();
    if (!data.skills[name]) return false;
    delete data.skills[name];
    save();
    return true;
  };

  const isManaged = (name) => {
    const record = load().skills[String(name || '')];
    if (!record) return false;
    // A record is bookkeeping, not proof of authorship. Since adoption creates
    // records for skills the plugin did NOT write, "the key exists" can no
    // longer mean "ours": only an owner field naming this plugin (or a legacy
    // name) does. Without this, adopting a hand-written skill would silently
    // make it archivable by the curator — the exact permission the fork exists
    // to withhold.
    return isOurOwner(record.owner);
  };
  const facts = (name) => load().skills[String(name || '')] || null;
  const names = () => Object.keys(load().skills);
  const list = () => ({ ...load().skills });

  const isProtected = (name) => BUILTIN_PROTECTED.includes(String(name || ''));

  // --------------------------------------------------------------- adoption
  const adoptedRecord = (name) => {
    const record = load().skills[String(name || '')];
    return adoptionStamp(record) !== null ? record : null;
  };

  const isAdopted = (name) => adoptedRecord(name) !== null;

  /** `'learn'` only when a caller stated it; everything else is `null`. */
  const createdBy = (name) => {
    const record = load().skills[String(name || '')];
    if (!record || typeof record !== 'object') return null;
    return normalizeCreatedBy(record.createdBy);
  };

  /** Every skill the loop may propose to. Sorted so the panel and tests agree. */
  const allAdopted = () => Object.keys(load().skills).filter((name) => adoptedRecord(name) !== null).sort();

  /**
   * Grant or withdraw consent for one skill.
   *
   * Takes the same lock every other read-modify-write of a JSON state file takes
   * (`store.withLock`), then re-reads: two sessions in one profile may toggle
   * adoption at the same time, and the in-process cache would otherwise write
   * one session's whole view over the other's change. The write itself is
   * `writeAtomic` via `save()`, so a crash mid-toggle can never leave a torn
   * `managed.json`.
   *
   * A skill with no record gets one with `owner: null`. That is deliberate: the
   * owner of the library may adopt a skill this plugin did not write, and the
   * record must say so instead of lending it the plugin's name — `owner` stays
   * null, so `isManaged` stays false and the skill stays undestroyable.
   *
   * Returns the stored state, which is what the panel echoes back.
   */
  const setAdopted = (name, adopted) => {
    const key = String(name || '');
    if (!isRecordKey(key)) return false;
    // The plugin's own built-in skills are not subject to adoption: the loop
    // writes them through its own funnel, and `canDestroy` already refuses them
    // whatever any record says. Refusing here keeps the panel from offering a
    // toggle that could never mean anything.
    if (isProtected(key)) return false;
    const wanted = adopted === true;
    return store.withLock(() => {
      cache = null; // re-read under the lock: another session may have written
      const data = load();
      const prev = data.skills[key] && typeof data.skills[key] === 'object' ? data.skills[key] : null;
      const record = { ...(prev || {}) };
      if (record.owner === undefined) record.owner = null;
      const previousStamp = adoptionStamp(prev);
      record.adopted = wanted;
      // First adoption stamps the time; re-adopting keeps the original stamp
      // (consent did not lapse); withdrawing clears it, so a later adoption is
      // a new, dated decision rather than a resurrected old one.
      record.adoptedAt = wanted ? previousStamp || new Date().toISOString() : null;
      // Withdrawing adoption withdraws auto-learn with it: the wider permission
      // cannot outlive the narrower one it extends.
      if (!wanted) {
        record.autoLearn = false;
        record.autoLearnAt = null;
      }
      data.skills[key] = record;
      save();
      return wanted;
    });
  };

  /**
   * Grant or withdraw auto-learn for one skill. Returns the STORED value.
   *
   * Refused outright for a skill that is not adopted: auto-learn is a widening of
   * adoption, so it cannot exist without it. The refusal returns `false` rather
   * than throwing because the panel reads the stored value back and compares,
   * and a throw there would reach the browser as a carrier failure.
   */
  const setAutoLearn = (name, enabled) => {
    const key = String(name || '');
    if (!isRecordKey(key)) return false;
    if (isProtected(key)) return false;
    const wanted = enabled === true;
    return store.withLock(() => {
      cache = null;
      const data = load();
      const prev = data.skills[key] && typeof data.skills[key] === 'object' ? data.skills[key] : null;
      // Not adopted ⇒ nothing to widen. Checked under the lock, against the
      // record as it is now, not as the caller last saw it.
      if (wanted && !adoptionStamp(prev)) return false;
      const record = { ...(prev || {}) };
      if (record.owner === undefined) record.owner = null;
      const previousStamp = autoLearnStamp(prev);
      record.autoLearn = wanted;
      record.autoLearnAt = wanted ? previousStamp || new Date().toISOString() : null;
      data.skills[key] = record;
      save();
      return wanted;
    });
  };

  /** Is auto-learn granted for this skill? Always false for an unadopted one. */
  const isAutoLearn = (name) => autoLearnStamp(load().skills[String(name || '')]) !== null;

  /** The skills the loop may write without asking. */
  const allAutoLearn = () => Object.keys(load().skills).filter((name) => isAutoLearn(name)).sort();

  /**
   * Withdrawing adoption must withdraw auto-learn with it.
   *
   * Two permissions that could disagree — adopted false, auto-learn true — would
   * be a bug waiting to be found by whoever reads the sidecar next. `setAdopted`
   * clears it in the same lock, so the invariant holds by construction rather
   * than by every caller remembering.
   */
  /**
   * The single authorization decision for every destructive path. Returning a
   * reason (not a boolean) is deliberate: the tool reports it verbatim, so a
   * refusal explains itself instead of looking like a bug.
   */
  const canDestroy = (name, { adopt = false } = {}) => {
    const key = String(name || '');
    if (!key) return { ok: false, reason: '需要 name' };
    if (isProtected(key)) {
      return { ok: false, reason: `${key} 是插件自身的常驻技能（受保护名单），自动流程与工具都不能归档它` };
    }
    const record = load().skills[key];
    if (record && !isOurOwner(record.owner)) {
      // The fork writes adoption records for skills this plugin did not create
      // (`owner: null`) so the owner of the library can consent to proposals.
      // Such a record is not a claim of authorship and must not become one, so
      // it is refused here in the same terms as a foreign owner.
      const unattributed = record.owner === undefined || record.owner === null;
      // A record that carries adoption bookkeeping and NO ownership claim is
      // not a claim on the file. The documented escape hatch — an explicit
      // `adopt=true` by the owner, recorded in the ledger — must keep working
      // for it, or adopting a skill would permanently remove the only way to
      // archive it and withdrawing would leave a record nobody can clear (only
      // `release()`, after a successful archive, removes one).
      if (unattributed && adopt) return { ok: true, name: key, record, adopted: true };
      return {
        ok: false,
        reason: unattributed
          ? `${key} 的记录只记着采纳状态，没有本插件的归属：采纳不等于归属，不能自动归档。确实要归档请显式 adopt=true，账本留痕（the record holds adoption state only, not ownership: pass adopt=true to archive it deliberately, and the ledger will record it）`
          : `${key} 的记录写着别人（${record.owner}）的名字，不是本插件创建的，不能归档`,
        foreignOwner: unattributed ? null : String(record.owner),
      };
    }
    if (record) return { ok: true, name: key, record };
    if (adopt) return { ok: true, name: key, record: null, adopted: true };
    return {
      ok: false,
      reason: `${key} 不在本插件管理清单里（managed.json）。技能根是多个来源共享的，只有本插件自己创建的技能才能被自动流程归档；确实要归档请显式 adopt=true，它会在账本留痕`,
    };
  };

  // ------------------------------------------------------------------ usage
  const loadUsage = () => {
    if (usageCache) return usageCache;
    const raw = store.readJson(usageFile, {});
    usageCache = raw && typeof raw.skills === 'object' && raw.skills ? raw : { version: 1, skills: {} };
    return usageCache;
  };

  const saveUsage = () => {
    if (!usageCache) return;
    store.writeAtomic(usageFile, `${JSON.stringify(usageCache, null, 2)}\n`);
  };

  /** Count a real load of a skill. The honest replacement for guessing. */
  const recordUse = (name, { session = '', at = new Date().toISOString() } = {}) => {
    const key = String(name || '');
    if (!key) return null;
    const data = loadUsage();
    const prev = data.skills[key] || { loads: 0, sessions: [], firstAt: at };
    const rec = {
      loads: (prev.loads || 0) + 1,
      firstAt: prev.firstAt || at,
      lastAt: at,
      sessions: [...new Set([...(prev.sessions || []), session].filter(Boolean))].slice(-20),
    };
    data.skills[key] = rec;
    saveUsage();
    return rec;
  };

  const usageOf = (name) => loadUsage().skills[String(name || '')] || { loads: 0, sessions: [] };
  const usageAll = () => ({ ...loadUsage().skills });

  return {
    file,
    usageFile,
    OWNER,
    LEGACY_OWNERS,
    isOurOwner,
    claim,
    release,
    isManaged,
    facts,
    names,
    list,
    isProtected,
    canDestroy,
    BUILTIN_PROTECTED,
    isAdopted,
    setAdopted,
    createdBy,
    allAdopted,
    setAutoLearn,
    isAutoLearn,
    allAutoLearn,
    recordUse,
    usageOf,
    usageAll,
    /** Test seam: drop caches so a fresh read sees another process's write. */
    invalidate() {
      cache = null;
      usageCache = null;
    },
  };
}
