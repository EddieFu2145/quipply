import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { eq } from 'drizzle-orm';
import { applyRuns, jobs, resumes } from '../src/db/schema';
import { prepareApplication } from '../src/apply/service';
import { browserBusy, endTakeover, executeRun, executeTakeover, latestRun, recoverInterruptedRuns, startRun, startTakeover, type RunDeps } from '../src/apply/runs';
import { optionMatches } from '../src/apply/greenhouse-fill';
import { refuseReason, safeClick, UnsafeClickError, type ClickTarget } from '../src/browser/safe-click';
import { typeText, UnsafeKeyError } from '../src/browser/keys';
import { writeProfile } from '../src/profile/service';
import { buildApp } from '../src/server/app';
import { TOKEN_HEADER } from '../src/server/security';
import { TEST_TOKEN, fakeFetch, fakeProfile, json, testConfig, testDb } from './helpers';

// Everything here is offline: the form is the recorded page plus a stand-in for its scripts, and every
// other request is aborted.
const FORM_HTML = readFileSync('fixtures/apply/greenhouse-form.html', 'utf8');
const WIDGETS = readFileSync('fixtures/apply/greenhouse-widgets.js', 'utf8');
const GH_JSON = JSON.parse(readFileSync('fixtures/apply/greenhouse-questions.json', 'utf8'));
const GH_URL = 'https://job-boards.greenhouse.io/sharkninjaoperatingllc/jobs/4721682006';
const GH_API = 'https://boards-api.greenhouse.io/v1/boards/sharkninjaoperatingllc/jobs/4721682006';

type Q = { fields: { name: string; values?: { label: string }[] }[] };
type Demo = { id: number; answer_options: { label: string }[] };
function widgetConfig(broken: string[] = []) {
  const options: Record<string, string[]> = {};
  for (const q of GH_JSON.questions as Q[]) for (const f of q.fields) if (f.values?.length) options[f.name] = f.values.map((v) => v.label);
  for (const d of GH_JSON.demographic_questions.questions as Demo[]) options[String(d.id)] = d.answer_options.map((a) => a.label);
  options['candidate-location'] = ['Springfield, Illinois, United States', 'Springfield, XX, Testland'];
  options.country = ['Canada', 'United States'];
  const multi = (GH_JSON.demographic_questions.questions as (Demo & { type: string })[]).filter((d) => d.type === 'multi_value_multi_select').map((d) => String(d.id));
  return { options, multi, broken };
}

let browser: Browser;
const pages: Page[] = [];

describe('auto-apply A2', () => {
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
}, 60_000);
afterAll(async () => browser?.close());

/** A page that serves the recorded form for the Greenhouse URL and aborts every other request. */
function offlineOpener(broken: string[] = []): RunDeps['openPage'] {
  return async () => {
    const context = await browser.newContext();
    await context.route('**/*', (route) =>
      route.request().url().startsWith(GH_URL) ? route.fulfill({ status: 200, contentType: 'text/html', body: FORM_HTML }) : route.abort(),
    );
    await context.addInitScript(`window.__gh = ${JSON.stringify(widgetConfig(broken))};\n${WIDGETS}`);
    const page = await context.newPage();
    pages.push(page);
    return { page, close: async () => undefined }; // kept open so tests can inspect it; closed with the browser
  };
}

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'quipply-run-'));

async function preparedJob(opts: { profile?: Parameters<typeof fakeProfile>[0]; resume?: boolean } = {}) {
  const db = testDb();
  const dataDir = tmp();
  writeProfile(db, fakeProfile({ contact: { email: 'testy@example.com', phone: '555-0100', street: '', city: 'Springfield', state: 'XX', postalCode: '', country: 'United States' }, ...opts.profile }));
  if (opts.resume !== false) {
    const file = path.join(dataDir, '0f3c2a9e-stored-copy.pdf');
    writeFileSync(file, '%PDF-1.4 fake resume for tests');
    db.insert(resumes).values({ filePath: file, originalName: 'Testy McTestface Resume.pdf', isDefault: true }).run();
  }
  const id = db
    .insert(jobs)
    .values({ source: 's', sourceListingId: '1', company: 'SharkNinja', title: 'Intern', locations: [], terms: [], degrees: [], url: GH_URL, atsType: 'greenhouse', datePosted: 1, dateUpdated: 1, active: true })
    .returning()
    .get().id;
  const { impl } = fakeFetch({ [GH_API]: () => json(GH_JSON) });
  await prepareApplication(db, id, { fetchImpl: impl });
  return { db, id, dataDir };
}

const target = (over: Partial<ClickTarget>): ClickTarget => ({ tag: 'div', type: '', role: '', text: '', inListbox: false, inButtonOrLink: false, labelForToggle: false, href: false, ...over });

describe('safeClick', () => {
  it('allows only field options and refuses buttons, submit inputs, links and submit-like text', () => {
    expect(refuseReason(target({ role: 'option', inListbox: true, text: 'Yes' }))).toBeNull();
    expect(refuseReason(target({ role: 'option', inListbox: true, text: 'Apply via employee referral' }))).toBeNull(); // an answer, not a control
    expect(refuseReason(target({ tag: 'input', type: 'radio' }))).toBeNull();
    expect(refuseReason(target({ tag: 'input', type: 'checkbox' }))).toBeNull();
    expect(refuseReason(target({ tag: 'label', labelForToggle: true, text: 'Remote' }))).toBeNull();
    expect(refuseReason(target({ tag: 'button', text: 'Submit application' }))).toMatch(/button/);
    expect(refuseReason(target({ tag: 'button', text: 'Attach' }))).toMatch(/button/);
    expect(refuseReason(target({ tag: 'input', type: 'submit' }))).toMatch(/submit/);
    expect(refuseReason(target({ tag: 'a', href: true, text: 'Privacy' }))).toMatch(/link/);
    expect(refuseReason(target({ tag: 'span', inButtonOrLink: true }))).toMatch(/inside a button/);
    expect(refuseReason(target({ role: 'option', inListbox: false }))).not.toBeNull();
    expect(refuseReason(target({ tag: 'div', text: 'Send' }))).toMatch(/submitting/);
    expect(refuseReason(target({ tag: 'label', labelForToggle: true, text: 'Submit' }))).not.toBeNull();
  });

  it("refuses the real form's Submit application button", async () => {
    const { page } = await offlineOpener()();
    await page.goto(GH_URL);
    const submit = page.locator('#application-form button[type=submit]');
    expect(await submit.textContent()).toMatch(/Submit application/);
    await expect(safeClick(submit)).rejects.toBeInstanceOf(UnsafeClickError);
    await expect(safeClick(page.locator('#application-form button', { hasText: 'Attach' }).first())).rejects.toBeInstanceOf(UnsafeClickError);
    expect(await page.evaluate(() => (window as unknown as { __submitted: boolean }).__submitted)).toBe(false);
  }, 30_000);

  it('never types Enter', async () => {
    const { page } = await offlineOpener()();
    await page.goto(GH_URL);
    await expect(typeText(page.locator('#first_name'), 'Testy\n')).rejects.toBeInstanceOf(UnsafeKeyError);
  }, 30_000);
});

describe('filling a Greenhouse form in the background', () => {
  it('fills and reads back every planned field, never submits, and waits for you on the rest', async () => {
    const { db, id, dataDir } = await preparedJob();
    expect(() => startRun(db, id)).toThrow(/need you first/); // the fake school and the CPT question need answers
    const { run, started } = startRun(db, id, { allowIncomplete: true });
    expect(started).toBe(true);
    const done = await executeRun(db, run.id, { openPage: offlineOpener(), dataDir, uploadSetupWaitMs: 0 });

    const f = (k: string) => done.fields.find((x) => x.key === k)!;
    expect(f('first_name')).toMatchObject({ status: 'filled', readBack: 'Testy' });
    expect(f('email')).toMatchObject({ status: 'filled', readBack: 'testy@example.com' });
    expect(f('question_8755494006')).toMatchObject({ status: 'filled', readBack: 'Yes' }); // authorized
    expect(f('question_8755499006')).toMatchObject({ status: 'filled', readBack: "Bachelor's" });
    expect(f('question_8755500006')).toMatchObject({ status: 'filled', readBack: '2027' });
    expect(f('location')).toMatchObject({ status: 'filled', readBack: 'Springfield, XX, Testland' });
    expect(f('resume')).toMatchObject({ status: 'filled', readBack: 'Testy McTestface Resume.pdf' }); // your file name, not the stored copy's
    expect(f('country')).toMatchObject({ status: 'filled', readBack: 'United States' });
    expect(f('question_8755497006')).toMatchObject({ status: 'skipped', note: 'needs you; left empty' }); // school
    expect(f('latitude').status).toBe('skipped');
    expect(done.counts.failed).toBe(0);
    expect(done.state).toBe('needs_input');
    expect(done.hasScreenshot).toBe(true);
    expect(existsSync(path.join(dataDir, 'runs', `run-${run.id}.png`))).toBe(true);
    expect(done.steps.map((s) => s.state)).toEqual(expect.arrayContaining(['queued', 'opening', 'filling', 'needs_input']));
    expect(done.steps.at(-1)?.message).toMatch(/Not submitted/);

    const page = pages.at(-1)!;
    const seen = await page.evaluate(() => {
      const w = window as unknown as { __submitted: boolean; __enterPressed: boolean; __clicks: string[] };
      return { submitted: w.__submitted, enter: w.__enterPressed, clicks: w.__clicks };
    });
    expect(seen.submitted).toBe(false);
    expect(seen.enter).toBe(false);
    expect(seen.clicks.length).toBeGreaterThan(0);
    expect(seen.clicks.every((c) => c.startsWith('DIV:'))).toBe(true); // only dropdown options were clicked
  }, 90_000);

  it('retries once when the page shows a different value, then marks the field failed', async () => {
    const { db, id, dataDir } = await preparedJob();
    const { run } = startRun(db, id, { allowIncomplete: true });
    const done = await executeRun(db, run.id, { openPage: offlineOpener(['question_8755499006']), dataDir, uploadSetupWaitMs: 0 });
    expect(done.fields.find((x) => x.key === 'question_8755499006')).toMatchObject({ status: 'failed', readBack: 'WRONG VALUE' });
    expect(done.steps.some((s) => /retrying What degree level/.test(s.message))).toBe(true);
    expect(done.state).toBe('needs_input'); // a required field couldn't be filled
    // Fill again retries, even though the plan didn't change, because a field failed.
    expect(startRun(db, id, { allowIncomplete: true }).started).toBe(true);
  }, 90_000);
});

describe('taking over in a window', () => {
  it('fills, outlines what is left for you, then records your submit and marks the job applied', async () => {
    const { db, id, dataDir } = await preparedJob();
    // Unanswered fields don't block a takeover: you fill them in the window.
    const { run, started } = startTakeover(db, id);
    expect(started).toBe(true);
    const { run: handed, finished } = await executeTakeover(db, run.id, { openPage: offlineOpener(), dataDir, uploadSetupWaitMs: 0 });
    expect(handed).toMatchObject({ mode: 'takeover', state: 'taking_over' });
    expect(handed.steps.at(-1)!.message).toMatch(/Your turn in the window: \d+ field\(s\) outlined for you/);
    const page = pages.at(-1)!;
    expect(await page.locator('[data-quipply-needs-you]').count()).toBeGreaterThan(0);
    expect(await page.evaluate(() => (window as unknown as { __submitted: boolean }).__submitted)).toBe(false); // the app never submits

    // You submit; Greenhouse shows its confirmation page.
    await page.goto(`${GH_URL}/confirmation`);
    const done = await finished;
    expect(done.state).toBe('submitted');
    expect(db.select({ s: jobs.userStatus }).from(jobs).where(eq(jobs.id, id)).get()!.s).toBe('applied');
    // Never two applications to the same job.
    expect(() => startTakeover(db, id)).toThrow(/already submitted/);
    expect(() => startRun(db, id, { allowIncomplete: true })).toThrow(/already submitted/);
  }, 90_000);

  it('shows the window a background run left open instead of refilling it', async () => {
    const { db, id, dataDir } = await preparedJob();
    let shown = 0;
    const base = offlineOpener();
    // Like the off-screen window: it can be brought onto the screen later.
    const openPage: RunDeps['openPage'] = async () => ({ ...(await base()), show: async () => void shown++ });
    const { run } = startRun(db, id, { allowIncomplete: true });
    const bg = await executeRun(db, run.id, { openPage, dataDir, uploadSetupWaitMs: 0 });
    expect(bg).toMatchObject({ state: 'needs_input', windowOpen: true });
    const page = pages.at(-1)!;
    const filledName = await page.inputValue('#first_name');
    const windows = pages.length;

    const t = startTakeover(db, id);
    const { run: handed, finished } = await executeTakeover(db, t.run.id, { openPage, dataDir, uploadSetupWaitMs: 0 });
    expect(shown).toBe(1);
    expect(pages.length).toBe(windows); // no new window, no refill
    expect(handed).toMatchObject({ state: 'taking_over', windowOpen: true });
    expect(handed.steps.some((s) => /nothing refilled/.test(s.message))).toBe(true);
    expect(handed.fields).toEqual(bg.fields);
    expect(await page.inputValue('#first_name')).toBe(filledName);
    expect(await page.locator('[data-quipply-needs-you]').count()).toBeGreaterThan(0);
    expect(latestRun(db, id)?.id).toBe(t.run.id);
    await page.close();
    expect((await finished).state).toBe('abandoned');
  }, 90_000);

  it('records a closed window as abandoned and keeps the job open for another try', async () => {
    const { db, id, dataDir } = await preparedJob();
    const { run } = startTakeover(db, id);
    const { finished } = await executeTakeover(db, run.id, { openPage: offlineOpener(), dataDir, uploadSetupWaitMs: 0 });
    await pages.at(-1)!.close();
    expect((await finished).state).toBe('abandoned');
    expect(db.select({ s: jobs.userStatus }).from(jobs).where(eq(jobs.id, id)).get()!.s).toBe('new');
    expect(startTakeover(db, id).started).toBe(true);
  }, 90_000);

  it('closes the window from the dashboard, and a restart marks an open takeover abandoned', async () => {
    const { db, id, dataDir } = await preparedJob();
    const { run } = startTakeover(db, id);
    const { finished } = await executeTakeover(db, run.id, { openPage: offlineOpener(), dataDir, uploadSetupWaitMs: 0 });
    // The test opener's close() keeps the page open, so close the page the way a real window close would.
    const page = pages.at(-1)!;
    void endTakeover(db, id);
    await page.close();
    expect((await finished).state).toBe('abandoned');

    const again = startTakeover(db, id);
    db.update(applyRuns).set({ state: 'taking_over' }).where(eq(applyRuns.id, again.run.id)).run(); // the app died with the window open
    expect(recoverInterruptedRuns(db)).toBe(1);
    expect(latestRun(db, id)).toMatchObject({ state: 'abandoned' });
  }, 90_000);
});

describe('runs', () => {
  it('allows one active run per job and one at a time overall', async () => {
    const { db, id } = await preparedJob();
    const first = startRun(db, id, { allowIncomplete: true });
    const again = startRun(db, id, { allowIncomplete: true });
    expect(again).toMatchObject({ started: false, run: { id: first.run.id } });
    // The database itself refuses a second active run for the same job.
    expect(() =>
      db.insert(applyRuns).values({ jobId: id, state: 'queued', active: 1, planInputsKey: 'x', steps: [], fields: [], startedAt: 1 }).run(),
    ).toThrow(/UNIQUE/);
    const other = db.insert(jobs).values({ source: 's', sourceListingId: '2', company: 'SharkNinja', title: 'Intern 2', locations: [], terms: [], degrees: [], url: `${GH_URL}?x=2`, atsType: 'greenhouse', datePosted: 1, dateUpdated: 1, active: true }).returning().get().id;
    const { impl } = fakeFetch({ [GH_API]: () => json(GH_JSON) });
    await prepareApplication(db, other, { fetchImpl: impl });
    expect(() => startRun(db, other, { allowIncomplete: true })).toThrow(/being filled right now/);
    // A form open in its window for you doesn't block another job: several can be open at once.
    db.update(applyRuns).set({ state: 'taking_over' }).where(eq(applyRuns.id, first.run.id)).run();
    expect(browserBusy(db)).toBeNull();
    expect(startRun(db, other, { allowIncomplete: true }).started).toBe(true);
    // ...but a second one now waits for that fill.
    expect(browserBusy(db)).toMatchObject({ jobId: other });
  }, 30_000);

  it('marks runs interrupted by a restart as failed, so they can be started again', async () => {
    const { db, id } = await preparedJob();
    const { run } = startRun(db, id, { allowIncomplete: true });
    db.update(applyRuns).set({ state: 'filling' }).where(eq(applyRuns.id, run.id)).run(); // the app died mid-fill
    expect(recoverInterruptedRuns(db)).toBe(1);
    expect(latestRun(db, id)).toMatchObject({ state: 'failed', error: 'interrupted' });
    expect(db.select().from(applyRuns).where(eq(applyRuns.id, run.id)).get()?.active).toBeNull();
    expect(startRun(db, id, { allowIncomplete: true }).started).toBe(true);
  }, 30_000);

  it('reuses a finished run while the plan is unchanged, and fills again after it changes', async () => {
    const { db, id, dataDir } = await preparedJob();
    const { run } = startRun(db, id, { allowIncomplete: true });
    await executeRun(db, run.id, { openPage: offlineOpener(), dataDir, uploadSetupWaitMs: 0 });
    expect(startRun(db, id, { allowIncomplete: true })).toMatchObject({ started: false, run: { id: run.id, stale: false } });
    writeProfile(db, fakeProfile({ identity: { firstName: 'Changed', middleName: '', lastName: 'McTestface', preferredName: '', pronouns: '' } }));
    expect(latestRun(db, id)?.stale).toBe(true);
    expect(startRun(db, id, { allowIncomplete: true }).started).toBe(true);
  }, 90_000);
});

describe('run routes', () => {
  it('refuses to start while required fields need you, and reports no run yet', async () => {
    const { db, id } = await preparedJob();
    const app = await buildApp({ db, cfg: testConfig() });
    const headers = { host: '127.0.0.1:4317', [TOKEN_HEADER]: TEST_TOKEN };
    expect((await app.inject({ method: 'GET', url: `/api/jobs/${id}/application/run`, headers })).json()).toEqual({ run: null });
    const res = await app.inject({ method: 'POST', url: `/api/jobs/${id}/application/run`, headers, payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/need you first/);
  }, 30_000);

  it('fills react-select dropdowns (Phone country, Gender) with humanInput even when placeholders cover the 2px input and menus scroll', async () => {
    const db = testDb();
    const dataDir = tmp();
    const base = fakeProfile();
    writeProfile(
      db,
      fakeProfile({
        contact: { ...base.contact, phone: '555-0100', city: 'Springfield', state: 'TX', country: 'US' },
        standardAnswers: { ...base.standardAnswers, gender: 'Male' },
      }),
    );
    const id = db
      .insert(jobs)
      .values({ source: 's', sourceListingId: 'css-combo', company: 'SharkNinja', title: 'Intern', locations: [], terms: [], degrees: [], url: GH_URL, atsType: 'greenhouse', datePosted: 1, dateUpdated: 1, active: true })
      .returning()
      .get().id;
    const { impl } = fakeFetch({ [GH_API]: () => json(GH_JSON) });
    await prepareApplication(db, id, { fetchImpl: impl });

    const cfg = widgetConfig();
    cfg.options['candidate-location'] = ['Springfield, Texas, United States'];
    cfg.options.country = ['United Kingdom (+44)', 'United States Minor Outlying Islands (+1)', 'United States (+1)'];
    cfg.options['4006105006'] = ['Woman', 'Non-binary', 'Man', "I don't wish to answer"];
    const opener: RunDeps['openPage'] = async () => {
      const context = await browser.newContext();
      await context.route('**/*', (route) =>
        route.request().url().startsWith(GH_URL) ? route.fulfill({ status: 200, contentType: 'text/html', body: FORM_HTML }) : route.abort(),
      );
      await context.addInitScript(`
        window.__gh = ${JSON.stringify(cfg)};
        ${WIDGETS}
        document.addEventListener('DOMContentLoaded', () => {
          const st = document.createElement('style');
          st.textContent = '.select__value-container{display:grid;position:relative;min-height:36px}.select__placeholder{grid-area:1/1/2/3;z-index:2;padding:6px}.select__input-container{grid-area:1/2}.select__input{width:2px!important;min-width:2px}[role="listbox"]{max-height:32px;overflow-y:auto}[role="option"]{height:28px;line-height:28px}';
          document.head.appendChild(st);
        });
      `);
      const page = await context.newPage();
      pages.push(page);
      return { page, close: async () => undefined };
    };

    const { run } = startRun(db, id, { allowIncomplete: true });
    const done = await executeRun(db, run.id, {
      openPage: opener,
      dataDir,
      uploadSetupWaitMs: 0,
      humanSpeed: 0,
      settings: () => ({ submitMode: 'manual', autoSubmitDailyCap: 15, humanInput: true }),
    });
    expect(done.fields.filter((x) => x.status === 'failed')).toEqual([]);
    expect(done.fields.find((x) => x.key === 'country')).toMatchObject({ status: 'filled', readBack: 'United States (+1)', note: 'read back' });
    expect(done.fields.find((x) => x.key === 'demographic_4006105006')).toMatchObject({ status: 'filled', readBack: 'Man', note: 'read back' });
  }, 60_000);

  it('keeps multiple background-filled windows parked and tops up only new answers without refilling', async () => {
    const { db, id: job1, dataDir } = await preparedJob();
    const job2 = db
      .insert(jobs)
      .values({ source: 's', sourceListingId: '2', company: 'SharkNinja', title: 'Intern 2', locations: [], terms: [], degrees: [], url: `${GH_URL}?j=2`, atsType: 'greenhouse', datePosted: 1, dateUpdated: 1, active: true })
      .returning()
      .get().id;
    const { impl } = fakeFetch({ [GH_API]: () => json(GH_JSON) });
    await prepareApplication(db, job2, { fetchImpl: impl });

    const base = offlineOpener();
    const openPage: RunDeps['openPage'] = async () => ({ ...(await base()), show: async () => undefined });
    await executeRun(db, startRun(db, job1, { allowIncomplete: true }).run.id, { openPage, dataDir, uploadSetupWaitMs: 0 });
    const page1 = pages.at(-1)!;
    await executeRun(db, startRun(db, job2, { allowIncomplete: true }).run.id, { openPage, dataDir, uploadSetupWaitMs: 0 });
    // Job 2 did not close Job 1's waiting window.
    expect(latestRun(db, job1)?.windowOpen).toBe(true);
    expect(latestRun(db, job2)?.windowOpen).toBe(true);

    // Answer one previously missing field (Twitter / Website or CPT) so inputsKey changes, then take over Job 1.
    const beforeWindows = pages.length;
    await page1.evaluate(() => { (window as unknown as { __clicks: string[] }).__clicks = []; });
    const baseP = fakeProfile();
    writeProfile(db, fakeProfile({ links: { ...baseP.links, portfolio: 'https://example.com/testy' } }));
    const t1 = startTakeover(db, job1);
    const { run: handed, finished } = await executeTakeover(db, t1.run.id, { openPage, dataDir, uploadSetupWaitMs: 0 });
    expect(pages.length).toBe(beforeWindows); // reused Job 1's window without reopening
    expect(handed.steps.some((s) => /topping up/.test(s.message))).toBe(true);
    expect(handed.fields.find((x) => x.label === 'Website')).toMatchObject({ status: 'filled', readBack: 'https://example.com/testy' });
    const clicksAfter = await page1.evaluate(() => (window as unknown as { __clicks: string[] }).__clicks.length);
    expect(clicksAfter).toBe(0); // Website is a text field, and none of the already-filled dropdowns were clicked again
    await page1.close();
    await pages.at(-1)!.close().catch(() => undefined);
    expect((await finished).state).toBe('abandoned');
  }, 60_000);
});
});

describe('phone country options', () => {
  it('matches Greenhouse "United States +1" and other dial-code styles, but not look-alikes', () => {
    for (const o of ['United States +1', 'United States (+1)', 'United States', 'United States of America +1']) expect(optionMatches(o, 'United States', 'country')).toBe(true);
    expect(optionMatches('United States Minor Outlying Islands +1', 'United States', 'country')).toBe(false);
    expect(optionMatches('Canada +1', 'Canada', 'country')).toBe(true);
    expect(optionMatches('Canada +1', 'United States', 'country')).toBe(false);
  });
});

describe('Greenhouse Education section', () => {
  it('uses the college degree, not high school, and types words the Degree list can filter on', async () => {
    const { educationFor } = await import('../src/apply/greenhouse-fill');
    const { pickByMeaning } = await import('../src/apply/options');
    const e = educationFor([
      { school: 'Fake High School', degreeType: 'other', majors: [], start: '2019-08', graduation: '2023-05' },
      { school: 'Fake State University', degreeType: 'BS', majors: ['Computer Science'], start: '2023-08', graduation: '2027-05' },
    ]);
    expect(e).toEqual({ school: 'Fake State University', degreeType: 'BS', major: 'Computer Science', start: '2023-08', graduation: '2027-05' });
    const opts = ["Associate's Degree", "Bachelor's Degree", "Master's Degree", 'Doctor of Philosophy (Ph.D.)'].map((l) => ({ label: l, value: l }));
    expect(pickByMeaning('degree', "Bachelor's (BS)", opts)?.label).toBe("Bachelor's Degree");
  });
});
