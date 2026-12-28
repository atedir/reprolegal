#!/usr/bin/env node
/**
 * Keeps the articles listed in content/tracked-articles.json up to date. Run by hand from
 * .github/workflows/update-tracked.yml (the schedule is off). For each article:
 *
 *   1. watcher      a quick web search: has anything material happened since the last check?
 *                   nothing → only the "Last checked" date moves, in every language
 *   2. researcher   deep research with web search and fetch: verifies what changed against
 *                   official or several independent sources, and lists what in the article is now out of date
 *   3. editor       rewrites the English article and the author's Ukrainian original, as little as
 *                   needed, and adds a line to the article's update history
 *   4. legal critic independently re-checks every changed claim on the web and reads it as a lawyer;
 *                   publishes only if it approves. One more round with its objections; if it still
 *                   says no, nothing is published and the workflow opens an issue for a human
 *
 * Costs are capped. The watcher runs on a cheap model; only one article per run goes on to
 * research and editing, the others wait in the queue; no new step starts once the run has
 * spent BUDGET dollars; an empty API balance stops the run at once. Whatever has been paid
 * for (the watcher's findings, the research brief, the critic's objections) is kept in
 * content/tracked-state.json, so the next run carries on from there. An update the critic
 * rejects, or that fails to finish MAX_ATTEMPTS times, is put on hold for HOLD_DAYS.
 *
 * The other four languages are then re-translated from the new English text by
 * translate-posts.mjs (the workflow does that, with --langs=de,fr,es,it).
 *
 * An article marked "localized": true in tracked-articles.json was written separately
 * for each language (its own sections on home-country law, its own sources). A
 * translation from English would wipe those out, so the editor edits every language
 * version itself, and the workflow does not re-translate it.
 *
 *   node scripts/update-tracked.mjs                     every tracked article
 *   node scripts/update-tracked.mjs --slug=<slug>       one article
 *   node scripts/update-tracked.mjs --force             skip the watcher and the saved state, research anyway
 *   UPDATE_DRY=1 node scripts/update-tracked.mjs        no API calls: only moves the "Last checked" dates
 *   TRACKED_BUDGET=3 node scripts/update-tracked.mjs    another spending limit, in dollars
 * Requires: ANTHROPIC_API_KEY (unless UPDATE_DRY), and `npm install @anthropic-ai/sdk`.
 * Writes .update/report.md and, on GitHub, the outputs `updated` (slugs), `translate` (the updated
 * slugs whose other languages are re-translated: all but the localized ones), `review` (true/false)
 * and `credit` (`empty` when the API balance ran out).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT, LANGS, lang, inDir, strings, chrome, articleHtml, readArticle, localiseLinks, esc, humanDate } from './lib/article.mjs';

const MODELS = {
  watcher: 'claude-haiku-5-5',
  researcher: 'claude-sonnet-5-6',
  editor: 'claude-sonnet-5-6',
  critic: 'claude-opus-5-5',         // the last check before a legal text goes live: not the place to save
};
// dollars per million tokens; over: Haiku's higher rate for prompts above 100K tokens
const PRICES = {
  'claude-haiku-5-5': { in: 0.10, out: 0.50, read: 0.01, over: { at: 100_000, times: 5 } },
  'claude-sonnet-5-6': { in: 2, out: 10, read: 0.10 },
  'claude-opus-5-5': { in: 4, out: 20, read: 0.20 },
};
const SEARCH_PRICE = 0.01;           // per web search; fetches cost only their tokens
const BUDGET = Number(process.env.TRACKED_BUDGET) || 2;   // dollars per run
const MAX_ATTEMPTS = 3;
const HOLD_DAYS = 14;
const FRESH_DAYS = 14;               // older saved findings are thrown away and looked up again
const STATE_FILE = 'content/tracked-state.json';
const DRY = !!process.env.UPDATE_DRY;
const FORCE = process.argv.includes('--force');
const ONLY = (process.argv.find(a => a.startsWith('--slug=')) || '').slice(7);
const TODAY = new Date().toISOString().slice(0, 10);
const NOW = new Date().toISOString();

const WEB_SEARCH = n => ({ type: 'web_search_20260209', name: 'web_search', max_uses: n });
const WEB_FETCH = n => ({ type: 'web_fetch_20260209', name: 'web_fetch', max_uses: n, max_content_tokens: 12000 });

let spent = 0;
class BudgetError extends Error {}
class CreditError extends Error {}

/** Dollars one response cost, from its usage. */
function cost(model, u) {
  const p = PRICES[model];
  const input = u.input_tokens || 0, write = u.cache_creation_input_tokens || 0, read = u.cache_read_input_tokens || 0;
  const k = p.over && input + write + read > p.over.at ? p.over.times : 1;
  return k * (input * p.in + write * p.in * 1.25 + read * p.read + (u.output_tokens || 0) * p.out) / 1e6
    + (u.server_tool_use?.web_search_requests || 0) * SEARCH_PRICE;
}

let client;
async function api() {
  if (!client) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client = new Anthropic();
  }
  return client;
}

/**
 * One agent turn on Claude, with server-side tools. The server runs the tool loop; when it
 * pauses (pause_turn) the turn is sent back as it is and the server carries on.
 * Returns all the text the model wrote.
 */
async function ask({ role, agent, system, user, tools = [], effort = 'high', maxTokens = 32000 }) {
  const c = await api();
  const model = MODELS[agent];
  const messages = [{ role: 'user', content: user }];
  const text = [];
  for (let resume = 0; resume < 4; resume++) {
    if (spent >= BUDGET) throw new BudgetError(`stopped before the ${role}: $${spent.toFixed(2)} of the $${BUDGET} limit is spent`);
    // Haiku has no server-side fallback models
    const fallback = agent === 'watcher' ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
    const stream = c.beta.messages.stream({
      model,
      max_tokens: maxTokens,
      ...fallback,                    // if a safety classifier declines, the API retries on a fallback model
      cache_control: { type: 'ephemeral' },   // each web call re-reads everything before it: from the cache, not at full price
      thinking: { type: 'adaptive' },
      output_config: { effort },
      system,
      ...(tools.length ? { tools } : {}),
      messages,
    });
    let msg;
    try { msg = await stream.finalMessage(); }
    catch (e) {
      const partial = stream.currentMessage?.usage;   // a call that broke off is still billed
      if (partial) { spent += cost(model, partial); console.log(`    ${role}: broke off, at least $${cost(model, partial).toFixed(3)}`); }
      if (/credit balance is too low/i.test(e.message)) throw new CreditError('the Anthropic API balance is empty');
      throw e;
    }
    const usd = cost(model, msg.usage);
    spent += usd;
    text.push(...msg.content.filter(b => b.type === 'text').map(b => b.text));
    const u = msg.usage;
    console.log(`    ${role}: ${msg.stop_reason}, $${usd.toFixed(3)} (${model}; in ${u.input_tokens || 0}, cache write ${u.cache_creation_input_tokens || 0}, cache read ${u.cache_read_input_tokens || 0}, out ${u.output_tokens || 0}, searches ${u.server_tool_use?.web_search_requests || 0}); run total $${spent.toFixed(2)}`);
    if (msg.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: msg.content }); continue; }
    if (msg.stop_reason === 'refusal') throw new Error(`${role}: request declined`);
    if (msg.stop_reason === 'max_tokens') throw new Error(`${role}: output hit max_tokens`);
    // with web search the answer arrives in many text blocks (one per citation): glue them back as written
    return text.join('');
  }
  throw new Error(`${role}: did not finish after 4 rounds`);
}

/** The last <<<NAME>>> ... <<<next>>> section of a reply. */
function section(raw, name) {
  const all = [...raw.matchAll(new RegExp('<<<' + name + '>>>([\\s\\S]*?)(?=<<<[A-Z_]+>>>)', 'g'))];
  return all.length ? all[all.length - 1][1].trim() : null;
}
function json(raw, role) {
  const s = section(raw, 'JSON');
  if (!s) throw new Error(`${role}: no <<<JSON>>> section in the reply`);
  try { return JSON.parse(s.replace(/^```(?:json)?\s*|\s*```$/g, '')); }
  catch (e) { throw new Error(`${role}: bad JSON (${e.message})`); }
}

const plain = html => html.replace(/<li>/g, '\n- ').replace(/<\/(p|h2|h3|li|ul|ol|blockquote)>/g, '\n')
  .replace(/<h2>/g, '\n## ').replace(/<h3>/g, '\n### ').replace(/<a href="([^"]+)">([\s\S]*?)<\/a>/g, '$2 ($1)')
  .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/\n{3,}/g, '\n\n').trim();
const words = html => html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;

// ---- prompts ------------------------------------------------------------------

const HOUSE = `You work for ReproLegal, a team that gives legal support to intended parents in international surrogacy programmes. Our journal publishes analyses that families use to make real decisions, so accuracy matters more than speed and an honest "not yet known" beats a confident guess.`;

const WATCH_SYSTEM = `${HOUSE}

You are the watcher. You get a published article, the topic it tracks and the date it was last checked. Search the web (in English and in the country's own language) for anything that happened after that date and that would make the article inaccurate or incomplete.

Material: a change in the legislative status (registered, scheduled, debated, voted, passed, signed, published, withdrawn, archived, failed), new or amended official text, dates of entry into force, transitional provisions, sanctions, official decisions of the government, parliament, courts or regulators, and a credible official timetable.
Not material: commentary or opinion that repeats what the article already says, rumours, unattributed claims, and news from before the last check that the article already covers.

Prefer official sources and established news outlets. If you cannot confirm something from at least one credible source, it is not material. Be brief.

End your reply with exactly:
<<<JSON>>>
{"material_change": true|false, "summary": "one paragraph", "findings": [{"what": "...", "date": "YYYY-MM-DD", "url": "https://..."}]}
<<<END>>>`;

const RESEARCH_SYSTEM = `${HOUSE}

You are the deep researcher. A watcher has flagged possible news on a topic one of our articles covers. Research it thoroughly:
- Find primary sources where they exist (parliament and gazette sites, court decisions, ministry statements) and fetch them. Otherwise confirm each fact in at least two independent reliable outlets.
- Search in English and in the country's own language.
- Establish exact dates, names of bodies and procedures, bill numbers, vote counts and what the change means legally (status, entry into force, transition, who is affected).
- Compare with the article: quote each statement that is now outdated, incomplete or wrong, and give the corrected facts.
- Separate what is confirmed from what is reported but unconfirmed, and from what is still unknown. Never fill a gap with a guess.

Write a research brief in English with these parts: 1. Confirmed changes (fact, date, sources with URLs). 2. Statements in the article to correct (quote → correction → source). 3. Reported but unconfirmed (leave out of the article, or mention only as unconfirmed). 4. Still unknown. 5. Sources.

Put the brief between <<<BRIEF>>> and <<<JSON>>>, then end with exactly:
<<<JSON>>>
{"confirmed": true|false, "headline": "one sentence: what changed"}
<<<END>>>
"confirmed" is true only if at least one material change is confirmed by credible sources.`;

const EDITOR_SYSTEM = `${HOUSE}

You are the editor. You update one language version of a published article. The article exists in several languages; each version is written for its own readers and may have sections the others do not (for example on the law of the readers' home country) and its own sources. Use only facts from the research brief, and from the legal critic's notes if there are any.

Rules:
- Edit this version in its own language, by hand, as its author would; do not translate it from another language. Every version must state the same facts about what changed.
- Change as little as needed. Keep the structure, the headings, the author's voice, the sections written for this version's readers and everything that is still true.
- Correct every outdated statement the brief lists. Where a fact was re-checked, move "as of <date>" phrases to today's date.
- Change scenarios, probabilities and practical advice only where the new facts require it, and stay cautious. Never present an unconfirmed report as fact.
- New sources go at the end of the numbered sources list, as <li><a href="https://...">Outlet, what, date</a></li>. Keep the existing sources unless one is now wrong.
- The update history: if the body has one (a heading such as "Update history", "Історія оновлень", "Änderungsprotokoll", "Historique des mises à jour", "Historial de cambios", "Registro delle modifiche"), add today's entry at the top of its list. If not, add one at the very end of the body: <h2>…</h2><ul>…</ul>, heading in this version's language. The entry: <li><strong>D Month YYYY.</strong> What changed, in one or two sentences.</li>, the date written the way this language writes it.
- HTML: only <p> <h2> <h3> <ul> <ol> <li> <blockquote> <strong> <em> <a href="..."> <table> <tr> <th> <td>, every tag closed, no inline styles, no <div>. No attributes other than href on links and an id on a heading that already has one; keep those ids unchanged, other parts of the page link to them. Internal links stay as they are. Do not add the "Further reading" list or the closing disclaimer; the template adds them.
- Title, description and lede: keep them unless they are now wrong. The description stays under 160 characters.

Return exactly this format, nothing before or after:
<<<TITLE>>>
...
<<<DESCRIPTION>>>
...
<<<LEDE>>>
...
<<<BODY>>>
...
<<<CHANGE>>>
one paragraph in English for our team: what you changed and why
<<<END>>>`;

const CRITIC_SYSTEM = `${HOUSE}

You are the legal critic: a senior lawyer who signs off an update before it goes live. You get the article before and after the update, in every language version that is published, and the research brief the editor worked from. Do not trust the brief: verify it.

Check:
1. Every new or changed factual claim, independently, on the web (search and fetch the sources): dates, bill numbers, votes, names of bodies, legal status, entry into force, transition rules.
2. Legal accuracy: procedures and their legal effect are described correctly; no confusion between an announcement, a bill, an adopted law and a law in force.
3. Certainty: nothing stated more firmly than the sources allow; unconfirmed reports are marked as such.
4. Advice: practical guidance is consistent with the new facts and cautious, and does not promise outcomes.
5. Every language version states the same facts about what changed, and none contradicts itself. Sections written only for one version's readers (for example on their home country's law) are fine, and must stay accurate.
6. Sources support what they are cited for; no defamatory or unfair statements about named people or firms.
7. Nothing true and important from the old version was lost.

Blocking means: a factual or legal error, an unsupported claim, a misleading level of certainty, unsafe advice, or a contradiction between the languages. Style alone is never blocking.

End your reply with exactly:
<<<JSON>>>
{"approve": true|false, "blocking": ["..."], "minor": ["..."], "verified": ["claim → source URL"]}
<<<END>>>
Approve only if "blocking" is empty.`;

// ---- checks on the editor's HTML ----------------------------------------------

const ALLOWED = ['p', 'h2', 'h3', 'ul', 'ol', 'li', 'blockquote', 'strong', 'em', 'a', 'table', 'tr', 'th', 'td'];
async function problems(html, l, oldHtml) {
  const out = [];
  for (const m of html.matchAll(/<\/?([a-z0-9]+)([^>]*)>/gi)) {
    const tag = m[1].toLowerCase();
    if (!ALLOWED.includes(tag)) out.push(`tag <${tag}> is not allowed`);
    else if (m[2].trim() && !(tag === 'a' && /^\s*href="[^"]+"\s*$/.test(m[2]))
             && !(/^h[23]$/.test(tag) && /^\s*id="[a-z0-9-]+"\s*$/.test(m[2]))) out.push(`attributes on <${tag}>: ${m[2].trim()}`);
  }
  for (const tag of ALLOWED) {
    const o = (html.match(new RegExp('<' + tag + '[\\s>]', 'g')) || []).length;
    const c = (html.match(new RegExp('</' + tag + '>', 'g')) || []).length;
    if (o !== c) out.push(`<${tag}>: ${o} opened, ${c} closed`);
  }
  for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
    if (/^https:\/\//.test(href) || /^http:\/\//.test(href)) continue;
    if (href.startsWith('#')) {                              // a heading on the same page
      if (!html.includes(`id="${href.slice(1)}"`)) out.push(`link ${href} points at no heading`);
      continue;
    }
    if (!href.startsWith('/')) { out.push(`odd link ${href}`); continue; }
    const p = href.split('#')[0].replace(/\/$/, '');
    if (!p) continue;                                        // "/#contact", "/ua/#contact"
    if (l.dir && !p.startsWith('/' + l.dir + '/') && p !== '/' + l.dir) out.push(`link ${href} is not in /${l.dir}/`);
    if (!l.dir && /^\/(ua|de|fr|es|it)(\/|$)/.test(p)) out.push(`link ${href} points into another language`);
    const file = path.join(ROOT, p.slice(1) + '.html');
    const index = path.join(ROOT, p.slice(1), 'index.html');
    if (!(await fs.access(file).then(() => true, () => false)) && !(await fs.access(index).then(() => true, () => false)))
      out.push(`link ${href} points at no page`);
  }
  const cyr = (html.match(/[а-яіїєґ]/gi) || []).length / Math.max(1, html.replace(/<[^>]+>/g, '').length);
  if (l.code !== 'uk' && cyr > 0.01) out.push(`the ${l.name} body contains Cyrillic text`);
  // a dropped id leaves the page's own links to that heading dangling
  for (const [, id] of (oldHtml || '').matchAll(/<h[23] id="([^"]+)"/g))
    if (!html.includes(`id="${id}"`)) out.push(`the heading id "${id}" was dropped`);
  if (l.code === 'uk' && cyr < 0.3) out.push('the Ukrainian body is not in Ukrainian');
  if (words(html) < 0.7 * words(oldHtml)) out.push(`body shrank from ${words(oldHtml)} to ${words(html)} words`);
  return out;
}

// ---- files --------------------------------------------------------------------

async function exists(p) { return fs.access(p).then(() => true, () => false); }

/** Moves "Last checked" to today in every language the article exists in. */
async function touchChecked(slug) {
  let n = 0;
  for (const l of LANGS) {
    const f = inDir(l, `blog/${slug}.html`);
    if (!(await exists(f))) continue;
    let s = await fs.readFile(f, 'utf8');
    if (!s.includes('name="tracked-checked"')) { console.log(`    ! ${l.dir || 'en'}: no tracking box yet, skipped`); continue; }
    s = s.replace(/(<meta name="tracked-checked" content=")[^"]*(")/, `$1${TODAY}$2`)
         .replace(/(<span class="checked">)[^<]*(<\/span>)/g, `$1${humanDate(TODAY, l.code)}$2`);
    await fs.writeFile(f, s);
    n++;
  }
  return n;
}

async function writeArticle({ l, slug, src, title, description, lede, body, category, minutes }) {
  const html = await articleHtml({
    code: l.code, slug, iso: src.iso, category,
    readMinutes: minutes,
    title: esc(title.replace(/\s+/g, ' ')), description: esc(description.replace(/\s+/g, ' ')), lede,
    bodyHtml: await localiseLinks(body, l), ch: await chrome(l),
    ogImage: /\/img\/og\.png$/.test(src.ogImage || '') ? null : src.ogImage,   // the default card stays the default
    modified: NOW, checked: TODAY,
  });
  await fs.writeFile(inDir(l, `blog/${slug}.html`), html);
}

// ---- what earlier runs have already paid for -----------------------------------

let state = {};
const daysSince = iso => (Date.parse(TODAY) - Date.parse(iso)) / 864e5;
async function loadState() {
  const f = path.join(ROOT, STATE_FILE);
  if (await exists(f)) state = JSON.parse(await fs.readFile(f, 'utf8'));
  for (const [slug, s] of Object.entries(state))
    if (daysSince(s.date) >= (s.hold ? HOLD_DAYS : FRESH_DAYS)) delete state[slug];
}
/** Saves one article's progress at once, so a run that breaks off later loses nothing. null: done with it. */
async function remember(slug, value) {
  if (value) state[slug] = value; else delete state[slug];
  await fs.writeFile(path.join(ROOT, STATE_FILE), JSON.stringify(state, null, 2) + '\n');
}
let slotUsed = false;                // one article per run goes past the watcher

// ---- one article --------------------------------------------------------------

async function updateOne(cfg, report) {
  const { slug } = cfg;
  const en = lang('en');
  const enFile = inDir(en, `blog/${slug}.html`);
  if (!(await exists(enFile))) throw new Error('no English article');
  const E = readArticle(await fs.readFile(enFile, 'utf8'));
  // the versions the editor edits: English and the Ukrainian original, or every language of a localized article
  const versions = [];
  for (const l of LANGS.filter(l => cfg.localized || l.code === 'en' || l.code === 'uk')) {
    const f = inDir(l, `blog/${slug}.html`);
    if (await exists(f)) versions.push({ l, src: l.code === 'en' ? E : readArticle(await fs.readFile(f, 'utf8'), await strings(l.code)) });
  }
  const since = E.checked || E.modified?.slice(0, 10) || E.iso.slice(0, 10);
  console.log(`\n${slug}\n  last checked ${since}`);

  const subject = `Today is ${TODAY}.\n\nTopic: ${cfg.topic}\n\nWhat to watch:\n${cfg.watch.map(w => '- ' + w).join('\n')}\n\nGood places to look: ${cfg.sources.join('; ')}`;

  if (DRY) {
    report.push(`### ${slug}\nDry run: no search; "Last checked" moved to ${TODAY}.`);
    await touchChecked(slug);
    return { updated: false };
  }

  let saved = FORCE ? null : state[slug];
  if (saved?.hold) {
    report.push(`### ${slug}\nOn hold since ${saved.date}: ${saved.hold}. Checked again after ${HOLD_DAYS} days, or sooner by running the workflow with this slug and "force".`);
    return { updated: false };
  }

  // 1. watcher
  let watch = saved?.watch || { material_change: true, summary: '(forced: watcher skipped)', findings: [] };
  if (!FORCE && !saved) {
    watch = json(await ask({
      role: 'watcher', agent: 'watcher', system: WATCH_SYSTEM, effort: 'medium', maxTokens: 16000, tools: [WEB_SEARCH(5)],
      user: `${subject}\n\nLast checked: ${since}. Look for anything after that date.\n\nThe article as published:\n\n# ${E.title}\n\n${plain(E.body)}`,
    }), 'watcher');
    if (!watch.material_change) {
      const n = await touchChecked(slug);
      report.push(`### ${slug}\nNo material change since ${since}. "Last checked" moved to ${TODAY} in ${n} language(s).\n\n${watch.summary || ''}`);
      return { updated: false };
    }
  }
  console.log(`  watcher${saved ? ` (saved ${saved.date})` : ''}: ${watch.summary}`);
  if (!saved) { saved = { date: TODAY, watch, attempts: 0 }; await remember(slug, saved); }
  if (slotUsed) {
    report.push(`### ${slug}\nPossible news, queued for the next run (one article is researched per run).\n\n${watch.summary}`);
    return { updated: false };
  }
  slotUsed = true;
  if (saved.attempts >= MAX_ATTEMPTS) {
    await remember(slug, { date: TODAY, hold: `the update did not finish in ${MAX_ATTEMPTS} runs` });
    report.push(`### ${slug}: NEEDS REVIEW, NOT PUBLISHED\nThe update did not finish in ${MAX_ATTEMPTS} runs, so it is on hold for ${HOLD_DAYS} days.\n\n${watch.summary}`);
    return { updated: false, review: true };
  }
  saved.attempts++;
  await remember(slug, saved);

  // 2. deep research, unless an earlier run has already paid for it
  if (!saved.research) {
    const researchRaw = await ask({
      role: 'researcher', agent: 'researcher', system: RESEARCH_SYSTEM, effort: 'medium', tools: [WEB_SEARCH(8), WEB_FETCH(5)],
      user: `${subject}\n\nYou have at most 8 searches and 5 page fetches: spend them on the primary sources first.\n\nThe watcher reports:\n${watch.summary}\n${(watch.findings || []).map(f => `- ${f.date}: ${f.what} (${f.url})`).join('\n')}\n\nThe article as published (last checked ${since}):\n\n# ${E.title}\n\n${plain(E.body)}`,
    });
    saved.research = { ...json(researchRaw, 'researcher'), brief: section(researchRaw, 'BRIEF') || researchRaw };
    await remember(slug, saved);
  }
  const { brief, ...research } = saved.research;
  if (!research.confirmed) {
    const n = await touchChecked(slug);
    await remember(slug, null);
    report.push(`### ${slug}\nThe watcher flagged news, but deep research could not confirm a material change. Nothing published; "Last checked" moved to ${TODAY} in ${n} language(s).\n\n**Watcher:** ${watch.summary}\n\n<details><summary>Research brief</summary>\n\n${brief}\n\n</details>`);
    return { updated: false };
  }
  console.log(`  research: ${research.headline}`);

  // 3–4. editor, then legal critic; one more round with the critic's objections
  const show = (v, a) => `=== ${v.l.name.toUpperCase()} (${v.l.code}) ===\nTITLE: ${a.title}\nDESCRIPTION: ${a.description}\nLEDE: ${a.lede}\nBODY:\n${a.body}`;
  const others = v => versions.filter(w => w !== v).map(w => w.l.name).join(', ');
  const before = versions.map(v => show(v, v.src)).join('\n\n');
  let drafts, verdict, notes = saved.notes || '';   // the critic's objections, if an earlier run stopped after them
  for (let round = 1; round <= 2; round++) {
    // one editor per language version, side by side
    drafts = await Promise.all(versions.map(async v => {
      const raw = await ask({
        role: `editor ${v.l.code} (round ${round})`, agent: 'editor', system: EDITOR_SYSTEM, effort: 'medium',
        user: `Today is ${TODAY}. You edit the ${v.l.name} version.${versions.length > 1 ? ` The same update is being made to the ${others(v)} version(s).` : ''}\n\nRESEARCH BRIEF\n${brief}\n\n${notes}THE ${v.l.name.toUpperCase()} VERSION NOW\nTITLE: ${v.src.title}\nDESCRIPTION: ${v.src.description}\nLEDE: ${v.src.lede}\nBODY:\n${v.src.body}`,
      });
      return { v, title: section(raw, 'TITLE'), description: section(raw, 'DESCRIPTION'), lede: section(raw, 'LEDE'),
               body: section(raw, 'BODY'), change: section(raw, 'CHANGE') || '' };
    }));
    const bad = [];
    for (const d of drafts) {
      if (!d.title || !d.description || !d.body) bad.push(`${d.v.l.name}: a section is missing`);
      else bad.push(...(await problems(d.body, d.v.l, d.v.src.body)).map(p => `${d.v.l.name}: ${p}`));
    }
    if (bad.length) {
      verdict = { approve: false, blocking: bad, minor: [] };
      console.log(`  editor's HTML failed the checks: ${bad.join('; ')}`);
    } else {
      const after = drafts.map(d => show(d.v, d)).join('\n\n');
      const changes = drafts.map(d => `${d.v.l.name}: ${d.change}`).join('\n');
      verdict = json(await ask({
        role: `legal critic (round ${round})`, agent: 'critic', system: CRITIC_SYSTEM, effort: 'medium', tools: [WEB_SEARCH(6), WEB_FETCH(4)],
        user: `Today is ${TODAY}.\n\nRESEARCH BRIEF THE EDITORS USED\n${brief}\n\nEDITORS' NOTES\n${changes}\n\n=== BEFORE ===\n${before}\n\n=== AFTER ===\n${after}`,
      }), 'legal critic');
      console.log(`  critic: ${verdict.approve ? 'approved' : 'rejected'} (${(verdict.blocking || []).length} blocking, ${(verdict.minor || []).length} minor)`);
    }
    if (verdict.approve && !(verdict.blocking || []).length) break;
    notes = `THE LEGAL CRITIC REJECTED THE PREVIOUS DRAFT. Fix every blocking point that concerns your version or all versions; use only facts the critic or the brief confirm:\n${(verdict.blocking || []).map(b => '- ' + b).join('\n')}\n\n`;
    if (round === 1) { saved.notes = notes; await remember(slug, saved); }
  }

  const list = (title, xs) => xs && xs.length ? `**${title}**\n${xs.map(x => '- ' + x).join('\n')}\n\n` : '';
  const details = `**What changed:** ${research.headline}\n\n**Editor:** ${drafts.map(d => `${d.v.l.code}: ${d.change}`).join(' ')}\n\n`
    + list('Blocking', verdict.blocking) + list('Minor (not blocking)', verdict.minor) + list('Verified by the critic', verdict.verified)
    + `<details><summary>Research brief</summary>\n\n${brief}\n\n</details>`;

  if (!verdict.approve || (verdict.blocking || []).length) {
    report.push(`### ${slug}: NEEDS REVIEW, NOT PUBLISHED\nThe legal critic did not approve the update after two rounds. The article is unchanged and on hold for ${HOLD_DAYS} days.\n\n${details}`);
    await remember(slug, { date: TODAY, hold: 'the legal critic did not approve the update' });
    return { updated: false, review: true };
  }

  // 5. publish every edited version; for an ordinary article the workflow then re-translates the rest
  for (const d of drafts) {
    const minutes = Math.max(3, Math.round(words(d.body) / 200));
    await writeArticle({ l: d.v.l, slug, src: d.v.src, category: E.category, minutes,
                         title: d.title, description: d.description, lede: d.lede, body: d.body });
  }
  await remember(slug, null);
  report.push(`### ${slug}: UPDATED (${drafts.map(d => d.v.l.code).join(', ')})\n${details}`);
  return { updated: true, translate: !cfg.localized };
}

// ---- run ----------------------------------------------------------------------

const run = async () => {
  const cfg = JSON.parse(await fs.readFile(path.join(ROOT, 'content/tracked-articles.json'), 'utf8'));
  const report = [`## Tracked articles, ${TODAY}${DRY ? ' (dry run)' : ''}`];
  const updated = [], translate = [];
  let review = false, failed = 0, credit = false;
  await loadState();
  // work already begun goes first, then whatever was checked longest ago
  const rank = async a => {
    const f = path.join(ROOT, 'blog', `${a.slug}.html`);
    const checked = await exists(f) ? readArticle(await fs.readFile(f, 'utf8')).checked || '' : '';
    const s = state[a.slug];
    return (s?.research ? '0' : s?.watch ? '1' : '2') + checked;
  };
  const queue = await Promise.all(cfg.articles.map(async a => ({ a, key: await rank(a) })));
  queue.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  for (const { a } of queue) {
    if (ONLY && a.slug !== ONLY) continue;
    try {
      const r = await updateOne(a, report);
      if (r.updated) updated.push(a.slug);
      if (r.updated && r.translate) translate.push(a.slug);
      if (r.review) review = true;
    } catch (e) {
      if (e instanceof BudgetError || e instanceof CreditError) {
        credit = e instanceof CreditError;
        // an empty balance is not the article's fault: do not count it as an attempt
        if (credit && state[a.slug]?.attempts) await remember(a.slug, { ...state[a.slug], attempts: state[a.slug].attempts - 1 });
        console.error(`  stopped at ${a.slug}: ${e.message}`);
        report.push(`### Stopped at ${a.slug}\n${e.message}. What was finished is saved; the next run carries on from there.`);
        break;
      }
      failed++;
      console.error(`  ✗ ${a.slug}: ${e.message}`);
      report.push(`### ${a.slug}: ERROR\n${e.message}\n\nNothing was changed; the next run tries again.`);
    }
  }
  report.push(`Spent in this run: about $${spent.toFixed(2)} (limit $${BUDGET}).`);
  const md = report.join('\n\n') + '\n';
  await fs.mkdir(path.join(ROOT, '.update'), { recursive: true });
  await fs.writeFile(path.join(ROOT, '.update/report.md'), md);
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, md);
  if (process.env.GITHUB_OUTPUT)
    await fs.appendFile(process.env.GITHUB_OUTPUT, `updated=${updated.join(' ')}\ntranslate=${translate.join(' ')}\nreview=${review || failed ? 'true' : 'false'}\ncredit=${credit ? 'empty' : 'ok'}\n`);
  console.log(`\n${updated.length} updated${review ? ', some need review' : ''}${failed ? `, ${failed} failed` : ''}, about $${spent.toFixed(2)} spent`);
};

run().catch(e => { console.error(e); process.exit(1); });
