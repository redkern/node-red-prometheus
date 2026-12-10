# Changelog

## Unreleased

## 1.1.1 - 2026-12-10

- Add a configurable `/redkernMetrics` endpoint by default on the Node-RED HTTP port, with optional Bearer authentication
  and a network exposure warning when authentication is disabled.

## 1.1.0 - 2026-12-09

- Add opt-in flow and sampled node metrics with flow metadata, nested-subflow attribution, bounded cardinality, and
  counters preserved across redeploys.
- Add Node.js heap-limit and active Node-RED editor connection metrics, plus the corresponding dashboard panels and
  exporter-down alert.
- Reduce per-message flow-hook overhead and add CI coverage for benchmark budgets and heap stability after 10 million
  messages.

## 1.1.0-rc.2 - 2026-12-08

- Add Node.js heap limit and active Node-RED editor connection metrics, with an alert for connections older than 24 hours.
- Reduce per-message flow-hook overhead while preserving flow metric behavior.

## 1.1.0-rc.1 - 2026-12-08

- Add opt-in flow and node metrics with flow metadata, sampled node durations, and bounded cardinality.
- Attribute nested subflow activity to its containing top-level tab and preserve tracked counters across redeploys.
- Add flow-metrics Grafana panels, Prometheus alerts, documentation, and benchmark gates.

## 1.0.1 - 2026-12-07

- Make palette colors visible in the Node-RED Flow Library.

## 1.0.0 - 2026-12-04

First stable release of the Prometheus palette: palette-private metrics registry, cardinality controls, authenticated
exporter, Node-RED runtime metrics, and the dashboard and alert rules described in the 1.0.0 specification. Uses the
maintained `@prometheus-io/client` package instead of deprecated `prom-client`.

## 0.1.0 - 2026-12-02

Initial npm bootstrap publication from the 1.0.0 release candidate. Published with the `bootstrap` dist-tag to
register the package for Trusted Publishing setup; npm also assigned `latest` to 0.1.0. This is not the production
1.0.0 release.

## 1.0.0-rc.1 - 2026-11-20

First pre-release covering the full 1.0.0 scope of `docs/spec.md` (alpha.1 through rc.1). Distributed as a GitHub
Release tarball; the later 0.1.0 npm bootstrap is not the production 1.0.0 release.

- Palette-private prom-client registry with ensure-semantics, reference counting across deploys and contract
  conflict detection (PRM-REG-1..5).
- `redkern-prom-metric-config`, `redkern-prom-metric` and `redkern-prom-exporter` node types (PRM-MET-1..6).
- Per-metric cardinality limit, label allowlists and `redkern_prom_dropped_series_total` (PRM-CARD-1..4).
- Exporter on the kit internal listener (port 9550, `/redkern/prom/metrics`, bearer token from
  `REDKERN_PROM_METRICS_TOKEN`) or on the Node-RED admin API (PRM-EXP-1..5).
- Default Node.js metrics with optional `host` label and `nodered_flows_deploy_total` (PRM-DEF-1..3).
- Receiver for metrics of other redkern palettes over the kit protocol (PRM-REG-6).
- Grafana dashboard and PrometheusRule in `observability/` (PRM-MET-8).

Not included: `observeAge` (PRM-MET-7) waits for kit trace support; no migration from
`@yroshcha/node-red-contrib-nodered-metrics`. Deviations from the specification are listed in
`docs/spec.md`, section 13.
