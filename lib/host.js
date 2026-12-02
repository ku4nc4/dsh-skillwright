/**
 * The host extension points this plugin actually uses — and why each one is the
 * weakest sufficient one.
 *
 * The capability ladder, weakest first (from the host's own plugin guide):
 *
 *   ctx.tools.restrict()  remove tools from view      — it cannot refuse, only hide
 *   ctx.tools.guard()     synchronous deny            — cannot be argued with
 *   waterfall listeners   (tools/pre-execute, …)      — can rewrite, async
 *   system-prompt assembly                            — replaces everything
 *
 * This module stays on the first two rungs it needs and does not climb. Every
 * registration is optional: `ctx.get(name)` returns undefined on a build without
 * the service, and a missing service degrades to "the plugin works, that one
 * safety net is absent" rather than "the plugin does not load".
 *
 * ORDERING NOTE. None of these hooks may run before the root probe has answered.
 * The guard compares against `skills.learnedDir` and `skills.flatRoot`; before
 * the probe, the plugin does not yet know whether the dedicated root is visible,
 * so a guard built then would deny the wrong path. `createHostHooks` is
 * therefore called from the `.finally()` of the probe, alongside the always-on
 * skill write — the same reason, in the same place.
 */

import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { DEFAULT_SKILL_NAME } from './skillfile.js';
import { escapeBraces } from './sanitize.js';
import { proseLanguage } from './text.js';

/**
 * Lexical path normalisation: resolve `.` and `..`, unify separators, keep the
 * drive letter. No filesystem calls and no dependency on the process cwd, so the
 * same answer comes out wherever it is called from.
 *
 * This matters for a GUARD specifically. A guard that compares raw strings is
 * defeated by `…/learned/x/../../learned/x/SKILL.md` — textually inside, and
 * also textually evadable by climbing out and back in. Normalising first makes
 * the check strictly harder to slip past, and it does so without inventing an
 * answer for a relative path: `..` at the front of a relative path is kept
 * rather than silently resolved against a directory the caller never named.
 */
export function normalizePath(input) {
  let text = String(input == null ? '' : input).replace(/\\/g, '/');
  if (!text) return '';
  // On POSIX a run of leading slashes is ONE slash — Node's own resolver does
  // the same, and the host's file tools go through it. Keeping `//root/.dsh/…`
  // as a UNC root made the guard compare a path that matched no skill root
  // while the host wrote the real file: a bypass, not a style question. Windows
  // keeps the UNC meaning, where `//server/share` is a network root.
  if (process.platform !== 'win32') text = text.replace(/^\/{2,}/, '/');
  const drive = /^[a-zA-Z]:/.exec(text);
  const unc = !drive && text.startsWith('//');
  const absolute = Boolean(drive) || text.startsWith('/');
  const rest = drive ? text.slice(2) : unc ? text.slice(2) : text;
  const out = [];
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!absolute) out.push('..');
      continue;
    }
    out.push(part);
  }
  const body = out.join('/');
  if (drive) return `${drive[0]}/${body}`;
  if (unc) return `//${body}`;
  return absolute ? `/${body}` : body;
}

/**
 * Is `target` inside `root`? Normalised first, then compared segment-wise, so a
 * sibling that merely shares a prefix (`…/skills/learned-old` vs
 * `…/skills/learned`) is not mistaken for a child.
 */
export function isInside(target, root) {
  const t = normalizePath(target);
  const r = normalizePath(root).replace(/\/+$/, '');
  if (!t || !r) return false;
  const lower = (text) => (/^[a-zA-Z]:|^\/\//.test(text) ? text.toLowerCase() : text);
  const [a, b] = [lower(t), lower(r)];
  return a === b || a.startsWith(`${b}/`);
}

/**
 * The disciplines that belong in front of the model, as opposed to inside the
 * skill file.
 *
 * This text is BYTE-STABLE on purpose. It is registered once at activation and
 * never rewritten, so it costs one prompt prefix and keeps the prompt cache
 * intact. Anything that must vary (the queue and learned-rule excerpt) is
 * registered through the host's runtime-context channel, which projects sourced
 * user-role snapshots instead of mutating the system prompt between steps.
 *
 * THE STANCE IS HERMES'S, AND SO IS THE UNIT. Its reviewer prompt
 * (`agent/background_review.py`, `_SKILL_REVIEW_PROMPT`) opens with "Be ACTIVE —
 * most sessions produce at least one skill update, even if small. A pass that
 * does nothing is a missed learning opportunity, not a neutral outcome" and
 * closes with "'Nothing to save.' is a real option but should NOT be the
 * default." Its do-not-capture list ("environment-dependent failures",
 * "negative claims about tools", "one-off task narratives") comes AFTER the
 * expectation, not instead of it.
 *
 * The text this replaced did the opposite. It opened 「把『下一次还会用到』的
 * 东西写下来。值得写的：」 and spent two of its five paragraphs on what is NOT
 * worth writing, ending 「拒了就是拒了」. A measured read of the ledger on
 * 2026-10-04 says what a permission read as a prohibition produces: 861 review
 * passes, 18 proposals ever filed, and 5 rules from the automatic path against
 * 43 from the model's own `learn action=note`.
 *
 * THE WORD FOR THE UNIT IS 「任务」, NOT 「回合」, and that distinction is the
 * correction in v0.3.9. Hermes's second review caught it: when the sentence was
 * moved into this section the unit silently became the TURN, and this plugin's
 * judge is a regex over one sentence where Hermes's is a model reading a whole
 * conversation. The same word 「主动」 means "find one thing in this conversation"
 * there and "write something every turn" here — which is how `tool-recovery`
 * reached 35 rules and `environment-facts` 23, most of them statements rather
 * than techniques. Task-level: be active. Turn-level: silence is the default.
 */
/**
 * The discipline section, per language.
 *
 * The plugin used to inject a Chinese-only block into EVERY session's system
 * prompt, whatever the user spoke. The model reads that block as its
 * instructions, so an English-speaking user got an agent that answered in
 * Chinese and narrated its own process in Chinese - a reply they could not read.
 * The fix is not translation for its own sake: the prompt has to be in the
 * session's language, because that is the language the answer comes back in.
 *
 * `language.fallback` picks it when pinned; otherwise the session's own text
 * does (`pickDisciplineLanguage`). English is the fallback of last resort.
 */
const DISCIPLINE_ZH = `[learn] 学习回路

一个任务结束时问自己一句：这次任务里有没有「下一次还会用到」的东西？多数任务里至少有一件，哪怕很小——一条排障路径、一个参数、一处偏好、一个刚被验证的做法。但单位是任务，不是回合：多数回合什么都不必写，那是正常的，不要为了让每一轮都有产出而制造规则。「没什么可记的」是真实的答案，只是别让它成为默认。

值得写的（learn action=note 的 kind）：
· 用户纠正了你的做法 / 风格 / 格式 / 详略，或明确要求你记住（记住 / 以后都 / 别再）→ kind=user-correction、remember-request，当场写，不要只口头答应。
· 失败后真正修好的做法 → kind=recovered-failure；顺手有效、下次还能用的做法或命令 → kind=technique。
· 本机 / 本仓库的固定事实（路径、版本、命令、开关）→ kind=durable-fact，且必须给出具体对象。
· 用户对输出形态的长期偏好 → kind=user-preference；某个已加载的技能本身是错的 → kind=skill-wrong，能改就直接用 learn_skill_manage 改掉。
· 关于 agent 回路、提示词、判定门槛本身的经验（怎么排拒绝清单、怎么让审查真的学东西）→ kind=technique，指定 umbrella=agent-engineering。这类自指内容不要塞进上面三把任务伞。

写之前问一句「动作测试」：未来某次会话只看这一条，会不会换一条命令、换一个顺序、或者停手不做某事？说不出被改变的那个动作，就是陈述而不是做法，不写。

不值得写的：这一轮才有的任务指令、过程叙述（「我先…然后…」）、工具输出原文、没有具体对象的说法。环境相关的偶发失败要记成「怎么装 / 怎么配」（安装命令、配置项、要设的环境变量），不要记成「这个工具不行」。

写法：命令名、参数、路径、文件名都用反引号括起来（\`--dry-run\`、\`lib/text.js\`）——门槛靠反引号里的东西认出「具体对象」，同一句话不加反引号会被拒。一条别超过 200 字，超了同样进不去，而且反引号加得再多也没用：长句里的路径会被当成顺带提到。有一条以上的事实就分开几条写。一把伞的规则条数只是提示线，不拦人；拦人的是正文的字符上限，到了就写不进去——那时先 \`learn action=consolidate dryRun=true\` 看一眼有没有真能合并的，没有就退掉最旧的一条（\`learn action=undo\`），或者承认一把伞装不下这一类、另建一个更专门的技能。别把「先合并」当成一句口号念，它有时候是堵死的。

技能是唯一被校验的写入口，用 learn_skill_manage；不要用 shell 改技能文件，直接 write / edit / str_replace_editor 会被拦下。`;

const DISCIPLINE_EN = `[learn] Learning loop

At the end of a task, ask yourself: is there anything here that a future session would use? Most tasks have at least one thing, however small - a debugging path, a parameter, a preference, a practice that just got verified. The unit is the TASK, not the turn: most turns have nothing worth writing, and that is normal. Do not manufacture a rule to make every turn produce something. "Nothing worth recording" is a real answer; just do not let it become the default.

Worth writing (the kind of \`learn action=note\`):
- The user corrected your approach / style / format / level of detail, or explicitly asked you to remember (remember / from now on / never again) -> kind=user-correction, remember-request. Write it on the spot; do not just say you will.
- A failure you actually fixed -> kind=recovered-failure; a practice that worked smoothly and is reusable -> kind=technique.
- A fixed fact about this machine or this repo (path, version, command, switch) -> kind=durable-fact, and it must name the concrete object.
- A long-term preference about output shape -> kind=user-preference; if a loaded skill is itself wrong -> kind=skill-wrong, and fix it directly with learn_skill_manage when you can.
- Lessons about the agent loop itself (how to word prompts, how to order a refusal list, how to make a review actually learn) -> kind=technique with umbrella=agent-engineering. Do not put this self-referential material in the three task umbrellas.

Before writing, apply the "action test": if a future session saw only this line, would it run a different command, in a different order, or stop doing something? If you cannot name the action it changes, it is a statement, not a practice - do not write it.

Not worth writing: task instructions that apply only to this turn, narration of process ("first I... then..."), raw tool output, or claims with no concrete object. An environment failure that happens once should be recorded as how to install / configure (the install command, the config key, the env var to set), not as "this tool is broken".

Wording: wrap command names, parameters, paths and file names in backticks (\`--dry-run\`, \`lib/text.js\`). The gate recognises a concrete object by what is inside backticks; the same sentence without them is refused. One rule stays under 200 characters - longer than that is refused, and adding more backticks does not help: in a long sentence the paths read as incidental mentions. If you have more than one fact, write them as separate rules.

Skills are the only validated write path: use learn_skill_manage. Do not edit skill files with shell commands; a direct write / edit / str_replace_editor is blocked.`;

/**
 * Which language a SAMPLE is, with `auto` resolving to what can be detected.
 *
 * Kept deliberately thin and non-authoritative: it answers "is this Chinese or
 * not" for the one block that ships in both, and anything else falls to English.
 * It is NOT a registry — a new language needs a new block, and inventing a third
 * fallback for a block that does not exist would be worse than English.
 */
export function pickDisciplineLanguage(sample) {
  const detected = proseLanguage(sample);
  return detected === 'zh' ? 'zh' : 'en';
}

/** A pinned `zh` stays Chinese; anything else starts English. */
function pinnedDisciplineLanguage(setting) {
  return String(setting || 'auto').toLowerCase() === 'zh' ? 'zh' : 'en';
}

export function disciplineSection(language = 'en') {
  return String(language).toLowerCase() === 'zh' ? DISCIPLINE_ZH : DISCIPLINE_EN;
}

/** Kept for compatibility: the Chinese block, which was the only one that existed. */
export const DISCIPLINE_SECTION = DISCIPLINE_ZH;

/**
 * Build the queue nudge. Returns `''` for an empty queue so the section adds
 * nothing to the prompt; when the queue is non-empty the text depends only on
 * the candidate ids, which change only when the queue changes.
 *
 * Deliberately runtime context rather than `agent.inject()`. `inject` puts a
 * message in the agent's inbox without waking it, so it cannot make the model
 * act on the turn it fires in; it can, however, fire again the moment the queue
 * is read, which is a loop waiting to happen. Runtime context is the host-owned
 * channel for changing state: it keeps the system prompt byte-stable and cannot
 * trigger itself.
 */
export function queueNudge(pending, language = 'en') {
  const items = Array.isArray(pending) ? pending : [];
  if (!items.length) return '';
  const zh = String(language).toLowerCase() === 'zh';
  const head = items
    .slice(0, 5)
    .map((item) => `· ${item.umbrella || '?'} · ${String(item.statement || '').slice(0, 80)}  fp=${item.fp || (zh ? '(缺)' : '(missing)')}`)
    .join('\n');
  const more = items.length > 5
    ? (zh ? `\n（还有 ${items.length - 5} 条，用 learn action=pending 看全）` : `\n(${items.length - 5} more - learn action=pending to see them all)`)
    : '';
  // The nudge lands in EVERY prompt as runtime context, so it follows the same
  // rule as the discipline section: it is written in the session's language,
  // not the author's. A reminder the model has to translate is a reminder that
  // competes with the user's actual task.
  if (zh) {
    return `[learn] 有 ${items.length} 条候选还没有着落——它们不会自己变成技能，也不会自己消失：

${head}${more}

要么写下它：learn action=restore-pending fp=<上面的 fp>；要么丢掉它：learn action=drop-pending fp=<fp>。别把它留过这个回合。`;
  }
  return `[learn] ${items.length} candidate lesson(s) are still unclaimed - they will not become skills on their own and will not go away on their own:

${head}${more}

Either write it: learn action=restore-pending fp=<the fp above>; or drop it: learn action=drop-pending fp=<fp>. Do not leave it past this turn.`;
}

/**
 * How many characters of learned rules are worth putting in every prompt.
 *
 * Hermes's P1-1, measured: across 20 recent sessions (~30k events) there were 138
 * `learn*` calls, 2 `skill` loads and **0** `learn_skills` calls, and `usage.json`
 * — the file `loads` is counted in — had never been created. Rules were being
 * written and almost never read, so "写下来，下次就做对" had not happened once in
 * the data. A library nothing retrieves from is a diary.
 *
 * The host already has the mechanism it needs: `systemPrompt.context()` is the
 * dynamic half of prompt assembly. It becomes a sourced user-role snapshot,
 * while the real system prompt remains byte-identical across turns. This excerpt
 * is sized so one umbrella's worth of preferences and a few of the newest
 * techniques fit without crowding the task.
 */
export const RULE_EXCERPT_MAX_CHARS = 1200;

/**
 * Render the bounded excerpt of what has actually been learned.
 *
 * The point is not completeness — that is what `learn action=list` and
 * `learn_skills` are for — it is that the model SEES that it has a memory, in
 * every turn, without asking. The footer says where the rest is.
 *
 * Determinism is the whole performance contract: the same rule files must render
 * the same bytes, because that is what keeps the assembled prompt prefix stable
 * and the cache cheap. There is deliberately NO memo here — an excerpt cache adds
 * a stale-excerpt bug class, and rendering five small files per assembly costs
 * less than the bug would.
 *
 * `durable-preferences` is shown in full (it is the user's own stated
 * preferences, and it is meant to be short); the task umbrellas show their newest
 * few, because the newest lesson is the one this session just taught.
 */
export function ruleExcerpt(skills, { maxChars = RULE_EXCERPT_MAX_CHARS, newestPerSkill = 3 } = {}) {
  if (!skills || typeof skills.list !== 'function' || typeof skills.readRules !== 'function') return '';
  let entries;
  try {
    entries = skills.list();
  } catch {
    return '';
  }
  if (!Array.isArray(entries)) return '';
  const named = entries
    .map((entry) => String((entry && entry.name) || ''))
    .filter((name) => name && name !== DEFAULT_SKILL_NAME)
    .sort((a, b) => (a === 'durable-preferences' ? -1 : b === 'durable-preferences' ? 1 : a.localeCompare(b)));

  // Gather first, render second. The first version rendered as it walked and
  // `break`-ed when the budget ran out, which made the budget an alphabetical
  // lottery: on the live library `tool-recovery` (38 rules, the umbrella most
  // likely to matter) sorted last and filled none of the 1200 characters, so the
  // model could not tell from its own prompt that the skill existed. Every
  // umbrella with rules now gets at least one line — the budget decides how much
  // of each one is shown, never which ones exist.
  const gathered = [];
  for (const name of named) {
    let rules;
    try {
      rules = skills.readRules(name);
    } catch {
      continue;
    }
    if (!Array.isArray(rules)) continue;
    const cleaned = rules
      .map((rule) => String((rule && rule.text) || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (!cleaned.length) continue;
    const full = name === 'durable-preferences';
    gathered.push({ name, rules: cleaned, full, shown: full ? cleaned : cleaned.slice(-newestPerSkill) });
  }
  if (!gathered.length) return '';

  const HEAD = '[learn] 你已经学过的东西——写下来就是为了下一次先用上：';
  const FOOT = '完整清单：learn action=list；按任务找：learn_skills（它连规则正文一起搜）。';
  const render = (item) => {
    const { name, rules, shown, full } = item.entry;
    const take = item.take;
    const header =
      full || take >= rules.length
        ? `${name}（${rules.length} 条）`
        : `${name}（共 ${rules.length} 条，只列最近 ${take} 条）`;
    return [header, ...shown.slice(-take).map((text) => `· ${text}`)].join('\n');
  };
  const assemble = (items) => `${HEAD}\n\n${items.map(render).join('\n\n')}\n\n${FOOT}`;

  const items = gathered.map((entry) => ({ entry, take: 1 }));
  if (assemble(items).length > maxChars) {
    // Not even one rule from each fits. Name them all and stop — a prompt that
    // lists what it has and says the rules do not fit is honest; one that shows
    // two umbrellas and hides four is not.
    const index = gathered.map((entry) => `· ${entry.name}（${entry.rules.length} 条）`).join('\n');
    const named_only = `${HEAD}\n\n${index}\n\n${FOOT}`;
    return named_only.length <= maxChars ? named_only : `${HEAD}\n\n${index}`;
  }
  // Then spend what is left, one rule at a time, round-robin, so no single
  // umbrella can eat the budget the others need to stay visible.
  let grew = true;
  while (grew) {
    grew = false;
    for (const item of items) {
      if (item.take >= item.entry.shown.length) continue;
      item.take += 1;
      if (assemble(items).length > maxChars) {
        item.take -= 1;
        continue;
      }
      grew = true;
    }
  }
  return assemble(items);
}

/**
 * The one filename a skill is: `<root>/<name>/SKILL.md`.
 *
 * The host scans the skill root at depth 1, so this is the whole of a skill's
 * identity — everything else in `<root>/<name>/` (`scripts/`, `templates/`, a
 * `.bak` copy) is ordinary support material that the generic file tools may
 * still edit. Widening the deny past this name would take away working tools
 * from the model for no validation gained, which is the failure mode a guard
 * cannot recover from: a guard is monotonic, so a false positive is a tool the
 * model can never use again.
 */
export const SKILL_FILE_NAME = 'SKILL.md';

/**
 * Per-skill siblings that are reference material, never the skill itself: a
 * `references/*.md` or `assets/*.png` next to SKILL.md must stay writable, or
 * splitting an oversized skill (`skillctl slim`) becomes impossible.
 */
export const GUARD_EXEMPT_SKILL_DIRS = Object.freeze(['references', 'assets']);

/**
 * Root-level files the surrounding workflow owns outright, listed for the
 * record rather than consulted by the rule.
 *
 * `_inbox.md` is mandatory on this machine: `$DSH_HOME/AGENTS.md` requires the
 * lesson to be appended to it the moment it happens, and that append is a plain
 * `write`/`edit`. `_curator_state.json` is the curator's own bookkeeping.
 *
 * The rule allows them BY SHAPE (a file directly under the root is not
 * `<root>/<name>/SKILL.md`), so a branch here would be unreachable code — the
 * repo's own doctrine calls an unreachable string "a second truth that only
 * drifts". The behavioural assertions stay, so a future widening of the deny
 * that starts blocking `_inbox.md` fails the suite instead of the workflow.
 */
export const GUARD_ROOT_WORKFLOW_FILES = Object.freeze(['_inbox.md', '_curator_state.json']);

/** True when a path is compared case-insensitively (a Windows drive or UNC). */
const caseInsensitivePath = (path) => /^[a-zA-Z]:/.test(path) || path.startsWith('//');

/**
 * The segments of `target` below `root`, or `null` when it is not inside.
 *
 * `isInside` has already done the exact, normalised comparison; this only
 * slices, so it is safe to call on a path `..` cannot argue past.
 */
function segmentsBelow(target, root) {
  const targetPath = normalizePath(target);
  const rootPath = normalizePath(root);
  if (!isInside(targetPath, rootPath)) return null;
  const trimmed = rootPath === '/' ? '' : rootPath.replace(/\/+$/, '');
  return targetPath.slice(trimmed.length + (trimmed ? 1 : 0)).split('/').filter(Boolean);
}

/**
 * The exact path rule, exported so the test can pin it without a host.
 *
 * `'deny'` for a skill's own SKILL.md under any configured root — whether or
 * not the skill is adopted, and whether or not this plugin wrote it. Adoption is
 * not the guard's business: an unadopted skill is still a skill, and letting the
 * generic tools edit it would make the ledger, the backups and the screening
 * funnel conditional on bookkeeping the file never mentions. In the fork's
 * shipped one-root install the root IS the library, so this is every skill.
 *
 * `'allow'` for everything else. The documented exemption list is the CONTRACT
 * a later reader will broaden, and the two halves of it are enforced by
 * different mechanisms:
 *
 *   - `GUARD_EXEMPT_SKILL_DIRS` (`references/`, `assets/`) IS code and is
 *     checked before the shape test, because it widens the rule: a
 *     `<skill>/references/SKILL.md` is reference material, not the skill.
 *   - `GUARD_ROOT_WORKFLOW_FILES` (`_inbox.md`, `_curator_state.json`) is
 *     handled by the depth-1 shape rule itself — a file directly under the root
 *     is not `<root>/<name>/SKILL.md` — so there is deliberately no branch for
 *     it. An ordered check there was removed as unreachable: a branch no test
 *     can fail is not a safeguard, it is a second truth that drifts. That is
 *     why `_inbox.md` stays writable, and the behavioural assertions pin it.
 */
export function skillWriteVerdict(target, roots) {
  for (const root of roots) {
    if (!root) continue;
    const rel = segmentsBelow(target, root);
    if (!rel || !rel.length) continue;
    const lower = rel.map((part) => part.toLowerCase());
    if (rel.length >= 3 && GUARD_EXEMPT_SKILL_DIRS.includes(lower[1])) continue;
    const last = rel[rel.length - 1];
    const isSkillFile = caseInsensitivePath(normalizePath(target))
      ? last.toLowerCase() === SKILL_FILE_NAME.toLowerCase()
      : last === SKILL_FILE_NAME;
    if (rel.length === 2 && isSkillFile) return 'deny';
  }
  return 'allow';
}

/**
 * Every file an `apply_patch` body would touch.
 *
 * `apply_patch` is the primary file-mutation tool in this harness and its patch
 * body NAMES its targets, so it is path-addressable and belongs behind the same
 * fence as `write`/`edit`; leaving it out made "every write goes through one
 * funnel" false for the tool an agent actually reaches for. Four headers carry
 * a path: `*** Update File:`, `*** Add File:`, `*** Delete File:` and
 * `*** Move to:` (a move is a `Move to:` after its `Update File:`).
 *
 * Markers are matched on the TRIMMED line, because that is what the host does:
 * `dsh-fs-patch` computes a header with `trim(line.text)` outside an update
 * block (and `trimEnd` inside one), so `"  *** Delete File: …"` and
 * `"\t*** Update File: …"` are real operations there. A column-0 regex missed
 * exactly those spellings, which is a bypass rather than a style choice.
 *
 * The cost is that a patch whose CONTENT line reads like a header can be
 * refused as well. That is the acceptable direction (a rare false positive the
 * model can avoid by not writing a fake header) and it is the only direction
 * that cannot be talked around.
 */
export function patchTargets(text) {
  const targets = [];
  for (const raw of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = raw.trim();
    const match =
      /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(line) || /^\*\*\* Move to: (.+)$/.exec(line);
    if (!match) continue;
    const path = match[1].trim();
    if (path) targets.push(path);
  }
  return targets;
}

/**
 * The host's home expansion, mirrored.
 *
 * `dsh-fs-local`'s `expandHomePrefix` replaces a leading `~` (and `~/`, plus
 * `~\` on Windows) with `os.homedir()` before resolving a caller-supplied path;
 * every tool behind `ctx.fs` therefore treats `~/.dsh/skills/x/SKILL.md` as the
 * real file. A guard that did not expand it resolved the spelling against the
 * session cwd instead, matched no skill root, and allowed the write — with
 * `$DSH_HOME` documented as `~/.dsh` on this machine that is a spelling a model
 * will plausibly use. `~user` and later `~` segments stay literal, exactly as
 * the host leaves them.
 */
export function expandHomePrefix(path) {
  const text = String(path == null ? '' : path);
  if (text === '~' || text.startsWith('~/') || (process.platform === 'win32' && text.startsWith('~\\'))) {
    return `${homedir()}${text.slice(1)}`;
  }
  return text;
}

/**
 * The directory the host's file tools resolve relative paths against.
 *
 * `ctx.workingDirectory.get(session)` is documented as "the committed directory
 * without filesystem I/O: where relative paths resolve", and it follows a Host
 * move (worktree, subagent) that `session.header.cwd` — the ORIGINAL project —
 * does not. It is used when the service is present; the session header is only
 * the fallback, for hosts without the service.
 */
export function guardCwd(execution, workingDirectory) {
  const session = execution?.agent?.session;
  if (session && workingDirectory && typeof workingDirectory.get === 'function') {
    try {
      const directory = workingDirectory.get(session);
      if (typeof directory === 'string' && directory) return directory;
    } catch {
      /* a broken projection must not weaken the guard to "no cwd" silently */
    }
  }
  const fallback = session?.header?.cwd;
  return typeof fallback === 'string' ? fallback : '';
}

/**
 * The guard body, exported so it can be tested without a host.
 *
 * Returns a REASON STRING to deny, `undefined` to allow — the shape
 * `tools.guard()` expects. A guard is monotonic: nothing can force-allow a call
 * this one denied, so the refusal text is the only channel left, and it has to
 * carry the replacement command. It is bilingual because this plugin's refused
 * callers read the prompt in either language and the refusal is the only text
 * they get.
 *
 * SCOPE. Every configured skill root, by PATH SHAPE. A skill is
 * `<root>/<name>/SKILL.md`; that file is denied under `learnedDir` and under
 * `legacyRoot`, adopted or not, so the one audited write path is the only one.
 * A target is expanded and resolved the way the host does it before the
 * comparison: `~` through `expandHomePrefix` (the host's own rule), then
 * relative paths against the working directory (`guardCwd`, i.e.
 * `ctx.workingDirectory` when the host provides it, the session header as the
 * fallback). Comparing the raw string would let `skills/x/SKILL.md` past
 * whenever the session cwd is the DSH home, and skipping the expansion would
 * let `~/.dsh/…` past everywhere.
 *
 * TOOLS. `write`, `edit`, `str_replace_editor` mutations, and `apply_patch`
 * (via `patchTargets`: a mixed patch is denied if ANY target is a skill file).
 *
 * SHELL LIMIT. `bash` and `pwsh` writes are NOT blocked here, deliberately.
 * A shell command can write a file from anywhere — redirection, `sed -i`, a
 * script it invokes, a program that writes on the model's behalf — so a regex
 * over command text would be bypassable by construction and would also refuse
 * legitimate reads of the same files. This guard is a path fence, not a
 * sandbox. What covers that channel is not a pattern match: the ledger records
 * every sanctioned write, `skills.applyProposal` writes a verifiable backup
 * before the bytes move and rolls back when the linter refuses, and
 * `skills.create` runs the same linter before a new skill lands — the
 * compensating controls that make a bypass detectable and reversible rather
 * than silent. (Raw `skills.write` is tmp+rename with neither; it is not the
 * sanctioned path and does not pretend to be one.)
 */
export function guardSkillWrites(execution, { skills, cwdFor } = {}) {
  const name = String(execution?.name || '');
  const args = execution?.arguments;
  const strReplaceMutation =
    name === 'str_replace_editor' && ['create', 'str_replace', 'insert'].includes(String(args?.command || ''));
  const patch = name === 'apply_patch';
  if (name !== 'write' && name !== 'edit' && !strReplaceMutation && !patch) return undefined;

  const requested = patch
    ? patchTargets(typeof args?.input === 'string' ? args.input : typeof args?.patch === 'string' ? args.patch : '')
    : [typeof args?.file_path === 'string' ? args.file_path : typeof args?.path === 'string' ? args.path : ''].filter(Boolean);
  if (!requested.length) return undefined;

  const cwd = typeof cwdFor === 'function' ? cwdFor(execution) : guardCwd(execution, null);
  const base = typeof cwd === 'string' ? cwd : '';
  const roots = [skills?.learnedDir, skills?.legacyRoot];
  let denied = null;
  for (const path of requested) {
    const expanded = expandHomePrefix(path);
    const target = !isAbsolute(expanded) && base ? resolve(base, expanded) : expanded;
    if (skillWriteVerdict(target, roots) === 'deny') {
      denied = target;
      break;
    }
  }
  if (!denied) return undefined;

  return `技能文件只经 learn_skill_manage 修改，${name} 不能直接写它：${denied}。直接改会绕过脱敏、超长行折断、规则缩水保护、备份和账本，写了也不算数（skill files are written only through learn_skill_manage; ${name} on ${denied} bypasses screening, hard-wrapping, the rule-shrink guard, backups and the ledger, so the write would not count）. 改用 learn_skill_manage（create / update / read / delete / archive），或者用 learn action=note 记一条新规则（use learn_skill_manage, or learn action=note for a new rule）.`;
}

/**
 * Register the hooks. Every one is optional and independently disposable.
 *
 * Returns `{ applied, disposers, reason }` — `applied` is the list of hook names
 * that actually registered, so the doctor can tell the truth about what is
 * wired instead of asserting it.
 */
export function createHostHooks({ ctx, skills, managed, store, pendingOf, disciplineLanguage = 'auto' } = {}) {
  const applied = [];
  const disposers = [];
  const fail = (what, error) => store?.warn?.(`host hook ${what} failed`, error);

  const systemPrompt = typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : null;
  /**
   * The discipline section must be in the SESSION's language, and it must be
   * installed BEFORE the session's first model step.
   *
   * The plugin used to inject Chinese unconditionally, so an English-speaking
   * user got an agent that answered in Chinese. Hardcoding the reverse would be
   * the same bug with the other constant, so the choice is: a pinned
   * `language.fallback` when the user set one, otherwise English — an
   * arbitrary-but-stable default, since nothing about a session is known at
   * registration time and the section must not change mid-session (a changed
   * section invalidates the prompt-cache prefix this plugin works hard to keep).
   */
  let disciplineText = disciplineSection(pinnedDisciplineLanguage(disciplineLanguage));
  let sectionDisposer = null;
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    try {
      sectionDisposer = systemPrompt.section({ name: 'learn-discipline', order: 90, text: disciplineText, interpolate: false });
      disposers.push(sectionDisposer);
      applied.push('systemPrompt.section');
    } catch (error) {
      fail('systemPrompt.section', error);
    }
  }

  /**
   * Re-install the section in another language, at most once per session.
   *
   * Called from the first real user message — the earliest moment a session's
   * language can be known. Disposing and re-registering BEFORE that message is
   * processed means the model never sees the old text, so the prompt cache was
   * never built on it; re-installing mid-conversation would be the cache-busting
   * move this avoids. Once installed, it is not touched again for the session.
   */
  const installDiscipline = (language) => {
    const next = disciplineSection(language);
    if (!sectionDisposer || next === disciplineText) return false;
    try {
      sectionDisposer();
      sectionDisposer = systemPrompt.section({ name: 'learn-discipline', order: 90, text: next, interpolate: false });
      disciplineText = next;
      return true;
    } catch (error) {
      fail('systemPrompt.section (re-install)', error);
      return false;
    }
  };

  /**
   * The per-session language installer, handed to the caller.
   *
   * `index.js` calls it from the first real user message of each session. It is
   * a function on the return value rather than an event hook registered here so
   * the caller decides WHICH message counts (plugin-injected context must not),
   * which is a question `index.js` already answers for capture.
   */
  const language = {
    /** Install the block for this session's language; false when already right. */
    forSession(sample) {
      if (String(disciplineLanguage || 'auto').toLowerCase() !== 'auto') return false;
      return installDiscipline(pickDisciplineLanguage(sample));
    },
    /** The language currently installed. */
    get current() {
      return disciplineText === DISCIPLINE_ZH ? 'zh' : 'en';
    },
  };

  // Dynamic facts must not be prompt sections: the host assembles those on
  // every model step, so a changed queue or rule file would mutate the system
  // prefix mid-conversation and throw away its prompt-cache prefix. Contexts are
  // the host's explicit dynamic channel and become sourced user-role snapshots.
  if (systemPrompt && typeof systemPrompt.context === 'function') {
    try {
      const text = () => {
        try {
          // Follows the same language the discipline section is installed in: the
          // nudge is prompt text, and prompt text in a language the session does not
          // use competes with the task instead of helping it.
          return escapeBraces(queueNudge(typeof pendingOf === 'function' ? pendingOf() : [], language.current));
        } catch (error) {
          fail('queue nudge', error);
          return '';
        }
      };
      disposers.push(systemPrompt.context({ name: 'learn-queue', order: 91, text, interpolate: false }));
      applied.push('systemPrompt.context(queue)');
    } catch (error) {
      fail('systemPrompt.context(queue)', error);
    }
    try {
      // The second context is the one that makes the loop a loop. Without it the
      // model writes rules into a place it never reads: 20 sessions, 138 `learn*`
      // calls, 0 `learn_skills` calls, no `usage.json` at all. Empty when nothing
      // has been learned yet, so a fresh install pays nothing for it.
      const text = () => {
        try {
          return escapeBraces(ruleExcerpt(skills));
        } catch (error) {
          fail('rule excerpt', error);
          return '';
        }
      };
      disposers.push(systemPrompt.context({ name: 'learn-rules', order: 92, text, interpolate: false }));
      applied.push('systemPrompt.context(rules)');
    } catch (error) {
      fail('systemPrompt.context(rules)', error);
    }
  }

  const tools = typeof ctx?.get === 'function' ? ctx.get('tools') : null;
  // The service the host's file tools resolve relative paths against. Optional:
  // without it `guardCwd` falls back to the session header, and the guard still
  // works — just without following a worktree/subagent move.
  const workingDirectory = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : null;
  if (tools && typeof tools.guard === 'function') {
    try {
      disposers.push(
        tools.guard((execution) =>
          // `managed` is passed along but the body no longer consults it: the
          // rule is the path shape, not who owns the skill.
          guardSkillWrites(execution, { skills, managed, cwdFor: (exec) => guardCwd(exec, workingDirectory) }),
        ),
      );
      applied.push('tools.guard');
    } catch (error) {
      fail('tools.guard', error);
    }
  }

  return {
    applied,
    /**
     * The per-session installer, and the language currently installed. Exposed so
     * the caller can switch the block to the session's own language before its
     * first model step, and so the doctor can report which one is live.
     */
    language,
    reason: applied.length ? `已挂上 ${applied.join('、')}` : '宿主没有提供这些扩展点（插件照常工作，只是少了这几道网）',
    dispose() {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose?.();
        } catch (error) {
          fail('dispose', error);
        }
      }
    },
  };
}
