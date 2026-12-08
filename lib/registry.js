'use strict';

const { createCardinalityGuard } = require('./cardinality.js');

// PRM-REG-1, PRM-REG-3, PRM-REG-4, PRM-REG-5: a palette-private Prometheus client Registry with
// ensure-semantics, owner reference counting and deferred removal across deploys.

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const RESERVED_LABELS = new Set(['le', 'quantile']);
const TYPES = Object.freeze(['counter', 'gauge', 'histogram', 'summary']);
const OPERATIONS = Object.freeze({
  counter: Object.freeze(['inc']),
  gauge: Object.freeze(['inc', 'dec', 'set']),
  histogram: Object.freeze(['observe']),
  summary: Object.freeze(['observe'])
});
const INTERNAL_PREFIX = 'redkern_prom_';

/**
 * Validates and normalizes a metric definition coming from a config node.
 * @returns {{ ok: true, value: any } | { ok: false, errors: Array<{ field: string, code: string, message: string }> }}
 */
function normalizeDefinition(input) {
  const errors = [];
  const type = String(input.type || '');
  const name = String(input.name || '').trim();
  const labelNames = Array.isArray(input.labelNames) ? input.labelNames.map((label) => String(label).trim()).filter(Boolean) : [];
  if (!TYPES.includes(type)) errors.push(issue('metricType', 'INVALID_TYPE', `Unsupported metric type "${type}"`));
  if (!METRIC_NAME.test(name)) errors.push(issue('metricName', 'INVALID_NAME', `Metric "${name}" has an invalid Prometheus name`));
  else if (name.startsWith(INTERNAL_PREFIX)) errors.push(issue('metricName', 'RESERVED_NAME', `Metric names starting with ${INTERNAL_PREFIX} are reserved`));
  for (const label of labelNames) {
    if (!LABEL_NAME.test(label) || label.startsWith('__')) errors.push(issue('labelNames', 'INVALID_LABEL', `Label "${label}" has an invalid Prometheus name`));
    else if (RESERVED_LABELS.has(label)) errors.push(issue('labelNames', 'RESERVED_LABEL', `Label "${label}" is reserved by Prometheus`));
  }
  const duplicate = labelNames.find((label, index) => labelNames.indexOf(label) !== index);
  if (duplicate) errors.push(issue('labelNames', 'DUPLICATE_LABEL', `Label "${duplicate}" is declared more than once`));

  const value = {
    type,
    name,
    help: String(input.help || '').trim() || name,
    labelNames,
    maxSeries: input.maxSeries,
    allowlist: input.allowlist || {}
  };
  if (type === 'histogram') {
    const buckets = numberList(input.buckets);
    if (buckets === null) errors.push(issue('buckets', 'INVALID_BUCKETS', 'Buckets must be finite numbers'));
    else if (buckets.length) {
      if (buckets.some((bucket, index) => index > 0 && bucket <= buckets[index - 1])) {
        errors.push(issue('buckets', 'INVALID_BUCKETS', 'Buckets must be strictly increasing'));
      }
      value.buckets = buckets;
    }
  }
  if (type === 'summary') {
    const percentiles = numberList(input.percentiles);
    if (percentiles === null || (percentiles && percentiles.some((p) => p <= 0 || p >= 1))) {
      errors.push(issue('percentiles', 'INVALID_PERCENTILES', 'Percentiles must be numbers between 0 and 1'));
    } else if (percentiles.length) value.percentiles = percentiles;
    const hasMaxAge = input.maxAgeSeconds !== undefined && input.maxAgeSeconds !== null && String(input.maxAgeSeconds).trim() !== '' && Number(input.maxAgeSeconds) !== 0;
    const maxAge = Number(input.maxAgeSeconds);
    const ageBuckets = Number(input.ageBuckets);
    if (hasMaxAge) {
      if (!Number.isSafeInteger(maxAge) || maxAge < 1) errors.push(issue('maxAgeSeconds', 'INVALID_MAX_AGE', 'maxAgeSeconds must be a positive integer'));
      else value.maxAgeSeconds = maxAge;
      if (!Number.isSafeInteger(ageBuckets) || ageBuckets < 1) errors.push(issue('ageBuckets', 'INVALID_AGE_BUCKETS', 'ageBuckets must be a positive integer when maxAgeSeconds is set'));
      else value.ageBuckets = ageBuckets;
    }
  }
  for (const label of Object.keys(value.allowlist)) {
    if (!labelNames.includes(label)) errors.push(issue('allowlist', 'UNKNOWN_LABEL', `Allowlist label "${label}" is not declared on the metric`));
  }
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

function contractOf(definition) {
  return JSON.stringify([
    definition.type,
    definition.labelNames,
    definition.buckets || null,
    definition.percentiles || null,
    definition.maxAgeSeconds || null,
    definition.ageBuckets || null
  ]);
}

/**
 * @param {{ promClient: typeof import('@prometheus-io/client'), warn: (key: string, message: string) => void }} options
 */
function createMetricRegistry({ promClient, warn }) {
  const registry = new promClient.Registry();
  const entries = new Map();
  const dropped = new promClient.Counter({
    name: `${INTERNAL_PREFIX}dropped_series_total`,
    help: 'New label combinations rejected because a metric reached maxSeriesPerMetric.',
    labelNames: ['metric'],
    registers: [registry]
  });

  function construct(definition) {
    const options = {
      name: definition.name,
      help: definition.help,
      labelNames: definition.labelNames,
      registers: [registry]
    };
    if (definition.type === 'counter') return new promClient.Counter(options);
    if (definition.type === 'gauge') return new promClient.Gauge(options);
    if (definition.type === 'histogram') {
      return new promClient.Histogram(definition.buckets ? { ...options, buckets: definition.buckets } : options);
    }
    const summary = { ...options };
    if (definition.percentiles) summary.percentiles = definition.percentiles;
    if (definition.maxAgeSeconds) {
      summary.maxAgeSeconds = definition.maxAgeSeconds;
      summary.ageBuckets = definition.ageBuckets;
    }
    return new promClient.Summary(summary);
  }

  function createEntry(definition) {
    const entry = {
      definition,
      contract: contractOf(definition),
      metric: construct(definition),
      owners: new Set(),
      guard: createCardinalityGuard({
        labelNames: definition.labelNames,
        maxSeries: definition.maxSeries,
        allowlist: definition.allowlist,
        onDrop: () => {
          dropped.inc({ metric: definition.name });
          if (entry.onDrop) for (const listener of entry.onDrop) listener();
        }
      }),
      onDrop: new Set()
    };
    entries.set(definition.name, entry);
    return entry;
  }

  function removeEntry(name) {
    entries.delete(name);
    registry.removeSingleMetric(name);
  }

  return {
    registry,
    /**
     * @returns {{ ok: true, handle: any } | { ok: false, code: string, message: string }}
     */
    ensure(ownerId, definition) {
      let entry = entries.get(definition.name);
      const contract = contractOf(definition);
      if (entry && entry.contract !== contract) {
        if (entry.owners.size > 0 && !(entry.owners.size === 1 && entry.owners.has(ownerId))) {
          return {
            ok: false,
            code: 'CONTRACT_CONFLICT',
            message: `Metric "${definition.name}" is already defined with a different type, labels or buckets`
          };
        }
        warn(`RECREATE:${definition.name}`, `Metric "${definition.name}" changed type, labels or buckets; it was recreated and its series were reset`);
        removeEntry(definition.name);
        entry = undefined;
      }
      if (!entry) entry = createEntry(definition);
      else if (entry.owners.size === 0) entry.guard.update({ maxSeries: definition.maxSeries, allowlist: definition.allowlist });
      else if (Number(entry.guard.limit) !== Number(definition.maxSeries ?? entry.guard.limit)) {
        warn(`LIMIT:${definition.name}`, `Metric "${definition.name}" is shared by config nodes with different maxSeriesPerMetric; the first deployed value is kept`);
      }
      entry.owners.add(ownerId);
      return { ok: true, handle: makeHandle(entry) };
    },
    /** Adds one dropped flow-series occurrence to the shared cardinality counter. */
    recordDroppedSeries(name) {
      dropped.inc({ metric: name });
    },
    /** Marks the owner as gone. The metric stays until sweep() so a redeploy keeps its series (PRM-REG-3). */
    release(ownerId, name) {
      const entry = entries.get(name);
      if (!entry) return false;
      return entry.owners.delete(ownerId);
    },
    /** Removes metrics that no deployed config node owns any more. Called after flows start. */
    sweep() {
      const removed = [];
      for (const [name, entry] of entries) {
        if (entry.owners.size === 0) {
          removeEntry(name);
          removed.push(name);
        }
      }
      return removed;
    },
    has(name) { return entries.has(name); },
    async metrics() { return registry.metrics(); }
  };
}

function makeHandle(entry) {
  const { definition, metric, guard } = entry;
  return {
    name: definition.name,
    type: definition.type,
    labelNames: definition.labelNames,
    supports(operation) {
      return OPERATIONS[definition.type].includes(operation);
    },
    /**
     * @returns {'ok' | 'dropped' | 'unsupported' | 'invalid'}
     */
    write(operation, labels, value) {
      if (!OPERATIONS[definition.type].includes(operation)) return 'unsupported';
      if (!Number.isFinite(value)) return 'invalid';
      if (definition.type === 'counter' && value < 0) return 'invalid';
      const effective = guard.admit(labels);
      if (!effective) return 'dropped';
      if (definition.labelNames.length === 0) metric[operation](value);
      else metric[operation](effective, value);
      return 'ok';
    },
    onDrop(listener) {
      entry.onDrop.add(listener);
      return () => entry.onDrop.delete(listener);
    },
    get series() { return guard.size; }
  };
}

function numberList(value) {
  if (value === undefined || value === null || value === '') return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const items = raw.map((item) => String(item).trim()).filter((item) => item.length > 0);
  const numbers = items.map(Number);
  return numbers.every(Number.isFinite) ? numbers : null;
}

function issue(field, code, message) {
  return { field, code, message };
}

module.exports = { createMetricRegistry, normalizeDefinition, contractOf, numberList, TYPES, OPERATIONS, INTERNAL_PREFIX };
