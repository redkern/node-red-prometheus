# @redkern/node-red-prometheus

Prometheus metrics for Node-RED flows: counters, gauges, histograms and summaries with a per-metric cardinality limit,
a palette-private registry and a configurable `/metrics` endpoint. It also collects the metrics of the other redkern
palettes (gateway, snowflake, redis, kafka, scheduler) into the same endpoint.

Successor of `@yroshcha/node-red-contrib-nodered-metrics` (no automatic migration).

Pre-releases remain GitHub Release tarballs.

## Requirements

- Node.js 22, 24 or 26+
- Node-RED 4.1 or 5.x
- Prometheus 2.x or 3.x

## Install

```sh
cd ~/.node-red
npm install @redkern/node-red-prometheus
```

Pre-release from a GitHub Release tarball:

```sh
npm install https://github.com/redkern/node-red-prometheus/releases/download/v1.0.0-rc.1/redkern-node-red-prometheus-1.0.0-rc.1.tgz
```

## Nodes

| Node | Purpose |
| --- | --- |
| `redkern-prom-metric-config` (config) | One metric: type, Prometheus name, labels, buckets or percentiles, `maxSeriesPerMetric`, label allowlists |
| `redkern-prom-metric` | Writes the metric for each message (`inc`, `dec`, `set`, `observe`, `startTimer`, `stopTimer`) and forwards the message unchanged |
| `redkern-prom-exporter` | Serves aggregated metrics on the Node-RED HTTP port, dedicated port, or admin API |

See `examples/` (Import > Examples > @redkern/node-red-prometheus in the editor).

### Writing metrics

- Types: counter (optionally with a companion `<name without _total>_duration_seconds` histogram), gauge, histogram,
  summary (PRM-MET-1).
- Values and labels come from `msg`, `flow`, `global`, `env`, `num` or `str` (PRM-MET-3). JSONata is not supported.
- `step` (node name), `status` (default `success`) and `process` (flow tab name) are filled automatically when the
  metric declares them (PRM-MET-4).
- `startTimer` stores a timestamp in `msg.redkern.prom.timers[<key>]`; `stopTimer` observes the elapsed seconds and
  removes the key, so a part of a flow is timed without function nodes (PRM-MET-2).
- The node never stops the flow. A failed write (missing label, non-numeric value, unsupported action) is logged once
  per node and the message is still sent (PRM-MET-6).

### Cardinality

Each metric accepts at most `maxSeriesPerMetric` label combinations (default 1000). Existing series keep updating;
new ones above the limit are dropped, counted in `redkern_prom_dropped_series_total{metric}` and the metric node turns
yellow (PRM-CARD-1..3). An allowlist per label maps unknown values to `other` (PRM-CARD-4).

### Registry semantics

- Metrics live in the palette's own `@prometheus-io/client` registry; the global registry is untouched (PRM-REG-1).
- Config nodes with the same name and the same type, labels and buckets share one metric. Same name with a different
  contract: the second config node's metric nodes are red (PRM-REG-5).
- Redeploying without changes keeps all series and counters (PRM-REG-3). Changing type, labels or buckets recreates the
  metric with a warning; its series restart from zero (PRM-REG-4).

### Exporter

| Setting | Source | Default |
| --- | --- | --- |
| Port | `REDKERN_PROM_INTERNAL_PORT` or `redkernPromExporterInternalPort` in settings.js | 9550 |
| Token | `REDKERN_PROM_METRICS_TOKEN` or `redkernPromExporterMetricsToken` | optional; required for Bearer auth or dedicated port |
| Palette switch | `REDKERN_PROM_ENABLED` or `redkernPromExporterEnabled` | `true` |

- **Node-RED HTTP port** (default): `GET http://<pod>:1880/redkernMetrics`; the path is configurable on the exporter node and
  defaults to `/redkernMetrics`. Select **None** or **Bearer token** authentication. Bearer auth uses
  `REDKERN_PROM_METRICS_TOKEN` or `redkernPromExporterMetricsToken` in settings.js. With no auth, anyone who can reach
  the endpoint can read metrics; restrict it with a private network, firewall, or ingress policy.
- **Dedicated port**: the `@redkern/node-red-kit` internal listener, `GET http://<pod>:9550/redkern/prom/metrics`.
  This mode always uses `Authorization: Bearer <token>`; the token must be 32-4096 printable characters and cannot be
  reused by other route classes. Without it the exporter is red; an invalid token or port disables the palette (kit rule).
- **Admin API** mode (PRM-EXP-2, PRM-EXP-3): the Node-RED port itself, `GET <httpAdminRoot>/redkern/prom/metrics`
  with permission `redkern.prom.read`; requires `adminAuth`, answers 503 when no exporter is active. The body is the
  0.0.4 text format served as `text/plain` (see `docs/spec.md`, deviation В2).
- One exporter per instance; a second one is red and opens no port (PRM-EXP-5).
- **Default metrics** (PRM-DEF-1..3): process, heap, GC, event loop, V8 heap limit
  (`nodered_nodejs_heap_size_limit_bytes`) and active editor comms connections
  (`nodered_editor_comms_clients`) with the `nodered_` prefix, plus `nodered_flows_deploy_total` and the oldest active
  editor connection age (`nodered_editor_comms_client_age_seconds`). The comms metrics do not expose client or session
  IDs; `RedkernEditorCommsClientTooOld` alerts when a connection exceeds 24 hours. The optional `host` label is off
  by default (Kubernetes SD already adds `pod`).
- **Other palettes** (PRM-REG-6, PRM-REG-7): redkern palettes announce their metrics over `RED.events`; they appear in
  this `/metrics` and the palettes stop needing their own scrape ports. A duplicate metric name is served once (this
  palette first, then sources in announcement order) with a warning. Without this palette each one keeps serving its
  own port, with the same metric names.
- `includeGlobalRegistry` adds the global registry of this palette's own client copy (PRM-REG-2).

### Automatic flow metrics (1.1.0)

Flow metrics observe Node-RED runtime hooks; no metric nodes, flow edits or deploy are required. Collection is disabled
by default. Set these environment variables (or the matching `redkernPromExporterFlows*` settings in `settings.js`)
and restart Node-RED to enable it (PRM-FLW-2):

| Environment variable | Default | Description |
| --- | --- | --- |
| `REDKERN_PROM_FLOWS_ENABLED` | `false` | Enable hook-based collection |
| `REDKERN_PROM_FLOWS_LEVEL` | `flow` | `node` adds `node_type` breakdowns and sampled duration |
| `REDKERN_PROM_FLOWS_NODE_TYPES` | `function,http request` | Types eligible for detailed labels and duration |
| `REDKERN_PROM_FLOWS_SAMPLE_RATE` | `0.01` | Fraction of eligible messages timed; range `0..1` |
| `REDKERN_PROM_FLOWS_MAX_FLOWS` | `500` | Maximum number of `flow_id` values, including reserved `other` |
| `REDKERN_PROM_FLOWS_EXCLUDE` | empty | Comma-separated tab IDs excluded from collection |
| `REDKERN_PROM_FLOWS_BUCKETS` | `0.001,0.005,0.025,0.1,0.5,2.5,10` | Duration histogram buckets in seconds |

The dedicated `/metrics` exporter is still required to scrape these metrics. Hook collection itself does not depend on
an exporter node. Invalid flow settings disable only flow metrics and are logged as `FLOWS_CONFIG_INVALID`.
The versioned flow panels are in `observability/grafana-dashboard.json` (PRM-FLW-30).

Counters identify flows by their stable tab ID. `nodered_flow_info` carries the tab label, folder (when
`@redkern/node-red-flow-folders` is installed) and disabled state. In `node` level, configured types retain their type
name and all other node types map to `node_type="other"`. Tabs beyond the cardinality limit map to `flow_id="other"`;
there is no node-ID label. `received - completed` is a diagnostic difference, not a strict in-flight gauge: delay,
join and other nodes can legitimately retain messages.

Example PromQL (filter on your `job`/`pod` labels as appropriate):

```promql
# Highest message throughput, annotated with tab names and folders
topk(10, sum by (flow_id) (rate(nodered_flow_messages_sent_total[5m])))
  * on (flow_id) group_left (flow_name, folder)
    max by (flow_id, flow_name, folder) (nodered_flow_info)

# Error fraction by tab
sum by (flow_id) (rate(nodered_flow_errors_total[10m]))
  / clamp_min(sum by (flow_id) (rate(nodered_flow_messages_received_total[10m])), 1e-9)

# p95 node processing duration (only when level=node)
histogram_quantile(0.95, sum by (flow_id, node_type, le) (rate(nodered_flow_node_duration_seconds_bucket[5m])))

# Quiet time in seconds for flows that have emitted at least one event
time() - nodered_flow_last_activity_timestamp_seconds
```

In a multi-worker deployment, scrape each pod and aggregate in Prometheus; the palette intentionally adds no `pod`
label (PRM-FLW-28). The Grafana dashboard and example flow alerts are in `observability/`.

## Deployment

Helm values fragment for the Node-RED pods when using the dedicated-port mode:

```yaml
env:
  - name: REDKERN_PROM_INTERNAL_PORT
    value: "9550"
  - name: REDKERN_PROM_METRICS_TOKEN
    valueFrom:
      secretKeyRef: { name: node-red-metrics, key: token }
  - name: UV_THREADPOOL_SIZE
    value: "16"
ports:
  - name: metrics
    containerPort: 9550
```

ServiceMonitor for the dedicated-port mode (the token is mandatory, so plain `prometheus.io/*` pod annotations are not enough):

```yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: node-red
spec:
  selector:
    matchLabels: { app: node-red }
  endpoints:
    - port: metrics
      path: /redkern/prom/metrics
      authorization:
        credentials: { name: node-red-metrics, key: token }
```

The palette needs no preStop hook or probes of its own; keep the Node-RED ones.

## Observability

`observability/grafana-dashboard.json` (palette health: dropped series, deploys, event loop, heap, GC, scrape) and
`observability/prometheus-rule.yaml` (alerts on dropped series and on a failing or missing scrape) (PRM-MET-8).
Adjust the `job` selector to your scrape job.

## Relation to @yroshcha/node-red-contrib-nodered-metrics

There is no automatic migration. The node types have new names (`redkern-prom-metric-config`, `redkern-prom-metric`,
`redkern-prom-exporter`) and the old `msg.payload = { op, val, labels }` format is not supported. Both palettes can be
installed side by side: this one uses its own registry and port, so nothing is registered twice.

## Performance

`npm run bench` runs the metric node inside a real Node-RED runtime against a bare pass-through node and renders
`/metrics` for a large registry. It also checks flow-hook and sampled-duration overhead (PRM-FLW-21, PRM-FLW-23,
PRM-FLW-25), comparing the implementation with a three-hook no-op baseline and reporting the full hook dispatcher
cost separately. CI measures 100 000 flow messages × 3 rounds:

| scenario | msg/s | overhead per message |
| --- | ---: | ---: |
| bare pass-through node (baseline) | ~70 000 | - |
| counter `inc`, 4 labels (step, status, process, `msg.kind`) | ~63 000 | ~1-3 µs |
| histogram `observe` from `msg`, 2 labels | ~60 000 | ~1-3 µs |

`/metrics` with 10 000 user series, default metrics and 3 other palettes × 200 families (~3 MiB of text) renders in
~60-80 ms p50/p95; the client's own serialization is most of it. A value read from `flow`/`global` context goes
through a promise, so its message is forwarded one microtask later; the benchmark shows no extra cost for it.
CI runs the benchmark with generous gates (`BENCH_MAX_OVERHEAD_US`, `BENCH_MAX_RENDER_MS`) to catch regressions.

## Development

```sh
npm ci
npm test                    # unit
npm run test:integration    # real Node-RED runtime via node-red-node-test-helper
npm run test:coverage
npm run check:editor && npm run check:pack && npm run verify:requirements
npm run validate:node-red   # node-red-dev validate
npm run bench               # performance, see above
```

The specification with verification methods and recorded deviations is in `docs/spec.md`.

## Security and support

Report vulnerabilities through GitHub Private Vulnerability Reporting or to security@redkern.com; see
[SECURITY.md](SECURITY.md). For support use GitHub issues or support@redkern.com.

## License

Apache-2.0
