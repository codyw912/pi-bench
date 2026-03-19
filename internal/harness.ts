import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

const READY_PREFIX = "__PI_BENCH_READY__:";
const NOOP_PREFIX = "__PI_BENCH_NOOP__:";
const HANDLED_PREFIX = "__PI_BENCH_HANDLED__:";
const TRANSFORM_PREFIX = "__PI_BENCH_TRANSFORM__:";
const FINAL_PREFIX = "__PI_BENCH_FINAL__:";

function notify(ctx: Parameters<Parameters<ExtensionAPI["on"]>[1]>[1], prefix: string, token: string): void {
  ctx.ui.notify(`${prefix}${token}`, "info");
}

export default function benchHarness(pi: ExtensionAPI) {
  pi.registerCommand("pi-bench-ready", {
    description: "Internal pi-bench readiness check",
    handler: async (args, ctx) => {
      notify(ctx, READY_PREFIX, args.trim());
    },
  });

  pi.registerCommand("pi-bench-noop", {
    description: "Internal pi-bench noop command",
    handler: async (args, ctx) => {
      notify(ctx, NOOP_PREFIX, args.trim());
    },
  });

  pi.registerCommand("pi-bench-exit", {
    description: "Internal pi-bench shutdown command",
    handler: async (_args, ctx) => {
      ctx.shutdown();
    },
  });

  pi.on("input", async (event) => {
    if (event.text.startsWith(TRANSFORM_PREFIX)) {
      const token = event.text.slice(TRANSFORM_PREFIX.length);
      return {
        action: "transform",
        text: `${FINAL_PREFIX}${token}`,
      } as const;
    }

    return { action: "continue" } as const;
  });

  pi.on("input", async (event, ctx) => {
    if (event.text.startsWith(HANDLED_PREFIX)) {
      const token = event.text.slice(HANDLED_PREFIX.length);
      notify(ctx, HANDLED_PREFIX, token);
      return { action: "handled" } as const;
    }

    if (event.text.startsWith(FINAL_PREFIX)) {
      const token = event.text.slice(FINAL_PREFIX.length);
      notify(ctx, FINAL_PREFIX, token);
      return { action: "handled" } as const;
    }

    return { action: "continue" } as const;
  });
}
