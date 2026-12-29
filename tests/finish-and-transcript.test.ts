import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { applicationForms, applyRuns, jobs, llmCalls, transcripts } from '../src/db/schema';
import { clearFinishedRuns, hideRun, recentRuns, startTakeover, type RunDeps } from '../src/apply/runs';
import { answerField } from '../src/apply/answers';
import { matchCatalog, phoneCountry } from '../src/apply/catalog';
import { getApplication } from '../src/apply/service';
import { deleteTranscript, extractGpa, listTranscripts, saveTranscript } from '../src/profile/transcripts';
import { getProfile, writeProfile } from '../src/profile/service';
import { FakeLlmClient } from '../src/llm/client';
import { EditableSettings, loadConfig, saveSettings } from '../src/config';
import type { FinishResult, FormField, RunState } from '../src/shared/apply';
import { buildApp } from '../src/server/app';
import { TOKEN_HEADER } from '../src/server/security';
import { TEST_TOKEN, fakeProfile, testConfig, testDb } from './helpers';
import { makePdf } from './pdf-helper';

const HEADERS = { host: '127.0.0.1:4317', [TOKEN_HEADER]: TEST_TOKEN };
const opts = (...labels: string[]) => labels.map((l) => ({ label: l, value: l }));
const f = (key: string, label: string, over: Partial<FormField> = {}): FormField => ({ key, label, type: 'select', required: true, options: opts('Yes', 'No'), section: 'main', ...over });
const RECORDED = JSON.stringify((JSON.parse(readFileSync('fixtures/apply/context-response@2.json', 'utf8')) as { response: unknown }).response);

function seedJob(db: ReturnType<typeof testDb>, fields: FormField[] | null) {
  const id = db
    .insert(jobs)
    .values({ source: 's', sourceListingId: `j-${Math.random()}`, company: 'Globex', title: 'Intern', locations: ['Austin, TX'], terms: [], degrees: [], url: 'https://job-boards.greenhouse.io/globex/jobs/1', atsType: 'greenhouse', datePosted: 1, dateUpdated: 1, active: true, userStatus: 'interested' })
    .returning()
    .get().id;
  if (fields) db.insert(applicationForms).values({ jobId: id, ats: 'greenhouse', fields, hash: createHash('sha256').update(JSON.stringify(fields)).digest('hex'), fetchedAt: Date.now() }).run();
  return id;
}

/** No browser in tests: the window "fails to open", so the takeover settles as failed. */
const noBrowser = (dataDir: string): RunDeps => ({ dataDir, uploadSetupWaitMs: 0, openPage: async () => Promise.reject(new Error('no browser in tests')) });

async function settled(db: ReturnType<typeof testDb>, jobId: number) {
  const until = Date.now() + 5000;
  for (;;) {
    const r = db.select().from(applyRuns).where(eq(applyRuns.jobId, jobId)).all().at(-1);
    if (!r || r.active === null || Date.now() > until) return r;
    await new Promise((res) => setTimeout(res, 10));
  }
}

describe('Finish & submit', () => {
  it('asks the AI answers step about questions still waiting (one call), then opens a takeover window', async () => {
    const db = testDb();
    writeProfile(db, fakeProfile());
    const cfg = testConfig();
    expect(cfg.contextualAnswers).toBe(true); // on by default
    const llm = new FakeLlmClient([RECORDED]);
    const id = seedJob(db, [f('loc', 'Where are you currently located?', { options: opts('United States of America', 'Other (International)') }), f('auth', 'Are you legally authorized to work in the United States?')]);
    const app = await buildApp({ db, cfg, llm, runDeps: noBrowser(cfg.dataDir) });
    const res = await app.inject({ method: 'POST', url: `/api/jobs/${id}/application/finish`, headers: HEADERS, payload: {} });
    expect(res.statusCode).toBe(200);
    const body = res.json() as FinishResult;
    expect(body).toMatchObject({ action: 'takeover', started: true, ai: { asked: 1, chosen: 1 } });
    expect(body.run.mode).toBe('takeover');
    expect(llm.requests).toHaveLength(1);
    expect(llm.requests[0]!.userText).not.toContain('authorized'); // sensitive questions never go to the model
    // The plan the window fills from has the AI answer, marked for review.
    const plan = getApplication(db, id);
    expect(plan.state === 'planned' && plan.fields.find((x) => x.key === 'loc')).toMatchObject({ aiChosen: true, value: 'Other (International)' });
    expect((await settled(db, id))?.state).toBe('failed');
    await app.close();
  });

  it('with AI answers off, or no question waiting, no model is called', async () => {
    const db = testDb();
    writeProfile(db, fakeProfile());
    const cfg = testConfig({ contextualAnswers: false });
    const llm = new FakeLlmClient([]);
    const id = seedJob(db, [f('loc', 'Where are you currently located?', { options: opts('United States of America', 'Other (International)') })]);
    const app = await buildApp({ db, cfg, llm, runDeps: noBrowser(cfg.dataDir) });
    const res = await app.inject({ method: 'POST', url: `/api/jobs/${id}/application/finish`, headers: HEADERS, payload: {} });
    expect(res.json()).toMatchObject({ action: 'takeover', ai: null });
    expect(llm.requests).toHaveLength(0);
    expect(db.select().from(llmCalls).all()).toHaveLength(0);
    await settled(db, id);
    await app.close();
  });

  it('works when the plan changed since the last run (the plan is simply recomputed), and never for a sent job', async () => {
    const db = testDb();
    writeProfile(db, fakeProfile());
    const cfg = testConfig({ contextualAnswers: false });
    const id = seedJob(db, [f('x', 'Are you a collector?')]);
    db.insert(applyRuns).values({ jobId: id, state: 'needs_input', planInputsKey: 'an-old-plan', steps: [], fields: [], startedAt: 1 }).run();
    const app = await buildApp({ db, cfg, llm: new FakeLlmClient([]), runDeps: noBrowser(cfg.dataDir) });
    expect(recentRuns(db)[0]!.stale).toBe(true);
    const res = await app.inject({ method: 'POST', url: `/api/jobs/${id}/application/finish`, headers: HEADERS, payload: {} });
    expect(res.json()).toMatchObject({ action: 'takeover', started: true });
    await settled(db, id);
    db.insert(applyRuns).values({ jobId: id, state: 'submitted', planInputsKey: 'k', steps: [], fields: [], startedAt: 2 }).run();
    const again = await app.inject({ method: 'POST', url: `/api/jobs/${id}/application/finish`, headers: HEADERS, payload: {} });
    expect(again.statusCode).toBe(409);
    await app.close();
  });
});

describe('Recent runs: clear and dismiss', () => {
  function seedRuns() {
    const db = testDb();
    const job = (company: string) =>
      db.insert(jobs).values({ source: 's', sourceListingId: company, company, title: 'Intern', locations: [], terms: [], degrees: [], url: `https://jobs.lever.co/${company}/x`, atsType: 'lever', datePosted: 1, dateUpdated: 1, active: true }).returning().get().id;
    let t = 1000;
    const run = (jobId: number, state: RunState) => db.insert(applyRuns).values({ jobId, state, planInputsKey: 'k', steps: [], fields: [], startedAt: t++ }).returning().get().id;
    return { db, job, run };
  }

  it('Clear finished removes window-closed, failed and needs-you runs whose window is gone; sent runs stay', async () => {
    const { db, job, run } = seedRuns();
    const a = job('Atoms');
    const b = job('Dept');
    for (const s of ['abandoned', 'failed', 'needs_input', 'cancelled'] as RunState[]) run(a, s);
    run(b, 'abandoned');
    const sent = run(b, 'submitted');
    expect(await clearFinishedRuns(db)).toBe(5);
    expect(db.select().from(applyRuns).all().map((r) => r.id)).toEqual([sent]);
  });

  it('Dismiss from list hides a sent run without deleting it, so the never-apply-twice guard still holds', async () => {
    const { db, job, run } = seedRuns();
    const j = job('Atoms');
    const sent = run(j, 'submitted');
    const app = await buildApp({ db, cfg: testConfig() });
    const res = await app.inject({ method: 'POST', url: `/api/jobs/${j}/application/runs/${sent}/hide`, headers: HEADERS, payload: {} });
    expect(res.json().run).toMatchObject({ id: sent, hidden: true });
    expect(recentRuns(db).find((r) => r.id === sent)).toMatchObject({ hidden: true });
    expect(await clearFinishedRuns(db)).toBe(0);
    expect(db.select().from(applyRuns).where(eq(applyRuns.id, sent)).get()).toBeDefined();
    expect(() => startTakeover(db, j)).toThrow(/already submitted|Prepare/);
    expect(hideRun(db, j, sent, false).hidden).toBe(false);
    await app.close();
  });
});

describe('Phone country and transcripts (code only)', () => {
  it('derives the phone country from the calling code, even with Contact › country empty', () => {
    const base = fakeProfile();
    const us = { ...base, contact: { ...base.contact, phone: '+1 (555) 010-0100', country: '', state: '' } };
    expect(phoneCountry(us)).toBe('United States');
    expect(phoneCountry({ ...us, contact: { ...us.contact, phone: '+44 20 7946 0000' } })).toBe('United Kingdom');
    expect(phoneCountry({ ...us, contact: { ...us.contact, country: 'Canada' } })).toBe('Canada');
    const field = f('country', 'Phone country', { options: opts('Canada (+1)', 'United States (+1)', 'United Kingdom (+44)') });
    expect(matchCatalog('phone country', 'select')?.entry.id).toBe('phone_country');
    expect(answerField(field, { profile: us, company: 'Globex', hasResume: true, memory: null })).toMatchObject({ value: 'United States (+1)', source: 'profile', status: 'answered' });
  });

  it('a transcript field gets the default transcript; without one it waits for you', () => {
    const field = f('tr', 'Unofficial Transcript', { type: 'file', options: [] });
    const ctx = { profile: fakeProfile(), company: 'Globex', hasResume: true, memory: null };
    expect(answerField(field, { ...ctx, hasTranscript: true })).toMatchObject({ status: 'answered', canonicalId: 'transcript' });
    expect(answerField(field, { ...ctx, hasTranscript: false })).toMatchObject({ status: 'needs_input', note: expect.stringContaining('Transcript') });
    expect(answerField(f('cv', 'Resume/CV', { type: 'file', options: [] }), { ...ctx, hasTranscript: true })).toMatchObject({ canonicalId: 'resume' });
  });

  it('reads the cumulative GPA by code', () => {
    expect(extractGpa('Fall 2025 Term GPA: 3.20 ... Cumulative GPA: 3.85 Total credits 60')).toBe('3.85');
    expect(extractGpa('Overall GPA 3.62 / 4.00')).toBe('3.62');
    expect(extractGpa('GPA 4.70 weighted')).toBe('');
    expect(extractGpa('No grades here')).toBe('');
  });

  it('upload, replace and remove: stored under the data dir with the original name, default flag, empty GPA filled', async () => {
    const db = testDb();
    const p = fakeProfile();
    writeProfile(db, { ...p, education: [{ ...p.education[0]!, gpa: '', gpaScale: '' }] });
    const cfg = testConfig();
    const first = await saveTranscript(db, cfg, { filename: 'C:\\fake\\Testy Transcript.pdf', bytes: makePdf('Fake University. Cumulative GPA: 3.85') });
    expect(first).toMatchObject({ gpa: '3.85', gpaFilled: true });
    expect(getProfile(db).data.education[0]).toMatchObject({ gpa: '3.85', gpaScale: '4.0' });
    const row = db.select().from(transcripts).where(eq(transcripts.id, first.id)).get()!;
    expect(row).toMatchObject({ originalName: 'Testy Transcript.pdf', isDefault: true });
    expect(row.filePath.startsWith(path.join(cfg.dataDir, 'transcripts'))).toBe(true);

    // The plan sees it: a transcript field is answered now.
    const id = seedJob(db, [f('tr', 'Unofficial Transcript', { type: 'file', options: [] })]);
    const plan = getApplication(db, id);
    expect(plan.state === 'planned' && plan.fields[0]).toMatchObject({ status: 'answered', canonicalId: 'transcript' });

    const second = await saveTranscript(db, cfg, { filename: 'new.pdf', bytes: makePdf('Overall GPA 3.90') }, { replace: first.id });
    expect(second.gpaFilled).toBe(false); // your GPA is never overwritten
    expect(existsSync(row.filePath)).toBe(false);
    expect(listTranscripts(db)).toMatchObject([{ id: second.id, originalName: 'new.pdf', isDefault: true, gpa: '3.90' }]);

    const app = await buildApp({ db, cfg });
    const file = await app.inject({ method: 'GET', url: `/api/transcripts/${second.id}/file`, headers: HEADERS });
    expect(file.headers['content-type']).toBe('application/pdf');
    expect((await app.inject({ method: 'DELETE', url: `/api/transcripts/${second.id}`, headers: HEADERS })).statusCode).toBe(200);
    expect(listTranscripts(db)).toEqual([]);
    await app.close();
    expect(() => deleteTranscript(db, second.id)).toThrow(/not found/);
    await expect(saveTranscript(db, cfg, { filename: 'x.pdf', bytes: Buffer.from('not a pdf') })).rejects.toThrow(/Only PDF/);
  });
});

describe('settings: AI answers on by default', () => {
  it('an "off" saved before the default changed loads as on; an "off" saved since stays off', () => {
    const cfg = testConfig();
    writeFileSync(path.join(cfg.dataDir, 'settings.json'), JSON.stringify({ contextualAnswers: false, pullWindowDays: 3 }));
    expect(loadConfig({ dataDir: cfg.dataDir })).toMatchObject({ contextualAnswers: true, pullWindowDays: 3 });
    const loaded = loadConfig({ dataDir: cfg.dataDir });
    saveSettings(loaded, EditableSettings.parse({ ...loaded, contextualAnswers: false }));
    expect(loadConfig({ dataDir: cfg.dataDir }).contextualAnswers).toBe(false);
  });
});
