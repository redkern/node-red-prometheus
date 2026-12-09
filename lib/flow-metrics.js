'use strict';

const HOOK_LABEL = 'redkern-prom-flows';
const SETTINGS_TYPE = 'redkern-prom-exporter';
const DEFAULT_BUCKETS = Object.freeze([0.001, 0.005, 0.025, 0.1, 0.5, 2.5, 10]);
const DEFAULT_NODE_TYPES = Object.freeze(['function', 'http request']);
const SETTINGS_SCHEMA = Object.freeze({
  flowsEnabled: { type: 'bool', default: false },
  flowsLevel: { type: 'enum', values: ['flow', 'node'], default: 'flow' },
  flowsNodeTypes: { type: 'list', default: DEFAULT_NODE_TYPES },
  flowsSampleRate: { type: 'float', min: 0, max: 1, default: 0.01 },
  flowsMaxFlows: { type: 'int', min: 1, default: 500 },
  flowsExclude: { type: 'list', default: [] },
  flowsBuckets: { type: 'list', default: DEFAULT_BUCKETS.map(String) }
});

function readConfig(RED, kit) {
  const settings = kit.readSettings(RED, SETTINGS_TYPE, SETTINGS_SCHEMA);
  const config = {};
  const errors = [];
  for (const [key, schema] of Object.entries(SETTINGS_SCHEMA)) {
    const envName = `REDKERN_PROM_${key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`;
    const env = kit.readEnv(envName);
    const source = env !== undefined && String(env).trim() !== '' ? env : settings[key];
    try {
      config[key] = convert(source === undefined ? schema.default : source, schema);
      if (key === 'flowsBuckets') {
        config[key] = config[key].map((item) => {
          if (item === '') throw new Error('must not contain empty items');
          const number = Number(item);
          if (!Number.isFinite(number)) throw new Error('must contain only finite numbers');
          return number;
        });
      }
    } catch (error) {
      errors.push(`${key}: ${error.message}`);
    }
  }
  if (config.flowsBuckets && (config.flowsBuckets.length === 0 || config.flowsBuckets.some((bucket, index) => bucket <= 0 ||
      (index > 0 && bucket <= config.flowsBuckets[index - 1])))) {
    errors.push('flowsBuckets: must be non-empty, positive and strictly increasing');
  }
  if (config.flowsNodeTypes && (config.flowsNodeTypes.some((type) => type.length === 0) ||
      new Set(config.flowsNodeTypes).size !== config.flowsNodeTypes.length)) {
    errors.push('flowsNodeTypes: values must be non-empty and unique');
  }
  if (config.flowsExclude && config.flowsExclude.some((id) => id.length === 0)) {
    errors.push('flowsExclude: values must not be empty');
  }
  return errors.length ? { ok: false, errors } : {
    ok: true,
    value: {
      enabled: config.flowsEnabled,
      level: config.flowsLevel,
      nodeTypes: config.flowsNodeTypes,
      sampleRate: config.flowsSampleRate,
      maxFlows: config.flowsMaxFlows,
      exclude: new Set(config.flowsExclude),
      buckets: config.flowsBuckets
    }
  };
}

function convert(value, schema) {
  if (schema.type === 'bool') {
    if (value === true || value === 1 || (typeof value === 'string' && /^(true|1)$/i.test(value.trim()))) return true;
    if (value === false || value === 0 || (typeof value === 'string' && /^(false|0)$/i.test(value.trim()))) return false;
    throw new Error('must be true, false, 1 or 0');
  }
  if (schema.type === 'enum') {
    if (typeof value !== 'string' || !schema.values.includes(value)) throw new Error(`must be one of ${schema.values.join(', ')}`);
    return value;
  }
  if (schema.type === 'list') {
    const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : null;
    if (!items || items.some((item) => typeof item !== 'string' && typeof item !== 'number')) throw new Error('must be a comma-separated list');
    return items.map(String).map((item) => item.trim());
  }
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(number)) throw new Error('must be a finite number');
  if (schema.type === 'int' && !Number.isSafeInteger(number)) throw new Error('must be a safe integer');
  if (schema.min !== undefined && number < schema.min) throw new Error(`must be at least ${schema.min}`);
  if (schema.max !== undefined && number > schema.max) throw new Error(`must be at most ${schema.max}`);
  return number;
}

function createFlowMetrics({ RED, promClient, log, warnOnce, config, hasExporter, recordDroppedSeries }) {
  const registry = new promClient.Registry();
  const labelNames = config.level === 'node' ? ['flow_id', 'node_type'] : ['flow_id'];
  const sent = makeCounter('nodered_flow_messages_sent_total', 'Messages sent from nodes in a flow.', ['flow_id']);
  const received = makeCounter('nodered_flow_messages_received_total', 'Messages received by nodes in a flow.', labelNames);
  const completed = makeCounter('nodered_flow_messages_completed_total', 'Messages completed by nodes in a flow.', labelNames);
  const errors = makeCounter('nodered_flow_errors_total', 'Node-RED node errors by flow.', labelNames);
  const lastActivity = new promClient.Gauge({
    name: 'nodered_flow_last_activity_timestamp_seconds',
    help: 'Unix timestamp of the last observed message activity in a flow.',
    labelNames: ['flow_id'],
    registers: [registry]
  });
  const info = new promClient.Gauge({
    name: 'nodered_flow_info',
    help: 'Flow metadata. The value is always 1.',
    labelNames: ['flow_id', 'flow_name', 'folder', 'disabled'],
    registers: [registry]
  });
  const enabled = new promClient.Gauge({
    name: 'redkern_prom_flows_enabled',
    help: 'Whether flow metrics hooks are active.',
    registers: [registry],
    collect() { this.set(active ? 1 : 0); }
  });
  const hookErrors = new promClient.Counter({
    name: 'redkern_prom_flows_hook_errors_total',
    help: 'Exceptions caught while processing flow hooks.',
    registers: [registry]
  });
  const unresolved = new promClient.Counter({
    name: 'redkern_prom_flows_unresolved_total',
    help: 'Flow IDs that could not be resolved from runtime node objects.',
    registers: [registry]
  });
  const duration = config.level === 'node' ? new promClient.Histogram({
    name: 'nodered_flow_node_duration_seconds',
    help: 'Sampled node processing duration in seconds.',
    labelNames: ['flow_id', 'node_type'],
    buckets: config.buckets,
    registers: [registry]
  }) : undefined;

  let active = false;
  let consecutiveErrors = 0;
  let clock = Date.now() / 1000;
  let clockTimer;
  let nodeFlowCache = new WeakMap();
  let nodeMetricCache = new WeakMap();
  let slots = new Map();
  let flowInfo = [];
  let nodesById = new Map();
  let ignoredFlowIds = new Set();
  let overflowFlowIds = new Set();
  const trackedNodeTypes = new Set(config.nodeTypes);
  const sampledStarts = new WeakMap();
  const hooks = RED.hooks;
  const logHandler = { emit: (_event, message) => handleLog(message) };

  function makeCounter(name, help, labels) {
    return new promClient.Counter({
      name, help, labelNames: labels, registers: [registry],
      collect() {
        this.reset();
        for (const slot of slots.values()) {
          if (slot.flowLabels.flow_id === 'other') continue;
          if (name === 'nodered_flow_messages_sent_total') {
            if (slot.sent > 0) this.inc(slot.flowLabels, slot.sent);
          } else {
            for (const counts of slot.nodes.values()) {
              const value = counts[name];
              if (value > 0) this.inc(counts.labels, value);
            }
          }
        }
        const other = slots.get('other');
        if (other) {
          if (name === 'nodered_flow_messages_sent_total') {
            if (other.sent > 0) this.inc(other.flowLabels, other.sent);
          } else {
            for (const counts of other.nodes.values()) {
              const value = counts[name];
              if (value > 0) this.inc(counts.labels, value);
            }
          }
        }
      }
    });
  }

  function createSlot(id) {
    const flowCounts = {
      labels: { flow_id: id },
      nodered_flow_messages_received_total: 0,
      nodered_flow_messages_completed_total: 0,
      nodered_flow_errors_total: 0
    };
    const slot = {
      flowLabels: { flow_id: id },
      flowCounts,
      sent: 0,
      activity: 0,
      nodes: new Map([['flow', flowCounts]])
    };
    if (config.level === 'node') {
      for (const type of config.nodeTypes) addNodeSlot(slot, type);
      addNodeSlot(slot, 'other');
    }
    return slot;
  }

  function addNodeSlot(slot, type) {
    const labels = { flow_id: slot.flowLabels.flow_id, node_type: type };
    slot.nodes.set(type, {
      labels,
      nodered_flow_messages_received_total: 0,
      nodered_flow_messages_completed_total: 0,
      nodered_flow_errors_total: 0
    });
  }

  function updateMetadata(event) {
    const configNodes = Array.isArray(event?.config) ? event.config : event?.config?.flows;
    if (!Array.isArray(configNodes)) {
      warnOnce('FLOWS_CONFIG_UNAVAILABLE', 'Node-RED did not provide flow configuration on flows:started');
      return;
    }
    nodeFlowCache = new WeakMap();
    const tabs = configNodes.filter((item) => item?.type === 'tab');
    const folders = readFolders(configNodes);
    const nextSlots = new Map();
    const nextInfo = [];
    nodesById = new Map();
    ignoredFlowIds = new Set();
    const previousOverflow = overflowFlowIds;
    overflowFlowIds = new Set();
    for (const item of configNodes) {
      if (item && typeof item.id === 'string' && item.z) nodesById.set(item.id, item.z);
    }
    for (const tab of tabs) {
      if (config.exclude.has(tab.id)) {
        ignoredFlowIds.add(tab.id);
        continue;
      }
      if (tab.disabled === true) ignoredFlowIds.add(tab.id);
    }

    const tabsById = new Map(tabs.map((tab) => [tab.id, tab]));
    const selectedIds = [];
    for (const info of flowInfo) {
      if (info.id !== 'other' && tabsById.has(info.id) &&
          !config.exclude.has(info.id) && !selectedIds.includes(info.id)) {
        selectedIds.push(info.id);
      }
    }
    for (const tab of tabs) {
      if (selectedIds.length >= config.maxFlows - 1) break;
      if (!config.exclude.has(tab.id) && !selectedIds.includes(tab.id)) selectedIds.push(tab.id);
    }
    const selected = new Set(selectedIds);
    for (const tab of tabs) {
      if (!selected.has(tab.id)) {
        if (!config.exclude.has(tab.id) && tab.disabled !== true) overflowFlowIds.add(tab.id);
        continue;
      }
      const disabled = tab.disabled === true;
      nextInfo.push({
        id: tab.id,
        name: String(tab.label || tab.name || tab.id),
        folder: folders.get(tab.id) || '',
        disabled
      });
      if (!disabled) nextSlots.set(tab.id, slots.get(tab.id) || createSlot(tab.id));
    }
    nextSlots.set('other', slots.get('other') || createSlot('other'));
    if (overflowFlowIds.size > 0) nextInfo.push({ id: 'other', name: 'other', folder: '', disabled: false });
    for (const id of overflowFlowIds) {
      if (previousOverflow.has(id)) continue;
      const nodeSeries = config.level === 'node' ? config.nodeTypes.length + 1 : 1;
      const metricSeries = [
        ['nodered_flow_messages_sent_total', 1],
        ['nodered_flow_messages_received_total', nodeSeries],
        ['nodered_flow_messages_completed_total', nodeSeries],
        ['nodered_flow_errors_total', nodeSeries],
        ['nodered_flow_last_activity_timestamp_seconds', 1],
        ['nodered_flow_info', 1],
        ['nodered_flow_node_duration_seconds', config.level === 'node' ? config.nodeTypes.length : 0]
      ];
      for (const [name, count] of metricSeries) {
        for (let index = 0; index < count; index += 1) recordDroppedSeries(name);
      }
    }
    slots = nextSlots;
    flowInfo = nextInfo;
  }

  function record(slot, counter, nodeType) {
    if (config.level === 'flow') {
      const counts = slot.flowCounts;
      counts[counter] += 1;
      if (slot.activity !== clock) slot.activity = clock;
      return counts;
    }
    return recordNode(slot, counter, nodeType);
  }

  function recordNode(slot, counter, nodeType) {
    const type = trackedNodeTypes.has(nodeType) ? nodeType : 'other';
    return recordNodeType(slot, counter, type);
  }

  function recordNodeType(slot, counter, type) {
    const counts = slot.nodes.get(type);
    counts[counter] += 1;
    if (slot.activity !== clock) slot.activity = clock;
    return counts;
  }

  function recordNodeEvent(slot, node, counter) {
    let cached = nodeMetricCache.get(node);
    if (!cached || cached.slot !== slot || cached.nodeType !== node.type) {
      const nodeType = node.type;
      const tracked = trackedNodeTypes.has(nodeType);
      cached = {
        slot,
        nodeType,
        tracked,
        counts: slot.nodes.get(tracked ? nodeType : 'other')
      };
      nodeMetricCache.set(node, cached);
    }
    cached.counts[counter] += 1;
    if (slot.activity !== clock) slot.activity = clock;
    return cached;
  }

  function cacheSlot(node, id) {
    const slot = slots.get(id);
    nodeFlowCache.set(node, slot === undefined ? null : slot);
    return slot;
  }

  function resolveSlot(node) {
    if (!node || typeof node !== 'object') return undefined;
    const cached = nodeFlowCache.get(node);
    if (cached !== undefined) return cached;
    let current = node._flow;
    while (current && !current.isGlobalFlow) {
      if (!current.parent || current.parent.isGlobalFlow) {
        const slot = slots.get(current.id);
        if (slot) {
          nodeFlowCache.set(node, slot);
          return slot;
        }
        if (overflowFlowIds.has(current.id)) {
          return cacheSlot(node, 'other');
        }
        break;
      }
      current = current.parent;
    }
    if (typeof node.z === 'string' && ignoredFlowIds.has(node.z)) {
      nodeFlowCache.set(node, null);
      return undefined;
    }
    if (typeof node.z === 'string' && overflowFlowIds.has(node.z)) return cacheSlot(node, 'other');
    const z = typeof node.z === 'string' ? node.z : nodesById.get(node.id);
    if (!z) {
      nodeFlowCache.set(node, null);
      return undefined;
    }
    const slot = slots.get(z);
    if (slot) {
      nodeFlowCache.set(node, slot);
      warnOnce(`FLOWS_UNRESOLVED_FLOW:${node.id}`, `Resolved flow ID from node.z for node "${node.id}"`);
      return slot;
    }
    unresolved.inc();
    warnOnce(`FLOWS_UNRESOLVED_FLOW:${node.id}`, `Could not resolve a flow for node "${node.id}"; recording it under flow_id="other"`);
    return cacheSlot(node, 'other');
  }

  function onSend(events) {
    if (!Array.isArray(events)) return;
    for (const event of events) {
      const node = event?.source?.node;
      const slot = resolveSlot(node);
      if (slot) {
        slot.sent += 1;
        if (slot.activity !== clock) slot.activity = clock;
      }
    }
  }

  function onReceiveFlow(event) {
    const slot = resolveSlot(event?.destination?.node);
    if (!slot) return;
    slot.flowCounts.nodered_flow_messages_received_total += 1;
    if (slot.activity !== clock) slot.activity = clock;
  }

  function onReceiveNode(event) {
    const node = event?.destination?.node;
    const slot = resolveSlot(node);
    if (!slot) return;
    const nodeState = recordNodeEvent(slot, node, 'nodered_flow_messages_received_total');
    if (duration && nodeState.tracked && event?.msg && typeof event.msg === 'object' &&
        config.sampleRate > 0 && (config.sampleRate === 1 || Math.random() < config.sampleRate)) {
      let starts = sampledStarts.get(node);
      if (!starts) {
        starts = new WeakMap();
        sampledStarts.set(node, starts);
      }
      starts.set(event.msg, { startedAt: process.hrtime.bigint(), flowId: slot.flowLabels.flow_id, nodeType: nodeState.nodeType });
    }
  }

  function onCompleteFlow(event) {
    const slot = resolveSlot(event?.node?.node);
    if (!slot) return;
    slot.flowCounts.nodered_flow_messages_completed_total += 1;
    if (slot.activity !== clock) slot.activity = clock;
  }

  function onCompleteNode(event) {
    const node = event?.node?.node;
    const slot = resolveSlot(node);
    if (!slot) return;
    recordNodeEvent(slot, node, 'nodered_flow_messages_completed_total');
    if (duration) {
      const starts = event?.msg && typeof event.msg === 'object' ? sampledStarts.get(node) : undefined;
      const started = starts?.get(event.msg);
      if (started) {
        starts.delete(event.msg);
        duration.observe({ flow_id: started.flowId, node_type: started.nodeType },
          Number(process.hrtime.bigint() - started.startedAt) / 1e9);
      }
    }
  }

  const onReceive = config.level === 'flow' ? onReceiveFlow : onReceiveNode;
  const onComplete = config.level === 'flow' ? onCompleteFlow : onCompleteNode;

  function handleLog(message) {
    if (!message || message.level !== RED.log?.ERROR) return;
    if (!message.z || typeof message.id !== 'string') return;
    const flowId = slots.has(message.z) ? message.z : 'other';
    const slot = slots.get(flowId);
    if (!slot) return;
    record(slot, 'nodered_flow_errors_total', message.type);
  }

  function onFlowsStarted(event) {
    try {
      updateMetadata(event);
      if (!hasExporter()) {
        warnOnce('FLOWS_NO_EXPORTER', 'Flow metrics are enabled; metrics are exposed only when the redkern-prom-exporter is active');
      }
      consecutiveErrors = 0;
    } catch (error) {
      captureError(error);
    }
  }

  function captureError(error) {
    hookErrors.inc();
    consecutiveErrors += 1;
    log.error(error instanceof Error ? error.message : String(error), { key: 'FLOWS_HOOK_ERROR' });
    if (consecutiveErrors >= 100) disable('FLOWS_DISABLED_AFTER_ERRORS');
  }

  function safe(callback) {
    return function flowHook(event) {
      try {
        callback(event);
        if (consecutiveErrors !== 0) consecutiveErrors = 0;
      } catch (error) {
        captureError(error);
      }
    };
  }

  const hooksByName = {
    'onSend.redkern-prom-flows': safe(onSend),
    'onReceive.redkern-prom-flows': safe(onReceive),
    'onComplete.redkern-prom-flows': safe(onComplete)
  };

  function disable(reason) {
    if (!active) return;
    active = false;
    try {
      hooks.remove(`*.${HOOK_LABEL}`);
    } catch (error) {
      log.error(error instanceof Error ? error.message : String(error), { key: 'FLOWS_HOOK_REMOVE_FAILED' });
    }
    try {
      RED.events?.removeListener?.('flows:started', onFlowsStarted);
    } catch (error) {
      log.error(error instanceof Error ? error.message : String(error), { key: 'FLOWS_EVENT_REMOVE_FAILED' });
    }
    try {
      RED.log?.removeHandler?.(logHandler);
    } catch (error) {
      log.error(error instanceof Error ? error.message : String(error), { key: 'FLOWS_LOG_REMOVE_FAILED' });
    }
    if (clockTimer) clearInterval(clockTimer);
    clockTimer = undefined;
    log.error('Flow metrics hooks were disabled after repeated errors', { key: reason });
  }

  function start() {
    if (!config.enabled) return;
    if (!hooks || typeof hooks.add !== 'function' || typeof hooks.remove !== 'function') {
      log.error('Node-RED Hooks API is unavailable; flow metrics are disabled', { key: 'FLOWS_HOOKS_UNAVAILABLE' });
      return;
    }
    try {
      for (const [name, callback] of Object.entries(hooksByName)) hooks.add(name, callback);
      active = true;
      RED.events?.on?.('flows:started', onFlowsStarted);
      RED.log?.addHandler?.(logHandler);
      clockTimer = setInterval(() => { clock = Date.now() / 1000; }, 1000);
      clockTimer.unref?.();
      return;
    } catch (error) {
      try {
        hooks.remove(`*.${HOOK_LABEL}`);
      } catch (cleanupError) {
        log.error(cleanupError instanceof Error ? cleanupError.message : String(cleanupError), { key: 'FLOWS_HOOK_REMOVE_FAILED' });
      }
      active = false;
      log.error(error instanceof Error ? error.message : String(error), { key: 'FLOWS_HOOKS_REGISTER_FAILED' });
    }
  }

  function readFolders(configNodes) {
    const layoutNode = configNodes.find((item) => item?.type === 'redkern-flow-folders-layout');
    let layout = layoutNode?.layout;
    if (typeof layout === 'string') {
      try { layout = JSON.parse(layout); } catch { return new Map(); }
    }
    if (!layout || layout.version !== 1 || !layout.tabs || typeof layout.tabs !== 'object') return new Map();
    return new Map(Object.entries(layout.tabs).map(([id, value]) => [id, typeof value?.path === 'string' ? value.path : '']));
  }

  function collectInfo() {
    info.reset();
    for (const item of flowInfo) {
      info.set({
        flow_id: item.id,
        flow_name: item.name,
        folder: item.folder,
        disabled: String(item.disabled)
      }, 1);
    }
  }

  function collectActivity() {
    lastActivity.reset();
    for (const slot of slots.values()) {
      if (slot.activity > 0) lastActivity.set(slot.flowLabels, slot.activity);
    }
  }

  info.collect = collectInfo;
  lastActivity.collect = collectActivity;
  start();

  return {
    registry,
    enabled: config.enabled,
    hooksActive: () => active,
    onFlowsStarted,
    async metrics() { return registry.metrics(); },
    stop: () => disable('FLOWS_STOPPED')
  };
}

module.exports = { createFlowMetrics, readConfig, convert, DEFAULT_BUCKETS, DEFAULT_NODE_TYPES, HOOK_LABEL };
