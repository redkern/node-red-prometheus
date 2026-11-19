# Changelog

## 1.0.0-rc.1 - 2026-11-20

First pre-release covering the full 1.0.0 scope of `docs/spec.md` (alpha.1 through rc.1). Distributed as a GitHub
Release tarball; npm publication starts at 1.0.0.

- Palette-private prom-client registry with ensure-semantics, reference counting across deploys and contract
  conflict detection (PRM-REG-1..5).
- `redkern-prom-metric-config`, `redkern-prom-metric` and `redkern-prom-exporter` node types (PRM-MET-1..6).
- Per-metric cardinality limit, label allowlists and `redkern_prom_dropped_series_total` (PRM-CARD-1..4).
- Exporter on port 9550 with token or explicit unauthenticated mode, optional admin API mode (PRM-EXP-1..5).
- Default Node.js metrics with optional legacy `host` label and `nodered_flows_deploy_total` (PRM-DEF-1..3).
- Receiver for metrics of other redkern palettes over the kit protocol (PRM-REG-6).
- Migration descriptor for `@yroshcha/node-red-contrib-nodered-metrics` (PRM-MIG-1).
- Grafana dashboard and PrometheusRule in `observability/` (PRM-MET-8).

Not included: `observeAge` (PRM-MET-7) waits for kit trace support. Deviations from the specification are listed in
`docs/spec.md`, section 13.
