/* eslint-disable no-restricted-syntax -- the agent under test clicks a saved copy of a form, offline (every page request is aborted), never a job site */
/**
 * Times ways of filling the same Greenhouse form with the same clearly fake person:
 *   hybrid      the app's filler plus its AI fallback (Settings > Applying > AI suggestions): code answers what it can,
 *               one model call answers the questions the rules can't, then code fills everything
 *   playwright  the app's own filler: code decides each answer, finds each field by id, fills it and reads it back
 *   agent       a general browser agent: the model sees the page's fields, picks the next actions, code runs them, repeat
 *
 *   corepack pnpm exec tsx scripts/bench-fill.ts [--trials 5] [--only hybrid,hybrid-human,playwright,playwright-human,agent-batch,agent-step]
 *
 * The form is the recorded page in fixtures/apply with its stand-in widgets, served locally in headless Chromium; every
 * other page request is aborted and nothing is ever submitted. Only the agent arms use the network (the model calls).
 * Time runs from a loaded, usable form to the last action; the app's planning time is included in its arms. All arms are
 * scored by the same check of what the page shows at the end. Each trial's prompt carries a random id, so a provider's
 * response cache can't answer it.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium, type Browser, type Page } from 'playwright';
import { z } from 'zod';
import { jobs, llmCalls } from '../src/db/schema';
import { suggestContextAnswers } from '../src/apply/context';
import { contextItemsForJob, prepareApplication } from '../src/apply/service';
import { fillGreenhouseForm, optionMatches, pageIdFor } from '../src/apply/greenhouse-fill';
import { Human } from '../src/browser/human';
import { loadConfig } from '../src/config';
import { createLlmClient } from '../src/llm/create';
import { structured } from '../src/llm/structured';
import { writeProfile } from '../src/profile/service';
import type { PlannedField } from '../src/shared/apply';
import { fakeFetch, fakeProfile, json, testDb } from '../tests/helpers';

const ARMS = ['hybrid', 'hybrid-human', 'playwright', 'playwright-human', 'agent-batch', 'agent-step'] as const;
type Arm = (typeof ARMS)[number];
const argOf = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const trials = Number(argOf('--trials') ?? 5);
const arms = (argOf('--only')?.split(',') ?? [...ARMS]) as Arm[];
const MAX_CALLS = 60;

const FORM_HTML = readFileSync('fixtures/apply/greenhouse-form.html', 'utf8');
const WIDGETS = readFileSync('fixtures/apply/greenhouse-widgets.js', 'utf8');
const GH = JSON.parse(readFileSync('fixtures/apply/greenhouse-questions.json', 'utf8'));
const URL_ = 'https://job-boards.greenhouse.io/sharkninjaoperatingllc/jobs/4721682006';
const API = 'https://boards-api.greenhouse.io/v1/boards/sharkninjaoperatingllc/jobs/4721682006';
const RESUME = 'Testy McTestface Resume.pdf';

const options: Record<string, string[]> = { 'candidate-location': ['Springfield, Illinois, United States', 'Springfield, Missouri, United States'], country: ['Canada', 'United States'] };
for (const q of GH.questions) for (const f of q.fields) if (f.values?.length) options[f.name] = f.values.map((v: { label: string }) => v.label);
for (const d of GH.demographic_questions.questions) options[String(d.id)] = d.answer_options.map((a: { label: string }) => a.label);
const multi = GH.demographic_questions.questions.filter((d: { type: string }) => d.type === 'multi_value_multi_select').map((d: { id: number }) => String(d.id));

const person = fakeProfile({ contact: { email: 'testy@example.com', phone: '217-555-0100', street: '', city: 'Springfield', state: 'IL', postalCode: '', country: 'United States' } });
// Facts behind the questions the rules can't match to an option, so only the AI fallback (or an agent) answers them.
person.standardAnswers.onsite = 'yes';
person.standardAnswers.heardAbout = 'A career fair at my university';
const resumePath = path.join(mkdtempSync(path.join(os.tmpdir(), 'quipply-bench-')), 'resume.pdf');
writeFileSync(resumePath, '%PDF-1.4 fake resume');

async function openForm(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.route('**/*', (r) => (r.request().url().startsWith(URL_) ? r.fulfill({ status: 200, contentType: 'text/html', body: FORM_HTML }) : r.abort()));
  await ctx.addInitScript(`window.__gh = ${JSON.stringify({ options, multi, broken: [] })};\n${WIDGETS}`);
  const page = await ctx.newPage();
  await page.goto(URL_);
  await page.waitForFunction(() => Object.keys(document.querySelector('#application-form') ?? {}).some((k) => k.startsWith('__react')));
  return page;
}

async function plan(ai?: { calls: number; modelSeconds: number; asked: string[]; failed?: string }): Promise<PlannedField[]> {
  const db = testDb();
  writeProfile(db, person);
  const id = db.insert(jobs).values({ source: 's', sourceListingId: '1', company: 'SharkNinja', title: 'Intern', locations: [], terms: [], degrees: [], url: URL_, atsType: 'greenhouse', datePosted: 1, dateUpdated: 1, active: true }).returning().get().id;
  let view = await prepareApplication(db, id, { fetchImpl: fakeFetch({ [API]: () => json(GH) }).impl });
  if (ai) {
    const cfg = loadConfig(argOf('--model') ? { applyModel: argOf('--model') } : {});
    const items = contextItemsForJob(db, id, { openOnly: true });
    ai.asked = items.map((i) => i.ref);
    // As Finish & submit does: if the AI call fails, the form is filled without its answers.
    await suggestContextAnswers(db, { client: createLlmClient(cfg), model: cfg.applyModel }, person, items).catch((err) => (ai.failed = (err as Error).message.slice(0, 160)));
    view = await prepareApplication(db, id);
    const rows = db.select().from(llmCalls).all();
    ai.calls = rows.length;
    ai.modelSeconds = rows.reduce((t, x) => t + x.durationMs, 0) / 1000;
  }
  if (view.state !== 'planned') throw new Error(`no plan: ${JSON.stringify(view).slice(0, 200)}`);
  // This database has no resume row, so the resume is marked answered here; every arm attaches the same file.
  return view.fields.map((f) => (f.key === 'resume' ? { ...f, status: 'answered', value: RESUME } : f));
}

/** What the page shows for one field, read the same way for every arm. */
const shownOn = (page: Page, id: string) =>
  page.evaluate((fid) => {
    const el = document.getElementById(fid) as HTMLInputElement | null;
    if (!el || el.type === 'file') return [...document.querySelectorAll('.file-upload__filename')].map((e) => (e.textContent ?? '').trim());
    if (el.getAttribute('role') !== 'combobox') return [el.value];
    const box = el.closest('.select__container') ?? el.parentElement!;
    return [...box.querySelectorAll('.select__single-value, .select__multi-value__label')].map((e) => (e.textContent ?? '').trim());
  }, id);

async function score(page: Page, expected: PlannedField[]) {
  const wrong: string[] = [];
  const checks = [...expected.map((f) => ({ key: f.key, id: pageIdFor(f.key), want: ([] as string[]).concat(f.value as string | string[]), loc: f.section === 'location' })), { key: 'country', id: 'country', want: ['United States'], loc: false }];
  for (const c of checks) {
    const got = await shownOn(page, c.id);
    const ok = c.want.every((w) =>
      got.some((g) => (c.loc ? optionMatches(g, w, 'location') : c.key === 'phone' ? g.replace(/\D/g, '').endsWith(w.replace(/\D/g, '')) : g.trim().toLowerCase() === String(w).trim().toLowerCase())),
    );
    if (!ok) wrong.push(`${c.key}: want ${c.want.join('|')}, page shows ${got.join('|') || '(empty)'}`);
  }
  return { total: checks.length, correct: checks.length - wrong.length, wrong };
}

// ---------- the agent ----------

const Action = z.object({ kind: z.enum(['type', 'select', 'click', 'upload_resume', 'done']), ref: z.string().nullable(), text: z.string().nullable() });
const Turn = z.object({ actions: z.array(Action) });

/** The page as the agent sees it: every usable field and open option, with a ref it can act on. */
const observe = (page: Page) =>
  page.evaluate(() => {
    const form = document.querySelector('#application-form')!;
    const lines: string[] = [];
    // A ref stays with its element for the whole run, so earlier refs keep working.
    const w = window as unknown as { __ref?: number };
    for (const el of form.querySelectorAll<HTMLInputElement>('input, textarea, [role=option]')) {
      if (el.closest('.iti') && el.type !== 'tel') continue; // the unused 244-country flag list
      if (el.type === 'hidden' || (el.getAttribute('aria-hidden') === 'true' && el.type !== 'file')) continue;
      const ref = el.getAttribute('data-ref') ?? `e${(w.__ref = (w.__ref ?? 0) + 1)}`;
      el.setAttribute('data-ref', ref);
      if (el.getAttribute('role') === 'option') {
        lines.push(`[${ref}] option "${(el.textContent ?? '').trim()}"`);
        continue;
      }
      const by = el.getAttribute('aria-labelledby')?.split(' ').map((i) => document.getElementById(i)?.textContent ?? '').join(' ');
      const label = (document.querySelector(`label[for="${el.id}"]`)?.textContent || by || el.getAttribute('aria-label') || el.id).replace(/\s+/g, ' ').trim().slice(0, 300);
      const combo = el.getAttribute('role') === 'combobox';
      const box = el.closest('.select__container');
      const value = combo ? [...(box?.querySelectorAll('.select__single-value, .select__multi-value__label') ?? [])].map((e) => e.textContent).join(', ') : el.type === 'file' ? '' : el.value;
      lines.push(`[${ref}] ${combo ? 'dropdown' : el.type === 'file' ? 'file upload' : el.tagName === 'TEXTAREA' ? 'text area' : 'text box'} "${label}" value="${value}"`);
    }
    for (const f of form.querySelectorAll('.file-upload__filename')) lines.push(`uploaded file: ${(f.textContent ?? '').trim()}`);
    return lines.join('\n');
  });

async function runAgent(page: Page, perTurn: number, facts: string, fields: string) {
  const cfg = loadConfig(argOf('--model') ? { applyModel: argOf('--model') } : {});
  const client = createLlmClient(cfg);
  const db = testDb();
  const system = `You are a browser agent filling in a job application form for the applicant. Each turn you see the form's fields with refs and reply with the next action${perTurn > 1 ? `s (1 to ${perTurn}, run in order)` : ' (exactly one)'}.
Actions: type (ref, text) replaces a text box's value, or filters a dropdown; select (ref, text) opens a dropdown and chooses the option with that text, or tells you its options if none matches; click (ref) opens a dropdown or chooses a listed option; upload_resume (ref) attaches the resume to a file upload; done when finished.
Typing alone doesn't set a dropdown. Only one dropdown can be open at a time.
Fill exactly the fields listed under "Fields to fill" and no others, then reply done. Never submit.
Reply with JSON only, in exactly this shape: {"actions":[{"kind":"type","ref":"e1","text":"Ann"},{"kind":"click","ref":"e7","text":null}]}
"kind" is one of "type", "select", "click", "upload_resume", "done". "ref" and "text" are null when unused.`;
  const log: string[] = [];
  const nonce = randomUUID();
  let calls = 0;
  let finished = false;
  while (!finished && calls < MAX_CALLS) {
    calls++;
    const { data } = await structured({
      db, client, action: 'bench_agent', model: cfg.applyModel, promptVersion: 'bench-agent', system, schema: Turn, maxTokens: 16_000,
      userText: `Session ${nonce}\n\nApplicant facts:\n${facts}\n\nFields to fill:\n${fields}\n\nYour actions so far:\n${log.join('\n') || '(none)'}\n\nForm now:\n${await observe(page)}`,
    });
    for (const a of data.actions.slice(0, perTurn)) {
      if (a.kind === 'done') { finished = true; break; }
      const el = page.locator(`[data-ref="${a.ref}"]`).first();
      let result: string;
      try {
        const name = await el.evaluate((e) => e.id || (e.textContent ?? '').trim().slice(0, 60), undefined, { timeout: 2000 });
        if (a.kind === 'type') await el.fill(a.text ?? '', { timeout: 3000 });
        else if (a.kind === 'upload_resume') await el.setInputFiles({ name: RESUME, mimeType: 'application/pdf', buffer: readFileSync(resumePath) }, { timeout: 3000 });
        else if (a.kind === 'select') {
          await el.evaluate((e) => { (e as HTMLInputElement).value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
          const opts = page.locator(`[id="${await el.getAttribute('aria-controls')}"] [role="option"]`);
          const texts = (await opts.allTextContents()).map((t) => t.trim());
          const want = (a.text ?? '').trim().toLowerCase();
          let i = texts.findIndex((t) => t.toLowerCase() === want);
          // A partial match counts when it's the only one, as browser agents' select tools allow.
          const partial = texts.flatMap((t, k) => (want && t.toLowerCase().includes(want) ? [k] : []));
          if (i < 0 && partial.length === 1) i = partial[0]!;
          if (i < 0) throw new Error(`no single option matches; ${(partial.length ? partial.map((k) => texts[k]) : texts).slice(0, 30).join(' | ')}`);
          await opts.nth(i).click({ timeout: 3000 });
        }
        // The stand-in opens its menu on input only; a real react-select also opens on click, so do that here.
        else if (await el.evaluate((e) => e.getAttribute('role') === 'combobox')) await el.evaluate((e) => e.dispatchEvent(new Event('input', { bubbles: true })));
        else await el.click({ timeout: 3000 });
        result = `ok (${name})`;
      } catch (err) {
        result = `failed: ${(err as Error).message.split('\n')[0]!.slice(0, 600)}`;
      }
      log.push(`${a.kind} ${a.ref ?? ''} ${a.text ? JSON.stringify(a.text) : ''} -> ${result}`);
    }
  }
  if (process.argv.includes('--trace')) console.log(log.join('\n'));
  const rows = db.select().from(llmCalls).all();
  const sum = (k: 'inputTokens' | 'outputTokens' | 'durationMs') => rows.reduce((t, r) => t + r[k], 0);
  return { calls: rows.length, finished, inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), modelSeconds: sum('durationMs') / 1000, model: cfg.applyModel };
}

// ---------- run ----------

const browser = await chromium.launch({ headless: true });
const byRules = await plan();
// What the two fallback questions should say, written here by hand so no model's answer counts as the truth.
const AI_TRUTH: Record<string, string> = { question_8755502006: 'Yes', question_8755503006: 'Career Fair' };
const codeOnly = arms.every((a) => a.startsWith('playwright'));
const expected = byRules.filter((f) => f.status === 'answered' || (!codeOnly && AI_TRUTH[f.key])).map((f) => (f.status === 'answered' ? f : { ...f, value: AI_TRUTH[f.key]! }));
console.log(`answered by rules: ${byRules.filter((f) => f.status === 'answered').length}; the AI fallback gets: ${byRules.filter((f) => f.status === 'needs_input').map((f) => f.key).join(', ')}`);
// The agent gets the same facts the planner has (the whole fake profile, plus the two defaults the planner applies) and
// the same fields to fill, so both do the same work.
const facts = JSON.stringify({ ...person, preferredFirstName: person.identity.firstName, everWorkedAtThisCompany: 'no', resumeFile: RESUME }, null, 1);
const fields = [...expected.map((f) => `- ${f.label}`), '- Country (phone country)'].join('\n');
console.log(`${expected.length + 1} fields scored: ${expected.map((f) => f.key).join(', ')}, country`);

type Row = { arm: Arm; trial: number; seconds: number; correct: number; total: number; wrong: string[]; submitted: boolean; calls?: number; [k: string]: unknown };
const rows: Row[] = [];
for (let trial = 1; trial <= trials; trial++) {
  for (const arm of arms) {
    const page = await openForm(browser);
    const t0 = performance.now();
    let extra: Record<string, unknown> = {};
    let error: string | undefined;
    try {
      if (arm.startsWith('agent')) extra = await runAgent(page, arm === 'agent-batch' ? 15 : 1, facts, fields);
      else {
        const ai = arm.startsWith('hybrid') ? ({ calls: 0, modelSeconds: 0, asked: [] } as { calls: number; modelSeconds: number; asked: string[]; failed?: string }) : undefined;
        const fieldsToFill = await plan(ai);
        if (ai) extra = ai;
        const human = arm.endsWith('-human') ? new Human(page) : null;
        await fillGreenhouseForm(page, fieldsToFill, { resumePath, resumeName: RESUME, country: 'United States', log: () => undefined, cancelled: () => false, progress: () => undefined, human });
      }
    } catch (err) {
      error = (err as Error).message.split('\n')[0];
    }
    const seconds = (performance.now() - t0) / 1000;
    const submitted = await page.evaluate(() => (window as unknown as { __submitted: boolean }).__submitted);
    const row: Row = { arm, trial, seconds: Math.round(seconds * 100) / 100, ...(await score(page, expected)), submitted, ...extra, ...(error ? { error } : {}) };
    rows.push(row);
    console.log(JSON.stringify(row));
    await page.context().close();
  }
}
await browser.close();

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
console.table(Object.fromEntries(arms.map((arm) => {
  const r = rows.filter((x) => x.arm === arm);
  const secs = r.map((x) => x.seconds);
  return [arm, { n: r.length, avgS: Math.round((100 * secs.reduce((a, b) => a + b, 0)) / secs.length) / 100, medianS: median(secs), minS: Math.min(...secs), maxS: Math.max(...secs), 'correct%': Math.round((1000 * r.reduce((t, x) => t + x.correct, 0)) / r.reduce((t, x) => t + x.total, 0)) / 10, modelCalls: median(r.map((x) => x.calls ?? 0)) }];
})));
