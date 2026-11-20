# Security Policy

## Supported versions

The latest minor release of each supported major version receives security fixes.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub Private Vulnerability Reporting on
`redkern/node-red-prometheus`, or by email to security@redkern.com. Do not open a public issue for an unpatched
vulnerability. You will get an acknowledgement within 5 working days.

## Hardening notes

- Keep the exporter on the dedicated port (9550). Never expose it through an ingress.
- The dedicated port always requires the metrics token (`REDKERN_PROM_METRICS_TOKEN`); keep it in a Kubernetes Secret.
- The metrics token is redacted from palette logs; it must be unique and must not be reused by other route classes.
- Label values are exported verbatim: never put personal data, secrets or identifiers into labels.
