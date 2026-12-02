/**
 * Model-facing surface.
 *
 * Five tools, deliberately small and orthogonal:
 *   learn                — inspect, curate and repair the learned library
 *   learn_review         — run or preview the proposal pass now
 *   learn_curator        — inspect or run idle library maintenance
 *   learn_skill_manage   — the ONLY validated write path for a skill file
 *   learn_skills         — retrieval over the learned library
 *
 * Every destructive action goes through validation here, on one principle:
 * autonomous maintenance must be a validated operation, not a file write. The
 * model never gets a raw write tool pointed at the skills root — it asks, and
 * this file decides.
 *
 * Three fixes from the audit live in this file and are worth not regressing:
 *   - `delete`/`archive` USED to return before the managed check, so they could
 *     archive any directory under the shared skills root. Authorization is now
 *     the first statement in both branches, plus a protected list.
 *   - `minScore` used to be dead AND inverted (`force = args.minScore === undefined`
 *     meant passing it disabled the force). It is now a real threshold.
 *   - `learn_curator status` used to answer a different question than the
 *     scheduler (idleMs defaulted to +∞). Both now call `curator.shouldRunNow()`.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CURATOR_INVARIANTS } from './blocks.js';
import { buildSkillBody, DESCRIPTION_LIMIT, NAME_RE, isLegalName } from './skills.js';
import { screenDescription, hasInjection } from './sanitize.js';
import { RULE_BUDGET, UMBRELLAS } from './review.js';

const text = (text_) => [{ type: 'text', text: text_ }];

/** Which session an explicit note belongs to, without inventing an id. */
/**
 * The session the model NAMED, or the sentinel `'note'` for "it named none".
 *
 * `'note'` is deliberately not a session id: it must not be mistaken for one. Read
 * paths go through `currentSessionId` (below), which turns the sentinel into the
 * session the plugin actually last saw an event in — see its comment for the two
 * measured consequences of getting this wrong.
 */
function sessionIdFrom(args) {
  const raw = args?.session ?? args?.sessionId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'note';
}

/**
 * The result envelope every tool hands the host.
 *
 * `schema` used to be `{ type: 'json' }`, which is not a JSON Schema type. It
 * survived every unit test because nothing here validates the schema — the
 * PLUGIN does not consume it, the HOST does — and the host only checks it when
 * a real profile mounts the plugin. It rejects the whole tool with
 * `unsupported JSON schema: schema.type must be one of
 * object/array/string/number/integer/boolean/null`, so all five `learn*` tools
 * failed to register on a live install while the suite stayed green. Measured
 * in `/root/.dsh/learn/data/last-error.log` on 2026-12-02.
 *
 * The declared schema must describe what the ACTIONS RETURN, and it has to be
 * legal under both of the host's schema paths, which do not agree:
 *
 *   - `defineTool()` (used only when this plugin can resolve
 *     `@deepseek-ai/dsh-tools`) accepts the author-facing `{ type: 'json' }` and
 *     projects it to `{}`.
 *   - The registry's own `assertSupportedJsonSchema()` — the path taken when
 *     that package is UNRESOLVABLE, which is the case for a `link:`-installed
 *     plugin outside the DSH tree — rejects `{ type: 'json' }`, `{}`, and
 *     `{ type: 'object' }` without `additionalProperties`.
 *
 * Two earlier versions of this line were both wrong, in opposite directions:
 *
 *   1. `{ type: 'json' }` — not a JSON Schema type at all; the strict path
 *      rejected the whole TOOL, so none of the five registered.
 *   2. `{ type: 'object', additionalProperties: true }` — legal as a schema, but
 *      a lie about the VALUE. `learn action=status|list|view|pending|history|
 *      doctor|note|pin|organize|archive` and all of `learn_skills` return
 *      STRINGS or ARRAYS, so the host rejected every one of them with
 *      `tool "learn" returned invalid output: "value" must be an object`
 *      (validated at `dsh-tools`'s `validateJsonSchemaValue`, code
 *      INVALID_TOOL_OUTPUT). Only `graph` and the object branches of
 *      `learn_skill_manage` worked.
 *
 * The mistake both times was reading the TOOL DEFINITION's shape (an object with
 * a `render` callback) as the RESULT's shape. The schema describes the value
 * `execute()` resolves to, which here is "a rendered string, a list of rows, or
 * a structured record" — never a scalar. `oneOf` is the honest statement of
 * that, and it is the only form both host paths accept.
 */
function output(render) {
  return {
    schema: {
      oneOf: [
        { type: 'string' },
        { type: 'array' },
        { type: 'object', additionalProperties: true },
        { type: 'null' },
      ],
    },
    render: (_args, value) => render(value),
  };
}

const json = (value) => text(typeof value === 'string' ? value : JSON.stringify(value, null, 2));

/**
 * Tool results must be LOSSLESS JSON — the host rejects a value carrying
 * `undefined` ("value is not lossless JSON"), which surfaces to the model as a
 * failed call even though the work already happened. Optional fields are
 * everywhere in these records, so every result crosses this boundary first.
 */
function safeJson(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return typeof value === 'bigint' ? String(value) : value;
  if (Array.isArray(value)) return value.map(safeJson);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    out[key] = safeJson(item);
  }
  return out;
}

const fmtTime = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');

// --------------------------------------------------------------- organize ---

/** Locate the profile directory that owns the running host, without guessing. */
function resolveProfileDir(config) {
  const candidates = [
    process.env.DSH_PROFILE_DIR,
    process.env.DSH_PROFILE,
    join(config.dshHome, 'profiles', 'desktop'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const dir = resolve(String(candidate));
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'cordis.patch.yml'))) return dir;
  }
  const profilesRoot = join(config.dshHome, 'profiles');
  for (const candidate of candidates) {
    const dir = resolve(String(candidate));
    if (existsSync(join(dir, 'package.json')) || existsSync(profilesRoot) === false) return dir;
  }
  return resolve(candidates[candidates.length - 1]);
}

// The dedicated skill root is no longer requested from the host. An earlier
// version appended `customSkillDirs` to the profile's `skill-filesystem` loader
// entry, which composes cleanly and does nothing: the web app disables that host
// -plane row and serves agent catalogs from per-preset rows instead, so the
// patch landed on a disabled entry. `lib/provider.js` registers this plugin's
// own skill provider instead — see its header for the full trail.

// ------------------------------------------------------------------ tools ---

export function createTools({ config, store, skills, managed, capture, review, curator, graph, logger, defineTool, probeRoot = null, settleRoot = null, providerStatus = null, hostHooks = null, runSessionReview = null }) {
  /**
   * Tool OUTPUT is prompt text.
   *
   * Everything a tool returns lands in the model's context on the next step, so a
   * Chinese-only status line makes a non-Chinese session read Chinese — and made
   * the model answer in Chinese. `pick(language)` returns the string for the
   * configured language; anything that is not pinned `zh` gets English, which is
   * the only honest default when nothing about the session is known.
   *
   * Deliberately a per-CALL choice rather than one const: the reason strings that
   * carry a refusal are read by the model too, and a refusal it cannot read is a
   * refusal it will retry blindly.
   */
  const uiLanguage = config && config.language && String(config.language.fallback).toLowerCase() === 'zh' ? 'zh' : 'en';
  const pick = (zh, en) => (uiLanguage === 'zh' ? zh : en);

  const define = (spec) => {
    // `execute` is async on purpose (the host awaits it), and the result must
    // cross the lossless-JSON boundary. `raw` keeps a synchronous handle on the
    // unguarded implementation so the self-test can exercise the same logic
    // without every assertion becoming a promise.
    const guarded = { ...spec, execute: async (args, exec) => safeJson(await spec.execute(args, exec)) };
    Object.defineProperty(guarded, 'raw', { value: spec, enumerable: false });
    return typeof defineTool === 'function' ? defineTool(guarded) : guarded;
  };

  /**
   * Move this plugin's own skills out of the shared root into the dedicated one.
   *
   * Only skills this plugin owns are touched: a skill the user wrote by hand
   * keeps its path, because moving it would break whatever points at it. And
   * nothing is moved at all while the dedicated root is invisible to the host —
   * a skill that cannot be loaded is worse than a skill in a crowded folder.
   */
  const migrateLegacy = ({ dryRun = true, adopt = false } = {}) => {
    const candidates = skills.list({ includeLegacy: true }).filter((entry) => entry.legacy);
    const owned = candidates.filter((entry) => adopt || managed.isManaged(entry.name) || managed.BUILTIN_PROTECTED.includes(entry.name));
    const foreign = candidates.filter((entry) => !owned.includes(entry));
    const moved = [];
    const failed = [];
    for (const entry of owned) {
      if (dryRun) {
        moved.push({ name: entry.name, dryRun: true, to: skills.dirFor(entry.name) });
        continue;
      }
      const result = skills.adoptIntoRoot(entry.name);
      if (result.ok) {
        try {
          managed.claim(entry.name, { kind: 'learned', source: 'organize', legacyPath: result.from, file: result.file });
        } catch (error) {
          store.warn(`claim after migrate ${entry.name}`, error);
        }
        store.appendLedger({ action: 'skill.organize', skill: entry.name, from: result.from, to: result.to });
        moved.push({ name: entry.name, from: result.from, to: result.to });
      } else {
        failed.push({ name: entry.name, reason: result.reason });
      }
    }
    return {
      moved,
      failed,
      foreign: foreign.map((entry) => entry.name),
      // Foreign skills stay behind on purpose, so counting them in "remaining"
      // would leave organize looking unfinished forever.
      remaining: skills.list({ includeLegacy: true }).filter((entry) => entry.legacy && owned.some((item) => item.name === entry.name)).length,
    };
  };

  /**
   * Which session a session-scoped action is about.
   *
   * The model rarely names one — it calls `learn action=status` from *inside* the
   * session it is asking about. `sessionIdFrom`'s fallback was the literal string
   * `'note'`, and both consequences were measured on the live library:
   *
   *   - `status` looked up a session called `note`, found nothing, and printed
   *     「本会话：还没有任何观测进入学习回路…跑 learn action=doctor 看 host-hooks」 — a
   *     false alarm that reads exactly like the bug it claims to diagnose. A model
   *     quoting that line to the user is indistinguishable from a real outage.
   *   - every rule written through `learn action=note` was stamped `会话 note` in a
   *     file that is loaded into every future session.
   *
   * The plugin already knows which session it last saw an event in — that is what
   * `capture.sessions` is — so that is the fallback. An explicit `session` argument
   * still wins, and a process that has never seen an event still answers `''`, which
   * every caller already handles by saying nothing at all.
   */
  const currentSessionId = (args) => {
    const named = sessionIdFrom(args);
    if (named !== 'note') return named;
    let best = '';
    let bestAt = -1;
    for (const [id, win] of capture.sessions) {
      const at = Number(win?.updatedAt) || 0;
      if (at > bestAt) {
        bestAt = at;
        best = id;
      }
    }
    return best;
  };

  // ---------------------------------------------------------------- learn ---
  //
  // WHY THE DISCIPLINE IS REPEATED HERE. `host.js` registers the same rules as a
  // system-prompt section, and for three of the four shipped presets that is
  // enough. It is not enough for a preset whose persona declares
  // `complete: true` (the shipped `minimal`, and this machine's
  // `minimal-windows`): `dsh-system-prompt`'s `assemble()` ends with
  // `sections: completeSection === void 0 ? transformed.sections : [completeSection]`,
  // so the persona becomes the SOLE prompt section and every plugin section is
  // dropped — `includeRuntimeContext: false` drops the context sections too.
  // The tool CATALOG is the one surface that is always merged
  // (`[...this.layers.global.toolProviders.values(), ...scopeLayers...]`), so a
  // tool description is the only place these words survive in that mode.
  // Measured 2026-10-04: `minimal` has no tool filter of its own, so the five
  // learn tools ARE callable there — only the instructions were missing.
  const learn = define({
    name: 'learn',
    description: [
      '检视你自己的学习状态：已蒸馏的技能、还没成形的候选教训、技能加载台账、学习图。',
      '机制：读完一段会话后做一次事后审查，把会话里的纠正、失败与修法变成「候选教训」（propose），不直接写文件；',
      '单位是任务，不是回合：多数任务里至少有一件值得记的，多数回合里没有，那是正常的——为了凑满「每回合一条」而编出来的规则，下次会以既成做法的身份回来。',
      `确认写库走 learn_skill_manage create，或 learn action=note。技能库根目录 ${config.skillsRoot}。`,
      `动作：status（默认）| list | view | pending | history | undo | consolidate | organize | doctor | graph | note | pin | archive | restore-pending。`,
      '什么时候该用 action=note 主动写：用户说了「记住 / 以后都 / 别再」→ kind=remember-request；刚把某个报错真正修好 → kind=recovered-failure；顺手有效、下次还能用的做法 → kind=technique；摸清一条本机或本仓库的固定事实（路径、版本、命令、开关）→ kind=durable-fact。先过「动作测试」：未来某次会话只看这一条，会不会换一条命令、换一个顺序、或者停手不做某事？说不出被改变的那个动作就别写——它是陈述，不是做法。',
      'statement 里把命令名、参数、路径、文件名用反引号括起来（`--dry-run`、`lib/text.js`），一条别超过 200 字——没有具体对象、或者太长，都会被门槛拒掉。一次性的任务指令、过程叙述、工具输出原文都不值得写。关于这个回路本身（提示词、门槛、审查怎么才学得动）的教训用 agent-engineering，不要塞进前三把伞。',
      'note 可以点名任意一个已存在的技能（umbrella=<技能名>），不限于四把内置伞：本插件自己建的技能直接写入；已采纳的用户技能只提提案——补丁进审查队列（proposal），批准之后才会改文件；还没采纳的技能只返回候选，不收集。',
      '想知道已经学过什么：`learn action=list` 看技能、`learn action=history name=<技能>` 看每条规则和它的来处、`learn_skills` 按任务描述检索（它连规则正文一起搜）——规则写下来正是为了下次先查一遍。',
    ].join('\n'),
    parameters: {
      action: {
        type: 'string',
        enum: ['status', 'list', 'view', 'pending', 'history', 'undo', 'consolidate', 'organize', 'doctor', 'graph', 'note', 'pin', 'archive', 'restore-pending', 'drop-pending'],
        description: '要执行的动作，默认 status',
      },
      name: { type: 'string', description: '技能名（view / history / undo / pin / archive 用）' },
      ruleId: { type: 'string', description: '规则 id（undo 用；从 history 或 view 输出里取）' },
      statement: { type: 'string', description: 'note 动作要记的事实（会过一遍反垃圾门槛，达标才写成技能）' },
      kind: {
        type: 'string',
        enum: ['remember-request', 'user-preference', 'user-correction', 'durable-fact', 'technique', 'recovered-failure', 'skill-wrong'],
        description: 'note 动作：这条事实属于哪一类。用户要求记住/长期偏好用 remember-request，本环境事实用 durable-fact',
      },
      session: { type: 'string', description: 'note 动作：归属会话 id' },
      umbrella: {
        type: 'string',
        // A NAME, not an enum of four. The enum made the producer unreachable
        // from a real conversation: a lesson about the user's own skill could
        // only be filed by a test, because no model could ever say the skill's
        // name. Validation moved to syntax (`isLegalName`) + existence +
        // consent, in that order — see the note branch below.
        description:
          'note 动作的落点：这条改进建议要写进哪个技能。可以是四个内置伞形技能之一（durable-preferences / tool-recovery / environment-facts / agent-engineering），也可以是任意一个已存在的技能名（含用户自己写的、已采纳的技能）。关于回路本身（提示词、门槛、审查怎么才学得动）的教训用 agent-engineering，不要塞进前三把。本插件建的技能直接写入；已采纳的用户技能只提提案（未写入文件，批准后才改）；没采纳的只给候选、不收集；技能不存在会被拒，新建技能走 learn_skill_manage create',
      },
      pinned: { type: 'boolean', description: 'pin 动作：true 加 pin，false 取消' },
      adopt: { type: 'boolean', description: 'archive / organize 动作：连非本插件创建的技能一起处理（会在账本留痕）' },
      dryRun: { type: 'boolean', description: 'consolidate / organize 先预览再执行' },
      query: { type: 'string', description: 'view 动作的模糊匹配' },
      fp: { type: 'string', description: 'restore-pending 时指定要提升的候选 fingerprint' },
    },
    output: output((value) => (typeof value === 'string' ? text(value) : json(value))),
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const action = String(args.action || 'status').toLowerCase();
      const KIND_ALIASES = {
        'remember-request': 'REMEMBER_REQUEST',
        'user-preference': 'USER_PREFERENCE',
        'user-correction': 'USER_CORRECTION',
        'durable-fact': 'DURABLE_FACT',
        technique: 'TECHNIQUE',
        'recovered-failure': 'RECOVERED_FAILURE',
        'skill-wrong': 'SKILL_WRONG',
      };

      if (action === 'status') {
        const state = store.loadState();
        const snapshot = curator.snapshot();
        const pending = store.loadPending();
        const usage = curator.usage();
        const lines = [];
        const live = skills.isLive();
        const dedicated = skills.hasDedicatedRoot();
        lines.push(
          dedicated
            ? pick(
              `技能写入位置 ${skills.activeRoot()}（${live ? '专用目录已生效' : `专用目录还没被宿主技能目录覆盖，暂用共享根；专用目标 ${skills.learnedDir}`}）`,
              `Skill write root: ${skills.activeRoot()} (${live ? 'dedicated directory is live' : `not yet shadowing the host root; shared for now, dedicated target ${skills.learnedDir}`})`,
            )
            : pick(
              `技能写入位置 ${skills.activeRoot()}（宿主技能根，创建直接写 <根>/<名字>/SKILL.md 一层，不需要专用目录或技能提供者）`,
              `Skill write root: ${skills.activeRoot()} (the host skill root; create writes <root>/<name>/SKILL.md at depth 1, no dedicated directory or provider needed)`,
            ),
        );
        // `受管` means "this plugin wrote it", so it must not count adoption-only
        // records: adopting a hand-written skill used to inflate this by one and
        // make the status line disagree with the skill's own `external` row.
        // Adoption is reported separately, and only when it is the ONLY thing a
        // record holds. The loop auto-adopts what it creates, so counting every
        // adopted record here would count a loop-created skill twice and read as
        // if consent were authorship.
        const owned = managed.names().filter((name) => managed.isManaged(name)).length;
        const adoptedOnly = managed.names().filter((name) => managed.isAdopted(name) && !managed.isManaged(name)).length;
        lines.push(pick(
          `受管技能 ${owned} 个（另已采纳 ${adoptedOnly} 个）｜候选教训 ${pending.length} 条（其中已过门槛 ${pending.filter((item) => item.ok).length} 条）｜规则 ${snapshot.skills.reduce((n, item) => n + item.rules, 0)} 条`,
          `${owned} managed skills (plus ${adoptedOnly} adopted) | ${pending.length} candidate lessons (${pending.filter((item) => item.ok).length} past the gate) | ${snapshot.skills.reduce((n, item) => n + item.rules, 0)} rules`,
        ));
        lines.push(
          `自动审查 ${state.reviews || 0} 次（提出 ${state.proposals_filed || 0} 条，写成规则 ${state.rules_written || 0} 条）｜上次审查 ${fmtTime(state.last_review_at)}｜curator 运行 ${state.curator_runs || 0} 次（归档 ${state.curator_archived || 0} 个）`,
        );
        const idle = snapshot.idleHours === null ? '从未有活动记录' : `${snapshot.idleHours}h 无活动`;
        lines.push(pick(
          `最近活动 ${fmtTime(snapshot.lastActivityAt)}（${idle}）｜上次维护 ${fmtTime(snapshot.lastRunAt)}`,
          `Last activity ${fmtTime(snapshot.lastActivityAt)} (${idle}) | last maintenance ${fmtTime(snapshot.lastRunAt)}`,
        ));
        // The one line that answers "is THIS conversation being seen?".
        //
        // Every number above it is global, so a session where nothing is reaching the loop
        // looks exactly like a session that simply had nothing to learn — and the first is a
        // bug while the second is normal. `watched: false` is the difference.
        const view = review.sessionView(currentSessionId(args));
        if (view) {
          lines.push(
            view.watched
              ? `本会话：${view.observations} 条观测｜${view.candidates} 条待判｜上次自动审查 ${fmtTime(view.lastReviewAt)}｜本会话写入 ${view.written} 条（驳回 ${view.refused} 条）`
              : '本会话：还没有任何观测进入学习回路。若这个会话已经聊了几轮，说明本会话的对话没被采集到——跑 learn action=doctor 看 host-hooks。',
          );
        }
        if (snapshot.skills.length) {
          lines.push('');
          for (const row of snapshot.skills) {
            // Only our own skills are ever collected into the dedicated root, so
          // only they can be "待收拢". A hand-written skill sitting in the
          // shared root is external and stays there — claiming otherwise would
          // promise a move that organize will refuse to make.
          const ours = row.managed || managed.isProtected(row.name);
          const flags = [row.protected ? 'protected' : '', row.pinned ? 'pinned' : '', row.managed ? 'managed' : 'external', row.legacy && live && ours ? '待收拢' : ''].filter(Boolean).join(',');
            const loads = usage[row.name] ? `｜加载 ${usage[row.name].loads}` : '';
            lines.push(`- ${row.name}（${flags || 'ok'}｜规则 ${row.rules}｜${row.ageDays} 天前${loads}）`);
          }
        }
        const dupes = review.allRules().length - new Set(review.allRules().map((rule) => rule.text)).size;
        if (dupes > 0) lines.push(`\n提示：有 ${dupes} 条文字完全相同的规则，可 learn action=consolidate 合并。`);
        return lines.join('\n');
      }

      if (action === 'list') {
        return curator.snapshot().skills.map((row) => ({
          name: row.name,
          description: row.description,
          rules: row.rules,
          loads: row.loads,
          ageDays: row.ageDays,
          managed: row.managed,
          protected: row.protected,
          legacy: row.legacy,
          file: row.file,
        }));
      }

      if (action === 'view') {
        const name = String(args.name || '').trim();
        if (name) {
          const record = skills.read(name);
          if (!record) return `技能不存在：${name}（技能根 ${skills.learnedDir}）`;
          if (!NAME_RE.test(name) && !record) return `技能名不合法：${name}`;
          return {
            name,
            file: record.file,
            description: record.meta.description || '',
            rules: skills.readRules(name).map((rule) => ({ id: rule.id, text: rule.text })),
            usage: managed.usageOf(name),
            body: record.body,
          };
        }
        const query = String(args.query || '').trim();
        if (!query) return 'view 需要 name 或 query';
        const hits = skills.search(query, 10);
        if (!hits.length) return `没有匹配「${query}」的技能。`;
        return ['## 匹配的技能', ...hits.map((hit) => `- ${hit.name}（相关度 ${Math.round(hit.score * 100) / 100}）${hit.description ? `\n  ${hit.description}` : ''}`)].join('\n');
      }

      if (action === 'pending') {
        const items = store.loadPending();
        if (!items.length) {
          return '候选教训 0 条。自动审查只提出候选、不直接写文件；确认要写成技能时用 learn_skill_manage create。';
        }
        const ready = items.filter((item) => item.ok);
        const lines = [
          `候选教训 ${items.length} 条（已过门槛 ${ready.length} 条）`,
          '这些是队列，不是技能：下面的 promote 命令才会真正写进技能文件。',
        ];
        for (const item of items.slice(0, 20)) {
          const mark = item.ok ? '可写入' : '未过门槛';
          lines.push(`- [${mark}] ${item.id}｜${item.umbrella || '无类级技能'}｜${item.kind}｜命中 ${item.hits || 1} 次`);
          lines.push(`  陈述：${item.statement}`);
          if (!item.ok && item.reason) lines.push(`  未过原因：${item.reason}`);
          if (item.duplicateOf) lines.push(`  与既有规则相似 ${Math.round(item.duplicateOf.score * 100)}%：${item.duplicateOf.text}`);
          if (item.ok) {
            lines.push(`  提升：learn action=restore-pending fp=${item.fp}`);
            lines.push(`  改写后提升：learn action=note statement="<你自己的措辞>" kind=${item.kind}`);
          }
        }
        lines.push('');
        lines.push('放弃某条：learn action=drop-pending fp=<fp>（账本留痕）。');
        lines.push('用户明确要求「记住」的偏好不会进这里——它由自动审查直接落盘。');
        return lines.join('\n');
      }

      if (action === 'history') {
        const name = String(args.name || '').trim();
        if (!name) return 'history 需要 name（类级技能之一）';
        const history = review.historyOf(name);
        if (!history.ok) return history.reason;
        const lines = [
          `## ${name}`,
          `文件 ${history.file}`,
          `规则 ${history.rules.length} 条（上限 ${history.budget.limit}，到了新写法会被拒，先 consolidate）｜技能加载 ${history.usage.loads} 次（${history.usage.sessions} 个会话）`,
          '',
          '### 现有规则',
        ];
        for (const rule of history.rules) {
          const when = [rule.at, rule.session ? `会话 ${rule.session}` : '', rule.kindLabel].filter(Boolean).join(' · ');
          lines.push(`- [${rule.id}] ${rule.text}${when ? `\n  来自 ${when}` : ''}`);
        }
        if (history.lessons.length) {
          lines.push('', '### 写入记录');
          for (const lesson of history.lessons) {
            lines.push(`- ${fmtTime(lesson.at)} ${lesson.action}${lesson.ruleId ? ` (${lesson.ruleId})` : ''}${lesson.reason ? `｜${lesson.reason}` : ''}`);
          }
        }
        if (history.events.length) {
          lines.push('', '### 账本');
          for (const event of history.events.slice(0, 12)) {
            lines.push(`- ${fmtTime(event.at)} ${event.action}${event.ruleId ? ` ${event.ruleId}` : ''}${event.statement ? `：${event.statement}` : ''}`);
          }
        }
        lines.push('', `撤回某条：learn action=undo name=${name} ruleId=<上面的 id>`);
        return lines.join('\n');
      }

      if (action === 'undo') {
        const name = String(args.name || '').trim();
        const ruleId = String(args.ruleId || args.id || '').trim();
        if (!name || !ruleId) return 'undo 需要 name 和 ruleId（先用 learn action=history 看 id）';
        const result = review.undoRule(name, ruleId, { reason: 'learn action=undo' });
        if (!result.ok) return result.reason;
        // The backup path is part of the receipt, not an implementation detail:
        // an undo is not a reviewed diff, so "where the previous bytes went" is
        // the thing a reader needs to be able to act on.
        return [
          `已撤回 ${name} 里的规则 ${ruleId}：${result.removed.text}`,
          `剩余 ${result.remaining} 条规则。账本已留痕，可 learn action=history ${name} 复查。`,
          result.backup ? `撤回前的字节已备份：${result.backup}` : '',
        ].filter(Boolean).join('\n');
      }

      if (action === 'consolidate') {
        // `umbrella` now means "any existing skill" on the `note` path, because
        // that is the design: a lesson about the user's own skill becomes a
        // proposal for THAT skill. Rule surgery is a different permission —
        // consolidate DELETES rule lines, and a user-authored skill changes only
        // through a reviewed diff. So the widened meaning stops here, where the
        // deletion happens; the error names the route that does not delete.
        const only = args.umbrella ? String(args.umbrella).trim() : '';
        // `Object.hasOwn`, not truthiness: `constructor` is a legal skill name
        // and `UMBRELLAS['constructor']` is the `Object` constructor — truthy.
        // A truthiness test let this exact request through to `review.consolidate`,
        // which then deleted a rule line from the user's skill.
        if (only !== '' && !Object.hasOwn(UMBRELLAS, only)) {
          return `consolidate 只处理四个内置伞形技能（${Object.keys(UMBRELLAS).join(' / ')}）：要改 ${only} 请走 learn action=note umbrella=${only}，那会提一个待批准的提案，而不是直接删规则（consolidate rewrites built-in umbrellas only; a user-authored skill changes through a reviewed proposal, never by deleting its rules here）`;
        }
        const result = review.consolidate({
          umbrella: only || null,
          dryRun: args.dryRun !== false,
          maxMerges: 30,
        });
        const lines = [result.dryRun ? '合并预览（未改动文件）' : '已合并'];
        for (const entry of result.report) {
          if (!entry.merges.length) {
            lines.push(`- ${entry.umbrella}：${entry.rules ?? entry.after} 条规则，无近似重复`);
            continue;
          }
          lines.push(`- ${entry.umbrella}：${entry.rules} 条 → ${entry.after ?? entry.rules - entry.merges.length} 条，合并 ${entry.merges.length} 组`);
          for (const merge of entry.merges.slice(0, 6)) {
            lines.push(`  · 保留 [${merge.into}]，并入 [${merge.dropped}]（相似 ${Math.round(merge.score * 100)}%）：${merge.droppedText}`);
          }
        }
        if (result.dryRun) lines.push('', '确认执行：learn action=consolidate dryRun=false');
        return lines.join('\n');
      }

      if (action === 'organize') {
        const dryRun = args.dryRun !== false;
        const provider = typeof providerStatus === 'function' ? providerStatus() || {} : {};
        const lines = [];
        lines.push(dryRun ? '整理预览（未改动任何文件）' : '整理结果');
        if (!skills.hasDedicatedRoot()) {
          // One root: there is nothing to collect. Saying "provider not
          // registered（skills 服务不可用）" here would be a fault report about a
          // mechanism this install does not use.
          lines.push(`写入位置：${skills.learnedDir}（宿主默认技能根，创建直接落在 <根>/<名字>/SKILL.md 一层）`);
          lines.push('整理：只有一个技能根，没有旧副本需要搬，也不需要技能提供者或可见性探针。');
          return lines.join('\n');
        }
        lines.push(`专用技能目录：${skills.learnedDir}`);
        lines.push(`技能提供者：${provider.registered ? '已注册 —— 这个根由本插件自己提供，不需要改宿主配置' : '尚未注册（skills 服务不可用）'}`);
        // The two consent layers, reported together so a "why did it not learn"
        // question is answerable from one place: the global default, then the
        // per-skill count that overrides it.
        const consentCfg = config && typeof config.consent === 'object' && config.consent ? config.consent : {};
        const globalAuto = consentCfg.autoLearnEnabled === true;
        const autoSkills = typeof managed.allAutoLearn === 'function' ? managed.allAutoLearn() : [];
        lines.push(`自动学习：全局默认 ${globalAuto ? '开' : '关'}｜逐技能开启 ${autoSkills.length} 个${autoSkills.length ? `（${autoSkills.slice(0, 5).join('、')}${autoSkills.length > 5 ? ' …' : ''}）` : ''}`);
        const retroCfg = config && typeof config.retrospect === 'object' && config.retrospect ? config.retrospect : {};
        const every = Number(retroCfg.everyIterations) || 0;
        lines.push(`会话审查：${retroCfg.enabled ? `开，每 ${every} 个工具回合一次` : '关（retrospect.enabled）'}｜模型 ${retroCfg.model || 'session'}`);

        // Registration alone is not proof: ask the live catalog whether it can
        // see a throwaway skill inside the folder before moving a single file.
        let live = skills.isLive();
        let liveReason = '';
        if (!dryRun) {
          const settled = typeof settleRoot === 'function' ? await settleRoot() : null;
          if (settled) {
            live = settled.live === true;
            liveReason = settled.reason || '';
          }
        } else if (typeof probeRoot === 'function') {
          const probed = await probeRoot().catch(() => null);
          if (probed) {
            live = probed.live === true;
            liveReason = probed.reason || '';
          }
        }
        lines.push(`宿主是否已能看到它：${live ? `是 —— ${liveReason || '探测通过'}` : `否 —— ${liveReason || '尚未探测'}`}`);

        const migration = migrateLegacy({ dryRun: dryRun || !live, adopt: args.adopt === true });
        if (!live) {
          lines.push(
            '',
            '还没搬迁，技能都留在原处照常可用：只有探针确认这个根真的在技能目录里，文件才会被移过去——移过去而不在目录里，等于技能凭空消失。',
          );
        } else {
          lines.push(`待收拢技能：${migration.moved.length + migration.failed.length} 个`);
        }
        for (const item of migration.moved) lines.push(`  · ${item.name}${item.dryRun || !live ? '（预览）' : ` → ${item.to}`}`);
        for (const item of migration.failed) lines.push(`  · ${item.name} 迁移失败：${item.reason}`);
        if (migration.foreign.length) {
          lines.push(
            `  · 不动这些（不是本插件创建的技能，位置由你说了算）：${migration.foreign.slice(0, 8).join(', ')}${migration.foreign.length > 8 ? ' …' : ''}`,
          );
        }
        if (dryRun) lines.push('', '确认执行：learn action=organize dryRun=false');
        return lines.join('\n');
      }

      if (action === 'doctor') {
        const provider = typeof providerStatus === 'function' ? providerStatus() || {} : {};
        const customRoots = provider.registered ? [skills.learnedDir] : [];
        const report = review.doctor({
          sessionId: currentSessionId(args),
          customRoots,
          learnedDir: skills.learnedDir,
          live: skills.isLive(),
          activeRoot: skills.activeRoot(),
          dedicatedRoot: skills.hasDedicatedRoot(),
          hostHooks: typeof hostHooks === 'function' ? hostHooks() : hostHooks,
        });
        // Three levels, three glyphs. `warn` used to render as `✗` — the same glyph as a
        // real failure — so `doctor` printed 「自检通过」 and then two ✗ lines, which reads
        // as a contradiction and is exactly the noise the warn level was added to remove.
        // Measured on the live library the moment v0.3.11 loaded: `budget:tool-recovery` and
        // `budget:environment-facts` are warnings (over the advisory count, well under the
        // character ceiling), and they were both showing as failures.
        const warned = report.checks.filter((check) => check.level === 'warn').length;
        const lines = [
          report.ok
            ? warned
              ? `自检通过（${warned} 条提示，不影响使用）`
              : '自检通过'
            : '自检发现问题',
        ];
        const note = !skills.hasDedicatedRoot()
          ? '（宿主默认技能根，不需要额外的技能提供者）'
          : provider.registered
            ? '（由本插件自注册的技能提供者提供）'
            : '（技能提供者没注册上：宿主 skills 服务不可用）';
        for (const check of report.checks) {
          const glyph = check.ok ? '✓' : check.level === 'warn' ? '!' : '✗';
          lines.push(`${glyph} ${check.id}：${check.detail}${check.id === 'host-root' ? note : ''}`);
        }
        return lines.join('\n');
      }

      if (action === 'graph') {
        const built = graph.build();
        return { file: graph.file, nodes: built.nodes.length, edges: built.edges.length, summary: built.summary };
      }

      if (action === 'note') {
        const statement = String(args.statement || args.text || '').trim();
        if (!statement) return 'note 需要 statement';
        if (hasInjection(statement)) {
          // The marker matters: the recap classifies a note by the sentence it gets back, and
          // a refusal that does not start with `未写入` reads as a write that landed.
          // The 门槛明细 line matters too, and for the same reason: the recap prints the
          // CODE (`injection`), not this paragraph, which is written for the model.
          return [
            `未写入：这条陈述命中「指令注入」特征，拒绝写入。技能库会自动加载进未来每个会话，这类文本只能当引用，不能落盘。请改写为描述性的做法。`,
            `门槛明细：injection=注入特征`,
          ].join('\n');
        }
        // The target is now ANY existing skill name, which makes it user input
        // with PATH meaning: `skills.locate` joins it straight onto a skills
        // root. So the syntax is checked HERE, before `review.remember` and
        // therefore before `skills.exists` — an illegal name must be answered
        // as a naming problem, never as "no such skill" (which invites the
        // model to retry the same string) and never as a lookup that a `../`
        // could turn into an escape. `lib/review.js` checks the same rule on
        // its own path, because the remote face files lessons directly.
        //
        // The reason sits on ONE short line on purpose: the recap shows the
        // first line cut to about forty characters, and `nameRefusal`'s full
        // paragraph (written for the model) would be cut mid-word there.
        const requested = args.umbrella === undefined || args.umbrella === null ? '' : String(args.umbrella).trim();
        if (requested !== '' && !isLegalName(requested)) {
          return [
            `未写入：技能名不合法：${requested}`,
            '门槛明细：name=illegal',
            `宿主只接受小写字母/数字，段落之间用单个 "-"，且以字母或数字开头结尾；这个名字不会落到任何技能（illegal skill name — the host would silently ignore it, so nothing is written）`,
          ].join('\n');
        }
        const kind = KIND_ALIASES[String(args.kind || '').toLowerCase()] || 'TECHNIQUE';
        const result = review.remember({
          statement,
          kind,
          source: 'note',
          session: currentSessionId(args),
          umbrella: requested || null,
          note: 'learn action=note',
        });
        if (!result.ok) {
          // An unadopted target is NOT a rejected lesson: nothing was refused,
          // the lesson simply has no home until its owner adopts the skill.
          // Printing the bare reason (`未写入：unadopted`) hid both the skill and
          // the way to collect it, and the recap — which reads this sentence —
          // had nothing to render. The producer already writes the exact
          // bilingual line (`unadoptedRefusal`), so this branch reprints it
          // instead of inventing a second wording.
          if (result.candidate === true) {
            return `未写入：${result.message}`;
          }
          // `check.code` (not `check.reason`) goes into 门槛明细. The reason is a
          // sentence written to teach the model how to pass, and the recap used to
          // render it verbatim in a 40-character footnote, where it arrived cut in
          // half. The code is exactly the width of a glance, and the full reason is
          // still right above it on the first line.
          //
          // A refusal that is not a gate refusal (`budget`) carries no checks, so it
          // names its own code. The line has to be here either way: the recap reads
          // the code off it, and without one the footnote falls back to quoting a
          // ninety-character sentence into forty characters.
          const detail = result.checks
            ? result.checks.map((check) => `${check.id}=${check.ok ? 'ok' : (check.code || check.id)}`).join('；')
            : (result.code || '');
          return [
            `未写入：${result.reason}`,
            detail ? `门槛明细：${detail}` : '',
          ].filter(Boolean).join('\n');
        }
        // A PROPOSAL is not a write. The generic receipt below says
        // `已写入 ${result.umbrella} 的规则` for every ok result, and the filed
        // result deliberately has no `umbrella` (it is a patch for a named
        // target): the model was told a write had landed, with a literal
        // `undefined` in the sentence, while the file was untouched and a diff
        // sat in the review queue. Receipts are the model's only view of what
        // happened, so this branch reports the truth in both languages.
        if (result.id && result.proposal) {
          return [
            `已提提案（未写入文件）：${result.name} 的补丁已进审查队列 id=${result.id}，批准后才会写入（proposal filed for ${result.name} — nothing was written until it is approved）`,
            `文件 ${result.file}`,
          ].filter(Boolean).join('\n');
        }
        if (result.reinforced) {
          return `已并入既有规则（${result.umbrella} / ${result.ruleId}）：${result.rule}\n同一件事学第二次是加强，不再新增一条。`;
        }
        return [
          `已写入 ${result.umbrella} 的规则 ${result.ruleId}：${result.rule}`,
          `文件 ${result.file}`,
          result.warning || '',
        ].filter(Boolean).join('\n');
      }

      if (action === 'pin') {
        const name = String(args.name || '').trim();
        if (!name) return 'pin 需要 name';
        const result = curator.setPinned(name, args.pinned !== false);
        return `${result.pinned ? '已 pin' : '已取消 pin'}：${result.name}（当前 pin 列表：${result.pinnedList.join(', ') || '空'}）\npin 的技能跳过一切自动流转，包括归档。`;
      }

      if (action === 'archive') {
        const name = String(args.name || '').trim();
        if (!name) return 'archive 需要 name';
        // Authorization FIRST — this used to run after the existence check and
        // could therefore archive anything in the shared skills root.
        const verdict = managed.canDestroy(name, { adopt: args.adopt === true });
        if (!verdict.ok) return verdict.reason;
        const result = skills.archive(name, {
          archiveDir: join(store.dirs.archive, 'skills'),
          managed: (key) => managed.isManaged(key),
          adopt: args.adopt === true,
        });
        if (!result.ok) return result.reason;
        managed.release(name);
        store.appendLedger({ action: 'skill.archive', skill: name, from: result.from, to: result.to, adopted: result.adopted === true });
        return `已归档 ${name} → ${result.to}（不是删除，可原样移回）${result.adopted ? '\n注意：该技能不是本插件创建的，这次归档是你显式 adopt 的结果，账本已留痕。' : ''}`;
      }

      if (action === 'restore-pending') {
        const fp = String(args.fp || args.id || '').trim();
        if (!fp) return 'restore-pending 需要 fp（从 learn action=pending 的输出里取）';
        const result = review.promoteProposal(fp, { session: currentSessionId(args) });
        return result.ok ? `已提升为规则：${result.rule || result.ruleId}` : `未提升：${result.reason}`;
      }

      if (action === 'drop-pending') {
        // A queue with no discard is a queue that only grows. `dropProposal`
        // existed in lib/review.js and nothing ever called it.
        const fp = String(args.fp || args.id || '').trim();
        if (!fp) return 'drop-pending 需要 fp（从 learn action=pending 的输出里取）';
        const result = review.dropProposal(fp, { reason: String(args.reason || 'learn action=drop-pending') });
        if (!result.ok) return result.reason;
        return `已丢弃候选 ${result.dropped.id}：${String(result.dropped.statement).slice(0, 120)}\n账本留痕；同一件事再出现会被重新提出。`;
      }

      return `未知动作：${action}`;
    },
  });

  // ---------------------------------------------------------- learn_review ---
  const learnReview = define({
    name: 'learn_review',
    description: [
      '对当前会话跑一次事后审查：把窗口里的纠正、失败与修法变成「候选教训」。',
      '注意：自动审查只提出候选（propose），不写技能文件。确认要写时用 learn_skill_manage create 或 learn action=note。',
      'dry-run 只列出会提出哪些候选，不落盘。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['run', 'dry-run', 'session'], description: 'run/dry-run 用确定性规则提候选；session 让会话自己的模型事后审一次（会调用模型，按 cached prefix 计费）' },
      session: { type: 'string', description: '目标会话 id，默认当前会话' },
      minWeight: { type: 'number', description: '覆盖观测权重门槛（默认取配置）' },
    },
    output: output((value) => json(value)),
    isConcurrencySafe: () => false,
    async execute(args = {}) {
      const session = String(args.session || '').trim();
      const wanted = String(args.action || 'dry-run').toLowerCase();
      /**
       * `session` is the model-judged pass. It is a separate action rather than a
       * flag on `run` because the two answer different questions and cost
       * different things: `run` is free and deterministic, `session` spends a
       * model call. A caller should never have to guess which one it triggered.
       */
      if (wanted === 'session') {
        if (typeof runSessionReview !== 'function') {
          return { ok: false, reason: 'no-reviewer', message: '没有接上会话审查器（no session reviewer is wired in this composition）' };
        }
        if (!session) return { ok: false, reason: 'no-session', message: 'session 审查需要明确的会话 id（the session action needs an explicit session id）' };
        return runSessionReview(session, { reason: 'tool' });
      }
      const dryRun = wanted !== 'run';
      const sessions = session ? [session] : [...capture.sessions.keys()];
      if (!sessions.length) return { ok: true, note: '当前没有观测窗口（这个进程还没看到会话事件）', sessions: [] };
      const results = sessions.map((id) => review.runReview(id, {
        dryRun,
        minWeight: Number.isFinite(Number(args.minWeight)) ? Number(args.minWeight) : config.review.minWeight,
      }));
      const filed = results.reduce((n, result) => n + (result.filed || 0), 0);
      return {
        ok: true,
        dryRun,
        sessions: results.map((result) => ({
          session: result.session,
          observations: result.observations,
          filed: result.filed,
          pendingTotal: result.pendingTotal,
          proposals: result.proposals,
          skipped: result.skipped,
        })),
        filed,
        next: dryRun ? '确认要记的话：learn_review action=run，再用 learn_skill_manage create 落成技能' : '用 learn action=pending 查看候选',
      };
    },
  });

  // --------------------------------------------------------- learn_curator ---
  const learnCurator = define({
    name: 'learn_curator',
    description: [
      '技能库的闲置维护（curator）：按活动时间流转生命周期、只归档不删除、pin 的技能跳过一切自动流转。',
      '归档范围是作者身份，不是记录也不是采纳：只有 createdBy=learn（本循环自己创建的）技能会被移动；用户原创最多只被报告为陈旧，永不归档（archive scope is authorship, not a record and not adoption: only createdBy=learn skills may move; originals are reported stale at most）',
      '动作：status（默认）| run | dry-run | pause | resume。',
      '它空闲触发，没有常驻定时器；用户前台回合永远优先',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['status', 'run', 'dry-run', 'pause', 'resume'], description: '默认 status' },
      force: { type: 'boolean', description: 'run 时忽略「距上次维护不足一个周期 / 未空闲」的闸门' },
    },
    output: output((value) => (typeof value === 'string' ? text(value) : json(value))),
    isConcurrencySafe: () => false,
    async execute(args = {}) {
      const action = String(args.action || 'status').toLowerCase();
      if (action === 'status') {
        const snapshot = curator.snapshot();
        // The SAME decision function the scheduler uses. The old tool answered
        // with idleMs = +∞ and cheerfully printed 「会」 while the real gate was
        // closed forever, which is worse than no status at all.
        const decision = curator.shouldRunNow({});
        const state = store.loadState();
        const lines = [
          // Ownership and archive eligibility are two questions with two
          // answers: a pre-fork record, an imported or migrated skill is owned
          // without being authored, and adoption is neither.
          `受管技能 ${snapshot.skills.filter((row) => row.managed).length} 个｜本循环创建 ${snapshot.skills.filter((row) => row.eligible).length} 个（只有这些能被归档）｜受保护 ${snapshot.skills.filter((row) => row.protected).length} 个`,
          `空闲 ${snapshot.idleHours === null ? '未知' : `${snapshot.idleHours}h`}｜上次维护 ${fmtTime(snapshot.lastRunAt)}｜已运行 ${snapshot.runs} 次｜已归档 ${snapshot.archived} 个`,
          `门槛：${snapshot.thresholds.staleAfterDays} 天未动=陈旧（只报告）、${snapshot.thresholds.archiveAfterDays} 天=归档（仅本循环创建的技能；用户原创只报陈旧）、空闲 ≥${snapshot.thresholds.minIdleHours}h、周期 ≥${snapshot.thresholds.intervalHours}h`,
          `多久问一次：每 ${snapshot.thresholds.tickMinutes} 分钟检查一次是否到期（检查很便宜；真正跑不跑由上面那条闸门决定）`,
          `现在会不会跑：${decision.run ? '会' : '不会'}（${decision.reason}）`,
          state.curator_paused ? '自动维护已暂停（pause）。' : '',
        ].filter(Boolean);
        if (snapshot.skills.length) {
          lines.push('');
          for (const row of snapshot.skills) {
            lines.push(
              // `eligible` is authorship, `managed` is ownership: a pre-fork or
              // imported record is owned without being authored, so it needs
              // its own word or it reads as archivable.
              `- ${row.name}｜${row.action}${row.pinned ? '｜pinned' : ''}${row.protected ? '｜protected' : ''}${row.managed ? (row.eligible ? '' : '｜owned-not-authored') : '｜external'}｜${row.ageDays} 天未动｜加载 ${row.loads} 次`,
            );
            if (row.note) lines.push(`  ${row.note}`);
          }
        }
        return lines.join('\n');
      }
      if (action === 'pause' || action === 'resume') {
        store.updateState((state) => {
          state.curator_paused = action === 'pause';
          return state;
        });
        return action === 'pause' ? '自动维护已暂停（手动 learn_curator run 仍可用）。' : '自动维护已恢复。';
      }
      if (store.loadState().curator_paused && action === 'run' && args.force !== true) {
        return '自动维护处于暂停状态；确实要跑请加 force=true。';
      }
      const result = curator.run({ dryRun: action === 'dry-run', force: args.force === true });
      if (!result.ran) return `没有运行：${result.reason}`;
      const lines = [
        result.dryRun ? '维护预览（未改动文件）' : '维护已完成',
        `原因：${result.reason}`,
        `归档 ${result.moved.length} 个${result.moved.length ? `：${result.moved.map((item) => item.name).join(', ')}` : ''}`,
        `跳过 ${result.skipped.length} 个`,
      ];
      for (const item of result.skipped.slice(0, 10)) lines.push(`- 跳过 ${item.name}${item.reason ? `：${item.reason}` : item.action ? `（${item.action}，${item.ageDays} 天）` : ''}`);
      // CURATOR_INVARIANTS is an ARRAY. It used to be `.trim()`ed here, which
      // throws "trim is not a function" — so `learn_curator action=run` crashed
      // on its last line, after the maintenance pass had already happened. The
      // tool that reports what the curator did was the one tool nobody ran.
      lines.push('', ...CURATOR_INVARIANTS.slice(0, 3).map((line) => `· ${line}`));
      return lines.join('\n');
    },
  });

  // ---------------------------------------------------- learn_skill_manage ---
  const skillManage = define({
    name: 'learn_skill_manage',
    description: [
      '这是唯一被允许的技能库写入口：读、建、改、删。',
      `写入前会做内容卫生：脱敏、{{ 转义、注入特征拒收、超长行折断。技能库根目录 ${config.skillsRoot}。`,
      'delete 只对本插件创建的技能生效（managed.json），删别人写的技能必须显式 adopt=true。',
      '删除是唯一不可逆的动作，所以默认先归档：整份技能会被移进 learn/data/archive/skills，随时能移回来。要连归档副本一起抹掉，传 confirm=true。',
      'update 默认拒绝让受保护技能的规则变少（防止一次「整理」把学到的规则静默清空）；确实要减少规则，一次一条用 learn action=undo，整体重写才传 dropRules=true。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['create', 'update', 'read', 'delete', 'archive'], description: '默认 create' },
      name: { type: 'string', description: 'kebab-case 类级技能名，禁止 PR 号/日期/错误串/库名' },
      description: { type: 'string', description: '一句话说明它覆盖哪一类任务、什么时候该加载' },
      whenToUse: { type: 'string', description: '可选的触发条件（写给未来的自己看）' },
      summary: { type: 'string', description: '正文开头：这个技能解决什么' },
      conditions: { type: 'array', description: '适用条件', items: { type: 'string' } },
      steps: { type: 'array', description: '过程步骤，越具体越好（命令、路径、顺序）', items: { type: 'string' } },
      pitfalls: { type: 'array', description: '坑：规则 + 一句为什么', items: { type: 'string' } },
      verification: { type: 'array', description: '怎么算做对了', items: { type: 'string' } },
      notApplicable: { type: 'array', description: '不适用条件', items: { type: 'string' } },
      body: { type: 'string', description: '直接给 markdown 正文，替代 summary/steps/...' },
      overwrite: { type: 'boolean', description: 'create 时覆盖同名技能（默认拒绝）' },
      adopt: { type: 'boolean', description: '接管一个非本插件管理的同名技能（默认拒绝）' },
      dropRules: { type: 'boolean', description: 'update 时允许本次写入比现在少几条规则（默认拒绝静默缩水）' },
      confirm: { type: 'boolean', description: 'delete 时连归档副本一起删除（真正不可恢复）' },
    },
    output: output((value) => (typeof value === 'string' ? text(value) : json(value))),
    isConcurrencySafe: () => false,
    async execute(args = {}) {
      const action = String(args.action || 'create').toLowerCase();
      const name = String(args.name || '').trim();

      if (action === 'read') {
        if (!name) return { ok: false, reason: '需要 name' };
        const record = skills.read(name);
        if (!record) return { ok: false, reason: `技能不存在：${name}`, file: skills.fileFor(name) };
        return {
          ok: true,
          name,
          file: record.file,
          legacy: record.legacy,
          description: record.meta.description || '',
          rules: skills.readRules(name).map((rule) => ({ id: rule.id, text: rule.text })),
          usage: managed.usageOf(name),
          body: record.body,
        };
      }

      if (action === 'delete' || action === 'archive') {
        // Authorization FIRST. The old code returned before this check, which
        // meant `delete`/`archive` could destroy any skill in the shared root.
        const verdict = managed.canDestroy(name, { adopt: args.adopt === true });
        if (!verdict.ok) return { ok: false, reason: verdict.reason };
        if (action === 'archive') {
          const result = skills.archive(name, {
            archiveDir: join(store.dirs.archive, 'skills'),
            managed: (key) => managed.isManaged(key),
            adopt: args.adopt === true,
          });
          if (!result.ok) return { ok: false, reason: result.reason };
          managed.release(name);
          store.appendLedger({ action: 'skill.archive', skill: name, to: result.to, adopted: result.adopted === true });
          return { ok: true, archived: name, to: result.to, recoverable: true };
        }
        // `delete` used to be an unconditional rmSync: irreversible, and the
        // tool description never said so. A model that mistyped a name destroyed
        // a skill. Default now: move the whole directory into the plugin's
        // archive (the same place action=archive uses) so a wrong delete is one
        // move away from being undone. Only `confirm=true` really destroys, and
        // the ledger records which of the two happened.
        if (args.confirm !== true) {
          const saved = skills.archive(name, {
            archiveDir: join(store.dirs.archive, 'skills'),
            managed: (key) => managed.isManaged(key),
            adopt: args.adopt === true,
          });
          if (!saved.ok) return { ok: false, reason: saved.reason };
          managed.release(name);
          store.appendLedger({ action: 'skill.delete', skill: name, to: saved.to, recoverable: true, adopted: saved.adopted === true });
          return {
            ok: true,
            deleted: name,
            archivedTo: saved.to,
            recoverable: true,
            note: `已删除，但先把整份技能留在了 ${saved.to}。移回来就能恢复；确认永远不要了，再用 action=delete confirm=true 抹掉归档副本。`,
          };
        }
        const result = skills.remove(name, { managed: (key) => managed.isManaged(key), adopt: args.adopt === true });
        if (!result.ok) return { ok: false, reason: result.reason };
        managed.release(name);
        store.appendLedger({ action: 'skill.delete', skill: name, dir: result.dir, recoverable: false, adopted: args.adopt === true });
        return {
          ok: true,
          deleted: name,
          dir: result.dir,
          recoverable: false,
          note: '技能目录已删除（confirm=true，不可恢复），账本留痕',
        };
      }

      const existing = skills.read(name);
      if (existing && !existing.legacy && action === 'create' && args.overwrite !== true && managed.isManaged(name)) {
        return {
          ok: false,
          reason: `${name} 已存在且是本插件管理的技能。要改内容请用 action=update（或 create 加 overwrite=true）；要先看内容用 action=read。`,
          file: existing.file,
        };
      }
      if (existing && !managed.isManaged(name)) {
        if (args.adopt !== true) {
          return {
            ok: false,
            reason: `${name} 已存在，但不是本插件创建的（不在 managed.json）。直接覆盖会破坏用户自己写的技能；确认要接管请显式 adopt=true，它会记进 managed.json 与账本。`,
            file: existing.file,
          };
        }
      }
      if (existing && existing.legacy && args.adopt === true) {
        const moved = skills.adoptIntoRoot(name);
        if (moved.ok) store.appendLedger({ action: 'skill.organize', skill: name, from: moved.from, to: moved.to, reason: 'adopt' });
      }
      if (!NAME_RE.test(name)) {
        return { ok: false, reason: `技能名不合法：${JSON.stringify(name)}。要用 kebab-case 的类级名字（例如 dependency-install-recovery），不要用 PR 号、日期或错误串。` };
      }

      const body = args.body ? String(args.body) : buildBody(args);
      if (!body.trim()) return { ok: false, reason: '需要 body，或 summary/steps/pitfalls 里至少一项' };

      const description = String(args.description || '').trim();
      const screened = screenDescription(description);
      if (!description) return { ok: false, reason: '需要 description（它是未来唯一的路由信号）' };
      // `screenDescription` used to redact an injection hit and hand back the mutilated
      // text, and only `clipped` was read here, so the redaction and its `issues` note
      // never reached anyone. Both the refusal and the notes are reported now.
      if (screened.refused.length > 0) {
        return { ok: false, reason: `description 被拒：${screened.refused.join('；')}`, issues: screened.issues };
      }

      // A NEW name goes through the fork's create funnel, never through
      // `write()`.
      //
      // `write()` regenerates the whole document from parsed fields and has no
      // lint gate, no adoption and no authorship. Through this tool that meant a
      // body the funnel rejects landed anyway, and the sidecar record came out
      // owned by the plugin but neither adopted nor created-by-learn — a skill
      // that could never be proposed to and could never be archived, i.e.
      // permanent dead bookkeeping. One funnel, one gate: `create` refuses an
      // existing name by itself, so the two branches cannot both write.
      //
      // Everything the tool's parameters carried is passed through instead of
      // being silently dropped on the new-name path:
      //   `whenToUse` -> frontmatter `learn-when` (meta, like write() did)
      //   `rule`      -> frontmatter `learn-rule`
      //   provenance  -> `source` on the sidecar record, `session` on the ledger
      //                  row, `sample` as the language evidence
      //   description, body (raw `body` or the built sections)
      //   language    -> review.languageFor(sample)
      // `create` claims and adopts on its own; a second claim/adopt here would
      // duplicate (or contradict) what it already recorded.
      if (!existing) {
        const sample = [args.whenToUse, args.summary, args.statement, ...(Array.isArray(args.steps) ? args.steps : []), ...(Array.isArray(args.pitfalls) ? args.pitfalls : [])]
          .map((value) => (typeof value === 'string' ? value.trim() : ''))
          .filter(Boolean)
          .join('\n');
        // `languageFor` may answer `'und'` (a command-only sample): create must
        // not record "could not tell", so `'und'` stays the caller's `'auto'` and
        // create's own documented order takes over from there.
        const detected = typeof review?.languageFor === 'function' ? review.languageFor(sample) : 'und';
        const session = currentSessionId(args);
        const created = skills.create({
          name,
          description: screened.text,
          body,
          language: detected === 'zh' || detected === 'en' ? detected : 'auto',
          provenance: {
            source: action,
            ...(session ? { session } : {}),
            ...(sample ? { sample } : {}),
          },
          meta: {
            'learn-when': args.whenToUse ? String(args.whenToUse) : undefined,
            'learn-rule': args.rule ? String(args.rule) : undefined,
          },
        });
        if (!created.ok) {
          return { ok: false, reason: `创建被拒：${created.reason}`, issues: created.issues };
        }
        return {
          ok: true,
          action: 'created',
          name,
          file: created.path,
          description: screened.text,
          descriptionChars: screened.length,
          descriptionLimit: screened.limit,
          issues: created.issues,
          rules: skills.readRules(name).length,
          adopted: created.adopted,
          language: created.language,
          languageSource: created.languageSource,
        };
      }

      const written = skills.write(name, {
        description,
        body,
        dropRules: args.dropRules === true,
        meta: {
          'learn-when': args.whenToUse ? String(args.whenToUse) : undefined,
          'learn-rule': args.rule ? String(args.rule) : undefined,
        },
      });
      if (!written.ok) {
        return { ok: false, reason: `写入被拒：${(written.refused || []).join('；')}`, issues: written.issues };
      }
      managed.claim(name, {
        kind: 'manual',
        source: action,
        rules: skills.readRules(name).length,
        file: written.file,
        // The one create/update path allowed to take ownership: the caller
        // explicitly adopted (overwrote) a skill this plugin did not write.
        // Every other claim is bookkeeping and must preserve `owner: null`.
        owner: Boolean(existing) && args.adopt === true ? true : undefined,
      });
      store.appendLedger({
        action: action === 'update' ? 'skill.update' : 'skill.create',
        skill: name,
        file: written.file,
        description: screened.text,
        adopted: Boolean(existing) && args.adopt === true,
      });
      return {
        ok: true,
        action: existing ? 'updated' : 'created',
        name,
        file: written.file,
        description: written.fit.text,
        descriptionChars: written.fit.length,
        descriptionLimit: written.fit.limit,
        issues: written.issues,
        rules: skills.readRules(name).length,
      };
    },
  });

  // --------------------------------------------------------- learn_skills ---
  const learnSkills = define({
    name: 'learn_skills',
    description: '在本插件管理的技能里按语义/词面检索（用于「这个任务我是不是已经学过」），并返回最相关的技能名与加载建议。\n它是检索入口，不是写入入口：找到后用 skill 工具按名加载，或 learn_skill_manage 增补。',
    parameters: {
      query: { type: 'string', required: true, description: '任务描述或关键词' },
      limit: { type: 'number', description: '返回条数，默认 5' },
    },
    output: output((value) => (typeof value === 'string' ? text(value) : json(value))),
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const query = String(args.query || '').trim();
      if (!query) return '需要 query';
      const limit = Math.min(20, Math.max(1, Number(args.limit) || 5));
      const hits = skills.search(query, limit);
      // Rules are searchable too: an umbrella may hold the answer even when the
      // description does not mention the query.
      const ruleHits = [];
      for (const rule of review.allRules()) {
        const score = tokenOverlap(query, rule.text);
        if (score > 0.34) ruleHits.push({ umbrella: rule.umbrella, id: rule.id, text: rule.text, score });
      }
      ruleHits.sort((a, b) => b.score - a.score);
      if (!hits.length && !ruleHits.length) {
        return `没有匹配的已学技能。可以用 learn_review dry-run 看本会话能不能蒸出新候选。`;
      }
      const lines = ['## 已学技能命中'];
      for (const hit of hits) {
        lines.push(`- ${hit.name}（相关度 ${Math.round(hit.score * 100) / 100}）${hit.description ? `\n  ${hit.description}` : ''}\n  文件 ${hit.file}`);
      }
      if (ruleHits.length) {
        lines.push('', '## 规则命中');
        for (const hit of ruleHits.slice(0, limit)) {
          lines.push(`- [${hit.umbrella} / ${hit.id}] ${hit.text}（相关度 ${Math.round(hit.score * 100) / 100}）`);
        }
      }
      lines.push('', '加载：用 skill 工具按名加载对应技能；要补充用 learn_skill_manage update。');
      return lines.join('\n');
    },
  });

  return {
    learn,
    learnReview,
    learnCurator,
    skillManage,
    learnSkills,
  };
}

/** Assemble a markdown body from the structured arguments. */
function buildBody(args) {
  const parts = [];
  const summary = String(args.summary || '').trim();
  if (summary) parts.push(summary);
  const section = (title, items) => {
    const list = (Array.isArray(items) ? items : []).map((item) => String(item).trim()).filter(Boolean);
    if (!list.length) return;
    parts.push('', `## ${title}`, ...list.map((item) => `- ${item}`));
  };
  section('适用条件', args.conditions);
  section('过程', args.steps);
  section('坑', args.pitfalls);
  section('验证', args.verification);
  section('不适用', args.notApplicable);
  if (!parts.length) return '';
  const head = String(args.title || '').trim();
  const title = head ? `# ${head}\n\n` : '';
  return `${title}${parts.join('\n').replace(/^\n+/, '')}`.trim();
}

/** Cheap lexical overlap used to search stored rules. */
function tokenOverlap(query, text) {
  const left = new Set((String(query).toLowerCase().match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{1,4}/g) || []));
  const right = new Set((String(text).toLowerCase().match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{1,4}/g) || []));
  if (!left.size || !right.size) return 0;
  let overlap = 0;
  for (const token of left) if (right.has(token)) overlap += 1;
  return overlap / left.size;
}

export { safeJson, buildBody, sessionIdFrom, resolveProfileDir, RULE_BUDGET };
