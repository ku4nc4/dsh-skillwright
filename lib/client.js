/**
 * The browser half of dsh-learn — a quiet, colored recap under the turn that earned it.
 *
 * WHY THIS FILE EXISTS
 *
 * The learning loop already runs headless in `lib/review.js`: it watches the session
 * event feed and files candidates without spending a single extra model call. But a loop
 * you cannot see is a loop you do not trust — you cannot tell a quiet turn from a broken
 * plugin. So this module reads the SAME two events the host already delivers to the
 * browser and prints what the turn actually did to the skill library.
 *
 * Three rules shape everything below.
 *
 * It invents nothing. An entry exists only once a `tool/result` came back for its
 * `tool/call`, and a call that reported `isError` is printed as failed. A recap that
 * showed success for a failed write would be worse than no recap at all: it is exactly
 * the surface the user is asked to trust.
 *
 * It adds no work. No model calls, no session events, no HTTP, no host-side changes —
 * the fold is a pure function of events the browser already has, and a turn that
 * learned nothing publishes nothing.
 *
 * It is a footnote, not a card. The assistant message owns the turn; this is one line
 * of small type in its shadow, not a panel competing with it.
 *
 * The host loads this file through `window.__ModuleLoader__`, so there is no bundler,
 * no build step, and no top-level `import`/`export` — only `react/jsx-runtime`, which
 * is the one dependency the frame hands us.
 *
 * CONTRACTS COPIED FROM, NOT GUESSED AT
 *
 * `@deepseek-ai/dsh-client-ui-deliverables/lib/client.js` occupies the same seat and
 * folds the same two events, so its shapes are the reference here: the no-build frame
 * at `:1-10`, the Conversation Definition with neither `target` nor `buildViewNode` at
 * `:1155-1242`, and the `conversation.chat.turnTail` registration at `:2265-2290`.
 *
 * The two asymmetries below are the host's, and are copied deliberately:
 *   `tool/call` carries its identity at `event.data.callId`, but `tool/result` carries
 *   it at `event.data.message.source.callId` (`…dsh-client-ui-deliverables/lib/client.js:1211`
 *   against `:1219`).
 *   The registry already wraps `events.register` in its own `ctx.effect`
 *   (`…dsh-client-ui-conversation/lib/client.js:2623-2633`), so this file's extra wrap is
 *   belt-and-braces — and is what the sibling seat plugin does
 *   (`…dsh-client-ui-plan/lib/client.js:628`).
 */
window.__ModuleLoader__.load({
  /**
   * The PACKAGE NAME, not a nickname for it.
   *
   * `dsh-client-modules` keys its boot graph by the package name and, straight
   * after the bundle is done evaluating, asserts that a factory arrived under
   * exactly that id (`src/client/system.ts:304,321`). Registering any other
   * string is silent here and fatal there: the script loads, nothing throws, the
   * factory is discarded, and the Plugins page reports
   * `client-modules: could not load "<package>": … loaded without registering
   * "<package>" via __ModuleLoader__.load`. That is precisely what shipped as
   * `id: 'dsh-learn'` inside a package called `dsh-skillwright` — every host-side
   * test passed because nothing host-side can see this string.
   *
   * `scripts/client-check.mjs` now reads the expectation out of package.json, so
   * renaming the package without renaming this breaks a test rather than the GUI.
   */
  id: 'dsh-skillwright',
  factory: (require) => {
    const { jsx, jsxs } = require('react/jsx-runtime');

    /**
     * The React runtime, for the panel's own state.
     *
     * The recap below needs nothing but `jsx` — it is a pure fold over events the
     * browser already has. The panel has to load its data after mount, so it needs
     * `useState`/`useEffect`/`useCallback`, and those live on `react`. It is a static
     * module in the web frame's shared table (`react` is in `staticModules` alongside
     * `react/jsx-runtime`), so this adds no dependency: both are the host's own React.
     */
    const reactRuntime = require('react');

    /** Locale namespace; also the slot id, so the seat and its copy share one name. */
    const NS = 'dsh-learn';

    /**
     * The Conversation Definition kind. Three contracts pin this string to itself: it keys
     * the context, it is the `key` the registry validates on published Location data
     * (`…dsh-client-ui-conversation/lib/client.js:2511-2519`), and it is the `turn.data` key
     * the component reads.
     */
    const KIND = 'learn-recap';

    /** The seat every completed turn renders; shared with the deliverables and plan plugins. */
    const SEAT = 'conversation.chat.turnTail';

    /**
     * Tones, resolved to alias tokens that exist in both the light and the dark theme.
     * `success` is for a write that landed, `warn` for one that removes something the user
     * may still want, `idle` for a run that only looked, `error` for a call that failed.
     */
    const TONE_COLOR = {
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
    };

    /**
     * `learn_skill_manage` actions, by the action the model asked for.
     * `read` is absent on purpose: reading a skill changes no file, and a recap of what
     * the turn did to the library should not log that the model looked something up.
     * `named` marks the entries whose sentence needs the skill's name to be true.
     */
    const SKILL_MANAGE = {
      create: { key: 'skill.create', tone: 'success', named: true },
      update: { key: 'skill.update', tone: 'success', named: true },
      delete: { key: 'skill.delete', tone: 'warn', named: true },
      archive: { key: 'skill.archive', tone: 'warn', named: true },
    };

    /**
     * The `kind` of a `learn action=note` call, normalized (lowercased, underscores folded
     * to hyphens) so both `remember-request` and `REMEMBER_REQUEST` land on the same entry.
     * The kind is the honest part of the sentence: the plugin records HOW the lesson was
     * earned, and flattening them all to "learned something" would throw that away.
     */
    const NOTE_KIND = {
      'remember-request': 'note.remember-request',
      'user-correction': 'note.user-correction',
      'user-preference': 'note.user-preference',
      'durable-fact': 'note.durable-fact',
      technique: 'note.technique',
      'recovered-failure': 'note.recovered-failure',
      'skill-wrong': 'note.skill-wrong',
    };

    /** A note the model did not label still wrote a rule; say so without inventing a reason. */
    const NOTE_PLAIN = 'note.plain';

    /**
     * The remaining `learn` actions that change something. Every pure read is absent for the
     * same reason `read` is absent above: `status`, `list`, `view`, `pending`, `history`,
     * `doctor` and `graph` leave the library exactly as they found it.
     */
    const LEARN_ACTION = {
      undo: { key: 'learn.undo', tone: 'warn' },
      consolidate: { key: 'learn.consolidate', tone: 'success' },
      organize: { key: 'learn.organize', tone: 'success' },
      pin: { key: 'learn.pin', tone: 'success', named: true },
      archive: { key: 'learn.archive', tone: 'warn', named: true },
      'restore-pending': { key: 'learn.restore', tone: 'success' },
    };

    /** `learn_review` proposes and never writes, hence the idle tone. */
    const REVIEW_ACTION = {
      run: { key: 'review.run', tone: 'idle' },
      'dry-run': { key: 'review.dry-run', tone: 'idle' },
    };

    /** `learn_curator` moves files between folders; it never authors or destroys a lesson. */
    const CURATOR_ACTION = {
      run: { key: 'curator.run', tone: 'idle' },
      pause: { key: 'curator.pause', tone: 'idle' },
      resume: { key: 'curator.resume', tone: 'idle' },
    };

    /** Frozen so an empty turn always hands back the SAME array and never churns the renderer. */
    const NOTHING = Object.freeze([]);

    /** @returns true for a plain object — the only shape a tool's arguments may be read from. */
    function isRecord(value) {
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    }

    /**
     * Read the model's tool arguments. The host hands over whatever the model emitted, and a
     * malformed payload must cost the entry its detail, never the whole recap — so the parse
     * failure returns `undefined` instead of throwing.
     * @param raw - the `arguments` field of a `tool/call`.
     * @returns the parsed record, or `undefined` when there is nothing usable to read.
     */
    function parseArgs(raw) {
      if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw);
          return isRecord(parsed) ? parsed : undefined;
        } catch {
          return undefined;
        }
      }
      return isRecord(raw) ? raw : undefined;
    }

    /**
     * Turn one verb spec into the entry it earns.
     * @param spec - a row of one of the tables above, or `undefined` for an action we do not report.
     * @param skill - the `name` argument, when the sentence needs it.
     * @returns an entry, or `null` when this call changed nothing and deserves no line.
     */
    function verb(spec, skill) {
      if (spec === undefined) return null;
      return { key: spec.key, tone: spec.tone, name: spec.named === true ? skill : '', target: '', detail: '' };
    }

    /**
     * Translate one tool invocation into the entry it earns.
     * @param name - the tool the model called.
     * @param args - its parsed arguments, or `undefined` when the JSON did not parse.
     * @returns `{ key, tone, name, target, detail }`, or `null` for a call this recap does not report.
     */
    function describeCall(name, args) {
      const action = typeof args?.action === 'string' ? args.action : '';
      const skill = typeof args?.name === 'string' ? args.name : '';
      if (name === 'learn_skill_manage') {
        // `delete` archives unless the model passed `confirm: true` — the recap has the
        // arguments, so it says which of the two actually happened instead of printing
        // "unrecoverable" over a copy that is still on disk.
        if (action === 'delete' && args?.confirm !== true) return { key: 'skill.delete.recoverable', tone: 'warn', name: skill, target: '', detail: '' };
        return verb(SKILL_MANAGE[action], skill);
      }
      if (name === 'learn_review') return verb(REVIEW_ACTION[action]);
      if (name === 'learn_curator') return verb(CURATOR_ACTION[action]);
      if (name !== 'learn') return null;
      if (action === 'note') {
        const kind = typeof args?.kind === 'string' ? args.kind.trim().toLowerCase().replace(/_/g, '-') : '';
        // `target` and `detail` only become certain when the result arrives — the host picks
        // the skill and may condense the wording — so this is the provisional pair that
        // `parseNoteOutcome` is allowed to overwrite.
        const statement = typeof args?.statement === 'string' ? args.statement : (typeof args?.text === 'string' ? args.text : '');
        return {
          key: NOTE_KIND[kind] ?? NOTE_PLAIN,
          tone: 'success',
          name: '',
          target: typeof args?.umbrella === 'string' ? args.umbrella.trim() : '',
          detail: statement.trim(),
        };
      }
      return verb(LEARN_ACTION[action], skill);
    }

    /** `tool/result` carries the call identity at `message.source.callId`. */
    function resultCallId(event) {
      const source = event.data?.message?.source;
      return isRecord(source) && typeof source.callId === 'string' ? source.callId : '';
    }

    /** `tool/result` marks a failed call at `message.isError`. */
    function isFailedResult(event) {
      return event.data?.message?.isError === true;
    }

    /**
     * The first characters of the text a `tool/result` carried, or `''`.
     *
     * Read only when a call already earned a line, and never parsed beyond this one question:
     * the recap reports what the turn did, and the only thing it needs from the result is
     * whether the library actually changed.
     */
    function resultText(event) {
      const content = event.data?.message?.content;
      if (Array.isArray(content) && isRecord(content[0]) && typeof content[0].text === 'string') return content[0].text;
      const text = event.data?.message?.text;
      return typeof text === 'string' ? text : '';
    }

    /**
     * A gate refusal is ordinary text, not an error.
     *
     * This is measured, not assumed: the session log shows `isError=false` on a refused
     * `learn action=note` AND on a successful one, so the host does not mark the difference.
     * `lib/tools.js` writes `未写入：<reason>` for a refusal and `已写入 …` for a write, and
     * this file reads that marker so a refusal is never printed as a green "记住一条做法"
     * line — the recap is the user's only view of what the library gained, and being
     * optimistic in exactly the case that failed is the one lie it must not tell.
     *
     * `scripts/client-check.mjs` asserts this constant still matches the literal
     * `lib/tools.js` writes, so the two cannot drift apart without a red test.
     */
    const REFUSED_PREFIX = '未写入';

    /** @returns true when this text is a gate refusal rather than the answer to a write. */
    function isRefusedText(text) {
      return String(text).trimStart().startsWith(REFUSED_PREFIX);
    }

    /** @returns true when the call was refused by a gate rather than answered by a write. */
    function isRefusedResult(event) {
      return isRefusedText(resultText(event));
    }

    /**
     * The text a `tool/ptc-dispatch` carried, or `''`.
     *
     * The `ptc` agent preset runs every tool from inside `run_code`, so a dispatched tool gets
     * no `tool/call` of its own and no separate `tool/result`: the dispatch event carries the
     * call AND its answer together, under `data.name` / `data.arguments` / `data.isError` /
     * `data.content`. Measured on the live `--D-Download-youtube-ambilight-2.38.17--` session:
     * 471 `tool/call` events, every one of them `run_code`, and 939 `tool/ptc-dispatch` of
     * which 33 were `learn` — 16 of those wrote a rule. Reading only `tool/call` is why the
     * recap stayed empty in that workspace while the library was actually growing.
     */
    function dispatchText(event) {
      const content = event.data?.content;
      if (Array.isArray(content) && isRecord(content[0]) && typeof content[0].text === 'string') return content[0].text;
      const text = event.data?.text;
      return typeof text === 'string' ? text : '';
    }

    /**
     * Read the destination skill and the text back out of the sentence `lib/tools.js` printed.
     *
     * The recap does not re-derive where a lesson went. The host picks the destination skill
     * (or is given one) and may condense the wording before writing it, so the only honest
     * source is the answer the host already gave:
     *
     *   `已写入 <skill> 的规则 <id>：<rule>`   — a new rule landed
     *   `已并入既有规则（<skill> / <id>）：<rule>` — the same rule again
     *   `已提提案（未写入文件）：<skill> 的补丁已进审查队列 id=<id>…` — a proposal for a
     *                                          named skill was QUEUED; nothing was written
     *   `未写入：…（candidate for <skill> — adopt to collect）` — the target is not
     *                                          adopted, so there was nowhere to file it
     *   `未写入：<reason>`                    — a gate refused it
     *
     * Reading this is what lets the footnote answer "into which skill, and saying what"
     * instead of only "a note was filed".
     *
     * Only the first line of each form is read on purpose: `lib/tools.js` appends
     * `文件 <path>`, a warning, or `门槛明细：…` on the lines below, and none of that belongs
     * in a one-line footnote. (The candidate form is the exception that reads past its
     * first character: its sentence keeps the producer's parenthetical on one line.)
     *
     * `scripts/client-check.mjs` pins these patterns against the literals in `lib/tools.js`.
     *
     * @param text - the text of a `tool/result`.
     * @returns `{ wrote, proposal, target, detail, code }` — `wrote` is false unless the
     *   sentence was one of the two rule-landed forms; `proposal` is `'filed'` or
     *   `'candidate'` for the producer's two answers and `''` otherwise; either string
     *   field is `''` when there was nothing to read. `code` is the machine-readable half
     *   of a refusal, taken from the `门槛明细：` line, and `''` when the sentence carried
     *   none.
     */
    function parseNoteOutcome(text) {
      const head = String(text).trimStart();
      // A filed PROPOSAL and a CANDIDATE are both answers the recap must not
      // dress as a write — and the generic note machinery would: neither text
      // matches the `已写入 …` / `已并入既有规则（…）` forms, so both would render
      // as `没能记下这条…`, which is wrong in opposite ways. A filed proposal
      // SUCCEEDED (a diff is waiting for approval, nothing was written); a
      // candidate did not fail either (the skill's owner never adopted it, so
      // there was nowhere to file it). Each gets its own state.
      //
      // Both markers are the literals `lib/tools.js` writes, and
      // `scripts/client-check.mjs` pins them against that file.
      const filed = /^已提提案（未写入文件）：(\S+?)\s+的补丁已进审查队列/.exec(head);
      if (filed !== null) return { wrote: false, proposal: 'filed', target: filed[1], detail: '', code: '' };
      // The English half is the contract — `unadoptedRefusal` in `lib/review.js`
      // says so — and `lib/tools.js` reprints that sentence verbatim.
      const candidate = /^未写入：[\s\S]*?（candidate for ([^）]+?) — adopt to collect）/.exec(head);
      if (candidate !== null) return { wrote: false, proposal: 'candidate', target: candidate[1], detail: '', code: '' };
      const wrote = /^已写入\s+(\S+)\s+的规则\s+(\S+)：([^\n]*)/.exec(head);
      if (wrote !== null) return { wrote: true, proposal: '', target: wrote[1], detail: wrote[3], code: '' };
      const merged = /^已并入既有规则（([^）]+?)）：([^\n]*)/.exec(head);
      if (merged !== null) return { wrote: true, proposal: '', target: merged[1].split('/')[0].trim(), detail: merged[2], code: '' };
      const refused = /^未写入：([^\n]*)/.exec(head);
      if (refused !== null) {
        return { wrote: false, proposal: '', target: '', detail: refused[1], code: refusalCode(head) };
      }
      return { wrote: false, proposal: '', target: '', detail: '', code: '' };
    }

    /**
     * Pull the first failing code out of the `门槛明细：` line.
     *
     * The refusal SENTENCE is written for the model — it has to explain how to pass, so it
     * runs to about ninety characters. The footnote is forty. Rendering the sentence meant
     * every refusal arrived cut in the middle of a word (`…超过 200…`). `lib/tools.js` now
     * puts the code on that line instead of the reason, and the code is exactly the width of
     * a glance. The full sentence is still on the first line, and still in the tooltip.
     *
     * @param head - the whole result text, already trimmed.
     */
    function refusalCode(head) {
      const line = /^门槛明细：([^\n]*)/m.exec(head);
      if (line === null) return '';
      for (const pair of line[1].split('；')) {
        const at = pair.indexOf('=');
        if (at === -1) continue;
        const value = pair.slice(at + 1).trim();
        if (value !== '' && value !== 'ok') return value;
      }
      return '';
    }

    /**
     * Remember a `tool/call` so its result can be joined back to it later in the turn.
     *
     * A call this recap does not report is dropped here rather than at the result, so an
     * unreported result costs nothing at all.
     */
    function recordCall(state, event) {
      const entry = describeCall(event.data?.name, parseArgs(event.data?.arguments));
      if (entry === null) return state;
      const pending = new Map(state.pending);
      pending.set(String(event.data?.callId), entry);
      return { ...state, pending };
    }

    /**
     * Fold a `tool/result` into the turn's entries.
     *
     * A result with no recorded call is ignored: it belongs to a tool this recap does not
     * report, or to a call whose `tool/call` fell outside the window the browser has loaded.
     *
     * Repetition collapses — a model that retries a failed `update` should not print two
     * identical lines — but only within the same OUTCOME. There are three, and they are
     * three facts: the write landed (`ok`), the host reported the call failed (`error`),
     * and a gate refused it (`refused`, which arrives as ordinary text — see
     * `isRefusedResult`). A refused write followed by a successful one is two facts, and
     * hiding the refusal would be the one lie this file exists to prevent.
     *
     * For a note the identity includes the destination and the text as well, so three
     * different rules written in one turn stay three lines: they are three things the
     * library now says, and collapsing them would hide exactly what the line is for.
     */
    function recordResult(state, event) {
      const callId = resultCallId(event);
      const entry = callId === '' ? undefined : state.pending.get(callId);
      if (entry === undefined) return state;
      return recordOutcome(state, entry, isFailedResult(event), resultText(event));
    }

    /**
     * Fold an answered call — call and answer in the SAME event — into the turn's entries.
     *
     * The `ptc` preset dispatches its tools from inside `run_code`, so the model's `learn`
     * call never appears as a top-level `tool/call`; it arrives once, already finished, as a
     * `tool/ptc-dispatch`. Nothing here waits for a result event, because there is none.
     *
     * Only calls this recap reports earn a line: `describeCall` returns `null` for the other
     * 906 dispatches of `read`/`grep`/`pwsh`/`write`, and those cost nothing.
     */
    function recordDispatch(state, event) {
      if (typeof event.data?.name !== 'string') return state;
      const entry = describeCall(event.data.name, parseArgs(event.data.arguments));
      if (entry === null) return state;
      return recordOutcome(state, entry, event.data?.isError === true, dispatchText(event));
    }

    /**
     * Decide the one line an answered call earns, and fold it into the entries.
     *
     * Shared by both shapes a call can arrive in — a `tool/call` joined to its `tool/result`,
     * and a single `tool/ptc-dispatch` — so the two can never disagree about what counts as a
     * write. The outcome rule and the identity rule below are the whole point of the recap;
     * having one copy of them is what keeps them honest.
     *
     * @param state - the turn state so far.
     * @param entry - the entry `describeCall` earned for this call.
     * @param failed - whether the host marked the call itself failed.
     * @param text - the answer the host gave.
     * @returns the folded state.
     */
    function recordOutcome(state, entry, failed, text) {
      // `entry.detail` is the wording the model PROPOSED; the result carries the wording that
      // actually landed, so the landed one wins. A refusal is the exception: what it gained
      // is nothing, and the useful detail is the gate's reason, not the statement it rejected.
      const parsed = failed ? { wrote: false, proposal: '', target: '', detail: '', code: '' } : parseNoteOutcome(text);
      // A note's outcome is decided by the sentence the host wrote, never by the ABSENCE of a
      // refusal marker. Only `已写入 …` and `已并入既有规则（…）` mean the rule landed; a gate
      // refusal, an injection refusal and a malformed call each print something else, and
      // painting any of them green is the one lie this recap must not tell. Every other verb
      // keeps the older reading, because a created skill answers with a sentence this file has
      // no reason to parse.
      const isNote = entry.key.startsWith('note.');
      // The producer's two states replace the note vocabulary entirely: they are
      // not "a kind of note that failed", they are what happened to the lesson.
      const proposal = parsed.proposal === 'filed' || parsed.proposal === 'candidate' ? parsed.proposal : '';
      const key = proposal === 'filed' ? 'note.proposal' : proposal === 'candidate' ? 'note.candidate' : entry.key;
      const outcome = failed
        ? 'error'
        : proposal !== ''
          ? 'ok'
          : (isNote ? (parsed.wrote ? 'ok' : 'refused') : (isRefusedText(text) ? 'refused' : 'ok'));
      // `→ <skill>：<rule>` is for a lesson that went INTO a skill. A proposal or
      // a candidate names its skill in the sentence itself, so it must not print
      // the arrow as if a rule had landed there.
      const name = proposal === '' ? entry.name : parsed.target;
      const target = proposal === '' ? (parsed.wrote ? parsed.target : (entry.target ?? '')) : '';
      const detail = proposal !== '' ? '' : (outcome === 'ok' ? (parsed.detail !== '' ? parsed.detail : (entry.detail ?? '')) : parsed.detail);
      // Two notes of the same kind are two facts when they say different things, so the text
      // is part of the identity — a `×3` that hid three different rules would summarize
      // nothing, which is the opposite of what the footnote is for.
      const id = `${key}\u0000${name}\u0000${outcome}\u0000${target}\u0000${detail}`;
      const at = state.seen.get(id);
      const entries = state.entries.slice();
      if (at === undefined) {
        // `idle` for both producer states: a proposal queued and a candidate
        // waiting on adoption are things the turn DID, but neither changed a
        // skill file, and the green "saved" tone would say otherwise.
        const tone = proposal !== '' ? 'idle' : (outcome === 'error' ? 'error' : (outcome === 'refused' ? 'warn' : entry.tone));
        entries.push({ id, key, tone, name, failed: outcome !== 'ok', count: 1, target, detail, code: parsed.code });
      } else entries[at] = { ...entries[at], count: entries[at].count + 1 };
      const seen = new Map(state.seen);
      if (at === undefined) seen.set(id, entries.length - 1);
      return { ...state, entries, seen };
    }

    /**
     * Fold one matched event into the turn state.
     *
     * The registry calls `update` only after `start` has produced a state, and it throws if
     * either returns `undefined` (`…dsh-client-ui-conversation/lib/client.js:2580-2583`) — so
     * every branch returns a state object, and the branches that changed nothing return the
     * SAME one, which is also what keeps the published value reference-stable.
     */
    function foldEvent(state, event) {
      if (event.type === 'tool/call') return recordCall(state, event);
      if (event.type === 'tool/result') return recordResult(state, event);
      // The `ptc` preset's shape: one event, call and answer together (see `recordDispatch`).
      if (event.type === 'tool/ptc-dispatch') return recordDispatch(state, event);
      return state;
    }

    /**
     * The turn fold: one context per turn, one entry per change the turn actually made.
     *
     * It declares neither `target` nor `buildViewNode`, because it contributes Location data
     * and no view node — the registry throws when a definition declares exactly one of them
     * (`…dsh-client-ui-conversation/lib/client.js:2688-2690`).
     */
    const recapDefinition = {
      kind: KIND,

      /**
       * @param event - one session event.
       * @returns the context key and the role, or `null` to leave the event alone.
       */
      match: (event) => {
        const turn = event.data?.turn;
        if (typeof turn !== 'number') return null;
        if (event.type === 'turn/start') return { id: String(turn), role: 'start' };
        if (event.type === 'tool/call' || event.type === 'tool/result') return { id: String(turn), role: 'update' };
        // `tool/ptc-dispatch` MUST be matched too. Under the `ptc` preset the model's only
        // top-level tool is `run_code`, so a `learn` call is never a `tool/call` and has no
        // `tool/result` — miss this line and the recap is silently empty for the whole
        // workspace, which is exactly what the youtube-ambilight session looked like while
        // 16 rules were being written.
        if (event.type === 'tool/ptc-dispatch') return { id: String(turn), role: 'update' };
        return null;
      },

      /** @returns the starting state: nothing learned yet, and every call still unanswered. */
      start: (_context, match) => ({
        turn: match.event.data.turn,
        pending: new Map(),
        entries: NOTHING,
        seen: new Map(),
      }),

      /** @returns the folded state, never `undefined`. */
      update: (context, match) => foldEvent(context.state, match.event),

      /**
       * Publish the entries for the renderer to read off `turn.data`.
       *
       * The unchanged case returns the `previous` object itself, because the engine skips
       * publication on reference equality (`…dsh-client-ui-conversation/lib/client.js:2542`)
       * while the published object is otherwise re-validated and re-rendered on every fold.
       *
       * @param context - the snapshot the registry builds: `{ key, kind, id, matches, start, state, current }`.
       * @param scope - `step` or `turn`; this recap only exists per turn.
       * @param previous - the object published for this scope last time, or `null`.
       * @returns the Location data, or `null` when there is nothing to show.
       */
      buildLocationData: (context, scope, previous) => {
        if (scope !== 'turn' || context.state === undefined) return null;
        const entries = context.state.entries;
        if (previous != null && previous.key === KIND && previous.turn === context.state.turn && previous.value.entries === entries) return previous;
        return { kind: 'turn', turn: context.state.turn, key: KIND, value: { entries } };
      },
    };

    /** Quiet footnote: no border, no fill, nothing that competes with the message above it. */
    const ROOT_STYLE = {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'baseline',
      columnGap: '6px',
      rowGap: '2px',
      marginTop: '6px',
      fontSize: '12px',
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-secondary)',
    };

    /** The leading word, in the brand color, so the line is identifiable at a glance. */
    const LABEL_STYLE = { flex: 'none', fontWeight: 500, color: 'var(--dsw-alias-brand-primary)' };

    /** The separator is punctuation, not content: it stays in the muted color. */
    const SEPARATOR_STYLE = { flex: 'none', color: 'var(--dsw-alias-label-secondary)' };

    /**
     * How much of a lesson's own text the footnote shows.
     *
     * A rule may be as long as `ACTIONABLE_MAX_CHARS` (200), which would push one entry onto
     * three or four rows and make the footnote louder than the answer above it. The cut is
     * display-only — `title` carries the sentence whole — so the two things worth seeing
     * (which skill took it, and what it now says) stay on one line.
     *
     * Forty, not eighty: the user's complaint was that the line was doing the model's reading,
     * and `→ tool-recovery：` plus the outcome already spends twelve of them. What the footnote
     * owes is "did it land, and where", not a recital of the rule.
     */
    const DETAIL_MAX_CHARS = 40;

    /**
     * Every refusal code this file can label, mirroring `REFUSAL_CODES` in `lib/text.js`.
     *
     * It is duplicated because the browser half is a SEPARATE bundle and cannot import the
     * host module, and it is checked rather than trusted: `scripts/client-check.mjs` imports
     * both lists and fails when one gains a code the other lacks. A code with no label would
     * print `refusal.not-actionable` in front of the user, which is worse than the long
     * sentence this table replaced.
     */
    const REFUSAL_CODES = [
      'empty', 'short', 'long', 'redacted', 'command-dump', 'meta-discussion', 'unresolved',
      'one-off', 'incident', 'data-dump', 'status', 'tool-envelope', 'no-error-shape',
      'env-state', 'negative-claim', 'durable-task-directive', 'durable-work-report',
      'durable-no-object', 'not-actionable', 'not-actionable-long', 'injection', 'routed', 'novel',
      'budget',
    ];

    /**
     * Cut a sentence at a clause boundary rather than at a character count.
     *
     * `slice(0, 79) + '…'` in Chinese or Japanese almost always lands inside a word, which is
     * how the user came to read `…超过 200…`. This walks back to the last clause mark within
     * the budget and only falls back to a hard cut when there is no boundary past the halfway
     * point (a long path or identifier has none).
     *
     * @param value - the text to cut.
     * @param max - the character budget.
     * @returns the text, cut and ellipsized only if it did not fit.
     */
    function clauseCut(value, max) {
      if (max <= 0 || value.length <= max) return value;
      const head = value.slice(0, max);
      for (const mark of ['：', '；', '。', '，', '、', '—', ' ', ': ', '; ', ', ']) {
        const at = head.lastIndexOf(mark);
        if (at >= Math.floor(max / 2)) return `${head.slice(0, at)}…`;
      }
      return `${head.slice(0, max - 1)}…`;
    }

    /**
     * What a refusal shows in the footnote: the label for its code, never the gate's sentence.
     *
     * @param entry - a folded entry.
     * @param t - the localized copy bound to this seat.
     * @returns the label, or `''` when the entry carries no code this file knows.
     */
    function refusalLabel(entry, t) {
      const code = typeof entry.code === 'string' ? entry.code : '';
      if (code === '' || !REFUSAL_CODES.includes(code)) return '';
      return t(`refusal.${code}`);
    }

    /**
     * One entry's sentence, in the two lengths the renderer needs.
     *
     * The shape is `<outcome> → <skill>：<what it says>`, e.g.
     * `已记下一条做法 → tool-recovery：先用 node --check 再提交`. An entry with nothing to
     * quote — a skill created, a curator run — stops after the outcome, and the sentence is
     * then exactly what it always was.
     *
     * The two lengths are two different texts for a refusal, not the same text cut twice: the
     * short one is the code's label and the long one is the gate's own sentence. A success is
     * one text cut at a clause boundary.
     *
     * @param entry - a folded entry.
     * @param t - the localized copy bound to this seat.
     * @param max - cut the lesson text at this many characters; `0` means "leave it whole".
     * @returns the sentence.
     */
    function sentence(entry, t, max) {
      const named = entry.name === '' ? t('name.unknown') : entry.name;
      let text = t(entry.failed === true ? `${entry.key}.failed` : entry.key, { name: named });
      const target = typeof entry.target === 'string' ? entry.target : '';
      const detail = typeof entry.detail === 'string' ? entry.detail.replace(/\s+/g, ' ').trim() : '';
      if (target !== '') text += t('detail.target', { name: target });
      // `max > 0` is what separates the tooltip from the line: the tooltip asks for the whole
      // thing, so it gets the gate's sentence even for a refusal.
      const shown = entry.failed === true && max > 0 ? (refusalLabel(entry, t) || clauseCut(detail, max)) : clauseCut(detail, max);
      if (shown !== '') text += t('detail.text', { text: shown });
      if (entry.count > 1) text += ` ×${entry.count}`;
      return text;
    }

    /**
     * The recap line for one completed turn.
     *
     * It reads nothing but `turn.data`, so it needs no hooks and costs nothing on the turns
     * that learned nothing. The `title` repeats the sentence UNCUT, because both a long skill
     * name and a long rule are ellipsized away in a one-line footnote.
     *
     * @param props - the tail owner's props plus the localized copy bound to this seat.
     * @returns the recap, or `null` when the turn left the library alone.
     */
    function LearnRecapTail({ turn, t }) {
      const entries = turn?.data?.get?.(KIND)?.entries;
      if (entries === undefined || entries.length === 0) return null;
      const children = [jsx('span', { style: LABEL_STYLE, children: t('label') }, 'label')];
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        children.push(jsx('span', { style: SEPARATOR_STYLE, 'aria-hidden': 'true', children: '·' }, `sep:${index}`));
        children.push(jsx('span', {
          style: { color: TONE_COLOR[entry.tone] },
          title: sentence(entry, t, 0),
          children: sentence(entry, t, DETAIL_MAX_CHARS),
        }, `entry:${index}`));
      }
      return jsxs('div', { 'data-dsh-learn-recap': 'true', style: ROOT_STYLE, children });
    }


    // ------------------------------------------------------------------ the panel
    //
    // A sidebar surface for the learning loop: one row per skill with its consent
    // toggle, its pending proposals and when it was last written, plus the diff of a
    // proposal before it is applied.
    //
    // WHY THIS LIVES IN ONE FILE WITH THE RECAP
    //
    // A plugin's browser half is ONE bundle (`exports["./client"]`), and its only legal
    // relative request is `./client.<name>.js` — a build-emitted chunk this package has
    // no build step to produce (`dsh-client-modules/src/chunks.ts`: the module system
    // "accepts only matching `chunk` registrations and `./client.<name>.js` requests").
    // So a second source file could not be loaded, and the panel is a section of this
    // file. It is a separate CONCERN, not a separate module: nothing below touches the
    // recap's fold, and the recap works whether or not the panel's remote ever mounts.
    //
    // WHAT THIS HALF OWES THE HOST FACE
    //
    // 1. The descriptor table is a WIRE CONTRACT and it is duplicated here. The frame
    //    hands a factory only `require`, so this file cannot import `lib/face.js`.
    //    `PANEL_INVOCATIONS` below must stay deep-equal to that module's export, and
    //    `scripts/client-check.mjs` imports the host table and asserts it.
    // 2. `$mount` must be awaited before `remote.learnPanel` exists; the mount is what
    //    installs the namespace service. Mounting is optional: a host without `remote`
    //    simply never shows the panel, and the recap is unaffected.
    // 3. Every answer is unwrapped TWICE: the Remote carrier answers `{ok, value}` and
    //    the payload inside is the face's own `{ok, reason, message}`. A transport
    //    failure, a refusal and a success are three different states, and the panel
    //    never renders one as another (a refusal shown as "empty library" would hide a
    //    broken host; a transport failure shown as a refusal would invent a reason).
    // 4. Arguments are POSITIONAL. The generated client builds the named wire object
    //    itself, from the descriptor's parameter order, and asserts the arity — so
    //    `setAdopted('name', true)` reaches the host as `{name, adopted}`. Passing an
    //    object instead throws `expected 2 argument(s), got 1` inside the gateway
    //    before any bytes move. `adopted` is always a real boolean; the host refuses
    //    anything else with `bad-request`, deliberately (`"true"` would read as a
    //    withdrawal).

    /** The package the host face registered, and the namespace its service is under. */
    const PANEL_PACKAGE = 'dsh-skillwright';
    const PANEL_NS = 'learnPanel';

    /**
     * The `main` panel key and the `sidebar.panellist` list id. They must be the SAME
     * string: the sidebar row addresses a main panel by id, and a row whose id matches
     * no `main` registration is an icon that opens nothing.
     */
    const PANEL_ID = 'learnPanel';

    /**
     * The host face's descriptor table, verbatim (`lib/face.js` `PANEL_INVOCATIONS`).
     *
     * `scripts/client-check.mjs` imports the host copy and requires these to be
     * deep-equal — a drifted copy fails at `$mount` in the browser and is invisible to
     * every host-side test, which is exactly the class of bug the exported table exists
     * to prevent. The codec is the strict identity codec the gateway demands (see
     * `lib/face.js` `JSON_CODEC`); `src-json` would register on the host and then
     * refuse to mount here.
     */
    const PANEL_CODEC = Object.freeze({
      mode: 'strict',
      typeSymbol: 'dsh-skillwright#json',
      create: () => ({ parse: (value) => value }),
    });
    function panelParameter(name, description, optional) {
      return Object.freeze({
        name,
        wire: name,
        description,
        source: 'json',
        ...(optional === true ? { acceptsUndefined: true } : {}),
        codec: PANEL_CODEC,
      });
    }
    function panelEndpoint(method, parameters, description) {
      return Object.freeze({
        id: `${PANEL_PACKAGE}#${PANEL_NS}/${method}`,
        service: PANEL_NS,
        namespace: PANEL_NS,
        method,
        description,
        invocation: Object.freeze({ kind: 'direct' }),
        parameters: Object.freeze(parameters),
        result: PANEL_CODEC,
      });
    }
    const PANEL_INVOCATIONS = Object.freeze([
      panelEndpoint('list', [], 'One row per skill on disk, with the three axes the panel keeps apart: adoption, ownership and authorship.'),
      panelEndpoint(
        'setAdopted',
        [panelParameter('name', 'the skill to toggle.'), panelParameter('adopted', 'the wanted consent state; a boolean, not a verb.')],
        'Grant or withdraw consent for one skill to receive proposals. Idempotent: repeating a toggle reports the resulting state.',
      ),
      panelEndpoint(
        'setAutoLearn',
        [panelParameter('name', 'the skill to toggle.'), panelParameter('enabled', 'the wanted auto-learn state; a boolean, not a verb.')],
        'Grant or withdraw permission for the loop to APPLY its own proposals to one skill without asking. Requires adoption; a skill that is not adopted is refused.',
      ),
      panelEndpoint('listProposals', [], 'The proposal queue, with the unified diff the panel shows and the target\u2019s consent at read time.'),
      panelEndpoint('approveProposal', [panelParameter('id', 'the proposal id from `listProposals`.')],
        'Apply a proposed diff as a textual patch to its skill. The store re-checks the base hash, consent and the linter; every verdict is passed through.'),
      panelEndpoint('rejectProposal',
        [panelParameter('id', 'the proposal id from `listProposals`.'), panelParameter('reason', 'why it was rejected; recorded on the row.', true)],
        'Reject a proposal. Repeating the call answers `alreadyRejected`; an applied proposal cannot be rejected.'),
    ]);

    /**
     * Unwrap one Remote answer, twice, into exactly one of three states.
     *
     * `carrier` is what `ctx.remote.<ns>.<method>()` resolves to: `{ok: true, value}`
     * or `{ok: false, error}`. `value` is the face's payload: `{ok: true, ...}` or
     * `{ok: false, reason, message}`. Nothing else is assumed — a `null` carrier, a
     * missing payload or a payload that is not an object are transport failures, not
     * successes with missing fields.
     *
     * @param carrier - the Remote carrier value.
     * @returns `{kind:'ok', payload}` | `{kind:'refused', reason, message}` |
     *   `{kind:'transport', code, message}`.
     */
    function unwrapPanelAnswer(carrier) {
      const error = carrier && carrier.error ? carrier.error : null;
      if (!carrier || carrier.ok !== true) {
        return {
          kind: 'transport',
          code: String((error && error.code) || 'gateway/internal'),
          message: String((error && error.message) || ''),
        };
      }
      const payload = carrier.value;
      if (!payload || typeof payload !== 'object') {
        return { kind: 'transport', code: 'gateway/internal', message: 'the payload was not an object' };
      }
      if (payload.ok !== true) {
        return {
          kind: 'refused',
          reason: String(payload.reason || 'unknown'),
          message: String(payload.message || ''),
        };
      }
      return { kind: 'ok', payload };
    }

    /**
     * The four calls the panel makes, over one mounted namespace.
     *
     * Every method answers a `unwrapPanelAnswer` result and never throws: a mounted
     * namespace whose transport died rejects or throws, and a panel that let that
     * escape would blank its slot instead of saying what happened.
     *
     * Arguments are positional with the descriptor's arity. `reason` is passed as
     * `undefined` when there is none; the generated client drops an undefined value
     * from the wire object, and the descriptor marks it optional
     * (`acceptsUndefined`), so the host accepts the shorter object.
     */
    function createPanelApi(remote) {
      const invoke = async (method, values) => {
        const call = remote && typeof remote[method] === 'function' ? remote[method] : null;
        if (call === null) {
          return { kind: 'transport', code: 'gateway/internal', message: `${PANEL_NS}/${method} is not mounted` };
        }
        let carrier;
        try {
          carrier = await call.apply(remote, values);
        } catch (error) {
          return { kind: 'transport', code: 'gateway/internal', message: error && error.message ? error.message : String(error) };
        }
        return unwrapPanelAnswer(carrier);
      };
      return {
        /** Both reads at once; each keeps its own failure so one cannot hide the other. */
        async load() {
          const [skills, proposals] = await Promise.all([invoke('list', []), invoke('listProposals', [])]);
          return { skills, proposals };
        },
        setAdopted: (name, adopted) => invoke('setAdopted', [String(name), adopted === true]),
        setAutoLearn: (name, enabled) => invoke('setAutoLearn', [String(name), enabled === true]),
        approve: (id) => invoke('approveProposal', [String(id)]),
        reject: (id, reason) => invoke('rejectProposal', [String(id), typeof reason === 'string' && reason !== '' ? reason : undefined]),
      };
    }

    /**
     * The four filters, in the order the panel shows them. `test` decides membership
     * from a row that was already reduced to `{adopted, pending}` — the badge count is
     * the same number the row prints, so a filter can never disagree with the badge
     * beside it.
     */
    const PANEL_FILTERS = Object.freeze([
      Object.freeze({ id: 'all', test: () => true }),
      Object.freeze({ id: 'adopted', test: (row) => row.adopted === true }),
      Object.freeze({ id: 'unadopted', test: (row) => row.adopted !== true }),
      Object.freeze({ id: 'hasProposals', test: (row) => row.pending > 0 }),
    ]);

    /**
     * True when `name` starts with `prefix`, case-insensitively.
     *
     * A family is a name PREFIX and nothing cleverer: `dsh-` selects every `dsh-*`
     * skill, and an empty prefix selects nothing (not everything) — a bulk write that
     * a half-typed query widens to the whole library is not a bulk write anyone asked
     * for.
     */
    function inPanelFamily(name, prefix) {
      const wanted = String(prefix || '').trim().toLowerCase();
      if (wanted === '') return false;
      return String(name || '').toLowerCase().startsWith(wanted);
    }

    /**
     * The skill names one bulk action would write.
     *
     * Both bulk paths (the master switch and the family adopt) are the same question
     * with a different predicate: which skills are NOT already in the state I am about
     * to put them in? Answering it here, as a pure function of the rows the panel holds,
     * is what makes "the master switch touches every skill" and "the family adopt touches
     * only its prefix" testable without a hook runtime — and it is the rule, so a change
     * to it is a change in one place.
     *
     * @param skills - the `list` rows the panel is showing.
     * @param wanted - the consent state the bulk action writes.
     * @param prefix - a name prefix; `null` means "every skill" (the master switch),
     *   and a prefix that matches nothing selects nothing (`inPanelFamily` refuses an
     *   empty one, so a half-typed query cannot widen a bulk write to the library).
     * @returns the names to write, in list order.
     */
    function panelBatchTargets(skills, wanted, prefix) {
      // `null` is the master switch's "everything"; every string is a prefix, and
      // `inPanelFamily` is the only thing that decides whether a name matches one. The
      // two intents are kept apart HERE because folding them together is what makes an
      // empty query adopt the library.
      const everySkill = prefix === null || prefix === undefined;
      return (Array.isArray(skills) ? skills : [])
        .filter((row) => row && typeof row.name === 'string' && row.name !== '')
        .filter((row) => everySkill || inPanelFamily(row.name, prefix))
        .filter((row) => (row.adopted === true) !== (wanted === true))
        .map((row) => row.name);
    }

    /**
     * What a bulk write actually did, from the per-call answers.
     *
     * A bulk write is N sequential round trips against a per-write store lock, so a
     * partial outcome is ORDINARY, not exceptional: one `locked` or one `missing` in the
     * middle of 243 is expected. That is exactly why the summary cannot be a single
     * "changed" count — `changed: 200` of 243 printed as success is a lie with a number
     * attached. The first refusal's `reason` travels with the summary so the notice can
     * say WHY, the same way every single-row mutator does.
     *
     * A transport failure (the carrier's `ok:false`) is a failure here too, but it has no
     * face-level `reason`, so it reports the gateway's `code` and is distinguished by
     * `transport: true` — the notice can then say the connection died rather than
     * inventing a store verdict the host never gave.
     *
     * @param answers - one `unwrapPanelAnswer` result per attempted write, in order.
     * @returns `{changed, failed, reason, message, transport}`.
     */
    function panelBulkSummary(answers) {
      const list = Array.isArray(answers) ? answers : [];
      let changed = 0;
      let failed = 0;
      let reason = null;
      let message = null;
      let transport = false;
      for (const answer of list) {
        if (answer && answer.kind === 'ok') { changed += 1; continue; }
        failed += 1;
        if (reason !== null) continue;
        if (answer && answer.kind === 'refused') {
          reason = String(answer.reason || 'unknown');
          message = String(answer.message || '');
        } else {
          transport = true;
          reason = String((answer && answer.code) || 'gateway/internal');
          message = String((answer && answer.message) || '');
        }
      }
      return { changed, failed, reason, message, transport };
    }

    /**
     * The notice a bulk write earns, strictly from what the writes answered.
     *
     * Three states, never two: nothing to do, everything landed, or a partial result that
     * NAMES the refusal. The third is the one that matters — a bulk write against a
     * per-write lock fails in the middle routinely, and reporting that as "adopted every
     * skill" would be the exact defect this panel exists to not have.
     *
     * @param summary - `panelBulkSummary`'s result.
     * @param t - the `learnPanel` translate function.
     * @param progressKey - `notice.masterOn` / `notice.masterOff` / `notice.family`.
     * @param params - extra template params for the success sentence.
     * @returns the notice to show.
     */
    function panelBulkNotice(summary, t, progressKey, params = {}) {
      if (summary.changed === 0 && summary.failed === 0) {
        return { key: 'notice.masterNoop', text: t('notice.masterNoop') };
      }
      if (summary.failed === 0) {
        return { key: progressKey, text: t(progressKey, { ...params, count: summary.changed }) };
      }
      // A transport failure says the connection died instead of borrowing the host's
      // vocabulary for a verdict the host never gave.
      const reason = summary.transport ? t('notice.transportReason', { code: summary.reason }) : String(summary.reason);
      return {
        key: summary.changed > 0 ? 'notice.partial' : 'notice.partialNone',
        text: summary.changed > 0
          ? t('notice.partial', { changed: summary.changed, failed: summary.failed, reason })
          : t('notice.partialNone', { failed: summary.failed, reason }),
      };
    }

    /** A value the panel can print, or `null` — never `undefined`, never a throw. */
    function panelText(value) {
      return typeof value === 'string' && value !== '' ? value : null;
    }

    /** An ISO stamp as a short local `YYYY-MM-DD HH:mm`, or `null` when unusable. */
    function panelWhen(value) {
      const text = panelText(value);
      if (text === null) return null;
      const at = Date.parse(text);
      if (!Number.isFinite(at)) return null;
      const date = new Date(at);
      const pad = (number) => String(number).padStart(2, '0');
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    /**
     * One skill row, reduced to what the panel prints.
     *
     * Every field is read defensively: this is data from the host, and a shape the
     * loader did not promise must render as a plain row rather than throw and blank the
     * whole slot. The three axes stay apart — `adopted` is consent, `managed` is who
     * wrote the file, `archivable` is authorship — and `owner: null` with
     * `adopted: false` is an ordinary user-written skill, not an error and not
     * "unknown".
     *
     * @param row - one `list` row.
     * @param proposals - every proposal, to attach this skill's queue.
     * @returns the row the renderer uses.
     */
    function panelSkill(row, proposals) {
      const name = String((row && row.name) || '');
      const pending = Math.max(0, Number(row && row.pendingProposals) || 0);
      const mine = proposals.filter((item) => item.name === name);
      return {
        name,
        description: panelText(row && row.description),
        adopted: row && row.adopted === true,
        managed: row && row.managed === true,
        // Display only. The panel has NO archive action: the curator owns archiving,
        // and `archivable` exists so the row can explain itself, not so a button can
        // act on it.
        archivable: row && row.archivable === true,
        protected: row && row.protected === true,
        owner: panelText(row && row.owner),
        createdBy: panelText(row && row.createdBy),
        adoptedAt: panelWhen(row && row.adoptedAt),
        lastWrite: panelWhen(row && row.lastWrite),
        pending,
        proposals: mine,
      };
    }

    /**
     * One proposal, reduced to what the panel prints, with the verdict the panel must
     * not let the owner misread.
     *
     * `approvable` is the ONLY switch behind the Approve button. An expired proposal
     * cannot be applied by anything — the face's descriptor has no `allowExpired` and
     * neither does the tool surface — so the button is disabled and the row says so,
     * instead of offering a click that can only refuse. `stale` is inert: it gets no
     * button at all, because nothing in the design reacts to one.
     *
     * @param row - one `listProposals` row.
     * @returns the proposal the renderer uses.
     */
    function panelProposal(row) {
      const status = String((row && row.status) || 'pending');
      const expired = row && row.expired === true;
      const pending = status === 'pending';
      return {
        id: String((row && row.id) || ''),
        name: String((row && row.name) || ''),
        status,
        expired,
        stale: status === 'stale',
        applied: status === 'applied',
        rejected: status === 'rejected',
        pending,
        // The ONLY switch behind Approve. An expired proposal cannot be applied by
        // anything — the face's descriptor has no `allowExpired` and neither does the
        // tool surface — so the control is rendered DISABLED beside the sentence that
        // says why, rather than omitted: an owner who filed it can still see that
        // approving is the thing that closed, and still reject it.
        approvable: pending && !expired,
        // Reject stays available while the row is still pending, expired or not: the
        // store only refuses to reject an APPLIED proposal, so a settled row
        // (`stale`, `applied`, `rejected`) gets no actions at all.
        interactive: pending,
        diff: String((row && row.diff) || ''),
        rationale: panelText(row && row.rationale),
        evidence: Array.isArray(row && row.evidence) ? row.evidence.map(String).slice(0, 10) : [],
        createdAt: panelWhen(row && row.createdAt),
        ageDays: Math.max(0, Number(row && row.ageDays) || 0),
        expiryDays: Math.max(0, Number(row && row.expiryDays) || 0),
        rejectReason: panelText(row && row.rejectReason),
        // Consent is re-read at apply time, so the panel shows the same fact the apply
        // will decide on. A withdrawn skill is a reason the click will refuse.
        targetAdopted: row && row.targetAdopted === true,
        targetArchivable: row && row.targetArchivable === true,
      };
    }

    /**
     * The pure model behind the panel: given the two reads and the view state, what
     * the panel shows.
     *
     * It is separated from the component so it can be driven directly by the check —
     * with 243 rows, with a never-recorded skill, with an expired proposal — without a
     * hook runtime. Nothing here throws on a malformed row: a row without a name is
     * dropped (the host never sends one), and every other field already went through
     * `panelSkill`/`panelProposal`, which normalize.
     *
     * @param input - `{skills, proposals, filter, prefix}` from the host reads.
     * @returns the rows to print, the counts to show, and the family preview.
     */
    function panelModel({ skills = [], proposals = [], filter = 'all', prefix = '' } = {}) {
      const cleanProposals = (Array.isArray(proposals) ? proposals : []).map(panelProposal).filter((item) => item.id !== '');
      const rows = (Array.isArray(skills) ? skills : [])
        .map((row) => panelSkill(row, cleanProposals))
        .filter((row) => row.name !== '');
      const active = PANEL_FILTERS.find((candidate) => candidate.id === filter) || PANEL_FILTERS[0];
      const shown = rows.filter((row) => active.test(row));
      const family = rows.filter((row) => inPanelFamily(row.name, prefix));
      return {
        rows: shown,
        all: rows,
        proposals: cleanProposals,
        filter: active.id,
        filters: PANEL_FILTERS.map((candidate) => ({
          id: candidate.id,
          count: rows.filter((row) => candidate.test(row)).length,
        })),
        counts: {
          total: rows.length,
          shown: shown.length,
          adopted: rows.filter((row) => row.adopted).length,
          pendingProposals: cleanProposals.filter((item) => item.pending && !item.expired).length,
        },
        prefix: String(prefix || ''),
        // `undefined` means "this prefix selects nothing", which is a different answer
        // from "the family is empty" only in copy, not in effect: both disable the
        // button. Keeping them apart lets the hint say which one it is.
        family: String(prefix || '').trim() === '' ? null : family.map((row) => row.name),
        familyAdopted: family.filter((row) => row.adopted).length,
      };
    }

    /** A button the check can find and inspect, in the markup the host patterns use. */
    function panelButton(key, label, options = {}) {
      return jsx('button', {
        type: 'button',
        'data-learn-action': key,
        ...(options.disabled === true ? { disabled: true } : {}),
        ...(options.title === undefined ? {} : { title: options.title }),
        ...(options.onClick === undefined ? {} : { onClick: options.onClick }),
        ...(options.pressed === undefined ? {} : { 'aria-pressed': options.pressed }),
        style: options.style === undefined ? PANEL_BUTTON_STYLE : options.style,
        children: label,
      }, key);
    }

    const PANEL_ROOT_STYLE = Object.freeze({
      display: 'flex',
      flexDirection: 'column',
      gap: '12px',
      minWidth: '0',
      padding: '16px',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: '13px',
      lineHeight: '20px',
      height: '100%',
      boxSizing: 'border-box',
      overflowY: 'auto',
    });
    const PANEL_HEADER_STYLE = Object.freeze({ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' });
    const PANEL_TITLE_STYLE = Object.freeze({ margin: '0', fontSize: '16px', fontWeight: '500', lineHeight: '24px', flex: '1 1 auto' });
    const PANEL_SUBTITLE_STYLE = Object.freeze({ margin: '0', color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px', lineHeight: '18px' });
    const PANEL_ROW_STYLE = Object.freeze({
      display: 'flex',
      alignItems: 'flex-start',
      gap: '12px',
      padding: '10px 12px',
      border: '0.5px solid var(--dsw-alias-border-l3)',
      borderRadius: 'var(--dsw-radius-md)',
      background: 'var(--dsw-alias-bg-layer-1)',
      minWidth: '0',
    });
    const PANEL_NAME_STYLE = Object.freeze({ fontFamily: 'var(--ds-font-family-code)', fontSize: '13px', lineHeight: '20px' });
    const PANEL_META_STYLE = Object.freeze({ color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px', lineHeight: '18px', display: 'flex', gap: '10px', flexWrap: 'wrap' });
    const PANEL_BUTTON_STYLE = Object.freeze({
      height: '28px',
      padding: '0 10px',
      color: 'var(--dsw-alias-label-primary)',
      background: 'var(--dsw-alias-bg-base)',
      border: '0.5px solid var(--dsw-alias-border-l2)',
      borderRadius: 'var(--dsw-radius-md)',
      cursor: 'pointer',
      font: 'inherit',
      fontSize: '12px',
      lineHeight: '18px',
    });
    const PANEL_DIFF_STYLE = Object.freeze({
      margin: '0',
      padding: '10px 12px',
      background: 'var(--dsw-alias-markdown-code-block)',
      borderRadius: 'var(--dsw-radius-md)',
      fontFamily: 'var(--ds-font-family-code)',
      fontSize: '12px',
      lineHeight: '18px',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
      maxHeight: '320px',
      overflowY: 'auto',
    });
    const PANEL_BADGE_STYLE = Object.freeze({
      display: 'inline-flex',
      alignItems: 'center',
      height: '18px',
      padding: '0 6px',
      borderRadius: 'var(--dsw-radius-sm)',
      fontSize: '11px',
      lineHeight: '18px',
      background: 'var(--dsw-alias-state-business-tertiary)',
      color: 'var(--dsw-alias-state-business-primary)',
    });
    const PANEL_ADOPTED_STYLE = Object.freeze({ ...PANEL_BADGE_STYLE, background: 'var(--dsw-alias-state-success-tertiary)', color: 'var(--dsw-alias-state-success-primary)' });
    const PANEL_IDLE_BADGE_STYLE = Object.freeze({ ...PANEL_BADGE_STYLE, background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-tertiary)' });
    const PANEL_WARN_STYLE = Object.freeze({ ...PANEL_BADGE_STYLE, background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)' });
    const PANEL_ERROR_BOX_STYLE = Object.freeze({
      margin: '0',
      padding: '10px 12px',
      borderRadius: 'var(--dsw-radius-md)',
      background: 'var(--dsw-alias-state-error-secondary)',
      color: 'var(--dsw-alias-state-error-primary)',
      fontSize: '12px',
      lineHeight: '18px',
      overflowWrap: 'anywhere',
    });
    const PANEL_NOTICE_BOX_STYLE = Object.freeze({
      margin: '0',
      padding: '8px 12px',
      borderRadius: 'var(--dsw-radius-md)',
      background: 'var(--dsw-alias-bg-layer-2)',
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: '12px',
      lineHeight: '18px',
      overflowWrap: 'anywhere',
    });
    const PANEL_EMPTY_STYLE = Object.freeze({ padding: '32px 12px', textAlign: 'center', color: 'var(--dsw-alias-label-tertiary)' });

    /**
     * The sidebar rail icon.
     *
     * A `sidebar.panellist` entry renders this in place of the panel: a `size`-square
     * mark, nothing else. It is deliberately stateless — a throwing icon would blank
     * the rail entry, and the rail is how the panel is reached at all.
     *
     * @param props - `{size}` from the sidebar.
     * @returns the icon.
     */
    function LearnPanelIcon({ size }) {
      const edge = Number(size) > 0 ? Number(size) : 20;
      return jsxs('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 20 20',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
        children: [
          jsx('path', {
            d: 'M3.5 4.5h13M3.5 10h8M3.5 15.5h10.5',
            stroke: 'currentColor',
            strokeWidth: '1.4',
            strokeLinecap: 'round',
          }, 'lines'),
          jsx('circle', { cx: '16', cy: '14.5', r: '2.4', stroke: 'currentColor', strokeWidth: '1.4' }, 'dial'),
        ],
      }, 'icon');
    }

    /**
     * One proposal, with the diff the owner is being asked about.
     *
     * The verdict line is the honest part: an expired proposal says it cannot be
     * applied and why, a stale one says nothing is pending, and an applied or rejected
     * one says which it was. Only a pending, unexpired proposal gets an Approve button,
     * and Reject is offered exactly when Approve is (a rejected proposal is a settled
     * one, and re-rejecting it would be asking the store to settle it twice).
     *
     * @param props - `{proposal, t, busy, onApprove, onReject}`.
     * @returns the detail block.
     */
    function PanelProposalCard({ proposal, t, busy, onApprove, onReject }) {
      // Same rule as the row: this component must render whatever the row hands it. The
      // model normalizes every field, but a `proposals` array the host did not promise can
      // still yield a null here, and throwing would blank the panel's whole slot.
      const item = proposal && typeof proposal === 'object' ? proposal : {};
      const meta = [];
      meta.push(jsx('span', { children: t('detail.id', { id: String(item.id ?? '') }) }, 'id'));
      if (item.createdAt) meta.push(jsx('span', { children: t('detail.created', { when: String(item.createdAt) }) }, 'created'));
      meta.push(jsx('span', { children: t('detail.age', { days: Number(item.ageDays) || 0 }) }, 'age'));

      const verdict = [];
      if (item.expired) {
        verdict.push(jsx('p', {
          'data-learn-verdict': 'expired',
          style: { ...PANEL_WARN_STYLE, height: 'auto', padding: '6px 8px', lineHeight: '18px', display: 'block' },
          children: t('detail.expired', { days: Number(item.ageDays) || 0, limit: Number(item.expiryDays) || 0 }),
        }, 'expired'));
      }
      if (item.stale) {
        verdict.push(jsx('p', { 'data-learn-verdict': 'stale', style: PANEL_SUBTITLE_STYLE, children: t('detail.stale') }, 'stale'));
      }
      if (item.applied) {
        verdict.push(jsx('p', { 'data-learn-verdict': 'applied', style: PANEL_SUBTITLE_STYLE, children: t('detail.applied') }, 'applied'));
      }
      if (item.rejected) {
        verdict.push(jsx('p', {
          'data-learn-verdict': 'rejected',
          style: PANEL_SUBTITLE_STYLE,
          children: item.rejectReason ? t('detail.rejectedWith', { reason: String(item.rejectReason) }) : t('detail.rejected'),
        }, 'rejected'));
      }
      if (item.interactive && !item.targetAdopted) {
        verdict.push(jsx('p', { 'data-learn-verdict': 'unadopted', style: PANEL_SUBTITLE_STYLE, children: t('detail.targetUnadopted') }, 'unadopted'));
      }

      const proposalId = String(item.id ?? '');
      const actions = item.interactive
        ? [
          panelButton('approve', busy === 'approve' ? t('detail.approving') : t('detail.approve'), {
            disabled: busy !== null || item.approvable !== true,
            title: item.approvable === true ? t('detail.approveHint') : t('detail.approveBlocked'),
            onClick: () => onApprove(proposalId),
          }),
          panelButton('reject', busy === 'reject' ? t('detail.rejecting') : t('detail.reject'), {
            disabled: busy !== null,
            onClick: () => onReject(proposalId),
          }),
        ]
        : [];

      return jsxs('div', {
        'data-learn-proposal': proposalId,
        style: { ...PANEL_ROW_STYLE, flexDirection: 'column', gap: '8px', background: 'var(--dsw-alias-bg-layer-2)' },
        children: [
          jsxs('div', { style: PANEL_META_STYLE, children: meta }, 'meta'),
          ...verdict,
          ...(item.rationale ? [jsx('p', { style: PANEL_SUBTITLE_STYLE, children: String(item.rationale) }, 'rationale')] : []),
          jsx('pre', {
            'data-learn-diff': proposalId,
            style: PANEL_DIFF_STYLE,
            children: typeof item.diff === 'string' ? item.diff : '',
          }, 'diff'),
          ...(actions.length > 0 ? [jsxs('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' }, children: actions }, 'actions')] : []),
        ],
      }, `proposal:${proposalId}`);
    }

    /**
     * One skill row.
     *
     * The adopt toggle is a real `<input type="checkbox" role="switch">`: it carries the
     * state the host reports (`adopted`), and clicking it passes a real boolean. A
     * pending count is only printed when there is one, so a row with nothing waiting
     * does not read as a row with zero.
     *
     * @param props - `{row, t, open, busy, onAdopt, onToggle}`.
     * @returns the row, with its proposals when expanded.
     */
    function PanelSkillRow({ row, t, open, busy, onAdopt, onAutoLearn, onApprove, onReject, onOpen }) {
      // Every field is read through a normalizer, so this component renders a row the
      // host never promised (a null, a number, a row with no `proposals` array) instead
      // of throwing and blanking the panel's whole slot. The model already normalizes
      // what it passes down; this makes the COMPONENT defensible on its own, because the
      // claim is "every row shape renders", not "every shape the model happens to emit".
      const skill = row && typeof row === 'object' ? row : {};
      const name = typeof skill.name === 'string' ? skill.name : '';
      const description = typeof skill.description === 'string' && skill.description !== '' ? skill.description : null;
      const adopted = skill.adopted === true;
      // The second switch. It is only ever true for an adopted skill, but the
      // COMPONENT must not assume that: it renders what the row says and gates the
      // control on `adopted`, so a host that answered out of order cannot produce
      // a row with a clickable auto-learn on an unadopted skill.
      const autoLearn = adopted && skill.autoLearn === true;
      const pending = Number.isFinite(Number(skill.pending)) ? Number(skill.pending) : 0;
      const archivable = skill.archivable === true;
      const isProtected = skill.protected === true;
      const lastWrite = typeof skill.lastWrite === 'string' && skill.lastWrite !== '' ? skill.lastWrite : null;
      const pendingProposals = Array.isArray(skill.proposals) ? skill.proposals : [];
      const meta = [];
      meta.push(jsx('span', {
        'data-learn-consent': adopted ? 'adopted' : 'unadopted',
        style: adopted ? PANEL_ADOPTED_STYLE : PANEL_IDLE_BADGE_STYLE,
        children: adopted ? t('row.adopted') : t('row.unadopted'),
      }, 'consent'));
      if (autoLearn) {
        meta.push(jsx('span', { 'data-learn-autolearn': 'on', style: PANEL_ADOPTED_STYLE, title: t('row.autoLearnHint'), children: t('row.autoLearn') }, 'autoLearn'));
      }
      if (pending > 0) {
        meta.push(jsx('span', { 'data-learn-pending': pending, style: PANEL_BADGE_STYLE, children: t('row.pending', { count: pending }) }, 'pending'));
      }
      if (archivable) {
        // Informational, never an action: this plugin authored the file, which is the
        // curator's test for archiving later. There is no archive button here.
        meta.push(jsx('span', { 'data-learn-archivable': 'true', style: PANEL_IDLE_BADGE_STYLE, title: t('row.archivableHint'), children: t('row.archivable') }, 'archivable'));
      }
      if (isProtected) {
        meta.push(jsx('span', { style: PANEL_IDLE_BADGE_STYLE, children: t('row.protected') }, 'protected'));
      }
      meta.push(jsx('span', {
        style: { marginLeft: 'auto' },
        children: lastWrite !== null ? t('row.lastWrite', { when: lastWrite }) : t('row.never'),
      }, 'lastWrite'));

      const children = [
        jsxs('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '0', flex: '1 1 auto' }, children: [
          jsx('span', { 'data-learn-name': name, style: PANEL_NAME_STYLE, children: name }, 'name'),
          ...(description !== null ? [jsx('span', { 'data-learn-description': description, style: PANEL_SUBTITLE_STYLE, children: description }, 'description')] : []),
        ] }, 'text'),
        jsxs('label', {
          // `busy` is a STRING sentinel ('refresh', `adopt:<name>`, 'master', 'family')
          // while a write is in flight and `null` otherwise — never a boolean, so
          // `busy === true` was dead and the toggle stayed clickable during a write.
          style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 'none', cursor: busy !== null ? 'progress' : 'pointer' },
          children: [
            jsx('input', {
              type: 'checkbox',
              role: 'switch',
              'data-learn-toggle': name,
              'aria-label': t('row.toggle', { name }),
              checked: adopted,
              disabled: busy !== null,
              // The wanted state is the OPPOSITE of the current one: the toggle asks the
              // host to change the state, it does not re-send what is already there.
              onChange: () => onAdopt(name, adopted !== true),
            }, 'input'),
            jsx('span', { style: PANEL_SUBTITLE_STYLE, children: t('row.adopt') }, 'label'),
          ],
        }, 'toggle'),
        jsxs('label', {
          title: adopted ? t('row.autoLearnHint') : t('row.autoLearnNeedsAdopt'),
          style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 'none', cursor: adopted && busy === null ? 'pointer' : 'not-allowed', opacity: adopted ? 1 : 0.45 },
          children: [
            jsx('input', {
              type: 'checkbox',
              role: 'switch',
              'data-learn-autolearn-toggle': name,
              'aria-label': t('row.autoLearnToggle', { name }),
              checked: autoLearn,
              // Disabled until adopted: the host refuses it anyway, and a control
              // that can only fail is worse than one that says why it is inert.
              disabled: !adopted || busy !== null,
              onChange: () => onAutoLearn(name, autoLearn !== true),
            }, 'input'),
            jsx('span', { style: PANEL_SUBTITLE_STYLE, children: t('row.autoLearnLabel') }, 'label'),
          ],
        }, 'autoLearnToggle'),
        ...(pendingProposals.length > 0
          ? [panelButton('toggle-detail', open ? t('row.collapse') : t('row.expand', { count: pendingProposals.length }), {
            pressed: open,
            onClick: () => onOpen(name),
          })]
          : []),
      ];

      return jsxs('div', {
        'data-learn-skill': name,
        'data-learn-adopted': adopted ? 'true' : 'false',
        'data-learn-archivable': archivable ? 'true' : 'false',
        style: { ...PANEL_ROW_STYLE, flexDirection: 'column', gap: '8px' },
        children: [
          jsxs('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '12px', minWidth: '0' }, children }, 'head'),
          jsx('div', { style: PANEL_META_STYLE, children: meta }, 'meta'),
          ...(open ? pendingProposals.map((proposal) => jsx(PanelProposalCard, {
            proposal,
            t,
            busy,
            onApprove,
            onReject,
          }, String(proposal && proposal.id))) : []),
        ],
      }, name);
    }

    /**
     * The panel's body, as a pure function of the model.
     *
     * No hooks, no effects, no timers: everything it can do is already described by
     * `model` and the callbacks. That is what makes every state renderable in a test
     * (empty, 243 rows, a proposal, an expired one, a malformed row) without a hook
     * runtime, which is the only way "every row shape must render defensively" can be
     * checked rather than claimed.
     *
     * @param props - `{model, t, view, onFilter, onPrefix, onMaster, onFamily, onAdopt,
     *   onToggle, onRetry, busy}`.
     * @returns the panel markup.
     */
    function PanelBody({ model, t, view, onFilter, onPrefix, onMaster, onFamily, onAdopt, onAutoLearn, onApprove, onReject, onOpen, onRetry, busy }) {
      const masterOn = model.counts.total > 0 && model.counts.adopted === model.counts.total;
      const header = jsxs('div', { style: PANEL_HEADER_STYLE, children: [
        jsxs('div', { style: { minWidth: '0', flex: '1 1 auto' }, children: [
          jsx('h2', { style: PANEL_TITLE_STYLE, children: t('panel.title') }, 'title'),
          jsx('p', { style: PANEL_SUBTITLE_STYLE, children: t('panel.subtitle') }, 'subtitle'),
        ] }, 'text'),
        jsxs('label', {
          style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 'none', cursor: busy !== null ? 'progress' : 'pointer' },
          children: [
            jsx('input', {
              type: 'checkbox',
              role: 'switch',
              'data-learn-master': 'true',
              'aria-label': t('master.label'),
              checked: masterOn,
              disabled: busy !== null || model.counts.total === 0,
              onChange: () => onMaster(masterOn !== true),
            }, 'input'),
            jsx('span', { style: PANEL_SUBTITLE_STYLE, children: t('master.label') }, 'label'),
          ],
        }, 'master'),
        panelButton('refresh', busy === 'refresh' ? t('action.refreshing') : t('action.refresh'), {
          disabled: busy !== null,
          onClick: () => onRetry(),
        }),
      ] }, 'header');

      const filterStrip = jsxs('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' }, children: model.filters.map((entry) => panelButton(
        `filter:${entry.id}`,
        t(`filter.${entry.id}`, { count: entry.count }),
        { pressed: model.filter === entry.id, onClick: () => onFilter(entry.id) },
      )) }, 'filters');

      const bulk = jsxs('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }, children: [
        jsx('input', {
          type: 'text',
          'data-learn-prefix': 'true',
          'aria-label': t('bulk.label'),
          placeholder: t('bulk.placeholder'),
          value: model.prefix,
          onChange: (event) => onPrefix(event && event.target ? String(event.target.value || '') : ''),
          style: {
            height: '28px',
            padding: '0 8px',
            minWidth: '160px',
            flex: '1 1 160px',
            color: 'var(--dsw-alias-label-primary)',
            background: 'var(--dsw-alias-bg-base)',
            border: '0.5px solid var(--dsw-alias-border-l2)',
            borderRadius: 'var(--dsw-radius-md)',
            font: 'inherit',
            fontSize: '12px',
          },
        }, 'input'),
        panelButton('adopt-family', t('bulk.apply', { count: model.family === null ? 0 : model.family.length }), {
          disabled: busy !== null || model.family === null || model.family.length === 0 || model.familyAdopted === model.family.length,
          title: model.family === null ? t('bulk.hintEmpty') : t('bulk.hint'),
          onClick: () => onFamily(model.prefix),
        }),
      ] }, 'bulk');

      const body = [];
      if (view.error !== null) {
        body.push(jsxs('div', { 'data-learn-error': view.error.kind, style: PANEL_ERROR_BOX_STYLE, children: [
          jsx('p', { style: { margin: '0' }, children: view.error.kind === 'transport' ? t('error.transport') : t('error.refused', { reason: view.error.reason }) }, 'message'),
          ...(view.error.message !== '' ? [jsx('p', { style: { margin: '4px 0 0' }, children: view.error.message }, 'detail')] : []),
        ] }, 'error'));
      }
      if (view.proposalsError !== null) {
        body.push(jsx('p', { 'data-learn-error': 'proposals', style: PANEL_NOTICE_BOX_STYLE, children: t('error.proposals') }, 'proposals-error'));
      }
      if (view.notice !== null) {
        body.push(jsx('p', { 'data-learn-notice': view.notice.key, style: PANEL_NOTICE_BOX_STYLE, children: view.notice.text }, 'notice'));
      }

      // An empty RESULT is only "the library is empty" when the read SUCCEEDED. After a
      // failed read the rows are empty because there are no rows to show, not because
      // the library has none — printing `empty.noSkills` there would sell a broken
      // connection as an empty library, which is the one thing the panel must not do.
      if (model.rows.length === 0 && view.error === null) {
        body.push(jsx('p', {
          'data-learn-empty': view.loaded !== true ? 'loading' : model.all.length === 0 ? 'none' : 'filtered',
          style: PANEL_EMPTY_STYLE,
          children: view.loaded !== true ? t('empty.loading') : model.all.length === 0 ? t('empty.noSkills') : t('empty.filtered'),
        }, 'empty'));
      } else if (model.rows.length > 0) {
        body.push(jsxs('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, children: [
          jsx('p', { style: PANEL_SUBTITLE_STYLE, children: t('list.count', { shown: model.counts.shown, total: model.counts.total }) }, 'count'),
          ...model.rows.map((row) => jsx(PanelSkillRow, {
            row,
            t,
            open: view.open === row.name,
            busy,
            onAdopt,
            onAutoLearn,
            onApprove,
            onReject,
            onOpen,
          }, row.name)),
        ] }, 'rows'));
      }

      return jsxs('div', { 'data-dsh-learn-panel': 'true', style: PANEL_ROOT_STYLE, children: [header, filterStrip, bulk, ...body] }, 'panel');
    }

    /**
     * The `main` seat's component: the only stateful part of the panel.
     *
     * It owns the two reads, the filter, the prefix and the busy flag; the markup is
     * `PanelBody`'s, so what is drawn is a pure function of this state.
     *
     * @param props - the seat's props plus the injected `{api}`.
     * @returns the panel.
     */
    function LearnPanelPage({ t, api }) {
      const React = reactRuntime;
      const [state, setState] = React.useState({ loaded: false, skills: [], proposals: [], error: null, proposalsError: null });
      const [filter, setFilter] = React.useState('all');
      const [prefix, setPrefix] = React.useState('');
      const [open, setOpen] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [busy, setBusy] = React.useState(null);

      const refresh = React.useCallback(async () => {
        setBusy('refresh');
        const answer = await api.load();
        const error = answer.skills.kind === 'ok' ? null : answer.skills;
        setState({
          loaded: true,
          skills: answer.skills.kind === 'ok' ? (answer.skills.payload.skills || []) : [],
          proposals: answer.proposals.kind === 'ok' ? (answer.proposals.payload.proposals || []) : [],
          error,
          proposalsError: answer.proposals.kind === 'ok' ? null : answer.proposals,
        });
        setBusy(null);
      }, [api]);

      React.useEffect(() => { void refresh(); }, [refresh]);

      /** One consent write, with the store's own verdict reported verbatim. */
      const adopt = async (name, wanted) => {
        setBusy(`adopt:${name}`);
        const answer = await api.setAdopted(name, wanted);
        if (answer.kind === 'ok') {
          setState((previous) => ({
            ...previous,
            // Withdrawing adoption clears auto-learn in the same update, because the
            // store does it too — two permissions that disagree would be a bug.
            skills: previous.skills.map((row) => (row && row.name === name
              ? { ...row, adopted: answer.payload.adopted === true, autoLearn: answer.payload.adopted === true ? row.autoLearn === true : false }
              : row)),
          }));
          setNotice({ key: answer.payload.adopted ? 'notice.adopted' : 'notice.unadopted', text: t(answer.payload.adopted ? 'notice.adopted' : 'notice.unadopted', { name }) });
        } else {
          setNotice({ key: 'notice.failed', text: answer.kind === 'refused' ? t('notice.refused', { reason: answer.reason, message: answer.message }) : t('notice.transport') });
        }
        setBusy(null);
      };

      /**
       * One auto-learn write. Modelled on `adopt` on purpose: the store answers the
       * resulting state, so the row is set from the ANSWER rather than from what was
       * asked for — a refusal must not look like a success.
       */
      const setAutoLearn = async (name, wanted) => {
        setBusy(`autoLearn:${name}`);
        const answer = await api.setAutoLearn(name, wanted);
        if (answer.kind === 'ok') {
          setState((previous) => ({
            ...previous,
            skills: previous.skills.map((row) => (row && row.name === name ? { ...row, autoLearn: answer.payload.autoLearn === true } : row)),
          }));
          setNotice({ key: answer.payload.autoLearn ? 'notice.autoLearnOn' : 'notice.autoLearnOff', text: t(answer.payload.autoLearn ? 'notice.autoLearnOn' : 'notice.autoLearnOff', { name }) });
        } else {
          setNotice({ key: 'notice.failed', text: answer.kind === 'refused' ? t('notice.refused', { reason: answer.reason, message: answer.message }) : t('notice.transport') });
        }
        setBusy(null);
      };

      /** Approve one proposal, then re-read: the store may have changed more than one field. */
      const approve = async (id) => {
        setBusy('approve');
        const answer = await api.approve(id);
        setNotice(answer.kind === 'ok'
          ? { key: 'notice.approved', text: t('notice.approved', { name: answer.payload.name || id, hunks: Number(answer.payload.hunks) || 0 }) }
          : { key: 'notice.failed', text: answer.kind === 'refused' ? t('notice.refused', { reason: answer.reason, message: answer.message }) : t('notice.transport') });
        setBusy(null);
        await refresh();
      };

      /** Reject one proposal. The reason is the panel's own words, so it is honest. */
      const reject = async (id) => {
        setBusy('reject');
        const answer = await api.reject(id, t('detail.rejectReason'));
        setNotice(answer.kind === 'ok'
          ? { key: 'notice.rejected', text: t('notice.rejected', { name: answer.payload.name || id }) }
          : { key: 'notice.failed', text: answer.kind === 'refused' ? t('notice.refused', { reason: answer.reason, message: answer.message }) : t('notice.transport') });
        setBusy(null);
        await refresh();
      };

      /**
       * The master switch: every skill to one state, one write at a time.
       *
       * Sequential on purpose: the store takes a lock per write, and a burst of parallel
       * toggles would mostly fail as `locked`. A failed write does not abort the rest —
       * one locked skill must not leave the switch half-applied AND silent, so every
       * answer is collected and summarised by `panelBulkSummary`.
       */
      const master = async (wanted) => {
        const names = panelBatchTargets(state.skills, wanted === true, null);
        setBusy('master');
        const answers = [];
        for (const name of names) {
          answers.push(await api.setAdopted(name, wanted === true));
        }
        const summary = panelBulkSummary(answers);
        setBusy(null);
        await refresh();
        setNotice(panelBulkNotice(summary, t, wanted ? 'notice.masterOn' : 'notice.masterOff'));
      };

      /** Bulk adopt one name family. Same sequential rule, same summary. */
      const family = async (wanted) => {
        const names = panelBatchTargets(state.skills, true, wanted);
        setBusy('family');
        const answers = [];
        for (const name of names) {
          answers.push(await api.setAdopted(name, true));
        }
        const summary = panelBulkSummary(answers);
        setBusy(null);
        await refresh();
        setNotice(panelBulkNotice(summary, t, 'notice.family'));
      };

      const model = panelModel({ skills: state.skills, proposals: state.proposals, filter, prefix });
      return jsx(PanelBody, {
        model,
        t,
        view: { loaded: state.loaded, error: state.error, proposalsError: state.proposalsError, notice, open },
        busy,
        onFilter: (id) => { setFilter(id); setOpen(null); },
        onPrefix: (value) => setPrefix(value),
        onMaster: (wanted) => { void master(wanted); },
        onFamily: (wanted) => { void family(wanted); },
        // Expand/collapse a row's proposals. Not a consent action, not a write.
        onOpen: (name) => setOpen((previous) => (previous === name ? null : name)),
        onRetry: () => { void refresh(); },
        // Consent, approval and rejection are THREE props, never one channel with a
        // prefix: a skill literally named `approve:p1` is a legal skill name, and routing
        // its toggle into `approveProposal('p1')` would turn a consent click into a write.
        onAdopt: (name, wanted) => { void adopt(name, wanted === true); },
        onApprove: (id) => { void approve(id); },
        onReject: (id) => { void reject(id); },
      });
    }

    /**
     * The panel's own copy, under the `learnPanel` namespace.
     *
     * Bilingual on purpose and in one place: the brief's rule is that every state has a
     * sentence in both languages, and a state without copy would print a raw key at the
     * owner. `scripts/client-check.mjs` renders every fitted state through a `t` that
     * THROWS on a missing key, so a gap fails the build rather than the UI.
     */
    const panelZh = {
      'panel.title': '学习面板',
      'panel.subtitle': '逐项决定哪些技能可以接收学习提案。',
      'master.label': '全部采纳',
      'action.refresh': '刷新',
      'action.refreshing': '刷新中…',
      'filter.all': '全部 {count}',
      'filter.adopted': '已采纳 {count}',
      'filter.unadopted': '未采纳 {count}',
      'filter.hasProposals': '有待审提案 {count}',
      'list.count': '显示 {shown} / 共 {total}',
      'row.adopted': '已采纳',
      'row.unadopted': '未采纳',
      'row.pending': '{count} 条待审',
      'row.lastWrite': '最近写入 {when}',
      'row.never': '还没有写入记录',
      'row.adopt': '采纳',
      'row.autoLearn': '自动学习',
      'row.autoLearnLabel': '自动学习',
      'row.autoLearnToggle': '切换 {name} 的自动学习',
      'row.autoLearnHint': '允许回路不问你，直接把自己提的改动写进这个技能。需要先采纳。',
      'row.autoLearnNeedsAdopt': '先采纳这个技能，才能开启自动学习。',
      'row.toggle': '切换 {name} 的采纳状态',
      'row.archivable': '本插件生成',
      'row.archivableHint': '这个技能是本插件创建的；归档由闲置维护负责，面板不提供归档操作。',
      'row.protected': '内置',
      'row.expand': '查看 {count} 条提案',
      'row.collapse': '收起提案',
      'detail.id': '提案 {id}',
      'detail.created': '提交于 {when}',
      'detail.age': '已等待 {days} 天',
      'detail.approve': '批准并写入',
      'detail.approveHint': '批准后会把补丁写进技能文件；写入前会重新校验基线与技能检查。',
      'detail.approveBlocked': '这条提案无法批准。',
      'detail.approving': '写入中…',
      'detail.reject': '拒绝',
      'detail.rejecting': '拒绝中…',
      'detail.rejectReason': '在面板里拒绝',
      'detail.expired': '这条提案已经过期（等了 {days} 天，上限 {limit} 天），没有任何入口可以批准它；等它下次被重新提出。',
      'detail.stale': '基线已经变过，这条提案不再算待办，也不会被应用。',
      'detail.applied': '这条提案已经应用过，它是一次写入的记录。',
      'detail.rejected': '这条提案已被拒绝。',
      'detail.rejectedWith': '这条提案已被拒绝：{reason}',
      'detail.targetUnadopted': '目标技能当前未采纳，批准会被拒绝；先采纳这个技能。',
      'bulk.label': '按名称前缀批量采纳',
      'bulk.placeholder': '例如 dsh-',
      'bulk.apply': '采纳这一族（{count}）',
      'bulk.hint': '把名称以这个前缀开头的未采纳技能一次采纳。',
      'bulk.hintEmpty': '先输入一个前缀；空前缀不会选中任何技能。',
      'empty.loading': '正在读取技能库…',
      'empty.noSkills': '技能库里还没有技能。',
      'empty.filtered': '这个筛选下没有技能。',
      'error.transport': '读取失败：浏览器与宿主之间的连接没有返回结果。',
      'error.refused': '宿主拒绝了这次读取（{reason}）。',
      'error.proposals': '提案队列没有读出来；技能列表仍然可用。',
      'notice.adopted': '已采纳 {name}。',
      'notice.autoLearnOn': '已开启 {name} 的自动学习：以后回路会直接写入，不再询问。',
      'notice.autoLearnOff': '已关闭 {name} 的自动学习。',
      'notice.unadopted': '已取消采纳 {name}。',
      'notice.approved': '已把提案写进 {name}（{hunks} 个改动块）。',
      'notice.rejected': '已拒绝 {name} 的提案。',
      'notice.family': '这一族里采纳了 {count} 个技能。',
      'notice.masterOn': '已采纳全部技能（{count} 个有改动）。',
      'notice.masterOff': '已取消采纳全部技能（{count} 个有改动）。',
      'notice.masterNoop': '所有技能都已经是这个状态，没有需要改动的。',
      'notice.partial': '改动了 {changed} 个，{failed} 个没成功：{reason}',
      'notice.partialNone': '一个都没改动：{failed} 个都被拒绝（{reason}）',
      'notice.transportReason': '连接没有返回结果（{code}）',
      'notice.refused': '没有改动：{message}（{reason}）',
      'notice.transport': '没有改动：连接没有返回结果。',
    };
    const panelEn = {
      'panel.title': 'Learning panel',
      'panel.subtitle': 'Decide, skill by skill, which ones may receive learning proposals.',
      'master.label': 'Adopt all',
      'action.refresh': 'Refresh',
      'action.refreshing': 'Refreshing…',
      'filter.all': 'All {count}',
      'filter.adopted': 'Adopted {count}',
      'filter.unadopted': 'Unadopted {count}',
      'filter.hasProposals': 'Has proposals {count}',
      'list.count': 'Showing {shown} of {total}',
      'row.adopted': 'adopted',
      'row.unadopted': 'unadopted',
      'row.pending': '{count} pending',
      'row.lastWrite': 'last write {when}',
      'row.never': 'no write yet',
      'row.adopt': 'adopt',
      'row.autoLearn': 'auto-learn',
      'row.autoLearnLabel': 'auto-learn',
      'row.autoLearnToggle': 'toggle auto-learn for {name}',
      'row.autoLearnHint': 'Let the loop apply its own proposals to this skill without asking. Requires adoption.',
      'row.autoLearnNeedsAdopt': 'Adopt this skill first; auto-learn widens adoption.',
      'row.toggle': 'Toggle adoption for {name}',
      'row.archivable': 'made by this plugin',
      'row.archivableHint': 'This plugin authored the file. Archiving belongs to the idle curator; this panel offers no archive action.',
      'row.protected': 'built in',
      'row.expand': 'show {count} proposals',
      'row.collapse': 'hide proposals',
      'detail.id': 'proposal {id}',
      'detail.created': 'filed {when}',
      'detail.age': 'waiting {days} days',
      'detail.approve': 'Approve and write',
      'detail.approveHint': 'Approving writes the patch into the skill file; the base hash and the linter are re-checked first.',
      'detail.approveBlocked': 'This proposal cannot be approved.',
      'detail.approving': 'Writing…',
      'detail.reject': 'Reject',
      'detail.rejecting': 'Rejecting…',
      'detail.rejectReason': 'rejected from the panel',
      'detail.expired': 'This proposal expired (waiting {days} days, limit {limit}) and nothing anywhere can apply it; it has to be proposed again.',
      'detail.stale': 'The base changed, so this proposal is no longer pending work and will not be applied.',
      'detail.applied': 'This proposal was already applied; it is the record of a write.',
      'detail.rejected': 'This proposal was rejected.',
      'detail.rejectedWith': 'This proposal was rejected: {reason}',
      'detail.targetUnadopted': 'The target skill is unadopted, so an approval would be refused; adopt it first.',
      'bulk.label': 'Adopt a name family',
      'bulk.placeholder': 'for example dsh-',
      'bulk.apply': 'Adopt this family ({count})',
      'bulk.hint': 'Adopt every unadopted skill whose name starts with this prefix.',
      'bulk.hintEmpty': 'Type a prefix first; an empty prefix selects nothing.',
      'empty.loading': 'Reading the skill library…',
      'empty.noSkills': 'The skill library is empty.',
      'empty.filtered': 'No skill matches this filter.',
      'error.transport': 'Could not read: the browser-to-host connection returned nothing.',
      'error.refused': 'The host refused this read ({reason}).',
      'error.proposals': 'The proposal queue did not load; the skill list still works.',
      'notice.adopted': 'Adopted {name}.',
      'notice.autoLearnOn': 'Auto-learn on for {name}: the loop will now write without asking.',
      'notice.autoLearnOff': 'Auto-learn off for {name}.',
      'notice.unadopted': 'Withdrew adoption for {name}.',
      'notice.approved': 'Wrote the proposal into {name} ({hunks} hunks).',
      'notice.rejected': 'Rejected the proposal for {name}.',
      'notice.family': 'Adopted {count} skills in this family.',
      'notice.masterOn': 'Adopted every skill ({count} changed).',
      'notice.masterOff': 'Withdrew adoption for every skill ({count} changed).',
      'notice.masterNoop': 'Every skill is already in that state; nothing changed.',
      'notice.partial': 'Changed {changed}, but {failed} were refused: {reason}',
      'notice.partialNone': 'Nothing changed: all {failed} were refused ({reason})',
      'notice.transportReason': 'the connection returned nothing ({code})',
      'notice.refused': 'Nothing changed: {message} ({reason})',
      'notice.transport': 'Nothing changed: the connection returned nothing.',
    };

    const zh = {
      label: '学习',
      'name.unknown': '未命名',
      // How an entry names the skill it went into and quotes what it now says. The
      // punctuation lives here rather than in the renderer so the English line gets an
      // ASCII colon and the Chinese one keeps the full-width colon.
      'detail.target': ' → {name}',
      'detail.text': '：{text}',
      // Why a refusal gets its own short table instead of quoting the gate's sentence.
      //
      // The gate's reason is written for the MODEL: it has to explain how to pass, so it runs
      // to about ninety characters. The footnote is forty. Rendering the sentence meant every
      // refusal arrived cut in the middle of a word — the user saw `…超过 200…`. So the reason
      // stays long where the model reads it (the tool result), the code is what the footnote
      // shows, and the whole sentence is still in the tooltip.
      //
      // The keys mirror `REFUSAL_CODES` in `lib/text.js`. `scripts/client-check.mjs` imports
      // BOTH lists and fails if they diverge, because a code with no label here would render
      // as `refusal.not-actionable` in front of the user.
      'refusal.empty': '没写内容',
      'refusal.short': '太短',
      'refusal.long': '太长',
      'refusal.redacted': '被脱敏替换过',
      'refusal.command-dump': '是命令堆',
      'refusal.meta-discussion': '是插件自身的讨论',
      'refusal.unresolved': '失败还没解决',
      'refusal.one-off': '是一次性要求',
      'refusal.incident': '在复述一次事故',
      'refusal.data-dump': '是数据堆',
      'refusal.status': '是工作汇报',
      'refusal.tool-envelope': '是工具输出原文',
      'refusal.no-error-shape': '没有报错形状',
      'refusal.env-state': '是环境状态，不是做法',
      'refusal.negative-claim': '是「某工具不行」的断言',
      'refusal.durable-task-directive': '是一次性任务指令',
      'refusal.durable-work-report': '是工作汇报',
      'refusal.durable-no-object': '没有具体对象',
      'refusal.not-actionable': '读不出可迁移的做法',
      'refusal.not-actionable-long': '太长了',
      'refusal.injection': '命中指令注入特征',
      'refusal.routed': '落点不对',
      'refusal.novel': '和已有规则重复',
      'refusal.budget': '这类规则满了',
      'skill.create': "技能 '{name}' 已创建",
      'skill.create.failed': "技能 '{name}' 创建失败",
      'skill.update': "技能 '{name}' 已修补",
      'skill.update.failed': "技能 '{name}' 修补失败",
      'skill.delete': "技能 '{name}' 已永久删除（归档副本也没了）",
      'skill.delete.failed': "技能 '{name}' 删除失败",
      'skill.delete.recoverable': "技能 '{name}' 已删除（归档里还留着一份，能移回来）",
      // Both delete paths failing means the same thing, so they say the same thing —
      // the English pair already did.
      'skill.delete.recoverable.failed': "技能 '{name}' 删除失败",
      'skill.archive': "技能 '{name}' 已归档",
      'skill.archive.failed': "技能 '{name}' 归档失败",
      // One sentence per kind, and the outcome word is the only thing that changes —
      // the shape the harness itself uses for tool activity (`已加载技能` / `技能加载失败`,
      // `apps/desktop/src/i18n/zh.ts:4947-4956`). The 0.3.3 copy put an imperative
      // (`记住一条…`) beside a report (`…没能记下`) in the same line, so a turn that both
      // saved and refused a note read as 「记住又不记住」.
      'note.remember-request': '已记下一条用户要求',
      'note.remember-request.failed': '没能记下这条用户要求',
      'note.user-correction': '已记下一条用户纠正',
      'note.user-correction.failed': '没能记下这条用户纠正',
      'note.user-preference': '已记下一条用户偏好',
      'note.user-preference.failed': '没能记下这条用户偏好',
      'note.durable-fact': '已记下一条环境事实',
      'note.durable-fact.failed': '没能记下这条环境事实',
      'note.technique': '已记下一条做法',
      'note.technique.failed': '没能记下这条做法',
      'note.recovered-failure': '已记下一条排障做法',
      'note.recovered-failure.failed': '没能记下这条排障做法',
      'note.skill-wrong': '已记下一条技能纠错',
      'note.skill-wrong.failed': '没能记下这条技能纠错',
      'note.plain': '已记下一条',
      'note.plain.failed': '没能记下这一条',
      // The producer's two answers. Neither is a write, so neither borrows the
      // note vocabulary: a filed proposal is queued for approval, and a
      // candidate is a lesson with no home until its owner adopts the skill.
      'note.proposal': "已为 '{name}' 提提案（未写入文件，批准之后才会写入）",
      'note.candidate': "'{name}' 还只是候选：采纳之后才会收集这条教训",
      'learn.undo': '已撤回一条规则',
      'learn.undo.failed': '没能撤回这条规则',
      'learn.consolidate': '已整合一类规则',
      'learn.consolidate.failed': '没能整合这类规则',
      'learn.organize': '已收拢遗留技能',
      'learn.organize.failed': '没能收拢遗留技能',
      'learn.pin': "技能 '{name}' 已置顶",
      'learn.pin.failed': "技能 '{name}' 置顶失败",
      'learn.archive': "技能 '{name}' 已归档",
      'learn.archive.failed': "技能 '{name}' 归档失败",
      'learn.restore': '候选已提升',
      'learn.restore.failed': '候选提升失败',
      'review.run': '已跑一次自动审查（只提案，不写文件）',
      'review.run.failed': '自动审查没能跑完',
      'review.dry-run': '已跑一次审查预演',
      'review.dry-run.failed': '审查预演没能跑完',
      'curator.run': '已跑一次闲置维护',
      'curator.run.failed': '闲置维护没能跑完',
      'curator.pause': '闲置维护已暂停',
      'curator.pause.failed': '闲置维护没能暂停',
      'curator.resume': '闲置维护已恢复',
      'curator.resume.failed': '闲置维护没能恢复',
    };

    const en = {
      label: 'learn',
      'name.unknown': 'unnamed',
      'detail.target': ' → {name}',
      'detail.text': ': {text}',
      // Mirrors the Chinese table. Same rule: one short label per refusal code, kept in step
      // with `REFUSAL_CODES` in `lib/text.js` by `scripts/client-check.mjs`.
      'refusal.empty': 'empty',
      'refusal.short': 'too short',
      'refusal.long': 'too long',
      'refusal.redacted': 'redacted',
      'refusal.command-dump': 'a pile of commands',
      'refusal.meta-discussion': 'about the plugin itself',
      'refusal.unresolved': 'the failure was never fixed',
      'refusal.one-off': 'a one-off request',
      'refusal.incident': 'a retelling of one incident',
      'refusal.data-dump': 'a data dump',
      'refusal.status': 'a work report',
      'refusal.tool-envelope': 'raw tool output',
      'refusal.no-error-shape': 'no error shape',
      'refusal.env-state': 'environment state, not a technique',
      'refusal.negative-claim': 'a claim that a tool does not work',
      'refusal.durable-task-directive': 'a one-off task instruction',
      'refusal.durable-work-report': 'a work report',
      'refusal.durable-no-object': 'no concrete object',
      'refusal.not-actionable': 'no transferable technique',
      'refusal.not-actionable-long': 'too long',
      'refusal.injection': 'an instruction-injection signature',
      'refusal.routed': 'wrong home skill',
      'refusal.novel': 'already covered by a rule',
      'refusal.budget': 'this class is full',
      'skill.create': "skill '{name}' created",
      'skill.create.failed': "could not create skill '{name}'",
      'skill.update': "skill '{name}' patched",
      'skill.update.failed': "could not patch skill '{name}'",
      'skill.delete': "skill '{name}' deleted for good",
      'skill.delete.failed': "could not delete skill '{name}'",
      'skill.delete.recoverable': "skill '{name}' deleted (a copy stays in the archive)",
      'skill.delete.recoverable.failed': "could not delete skill '{name}'",
      'skill.archive': "skill '{name}' archived",
      'skill.archive.failed': "could not archive skill '{name}'",
      'note.remember-request': 'saved a standing request',
      'note.remember-request.failed': 'could not save the standing request',
      'note.user-correction': 'saved a correction',
      'note.user-correction.failed': 'could not save the correction',
      'note.user-preference': 'saved a preference',
      'note.user-preference.failed': 'could not save the preference',
      'note.durable-fact': 'saved an environment fact',
      'note.durable-fact.failed': 'could not save the environment fact',
      'note.technique': 'saved a technique',
      'note.technique.failed': 'could not save the technique',
      'note.recovered-failure': 'saved a recovery',
      'note.recovered-failure.failed': 'could not save the recovery',
      'note.skill-wrong': 'saved a skill correction',
      'note.skill-wrong.failed': 'could not save the skill correction',
      'note.plain': 'saved a rule',
      'note.plain.failed': 'could not save the rule',
      'note.proposal': 'learned: proposal filed for {name}',
      'note.candidate': 'candidate for {name} — adopt to collect',
      'learn.undo': 'withdrew a rule',
      'learn.undo.failed': 'could not withdraw the rule',
      'learn.consolidate': 'merged a class of rules',
      'learn.consolidate.failed': 'could not merge the rules',
      'learn.organize': 'gathered the legacy skills',
      'learn.organize.failed': 'could not gather the legacy skills',
      'learn.pin': "pinned skill '{name}'",
      'learn.pin.failed': "could not pin skill '{name}'",
      'learn.archive': "archived skill '{name}'",
      'learn.archive.failed': "could not archive skill '{name}'",
      'learn.restore': 'promoted a candidate',
      'learn.restore.failed': 'could not promote the candidate',
      'review.run': 'ran a review (proposals only)',
      'review.run.failed': 'the review failed',
      'review.dry-run': 'ran a review dry run',
      'review.dry-run.failed': 'the review dry run failed',
      'curator.run': 'ran idle housekeeping',
      'curator.run.failed': 'idle housekeeping failed',
      'curator.pause': 'paused idle housekeeping',
      'curator.pause.failed': 'could not pause idle housekeeping',
      'curator.resume': 'resumed idle housekeeping',
      'curator.resume.failed': 'could not resume idle housekeeping',
    };

    /** Services this plugin needs: the seat, the dictionaries, and the event feed to fold. */
    const inject = ['slots', 'locale', 'uiConversation', 'remote'];

    /**
     * Bind the copy, register the fold, take the recap seat, and mount the panel.
     *
     * The panel is mounted in its own effect, after the recap is registered, so a host
     * with no Remote registry (or a `$mount` that refuses) still gets the recap: the
     * recap is the surface every host can run, and the panel is the one that needs a
     * channel. A refusal is reported once and never retried — two mounts on one package
     * would be two answers to the same question, and the gateway throws for it.
     *
     * @param ctx - the client root context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-learn: dictionaries');
      // The registry already scopes a registered Definition to the plugin lifetime
      // (`…dsh-client-ui-conversation/lib/client.js:2623-2633`); this wrap only makes the
      // disposal explicit here, and matches what the sibling seat plugin does.
      ctx.effect(() => ctx.uiConversation.events.register(recapDefinition), 'dsh-learn: conversation definition');
      // `order` IS a recognized descriptor field: the shipped Client template passes it
      // (`cordis-plugin-development/templates/decoration/client.js:16-18` →
      // `ctx.slots.register({ name: 'conversation.composer.dock', id: 'my-decoration', order: 5 }, …)`).
      // A high order puts the recap after whatever else tails the turn, so it reads as the
      // last word on the turn rather than interrupting another plugin's footer.
      ctx.slots.inject(SEAT, () => ctx.slots.register({ name: SEAT, id: NS, order: 500, locale: NS }, LearnRecapTail));
      // The panel's copy is its OWN namespace: the recap's dictionary is a fixed
      // vocabulary of sentences about a turn, and folding forty panel labels into it
      // would make one table answer two unrelated questions.
      ctx.effect(() => ctx.locale.register(PANEL_NS, { zh: panelZh, en: panelEn }), 'dsh-learn: panel dictionaries');

      /**
       * Mount the wire table, then take the two panel seats.
       *
       * `$mount` is what installs `remote.learnPanel`; calling a method before it
       * resolves finds nothing. The mount is a fiber effect, so it is withdrawn with
       * the plugin, and the seats are only installed inside the injected fiber — a
       * panel with no data source is worse than no panel, because it renders an error
       * where the rail entry used to be absent.
       */
      const mountPanel = async () => {
        if (!ctx.remote || typeof ctx.remote.$mount !== 'function') return null;
        try {
          return await ctx.remote.$mount({ package: PANEL_PACKAGE, descriptors: PANEL_INVOCATIONS });
        } catch (error) {
          // A duplicate mount on hot reload, or a host whose gateway refuses the table.
          // Reported, not retried: the rail entry stays absent rather than opening a
          // panel that can only show a transport error.
          try {
            ctx.logger?.warn?.(`[learn] 面板没能挂载（the panel channel did not mount）：${error && error.message ? error.message : String(error)}`);
          } catch {
            /* logging only */
          }
          return null;
        }
      };

      // `ctx.inject` waits for the namespace the mount provides. It is called inside
      // the mount's continuation rather than up front, because before `$mount` resolves
      // the service does not exist and an injected fiber would never run.
      const mounted = mountPanel();
      if (mounted && typeof mounted.then === 'function') {
        void mounted.then((dispose) => {
          if (dispose === null) return;
          ctx.effect(() => dispose, 'dsh-learn: panel remote');
          if (typeof ctx.inject !== 'function' || typeof ctx.slots?.inject !== 'function') return;
          ctx.inject([`remote.${PANEL_NS}`], (scope) => {
            const bound = scope?.remote?.[PANEL_NS];
            if (!bound) return;
            const api = createPanelApi(bound);
            const t = typeof scope.locale?.bind === 'function' ? scope.locale.bind(PANEL_NS) : ctx.locale.bind(PANEL_NS);
            // One component factory, two seats: the rail entry and the page read the
            // same copy and the same api, so they cannot disagree.
            const Page = (props) => jsx(LearnPanelPage, { ...props, t: props.t || t, api }, 'page');
            const Icon = (props) => jsx(LearnPanelIcon, { ...props }, 'icon');
            // The `main` seat is the destination; the `sidebar.panellist` entry is the
            // rail button that selects it. BOTH are required: the list id is the panel
            // id the sidebar addresses, so an entry alone is an icon that opens nothing.
            scope.slots.inject('main', () => scope.slots.register({ name: 'main', key: PANEL_ID, locale: PANEL_NS }, Page));
            scope.slots.inject('sidebar.panellist', () => scope.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 90,
              locale: PANEL_NS,
              label: () => t('panel.title'),
            }, Icon));
          });
        }, () => {
          /* the mount rejection is already logged */
        });
      }
    }

    // The panel's pure pieces are exported for `scripts/client-check.mjs`. They are not
    // a public API — the plugin's own entry is `apply` — but the browser half has no
    // build step and no way to unit-test a component except through this face.
    return {
      apply,
      inject,
      name: NS,
      PANEL_PACKAGE,
      PANEL_ID: PANEL_ID,
      PANEL_NS,
      PANEL_INVOCATIONS,
      DICTS: { zh: panelZh, en: panelEn },
      panelModel,
      createPanelApi,
      unwrapPanelAnswer,
      Panel: LearnPanelPage,
      PanelBody,
      PanelSkillRow,
      PanelProposalCard,
      LearnPanelIcon,
      inPanelFamily,
      panelBatchTargets,
      panelBulkSummary,
      panelBulkNotice,
    };
  },
});
