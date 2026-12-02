/**
 * dsh-learn — persistent learning for DSH.
 *
 * What it does, in one line: every session leaves behind reusable skills, and
 * nothing it learns is a self-imposed lie.
 *
 * The design rests on one split: the deterministic path may only *propose*, and
 * a skill file is written only when the model itself decides to write it.
 *
 *   the usual approach                      dsh-learn instead
 *   ─────────────────────────────────────   ────────────────────────────────────
 *   fork an agent after every turn to       observe the session/event feed and
 *                                           keep a bounded, distilled window
 *                                           (zero extra model calls)
 *   replay the transcript as cache-warm     keep the system prompt byte-stable;
 *   prompt                                  dynamic recall uses runtime context
 *   the fork's model decides what to save   the foreground model decides; the
 *                                           regex only proposes
 *   dispatch-side tool whitelist            validated writes only, through
 *                                           learn_skill_manage
 *   one ever-growing memory document        four class-level umbrellas, one
 *                                           write target each (no duplicate facts)
 *   a private second store                  plain DSH skills at depth 1,
 *                                           <dshHome>/skills/<name>/SKILL.md
 *   idle maintenance that deletes           curator.js, own timer, archive-only
 *   a hand-drawn diagram                    graph.js (plus optional plugin nodes)
 *
 * Invariants kept from the host: an optional service is probed with
 * `ctx.get(name)` (never property access), every disposer is collected into a
 * single `ctx.effect`, and injection is irreversible in practice — so this
 * plugin never mutates the system prompt of a live session.
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Capture } from './capture.js';
import { createCurator } from './curator.js';
import { makeExtractor } from './extract.js';
import { createGraph } from './graph.js';
import { createHostHooks } from './host.js';
import { createManaged } from './managed.js';
import { registerLearnedProvider } from './provider.js';
import { createPanelFace, registerPanelFace } from './face.js';
import { createProposals, createReview } from './review.js';
import { reviewPrompt, assertCacheSafeRequest, parseReviewAnswer, resolveReviewModel } from './reviewer.js';
import { createSkills } from './skills.js';
import { createStore, nowIso } from './storage.js';
import { createTools } from './tools.js';
import { CONFIG_SHAPE, normalizeConfig } from './config.js';
import { DEFAULT_SKILL_DESCRIPTION, DEFAULT_SKILL_NAME, defaultSkillText } from './skillfile.js';

export const name = 'learn';

/** Only `tools` is a hard dependency: a minimal host must still activate. */
export const inject = ['tools'];

/**
 * The options the AUTOMATIC review runs with.
 *
 * Named and exported because it used to be an inline literal, and the adversarial
 * audit's mutation test proved that flipping `dryRun` to `true` — which silently
 * disables the entire learning loop, since a dry run files nothing — left both
 * suites green. There was no selftest section for the index/session wiring at all,
 * so nothing could have noticed. A literal nobody can reach is not a decision, it
 * is a default that happens to compile.
 */
export const AUTO_REVIEW_OPTIONS = Object.freeze({ dryRun: false });

const LOG = '[learn]';

/** Tool names that mean "the model loaded a skill", across host versions. */
const SKILL_TOOLS = new Set(['skill', 'skills', 'skill-tool', 'tool-skill']);

/** `defineTool` is a convenience wrapper; a plain definition works too. */
async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (mod && typeof mod.defineTool === 'function') return mod.defineTool;
  } catch {
    /* optional dependency: fall through */
  }
  return undefined;
}

export function applyImpl(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  if (!config.enabled) {
    try {
      ctx.logger?.info?.(`${LOG} disabled by config`);
    } catch {
      /* ignore */
    }
    return;
  }

  const disposers = [];
  const store = createStore({ root: config.dataDir });
  const managed = createManaged({ store });
  // The diff proposal store. Created BEFORE the skills instance because
  // `skills.applyProposal` needs it; it never touches skill files itself, which
  // is what keeps the dependency one-directional.
  const proposals = createProposals({ store, managed, config });
  const skills = createSkills({
    root: config.skillsRoot,
    legacyRoot: config.legacySkillsRoot,
    protectedNames: managed.BUILTIN_PROTECTED,
    managed,
    languageFallback: config.language.fallback,
    ledger: (row) => store.appendLedger(row),
    proposals,
    backupRoot: store.backups,
    // The apply transaction runs under the store lock; `withLock` is not
    // reentrant, so `skills.applyProposal` runs the lock-taking effects
    // (markApplied/markStale) only after releasing it.
    lock: (fn) => store.withLock(fn),
  });

  // The fork writes at depth 1, into the root the host already scans, so by
  // default there is no second root to prove, provide or migrate. A caller who
  // deliberately configures a distinct `skillsRoot` gets the old two-root
  // behaviour back, and only then do the provider and the probe do any work.
  const lastProbe = { value: { live: false, reason: '尚未探测' } };
  // Filled in once the tools exist; the probe reads it through this holder so
  // the closure order does not matter.
  let learnedProvider = { registered: false, refresh: () => false };
  const probeRoot = async () => {
    if (!skills.hasDedicatedRoot()) {
      const result = { live: false, moved: 0, pruned: 0, reason: '创建路径直接写入宿主技能根，没有独立目录需要探测' };
      lastProbe.value = result;
      skills.setLive(false);
      return result;
    }
    const result = await probeLearnedRoot({ ctx, skills, store, provider: learnedProvider });
    lastProbe.value = result;
    skills.setLive(result.live);
    // NOT persisted, deliberately.
    //
    // This used to write `learned_root_live` / `learned_root_checked_at` /
    // `learned_root_reason` into `state.json`. Hermes's review found them and the three
    // other dead keys by auditing the file against the code, and they were right: nothing
    // ever read them back. The probe re-runs at every activation, `skills.isLive()` is the
    // in-memory answer, and `learn action=doctor` re-derives `host-root` on demand — so the
    // persisted copy was a third version of the same fact, with no reader and every
    // opportunity to disagree. `state.json` now has a whitelist (`STATE_KEYS` in
    // `lib/storage.js`); this was the write that made the list worth having.
    return result;
  };
  const settleRoot = async () => {
    const result = await probeRoot();
    if (!result.live) return result;
    try {
      const moved = migrateOwnSkills({ skills, managed, store });
      return { ...result, ...moved };
    } catch (error) {
      store.warn('收拢技能失败', error);
      return result;
    }
  };

  const capture = new Capture(config);
  const memoryRoot = findMemoryRoot(config.dshHome);
  const curator = createCurator({ store, skills, managed, config, ledger: store });
  const graph = createGraph({ config, store, skills, curator, managed, memoryRoot });

  // --------------------------------------------------------------- panel face
  // The sidebar half runs in the browser and cannot read this process's memory,
  // so the panel's data source is a Typert Remote face: five endpoints the host's
  // gateway dispatches into `lib/face.js`. It is contributed through
  // `ctx.typert.register()` rather than a generated `./typert` artifact (none is
  // shippable without the generator, and every codec is a hand-written strict
  // identity codec, so no schema artifact is needed), and it is the face that
  // provides the `learnPanel` service the descriptors name — that service is
  // what the gateway calls.
  //
  // Optional, always: `typert` is not one of this plugin's dependencies, and a
  // host without a Remote registry must still get a working learning loop. The
  // registration reports its verdict instead of throwing, so a duplicate mount
  // after a hot reload costs a log line, not activation.
  const panel = registerPanelFace(ctx, {
    face: createPanelFace({
      managed,
      proposals,
      skills,
      curator,
      /**
       * The ledger, so a consent toggle is auditable.
       *
       * Adoption is the one action in this plugin that grants FUTURE write
       * permission — an adopted skill is one the loop may propose against — and
       * it was the one state change that left no ledger row. `managed.setAdopted`
       * cannot supply one: `managed.js` deliberately has no ledger dependency, so
       * every other writer takes the ledger from its caller instead. This face was
       * the caller that forgot, which made "who let the loop touch this skill, and
       * when" unanswerable from the data directory.
       */
      ledger: (row) => store.appendLedger(row),
    }),
  });
  // The registration is a fiber effect and is withdrawn with the plugin; asking
  // for it explicitly as well keeps a teardown deterministic instead of relying
  // on effect order.
  disposers.push(() => panel.dispose?.());

  /**
   * Tool ITERATIONS since the last skill review — the trigger unit.
   *
   * Per iteration, not per turn, and it is the same unit Hermes gates on
   * (`_iters_since_skill`, default 10). A short chat turn should do nothing; a
   * long working turn is where the lessons are. Reset when a review runs or when
   * the model uses `learn_skill_manage` itself, because that means it already
   * decided what to learn and a fork would only re-derive it at cost.
   */
  let itersSinceReview = 0;

  const state = {
    sessionReviewInflight: false,
    reviewCount: 0,
    proposalsFiled: 0,
    curatorRuns: 0,
    inflight: new Set(),
    reviewTimer: null,
    hostHooks: null,
    disposed: false,
    startedAt: Date.now(),
  };

  const review = createReview({
    config,
    store,
    skills,
    managed,
    curator,
    logger: ctx.logger,
    capture,
    proposals,
    onAction() {
      try {
        graph.build();
      } catch {
        /* graph is an artefact, never a blocker */
      }
    },
  });

  // ------------------------------------------------------------------ tools
  const defineTool = ctx.__defineTool; // installed by the async wrapper below
  const tools = createTools({
    config,
    store,
    skills,
    managed,
    capture,
    review,
    curator,
    graph,
    logger: ctx.logger,
    defineTool,
    probeRoot,
    settleRoot,
    providerStatus: () => learnedProvider,
    hostHooks: () => state.hostHooks,
    runSessionReview,
  });
  let registered = 0;
  const definitions = [
    tools.learn,
    tools.learnReview,
    tools.learnCurator,
    tools.skillManage,
    tools.learnSkills,
  ].filter(Boolean);
  for (const definition of definitions) {
    try {
      disposers.push(ctx.tools.register(definition));
      registered += 1;
    } catch (error) {
      store.warn(`register tool ${definition?.name} failed`, error);
    }
  }

  // --------------------------------------------------------------- capture
  const extract = makeExtractor();

  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = sessionIdOf(session) || sessionIdOf(event);
      curator.touch();
      const ev = event || {};
      if (ev.type === 'user/message') {
        const source = ev.data?.source;
        // Only real user turns: plugin-injected context must never be memorized.
        if (source && source.kind && source.kind !== 'user') return;
        const cwd = extract.cwd(ev) || extract.cwd(session);
        // The first real user message is the earliest moment the session's
        // language is knowable, and the last moment the discipline section can be
        // installed without invalidating a prompt cache built on the wrong one.
        // Only real user text counts: plugin-injected context would be a guess
        // about a language the user never typed.
        try {
          if (state.hostHooks && state.hostHooks.language && state.hostHooks.language.forSession) {
            state.hostHooks.language.forSession(extract.content(ev));
          }
        } catch (error) {
          try { store.warn('could not set the discipline language', error); } catch { /* ignore */ }
        }
        const observed = capture.recordUserMessage(sessionId, extract.content(ev), { cwd, source });
        if (observed) scheduleReview();
        return;
      }
      if (ev.type === 'assistant/message') {
        if (capture.recordAssistantMessage(sessionId, extract.content(ev))) scheduleReview();
        return;
      }
      if (ev.type === 'tool/call') {
        // The result event does not carry the tool name; it points at the call.
        // Remember the call so the observation that follows is not anonymous.
        extract.noteCall(ev);
        return;
      }
      if (ev.type === 'tool/result') {
        recordAnswer(ev, sessionId);
        return;
      }
      if (ev.type === 'tool/ptc-dispatch') {
        // The `ptc` agent preset runs every tool from INSIDE `run_code`, so a dispatched tool
        // never gets a `tool/call` of its own and no separate `tool/result` either: this one
        // event carries the name, the arguments and the answer together. `extract` already
        // reads that shape (`toolName` → `data.name`, `args` → `data.arguments`, `failed` →
        // `data.isError`, `content` → `data.content`), so the only thing that was missing is
        // this branch. Measured on the live `--D-Download-youtube-ambilight-2.38.17--`
        // session: 939 dispatches, 33 of them `learn`, and not one was captured — which also
        // meant `skill.load` was never recorded there, because the only tool name the result
        // path ever saw was `run_code`.
        recordAnswer(ev, sessionId);
      }
    } catch (error) {
      store.warn('session/event handler failed', error);
    }
  });

  /**
   * Record one answered tool call, however the host chose to deliver it.
   *
   * Both shapes end here on purpose: a `tool/result` joined back to its `tool/call`, and a
   * single `tool/ptc-dispatch` that carried both halves. Two copies of this logic would be
   * two answers to "what did the tool do", and the observation stream is what the automatic
   * review reads.
   *
   * @param ev - the session event.
   * @param sessionId - the session it belongs to.
   */
  function recordAnswer(ev, sessionId) {
    const tool = extract.toolName(ev);
    // Count the iteration whatever the tool did: a failed tool call is exactly
    // the sort of thing worth reviewing, so only a review resets this.
    itersSinceReview += 1;
    const failed = extract.failed(ev);
    capture.recordToolResult(sessionId, { tool, failed, content: extract.content(ev), args: extract.args(ev) });
    // A real load is the only honest usage signal: count it in the sidecar
    // instead of guessing from a regex over the tool result.
    if (!failed && tool && SKILL_TOOLS.has(tool.toLowerCase())) {
      const loaded = extract.skillName(ev);
      if (loaded && skills.exists(loaded)) {
        managed.recordUse(loaded, { session: sessionId });
        store.appendLedger({ action: 'skill.load', skill: loaded, session: sessionId });
      }
    }
    // The model just decided what to learn. A fork would re-derive the same
    // answer at full price, so the counter restarts here — this is the single
    // most useful economy in the whole pass.
    if (tool && String(tool).toLowerCase() === 'learn_skill_manage') itersSinceReview = 0;
  }

  // Turn boundary: the review is scheduled, never awaited — self-improvement
  // must not block or delay a user-facing turn.
  ctx.on('agent/turn-stopping', function onTurnStopping(payload) {
    curator.touch();
    scheduleReview();
    /**
     * The iteration-gated session review.
     *
     * Checked at the TURN boundary but gated on ITERATIONS, which is the whole
     * point: a reviewer that ran every turn would mostly be reviewing "hello",
     * and one that only ran at session end would miss the session. Reviewing
     * after N tool rounds means the review happens once the session has done
     * real work, while its context is still the session's — and its first
     * request shares the prefix the loop just sent, so it is cheap.
     *
     * Never awaited: a review must not delay a user-facing turn.
     */
    const cfg = config.retrospect || {};
    const every = Number(cfg.everyIterations) || 0;
    if (cfg.enabled && every > 0 && itersSinceReview >= every && !state.sessionReviewInflight) {
      state.sessionReviewInflight = true;
      // The hook is dispatched with `this: Scoped<Agent>`, so the session rides on
      // the scope (`this.session`) — the payload carries only `{ agent, turn,
      // signal }`. Reading `payload.sessionId` would have been empty forever.
      const scoped = this && typeof this === 'object' ? this : null;
      const sessionId = sessionIdOf(payload?.agent?.session)
        || sessionIdOf(payload && payload.session)
        || sessionIdOf(scoped && scoped.session)
        || sessionIdOf(scoped);
      void runSessionReview(sessionId, { reason: 'auto' })
        .catch((error) => {
          try { store.warn('session review failed', error); } catch { /* ignore */ }
        })
        .finally(() => { state.sessionReviewInflight = false; });
    }
  });

  /**
   * One session review: the model judges, this method keeps it cache-safe.
   *
   * Returns a verdict object rather than throwing, because every caller is either
   * a timer or a tool, and neither can do anything useful with an exception other
   * than log it.
   *
   * The prefix contract lives in `lib/reviewer.js`; the three things it demands of
   * this function are (a) history unmodified and in order, (b) the ask appended
   * LAST, (c) no `system`/`tools`/`toolHistory`. `assertCacheSafeRequest` is called
   * before dispatch so a future edit that violates one fails here, loudly, instead
   * of quietly billing a full read.
   */
  async function runSessionReview(sessionId, { reason = 'auto' } = {}) {
    const cfg = config.retrospect || {};
    if (!cfg.enabled) return { ok: false, reason: 'disabled' };
    if (!ctx.llm || typeof ctx.llm.stream !== 'function') return { ok: false, reason: 'no-llm-service' };
    if (!ctx.sessions || typeof ctx.sessions.get !== 'function') return { ok: false, reason: 'no-session-service' };
    let session = null;
    try {
      session = ctx.sessions.get(sessionId);
    } catch {
      session = null;
    }
    if (!session) return { ok: false, reason: 'no-session' };

    // (a) the history, unchanged. `deriveMessages()` is the same derivation the
    // loop sends, cached and returning a fresh array per call.
    let history = [];
    try {
      history = typeof session.deriveMessages === 'function' ? session.deriveMessages() : [];
    } catch (error) {
      return { ok: false, reason: 'history-unavailable', message: String(error && error.message) };
    }
    if (!Array.isArray(history) || !history.length) return { ok: false, reason: 'empty-history' };

    // The used skills are a HINT for the model, never a filter: the prompt lists
    // them so it patches the skill that was in play rather than a lookalike.
    const used = managed.allAdopted ? managed.allAdopted() : [];
    const loadedThisSession = [];
    const usage = typeof managed.usageAll === 'function' ? managed.usageAll() : {};
    for (const [name, record] of Object.entries(usage)) {
      if (record && Array.isArray(record.sessions) && record.sessions.includes(sessionId)) loadedThisSession.push(name);
    }
    const limited = loadedThisSession.slice(0, Math.max(1, Number(cfg.maxSkills) || 8));

    const ask = reviewPrompt({ loadedSkills: limited, maxProposals: Number(cfg.maxProposals) || 3 });

    // The model: the session's own by default.
    let sessionModel = null;
    try {
      sessionModel = session.model
        ? { provider: session.model.provider, model: session.model.model }
        : null;
    } catch {
      sessionModel = null;
    }
    const chosen = resolveReviewModel(cfg.model, sessionModel);
    if (!chosen.ok) return { ok: false, reason: chosen.reason, message: chosen.message };

    const request = {
      provider: chosen.provider,
      model: chosen.model,
      // (a) again, and (b): the ask is the ONLY addition, and it is last.
      messages: [...history, { role: 'user', content: ask }],
    };
    try {
      assertCacheSafeRequest(request, history.length, ask);
    } catch (error) {
      // A violated contract is a bug in this plugin, not a bad session. Report
      // it as a refusal and record it rather than paying for a full read.
      store.appendLedger({ action: 'review.refused', reason: 'cache-contract', message: String(error && error.message), session: sessionId });
      return { ok: false, reason: 'cache-contract', message: String(error && error.message) };
    }

    let answer = '';
    try {
      const stream = await ctx.llm.stream(request);
      if (stream && typeof stream.message === 'function') {
        const message = await stream.message();
        answer = collectText(message);
      } else if (typeof stream === 'string') {
        answer = stream;
      }
    } catch (error) {
      return { ok: false, reason: 'call-failed', message: String(error && error.message) };
    }

    const parsed = parseReviewAnswer(answer);
    /**
     * Keep the last N verdicts on disk, not in memory.
     *
     * The panel and `learn action=status` answer "did the review run, and what did
     * it conclude"; the ledger alone answers it only by scanning. `keepRuns` bounds
     * the file, and it is read HERE because a knob nothing reads is a knob that is
     * not real.
     */
    try {
      const keep = Math.max(1, Number(cfg.keepRuns) || 20);
      const file = join(config.dataDir, 'reviews.json');
      let runs = [];
      try {
        const raw = store.readJson(file, null);
        if (raw && Array.isArray(raw.runs)) runs = raw.runs;
      } catch {
        runs = [];
      }
      runs.push({
        at: new Date().toISOString(),
        session: sessionId,
        reason,
        provider: chosen.provider,
        model: chosen.model,
        modelSource: chosen.source,
        usedSkills: limited,
        historyMessages: history.length,
        changes: parsed.changes.length,
        parsed: parsed.ok,
      });
      store.writeAtomic(file, `${JSON.stringify({ version: 1, runs: runs.slice(-keep) }, null, 2)}\n`);
    } catch (error) {
      try { store.warn('could not record the review run', error); } catch { /* ignore */ }
    }
    store.appendLedger({
      action: 'review.session',
      session: sessionId,
      reason,
      provider: chosen.provider,
      model: chosen.model,
      modelSource: chosen.source,
      usedSkills: limited,
      historyMessages: history.length,
      changes: parsed.changes.length,
      parsed: parsed.ok,
    });
    itersSinceReview = 0;
    if (!parsed.ok) return { ok: false, reason: parsed.reason, changes: [] };
    return { ok: true, changes: parsed.changes, provider: chosen.provider, model: chosen.model, modelSource: chosen.source };
  }

  /** Flatten an assembled assistant message into text. */
  function collectText(message) {
    if (!message) return '';
    if (typeof message === 'string') return message;
    const blocks = typeof message.blocks === 'function' ? message.blocks() : message.blocks;
    if (Array.isArray(blocks)) {
      return blocks.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('');
    }
    if (typeof message.text === 'string') return message.text;
    return '';
  }

  /**
   * The automatic pass files PROPOSALS only (see review.js). It is debounced so
   * a burst of events costs one pass, and it never awaits the tool boundary.
   */
  function scheduleReview() {
    if (state.reviewTimer) return;
    const delayMs = 4000;
    state.reviewTimer = setTimeout(() => {
      state.reviewTimer = null;
      try {
        for (const session of capture.sessions.keys()) {
          if (state.inflight.has(session)) continue;
          const window = capture.window(session);
          if (!window || window.items.length < config.review.triggerObservations) continue;
          state.inflight.add(session);
          try {
            const result = review.runReview(session, { ...AUTO_REVIEW_OPTIONS, minWeight: config.review.minWeight });
            state.reviewCount += 1;
            state.proposalsFiled += result.filed || 0;
            if (result.filed) {
              ctx.logger?.info?.(`${LOG} 会话 ${session} 记下 ${result.filed} 条候选（待模型确认），共 ${result.pendingTotal} 条待定`);
            }
          } finally {
            state.inflight.delete(session);
          }
        }
      } catch (error) {
        store.warn('scheduled review failed', error);
      }
    }, delayMs);
    if (typeof state.reviewTimer?.unref === 'function') state.reviewTimer.unref();
  }

  // ---------------------------------------------------------------- curator
  // Its own long-period timer, not a side effect of a turn boundary. The old
  // design measured idleness immediately after recording activity, so the
  // automatic path could never run — and the status tool disagreed with it.
  const curatorTimer = curator.start({
    onRun(result) {
      state.curatorRuns += 1;
      ctx.logger?.info?.(`${LOG} curator：归档 ${result.moved.length} 个，跳过 ${result.skipped.length} 个（${result.reason}）`);
      try {
        graph.build();
      } catch {
        /* ignore */
      }
    },
  });

  // The plugin's own skill file makes it discoverable and model-invocable
  // through the ordinary skills pipeline.
  //
  // It is written AFTER the probe, never before. Until `settleRoot()` answers,
  // `activeRoot()` is the shared root, so writing here produced a shared-root
  // copy next to an existing dedicated one — and the migration that followed
  // deleted whichever it judged stale. v0.3.0 wrote here, and lost its own
  // instructions on every start. Ordering the write after the probe means it
  // lands in the root the skill already lives in, and the migration never sees
  // two copies it did not create.
  function ensureOwnSkill() {
    try {
      const existing = skills.read(DEFAULT_SKILL_NAME);
      const wanted = defaultSkillText();
      if (!existing || existing.body.trim() !== wanted.trim() || existing.legacy) {
        const written = skills.write(DEFAULT_SKILL_NAME, {
          description: DEFAULT_SKILL_DESCRIPTION,
          body: wanted,
          meta: { 'learn-when': '当你想让「这次学到的东西」沉淀下来、或怀疑某个做法以前学过、或要查看学过什么时' },
        });
        if (written.ok) {
          managed.claim(DEFAULT_SKILL_NAME, { kind: 'self', source: 'activation', file: written.file, legacyPath: existing?.legacy ? existing.file : undefined });
        } else {
          store.warn(`self-learning-loop 写入被拒：${(written.refused || []).join('；')}`);
        }
      } else {
        managed.claim(DEFAULT_SKILL_NAME, { kind: 'self', source: 'activation', file: existing.file });
      }
    } catch (error) {
      store.warn('writing the plugin skill file failed', error);
    }
    return skills.read(DEFAULT_SKILL_NAME);
  }

  disposers.push(
    ctx.effect(() => {
      return () => {
        state.disposed = true;
        if (state.reviewTimer) clearTimeout(state.reviewTimer);
        state.reviewTimer = null;
        try {
          curatorTimer.stop();
        } catch {
          /* ignore */
        }
        for (const dispose of disposers.splice(0).reverse()) {
          try {
            dispose?.();
          } catch {
            /* keep disposing */
          }
        }
      };
    }, 'dsh-learn'),
  );

  ctx.logger?.info?.(
    `${LOG} active: ${registered} tools, skills → ${skills.learnedDir}, state → ${store.dirs.root}, memory nodes ← ${memoryRoot || 'none'}`,
  );

  // The panel face reports its verdict instead of throwing. On a host with a
  // Remote registry it usually answers on a later tick (the injected fiber
  // settles then), so only a real refusal is logged here; the success line
  // arrives from `registerPanelFace` once the verdict is known.
  if (!panel.ok && panel.reason !== 'deferred') ctx.logger?.warn?.(`${LOG} 面板接口：${panel.message}`);

  // Register the dedicated root as a host skill provider before probing it.
  // Only a genuinely separate root needs this: the default root is the one the
  // host already scans, and registering a second provider over it would make
  // every existing skill appear twice (this plugin's row at rank 330) and
  // change what the catalogue reports for the whole library.
  if (skills.hasDedicatedRoot()) {
    learnedProvider = registerLearnedProvider(ctx, { root: skills.learnedDir, disposers });
  }

  // Umbrellas written by an earlier version carry no ownership record, and the
  // migration path only moves what it can prove this plugin made. Adopt them
  // now, so an upgrade does not strand its own skills in the shared root.
  try {
    const adopted = review.claimUnowned();
    if (adopted.length) ctx.logger?.info?.(`${LOG} 接管旧版创建的类级技能：${adopted.join(', ')}`);
  } catch (error) {
    store.warn('接管旧版类级技能失败', error);
  }

  // Ask the host whether the dedicated root is really part of the catalog, then
  // finish the tidy-up if it is. Fire-and-forget on purpose: activation must not
  // wait on (or fail because of) an optional capability, and until this resolves
  // every write keeps going to the shared root.
  settleRoot()
    .then((result) => {
      if (result.live) {
        ctx.logger?.info?.(
          `${LOG} 专用技能目录已生效：${skills.learnedDir}（迁入 ${result.moved || 0} 个${result.pruned ? `，清理重复 ${result.pruned} 个` : ''}）`,
        );
      } else if (!skills.hasDedicatedRoot()) {
        ctx.logger?.info?.(`${LOG} 技能写入位置：${skills.learnedDir}（深度 1，宿主直接扫描，无需专用目录）`);
      } else {
        ctx.logger?.info?.(`${LOG} 专用技能目录暂不可见：${result.reason}`);
      }
    })
    .catch((error) => store.warn('专用目录探测失败', error))
    // `finally`, not `then`: a probe that FAILED still has to leave the plugin's
    // own skill file on disk. The probe decides WHERE it lives, never WHETHER.
    .finally(() => {
      // Activation is asynchronous, disposal is not. A hot reload can tear the
      // plugin down while the catalog probe is still pending; registering hooks
      // after that point leaks them into the replacement instance and lets two
      // guards/contexts accumulate on every reload.
      if (state.disposed) return;
      const own = ensureOwnSkill();
      if (own) ctx.logger?.info?.(`${LOG} 常驻技能 → ${own.file}`);
      // Same place, same reason: the guard compares against the roots, and until
      // the probe answers the plugin does not know which root a skill belongs in.
      try {
        state.hostHooks = createHostHooks({
          ctx,
          skills,
          managed,
          store,
          pendingOf: () => store.loadPending() || [],
          // Pinned language wins; `auto` means English, because the section is
          // assembled before any session text exists to detect from.
          disciplineLanguage: config.language.fallback === 'zh' ? 'zh' : 'en',
        });
        if (state.hostHooks.applied.length) {
          ctx.logger?.info?.(`${LOG} 宿主扩展点：${state.hostHooks.applied.join('、')}`);
        } else {
          ctx.logger?.info?.(`${LOG} 宿主扩展点：${state.hostHooks.reason}`);
        }
        disposers.push(() => state.hostHooks?.dispose?.());
      } catch (error) {
        store.warn('宿主扩展点挂载失败', error);
      }
    });
}

/** Async wrapper: resolves the optional defineTool once, then applies. */
export const apply = Object.assign(
  function apply(ctx, config) {
    const pending = loadDefineTool().then((defineTool) => {
      ctx.__defineTool = defineTool;
      applyImpl(ctx, config);
    });
    // Cordis tolerates a promise-returning apply; keep errors from vanishing.
    return pending.catch((error) => {
      try {
        ctx.logger?.error?.(`${LOG} apply failed: ${error?.stack || error}`);
      } catch {
        /* ignore */
      }
      throw error;
    });
  },
  { __impl: applyImpl },
);

/**
 * A real `Config`, when schemastery is there to build one.
 *
 * This used to be absent on purpose, and the reason was sound: Cordis reads
 * `runtime.Config["~standard"]` before it will call anything else, and a
 * schemastery-less object makes the entry fail to activate with
 * `TypeError: Cannot read properties of undefined (reading 'validate')`. The
 * conclusion drawn from that — "so export nothing" — cost more than it saved:
 * with no schema, `Config.listConfigs` cannot see the plugin and the patch layer
 * cannot check it, so every knob this plugin grew was unreachable from the
 * outside. The fix is not to go without, it is to only export a schema when the
 * schema library is genuinely importable.
 *
 * `normalizeConfig` still runs on the raw patch object and still clamps every
 * field; the schema is the discoverable, validated face of the same table. If it
 * ever disagreed with `normalizeConfig`, the selftest's
 * 「each config key has a reader」 section would not catch it — the two are kept
 * in step by listing the same keys in the same order, and the defaults here are
 * the same literals as `DEFAULTS` in config.js.
 */
async function loadConfigSchema() {
  try {
    const mod = await import('@deepseek-ai/schemastery');
    const Schema = mod?.default ?? mod;
    if (!Schema || typeof Schema.object !== 'function') return undefined;
    // One table, walked — not a second list of keys typed out beside the first.
    // `CONFIG_SHAPE` is plain data so the selftest can hold it against
    // `normalizeConfig({})` on a machine where schemastery is not installed at
    // all; this function only translates it.
    const build = (shape) => {
      const out = {};
      for (const [key, spec] of Object.entries(shape)) {
        if (spec && typeof spec === 'object' && !spec.type) {
          out[key] = Schema.object(build(spec));
        } else if (spec?.type === 'string[]') {
          out[key] = Schema.array(Schema.string());
        } else if (spec?.type === 'number') {
          out[key] = Schema.number();
        } else if (spec?.type === 'boolean') {
          out[key] = Schema.boolean();
        } else {
          out[key] = Schema.string();
        }
      }
      return out;
    };
    return Schema.object(build(CONFIG_SHAPE));
  } catch {
    // No schema library: the plugin still activates and `normalizeConfig` still
    // validates everything. Only discoverability is lost — and a missing schema
    // must never be fatal, because that is how the entry dies entirely.
    return undefined;
  }
}

export const Config = await loadConfigSchema();


// ------------------------------------------------------------------ helpers

/**
 * Which of the two copies of one skill is the survivor.
 *
 * Written down as its own pure function because the wrong answer here is silent
 * data loss, and the wrong answer was shipped: "the dedicated root wins" is
 * true only AFTER the activation window. During it, the shared root is where a
 * not-yet-live plugin writes, so the shared copy is regularly the newer one and
 * deleting it throws away the freshest text in the system.
 *
 * Rules, in order: an unreadable copy never wins; identical text settles on the
 * dedicated root (no rewrite needed); otherwise the newer mtime wins; and if the
 * timestamps tie while the text differs — the shape a truncated or restored
 * write leaves behind — the longer text wins.
 */
export function pickSurvivor(pair) {
  const learned = pair?.learned || null;
  const flat = pair?.flat || null;
  if (!learned && !flat) return { keep: null, why: '两边都没有这份技能' };
  if (!learned) return { keep: 'flat', why: '专用目录里没有这份技能' };
  if (!flat) return { keep: 'learned', why: '共享根里没有副本' };
  if (learned.unreadable && !flat.unreadable) return { keep: 'flat', why: '专用目录的副本读不出来，留共享根那份' };
  if (flat.unreadable && !learned.unreadable) return { keep: 'learned', why: '共享根的副本读不出来，留专用目录那份' };
  if (learned.text === flat.text) return { keep: 'learned', why: '两份内容相同' };
  const learnedAt = Date.parse(learned.mtime) || 0;
  const flatAt = Date.parse(flat.mtime) || 0;
  if (flatAt > learnedAt) return { keep: 'flat', why: `共享根的副本更新（${flat.mtime} > ${learned.mtime}）` };
  if (learnedAt > flatAt) return { keep: 'learned', why: `专用目录的副本更新（${learned.mtime} > ${flat.mtime}）` };
  return flat.text.length > learned.text.length
    ? { keep: 'flat', why: '时间戳相同，共享根的副本更长' }
    : { keep: 'learned', why: '时间戳相同，共享根的副本没有更长' };
}

/**
 * Move this plugin's own skills from the shared root into the dedicated root.
 *
 * Refuses to do anything until a live probe has proven the host can see the
 * dedicated root: a skill moved into an unregistered subfolder is invisible to
 * the catalog, which is the same as deleting it. Once that is proven, three
 * cases reach the move:
 *   1. a skill listed in `managed.json` — we created it, it is ours to move;
 *   2. a name this plugin creates itself (`self-learning-loop` plus the three
 *      umbrellas) — ours by construction, even on a first boot where the sidecar
 *      was lost;
 *   3. nothing else. A skill the user wrote by hand stays exactly where it is;
 *      relocating it would break paths and shell completions that point at it.
 */
function migrateOwnSkills({ skills, managed, store }) {
  if (!skills.legacyRoot) return { moved: 0, pruned: 0, skipped: '未配置共享技能根' };
  if (!skills.isLive()) return { moved: 0, pruned: 0, skipped: '专用目录还没被宿主登记为技能根，先不搬（搬了会从技能目录里消失）' };
  let moved = 0;
  let pruned = 0;
  for (const entry of skills.list()) {
    const name = entry?.name;
    if (!name) continue;
    const owned = managed.isManaged(name) || managed.BUILTIN_PROTECTED.includes(name);
    if (!owned) continue;
    if (skills.inLearned(name)) {
      // Both copies exist. v0.3.0 assumed the dedicated one was authoritative and
      // deleted the shared one unconditionally — which deleted the plugin's own
      // freshly-written text on every start, because activation writes before the
      // probe answers and therefore writes into the SHARED root. Authority is not
      // a property of a path; the newer bytes win, and the loser is recorded.
      if (skills.inFlat(name)) {
        const verdict = pickSurvivor(skills.copies(name));
        const result = verdict.keep === 'flat' ? skills.promoteFlat(name) : skills.dropFlatCopy(name);
        if (result?.ok) {
          pruned += 1;
          store.appendLedger({
            action: 'skill.dedupe',
            skill: name,
            kept: verdict.keep,
            why: verdict.why,
            dropped: result.dir || result.from || '',
          });
        } else if (result?.reason) {
          store.warn(`技能 ${name} 的重复副本没处理掉：${result.reason}`);
        }
      }
      continue;
    }
    if (!skills.migratable(name)) continue;
    const result = skills.adoptIntoRoot(name);
    if (result?.ok) {
      moved += 1;
      managed.claim(name, { kind: 'self', source: 'migration', file: result.file, from: result.from });
      store.appendLedger({
        action: 'skill.migrate',
        skill: name,
        from: result.from,
        to: result.file,
        reason: '技能迁入专用目录（customSkillDirs 根）',
      });
    } else if (result?.reason) {
      store.warn(`迁移技能 ${name} 失败：${result.reason}`);
    }
  }
  return { moved, pruned, skipped: null };
}

/** Tool names that mean "the model loaded a skill", across host versions. */
const PROBE_SKILL_NAME = 'learn-root-probe';

/** The host's catalog service, or null. Absent is normal, never fatal. */
function optionalSkillsService(ctx) {
  try {
    const direct = ctx?.skills;
    if (direct && typeof direct.list === 'function') return direct;
  } catch {
    /* a service property may throw when the service is not loaded */
  }
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get('skills') : null;
    if (viaGet && typeof viaGet.list === 'function') return viaGet;
  } catch {
    /* optional capability */
  }
  return null;
}

/**
 * Ask the HOST whether it can actually see the dedicated root.
 *
 * The filesystem provider scans each root exactly one level deep, so a skill in
 * an unregistered subfolder exists on disk and nowhere else. The only
 * trustworthy answer comes from the host's own catalog: publish a throwaway
 * skill inside the dedicated root and see whether `ctx.skills.list()` reports
 * it. No catalog service means no proof, and no proof means no move — the user
 * asked to tidy the folder without ever breaking a skill, so the conservative
 * answer is the correct one.
 */
async function probeLearnedRoot({ ctx, skills, store, provider = null }) {
  const registry = optionalSkillsService(ctx);
  if (!registry) return { live: false, reason: '宿主没有暴露 skills 服务，无法确认专用目录是否可见' };
  const dir = join(skills.learnedDir, PROBE_SKILL_NAME);
  const file = join(dir, 'SKILL.md');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      file,
      ['---', `name: ${PROBE_SKILL_NAME}`, 'description: learn 专用目录可见性探针（用完即删）', '---', '', '临时探针，正常情况下你不会看到它。', ''].join('\n'),
      'utf8',
    );
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // The registry caches a collect per (cwd, scope chain, revision). The file
      // above was written after the last revision, so a cached miss would answer
      // "no" forever; our own provider's control drops that snapshot.
      try {
        provider?.refresh?.();
      } catch {
        /* an unregistered provider simply has nothing to refresh */
      }
      try {
        const listed = await registry.list({});
        if (Array.isArray(listed) && listed.some((entry) => entry && entry.name === PROBE_SKILL_NAME)) {
          return { live: true, reason: `宿主技能目录已能看到 ${skills.learnedDir}（本插件自注册的技能提供者）` };
        }
      } catch (error) {
        if (attempt === 3) return { live: false, reason: `查询宿主技能目录失败：${error && error.message ? error.message : error}` };
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return { live: false, reason: `探针技能没有出现在宿主技能目录里：${skills.learnedDir} 还不被任何技能提供者覆盖` };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      store.warn('清理专用目录探针失败', error);
    }
  }
}

function findMemoryRoot(dshHome) {
  return `${dshHome}/.dsh-memory/data/mdcg/contextual`;
}

function sessionIdOf(raw) {
  if (!raw || typeof raw !== 'object') return '';
  const id = raw.id ?? raw.sessionId ?? raw.session_id;
  return typeof id === 'string' ? id : '';
}

// Exported for the self-test: these three carry the "never break a skill"
// guarantee, so they must be exercisable without booting a host.
export { nowIso, migrateOwnSkills, probeLearnedRoot, optionalSkillsService };
