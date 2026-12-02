/**
 * The session review — one model call, on the session's OWN cached prefix.
 *
 * WHAT THIS REPLACES, AND WHY
 *
 * The loop used to judge with regexes and never read the session's message log.
 * That produced rules about the loop itself rather than about the work, and on
 * 2026-12-02 it filed a rule asserting `learn_skill_manage update` refuses skills
 * the plugin did not create — false, and discovered only because a human tested
 * it. A deterministic matcher cannot judge "was this skill's guidance adequate";
 * only a reader can.
 *
 * So the judgement moves to the model, and this module exists to make that call
 * as cheap and as honest as possible.
 *
 * THE CACHE CONTRACT (the part that decides whether this is affordable)
 *
 * `@deepseek-ai/dsh-llm` ships no cache of its own — its README says so plainly:
 * "No retry execution, caching, or rate limiting ships in this service". The
 * cache that matters is the PROVIDER's prefix cache, and it only hits when this
 * request's leading bytes are identical to the session's own request.
 *
 * That gives three hard rules, and every one of them is a way to silently pay
 * full price:
 *
 *   1. `messages` MUST be the session's derived history, unchanged, in order.
 *      `deriveMessages()` is cached and returns a fresh array per call, so the
 *      prefix is the same bytes the loop just sent.
 *   2. Nothing may be PREPENDED. A "You are reviewing…" system message would
 *      diverge at token 0 and invalidate the whole prefix. The review ask goes
 *      LAST, as one more user message after the history.
 *   3. `tools`/`toolHistory`/`system` must be left undefined. Supplying them
 *      changes the request's head, and the fork does not need tools — it reads
 *      and answers in one turn.
 *
 * `assertCacheSafeRequest` enforces all three and is called before every request,
 * so a future edit that breaks the contract fails loudly here instead of turning
 * into a quiet bill. `scripts/selftest.mjs` pins each rule.
 *
 * THE MODEL
 *
 * `retrospect.model` is `'session'` by default, which resolves the session's own
 * provider/model — the transparent choice, and the one that keeps the prefix
 * identical, because a different model may use a different tokenizer and a
 * different cache. A configured override (e.g. a cheaper reviewer) is honoured
 * and recorded in the ledger so the spend is never anonymous.
 */

/** The one thing this module will not do: send a request that cannot hit cache. */
export const CACHE_RULES = Object.freeze({
  /** Never set these on a review request. */
  forbidden: Object.freeze(['system', 'tools', 'toolHistory']),
});

/**
 * The review instruction, as the LAST message.
 *
 * Kept short on purpose: it is the only uncached part of the request, so every
 * token here is paid every time. It says what to look at, what to prefer, and
 * what shape to answer in — no examples, no persona, no restatement of the
 * conversation it can already read.
 */
export function reviewPrompt({ loadedSkills = [], maxProposals = 3 } = {}) {
  const skills = loadedSkills.length
    ? loadedSkills.map((name) => `- ${name}`).join('\n')
    : '- (none recorded this session)';
  return [
    'Review the session above and decide whether any of the skills it used need updating.',
    '',
    'Skills loaded this session:',
    skills,
    '',
    'Prefer, in order:',
    '1. Patching a skill listed above — it was in play, so it is the right place.',
    '2. Nothing. A session that taught nothing is a normal outcome, not a failure.',
    '',
    'Only state a change you can point at in this conversation. Do not invent steps that were never run and did not work; do not record environment failures the user can fix (a missing binary, an unset variable); do not restate what the skill already says.',
    '',
    `Answer with JSON only, at most ${maxProposals} items:`,
    '{"changes":[{"skill":"<name from the list above>","rule":"<one imperative sentence, with the exact command/path/flag in backticks>","evidence":"<the moment in the conversation that showed it>"}]}',
    'If nothing is worth changing, answer {"changes":[]}.',
  ].join('\n');
}

/**
 * Refuse a request that cannot reuse the prefix. Throws, deliberately: this is a
 * programming error in the plugin, not a runtime condition to paper over.
 *
 * @param {object} request - the `GenerateOptions` about to be sent.
 * @param {number} historyLength - how many leading messages came from history.
 */
export function assertCacheSafeRequest(request, historyLength, askText) {
  if (!request || typeof request !== 'object') throw new Error('review: no request');
  for (const key of CACHE_RULES.forbidden) {
    if (request[key] !== undefined) {
      throw new Error(
        `review: "${key}" must not be set — it changes the request head and invalidates the prefix cache (see the cache contract in lib/reviewer.js)`,
      );
    }
  }
  if (!Array.isArray(request.messages) || !request.messages.length) {
    throw new Error('review: messages must be the session history plus the ask');
  }
  if (request.messages.length !== historyLength + 1) {
    throw new Error(
      `review: expected ${historyLength} history messages plus one ask, got ${request.messages.length} — anything else diverges from the session prefix`,
    );
  }
  const last = request.messages[request.messages.length - 1];
  if (!last || last.role !== 'user') {
    throw new Error('review: the review ask must be the final user message');
  }
  // The count alone cannot tell "ask appended" from "ask inserted first" when the
  // history is short — the first version of this check missed exactly that, and
  // its own test caught it. The ask carries a fixed opening line, so compare the
  // TEXT: the last message must BE the ask, and no earlier message may be.
  if (askText !== undefined) {
    const probe = String(askText).slice(0, 40);
    const textOf = (message) => String(
      (message && (typeof message.content === 'string' ? message.content : ''))
      || '',
    );
    if (!textOf(last).startsWith(probe)) {
      throw new Error('review: the final message is not the review ask');
    }
    for (let i = 0; i < request.messages.length - 1; i += 1) {
      if (textOf(request.messages[i]).startsWith(probe)) {
        throw new Error('review: the review ask appears before the end of the history');
      }
    }
  }
  return true;
}

/**
 * Pull the JSON answer out of whatever the model produced.
 *
 * A reviewer that wraps its JSON in a fenced block or a sentence is answering
 * correctly in spirit; refusing the whole review over formatting would throw away
 * a paid call. So: find the outermost JSON object, parse it, and reject only when
 * there is nothing parseable at all.
 */
export function parseReviewAnswer(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return { ok: false, reason: 'empty', changes: [] };
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return { ok: false, reason: 'no-json', changes: [] };
  let parsed = null;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return { ok: false, reason: 'bad-json', changes: [] };
  }
  const list = Array.isArray(parsed && parsed.changes) ? parsed.changes : [];
  const changes = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const skill = String(item.skill ?? '').trim();
    const rule = String(item.rule ?? '').trim();
    if (!skill || !rule) continue;
    changes.push({ skill, rule, evidence: String(item.evidence ?? '').trim() });
  }
  return { ok: true, changes };
}

/**
 * Which provider/model this review will use.
 *
 * `'session'` means the session's own resolved pair; anything else is a
 * `provider/model` override. Returns `{ provider, model, source }` so the caller
 * can record where the money went.
 */
export function resolveReviewModel(setting, sessionModel) {
  const wanted = String(setting ?? 'session').trim();
  if (!wanted || wanted === 'session') {
    if (!sessionModel || !sessionModel.provider || !sessionModel.model) {
      return { ok: false, reason: 'no-session-model' };
    }
    return { ok: true, provider: sessionModel.provider, model: sessionModel.model, source: 'session' };
  }
  const slash = wanted.indexOf('/');
  if (slash <= 0 || slash === wanted.length - 1) {
    return { ok: false, reason: 'bad-model-setting', message: `retrospect.model must be "session" or "provider/model", got "${wanted}"` };
  }
  return { ok: true, provider: wanted.slice(0, slash), model: wanted.slice(slash + 1), source: 'config' };
}
