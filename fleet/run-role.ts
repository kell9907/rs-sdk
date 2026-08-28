import { existsSync } from 'node:fs';
import { findBot, listBots } from './roster';

/**
 * Assign a bot to a role and keep it there:
 *
 *   bun fleet/run-role.ts <botName> <roleScript>
 *   bun fleet/run-role.ts Rookie fleet/banker.ts
 *
 * Role scripts under fleet/ take the bot name as their first argument, so
 * this is the whole of role assignment. Nothing in bots/<name>/ changes, and
 * moving a role to a different account is a different first word.
 *
 * Each cycle is a fresh process, matching every bots/<name>/run.ts in this
 * repo: sdk/runner.ts force-exits a wedged event loop on the way out, so an
 * in-process restart would be racing that watchdog.
 */

const RESTART_DELAY_MS = 3000;

const [botName, roleScript] = process.argv.slice(2);
if (!botName || !roleScript) {
    console.error('Usage: bun fleet/run-role.ts <botName> <roleScript>');
    console.error('  e.g. bun fleet/run-role.ts Rookie fleet/banker.ts');
    process.exit(2);
}

// Both checks are here rather than in the role because a bad argument would
// otherwise fail inside every restart, forever, three seconds apart.
const bots = listBots();
if (!findBot(bots, botName)) {
    console.error(`No bot "${botName}". Known bots: ${bots.map(b => b.dir).join(', ') || '(none)'}`);
    process.exit(2);
}
if (!existsSync(roleScript)) {
    console.error(`No role script at "${roleScript}" (paths are relative to the repo root)`);
    process.exit(2);
}

for (;;) {
    console.log(`[run-role] ${botName} -> ${roleScript}`);
    const proc = Bun.spawn(['bun', roleScript, botName], { stdout: 'inherit', stderr: 'inherit' });
    const code = await proc.exited;
    console.log(`[run-role] ${roleScript} exited with code ${code} - restarting in ${RESTART_DELAY_MS}ms`);
    await Bun.sleep(RESTART_DELAY_MS);
}
