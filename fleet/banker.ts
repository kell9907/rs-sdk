import { runScript } from '../sdk/runner';
import { describeOutcome, runBankerPass } from './banker-role';
import { acquireLock } from './lock';
import { resolveSelf } from './roster';

/**
 * The banker role. Run it against any account:
 *
 *   bun fleet/run-role.ts <botName> fleet/banker.ts
 *   bun fleet/banker.ts <botName>                     (no restart loop)
 *
 * Nothing here names an account. The bot to drive comes from the argument,
 * and everyone it serves comes from scanning bots/, so swapping which bot
 * banks is a change of argument, not a change of code. See fleet/README.md.
 */

/** ~6s between scans of an idle mailbox. Long enough that polling costs nothing. */
const IDLE_WAIT_TICKS = 10;

const self = resolveSelf();
acquireLock(self.dir, 'fleet/banker.ts');
console.log(`[banker] ${self.username} (bots/${self.dir}) is running the banker role`);

await runScript(async (ctx) => {
    // An idle pass repeats every few seconds forever, so it is announced once
    // and then stays quiet until something actually happens.
    let announcedIdle = false;

    for (;;) {
        const outcomes = await runBankerPass(ctx, self);
        const idle = outcomes.every(outcome => outcome.kind === 'idle');
        if (!idle || !announcedIdle) {
            for (const outcome of outcomes) {
                console.log(`[banker] ${describeOutcome(outcome)}`);
            }
        }
        announcedIdle = idle;

        if (!outcomes.some(outcome => outcome.kind === 'delivered')) {
            await ctx.sdk.waitForTicks(IDLE_WAIT_TICKS);
        }
    }
}, {
    printState: false,
});
