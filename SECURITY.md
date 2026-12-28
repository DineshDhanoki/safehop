# Security policy

Safehop is a security tool, so a flaw in it can let a malicious package through. Please report
vulnerabilities privately.

## Reporting

Use GitHub's private vulnerability reporting: open the repository's **Security** tab, then
**Report a vulnerability**. Do not open a public issue.

Include the Safehop version, the command or input, what you expected, and what happened.

In scope, for example:

- an install command that the Claude Code hook lets through without checking it
- a package version that should be blocked or warned but is reported ok
- registry data that can inject text into the terminal, the hook reason or an MCP response
- anything in Safehop that runs package code or install scripts

We aim to reply within 3 working days and to ship a fix or mitigation within 30 days, and we will
credit you in the advisory unless you prefer not to be named.

## Supported versions

Only the latest release gets fixes.

## Release integrity

Releases are published to npm by the maintainer with two-factor authentication. Moving releases to CI
with npm trusted publishing and a provenance attestation is planned; this section will name the first
version published that way. From that version on, a Safehop release without provenance was not
published by this project's CI.
