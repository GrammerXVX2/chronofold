'use strict';

/**
 * Field validation for Chronofold event payloads (zero dependencies).
 * @module server/lib/validate
 */

const MOODS = ['milestone', 'joy', 'idea', 'loss', 'note'];
const TITLE_MAX = 200;
const TEXT_MAX = 2000;
const TAGS_MAX = 12;
const TAG_MAX = 30;
const KNOWN_FIELDS = ['date', 'title', 'text', 'mood', 'tags'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True if s is a real calendar date in YYYY-MM-DD form (leap years honored). */
function isValidDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  if (m < 1 || m > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** True if v is a non-null, non-array object (valid JSON body shape). */
function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Trim tags, drop empties, dedupe case-insensitively keeping first casing.
 * Non-string entries are ignored; limit checks live in validateEvent.
 * @param {unknown[]} arr
 * @returns {string[]}
 */
function normalizeTags(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const tag = item.trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/** Validate date; returns [error, cleaned] where cleaned is undefined if absent. */
function checkDate(raw, partial) {
  if (raw === undefined) return partial ? [null, undefined] : ['date is required'];
  if (!isValidDate(raw)) return ['date must be a real calendar date formatted YYYY-MM-DD'];
  return [null, raw];
}

/** Validate title; required non-empty trimmed 1..200 unless partial and absent. */
function checkTitle(raw, partial) {
  if (raw === undefined) return partial ? [null, undefined] : ['title is required'];
  if (typeof raw !== 'string') return ['title must be a string'];
  const title = raw.trim();
  if (title.length < 1 || title.length > TITLE_MAX) {
    return [`title must be 1-${TITLE_MAX} characters after trimming`];
  }
  return [null, title];
}

/** Validate text; absent/null becomes "", otherwise a string of at most 2000 chars. */
function checkText(raw, partial) {
  if (raw === undefined) return [null, partial ? undefined : ''];
  if (raw === null) return [null, ''];
  if (typeof raw !== 'string') return ['text must be a string'];
  if (raw.length > TEXT_MAX) return [`text must be at most ${TEXT_MAX} characters`];
  return [null, raw];
}

/** Validate mood; defaults to "note" only when absent, never for invalid values. */
function checkMood(raw, partial) {
  if (raw === undefined) return [null, partial ? undefined : 'note'];
  if (!MOODS.includes(raw)) return [`mood must be one of: ${MOODS.join(', ')}`];
  return [null, raw];
}

/** Validate tags; must be an array of strings, <=12 after normalize, each <=30 chars. */
function checkTags(raw, partial) {
  if (raw === undefined) return [null, partial ? undefined : []];
  if (!Array.isArray(raw) || raw.some((t) => typeof t !== 'string')) {
    return ['tags must be an array of strings'];
  }
  const tags = normalizeTags(raw);
  if (tags.length > TAGS_MAX) return [`tags must contain at most ${TAGS_MAX} tags`];
  if (tags.some((t) => t.length > TAG_MAX)) {
    return [`each tag must be at most ${TAG_MAX} characters`];
  }
  return [null, tags];
}

/**
 * Validate an event payload against the Chronofold schema.
 * @param {unknown} input Raw request body.
 * @param {{partial?: boolean}} [opts] partial=true validates only provided fields (PUT).
 * @returns {{ok: true, value: Object, warnings?: string[]} | {ok: false, errors: string[]}}
 */
function validateEvent(input, { partial = false } = {}) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a JSON object'] };
  }

  const warnings = [];
  for (const key of Object.keys(input)) {
    if (!KNOWN_FIELDS.includes(key)) warnings.push(`unknown field "${key}" ignored`);
  }

  const [dateErr, date] = checkDate(input.date, partial);
  const [titleErr, title] = checkTitle(input.title, partial);
  const [textErr, text] = checkText(input.text, partial);
  const [moodErr, mood] = checkMood(input.mood, partial);
  const [tagsErr, tags] = checkTags(input.tags, partial);

  const errors = [dateErr, titleErr, textErr, moodErr, tagsErr].filter(Boolean);
  if (errors.length > 0) return { ok: false, errors };

  const value = {};
  if (date !== undefined) value.date = date;
  if (title !== undefined) value.title = title;
  if (text !== undefined) value.text = text;
  if (mood !== undefined) value.mood = mood;
  if (tags !== undefined) value.tags = tags;

  return warnings.length > 0 ? { ok: true, value, warnings } : { ok: true, value };
}

module.exports = { validateEvent, isValidDate, normalizeTags };
