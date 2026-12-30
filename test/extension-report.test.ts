import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sendReport } from "../extensions/team.js";

test("TUI reports append immediately without starting or queuing a turn", () => {
  const calls: unknown[][] = [];
  const pi = {
    sendMessage: (...args: unknown[]) => calls.push(args),
  } as unknown as ExtensionAPI;

  sendReport(pi, "tui", "roles\nAll roles resolve.");

  assert.deepEqual(calls, [[
    { customType: "pi-team", content: "roles\nAll roles resolve.", display: true },
    { triggerTurn: false },
  ]]);
});
