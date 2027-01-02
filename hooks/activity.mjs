#!/usr/bin/env node
// Hook entry for the status board: `activity.mjs <app>` with the hook payload on stdin.
// It only observes. Any failure is silent, because a board must never hold up or block an agent.
import fs from 'node:fs';
import { activityOff, readHook, recordActivity } from '../lib/activity.mjs';
import { defaultStateDir } from '../lib/state-directory.mjs';

const app = process.argv.at(-1);
const MAX_STDIN_BYTES = 8 * 1024 * 1024; // a Write payload carries the whole file
let event = process.argv.find(arg => arg.startsWith('--event='))?.slice(8); // Antigravity payloads omit it
process.stdout.on('error', () => {});
try {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_STDIN_BYTES) throw new Error('Hook payload is too large.');
    chunks.push(chunk);
  }
  const hook = readHook(app, JSON.parse(Buffer.concat(chunks).toString('utf8')));
  event = hook?.event ?? event;
  // A closing chat is always removed, and its bookings with it.
  if (hook && ((hook.event ?? event) === 'SessionEnd' || !activityOff(process.env))) {
    hook.event = event;
    // The installer pins a custom state directory in the staged configuration.
    let pinned = process.env.GOTCONTEXT_BRIDGE_STATE_DIR;
    if (!pinned) {
      try { pinned = JSON.parse(fs.readFileSync(new URL('../config/mcp-source.json', import.meta.url), 'utf8')).mcpServers['gotcontext-bridge'].env?.GOTCONTEXT_BRIDGE_STATE_DIR; } catch { /* source checkout */ }
    }
    recordActivity(defaultStateDir({ env: pinned ? { ...process.env, GOTCONTEXT_BRIDGE_STATE_DIR: pinned } : process.env }), hook);
  }
} catch { /* observe only */ }
// Antigravity reads any PreToolUse output as a permission decision; every other event accepts {}.
if (event !== 'PreToolUse') process.stdout.write('{}\n');
