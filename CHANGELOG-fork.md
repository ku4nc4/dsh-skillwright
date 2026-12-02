# Fork changes — dsh-skillwright

Forked from [`xiex16070-jpg/dsh-learn`](https://github.com/xiex16070-jpg/dsh-learn) at tag
`v0.3.13` (MIT). Everything not listed here is upstream's work and upstream's design.

**上游 [`xiex16070-jpg/dsh-learn`](https://github.com/xiex16070-jpg/dsh-learn)（MIT，`v0.3.13`）；
本文件只列本分支的改动，未列出的一切都属于上游。**

## 0.4.0 — first public release

### Changed

- **Existing skills are propose-only.** The loop creates new skills on its own authority, but
  for a skill that already exists it files a unified-diff patch that you approve. Application
  is textual, so `metadata:`, `disable-model-invocation:` and `learn-when:` survive.
  已有技能改为**只提提案**：补丁以文本方式应用，frontmatter 键不会丢。
- **Sidebar panel** listing every skill with a per-skill adopt toggle, and pending proposals as
  diffs with Approve / Reject. 侧边栏面板：逐技能采纳开关 + 提案 diff 与批准/拒绝。
- **Archive authority narrowed** to skills the loop itself created (`createdBy === 'learn'`).
  归档权限收紧到只处理回路自己创建的技能。

### Fixed

These were found by verifying the fork against a real 247-skill library, and each has a test
that fails if the fix is reverted. 以下问题都在真实库上核对时发现，每条都有会在回退时变红的断言。

- **`learn` tools returned strings the output schema rejected.** The declared schema was
  `{type: 'object'}` while eleven actions return a string, so those calls were refused by the
  host *after* registration — every one failing live while every test passed.
- **`learn_skill_manage update` dropped frontmatter.** It regenerated the file and silently
  lost `metadata:` / `disable-model-invocation:` / `learn-when:`. Now splices the body and
  leaves the head byte-identical (verified: 245 skills updated, 0 keys lost, 0 heads changed).
- **`learn action=undo` deleted hand-written rules with no backup.** Now gated on consent and
  backed up first.
- **Chinese provenance markers stamped into English skills.** Now follows the language of the
  body it is written into.
- **The client bundle registered under the wrong id.** `window.__ModuleLoader__.load({ id })`
  must be the *package* name — `dsh-client-modules` asserts `factories.has(id)` by package name
  and silently discards any other id, so the panel never mounted while the bundle loaded
  cleanly. The test that should have caught it compared a source literal to the same literal.
- **Raw tool output was filed as lessons on Linux.** The path detector matched Windows drive
  and UNC paths only, so the tool-envelope check could never fire on a POSIX host; its test
  fixtures used `lib\\review.js`, the exact shape the bug was written for. Adds POSIX absolute
  paths, a stack-trace refusal (frames are not a procedure), and `apply_patch`'s own hunk
  wording to the transient-error list.

### Known limits

- The tool guard blocks the `write` / `edit` / `str_replace_editor` / `apply_patch` tools, not
  a shell command that writes the file. Ledger, backup and lint are the controls there.
- Bulk adopt is sequential and non-transactional.
- Approval is panel-only; there is no `learn action=approve`.
- Every `TECHNIQUE` lesson routes to `tool-recovery` unless `umbrella=<skill>` is passed —
  upstream's routing, unchanged here.

---

Upstream's own history is in upstream's repository. This file does not restate it.
