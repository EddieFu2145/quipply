import { z } from 'zod';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { applyContextAnswers } from '../db/schema';
import type { LlmClient } from '../llm/client';
import { loadPrompt, structured } from '../llm/structured';
import type { FieldType, FormField, PlannedField } from '../shared/apply';
import type { Profile } from '../shared/profile';
import { derivedCountry } from './catalog';
import { contextKey } from './context-key';

/**
 * AI answers (brief 05 decision 10, extended Dec 1): for questions the catalog can't answer from your profile, one
 * model call, started by your click (Suggest, or Finish & submit), answers from a WHITELIST of non-sensitive facts only:
 * - multiple choice: picks one of the field's own options (code checks it exists word for word) or "not applicable":
 *   situational location questions, logistics yes/no (relocation, on-site, "able to work from NYC"), desired
 *   compensation and "how did you hear about us";
 * - short text (at most two sentences, no long-form questions): code checks the length, and that every number in it
 *   is one of your facts, so nothing is invented.
 * Every answer is marked "AI-chosen, review", and automatic submit refuses it unless Settings › Applying allows
 * AI-chosen answers. Never for sensitive or attestation questions, cover letters or essays.
 */

/*
 * apply-context@2 (2026-12-01): short text answers, logistics yes/no, compensation and "how did you hear"; the facts
 * gain onsite, commute, preferred locations, desired compensation and how you heard.
 */
export const CONTEXT_PROMPT_VERSION = 'apply-context@2';
/** Questions per call: one click, one call. */
export const MAX_CONTEXT_QUESTIONS = 30;
const MAX_OPTIONS = 40;
/** A short text answer: two sentences, one line, this many characters at most. */
export const MAX_TEXT_ANSWER = 300;

/** Catalog questions whose answer is situational: when your profile can't answer them, the model may, from the facts. */
const CONTEXTUAL_CATALOG = new Set(['location', 'city', 'state', 'country', 'relocate', 'onsite', 'commute', 'desired_compensation', 'heard_about']);
const OPTION_TYPES = new Set<FieldType>(['select', 'multiselect', 'radio', 'checkbox']);
const TEXT_TYPES = new Set<FieldType>(['text', 'textarea']);
/** Written answers that stay with you: cover letters, essays, motivation, experience. */
const LONG_FORM =
  /cover letter|essay|\bwhy\b|describe|tell us|tell me|explain|elaborate|share (?:a|an|your|with)|example|walk us|what (?:interests|excites|motivates|draws|attracts)|motivat|about yourself|project|challenge|accomplish|achievement|experience with|additional information|anything else|summary|statement/;

/** Compensation and "how did you hear" questions, by wording (normalized label). */
const COMPENSATION = /salary|compensation|\bpay\b|wage|hourly rate|\bstipend\b/;
const HEARD = /how (?:did )?(?:you )?(?:hear|find out|learn|find)|where did you (?:hear|find)|referral source|source of (?:application|referral)/;

export const ContextResponse = z.object({
  answers: z.array(
    z.object({
      ref: z.string(),
      option: z.string().nullable(),
      text: z.string().nullable(),
      notApplicable: z.boolean(),
      notAFit: z.boolean(),
      reason: z.string(),
    }),
  ),
});
export type ContextResponse = z.infer<typeof ContextResponse>;

/**
 * The only profile values that ever reach the model in the apply path. Nothing else: no name, contact details, links,
 * school, GPA, work authorization or EEO answers.
 */
export type ContextFacts = {
  city: string;
  state: string;
  country: string;
  relocate: string;
  remotePreference: string;
  graduationDate: string;
  earliestStart: string;
  targetTerms: string[];
  currentStudent: string;
  /** Standard answers › on-site and commute (yes / no / empty). */
  onsite: string;
  commute: string;
  /** Preferences › locations you'd work in. */
  preferredLocations: string[];
  /** Standard answers › desired compensation, else Preferences › minimum pay. Empty: compensation waits for you. */
  desiredCompensation: string;
  /** Standard answers › how you heard. Empty: "how did you hear" waits for you. */
  heardAbout: string;
};

export function contextFacts(p: Profile, now = Date.now()): ContextFacts {
  const grad = p.education[0]?.graduation ?? '';
  const [y, m] = grad.split('-').map(Number);
  const student = grad ? (new Date(y!, (m ?? 6) - 1, 28).getTime() >= now ? 'yes' : 'no') : '';
  const relocate = p.standardAnswers.relocate || (p.preferences.relocate === 'some' ? 'depends on the location' : p.preferences.relocate);
  return {
    city: p.contact.city.trim(),
    state: p.contact.state.trim(),
    country: derivedCountry(p)?.value ?? '',
    relocate,
    remotePreference: p.preferences.remoteOk ? 'open to remote work' : '',
    graduationDate: grad,
    earliestStart: p.standardAnswers.earliestStart || p.standardAnswers.internshipStart,
    targetTerms: p.preferences.terms,
    currentStudent: student,
    onsite: p.standardAnswers.onsite,
    commute: p.standardAnswers.commute,
    preferredLocations: p.preferences.locations,
    desiredCompensation: (p.standardAnswers.desiredCompensation || p.preferences.minPay).trim(),
    heardAbout: p.standardAnswers.heardAbout.trim(),
  };
}

/** Whether a planned field may get an AI answer. */
export function contextEligible(f: Pick<PlannedField, 'type' | 'options' | 'sensitive' | 'attestation' | 'status' | 'canonicalId' | 'source'> & { label?: string }): boolean {
  if (f.sensitive || f.attestation) return false;
  if (f.status === 'answered' && f.source !== 'agent') return false;
  if (f.status !== 'needs_input' && f.status !== 'answered') return false;
  if (f.canonicalId && !CONTEXTUAL_CATALOG.has(f.canonicalId)) return false;
  if (OPTION_TYPES.has(f.type)) return f.options.length > 0;
  if (TEXT_TYPES.has(f.type)) return f.options.length === 0 && !LONG_FORM.test((f.label ?? '').toLowerCase());
  return false;
}

/** Text from a job site, fenced as data; fence markers inside it are removed so it can't close the fence. */
const fence = (s: string) => `<data>\n${s.replace(/<\/?data>/gi, '')}\n</data>`;

export type ContextItem = { ref: string; label: string; norm: string; options: FormField['options']; type?: FieldType; canonicalId?: string };

export function buildContextRequest(items: ContextItem[], facts: ContextFacts): string {
  const qs = items.map((i) =>
    i.options.length
      ? { ref: i.ref, kind: 'choose', question: i.label, options: i.options.slice(0, MAX_OPTIONS).map((o) => o.label) }
      : { ref: i.ref, kind: 'short text', question: i.label },
  );
  return [
    'Facts about the applicant (the only facts you have; empty means unknown):',
    JSON.stringify(facts),
    '',
    'Questions (ref, kind, question, options):',
    fence(JSON.stringify(qs)),
  ].join('\n');
}

/**
 * A short text answer code accepts: one line, at most two sentences and MAX_TEXT_ANSWER characters, and every number
 * in it appears in the facts (so no salary, date or count is invented).
 */
export function validShortText(text: string, facts: ContextFacts): boolean {
  const t = text.trim();
  if (!t || t.length > MAX_TEXT_ANSWER || /[\r\n]/.test(t)) return false;
  const sentences = t.split(/[.!?]+(?:\s+|$)/).filter((s) => s.trim());
  if (sentences.length > 2) return false;
  const known = JSON.stringify(facts);
  return (t.match(/\d+/g) ?? []).every((n) => known.includes(n));
}

export type ContextOutcome = { asked: number; chosen: number; notApplicable: number; rejected: number; notAFit: number };

/**
 * One model call for these questions (deduplicated by question + options). Each validated answer is stored by
 * question + options, so every job with the same question picks it up on its next plan. Your click starts it.
 */
export async function suggestContextAnswers(db: Db, llm: { client: LlmClient; model: string }, profile: Profile, all: ContextItem[]): Promise<ContextOutcome> {
  const byKey = new Map<string, ContextItem>();
  for (const i of all) {
    const k = contextKey(i.norm, i.options);
    if (!byKey.has(k)) byKey.set(k, { ...i, ref: `q${byKey.size + 1}` });
  }
  const items = [...byKey.entries()].slice(0, MAX_CONTEXT_QUESTIONS);
  const out: ContextOutcome = { asked: items.length, chosen: 0, notApplicable: 0, rejected: 0, notAFit: 0 };
  if (items.length === 0) return out;
  const facts = contextFacts(profile);
  const res = await structured({
    db,
    client: llm.client,
    action: 'apply_context',
    model: llm.model,
    promptVersion: CONTEXT_PROMPT_VERSION,
    system: loadPrompt(CONTEXT_PROMPT_VERSION),
    userText: buildContextRequest(
      items.map(([, i]) => i),
      facts,
    ),
    schema: ContextResponse,
    maxTokens: 3000,
  });
  for (const [key, item] of items) {
    const a = res.data.answers.find((x) => x.ref === item.ref);
    if (!a) continue;
    const option = checkedAnswer(item, a, facts);
    if (option === undefined) {
      out.rejected++;
      continue;
    }
    if (option === null) out.notApplicable++;
    else out.chosen++;
    if (a.notAFit) out.notAFit++;
    const values = { contextKey: key, label: item.label, option, reason: a.reason.trim().slice(0, 200) || 'no reason given', notAFit: a.notAFit, model: res.model, promptVersion: CONTEXT_PROMPT_VERSION };
    db.insert(applyContextAnswers).values(values).onConflictDoUpdate({ target: applyContextAnswers.contextKey, set: { ...values, updatedAt: Date.now() } }).run();
  }
  return out;
}

/** Code decides: the stored answer (an option word for word, or checked short text), null for "not applicable", undefined to refuse. */
function checkedAnswer(item: ContextItem, a: ContextResponse['answers'][number], facts: ContextFacts): string | null | undefined {
  const picked = item.options.length ? a.option : a.text;
  if (a.notApplicable || picked === null || !picked.trim()) return null;
  // Never invented: compensation and "how did you hear" need your own fact first (dropdowns have no catalog id, so by wording too).
  if ((item.canonicalId === 'desired_compensation' || COMPENSATION.test(item.norm)) && !facts.desiredCompensation) return undefined;
  if ((item.canonicalId === 'heard_about' || HEARD.test(item.norm)) && !facts.heardAbout) return undefined;
  if (item.options.length) return item.options.find((o) => o.label.trim() === picked.trim())?.label ?? undefined;
  return validShortText(picked, facts) ? picked.trim() : undefined;
}

/** Forget an AI-chosen answer (you answered it yourself, or want it asked again). */
export function clearContextAnswer(db: Db, key: string) {
  db.delete(applyContextAnswers).where(eq(applyContextAnswers.contextKey, key)).run();
}
