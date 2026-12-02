# dsh-learn-fork

A local fork of [`dsh-learn`](https://github.com/xiex16070-jpg/dsh-learn), pinned by path,
made to control the skill-learning loop **per skill**.

| | |
|---|---|
| Upstream | `xiex16070-jpg/dsh-learn` |
| Forked from tag | `v0.3.13` |
| Upstream licence | MIT (see `LICENSE`, kept verbatim) |
| Fork version | `0.3.13-fork.1` |
| Local path | `/root/dsh-learn-fork` |
| Runtime dependencies | **none** (upstream has none; the fork must keep none) |

## Why this exists

Upstream's loop is an autonomous whole-body skill writer: its write funnel
(`lib/skills.js`) regenerates a `SKILL.md` from a fixed template, so the frontmatter it
emits carries `name`, `description` and only the three keys its own `metaOf()` preserves
(`session`, `learned-at`, `source`) — every other key is dropped. On a large hand-curated
library that is destructive: on this machine, dropping `disable-model-invocation: true`
from the skills that carry it would grow the always-on catalogue by an order of
magnitude. Upstream's rule ceiling also refuses most of the library, and its deterministic
router targets four umbrella names that do not exist here.

So the fork keeps everything upstream got right — session capture, signal classification,
proposal review, one validated write funnel, an idle curator, archive-never-delete,
ownership telemetry kept out of `SKILL.md` — and removes the one thing that makes it
unsafe: the autonomous overwrite.

## What changes vs upstream

1. **Propose-only for existing skills.** The loop *creates* new skills on its own
   authority, and for skills that already exist it only files a reviewable unified diff.
   A diff is applied as a textual patch, so unknown frontmatter keys survive by
   construction, and nothing is applied without approval of that specific diff.
2. **Adopt list.** Adoption state gates which skills may receive proposals at all.
   Unadopted skills are invisible to the loop. The loop never widens its own permissions;
   adoption is always an explicit action by the owner of the library.
3. **Sidebar control panel.** A real DSH sidebar panel (host↔client channel via the
   plugin's own remote face) shows, per skill: adopt state, pending proposals, recent
   writes and provenance, with the actions available on each.
4. **Language-neutral.** The loop works in English sessions and in Chinese sessions, and
   never rewrites a skill into a different language than the one it already uses. English
   detectors are **added alongside** the Chinese ones rather than replacing them, and
   generated bodies follow the language of the session that produced them.

Upstream's Chinese-language README (`README.md`) is kept unmodified: it documents upstream
behaviour, and the fork's deltas live here.

## Baseline

```
$ node scripts/selftest.mjs
807/808 checks passed, 1 FAILED

  FAIL  host — the guard refuses the wrong door and the nudge stays quiet when there is
        nothing to say: case does not matter on a drive path — {"actual":false,"expected":true}
```

`807/808` with that single failure is the **upstream baseline at `v0.3.13` on Linux**,
reproduced on an untouched copy of the published tarball before any fork edit. The failing
assertion is:

```js
eq('case does not matter on a drive path', isInside(learned.toUpperCase(), learned), true);
```

`isInside()` lowercases both sides only when the path looks like a Windows drive path or a
UNC path (`/^[a-zA-Z]:|^\/\//`). Under `/root/...` on Linux it is a drive-neutral
case-sensitive comparison, so an uppercased POSIX path is correctly *not* inside the
lowercase one. The check is a Windows assertion run on a POSIX host: environmental and
pre-existing, **not** a fork regression. It is recorded, not fixed — the guard's behaviour
on a real drive path is still what the neighbouring assertions verify.

Consequence: `npm test` (`selftest.mjs && client-check.mjs`) exits non-zero because the
selftest exits non-zero on that one case. Both halves otherwise pass:

```
scripts/selftest.mjs    807/808 checks passed, 1 FAILED   (the case above)
scripts/client-check.mjs 454/454 checks passed, all green
```

`node scripts/selftest.mjs` writes its throwaway DSH home to `.selftest-home/` in the repo
root and leaves it behind for inspection. It is scratch output, is git-ignored, and may be
removed at any time.

## Rebase procedure

The fork is a **path-pinned copy**, not a git remote of upstream. To pick up a new upstream
release:

1. Extract the new upstream tarball/checkout somewhere outside this tree, e.g.
   `/root/.cache/dl/package` for the published package.
2. Diff this tree against the current upstream tag to see what the fork actually changed —
   the fork's own commits are the other half of that picture:

   ```bash
   git -C /root/dsh-learn-fork log --oneline
   diff -ru /root/.cache/dl/package /root/dsh-learn-fork -x .git -x .selftest-home
   ```

3. Bring upstream's files over, keeping the fork's identity files intact:
   `package.json` (`name`, `version`), `cordis.patch.yml` (loader row), and this file.
4. Re-apply the fork's deltas on top. They are confined to the modules named in the plan
   (`lib/text.js`, `lib/config.js`, `lib/managed.js`, `lib/storage.js`, `lib/skills.js`,
   `lib/review.js`, `lib/tools.js`, `lib/client.js`, `lib/index.js`) — resolve conflicts
   there by hand; do not take upstream wholesale in those files.
5. Re-run the suite and compare against the recorded baseline:

   ```bash
   cd /root/dsh-learn-fork && rm -rf .selftest-home && node scripts/selftest.mjs
   node scripts/client-check.mjs
   ```

   The selftest asserts counts **inside the README** too, so a rebase that changes the
   section or check count needs upstream's `README.md` numbers updated in the same commit
   for the `docs —` section to stay green.
6. Update the "Forked from tag" row above and bump the fork version.

On any DSH upgrade, re-run the suite: the plugin's own lesson is that a host change can
silently break an activation path that no unit test covers.

## Not in scope for the fork

- Rewriting existing skill bodies on the plugin's own authority.
- Replacing `_inbox.md` or the `skill-curator` skill; both stay authoritative for hand
  curation.
- Translating the plugin, or any skill, into a single language.
- Changing DSH itself, its session format, or any `@deepseek-ai/*` package.
