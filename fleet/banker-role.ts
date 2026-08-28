import type { ShopItem, ShopResult, ActionResult } from '../sdk/types';
import { deliver, exactNamePattern, type HandoffActions } from './handoff';
import { pendingRequests, recordDelivery, type SupplyRequest } from './requests';
import { findBot, listBots, type BotIdentity } from './roster';

/**
 * What the banker role actually does, with no import of the SDK runtime, so
 * the coordination can be exercised against fakes. fleet/banker.ts is the
 * thin entry point that connects a real bot to it.
 *
 * One pass walks the fleet's open requests oldest first, buys what each
 * requester asked for, and hands it over. Every step is
 * restartable: stock already in the inventory is counted before buying, and a
 * request is only retired once a delivery receipt names it.
 */

/** The subset of BotActions the banker drives beyond the handoff itself. */
export interface BankerActions extends HandoffActions {
    dismissBlockingUI(): Promise<void>;
    openShop(target?: string | RegExp): Promise<ActionResult>;
    closeShop(timeout?: number): Promise<ActionResult>;
    buyFromShop(target: string | RegExp, amount?: number): Promise<ShopResult>;
}

/** The subset of BotSDK the banker reads. */
export interface BankerSdk {
    countInventoryItems(pattern: string | RegExp): number;
    getState(): { shop?: { shopItems: readonly ShopItem[] } } | null;
}

export interface BankerContext {
    bot: BankerActions;
    sdk: BankerSdk;
}

/**
 * What one request came to. `skipped` is the ordinary outcome for an
 * unaffordable or unstocked request: the request stays open and the next pass
 * tries again, which is why nothing here throws on a shortfall.
 */
export type RequestOutcome =
    | { kind: 'idle' }
    | { kind: 'delivered'; request: SupplyRequest; quantity: number }
    | { kind: 'skipped'; request: SupplyRequest; reason: string };

const COINS = /^coins$/i;

/**
 * Serve the fleet's open requests until one is delivered.
 *
 * A delivery ends the pass because it moved the character across the map and
 * emptied part of the inventory, so every later decision should be made
 * against a fresh read rather than this one's stale plan.
 */
export async function runBankerPass(ctx: BankerContext, self: BotIdentity): Promise<RequestOutcome[]> {
    const open = pendingRequests(self.dir);
    if (open.length === 0) return [{ kind: 'idle' }];

    const outcomes: RequestOutcome[] = [];
    for (const request of open) {
        const outcome = await serveRequest(ctx, self, request);
        outcomes.push(outcome);
        if (outcome.kind === 'delivered') break;
    }
    return outcomes;
}

/** One line per outcome, for an operator watching the role's stdout. */
export function describeOutcome(outcome: RequestOutcome): string {
    switch (outcome.kind) {
        case 'idle':
            return 'No open supply requests';
        case 'delivered':
            return `Delivered ${outcome.quantity}x ${outcome.request.item} to ${outcome.request.requester}`;
        case 'skipped':
            return `Left ${outcome.request.requester}'s ${outcome.request.quantity}x ${outcome.request.item} pending: ${outcome.reason}`;
    }
}

async function serveRequest(
    ctx: BankerContext,
    self: BotIdentity,
    request: SupplyRequest,
): Promise<RequestOutcome> {
    const item = exactNamePattern(request.item);
    const requester = findBot(listBots(), request.requester);
    if (!requester) {
        return skipped(request, `bots/${request.requester}/bot.env does not name a character to trade with`);
    }

    if (ctx.sdk.countInventoryItems(item) < request.quantity) {
        const blocked = await stockUp(ctx, request, item);
        if (blocked) return blocked;
    }

    const trade = await deliver(
        ctx.bot,
        { username: requester.username, meetAt: request.meetAt },
        { item: request.item, quantity: request.quantity },
    );
    if (!trade.success) return skipped(request, `trade with ${requester.username} failed: ${trade.message}`);

    const quantity = trade.gave
        .filter(given => item.test(given.name))
        .reduce((total, given) => total + given.count, 0);
    if (quantity === 0) {
        return skipped(request, `trade with ${requester.username} closed without moving any ${request.item}`);
    }

    recordDelivery(request.requester, {
        requestId: request.id,
        banker: self.dir,
        item: request.item,
        quantity,
        deliveredAt: new Date().toISOString(),
        message: trade.message,
    });
    return { kind: 'delivered', request, quantity };
}

/**
 * Buy the shortfall at the shop the request names. Returns the outcome that
 * ends this request's turn, or null once the full quantity is in hand.
 */
async function stockUp(
    ctx: BankerContext,
    request: SupplyRequest,
    item: RegExp,
): Promise<RequestOutcome | null> {
    const { bot, sdk } = ctx;
    const shortfall = request.quantity - sdk.countInventoryItems(item);

    await bot.walkTo(request.shop.x, request.shop.z);
    await bot.dismissBlockingUI();
    const keeper = request.shop.keeper === undefined ? undefined : exactNamePattern(request.shop.keeper);
    const opened = await bot.openShop(keeper);
    if (!opened.success) {
        return skipped(request, `no shop at (${request.shop.x}, ${request.shop.z}): ${opened.message}`);
    }

    let purchase: ShopResult | null = null;
    try {
        const listing = (sdk.getState()?.shop?.shopItems ?? []).find(line => item.test(line.name));
        if (!listing) {
            return skipped(request, `${request.item} is not sold at (${request.shop.x}, ${request.shop.z})`);
        }
        if (request.maxUnitPrice !== undefined && listing.buyPrice > request.maxUnitPrice) {
            return skipped(request, `${listing.buyPrice} gp each is over the ${request.maxUnitPrice} gp ceiling`);
        }

        const cost = listing.buyPrice * shortfall;
        const purse = sdk.countInventoryItems(COINS);
        if (purse < cost) {
            return skipped(request, `${shortfall}x ${request.item} costs ${cost} gp, holding ${purse} gp`);
        }

        purchase = await bot.buyFromShop(item, shortfall);
    } finally {
        await bot.closeShop();
    }

    const held = sdk.countInventoryItems(item);
    if (held < request.quantity) {
        return skipped(request, `holding ${held} of ${request.quantity} after buying (${purchase?.message ?? 'no purchase'})`);
    }
    return null;
}

function skipped(request: SupplyRequest, reason: string): RequestOutcome {
    return { kind: 'skipped', request, reason };
}
