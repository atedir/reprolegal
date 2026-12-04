#!/usr/bin/env node
/**
 * Keeps the articles listed in content/tracked-articles.json up to date. Run every
 * three days by .github/workflows/update-tracked.yml. For each article:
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
 * The other four languages are then re-translated from the new English text by
 * translate-posts.mjs (the workflow does that, with --langs=de,fr,es,it).
 *
 *   node scripts/update-tracked.mjs                     every tracked article
 *   node scripts/update-tracked.mjs --slug=<slug>       one article
 *   node scripts/update-tracked.mjs --force             skip the watcher, research anyway (for testing)
 *   UPDATE_DRY=1 node scripts/update-tracked.mjs        no API calls: only moves the "Last checked" dates
 * Requires: ANTHROPIC_API_KEY (unless UPDATE_DRY), and `npm install @anthropic-ai/sdk`.
 * Writes .update/report.md and, on GitHub, the outputs `updated` (slugs) and `review` (true/false).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT, LANGS, lang, inDir, strings, chrome, articleHtml, readArticle, localiseLinks, esc, humanDate } from './lib/article.mjs';

const MODEL = 'claude-opus-5-5';
const DRY = !!process.env.UPDATE_DRY;
const FORCE = process.argv.includes('--force');
const ONLY = (process.argv.find(a => a.startsWith('--slug=')) || '').slice(7);
const TODAY = new Date().toISOString().slice(0, 10);
const NOW = new Date().toISOString();

const WEB_SEARCH = n => ({ type: 'web_search_20260209', name: 'web_search', max_uses: n });
const WEB_FETCH = n => ({ type: 'web_fetch_20260209', name: 'web_fetch', max_uses: n });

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
async function ask({ role, system, user, tools = [], effort = 'high', maxTokens = 64000 }) {
  const c = await api();
  const messages = [{ role: 'user', content: user }];
  const text = [];
  for (let resume = 0; resume < 8; resume++) {
    const msg = await c.beta.messages.stream({
      model: MODEL,
      max_tokens: maxTokens,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',           // if a safety classifier declines, the API retries on a fallback model
      thinking: { type: 'adaptive' },
      output_config: { effort },
      system,
      tools,
      messages,
    }).finalMessage();
    text.push(...msg.content.filter(b => b.type === 'text').map(b => b.text));
    const searches = msg.content.filter(b => b.type === 'server_tool_use').length;
    console.log(`    ${role}: ${msg.stop_reason}, ${msg.usage.output_tokens} tokens out${searches ? `, ${searches} web calls` : ''}`);
    if (msg.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: msg.content }); continue; }
    if (msg.stop_reason === 'refusal') throw new Error(`${role}: request declined`);
    if (msg.stop_reason === 'max_tokens') throw new Error(`${role}: output hit max_tokens`);
    // with web search the answer arrives in many text blocks (one per citation): glue them back as written
    return text.join('');
  }
  throw new Error(`${role}: did not finish after 8 resumes`);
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

You are the editor. You update a published article in two versions: English, and the Ukrainian original written by our lawyer. Use only facts from the research brief, and from the legal critic's notes if there are any.

Rules:
- Change as little as needed. Keep the structure, the headings, the author's voice and everything that is still true. Edit the Ukrainian original by hand, as its author would; do not re-translate it from English. Both versions must state the same facts.
- Correct every outdated statement the brief lists. Where a fact was re-checked, move "as of <date>" phrases to today's date.
- Change scenarios, probabilities and practical advice only where the new facts require it, and stay cautious. Never present an unconfirmed report as fact.
- New sources go at the end of the numbered sources list, as <li><a href="https://...">Outlet, what, date</a></li>. Keep the existing sources unless one is now wrong.
- The very end of the body is the update history: if it is not there yet, add <h2>Update history</h2><ul>…</ul> after the sources (Ukrainian: <h2>Історія оновлень</h2>). Add today's entry at the top of the list: <li><strong>D Month YYYY.</strong> What changed, in one or two sentences.</li> (Ukrainian date: "D місяця YYYY").
- HTML: only <p> <h2> <h3> <ul> <ol> <li> <blockquote> <strong> <em> <a href="..."> <table> <tr> <th> <td>, every tag closed, no attributes other than href, no inline styles, no <div>. Internal links stay as they are (English /..., Ukrainian /ua/...). Do not add the "Further reading" list or the closing disclaimer; the template adds them.
- Title, description and lede: keep them unless they are now wrong. The description stays under 160 characters.

Return exactly this format, nothing before or after:
<<<EN_TITLE>>>
...
<<<EN_DESCRIPTION>>>
...
<<<EN_LEDE>>>
...
<<<EN_BODY>>>
...
<<<UK_TITLE>>>
...
<<<UK_DESCRIPTION>>>
...
<<<UK_LEDE>>>
...
<<<UK_BODY>>>
...
<<<CHANGE>>>
one paragraph in English for our team: what you changed and why
<<<END>>>`;

const CRITIC_SYSTEM = `${HOUSE}

You are the legal critic: a senior lawyer who signs off an update before it goes live. You get the article before and after the update, in English and in the Ukrainian original, and the research brief the editor worked from. Do not trust the brief: verify it.

Check:
1. Every new or changed factual claim, independently, on the web (search and fetch the sources): dates, bill numbers, votes, names of bodies, legal status, entry into force, transition rules.
2. Legal accuracy: procedures and their legal effect are described correctly; no confusion between an announcement, a bill, an adopted law and a law in force.
3. Certainty: nothing stated more firmly than the sources allow; unconfirmed reports are marked as such.
4. Advice: practical guidance is consistent with the new facts and cautious, and does not promise outcomes.
5. The Ukrainian version states the same facts as the English one, and neither contradicts itself.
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
    else if (m[2].trim() && !(tag === 'a' && /^\s*href="[^"]+"\s*$/.test(m[2]))) out.push(`attributes on <${tag}>: ${m[2].trim()}`);
  }
  for (const tag of ALLOWED) {
    const o = (html.match(new RegExp('<' + tag + '[\\s>]', 'g')) || []).length;
    const c = (html.match(new RegExp('</' + tag + '>', 'g')) || []).length;
    if (o !== c) out.push(`<${tag}>: ${o} opened, ${c} closed`);
  }
  for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
    if (/^https:\/\//.test(href) || /^http:\/\//.test(href)) continue;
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
  if (l.code === 'en' && cyr > 0.01) out.push('the English body contains Cyrillic text');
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
         .replace(/(<span class="checked">)[^<]*(<\/span>)/, `$1${humanDate(TODAY, l.code)}$2`);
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

// ---- one article --------------------------------------------------------------

async function updateOne(cfg, report) {
  const { slug } = cfg;
  const en = lang('en'), uk = lang('uk');
  const enFile = inDir(en, `blog/${slug}.html`), ukFile = inDir(uk, `blog/${slug}.html`);
  if (!(await exists(enFile))) throw new Error('no English article');
  const E = readArticle(await fs.readFile(enFile, 'utf8'));
  const hasUk = await exists(ukFile);
  const U = hasUk ? readArticle(await fs.readFile(ukFile, 'utf8'), await strings('uk')) : null;
  const since = E.checked || E.modified?.slice(0, 10) || E.iso.slice(0, 10);
  console.log(`\n${slug}\n  last checked ${since}`);

  const subject = `Today is ${TODAY}.\n\nTopic: ${cfg.topic}\n\nWhat to watch:\n${cfg.watch.map(w => '- ' + w).join('\n')}\n\nGood places to look: ${cfg.sources.join('; ')}`;

  if (DRY) {
    report.push(`### ${slug}\nDry run: no search; "Last checked" moved to ${TODAY}.`);
    await touchChecked(slug);
    return { updated: false };
  }

  // 1. watcher
  let watch = { material_change: true, summary: '(forced: watcher skipped)', findings: [] };
  if (!FORCE) {
    watch = json(await ask({
      role: 'watcher', system: WATCH_SYSTEM, effort: 'medium', maxTokens: 16000, tools: [WEB_SEARCH(10)],
      user: `${subject}\n\nLast checked: ${since}. Look for anything after that date.\n\nThe article as published:\n\n# ${E.title}\n\n${plain(E.body)}`,
    }), 'watcher');
  }
  if (!watch.material_change) {
    const n = await touchChecked(slug);
    report.push(`### ${slug}\nNo material change since ${since}. "Last checked" moved to ${TODAY} in ${n} language(s).\n\n${watch.summary || ''}`);
    return { updated: false };
  }
  console.log(`  watcher: ${watch.summary}`);

  // 2. deep research
  const researchRaw = await ask({
    role: 'researcher', system: RESEARCH_SYSTEM, effort: 'high', tools: [WEB_SEARCH(25), WEB_FETCH(15)],
    user: `${subject}\n\nThe watcher reports:\n${watch.summary}\n${(watch.findings || []).map(f => `- ${f.date}: ${f.what} (${f.url})`).join('\n')}\n\nThe article as published (last checked ${since}):\n\n# ${E.title}\n\n${plain(E.body)}`,
  });
  const brief = section(researchRaw, 'BRIEF') || researchRaw;
  const research = json(researchRaw, 'researcher');
  if (!research.confirmed) {
    const n = await touchChecked(slug);
    report.push(`### ${slug}\nThe watcher flagged news, but deep research could not confirm a material change. Nothing published; "Last checked" moved to ${TODAY} in ${n} language(s).\n\n**Watcher:** ${watch.summary}\n\n<details><summary>Research brief</summary>\n\n${brief}\n\n</details>`);
    return { updated: false };
  }
  console.log(`  research: ${research.headline}`);

  // 3–4. editor, then legal critic; one more round with the critic's objections
  const before = `ENGLISH TITLE: ${E.title}\nENGLISH DESCRIPTION: ${E.description}\nENGLISH LEDE: ${E.lede}\nENGLISH BODY:\n${E.body}\n\n`
    + (U ? `UKRAINIAN TITLE: ${U.title}\nUKRAINIAN DESCRIPTION: ${U.description}\nUKRAINIAN LEDE: ${U.lede}\nUKRAINIAN BODY:\n${U.body}` : '(no Ukrainian version: leave the UK_ sections empty)');
  let draft, verdict, notes = '';
  for (let round = 1; round <= 2; round++) {
    const raw = await ask({
      role: `editor (round ${round})`, system: EDITOR_SYSTEM, effort: 'high',
      user: `Today is ${TODAY}.\n\nRESEARCH BRIEF\n${brief}\n\n${notes}THE ARTICLE NOW\n${before}`,
    });
    draft = {
      en: { title: section(raw, 'EN_TITLE'), description: section(raw, 'EN_DESCRIPTION'), lede: section(raw, 'EN_LEDE'), body: section(raw, 'EN_BODY') },
      uk: { title: section(raw, 'UK_TITLE'), description: section(raw, 'UK_DESCRIPTION'), lede: section(raw, 'UK_LEDE'), body: section(raw, 'UK_BODY') },
      change: section(raw, 'CHANGE') || '',
    };
    const bad = [];
    if (!draft.en.title || !draft.en.description || !draft.en.body) bad.push('English: a section is missing');
    else bad.push(...(await problems(draft.en.body, en, E.body)).map(p => 'English: ' + p));
    if (U) {
      if (!draft.uk.title || !draft.uk.description || !draft.uk.body) bad.push('Ukrainian: a section is missing');
      else bad.push(...(await problems(draft.uk.body, uk, U.body)).map(p => 'Ukrainian: ' + p));
    }
    if (bad.length) {
      verdict = { approve: false, blocking: bad, minor: [] };
      console.log(`  editor's HTML failed the checks: ${bad.join('; ')}`);
    } else {
      const after = `ENGLISH TITLE: ${draft.en.title}\nENGLISH DESCRIPTION: ${draft.en.description}\nENGLISH LEDE: ${draft.en.lede}\nENGLISH BODY:\n${draft.en.body}\n\n`
        + (U ? `UKRAINIAN TITLE: ${draft.uk.title}\nUKRAINIAN DESCRIPTION: ${draft.uk.description}\nUKRAINIAN LEDE: ${draft.uk.lede}\nUKRAINIAN BODY:\n${draft.uk.body}` : '');
      verdict = json(await ask({
        role: `legal critic (round ${round})`, system: CRITIC_SYSTEM, effort: 'high', tools: [WEB_SEARCH(15), WEB_FETCH(10)],
        user: `Today is ${TODAY}.\n\nRESEARCH BRIEF THE EDITOR USED\n${brief}\n\nEDITOR'S NOTE\n${draft.change}\n\n=== BEFORE ===\n${before}\n\n=== AFTER ===\n${after}`,
      }), 'legal critic');
      console.log(`  critic: ${verdict.approve ? 'approved' : 'rejected'} (${(verdict.blocking || []).length} blocking, ${(verdict.minor || []).length} minor)`);
    }
    if (verdict.approve && !(verdict.blocking || []).length) break;
    notes = `THE LEGAL CRITIC REJECTED YOUR PREVIOUS DRAFT. Fix every blocking point; use only facts the critic or the brief confirm:\n${(verdict.blocking || []).map(b => '- ' + b).join('\n')}\n\n`;
  }

  const list = (title, xs) => xs && xs.length ? `**${title}**\n${xs.map(x => '- ' + x).join('\n')}\n\n` : '';
  const details = `**What changed:** ${research.headline}\n\n**Editor:** ${draft.change}\n\n`
    + list('Blocking', verdict.blocking) + list('Minor (not blocking)', verdict.minor) + list('Verified by the critic', verdict.verified)
    + `<details><summary>Research brief</summary>\n\n${brief}\n\n</details>`;

  if (!verdict.approve || (verdict.blocking || []).length) {
    report.push(`### ${slug}: NEEDS REVIEW, NOT PUBLISHED\nThe legal critic did not approve the update after two rounds. The article is unchanged.\n\n${details}`);
    return { updated: false, review: true };
  }

  // 5. publish: English and the Ukrainian original; the workflow re-translates the rest
  const minutes = Math.max(3, Math.round(words(draft.en.body) / 200));
  await writeArticle({ l: en, slug, src: E, category: E.category, minutes, ...draft.en });
  if (U) await writeArticle({ l: uk, slug, src: U, category: E.category, minutes, ...draft.uk });
  report.push(`### ${slug}: UPDATED\n${details}`);
  return { updated: true };
}

// ---- run ----------------------------------------------------------------------

const run = async () => {
  const cfg = JSON.parse(await fs.readFile(path.join(ROOT, 'content/tracked-articles.json'), 'utf8'));
  const report = [`## Tracked articles, ${TODAY}${DRY ? ' (dry run)' : ''}`];
  const updated = [];
  let review = false, failed = 0;
  for (const a of cfg.articles) {
    if (ONLY && a.slug !== ONLY) continue;
    try {
      const r = await updateOne(a, report);
      if (r.updated) updated.push(a.slug);
      if (r.review) review = true;
    } catch (e) {
      failed++;
      console.error(`  ✗ ${a.slug}: ${e.message}`);
      report.push(`### ${a.slug}: ERROR\n${e.message}\n\nNothing was changed; the next run tries again.`);
    }
  }
  const md = report.join('\n\n') + '\n';
  await fs.mkdir(path.join(ROOT, '.update'), { recursive: true });
  await fs.writeFile(path.join(ROOT, '.update/report.md'), md);
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, md);
  if (process.env.GITHUB_OUTPUT)
    await fs.appendFile(process.env.GITHUB_OUTPUT, `updated=${updated.join(' ')}\nreview=${review || failed ? 'true' : 'false'}\n`);
  console.log(`\n${updated.length} updated${review ? ', some need review' : ''}${failed ? `, ${failed} failed` : ''}`);
};

run().catch(e => { console.error(e); process.exit(1); });
