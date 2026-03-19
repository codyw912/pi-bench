# pi-bench

Benchmark Pi extensions in isolated child Pi processes.

## Commands

- `/bench startup [quick|deep]` - benchmark each configured extension's startup overhead
- `/bench suite [quick|deep]` - benchmark model-free command/input overhead for each extension
- `/bench report` - reopen the most recent full report

Interactive reports open in a dedicated viewer with scrolling and `q`/`esc` to close.

## Install

```bash
pi install /Users/cody/dev/pi-bench
```

## What V1 Measures

- isolated startup overhead vs a harness-only baseline
- model-free command dispatch overhead
- model-free input handler overhead for handled and transform-then-handled prompts

It does not benchmark real model latency.

Reports are written to `~/.pi/agent/bench-reports/` so the full output is not lost when the widget is truncated.

`quick` is the default. Use `deep` when you want more measured runs and less noise.
