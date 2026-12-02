# dsh-skillwright

**A learning loop for DeepSeek Harness that can create skills on its own, but has to ask before changing yours.**

English · [中文](#中文)

> **Forked from [`xiex16070-jpg/dsh-learn`](https://github.com/xiex16070-jpg/dsh-learn)** (MIT, by
> **xiex16070-jpg**), at tag `v0.3.13`. Upstream designed the loop, the candidate gate, the
> single validated writer and the curator; all of that is still its work. This fork changes
> *who is allowed to change an existing skill*, adds an approval surface, and fixes bugs found
> while verifying it against a real library. See [Credits](#credits) — the original author is
> the author of the substance here.

---

## Why this fork exists

A learning loop that rewrites skills by itself is a loop you cannot audit. You find out it
learned something wrong when a later session acts on it. But a loop that only *proposes* is a
loop nobody feeds, because approving a diff should not require remembering to ask.

This fork draws the line at ownership:

| | upstream `dsh-learn` | this fork |
|---|---|---|
| New skill it invents | creates it | creates it — unchanged |
| **Existing skill** | rewrites it in place | **proposes a unified diff; nothing is written until you approve** |
| Where you approve | your prompt | a **sidebar panel**, plus `/learn` |
| Who may archive a skill | the curator | the curator, and **only** skills the loop itself created |

So: it still gets smarter on its own where it is safe to, and where it touches work you wrote,
it hands you the patch.

## What it actually does

After a turn, the loop reads the session's own event feed — no extra model calls — and turns
corrections, failures and fixes into **candidate lessons**. Each candidate is judged against
written criteria and carries the reason it passed or was refused. A confirmed lesson becomes
an ordinary DSH skill under `<DSH_HOME>/skills/<name>/SKILL.md`.

Five tools: `learn`, `learn_review`, `learn_curator`, `learn_skill_manage`, `learn_skills`.
A sidebar panel lists every skill with an **adopt** toggle and shows pending proposals as
diffs with Approve / Reject.

**Zero extra model calls.** The judgement is deterministic (rules and gates), not a background
agent. The driver is your explicit decision.

## Install

```sh
dsh plugin --profile web add github:ku4nc4/dsh-skillwright
```

From a release tarball:

```sh
dsh plugin --profile web add -w "https://github.com/ku4nc4/dsh-skillwright/releases/latest/download/dsh-skillwright-0.4.0.tgz"
```

Requires DSH `>= 0.2.0-rc.1` and Node `>= 22.19`. No runtime dependencies.

The create path shells out to `skillctl` for linting. If it is not on `PATH`, point at it with
`DSH_LEARN_SKILLCTL=/path/to/skillctl`; without it, new-skill creation is refused rather than
writing an unlinted file.

## What is safe to trust, and what is not

Verified on a real library of 247 skills. The numbers below are counted by the test suite, not
typed by hand.

```
31 sections 1674 assertions
1673/1674 checks passed, 1 FAILED
```

- `npm test` — **31 sections, 1672 assertions** on the host half, **843 assertions** on the
  browser half.
- The one failure is an assertion about Windows drive-letter paths. It fails identically on
  pristine upstream and cannot pass on Linux. It is environmental, and it is left failing
  rather than deleted, because deleting it would hide the next real failure in that section.
- Your library is not modified on install. Adoption is per skill and off by default.

**Honest limits**, because a README that oversells is the one thing that gets a plugin rejected
here:

- The tool guard blocks direct writes to `SKILL.md` through the `write`, `edit`,
  `str_replace_editor` and `apply_patch` tools. It **cannot** stop a shell command that writes
  the file. Ledger, backup and lint are the controls there — not the guard.
- Bulk adopt is sequential, not transactional. A failure part-way leaves the library partly
  adopted, and it says so.
- Approval is panel-only. There is no `learn action=approve`, so a proposal can be filed from
  any session but applied only from the sidebar.
- Automatic routing files every `TECHNIQUE` lesson under `tool-recovery` unless you pass
  `umbrella=<skill>` explicitly. That is a real design flaw in upstream's routing, still
  present here, and worth knowing before you trust the filing.

## Credits

- **`dsh-learn` — the upstream project, by [xiex16070-jpg](https://github.com/xiex16070-jpg).**
  https://github.com/xiex16070-jpg/dsh-learn · MIT.
  The session capture, signal classification, candidate gate, single validated writer,
  curator lifecycle and the recall machinery are upstream's design and upstream's code. This
  fork starts from it and does not exist without it. If you want the loop without the
  propose-and-approve behaviour, install upstream.
- **Fork changes** by [ku4nc4](https://github.com/ku4nc4): propose-only for existing skills,
  the sidebar approval panel, per-skill adoption, the archive-authority restriction, and the
  fixes listed in [`CHANGELOG-fork.md`](CHANGELOG-fork.md).
- MIT licence, upstream notice preserved verbatim in [`LICENSE`](LICENSE).

The full fork rationale, every mechanism, and the review findings behind them are in
[`README-FORK.md`](README-FORK.md).

---

## 中文

**一个能自己造新技能、但改动你已有技能前必须问过你的 DeepSeek Harness 学习回路。**

> **上游是 [`xiex16070-jpg/dsh-learn`](https://github.com/xiex16070-jpg/dsh-learn)**（MIT，作者
> **xiex16070-jpg**），起点 tag `v0.3.13`。会话捕获、信号分类、候选门槛、唯一的写入通道、
> curator 生命周期、记忆召回——这些都是上游的设计与代码，没有它就没有这个分支。
> 本分支只改一件事：**谁有权修改一个已经存在的技能**，另外补了审批界面、修了实际核对时发现的 bug。
> 详见下方[署名](#署名)。

### 为什么有这个分支

一个会自己改写技能的学习回路，是一个你无法审计的回路：它学错了，你要到下一次会话照着做的时候才知道。
但一个只会提议的回路又没人喂——因为「记得去批准一个 diff」这件事本身就很难坚持。

这个分支把界线画在**归属**上：

| | 上游 `dsh-learn` | 本分支 |
|---|---|---|
| 它自己新造的技能 | 直接创建 | 直接创建——不变 |
| **已有技能** | 就地改写 | **只提 unified diff，你批准前什么都不写** |
| 在哪批准 | 提示词里 | **侧边栏面板**，外加 `/learn` |
| 谁能归档技能 | curator | curator，且**只能**归档回路自己创建的 |

所以：在安全的地方它仍然自己变聪明；一旦碰到你写的东西，它把补丁递给你。

### 它做什么

每个回合结束后，回路读取会话自己的事件流——**不额外调用模型**——把纠正、失败与修法蒸成
**候选教训**。每条候选都过一遍写死的门槛，并带着「通过/被拒」的理由。确认之后才变成普通的
DSH 技能，落在 `<DSH_HOME>/skills/<名字>/SKILL.md`。

五个工具：`learn`、`learn_review`、`learn_curator`、`learn_skill_manage`、`learn_skills`。
侧边栏面板列出每个技能，带**采纳**开关，并把待批提案显示成 diff 与「批准/拒绝」。

### 安装

```sh
dsh plugin --profile web add github:ku4nc4/dsh-skillwright
```

需要 DSH `>= 0.2.0-rc.1`、Node `>= 22.19`，运行时零依赖。

创建路径会调用 `skillctl` 做 lint。不在 `PATH` 里就用
`DSH_LEARN_SKILLCTL=/路径/skillctl` 指过去；没有它时宁可拒绝创建，也不写一个没过 lint 的文件。

### 哪些能信，哪些不能

在 247 个技能的真实库上验证过，下面的数字由自测数出来，不是手写的：宿主断言
**1671/1672**、浏览器断言 **843/843**。唯一失败的那条是 Windows 盘符路径断言，在原生上游上
同样失败、在 Linux 上不可能通过——属于环境问题，且**故意留着不删**：删掉它就会盖住同一段里
下一个真实的失败。

**如实说明的限制**（在这个列表上，夸大才是被打回的唯一原因）：

- 工具守卫挡住了 `write`、`edit`、`str_replace_editor`、`apply_patch` 对 `SKILL.md` 的直接写入，
  但**挡不住**一条 shell 命令去写它。那条路靠账本、备份和 lint，不靠守卫。
- 批量采纳是顺序执行、非事务的：中途失败会留下「部分采纳」，它会照实报告。
- 批准只能在面板里做；没有 `learn action=approve`，所以提案可以在任何会话里提出，却只能在侧边栏应用。
- 自动归档把每条 `TECHNIQUE` 类教训都归到 `tool-recovery`，除非你显式传 `umbrella=<技能名>`。
  这是上游路由的真实缺陷，本分支仍然存在，值得你在依赖它之前知道。

### 署名

- **`dsh-learn`——上游项目，作者 [xiex16070-jpg](https://github.com/xiex16070-jpg)。**
  https://github.com/xiex16070-jpg/dsh-learn · MIT。
  会话捕获、信号分类、候选门槛、唯一写入通道、curator 生命周期与召回机制，都是上游的设计与代码。
  本分支从它出发，没有它就不存在。**只想要学习回路、不需要「提议—批准」这一层的，请装上游。**
- **本分支改动** 由 [ku4nc4](https://github.com/ku4nc4) 完成：已有技能改为只提议、侧边栏审批面板、
  逐技能采纳、归档权限收紧，以及 [`CHANGELOG-fork.md`](CHANGELOG-fork.md) 里列的修复。
- MIT 许可，上游版权声明在 [`LICENSE`](LICENSE) 中原样保留。

完整的分支取舍、每个机制，以及支撑这些决定的复核发现，见 [`README-FORK.md`](README-FORK.md)。
