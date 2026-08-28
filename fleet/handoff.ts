import type { ActionResult, ServeTradesOptions, ServeTradesResult, TradeOptions, TradeResult } from '../sdk/types';
import type { Point, SupplyRequest } from './requests';
import { listBots } from './roster';

/**
 * Both halves of moving bought goods from the banker to the requester, kept
 * in one file because neither half is readable without the other.
 *
 * The transfer is a player trade, not a drop-and-pickup. bots/mybot/give-food.ts
 * establishes the drop pattern for a one-off handoff, and it is the wrong
 * primitive for a standing role: dropped stock sits on the ground where any
 * passing player can take it, and the receiver cannot see it at all until the
 * drop goes public. A trade moves everything or nothing, with the engine's own
 * offer-change-resets-accept rule as the anti-theft property. The repo already
 * runs a matched pair on these exact calls: bots/Rookie/trade-coal.ts serves
 * while bots/mybot/recv-coal-smith.ts initiates.
 *
 * The banker initiates, because only the banker knows when the goods exist.
 * The requester waits in a serving window and never has to learn which
 * account is currently wearing the role.
 */

/** The subset of BotActions a handoff drives. Structural, so a test can fake it. */
export interface HandoffActions {
    walkTo(x: number, z: number, tolerance?: number): Promise<ActionResult>;
    trade(target: string | RegExp, options: TradeOptions): Promise<TradeResult>;
    serveTrades(options: ServeTradesOptions): Promise<ServeTradesResult>;
}

/** Long enough for the partner to finish the swing or bank trip it was mid-way through. */
const DEFAULT_REQUEST_TIMEOUT_MS = 90_000;
const DEFAULT_TRADE_TIMEOUT_MS = 90_000;
/** A partner who offers nothing acceptable loses the window rather than parking in it. */
const REJECT_UNACCEPTABLE_AFTER_MS = 30_000;

/**
 * Banker side: walk to the meeting point and hand `quantity` of `item` to
 * `username`, expecting nothing back.
 *
 * Failure leaves the goods in the banker's inventory, which is what makes the
 * whole role restartable: the next cycle sees the stock it already holds and
 * retries the delivery instead of buying a second batch.
 */
export async function deliver(
    bot: HandoffActions,
    to: { username: string; meetAt: Point },
    goods: { item: string; quantity: number },
    options: { requestTimeout?: number; timeout?: number } = {},
): Promise<TradeResult> {
    await bot.walkTo(to.meetAt.x, to.meetAt.z);

    return bot.trade(exactNamePattern(to.username), {
        give: [{ item: exactNamePattern(goods.item), amount: goods.quantity }],
        want: [],
        requestTimeout: options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT_MS,
        timeout: options.timeout ?? DEFAULT_TRADE_TIMEOUT_MS,
        // The banker may be mid-trade with someone else when this fires.
        retryOnBusy: true,
    });
}

/**
 * Requester side: stand at the meeting point and take delivery of `request`.
 *
 * Only accepts the full requested quantity. A short offer is declined, which
 * leaves the request open and lets the banker top up its stock and come back,
 * rather than retiring the request against a partial delivery.
 *
 * Trades are accepted only from other fleet accounts, so a stranger cannot
 * satisfy the request with a lookalike offer.
 */
export async function collectDelivery(
    bot: HandoffActions,
    request: SupplyRequest,
    options: { timeout?: number } = {},
): Promise<ServeTradesResult> {
    await bot.walkTo(request.meetAt.x, request.meetAt.z);

    return bot.serveTrades({
        from: fleetNamePattern(request.requester),
        want: [{ item: exactNamePattern(request.item), amount: request.quantity }],
        maxTrades: 1,
        rejectAfterMs: REJECT_UNACCEPTABLE_AFTER_MS,
        timeout: options.timeout ?? DEFAULT_TRADE_TIMEOUT_MS,
    });
}

/** Every fleet character except the caller, as one anchored alternation. */
function fleetNamePattern(excludingBotDir: string): RegExp {
    const names = listBots()
        .filter(bot => bot.dir !== excludingBotDir)
        .map(bot => escapeRegExp(bot.username));
    // No other accounts means no possible delivery partner; a pattern that
    // matches nothing is the honest translation of that.
    return names.length ? new RegExp(`^(?:${names.join('|')})$`, 'i') : /(?!)/;
}

/**
 * Item and character names go into RegExps that the SDK matches against live
 * game text, where a substring match picks the wrong thing: "coal" also
 * matches "Coal rock", and "Bob" also matches "Bobby".
 */
export function exactNamePattern(name: string): RegExp {
    return new RegExp(`^${escapeRegExp(name)}$`, 'i');
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
