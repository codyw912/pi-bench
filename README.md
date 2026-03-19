# pi-bench

`pi-bench` benchmarks Pi extensions in isolated child Pi processes.

It is built for one job: tell you which extensions make Pi feel heavier, without mixing in model latency.

## What It Measures

- startup overhead for each discovered extension against a harness-only baseline
- model-free command dispatch overhead
- model-free input handling overhead for handled and transform-then-handled prompts
- combined "all extensions loaded" measurement to reveal whether overhead is additive or shared
- quick and deep sampling modes for faster feedback or lower-noise results
- per-target failures without aborting the full run

It does not benchmark real provider or model latency.

## Commands

- `/bench` - interactive menu to choose benchmark mode and profile
- `/bench startup [quick|deep|N] [filter]` - benchmark startup overhead per extension
- `/bench suite [quick|deep|N] [filter]` - run model-free command/input benchmarks per extension
- `/bench report` - reopen the most recent report

`quick` is the default. Use `deep` when you want more measured runs and less noise.

Pass a number (1–500) instead of a profile name to set an exact measured-run count. Warmups are inferred automatically. Runs above 50 show a duration warning.

## Combined Measurement

When there are 2+ successful individual targets, `pi-bench` runs an additional measurement with all extensions loaded simultaneously. The report shows:

- **delta** — the combined overhead vs baseline
- **individual deltas sum** — the sum of each individual extension's delta

If the combined delta is less than the sum of individual deltas, there is shared startup cost being amortized across extensions. If they are roughly equal, overhead is additive.

## Discovery

By default `pi-bench` benchmarks each target individually from:

- `~/.pi/agent/settings.json` packages and extensions
- `~/.pi/agent/extensions/`
- project-local `.pi/settings.json` and `.pi/extensions/` when present


## Install

```bash
pi install git:github.com/codyw912/pi-bench
```

Then restart Pi or run `/reload`.

For local development:

```bash
pi install /absolute/path/to/pi-bench
```

## Examples

```text
/bench
/bench startup
/bench startup deep
/bench startup deep subagents
/bench startup 100
/bench startup 50 web-access
/bench suite
/bench suite deep
/bench suite 200
/bench suite exit
/bench report
```

## Report UX

- reports open in a dedicated viewer by default
- `q` or `esc` closes the viewer
- `j`/`k` or arrow keys scroll
- `PgUp`/`PgDn` jump

Reports are also written to `~/.pi/agent/bench-reports/`.

## Reading The Numbers

- `mean`, `median`, `p95`, `min`, and `max` are absolute timings for that row
- `delta` is compared against the baseline mean for the same benchmark
- startup compares total child-session bring-up time
- suite compares the same synthetic case across baseline and target runs
- `individual deltas sum` in the combined section is the sum of all individual deltas — compare with the combined `delta` to see if overhead is sub-additive

## Scope

This is intentionally lean.

V1 focuses on extension overhead that is easy to isolate and compare. It avoids real model calls, big configuration surfaces, and complicated export formats.
