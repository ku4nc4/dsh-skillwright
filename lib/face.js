/**
 * The sidebar panel's host face — the only way the browser half can read or
 * change anything the learning loop knows.
 *
 * WHY THIS FILE IS HAND-WRITTEN
 *
 * A shipped panel talks to its host through Typert Remote: the browser calls
 * `ctx.remote.<namespace>.<method>()`, the host's gateway finds the invocation
 * descriptor for `<namespace>/<method>`, resolves the Cordis service the
 * descriptor names, and calls the method with the decoded arguments
 * (`dsh-api-gateway`: `resolveDescriptor` → `receiverContext.get(descriptor.service)`
 * → `validateBinding` → `method.apply(receiver, args)`). Everything on that path
 * is driven by the DESCRIPTOR, so the descriptor table is a wire contract: get
 * one field wrong and the registry refuses the whole contribution, the gateway
 * cannot dispatch, and the panel silently loses its data source.
 *
 * The shipped packages do not write that table by hand — `dsh-typert-generator`
 * emits `lib/typert.host.js` from TypeScript source, and `dsh-typert-loader`
 * registers the result when a package exports `./typert`. Neither is available
 * here: the generator is not shipped in this installation, this plugin has no
 * runtime dependencies and must keep none (so it cannot import
 * `@deepseek-ai/dsh-typert-protocol/remote-info` from its own tree — the module
 * resolves against the HOST's install, not the plugin's), and the loader demands
 * a strict codec with a registered `typeSymbol` for every parameter and result,
 * which only generated artifacts have.
 *
 * The loader's own module documentation names the supported fallback: "Manual
 * `ctx.typert.register()` remains available for contributions that do not use a
 * `./typert` artifact (hand-written wire schemas, tests, non-loader
 * compositions)." That is the path taken here, and it is why every codec below
 * is a hand-written strict codec that parses as identity (`JSON_CODEC`): the
 * registry validates a strict codec by its `typeSymbol` and `create()` factory,
 * both of which this table supplies without a schema artifact, and the client
 * gateway accepts nothing else (see `JSON_CODEC` for why `src-json` — this
 * table's first spelling — makes the browser half unmountable).
 *
 * WHAT THE FACE OWES THE PANEL
 *
 * 1. Three axes stay three axes. `managed` (this plugin wrote the file),
 *    `adopted` (the owner consented to proposals) and `archivable` (authorship,
 *    `createdBy === 'learn'`) are reported separately. Adoption must never
 *    render as an archive affordance, and the plugin's own ownership record is
 *    not authorship — the curator's scope depends on the difference.
 * 2. A skill with no sidecar row is not an error. Never-recorded means
 *    `owner: null`, `adopted: false`; the panel renders "unadopted", not a crash.
 * 3. `stale` is inert. The list reports no stale queue, because nothing in the
 *    design reacts to one; a stale proposal is visible through its own status.
 * 4. Every mutating call is safe to repeat. A double click fires the same
 *    proposal twice: `setAdopted` is idempotent, `rejectProposal` answers
 *    `alreadyRejected`, and `approveProposal` passes the store's own
 *    `already-applied` / `locked` verdict through instead of inventing one.
 * 5. Nothing throws across the wire. A handler that threw would surface in the
 *    browser as a carrier failure with no explanation; each one catches its
 *    dependency and returns `{ ok: false, reason, message }`.
 */

/** The package face this contribution is registered under. */
export const PANEL_PACKAGE = 'dsh-skillwright';

/** The Cordis service key, the wire namespace, and the endpoint prefix. */
export const PANEL_SERVICE = 'learnPanel';

/**
 * The one codec this face uses: a strict codec that IS JSON.
 *
 * Both halves of the channel are strict-mandatory, and only one of them says so
 * in its documentation:
 *
 * - The HOST registry (`@deepseek-ai/dsh-typert-registry` `validateCodec`)
 *   accepts `{ mode: 'src-json' }` as a codec that needs no type symbol, which
 *   is why this table was originally written that way.
 * - The CLIENT gateway (`@deepseek-ai/dsh-api-gateway` `requireStrictInputs` →
 *   `requireStrictCodec`) refuses anything that is not `mode: 'strict'`, and
 *   throws `client api: generated Remote <endpoint> field "<wire>" has no strict
 *   codec` at `ctx.remote.$mount(...)`. So a `src-json` table registers on the
 *   host and then makes the panel unmountable in the browser — the one failure
 *   mode that looks like success everywhere the host is tested.
 *
 * `{ mode: 'strict' }` with an identity parser satisfies both: the registry's
 * `validateCodec` wants a non-empty `typeSymbol` and a `create()` factory, and
 * the gateway only wants the mode. `parse` is the identity because these
 * payloads are plain JSON already — the host gateway validates them with
 * `assertJsonValue` regardless of the codec, and the client gateway's result
 * path reads `descriptor.result.decode`, which this codec deliberately omits
 * so the wire value is used as-is.
 *
 * Verified in-process against the real registry AND the real client gateway
 * (both 0.2.3-alpha.3): one table, both mounts, all five endpoints dispatched.
 */
const JSON_CODEC = Object.freeze({
  mode: 'strict',
  typeSymbol: 'dsh-skillwright#json',
  create: () => ({ parse: (value) => value }),
});

/**
 * Name keys the sidecar writes as object members, so they must never be these.
 *
 * `managed.js` holds its own list (`UNSAFE_RECORD_KEYS`, not exported) and
 * `setAdopted` refuses them independently — so this copy is a second gate on the
 * safe side of the wire, not the only one: a name one of the two lets through is
 * still refused by the other. Duplication is deliberate here (importing the rule
 * would mean exporting a managed-internal set for one caller), and the test
 * asserts the refusal *and* that nothing reached `managed.json`.
 */
const UNSAFE_NAMES = new Set(['__proto__', 'prototype', 'constructor']);

/**
 * Why a skill name cannot be toggled, or '' when it can.
 *
 * Deliberately NOT `isLegalName`: that is the grammar this plugin uses when it
 * AUTHORS a skill (`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`). The panel toggles skills the
 * user wrote, and the sidecar only needs a non-empty key that is safe as an
 * object member — refusing a legal-on-disk directory name because it has an
 * underscore would make its row untouchable.
 */
function nameProblem(value) {
  if (typeof value !== 'string') return '技能名必须是字符串（the skill name must be a string）';
  const name = value.trim();
  if (name.length === 0) return '需要技能名（a skill name is required）';
  if (name.length > 200) return `技能名太长（${name.length} 字符，超过 200）`;
  if (UNSAFE_NAMES.has(name)) return `${JSON.stringify(name)} 不能写进 sidecar（unsafe record key）`;
  if (/[\u0000-\u001f\u007f]/.test(name)) return '技能名里不能有控制字符（the name contains control characters）';
  return '';
}

/** One ordered business parameter; `wire` defaults to the source name. */
function parameterOf(name, description, { optional = false } = {}) {
  return Object.freeze({
    name,
    wire: name,
    description,
    source: 'json',
    ...(optional ? { acceptsUndefined: true } : {}),
    codec: JSON_CODEC,
  });
}

/**
 * One invocation descriptor, in the exact shape the registry validates.
 *
 * `createTypertRemoteInfo` would derive `id`, `namespace` and `method` from the
 * endpoint key; with no way to import it, the same three derivations are spelled
 * out here — and they must match, because `id` is what the registry de-duplicates
 * on and `namespace`/`method` are how the gateway finds the endpoint.
 */
function endpointOf(method, parameters, description) {
  return Object.freeze({
    id: `${PANEL_PACKAGE}#${PANEL_SERVICE}/${method}`,
    service: PANEL_SERVICE,
    namespace: PANEL_SERVICE,
    method,
    description,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(parameters),
    result: JSON_CODEC,
  });
}

/**
 * The five descriptors, as plain frozen data.
 *
 * Exported because the browser half needs the SAME table to mount its side of
 * the channel (`ctx.remote.$mount({ package, descriptors })`), and a second copy
 * typed into the client bundle is a second contract. This module is the source of
 * truth: `scripts/client-check.mjs` can import it and require the client's copy to
 * be deep-equal, which is the only cheap way to keep the two faces agreeing.
 */
export const PANEL_INVOCATIONS = Object.freeze([
  endpointOf('list', [], 'One row per skill on disk, with the three axes the panel keeps apart: adoption, ownership and authorship.'),
  endpointOf(
    'setAdopted',
    [
      parameterOf('name', 'the skill to toggle.'),
      parameterOf('adopted', 'the wanted consent state; a boolean, not a verb.'),
    ],
    'Grant or withdraw consent for one skill to receive proposals. Idempotent: repeating a toggle reports the resulting state.',
  ),
  endpointOf(
    'setAutoLearn',
    [
      parameterOf('name', 'the skill to toggle.'),
      parameterOf('enabled', 'the wanted auto-learn state; a boolean, not a verb.'),
    ],
    'Grant or withdraw permission for the loop to APPLY its own proposals to one skill without asking. Requires adoption; a skill that is not adopted is refused.',
  ),
  endpointOf('listProposals', [], 'The proposal queue, with the unified diff the panel shows and the target\u2019s consent at read time.'),
  endpointOf(
    'approveProposal',
    [parameterOf('id', 'the proposal id from `listProposals`.')],
    'Apply a proposed diff as a textual patch to its skill. The store re-checks the base hash, consent and the linter; every verdict is passed through.',
  ),
  endpointOf(
    'rejectProposal',
    [
      parameterOf('id', 'the proposal id from `listProposals`.'),
      parameterOf('reason', 'why it was rejected; recorded on the row.', { optional: true }),
    ],
    'Reject a proposal. Repeating the call answers `alreadyRejected`; an applied proposal cannot be rejected.',
  ),
]);

/** The five endpoint methods, in the order the descriptors declare them. */
export const PANEL_METHODS = Object.freeze(PANEL_INVOCATIONS.map((descriptor) => descriptor.method));

/** A refusal every handler can return; `reason` is a stable code the panel keys on. */
function refuse(reason, message, extra = {}) {
  return { ok: false, reason, message, ...extra };
}

/** A dependency that threw is a refusal, never an exception out of the face. */
function failure(where, error) {
  const detail = error && error.message ? error.message : String(error);
  return refuse('failed', `${where} 失败：${detail}（the panel call failed; nothing was written）`);
}

/** True when a module exposes a callable `key`. */
function has(module, key) {
  return Boolean(module && typeof module[key] === 'function');
}

/**
 * Build the panel face over the modules the plugin already wires.
 *
 * @param options - `{ managed, proposals, skills, curator }`; every member is
 *   optional so a partial host returns refusals instead of throwing, and the
 *   same object is what `index.js` passes after activation.
 * @returns `{ package, service, contribution, invocations, endpoints }`.
 */
export function createPanelFace({ managed = null, proposals = null, skills = null, curator = null, ledger = null } = {}) {
  /**
   * Pending proposals per skill, counted once per `list` call.
   *
   * "Pending" is the STORE's word, not a fourth definition: `proposals.list`
   * already filters by `status`, so the badge asks for its pending rows instead
   * of re-deriving `status === 'pending'` here. What the face adds is one
   * policy, not a second predicate — an EXPIRED proposal is no longer work the
   * owner can do (`expired` itself is computed by the store, on read), so it
   * does not earn a badge; `stale`, `applied` and `rejected` never reach this
   * loop because the store filtered them out. The queue header in
   * `listProposals` reports `proposals.counts()`, and the test pins the two
   * against each other so they cannot drift apart silently.
   */
  const pendingCounts = () => {
    const counts = new Map();
    if (!has(proposals, 'list')) return counts;
    for (const item of proposals.list({ status: 'pending' }) || []) {
      if (!item || item.expired === true) continue;
      const name = String(item.name || '');
      if (!name) continue;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    return counts;
  };

  /** One sidecar record as the panel reads it — absent rows stay absent. */
  const recordOf = (name) => {
    if (!has(managed, 'facts')) return null;
    const record = managed.facts(name);
    return record && typeof record === 'object' ? record : null;
  };

  /**
   * `learnPanel/list` — one row per skill on disk.
   *
   * The rows come from `skills.list()` (what the HOST can serve), never from the
   * sidecar: a skill the owner wrote and never toggled has no record and must
   * still be listed, and a record for a deleted skill must not resurrect it.
   */
  const list = () => {
    if (!has(skills, 'list')) return refuse('no-skills', '没有接上技能库，无法列出技能（no skill library is wired）');
    try {
      const pending = pendingCounts();
      const rows = [];
      for (const entry of skills.list() || []) {
        const name = String(entry && entry.name ? entry.name : '');
        if (!name) continue;
        const record = recordOf(name);
        const adopted = has(managed, 'isAdopted') ? managed.isAdopted(name) === true : false;
        rows.push({
          name,
          description: String(entry.description || ''),
          // Consent, ownership and authorship — three questions, three answers.
          adopted,
          adoptedAt: adopted && record && typeof record.adoptedAt === 'string' ? record.adoptedAt : null,
          // The second switch, read with its own predicate. It is only ever true
          // for an adopted skill (`autoLearnStamp` requires adoption first), so a
          // row can show adopted=false / autoLearn=false but never the reverse.
          autoLearn: has(managed, 'isAutoLearn') ? managed.isAutoLearn(name) === true : false,
          autoLearnAt: has(managed, 'isAutoLearn') && managed.isAutoLearn(name) === true && record && typeof record.autoLearnAt === 'string' ? record.autoLearnAt : null,
          owner: record && typeof record.owner === 'string' ? record.owner : null,
          managed: has(managed, 'isManaged') ? managed.isManaged(name) === true : false,
          createdBy: has(managed, 'createdBy') ? managed.createdBy(name) : null,
          // The ONE predicate the design allows for "may one day be archived":
          // the curator's authorship test, never `managed`, never `adopted`, and
          // never "a record exists".
          archivable: has(curator, 'eligible') ? curator.eligible(name) === true : false,
          protected: has(managed, 'isProtected') ? managed.isProtected(name) === true : false,
          lastWrite: String(entry.updatedAt || ''),
          loads: has(managed, 'usageOf') ? Number(managed.usageOf(name)?.loads) || 0 : 0,
          pendingProposals: pending.get(name) || 0,
        });
      }
      const withProposals = rows.filter((row) => row.pendingProposals > 0).length;
      return {
        ok: true,
        generatedAt: new Date().toISOString(),
        skills: rows,
        counts: {
          total: rows.length,
          adopted: rows.filter((row) => row.adopted).length,
          unadopted: rows.filter((row) => !row.adopted).length,
          archivable: rows.filter((row) => row.archivable).length,
          autoLearn: rows.filter((row) => row.autoLearn).length,
          withProposals,
        },
      };
    } catch (error) {
      return failure('列出技能', error);
    }
  };

  /**
   * `learnPanel/setAdopted` — consent for one skill.
   *
   * `managed.setAdopted` returns the STORED value, not a verdict: `false` means
   * both "you just withdrew consent" and "this was refused". So the answer is
   * read back from the sidecar and compared with what was asked for, which makes
   * a repeat of the same toggle a success and a refusal distinguishable.
   */
  const setAdopted = (name, adopted) => {
    const problem = nameProblem(name);
    if (problem) return refuse('bad-name', problem);
    // Consent is a boolean, and `adopted === true` would read a malformed value
    // (`"true"`, `1`, a missing argument) as WITHDRAWAL — a client bug would
    // silently unadopt the library. Refuse instead of guessing.
    if (typeof adopted !== 'boolean') {
      return refuse('bad-request', `采纳开关只接受布尔值，收到 ${typeof adopted}（adopted must be a boolean; nothing was written）`, { name: String(name).trim() });
    }
    const key = name.trim();
    const granted = adopted;
    if (!has(managed, 'setAdopted')) return refuse('no-sidecar', '没有接上采纳状态存储，无法切换（no adoption store is wired）');
    // Three reads stand between the request and the write, and every one of them
    // runs on a module this face does not own. A throw here used to escape as a
    // carrier failure (`gateway/internal`) with no explanation — the one thing
    // this file promises never happens — so each is wrapped and answers.
    let protectedName = false;
    try {
      protectedName = has(managed, 'isProtected') && managed.isProtected(key) === true;
    } catch (error) {
      return failure('检查受保护名单', error);
    }
    if (protectedName) {
      return refuse(
        'protected',
        `${key} 是本插件自身的常驻技能，不受采纳开关控制（a built-in of this plugin is not subject to adoption）`,
        { name: key },
      );
    }
    if (has(skills, 'exists')) {
      let present = false;
      try {
        present = skills.exists(key) === true;
      } catch (error) {
        return failure('确认技能是否存在', error);
      }
      if (!present) {
        return refuse('missing', `技能不存在：${key}，不给它写采纳记录（the skill is not on disk; no record is invented）`, { name: key });
      }
    }
    try {
      managed.setAdopted(key, granted);
    } catch (error) {
      // `setAdopted` takes the store lock and throws when it cannot get it.
      // Letting that cross the wire would reach the browser as a carrier
      // failure with no explanation; the panel needs the verdict.
      const detail = error && error.message ? error.message : String(error);
      return refuse(
        'locked',
        `技能库写锁没拿到或 sidecar 不可写，采纳状态没有改动（the store lock was not acquired, so nothing was written）：${detail}`,
        { name: key },
      );
    }
    let after = false;
    try {
      after = has(managed, 'isAdopted') && managed.isAdopted(key) === true;
    } catch (error) {
      return failure('读回采纳状态', error);
    }
    if (after !== granted) {
      return refuse('refused', `${key} 的采纳状态没有改变（the storage layer refused the toggle）`, { name: key, adopted: after });
    }
    // The record is read back only for the stamp the panel prints. It is read
    // AFTER the write, so a throw here must not turn a write that happened into
    // an error — the honest answer is the toggle plus an unknown stamp (`null`),
    // and `adopted` came from the read-back above, not from this read.
    let record = null;
    try {
      record = recordOf(key);
    } catch {
      record = null;
    }
    /**
     * Record the consent decision, but never let the record of it fail the
     * action. The adopt write already happened; answering an error here would
     * tell the caller a toggle failed when it did not. A missing ledger is the
     * same case as an absent one: the plugin works in a host that has none.
     */
    try {
      if (typeof ledger === 'function') {
        ledger({
          action: after ? 'skill.adopt' : 'skill.unadopt',
          skill: key,
          adopted: after,
          // The stamp is the sidecar's, not `Date.now()` here: two clocks in one
          // record is how a ledger and a sidecar end up disagreeing.
          adoptedAt: after && record && typeof record.adoptedAt === 'string' ? record.adoptedAt : null,
        });
      }
    } catch {
      /* the toggle stands; only its record was lost */
    }
    return {
      ok: true,
      name: key,
      adopted: after,
      adoptedAt: after && record && typeof record.adoptedAt === 'string' ? record.adoptedAt : null,
    };
  };

  /**
   * `learnPanel/setAutoLearn` — the second, wider switch.
   *
   * Deliberately a separate endpoint from `setAdopted` and not a mode of it:
   * "suggest changes to this skill" and "change this skill without asking me" are
   * different decisions, and a UI that conflated them would take the second the
   * moment someone meant the first.
   *
   * Like `setAdopted`, `managed.setAutoLearn` returns the STORED value, so the
   * answer is read back rather than assumed — a repeat of the same toggle is a
   * success, and a refusal (an unadopted skill) is distinguishable from a
   * withdrawal.
   */
  const setAutoLearn = (name, enabled) => {
    const problem = nameProblem(name);
    if (problem) return refuse('bad-name', problem);
    if (typeof enabled !== 'boolean') {
      return refuse('bad-request', `自动学习开关只接受布尔值，收到 ${typeof enabled}（autoLearn must be a boolean; nothing was written）`, { name: String(name).trim() });
    }
    const key = name.trim();
    if (!has(managed, 'setAutoLearn')) return refuse('no-sidecar', '没有接上采纳状态存储，无法切换（no adoption store is wired）');
    let protectedName = false;
    try {
      protectedName = has(managed, 'isProtected') && managed.isProtected(key) === true;
    } catch (error) {
      return failure('检查受保护名单', error);
    }
    if (protectedName) {
      return refuse('protected', `${key} 是本插件自身的常驻技能，不受自动学习开关控制（a built-in of this plugin is not subject to auto-learn）`, { name: key });
    }
    try {
      managed.setAutoLearn(key, enabled);
    } catch (error) {
      const detail = error && error.message ? error.message : String(error);
      return refuse('locked', `技能库写锁没拿到或 sidecar 不可写，自动学习状态没有改动（the store lock was not acquired, so nothing was written）：${detail}`, { name: key });
    }
    let after = false;
    try {
      after = has(managed, 'isAutoLearn') && managed.isAutoLearn(key) === true;
    } catch (error) {
      return failure('读回自动学习状态', error);
    }
    // Turning it ON is only refused when the skill is not adopted — auto-learn is
    // a widening of adoption and cannot exist without it. Turning it OFF always
    // leaves it off, so that direction cannot fail for this reason.
    if (enabled && after !== true) {
      let adopted = false;
      try {
        adopted = has(managed, 'isAdopted') && managed.isAdopted(key) === true;
      } catch {
        adopted = false;
      }
      if (!adopted) {
        return refuse('not-adopted', `${key} 还没有被采纳：自动学习是采纳之上的授权，先采纳再开（not adopted: auto-learn widens adoption and cannot exist without it）`, { name: key, adopted: false });
      }
      return refuse('refused', `${key} 的自动学习状态没有改变（the storage layer refused the toggle）`, { name: key, autoLearn: after });
    }
    try {
      if (typeof ledger === 'function') {
        ledger({ action: after ? 'skill.autoLearn' : 'skill.autoLearnOff', skill: key, autoLearn: after });
      }
    } catch {
      /* the toggle stands; only its record was lost */
    }
    return { ok: true, name: key, autoLearn: after };
  };

  /**
   * `learnPanel/listProposals` — the queue, diffs included.
   *
   * The diff travels with the row on purpose: the panel's whole job is showing
   * the owner what would change before they approve it, and a second round trip
   * per row would be a second chance to show a diff that is not the one the
   * approve call would apply.
   */
  const listProposals = () => {
    if (!has(proposals, 'list')) return refuse('no-store', '没有接上提案存储，无法列出提案（no proposal store is wired）');
    try {
      const rows = (proposals.list() || []).map((item) => ({
        id: String(item.id || ''),
        seq: Number(item.seq) || 0,
        name: String(item.name || ''),
        rationale: String(item.rationale || ''),
        diff: String(item.diff || ''),
        evidence: Array.isArray(item.evidence) ? item.evidence.map(String) : [],
        baseHash: String(item.baseHash || ''),
        createdAt: String(item.createdAt || ''),
        status: String(item.status || 'pending'),
        expired: item.expired === true,
        ageDays: Number(item.ageDays) || 0,
        expiryDays: Number(item.expiryDays) || 0,
        appliedAt: item.appliedAt ? String(item.appliedAt) : '',
        rejectedAt: item.rejectedAt ? String(item.rejectedAt) : '',
        rejectReason: item.rejectReason ? String(item.rejectReason) : '',
        staleAt: item.staleAt ? String(item.staleAt) : '',
        // Consent is re-checked at apply time, so the panel is told the same
        // fact the apply will decide on, not the consent that existed at filing.
        targetAdopted: has(managed, 'isAdopted') ? managed.isAdopted(item.name) === true : false,
        targetArchivable: has(curator, 'eligible') ? curator.eligible(item.name) === true : false,
      }));
      return {
        ok: true,
        generatedAt: new Date().toISOString(),
        proposals: rows,
        // One definition of "pending", and it is the store's. A hand-rolled
        // fallback here was unreachable (`counts()` always exists) and would
        // have been a second answer the first time it did run.
        counts: proposals.counts(),
      };
    } catch (error) {
      return failure('列出提案', error);
    }
  };

  /**
   * `learnPanel/approveProposal` — the reviewed write path.
   *
   * `skills.applyProposal` is the only code that may rewrite an existing skill,
   * and it already answers `{ ok, reason, message }`: it takes the store lock
   * (a second approval gets `locked`), re-checks consent, verifies the base hash
   * (a changed file gets `stale`), backs up, lints and rolls back. This handler
   * adds no policy of its own — it passes every verdict through, because a
   * panel that "helpfully" retried a `locked` apply would be a second writer.
   *
   * There is deliberately no `allowExpired` parameter. `skills.applyProposal`
   * has one as a library seam, but nothing on the tool surface can pass it
   * either, so an expired proposal is already unappliable everywhere rather
   * than only by the panel — re-proposing is the answer. The row still carries
   * `expired`, so the panel can disable Approve instead of offering a button
   * that can only refuse.
   */
  const approveProposal = (id) => {
    if (typeof id !== 'string' || id.trim().length === 0) return refuse('id-required', '需要提案 id（a proposal id is required）');
    if (!has(skills, 'applyProposal')) return refuse('no-skills', '没有接上技能库，无法应用提案（no skill library is wired）');
    let result;
    try {
      result = skills.applyProposal({ id: id.trim() });
    } catch (error) {
      return failure('应用提案', error);
    }
    if (result && result.ok) {
      return {
        ok: true,
        id: id.trim(),
        name: String(result.name || ''),
        path: String(result.path || ''),
        hunks: Number(result.hunks) || 0,
        backup: String(result.backup || ''),
        hash: String(result.hash || ''),
        descriptionChanged: result.descriptionChanged === true,
      };
    }
    return refuse(
      String((result && result.reason) || 'unknown'),
      String((result && result.message) || '应用事务没有给出结论（the apply produced no verdict）'),
      { id: id.trim(), ...(result && result.path ? { path: String(result.path) } : {}) },
    );
  };

  /**
   * `learnPanel/rejectProposal` — dismissal, never a write to a skill.
   *
   * Repeating it answers `alreadyRejected`; the store refuses `already-applied`
   * because an applied proposal is the record of a write that happened.
   */
  const rejectProposal = (id, reason) => {
    if (typeof id !== 'string' || id.trim().length === 0) return refuse('id-required', '需要提案 id（a proposal id is required）');
    if (!has(proposals, 'reject')) return refuse('no-store', '没有接上提案存储，无法拒绝提案（no proposal store is wired）');
    let result;
    try {
      result = proposals.reject(id.trim(), { reason: typeof reason === 'string' ? reason : '' });
    } catch (error) {
      return failure('拒绝提案', error);
    }
    if (!result || result.ok !== true) {
      return refuse(
        String((result && result.reason) || 'unknown'),
        String((result && result.message) || '拒绝没有给出结论（the reject produced no verdict）'),
        { id: id.trim() },
      );
    }
    const row = result.proposal || {};
    return {
      ok: true,
      id: id.trim(),
      name: String(row.name || ''),
      status: String(row.status || 'rejected'),
      alreadyRejected: result.alreadyRejected === true,
    };
  };

  // The gateway resolves the descriptor's `service` on the calling Context and
  // then requires this binding (`validateBinding`): it must name THIS instance,
  // its Cordis key and its namespace, or the call is refused before dispatch.
  //
  // The binding names its own host, so the two are wired first and frozen after —
  // a frozen object cannot be built with a self-reference in one expression.
  // Freezing matters: a later `provide`/patch could otherwise swap the mutator
  // the gateway dispatches to while the descriptors still describe the old one.
  const binding = { service: null, serviceKey: PANEL_SERVICE, namespace: PANEL_SERVICE };
  const service = { list, setAdopted, setAutoLearn, listProposals, approveProposal, rejectProposal, typertRemote: binding };
  binding.service = service;
  Object.freeze(binding);
  Object.freeze(service);

  /**
   * The contribution `ctx.typert.register()` accepts.
   *
   * `face`, `schemas` and `model` are the fields the registry's
   * `validatePackage`/`validateSchemas` read; this face has no generated
   * schemas and no reflected services (every codec is the hand-written
   * `JSON_CODEC`, which carries its own `typeSymbol` and `create()`), so both
   * are empty rather than absent.
   */
  const contribution = Object.freeze({
    package: PANEL_PACKAGE,
    face: 'host',
    schemas: Object.freeze([]),
    model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    invocations: PANEL_INVOCATIONS,
  });

  return Object.freeze({
    package: PANEL_PACKAGE,
    service,
    contribution,
    invocations: PANEL_INVOCATIONS,
    endpoints: Object.freeze(PANEL_METHODS.map((method) => `${PANEL_SERVICE}/${method}`)),
  });
}

/**
 * Register the contribution and provide the service, once, for this fiber.
 *
 * The registry may not exist: `typert` is an optional host service, and this
 * plugin's only hard dependency is `tools`. `ctx.inject(['typert'], …)` is the
 * Cordis way to wait for it without blocking activation — the panel simply does
 * not appear on a host that has no Remote registry at all, and nothing else
 * about the loop changes.
 *
 * Both registrations are effects of the injected fiber, so they are withdrawn
 * when this plugin unloads. A hot reload therefore sees a fresh, empty registry
 * — but if a previous instance is still mounted, both the package face and the
 * service key are already taken, and the registry throws. That is reported, not
 * retried: two faces on one key would be two answers to the same question.
 *
 * @param ctx - the plugin Context.
 * @param options - `{ face }`, the object `createPanelFace` returned.
 * @returns `{ ok, reason, message, service, deferred, dispose }`; `ok` is only
 *   known synchronously when the host already exposes `typert`.
 */
export function registerPanelFace(ctx, { face = null } = {}) {
  const handle = { ok: false, reason: 'deferred', message: '', service: null, deferred: true, dispose: null };
  const log = ctx && ctx.logger ? ctx.logger : null;
  const say = (message) => {
    try {
      log?.info?.(message);
    } catch {
      /* logging only */
    }
  };
  const warn = (message) => {
    try {
      log?.warn?.(message);
    } catch {
      /* logging only */
    }
  };

  if (!ctx || typeof ctx !== 'object') {
    handle.reason = 'no-context';
    handle.message = '没有 Context，无法挂载面板接口（no Context to mount the panel face on）';
    return handle;
  }
  if (!face || !face.contribution || !face.service) {
    handle.reason = 'no-face';
    handle.message = '没有面板接口可挂载（no panel face was built）';
    return handle;
  }

  /** Mount into a context that is known to carry `typert`. */
  const mount = (scoped) => {
    const registry = (scoped && scoped.typert) || (typeof scoped?.get === 'function' ? scoped.get('typert') : undefined);
    if (!registry || typeof registry.register !== 'function') {
      return { ok: false, reason: 'no-typert', message: '宿主没有 typert 注册表，面板接口不注册（the host exposes no Typert registry）' };
    }
    if (typeof scoped.provide !== 'function') {
      return { ok: false, reason: 'no-provide', message: 'Context 不能 provide 服务，面板接口不注册（the Context cannot provide the service）' };
    }
    let disposeTypert;
    try {
      disposeTypert = registry.register(face.contribution);
    } catch (error) {
      const detail = error && error.message ? error.message : String(error);
      // The registry's refusal codes are not exposed, so "already registered" is
      // recognised the only way it can be: by its own message. That test is
      // honestly ambiguous — `DescriptorStore.validate` throws the same words for
      // a duplicate endpoint or invocation id inside one contribution, which is a
      // descriptor bug, not a duplicate mount. Both end in `ok: false` with the
      // registry's text attached, so the panel still does not appear; only the
      // reason code's precision is lost, and no dependency is added to sharpen it.
      const already = /already registered/i.test(detail);
      return {
        ok: false,
        reason: already ? 'already-registered' : 'registry-refused',
        message: already
          ? `typert 注册表已经有 ${PANEL_PACKAGE} 这个包面，跳过重复注册（the package face is already registered）`
          : `typert 注册表拒绝了面板接口的调用表（the registry refused the contribution）：${detail}`,
        detail,
      };
    }
    try {
      scoped.provide(PANEL_SERVICE, face.service);
    } catch (error) {
      const detail = error && error.message ? error.message : String(error);
      try {
        if (typeof disposeTypert === 'function') disposeTypert();
      } catch {
        /* the registration is withdrawn by the registry's own effect anyway */
      }
      return {
        ok: false,
        reason: /already/i.test(detail) ? 'already-provided' : 'provide-refused',
        message: `服务名 ${PANEL_SERVICE} 已经被占用，面板接口不注册（the service key is taken）：${detail}`,
        detail,
      };
    }
    return {
      ok: true,
      reason: 'mounted',
      message: `面板接口已挂载：${face.endpoints.length} 个方法（${face.endpoints.join('、')}）`,
      service: face.service,
      dispose: () => {
        try {
          if (typeof disposeTypert === 'function') disposeTypert();
        } catch {
          /* already withdrawn */
        }
      },
    };
  };

  const settle = (verdict) => {
    handle.ok = verdict.ok === true;
    handle.reason = verdict.reason;
    handle.message = verdict.message;
    handle.service = verdict.service || null;
    handle.dispose = verdict.dispose || null;
    handle.deferred = false;
    if (verdict.ok) say(`[learn] ${verdict.message}`);
    else if (verdict.reason !== 'deferred') warn(`[learn] ${verdict.message}`);
    return handle;
  };

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['typert'], (scoped) => {
        try {
          settle(mount(scoped));
        } catch (error) {
          settle({ ok: false, reason: 'failed', message: `面板接口挂载失败（mounting the panel face failed）：${error && error.message ? error.message : error}` });
        }
      });
    } catch (error) {
      return settle({
        ok: false,
        reason: 'inject-failed',
        message: `注入 typert 服务失败（injecting typert failed）：${error && error.message ? error.message : error}`,
      });
    }
    // A host that already had `typert` answers through the callback above; one
    // that gains it later answers on a later tick, and the panel appears then.
    if (handle.reason === 'deferred') handle.deferred = true;
    return handle;
  }
  try {
    return settle(mount(ctx));
  } catch (error) {
    return settle({
      ok: false,
      reason: 'failed',
      message: `面板接口挂载失败（mounting the panel face failed）：${error && error.message ? error.message : error}`,
    });
  }
}
