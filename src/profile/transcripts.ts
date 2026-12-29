import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { desc, eq, ne } from 'drizzle-orm';
import type { Db } from '../db/client';
import { transcripts } from '../db/schema';
import type { AppConfig } from '../config';
import { pdfToText } from '../pdf';
import { MAX_RESUME_BYTES, UserError } from './resumes';
import { getProfile, writeProfile } from './service';

/**
 * School transcripts (Profile › Education › Transcript). Stored like resumes: the PDF under <DATA_DIR>/transcripts with
 * the original file name kept for the upload, one default. A form's file field whose label mentions a transcript gets
 * the default one. Never sent to a model: the GPA is read from the text layer by code only.
 */

export type TranscriptRow = { id: number; originalName: string; isDefault: boolean; createdAt: number; gpa: string };

export function transcriptsDir(cfg: Pick<AppConfig, 'dataDir'>) {
  return path.join(cfg.dataDir, 'transcripts');
}

/**
 * The cumulative GPA printed on a transcript, by code: "Cumulative GPA: 3.85", "Overall GPA 3.62 / 4.00",
 * "GPA (cumulative) 3.9". A labelled cumulative or overall value wins over a term GPA; out of range is ignored.
 */
export function extractGpa(text: string): string {
  const t = text.replace(/\s+/g, ' ');
  const num = '([0-4]\\.\\d{1,3})';
  const tries = [
    new RegExp(`\\b(?:cumulative|overall|career|total|institutional)\\s+(?:gpa|grade point average)\\b[^0-9]{0,20}${num}`, 'gi'),
    new RegExp(`\\b(?:gpa|grade point average)\\s*\\((?:cumulative|overall)\\)[^0-9]{0,20}${num}`, 'gi'),
    new RegExp(`\\b(?:gpa|grade point average)\\b[^0-9]{0,12}${num}`, 'gi'),
  ];
  for (const re of tries) {
    // The last match: transcripts list the cumulative total after the terms.
    const all = [...t.matchAll(re)].map((m) => m[1]!).filter((v) => Number(v) > 0 && Number(v) <= 4.0);
    if (all.length) return all[all.length - 1]!;
  }
  return '';
}

export function listTranscripts(db: Db): TranscriptRow[] {
  return db
    .select({ id: transcripts.id, originalName: transcripts.originalName, isDefault: transcripts.isDefault, createdAt: transcripts.createdAt, gpa: transcripts.gpa })
    .from(transcripts)
    .orderBy(desc(transcripts.createdAt))
    .all();
}

export function getTranscript(db: Db, id: number) {
  const row = db.select().from(transcripts).where(eq(transcripts.id, id)).get();
  if (!row) throw new UserError('Transcript not found.', 404);
  return row;
}

/**
 * Save a transcript PDF. `replace`: the transcript it replaces (its file is deleted, and the new one takes its default
 * flag). An empty GPA in your current education entry is filled from the transcript's GPA (by code), if one is found.
 */
export async function saveTranscript(db: Db, cfg: Pick<AppConfig, 'dataDir'>, file: { filename: string; bytes: Buffer }, opts: { replace?: number } = {}) {
  if (file.bytes.length > MAX_RESUME_BYTES) throw new UserError('Transcript must be 10 MB or smaller.');
  if (file.bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new UserError('Only PDF transcripts are supported.');
  const old = opts.replace !== undefined ? getTranscript(db, opts.replace) : null;
  const dir = transcriptsDir(cfg);
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${randomUUID()}.pdf`);
  writeFileSync(filePath, file.bytes);
  const gpa = extractGpa(await pdfToText(file.bytes).catch(() => ''));
  const isDefault = old ? old.isDefault : db.select({ id: transcripts.id }).from(transcripts).limit(1).all().length === 0;
  const row = db
    .insert(transcripts)
    .values({ filePath, originalName: path.basename(file.filename).slice(0, 200), isDefault, gpa })
    .returning({ id: transcripts.id })
    .get();
  if (old) {
    db.delete(transcripts).where(eq(transcripts.id, old.id)).run();
    rmSync(old.filePath, { force: true });
  }
  let gpaFilled = false;
  const { data: profile } = getProfile(db);
  const current = profile.education[0];
  if (gpa && current && !current.gpa.trim()) {
    writeProfile(db, { ...profile, education: [{ ...current, gpa, gpaScale: current.gpaScale || '4.0' }, ...profile.education.slice(1)] });
    gpaFilled = true;
  }
  return { id: row.id, gpa, gpaFilled };
}

export function setDefaultTranscript(db: Db, id: number) {
  getTranscript(db, id);
  db.transaction((tx) => {
    tx.update(transcripts).set({ isDefault: false }).where(ne(transcripts.id, id)).run();
    tx.update(transcripts).set({ isDefault: true }).where(eq(transcripts.id, id)).run();
  });
}

export function deleteTranscript(db: Db, id: number) {
  const row = getTranscript(db, id);
  db.delete(transcripts).where(eq(transcripts.id, id)).run();
  rmSync(row.filePath, { force: true });
  if (row.isDefault) {
    const next = db.select({ id: transcripts.id }).from(transcripts).orderBy(desc(transcripts.createdAt)).limit(1).get();
    if (next) db.update(transcripts).set({ isDefault: true }).where(eq(transcripts.id, next.id)).run();
  }
}
