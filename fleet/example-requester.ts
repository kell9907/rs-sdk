import { runScript } from '../sdk/runner';
import { collectDelivery } from './handoff';
import { acquireLock } from './lock';
import { clearRequest, fileRequest, readReceipt } from './requests';
import { resolveSelf } from './roster';

/**
 * How a bot asks the fleet banker for supplies, end to end. Run it with
 * `bun fleet/example-requester.ts <botName>`, or lift the fileRequest and
 * collectDelivery calls into a training script and leave the rest behind.
 *
 * The requester never learns which account is currently banking. It states
 * what it wants and where it will stand, then waits for a trade from any
 * fleet member carrying the full amount.
 */

const ITEM = 'Feather';
const QUANTITY = 100;
/** Where this bot will stand to take delivery: Lumbridge castle courtyard. */
const MEET_AT = { x: 3222, z: 3218 };
/** Where the banker should buy it: the Lumbridge general store. */
const SHOP = { x: 3211, z: 3247, keeper: 'Shop keeper' };
const MAX_UNIT_PRICE = 20;
const WAIT_FOR_DELIVERY_MS = 10 * 60_000;

const self = resolveSelf();
acquireLock(self.dir, 'fleet/example-requester.ts');

await runScript(async (ctx) => {
    // Re-filing the same need keeps the same request id, so a script that
    // restarts mid-wait does not queue a second delivery.
    const request = fileRequest(self.dir, {
        item: ITEM,
        quantity: QUANTITY,
        meetAt: MEET_AT,
        shop: SHOP,
        maxUnitPrice: MAX_UNIT_PRICE,
    });
    console.log(`Requested ${QUANTITY}x ${ITEM} (request ${request.id})`);

    // Everything between these two calls is the banker's problem.
    const served = await collectDelivery(ctx.bot, request, { timeout: WAIT_FOR_DELIVERY_MS });

    if (!served.trades.some(trade => trade.success)) {
        console.log(`No delivery yet (${served.message}). The request stays open for the next banker pass.`);
        return;
    }

    const received = served.trades
        .flatMap(trade => trade.received)
        .filter(item => item.name.toLowerCase() === ITEM.toLowerCase())
        .reduce((total, item) => total + item.count, 0);
    // The banker writes its receipt as the trade closes, so it may not be on
    // disk yet; the trade result is the authority on what arrived.
    console.log(`Received ${received}x ${ITEM} from ${readReceipt(self.dir)?.banker ?? 'the banker'}`);
    clearRequest(self.dir);
}, {
    printState: false,
});
