# fleet

Coordination between bot accounts. Everything here is account-agnostic: a
script under `fleet/` takes the bot name as its first argument and derives
everything else from `bots/` on disk, so the same code runs as any account.

| File | What it is |
| --- | --- |
| `lock.ts` | Single-owner claim on an account, so two scripts cannot steer one character. |
| `roster.ts` | Who is in the fleet (`listBots`), and which account this process is (`resolveSelf`). |
| `requests.ts` | The supply mailbox: what a bot wants, and what the banker delivered. |
| `handoff.ts` | Both halves of moving goods between two bots. |
| `banker-role.ts` | What the banker does on one pass. No SDK import, so it can be exercised against fakes. |
| `banker.ts` | The banker role's entry point. |
| `example-requester.ts` | A runnable example of asking for supplies. |
| `run-role.ts` | Assign a bot to a role and restart it forever. |

## The banker role

One bot spends its time buying for the others so they stay at their grind.
It is a role, not an account: any bot can wear it, and moving it is a change
of argument.

```sh
bun fleet/run-role.ts Rookie fleet/banker.ts
```

That is the whole of assignment. Nothing under `bots/Rookie/` changes. To
move the role to `mybot`, stop that command and run it with `mybot`. To have
a bot's own `bots/<name>/run.ts` wear the role instead, point it at
`fleet/banker.ts` and pass the bot name as the argument, the same way
`run-role.ts` does.

The role takes the account's operator lock before it connects, so it refuses
to start on a bot something else is already driving.

## Asking for supplies

A requester states what it wants and where it will stand, then waits. It
never learns which account is currently banking.

```ts
import { collectDelivery } from '../../fleet/handoff';
import { clearRequest, fileRequest } from '../../fleet/requests';
import { resolveSelf } from '../../fleet/roster';

const self = resolveSelf();

const request = fileRequest(self.dir, {
    item: 'Feather',
    quantity: 100,
    meetAt: { x: 3222, z: 3218 },
    shop: { x: 3211, z: 3247, keeper: 'Shop keeper' },
    maxUnitPrice: 20,
});

const served = await collectDelivery(bot, request, { timeout: 10 * 60_000 });
if (served.trades.some(trade => trade.success)) clearRequest(self.dir);
```

`fleet/example-requester.ts` is the same thing as a runnable script.

`shop` is required because nothing in this repo maps an item to the shop that
sells it. The requester's author knows where the item comes from; the banker
does not.

Re-filing an identical request keeps its id, so a script that restarts mid-wait
restates its need without queueing a second delivery.

## How the two sides meet

Two files per bot, one writer each, so neither side needs a lock:

- `bots/<bot>/supply-request.json`, written only by that bot. What it wants.
- `bots/<bot>/supply-receipt.json`, written only by the banker. What arrived.

A request is open until a receipt quotes its id. The banker never writes a
request file, so a requester rewriting its wants cannot lose them to a
concurrent delete, and a banker that restarts mid-run cannot deliver twice.
Both files sit beside `.operator.lock` in the bot's own directory and are
ignored by git, like every other per-bot runtime file.

Goods move by player trade, not by dropping them on the ground.
`bots/mybot/give-food.ts` establishes the drop pattern for a one-off, and it
is the wrong primitive for a standing role: dropped stock is visible to any
passing player and invisible to the receiver until the drop goes public. A
trade moves everything or nothing.

The banker only ever delivers the full requested quantity. A short shop fill
leaves the stock in the banker's inventory and the request open, and the next
pass tops it up. Every step reads the world before acting, so a crash or a
restart at any point costs one pass, never a duplicated purchase.

## Not built

- **Selling on a bot's behalf.** The mailbox only carries buy requests. Selling
  needs the reverse handoff (requester to banker) plus a coins delivery back.
- **An item-to-shop directory.** Each request names its own shop.
- **Funding.** The banker spends whatever gold its account already has. An
  unaffordable request is logged with the price and left open.
