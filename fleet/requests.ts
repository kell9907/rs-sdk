import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { botDirPath, compare, listBots } from './roster';

/**
 * The supply mailbox: how a bot that is busy training asks whoever currently
 * holds the banker role to go buy something for it.
 *
 * Two files per bot, one writer each, so nothing needs a lock:
 *
 *   bots/<bot>/supply-request.json    written only by that bot (what it wants)
 *   bots/<bot>/supply-receipt.json    written only by the banker (what arrived)
 *
 * A request is open until a receipt quotes its id. The banker never touches a
 * request file, so a requester rewriting its wants can never lose them to a
 * concurrent delete, and the banker restarting mid-run can never deliver the
 * same request twice.
 */

export interface Point {
    x: number;
    z: number;
}

/** Where the banker can buy an item, since nothing here knows a shop catalogue. */
export interface ShopLocation extends Point {
    /** NPC to trade with. Defaults to the nearest NPC offering Trade. */
    keeper?: string;
}

export interface SupplyRequest {
    /** Unique per filing. A receipt quoting this id retires the request. */
    id: string;
    /** bots/ directory of the bot that wants the goods. */
    requester: string;
    /** Item name, matched case-insensitively and in full against shop stock. */
    item: string;
    quantity: number;
    /** Where the requester will be standing to take delivery. */
    meetAt: Point;
    shop: ShopLocation;
    /** Skip the request rather than pay more than this per unit. */
    maxUnitPrice?: number;
    /** ISO 8601. Also the service order: oldest request is served first. */
    requestedAt: string;
}

/** Everything a requester chooses. The id and timestamp are assigned on filing. */
export type SupplyRequestSpec = Omit<SupplyRequest, 'id' | 'requester' | 'requestedAt'>;

export interface DeliveryReceipt {
    requestId: string;
    /** bots/ directory of the bot that was wearing the banker role. */
    banker: string;
    item: string;
    /** Units that actually changed hands. */
    quantity: number;
    /** ISO 8601. */
    deliveredAt: string;
    message: string;
}

const REQUEST_FILE = 'supply-request.json';
const RECEIPT_FILE = 'supply-receipt.json';

export function requestPath(botDir: string): string {
    return join(botDirPath(botDir), REQUEST_FILE);
}

export function receiptPath(botDir: string): string {
    return join(botDirPath(botDir), RECEIPT_FILE);
}

/**
 * Records what `requester` wants, replacing any earlier request.
 *
 * Re-filing an identical request that is still open returns the existing one
 * untouched, id and all. A training script that restarts mid-wait therefore
 * re-states its need without minting a second id that the banker would fill a
 * second time.
 */
export function fileRequest(requester: string, spec: SupplyRequestSpec): SupplyRequest {
    const dir = botDirPath(requester);
    if (!existsSync(dir)) {
        throw new Error(`Cannot file a supply request for "${requester}": ${dir} does not exist`);
    }

    const existing = readRequest(requester);
    if (existing && !isFulfilled(existing) && sameWants(existing, spec)) return existing;

    const request: SupplyRequest = {
        id: randomUUID(),
        requester,
        item: spec.item,
        quantity: spec.quantity,
        meetAt: spec.meetAt,
        shop: spec.shop,
        ...(spec.maxUnitPrice === undefined ? {} : { maxUnitPrice: spec.maxUnitPrice }),
        requestedAt: new Date().toISOString(),
    };
    writeJsonAtomic(requestPath(requester), request);
    return request;
}

/** Drops `botDir`'s standing request. Only the requester itself should call this. */
export function clearRequest(botDir: string): void {
    rmSync(requestPath(botDir), { force: true });
}

export function readRequest(botDir: string): SupplyRequest | null {
    const raw = readFileIfPresent(requestPath(botDir));
    return raw === null ? null : parseRequest(raw, botDir);
}

export function readReceipt(botDir: string): DeliveryReceipt | null {
    const raw = readFileIfPresent(receiptPath(botDir));
    return raw === null ? null : parseReceipt(raw);
}

/** True once the banker has posted a receipt quoting this exact request. */
export function isFulfilled(request: SupplyRequest): boolean {
    return readReceipt(request.requester)?.requestId === request.id;
}

/** Banker-side write. The only file in another bot's directory a banker touches. */
export function recordDelivery(requester: string, receipt: DeliveryReceipt): void {
    writeJsonAtomic(receiptPath(requester), receipt);
}

/**
 * Every open request in the fleet except `excludingBotDir`'s own, oldest
 * first so no bot starves behind a chattier one.
 */
export function pendingRequests(excludingBotDir: string): SupplyRequest[] {
    return listBots()
        .filter(bot => bot.dir !== excludingBotDir)
        .map(bot => readRequest(bot.dir))
        .filter((request): request is SupplyRequest => request !== null && !isFulfilled(request))
        .sort((a, b) => compare(a.requestedAt, b.requestedAt));
}

function sameWants(request: SupplyRequest, spec: SupplyRequestSpec): boolean {
    return request.item === spec.item
        && request.quantity === spec.quantity
        && request.meetAt.x === spec.meetAt.x
        && request.meetAt.z === spec.meetAt.z
        && request.shop.x === spec.shop.x
        && request.shop.z === spec.shop.z
        && request.shop.keeper === spec.shop.keeper
        && request.maxUnitPrice === spec.maxUnitPrice;
}

/**
 * A rename is atomic within a directory, so a banker polling this file every
 * few seconds never reads a half-written request.
 */
function writeJsonAtomic(path: string, value: unknown): void {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
    renameSync(tmp, path);
}

function readFileIfPresent(path: string): string | null {
    try {
        return readFileSync(path, 'utf8');
    } catch (err) {
        if ((err as { code?: string } | null)?.code === 'ENOENT') return null;
        throw err;
    }
}

/**
 * Both files are written by another process and edited by hand during
 * debugging, so every field is checked here rather than trusted downstream. A
 * malformed file reads as "nothing requested" instead of crashing the banker.
 */
function parseRequest(raw: string, expectedRequester: string): SupplyRequest | null {
    const value = parseJson(raw);
    if (!value) return null;

    const { id, requester, item, quantity, meetAt, shop, maxUnitPrice, requestedAt } = value as Partial<SupplyRequest>;
    if (!isNonEmptyString(id) || !isNonEmptyString(item) || !isNonEmptyString(requestedAt)) return null;
    if (requester !== expectedRequester) return null;
    if (!isPositiveInteger(quantity)) return null;
    if (!isPoint(meetAt) || !isPoint(shop)) return null;
    if (shop.keeper !== undefined && !isNonEmptyString(shop.keeper)) return null;
    if (maxUnitPrice !== undefined && !isPositiveInteger(maxUnitPrice)) return null;

    return {
        id,
        requester,
        item,
        quantity,
        meetAt: { x: meetAt.x, z: meetAt.z },
        shop: { x: shop.x, z: shop.z, ...(shop.keeper === undefined ? {} : { keeper: shop.keeper }) },
        ...(maxUnitPrice === undefined ? {} : { maxUnitPrice }),
        requestedAt,
    };
}

function parseReceipt(raw: string): DeliveryReceipt | null {
    const value = parseJson(raw);
    if (!value) return null;

    const { requestId, banker, item, quantity, deliveredAt, message } = value as Partial<DeliveryReceipt>;
    if (!isNonEmptyString(requestId) || !isNonEmptyString(banker) || !isNonEmptyString(item)) return null;
    if (!isNonEmptyString(deliveredAt) || typeof message !== 'string') return null;
    if (!isPositiveInteger(quantity)) return null;

    return { requestId, banker, item, quantity, deliveredAt, message };
}

function parseJson(raw: string): Record<string, unknown> | null {
    try {
        const value: unknown = JSON.parse(raw);
        return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isPoint(value: unknown): value is Point {
    if (typeof value !== 'object' || value === null) return false;
    const { x, z } = value as Partial<Point>;
    return Number.isFinite(x) && Number.isFinite(z);
}
