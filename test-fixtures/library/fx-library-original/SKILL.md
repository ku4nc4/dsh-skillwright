---
name: fx-library-original
description: Fixture skill already present in the library. A create must never adopt or overwrite it.
metadata:
  source: manual
  verified: "2026-01-01"
  tier: library
disable-model-invocation: true
---

# Fixture original

This file exists so the create-path tests have a skill the loop did **not**
write. They pin two things the fork cares about more than convenience:

- a create for this name is refused, not silently overwritten;
- the refusal leaves this file byte-identical and its sidecar record untouched.

It is also the base for the later proposal/apply tests, which need a real
`metadata:` block and `disable-model-invocation: true` to survive a patch.
