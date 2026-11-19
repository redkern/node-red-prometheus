# @redkern/node-red-prometheus

Prometheus metrics for Node-RED flows: counters, gauges, histograms and summaries with a per-metric cardinality limit,
a palette-private registry and a `/metrics` endpoint on a dedicated port. It also collects the metrics of the other
redkern palettes (gateway, snowflake, redis, kafka, scheduler) into the same endpoint.

Replaces `@yroshcha/node-red-contrib-nodered-metrics`.

> **Status:** `1.0.0-rc.1`. Pre-releases are published as GitHub Release tarballs; npm gets 1.0.0 and later only.

## Requirements

- Node.js 22 or newer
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
| `redkern-prom-exporter` | Serves `/metrics` on port 9550 (or on the admin API) with default Node.js metrics and the metrics of other redkern palettes |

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

- Metrics live in the palette's own `prom-client` registry; the global registry is untouched (PRM-REG-1).
- Config nodes with the same name and the same type, labels and buckets share one metric. Same name with a different
  contract: the second config node's metric nodes are red (PRM-REG-5).
- Redeploying without changes keeps all series and counters (PRM-REG-3). Changing type, labels or buckets recreates the
  metric with a warning; its series restart from zero (PRM-REG-4).

### Exporter

| Setting | Source | Default |
| --- | --- | --- |
| Port | `REDKERN_PROM_INTERNAL_PORT` or `redkernPromExporterInternalPort` in settings.js | 9550 |
| Bind host | exporter field, `REDKERN_PROM_HOST` or `redkernPromExporterHost` | `0.0.0.0` |
| Token | exporter credential, `REDKERN_PROM_METRICS_TOKEN` or `redkernPromExporterMetricsToken` | none |
| Palette switch | `REDKERN_PROM_ENABLED` or `redkernPromExporterEnabled` | `true` |

- **Dedicated port** (default, PRM-EXP-1): `GET http://<pod>:9550/metrics`. The public `httpNode` port is never used.
- **Authentication** (PRM-EXP-4): `Authorization: Bearer <token>` (32-4096 printable characters, unique to metrics).
  Without a token the exporter starts only with **Allow unauthenticated scrape**, meant for in-cluster scraping by pod IP
  where Kubernetes isolates the network.
- **Admin API** mode (PRM-EXP-2, PRM-EXP-3): `GET <httpAdminRoot>/redkern/prom/metrics` with permission
  `redkern.prom.read`; requires `adminAuth`, answers 503 when no exporter is active. The body is the 0.0.4 text format
  served as `text/plain` (see `docs/spec.md`, deviation В2).
- One exporter per instance; a second one is red and opens no port (PRM-EXP-5).
- **Default metrics** (PRM-DEF-1..3): process, heap, GC, event loop with the `nodered_` prefix, plus
  `nodered_flows_deploy_total`. The `host` label is off by default (Kubernetes SD already adds `pod`); turn it on only
  for flows migrated from the old palette.
- **Other palettes** (PRM-REG-6, PRM-REG-7): redkern palettes announce their metrics over `RED.events`; they appear in
  this `/metrics` and the palettes stop needing their own scrape ports. A duplicate metric name is served once (this
  palette first, then sources in announcement order) with a warning. Without this palette each one keeps serving its
  own port, with the same metric names.
- `includeGlobalRegistry` adds the global registry of this palette's own prom-client copy (PRM-REG-2).

## Deployment

Helm values fragment for the Node-RED pods:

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
podAnnotations:
  prometheus.io/scrape: "true"
  prometheus.io/port: "9550"
  prometheus.io/path: /metrics
```

ServiceMonitor with a token:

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
      path: /metrics
      authorization:
        credentials: { name: node-red-metrics, key: token }
```

The palette needs no preStop hook or probes of its own; keep the Node-RED ones.

## Observability

`observability/grafana-dashboard.json` (palette health: dropped series, deploys, event loop, heap, GC, scrape) and
`observability/prometheus-rule.yaml` (alerts on dropped series and on a failing or missing scrape) (PRM-MET-8).
Adjust the `job` selector to your scrape job.

## Migration from @yroshcha/node-red-contrib-nodered-metrics

The palette publishes a `redkern-migration-descriptor` runtime plugin for `@redkern/node-red-migrate` (PRM-MIG-1):

| Old type | New type | Notes |
| --- | --- | --- |
| `nodered-metric-config` | `redkern-prom-metric-config` | same name, labels and buckets; `maxSeriesPerMetric: 1000` |
| `nodered-metric-config` with *Default metrics* | folded into the exporter | `defaultMetrics: true`, same prefix, `legacyHostLabel: true` |
| `nodered-metric` | `redkern-prom-metric` | `legacyPayload: true` keeps `msg.payload = { op, val, labels }` |
| `nodered-metrics-exporter` | `redkern-prom-exporter` | moves from `httpNode` `<path>` to port 9550 `/metrics` |

Both palettes can run side by side: the new one has its own registry and port, so nothing is registered twice.

1. Before migrating the first tab, make Prometheus scrape **both** endpoints: the old `httpNode` path and port 9550
   (PRM-MIG-2). Remove the old endpoint from the scrape configuration only after the old palette is removed from the image.
2. Migrate tab by tab. While both are live a metric is counted in two registries; for counters and histograms
   `sum(rate(...))` across both endpoints stays correct (PRM-MIG-3).
3. Gauges are ambiguous across two endpoints, so migrate every tab that writes a given gauge in **one** step.
4. Once gateway's metrics show up on 9550, drop its own 9552 endpoint from the scrape configuration.

## Development

```sh
npm ci
npm test                    # unit
npm run test:integration    # real Node-RED runtime via node-red-node-test-helper
npm run test:coverage
npm run check:editor && npm run check:pack && npm run verify:requirements
npm run validate:node-red   # node-red-dev validate
```

The specification with verification methods and recorded deviations is in `docs/spec.md`.

## Security and support

Report vulnerabilities through GitHub Private Vulnerability Reporting or to security@redkern.com; see
[SECURITY.md](SECURITY.md). For support use GitHub issues or support@redkern.com.

## License

Apache-2.0
