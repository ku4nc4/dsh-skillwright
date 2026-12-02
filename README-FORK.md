# dsh-learn-fork

A local fork of [`dsh-learn`](https://github.com/xiex16070-jpg/dsh-learn), pinned by path,
made to control the skill-learning loop **per skill**.

本文件是 [`dsh-learn`](https://github.com/xiex16070-jpg/dsh-learn) 的本地分支（fork）说明，
以路径锁定，目的是把技能学习回路的控制权**逐个技能**收回到操作者手里。

Every section below is written twice: English first, then Chinese. The two halves
document the same behaviour — if they ever disagree, the code wins and both are wrong.

下面每一节都写两遍：先英文，后中文。两半描述的是同一套行为——若二者不一致，以代码为准，
并且两边都算写错了。

| | EN | 中文 |
|---|---|---|
| Upstream | `xiex16070-jpg/dsh-learn` | 上游 |
| Forked from tag | `v0.3.13` | 分支起点 tag |
| Upstream licence | MIT (see `LICENSE`, kept verbatim) | 上游许可：MIT（见 `LICENSE`，原文未改） |
| Fork version | `0.3.13-fork.1` | 分支版本 |
| Local path | `/root/dsh-learn-fork` | 本地路径 |
| Runtime dependencies | **none** (upstream has none; the fork must keep none) | 运行时依赖：**无**（上游也没有，分支必须保持没有） |
| Build/dev dependencies | **none** — the test suite is `node` and nothing else, plus the `skillctl` binary described below | 构建/开发依赖：**无**——测试只是 `node`，加上下面说的 `skillctl` 可执行文件 |

---

## 1. What this is, and why it exists

### EN

Upstream's loop is an autonomous whole-body skill writer. Its write funnel
(`lib/skills.js`) regenerates a `SKILL.md` from a fixed template, so the frontmatter it
emits carries `name`, `description` and only the three keys its own `metaOf()` preserves
(`session`, `learned-at`, `source`) — every other key is dropped.

On a large hand-curated library that is destructive. Measured on this machine before any
fork edit, by regenerating the whole library through upstream's funnel:

- **`metadata:` was stripped from 242 of 243 skills.**
- **`disable-model-invocation: true` was stripped from 186 of 243 skills.**

That second number is the dangerous one. `disable-model-invocation: true` is what keeps a
skill *hidden* — reachable through the `skill-library` catalogue instead of being listed in
every prompt. Dropping it would have pushed those 186 hidden skills into an always-on
catalogue that held 64 skills. The library would still have "worked"; it would just have
cost a large multiple of its token budget on every single request, forever.

So the fork keeps everything upstream got right — session capture, signal classification,
proposal review, one validated write funnel, an idle curator, archive-never-delete — and
removes the one thing that makes it unsafe: **the autonomous overwrite**.

### 中文

上游的回路是一个「整份重写」的自主技能写入器。它的写入漏斗（`lib/skills.js`）用固定模板
重新生成 `SKILL.md`，所以它产出的 frontmatter 只有 `name`、`description`，以及它自己的
`metaOf()` 会保留的三个键（`session`、`learned-at`、`source`）——其余全部丢弃。

对一个人工精心维护的大技能库来说这是破坏性的。在本机、任何 fork 改动之前，用上游漏斗把
整个库重新生成一遍，实测结果是：

- **243 个技能里有 242 个被剥掉了 `metadata:`。**
- **243 个技能里有 186 个被剥掉了 `disable-model-invocation: true`。**

第二个数字才是危险的。`disable-model-invocation: true` 决定一个技能是否**隐藏**——
它只能通过 `skill-library` 目录被检索到，而不是列进每一个提示词。丢掉它，就等于把这 186 个
隐藏技能塞进一个原本只有 64 个技能的「常驻目录」。库看起来「还能用」，代价是从此每一次请求
都要多花好几倍的 token。

所以本分支保留上游做对的一切——会话采集、信号分类、提案审查、唯一被校验的写入漏斗、
闲置维护、归档而非删除——只去掉让它不安全的唯一一件事：**自主覆盖写**。

---

## 2. What changes vs upstream — four mechanisms

### EN

1. **Propose-only for existing skills.** The loop *creates* new skills on its own authority.
   For a skill that already exists it only files a reviewable **unified diff**. The diff is
   applied as a **textual patch**, so untouched frontmatter survives byte-identically by
   construction, and nothing is applied without approval of that specific diff.

   **The byte-identity guarantee is about the PROPOSAL path.** `learn_skill_manage
   action=update` is the other way to change an existing file, and until 2026-12-02 it was
   not equivalently safe: it rebuilt the document, which silently dropped `metadata:`,
   `disable-model-invocation:` and `learn-when:` from the file it rewrote. It now splices
   instead — the frontmatter block is carried verbatim and only the keys the caller supplies
   are replaced — so both routes preserve untouched bytes, but by two different mechanisms:
   a diff (reviewed, and refused if it does not apply) and a splice (immediate, backed up
   nowhere on the update path). Prefer the proposal when a human should see the change.
2. **Adopt list.** Adoption state gates which skills may receive proposals at all. An
   unadopted skill is invisible to the loop. The loop never widens its own permissions;
   adoption is always an explicit action by the owner of the library.
3. **Sidebar control panel.** A real DSH sidebar panel (host↔client channel through the
   plugin's own remote face) shows, per skill: adopt state, pending proposals, recent writes
   and provenance, with a per-skill **adopt toggle** and the actions available on each row.
4. **Language-neutral.** The loop works in English sessions and in Chinese sessions. English
   detectors are **added alongside** the Chinese ones rather than replacing them, and a
   generated body follows the language of the session that produced it. An existing skill
   body is **never** translated or rewritten into another language.

   This extends to the **provenance marker on a rule line**. A rule written into a skill
   carries `（来自 <date> · <kind>）`, and that marker follows the TARGET skill's language:
   a rule proposed into an English skill gets `(from <date> · <kind>)`. Before 2026-12-02 the
   marker was unconditional Chinese, so an English lesson landed in an English skill as
   `- Always run \`skillctl lint\` … （来自 2026-12-02 · 有效做法）` — the sentence right, the
   marker in the wrong script. Both forms are readable back by `parseRuleLine`.

Upstream's Chinese-language `README.md` is kept unmodified: it documents upstream behaviour,
and the fork's deltas live here.

### 中文

1. **已有技能只提案。** 回路只对自己**新建**的技能有写入权；对已经存在的技能，它只落一份
   可审查的 **unified diff**。这份 diff 以**文本补丁**方式应用，所以没被改动的 frontmatter
   在构造上就按字节原样保留；而且不批准那份具体 diff，就什么都不会落地。

   **这条「按字节保留」的保证说的是提案路径。** 改已有文件还有另一条路：
   `learn_skill_manage action=update`，而它在 2026-12-02 之前并不等价安全——它是整份重建，
   会把自己重写的文件里的 `metadata:`、`disable-model-invocation:`、`learn-when:` 悄无声息地
   丢掉。现在它改成拼接：frontmatter 那一段原样搬过来，只替换调用方真的给出的键。所以两条路
   都保留未改动的字节，但机制不同：一条是 diff（被审查，打不上就拒），一条是拼接（立即生效，
   更新路径上没有另外的备份）。希望有人先看到改动时，走提案。
2. **采纳清单（adopt）。** 采纳状态决定一个技能能不能收到提案。未被采纳的技能对回路不可见。
   回路从不自己扩权；采纳永远由技能库的所有者显式做出。
3. **侧边栏控制面板。** 一个真正的 DSH 侧边栏面板（通过插件自己的 remote face 走
   host↔client 通道），逐个技能显示：采纳状态、待批提案、近期写入与来源，并提供**逐技能的
   采纳开关**和每一行可用的动作。
4. **语言中立。** 回路在英文会话和中文会话里都能工作。英文检测器是**加在**中文检测器**旁边**，
   不是替换它们；生成的正文跟随产生这条教训的会话所用语言。已经存在的技能正文**绝不**被翻译
   或改写成另一种语言。

    这条也适用于**规则行上的来源标记**。写进技能的规则会带上 `（来自 <日期> · <类别>）`，
    而这个标记跟随**目标技能**的语言：写进英文技能的规则得到 `(from <date> · <kind>)`。
    2026-12-02 之前这个标记无条件是中文，于是一条英文教训落进英文技能后变成
    `- Always run \`skillctl lint\` … （来自 2026-12-02 · 有效做法）`——句子是对的，标记却在
    另一种文字里。两种形式 `parseRuleLine` 都读得回来。

上游的中文 `README.md` 保持原样：它描述的是上游行为，本分支的增量写在这里。

---

## 3. Install and uninstall in a profile

### EN

The plugin is a normal DSH bundle: its `package.json` declares `dsh.bundle.patch`, and the
bundle patch (`cordis.patch.yml`) inserts one loader row:

```yaml
- insert:
    - id: dsh-learn-fork
      name: 'dsh-learn-fork'
```

Installing it means adding it to a profile's bundle list. The path-pinned form, which is
what this machine uses, is a `link:` dependency in the profile's `package.json`:

```bash
# The profile manifest, not a global install. `link:` pins the checkout by path,
# so an edit in /root/dsh-learn-fork is what the next boot loads.
cd /root/.dsh/profiles/web
cp package.json package.json.bak.$(date +%Y%m%d_%H%M%S)   # operator convention
# then add to "dsh".profile.bundles:  "dsh-learn-fork"
# and to "dependencies":              "dsh-learn-fork": "link:/root/dsh-learn-fork"
pnpm install
```

Through DSH's own tool the same install is `plugin_manager` with
`action: install_bundle`, `target: /root/dsh-learn-fork` (an absolute local path is the
supported form; a relative one is refused, because the profile is not the caller's cwd).

**Uninstall** is the reverse: drop the name from `dsh.profile.bundles`, drop the dependency,
`pnpm install`, restart. The plugin writes nothing outside its own data directory and the
skill library it manages, so removing the row leaves no configuration behind — the learned
skills stay on disk, which is deliberate: the library is yours, not the plugin's.

#### What a live install actually does

Verified on this machine against the `web` profile (see the task report for the transcript):

- The bundle patch supplies the loader row, so **`cordis.patch.yml` is not edited at all** —
  the install is two lines in `package.json` (`dsh.profile.bundles` and `dependencies`).
- `pnpm install` links `/root/dsh-learn-fork` into the profile's `node_modules`.
- On the first boot the plugin **creates its own `self-learning-loop` skill** in the live
  library (`<skillsRoot>/self-learning-loop/SKILL.md`, depth 1) and records it in
  `<dataDir>/managed.json`. That is its designed behaviour — it is how the loop becomes
  discoverable — and it is the ONE write a first install makes to the library. Measured: with
  that one directory excluded, the live library's digest is byte-identical before and after.
- The five tools register, and the sidebar entry appears in the client boot payload as
  `dsh-learn-fork`.

One caveat worth knowing before you debug anything: a `link:`-installed plugin that lives
outside the DSH tree **cannot resolve `@deepseek-ai/dsh-tools`**, so the host's own
`defineTool` wrapper is unavailable and the raw tool specs go straight to the registry. That
is the strictest of the host's two schema paths. Tool schemas therefore have to be legal
there, not merely legal under `defineTool`.

### 中文

本插件是一个正常的 DSH bundle：`package.json` 里声明了 `dsh.bundle.patch`，bundle 补丁
（`cordis.patch.yml`）只插入一行 loader：

```yaml
- insert:
    - id: dsh-learn-fork
      name: 'dsh-learn-fork'
```

安装就是把它加进某个 profile 的 bundle 列表。本机使用的「路径锁定」形式，是在 profile 的
`package.json` 里写一条 `link:` 依赖：

```bash
# 改的是 profile 清单，不是全局安装。`link:` 用路径锁定这份检出，
# 所以在 /root/dsh-learn-fork 里的编辑，就是下一次启动加载的东西。
cd /root/.dsh/profiles/web
cp package.json package.json.bak.$(date +%Y%m%d_%H%M%S)   # 本机约定的备份方式
# 然后在 "dsh".profile.bundles 里加：  "dsh-learn-fork"
# 再在 "dependencies" 里加：          "dsh-learn-fork": "link:/root/dsh-learn-fork"
pnpm install
```

用 DSH 自己的工具装也是一样：`plugin_manager`，
`action: install_bundle`，`target: /root/dsh-learn-fork`（只接受绝对本地路径；相对路径会被
拒绝，因为 profile 不是调用方的工作目录）。

**卸载**是反过来做：从 `dsh.profile.bundles` 去掉名字，去掉依赖，`pnpm install`，重启。
插件不会往自己的数据目录和它管理的技能库之外写任何东西，所以删掉那一行不会留下配置残留——
已学到的技能仍然留在磁盘上，这是有意为之：库是你的，不是插件的。

#### 一次真实安装到底做了什么

在本机 `web` profile 上实测（过程记录见任务报告）：

- bundle 补丁自带 loader 行，所以**`cordis.patch.yml` 完全没有被改动**——安装就是
  `package.json` 里的两行（`dsh.profile.bundles` 与 `dependencies`）。
- `pnpm install` 把 `/root/dsh-learn-fork` 链进 profile 的 `node_modules`。
- 首次启动时，插件会**在真实技能库里创建它自己的 `self-learning-loop` 技能**
  （`<skillsRoot>/self-learning-loop/SKILL.md`，深度 1），并在 `<dataDir>/managed.json`
  里记下。这是它的设计行为——回路就是靠这个变得可发现——也是一次全新安装对技能库做的
  **唯一**一次写入。实测：把这一个目录排除后，安装前后技能库的摘要按字节完全一致。
- 五个工具注册成功，侧边栏条目以 `dsh-learn-fork` 出现在客户端启动负载里。

调试前值得知道的一个坑：一个装在 DSH 树之外、以 `link:` 安装的插件**解析不到
`@deepseek-ai/dsh-tools`**，所以宿主自带的 `defineTool` 包装用不上，原始工具 spec 直接交给
注册表。那是宿主两条 schema 路径里最严的一条。因此工具的 schema 必须在**那一条**上合法，
而不只是「在 `defineTool` 下合法」。

---

## 4. The five tools

### EN

All five are model-facing; all five are also reachable from the panel or the CLI surface.

| Tool | What it does |
|---|---|
| `learn` | The main verb. `action:` selects: `status`, `list`, `view`, `note`, `pending`, `history`, `undo`, `consolidate`, `pin`, `archive`, `organize`, `doctor`, `graph`, `restore-pending`, `drop-pending`. `note` is how a lesson is written. |
| `learn_review` | Run (or `dry-run`) the after-the-fact review over the current session. **Proposes only** — it writes no skill file. |
| `learn_curator` | The idle-maintenance pass: `status`, `run`, `pause`, `resume`. Archives only skills this loop created. |
| `learn_skill_manage` | The create/read/update/delete/archive funnel for one skill. `create` makes a **new** skill. For an existing one, `update` rewrites it and **preserves any frontmatter key it was not given** (splice, verified byte-for-byte), while a **proposal** is the reviewed route; prefer the proposal when a human should approve the change. |
| `learn_skills` | Retrieval over the library: `query` in, ranked skill rows out. |

Targeting a skill: `learn action=note umbrella=<skill-name>` accepts any existing skill
name, not just the four built-in umbrellas. What happens then depends on consent:

- a skill **this plugin created** — the rule is written directly;
- an **adopted** user skill — a proposal is filed, nothing is written until it is approved;
- an **unadopted** skill — a candidate is returned, and nothing is collected;
- a skill that **does not exist** — refused, and it points at `learn_skill_manage create`.

**Deleting is a write too, and the same consent gates it.** `learn action=undo` and
`consolidate` remove rule lines, so:

- on a skill this loop **created**, or one the owner **adopted**, any rule may be withdrawn —
  and the file's bytes are **backed up first** (an undo is not a reviewed diff, so the previous
  bytes have to exist somewhere), with the backup path reported in the receipt;
- on an **unadopted** skill, **only a rule this loop itself wrote** may be withdrawn (a rule
  counts as the loop's when a ledger row records that exact rule id). Anything else is refused
  with the code `not-loop-written`.

Until 2026-12-02 that gate did not exist: `undo` on a hand-written, never-adopted skill
deleted the rule and reported success, with no backup anywhere. "Invisible to the loop" has
to cover deletions, or the adopt list only guards the writes that are easy to review. Note
the one asymmetry: an **`adopt=true` archive** (see §8) is still an operator override that
records no consent — it is reported as such rather than presented as adoption.

### 中文

五个工具都是给模型用的；五个也都能从面板或命令行表面到达。

| 工具 | 作用 |
|---|---|
| `learn` | 主动词。`action:` 选择：`status`、`list`、`view`、`note`、`pending`、`history`、`undo`、`consolidate`、`pin`、`archive`、`organize`、`doctor`、`graph`、`restore-pending`、`drop-pending`。写教训用的是 `note`。 |
| `learn_review` | 对当前会话跑一次（或 `dry-run`）事后审查。**只提案**——不写任何技能文件。 |
| `learn_curator` | 闲置维护：`status`、`run`、`pause`、`resume`。只归档本回路自己创建的技能。 |
| `learn_skill_manage` | 单个技能的创建/读取/更新/删除/归档漏斗。`create` 建的是**新**技能。改已有技能时，`update` 会重写它，但**没给出的 frontmatter 键一律保留**（拼接，按字节验证过）；**提案**是被审查的那条路。希望有人先批准改动，就走提案。 |
| `learn_skills` | 在库上检索：输入 `query`，输出排好序的技能行。 |

点名技能：`learn action=note umbrella=<技能名>` 接受任意已存在的技能名，不限于四把内置伞。
之后会发生什么取决于同意（consent）：

- **本插件创建的**技能——规则直接写入；
- **已采纳的**用户技能——只提提案，批准之前不写任何东西；
- **未采纳的**技能——只返回候选，不收集；
- **不存在的**技能——拒绝，并指向 `learn_skill_manage create`。

**删除也是写入，同样受同意约束。** `learn action=undo` 和 `consolidate` 都会删掉规则行，所以：

- 对**本回路创建**的技能、或所有者**已采纳**的技能，任何规则都可以撤回——但会先**备份**
  文件字节（撤回不是被审查的 diff，之前的字节必须存在于某处），回执里会给出备份路径；
- 对**未采纳**的技能，**只有本回路自己写的规则**才能撤回（判定依据是账本里记着同一个
  rule id）。其余一律拒绝，代码 `not-loop-written`。

2026-12-02 之前没有这道闸：对手写、从未采纳的技能执行 `undo` 会把规则删掉并报告成功，
而且哪里都没有备份。「对回路不可见」必须也覆盖删除，否则采纳清单只守住了容易审查的那部分
写入。注意这里有一处不对称：`adopt=true` 的**归档**（见 §8）仍是操作者的越权开关，且不记录
同意——它被如实报告为越权，而不是被说成采纳。

---

## 5. The sidebar panel

### EN

The panel is a real DSH sidebar contribution, not a chat message. Its host half is a
five-method remote face registered under the `learnPanel` service / wire namespace:

| Method | Meaning |
|---|---|
| `list` | One row per skill on disk, keeping three axes apart: **adoption**, **ownership** and **authorship**. |
| `setAdopted` | Grant or withdraw consent for one skill. Takes a **boolean**, not a verb. Idempotent. |
| `listProposals` | The proposal queue with each unified diff, plus the target's consent *at read time*. |
| `approveProposal` | Apply a proposed diff as a textual patch. The store re-checks the base hash, consent and the linter, and passes every verdict through. |
| `rejectProposal` | Reject one. Repeating answers `alreadyRejected`; an applied proposal cannot be rejected. |

The row's three axes are deliberately separate numbers, because they answer different
questions: *did the owner consent* (`adopted`), *did this plugin write the file*
(`managed`), and *may it be archived* (`archivable`, i.e. `createdBy === 'learn'`). A row
in the malformed state (`owner: null`, `adopted: false`) renders as "unadopted", never as a
crash.

### 中文

这个面板是真正的 DSH 侧边栏贡献项，不是一条聊天消息。它的 host 半边是注册在 `learnPanel`
服务 / 线协议命名空间下的五方法 remote face：

| 方法 | 含义 |
|---|---|
| `list` | 磁盘上每个技能一行，把三个轴分开：**采纳**、**归属**、**作者身份**。 |
| `setAdopted` | 给某个技能授予或撤回同意。参数是**布尔值**，不是动词。幂等。 |
| `listProposals` | 提案队列，连同每份 unified diff，以及**读取当时**目标的同意状态。 |
| `approveProposal` | 把提案 diff 以文本补丁方式应用。存储会重新校验 base hash、同意与 linter，并把每一个结论原样传出。 |
| `rejectProposal` | 拒绝一条。重复调用返回 `alreadyRejected`；已应用的提案不能被拒绝。 |

这一行的三个轴是三个刻意分开的数字，因为它们回答不同的问题：*所有者同意了没有*
（`adopted`）、*这个文件是不是本插件写的*（`managed`）、*能不能被归档*
（`archivable`，即 `createdBy === 'learn'`）。畸形行（`owner: null`、`adopted: false`）
渲染成「未采纳」，绝不会崩。

---

## 6. Config knobs

### EN

Config lives on the loader row and is normalised by `lib/config.js`; every knob has a
reader (the `config` section of the suite asserts it). The ones that change behaviour:

| Knob | Default | What it does |
|---|---|---|
| `enabled` | `true` | Master switch for the plugin's hooks. |
| `language.fallback` | `'auto'` | Which language a generated body is written in. `'auto'` follows the evidence; `'zh'` / `'en'` pin it. There is deliberately no "undetermined" value. |
| `review.minWeight` | `2` | Minimum observation weight the automatic path looks at. |
| `review.maxProposals` | `8` | Proposals filed per review pass. |
| `review.triggerObservations` | `3` | Review a session once this many observations accumulated. |
| `review.ruleBudget` | `24` | **Advisory** rule count per umbrella. Crossing it is reported, never enforced. |
| `review.ruleBudgetChars` | `9000` | **Hard** ceiling on an umbrella body. A write is refused at it. |
| `review.similarity` | `0.6` | Token similarity above which a statement reinforces an existing rule instead of adding one. |
| `review.queueCap` | `10` | Unconfirmed proposals held before the oldest is dropped (recorded in the ledger). |
| `review.queueExpiryDays` | `7` | Days an `auto-*` candidate seen exactly once stays worth a reminder. |
| `retrospect.enabled` | `false` | The model-judged session review. Off by default: it spends a model call. |
| `retrospect.everyIterations` | `10` | **Tool iterations** between reviews — not turns. `0` disables the automatic pass. |
| `retrospect.model` | `'session'` | `'session'` uses the session's own provider/model; `provider/model` overrides it (recorded in the ledger). |
| `retrospect.maxProposals` | `3` | Changes one review may return. |
| `retrospect.maxSkills` | `8` | Used skills listed in the review prompt as a hint. |
| `retrospect.keepRuns` | `20` | Review verdicts kept in `reviews.json` for the panel and `learn action=status`. |
| `consent.autoLearnEnabled` | `false` | Global default for auto-learn. The per-skill toggle is what actually grants it. |
| `curator.staleAfterDays` | `14` | Days of no writes before a skill is reported **stale** (reported, not touched). |
| `curator.archiveAfterDays` | `30` | Days before a skill **this loop created** is archived. Gated on `createdBy === 'learn'`. |
| `curator.minIdleHours` | `2` | Hours of user inactivity required before the automatic pass runs. |
| `curator.intervalHours` | `24` | Minimum hours between automatic passes. |
| `curator.pinned` | `[]` | Extra pinned names, on top of `state.json`'s own list. |

Two absences are intentional and worth stating. There is no `archiveAdopted`-style knob: a
setting that widened the archive move to skills the loop did not author is the one thing
this fork exists to make impossible. And there is no `soft`/`hard` budget knob: the count
is advisory and the character ceiling is enforced, and calling either one "soft" is how the
count stopped being a limit at all.

### 中文

配置写在 loader 那一行上，由 `lib/config.js` 归一化；每个开关都有读取方（自测的 `config`
一节会断言这一点）。会改变行为的那些：

| 开关 | 默认值 | 作用 |
|---|---|---|
| `enabled` | `true` | 插件各钩子的总开关。 |
| `language.fallback` | `'auto'` | 生成的正文用哪种语言写。`'auto'` 跟随证据；`'zh'` / `'en'` 钉死。刻意没有「未定」这种值。 |
| `review.minWeight` | `2` | 自动路径会看的最低观测权重。 |
| `review.maxProposals` | `8` | 每轮审查提交的提案数。 |
| `review.triggerObservations` | `3` | 观测累计到这么多条就审查一次该会话。 |
| `review.ruleBudget` | `24` | 每把伞的**提示性**规则条数。越线只报告，从不强制。 |
| `review.ruleBudgetChars` | `9000` | 伞正文的**硬**上限。到线即拒绝写入。 |
| `review.similarity` | `0.6` | token 相似度超过它，就并入既有规则而不是新增一条。 |
| `review.queueCap` | `10` | 未确认提案最多留这么多条，超了丢最旧的（账本留痕）。 |
| `review.queueExpiryDays` | `7` | 只出现过一次的 `auto-*` 候选，保留几天还值得提醒。 |
| `curator.staleAfterDays` | `14` | 多少天没写入就报**陈旧**（只报告，不动文件）。 |
| `curator.archiveAfterDays` | `30` | 多少天后**本回路创建的**技能可被归档。门槛是 `createdBy === 'learn'`。 |
| `curator.minIdleHours` | `2` | 自动维护需要的用户空闲小时数。 |
| `curator.intervalHours` | `24` | 两次自动维护之间的最小间隔小时数。 |
| `curator.pinned` | `[]` | 额外 pin 的名字，叠加在 `state.json` 自己的列表之上。 |

有两处「没有」是有意的，值得明说。没有 `archiveAdopted` 这类开关：一个能把归档动作扩大到
非本回路所写技能上的配置项，正是本分支存在的意义要让它不可能。也没有「软/硬」预算开关：
条数是提示性的，字符上限才是强制的——把其中任何一个叫「软上限」，就是这个条数不再成为
限制的开始。

---

## 7. Verification commands, and the documented baseline

### EN

```bash
cd /root/dsh-learn-fork

# The host half. Writes a throwaway DSH home to .selftest-home/ and leaves it
# behind for inspection; it is git-ignored scratch output.
node scripts/selftest.mjs

# The browser half: the recap fold and the panel, driven against a fake host.
node scripts/client-check.mjs
```

**The documented baseline on this machine (Linux, POSIX):**

```
scripts/selftest.mjs     1656 total checks, exactly ONE failure
scripts/client-check.mjs 843/843 checks passed, all green
```

The single failure is:

```
FAIL  host — the guard refuses the wrong door and the nudge stays quiet when
      there is nothing to say: case does not matter on a drive path
      — {"actual":false,"expected":true}
```

That is a **Windows drive-path assertion that cannot pass on POSIX**, and it is
**environmental and pre-existing** — it also fails on a pristine upstream `v0.3.13`
checkout on this machine. The assertion is:

```js
eq('case does not matter on a drive path', isInside(learned.toUpperCase(), learned), true);
```

`isInside()` lowercases both sides only when the path looks like a Windows drive path or a
UNC path (`/^[a-zA-Z]:|^\/\//`). Under `/root/...` on Linux it is a case-sensitive POSIX
comparison, so an uppercased POSIX path is correctly *not* inside the lowercase one. The
neighbouring assertions still verify the guard's real behaviour on a real drive path
(`normalizePath` and the UNC cases), which is why the fix is **not** to weaken this one.

**Do not "fix" it, and do not weaken the assertion.** It is recorded here so nobody
mistakes a known environmental difference for a regression. `npm test` therefore exits
non-zero: it chains both scripts with `&&`, and the selftest's non-zero exit is this one
case, not a broken library.

Consequence, stated plainly: the suite is **zero npm dependencies**, not **zero
dependencies**. The create path shells out to the `skillctl` binary at `/root/bin/skillctl`
(override with `DSH_LEARN_SKILLCTL`). Without it, **every create refuses** — that is the
fail-closed design: a skill that cannot be linted does not enter the library.

### 中文

```bash
cd /root/dsh-learn-fork

# host 半边。会往 .selftest-home/ 写一个一次性的 DSH home 并留在那里供检查；
# 它是被 git 忽略的临时产物。
node scripts/selftest.mjs

# 浏览器半边：对假宿主驱动 recap 的折叠逻辑与面板。
node scripts/client-check.mjs
```

**本机（Linux / POSIX）记录在案的基线：**

```
scripts/selftest.mjs     共 1656 条断言，恰好 1 条失败
scripts/client-check.mjs 843/843 全绿
```

那一条失败是：

```
FAIL  host — the guard refuses the wrong door and the nudge stays quiet when
      there is nothing to say: case does not matter on a drive path
      — {"actual":false,"expected":true}
```

它是一条**在 POSIX 上不可能通过的 Windows 盘符路径断言**，属于**环境差异、且早已存在**——
在本机一份未经改动的上游 `v0.3.13` 检出上同样失败。断言原文是：

```js
eq('case does not matter on a drive path', isInside(learned.toUpperCase(), learned), true);
```

`isInside()` 只在路径看起来像 Windows 盘符路径或 UNC 路径时（`/^[a-zA-Z]:|^\/\//`）才把
两边转小写。在 Linux 的 `/root/...` 下它是区分大小写的 POSIX 比较，所以一个大写的 POSIX
路径**正确地**不在小写路径之内。相邻的断言仍然验证守卫在真实盘符路径上的行为
（`normalizePath` 与 UNC 那几条），所以正确的做法**不是**削弱这一条。

**不要「修」它，也不要削弱这条断言。** 把它记录在这里，是为了不让人把一个已知的环境差异
误当成回归。`npm test` 因此会以非零退出：它用 `&&` 串联两个脚本，而自测的非零退出只来自
这一条，不代表库坏了。

代价也要说清楚：这套测试是**零 npm 依赖**，不是**零依赖**。创建路径会去调
`/root/bin/skillctl` 这个可执行文件（可用 `DSH_LEARN_SKILLCTL` 覆盖）。没有它，
**每一次创建都会被拒**——这就是 fail-closed 的设计：过不了 lint 的技能不进库。

---

## 8. Honest limits — what this does NOT protect you from

### EN

These were verified in the fork's own verification tasks and are stated here rather than
buried, because a guard whose limits are unstated gets trusted further than it goes.

1. **Shell writes are not blocked by the path guard.** The host-side guard intercepts the
   `write` / `edit` / `str_replace_editor` tools. It does **not** intercept `bash` or
   `pwsh`. A `cat > SKILL.md` or a `Set-Content` in a shell command reaches the file. What
   actually limits the damage is three other things: the **ledger** (every write is
   recorded), the **per-apply backup** (an applied patch leaves the previous bytes on
   disk), and the **linter** (`skillctl lint` is the gate a create must pass, and it also
   runs after an apply). Those are controls, not a wall. Do not describe this plugin as
   "skills can only be edited through `learn_skill_manage`" — the accurate sentence is
   "the model's *file-edit tools* can only reach skills through `learn_skill_manage`".
2. **The manual `archive adopt=true` path can archive a skill the curator never would.**
   `learn action=archive name=<skill> adopt=true` is a deliberate operator action, and it
   can move a user-authored skill that the automatic curator is forbidden to touch. It is
   recorded in the ledger with `adopted: true`, so it leaves a trace — but it is not
   prevented, because the owner of the library asking for it is not a bug.
3. **`adopt=true` does not record consent.** It is an override for that one archive
   operation, not an adoption. After it, the skill is still unadopted and still invisible
   to the proposal loop. Adoption is `setAdopted`, or the panel's toggle.
4. **The panel's rendering has been verified in a harness, not in a browser.** The client
   suite drives the real fold and the real component through a fake JSX runtime and a fake
   host. That proves the logic and the copy, not the appearance. Real browser rendering and
   the Windows-specific paths remain **unverified by this fork** — see §10.

### 中文

以下几条是在本分支自己的验证任务里实测确认的，写在这里而不是埋在别处——因为一条没有说明
边界的守卫，会被信任到它够不到的地方。

1. **shell 写入不受路径守卫拦截。** host 侧守卫拦的是 `write` / `edit` /
   `str_replace_editor` 这几个工具，**不**拦 `bash` 或 `pwsh`。一条 `cat > SKILL.md` 或者
   shell 里的 `Set-Content` 是能写到文件上的。真正限制损害的是另外三样东西：**账本**
   （每次写入都有记录）、**逐次应用的备份**（应用补丁后，之前的字节仍留在磁盘上）、
   以及 **linter**（`skillctl lint` 是创建必须过的门，应用之后也会再跑）。这些是控制，
   不是一堵墙。所以不要说这个插件「技能只能经 `learn_skill_manage` 修改」——准确的说法是
   「模型的*文件编辑工具*只能经 `learn_skill_manage` 到达技能」。
2. **手动 `archive adopt=true` 这条路径能归档一个 curator 绝不会动的技能。**
   `learn action=archive name=<技能> adopt=true` 是操作者的显式动作，它可以把一个用户原创、
   自动 curator 被禁止触碰的技能移走。账本会以 `adopted: true` 记下它，所以留有痕迹——
   但它不会被阻止，因为「库的所有者要求这么做」不是缺陷。
3. **`adopt=true` 不记录同意。** 它只是那一次归档操作的越权开关，不是采纳。做完之后，该技能
   仍然未采纳，仍然对提案回路不可见。采纳是 `setAdopted`，或面板上的开关。
4. **面板的渲染是在 harness 里验证的，不是在浏览器里。** client 套件用假的 JSX 运行时和假
   宿主驱动了真实的折叠逻辑和真实组件。这证明的是逻辑和文案，不是外观。真实浏览器渲染和
   Windows 相关路径，本分支**尚未验证**——见 §10。

---

## 9. Rebase on upstream

### EN

The fork is a **path-pinned copy**, not a git remote of upstream. To pick up a new upstream
release:

1. Extract the new upstream tarball/checkout somewhere outside this tree, e.g.
   `/root/.cache/dl/package` for the published package.
2. See what the fork actually changed — its own commits are one half, the file diff is the
   other:

   ```bash
   git -C /root/dsh-learn-fork log --oneline
   diff -ru /root/.cache/dl/package /root/dsh-learn-fork -x .git -x .selftest-home
   ```

3. Bring upstream's files over, keeping the fork's identity files intact: `package.json`
   (`name`, `version`), `cordis.patch.yml` (the loader row), and this file.
4. Re-apply the fork's deltas on top. They are confined to the modules the plan names
   (`lib/text.js`, `lib/config.js`, `lib/managed.js`, `lib/storage.js`, `lib/skills.js`,
   `lib/review.js`, `lib/tools.js`, `lib/client.js`, `lib/index.js`, plus the fork's own
   `lib/face.js`, `lib/curator.js`, `lib/graph.js`, `lib/blocks.js`, `lib/skillfile.js`,
   `lib/host.js`). Resolve conflicts there by hand; do not take upstream wholesale in those
   files.
5. Re-run both suites and compare against the recorded baseline in §7:

   ```bash
   cd /root/dsh-learn-fork && rm -rf .selftest-home && node scripts/selftest.mjs
   node scripts/client-check.mjs
   ```

   The selftest asserts numbers **inside the upstream `README.md`** too (its `docs —`
   section counts sections and check totals out of the file), so a rebase that changes
   either needs upstream's `README.md` updated in the same commit.
6. Update the "Forked from tag" row above and bump the fork version.

On any DSH upgrade, re-run the suites: the plugin's own lesson is that a host change can
silently break an activation path no unit test covers.

### 中文

本分支是**路径锁定的副本**，不是上游的 git remote。要跟进上游新版本：

1. 把新的上游 tarball/检出解到本树之外，例如已发布包解到 `/root/.cache/dl/package`。
2. 看清本分支到底改了什么——它自己的提交是一半，文件 diff 是另一半：

   ```bash
   git -C /root/dsh-learn-fork log --oneline
   diff -ru /root/.cache/dl/package /root/dsh-learn-fork -x .git -x .selftest-home
   ```

3. 把上游文件带过来，但保持本分支的身份文件不动：`package.json` 的（`name`、`version`）、
   `cordis.patch.yml`（loader 行）、以及本文件。
4. 在上面重新落本分支的增量。它们局限在计划里点名的模块
   （`lib/text.js`、`lib/config.js`、`lib/managed.js`、`lib/storage.js`、`lib/skills.js`、
   `lib/review.js`、`lib/tools.js`、`lib/client.js`、`lib/index.js`，加上本分支自己的
   `lib/face.js`、`lib/curator.js`、`lib/graph.js`、`lib/blocks.js`、`lib/skillfile.js`、
   `lib/host.js`）。在这些文件里手工解冲突；不要整体取上游版本。
5. 重跑两套测试，对照 §7 里记录在案的基线：

   ```bash
   cd /root/dsh-learn-fork && rm -rf .selftest-home && node scripts/selftest.mjs
   node scripts/client-check.mjs
   ```

   自测也会断言**上游 `README.md` 里的数字**（它的 `docs —` 一节是从文件里数节数和断言总数的），
   所以如果 rebase 改动了其中之一，要在同一个提交里更新上游的 `README.md`。
6. 更新上面的「分支起点 tag」一行，并提升分支版本号。

任何 DSH 升级都要重跑这两套：这个插件自己的教训就是——宿主的一个改动，可能悄悄弄坏一条
没有任何单元测试覆盖的激活路径。

---

## 10. Test-suite facts (documented, not changed)

### EN

- **`selftest` is 1656 total with exactly ONE failure** — `case does not matter on a drive
  path`, the Windows drive-path assertion described in §7. Environmental, pre-existing,
  reproducible on pristine upstream. Documented as expected; not fixed, not weakened.
- **`client-check` is 843/843.**
- **The create path needs `skillctl`** at `/root/bin/skillctl` (override:
  `DSH_LEARN_SKILLCTL`). Without it every create refuses — fail closed by design. The suite
  is therefore "zero npm dependencies", not "zero dependencies".
- **Assertions are language-neutral.** Where a check used to match on Chinese message text it
  now asserts on a stable code, a structured field, an English half, or a value derived from
  the producer itself. The bilingual product copy is untouched — this was about test
  brittleness, not about removing Chinese. The details are in the task report; the rule is:
  a future rewording or translation of the product's sentences must not turn the suite red
  unless behaviour changed.

### 中文

- **`selftest` 共 1656 条，恰好 1 条失败**——`case does not matter on a drive path`，即 §7
  描述的 Windows 盘符路径断言。属于环境差异、早已存在，在上游原版上也能复现。按「预期如此」
  记录；没有修，也没有削弱。
- **`client-check` 是 843/843。**
- **创建路径需要 `skillctl`**，位置 `/root/bin/skillctl`（可用 `DSH_LEARN_SKILLCTL` 覆盖）。
  没有它，每一次创建都会被拒——这是有意的 fail-closed。所以这套测试是「零 npm 依赖」，
  不是「零依赖」。
- **断言与语言无关。** 以前匹配中文报错文案的地方，现在断言稳定的代码、结构化字段、英文半边，
  或从生产者本身推导出来的值。双语产品文案没有被改动——这件事针对的是测试的脆弱性，不是要
  去掉中文。细节在任务报告里；规则是一句话：以后重写或翻译产品里的句子，只要行为没变，
  就不该让测试变红。

---

## 11. Not in scope for the fork

### EN

- Rewriting existing skill bodies on the plugin's own authority.
- Translating an existing skill body, or the plugin, into a single language.
- Replacing `_inbox.md` or the `skill-curator` skill; both stay authoritative for hand
  curation.
- Changing DSH itself, its session format, or any `@deepseek-ai/*` package.
- Blocking shell writes (see §8 — that is a host concern, and the ledger/backup/lint trio is
  this fork's answer to it).

### 中文

- 凭插件自己的权限重写已存在的技能正文。
- 把已存在的技能正文、或把插件本身翻译成单一语言。
- 取代 `_inbox.md` 或 `skill-curator` 技能；手工策展这两者仍然权威。
- 改动 DSH 本身、它的会话格式，或任何 `@deepseek-ai/*` 包。
- 拦截 shell 写入（见 §8——那是宿主层面的问题，本分支的答案是账本/备份/lint 这三件套）。
