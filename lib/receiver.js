'use strict';

const { MIMEType } = require('node:util');

// PRM-REG-6: receiver for the kit metrics-source protocol (KIT-MET-1..4).

const REGISTER = 'redkern:metrics:register';
const UNREGISTER = 'redkern:metrics:unregister';
const DISCOVER = 'redkern:metrics:discover';
const SOURCE_TIMEOUT_MS = 5000;
const FAMILY_SUFFIXES = ['_bucket', '_sum', '_count', '_total', '_created', '_info'];

function isPrometheusText004(contentType) {
  if (typeof contentType !== 'string') return false;
  try {
    const type = new MIMEType(contentType);
    return type.essence.toLowerCase() === 'text/plain' && type.params.get('version') === '0.0.4';
  } catch {
    return false;
  }
}

/**
 * Splits Prometheus text 0.0.4 into metric families, keeping HELP/TYPE lines with their samples.
 * @param {string} text
 * @returns {Array<{ name: string, lines: string[] }>}
 */
function splitFamilies(text) {
  const families = [];
  let current;
  const open = (name) => {
    current = { name, lines: [] };
    families.push(current);
  };
  for (const line of String(text).split('\n')) {
    if (line.trim() === '') continue;
    const meta = line.match(/^#\s+(HELP|TYPE)\s+([a-zA-Z_:][a-zA-Z0-9_:]*)/);
    if (meta) {
      if (!current || current.name !== meta[2]) open(meta[2]);
      current.lines.push(line);
      continue;
    }
    if (line.startsWith('#')) {
      if (current) current.lines.push(line);
      continue;
    }
    const sample = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)/);
    if (!sample) continue;
    const name = sample[1];
    if (!current || !belongsTo(name, current.name)) open(name);
    current.lines.push(line);
  }
  return families;
}

function belongsTo(sampleName, familyName) {
  if (sampleName === familyName) return true;
  return FAMILY_SUFFIXES.some((suffix) => sampleName === `${familyName}${suffix}`);
}

/**
 * @param {{ RED: any, warn: (key: string, message: string) => void, warnOnce: (key: string, message: string) => void }} options
 */
function createReceiver({ RED, warn, warnOnce }) {
  const sources = new Map();
  let started = false;

  function onRegister(descriptor) {
    if (!descriptor || typeof descriptor !== 'object') return;
    if (descriptor.version !== 1) {
      warn('SOURCE_VERSION', `Ignored metrics source with unknown version ${String(descriptor.version)}`);
      return;
    }
    if (typeof descriptor.sourceId !== 'string' || typeof descriptor.metrics !== 'function') {
      warn('SOURCE_INVALID', 'Ignored malformed metrics source');
      return;
    }
    if (!isPrometheusText004(descriptor.contentType)) {
      warnOnce(`SOURCE_CONTENT_TYPE:${descriptor.sourceId}`, `Ignored metrics source "${String(descriptor.domain)}": content type must be Prometheus text 0.0.4`);
      return;
    }
    // Re-announcements after discover keep the original order (PRM-REG-6: sources win in declaration order).
    sources.set(descriptor.sourceId, { domain: String(descriptor.domain), metrics: descriptor.metrics });
  }

  function onUnregister(event) {
    if (event && typeof event.sourceId === 'string') sources.delete(event.sourceId);
  }

  return {
    start() {
      if (started) return;
      started = true;
      RED.events.on(REGISTER, onRegister);
      RED.events.on(UNREGISTER, onUnregister);
      RED.events.emit(DISCOVER, { version: 1 });
    },
    stop() {
      if (!started) return;
      started = false;
      RED.events.removeListener(REGISTER, onRegister);
      RED.events.removeListener(UNREGISTER, onUnregister);
      sources.clear();
    },
    get size() { return sources.size; },
    domains() { return [...sources.values()].map((source) => source.domain); },
    /**
     * Appends every source's text after the palette's own output, skipping metric families that are
     * already present. Text is concatenated, not merged with Registry.merge, so palettes may use
     * different Prometheus client versions.
     * @param {string[]} ownTexts texts that always win, in order
     */
    async render(ownTexts) {
      const seen = new Set();
      const parts = [];
      const append = (text, origin) => {
        const kept = [];
        for (const family of splitFamilies(text)) {
          if (seen.has(family.name)) {
            warnOnce(`DUPLICATE:${origin}:${family.name}`, `Metric "${family.name}" from ${origin} duplicates an earlier source and was skipped`);
            continue;
          }
          seen.add(family.name);
          kept.push(...family.lines);
        }
        if (kept.length) parts.push(`${kept.join('\n')}\n`);
      };
      // Fast path for this palette's own client output: every family has a TYPE line, so the names are
      // read without splitting the text, which is the largest part of a scrape. Split only on a collision.
      for (const text of ownTexts) {
        const names = [...text.matchAll(/^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) /gm)].map((match) => match[1]);
        if (names.some((name) => seen.has(name))) {
          append(text, 'prometheus palette');
          continue;
        }
        for (const name of names) seen.add(name);
        if (text.length) parts.push(text.endsWith('\n') ? text : `${text}\n`);
      }
      for (const [sourceId, source] of sources) {
        let text;
        try {
          text = await withTimeout(Promise.resolve().then(() => source.metrics()), SOURCE_TIMEOUT_MS);
        } catch (error) {
          warnOnce(`SOURCE_FAILED:${sourceId}`, `Metrics source "${source.domain}" failed: ${error?.message || 'unknown error'}`);
          continue;
        }
        if (typeof text !== 'string') {
          warnOnce(`SOURCE_NOT_TEXT:${sourceId}`, `Metrics source "${source.domain}" returned a non-text value`);
          continue;
        }
        append(text, `source "${source.domain}"`);
      }
      return parts.join('');
    }
  };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('metrics source timed out'), { code: 'SOURCE_TIMEOUT' })), ms);
      timer.unref?.();
    })
  ]).finally(() => clearTimeout(timer));
}

module.exports = { createReceiver, splitFamilies, isPrometheusText004, REGISTER, UNREGISTER, DISCOVER };
