import { test } from "vitest";
import { expectLaws, longOrders, moveOrders, rareOrders } from "./session-laws.ts";

test("the laws hold in long orders with several faults", async () => {
  await expectLaws(longOrders(Number(process.env.LONG_ORDERS ?? 600)));
}, 120_000);

test("the laws hold when a browser goes to another address, Tank or workspace and back", async () => {
  await expectLaws(moveOrders());
}, 120_000);

test("the laws hold with a cleared workspace, a second key, an old copy and another sender", async () => {
  await expectLaws(rareOrders());
}, 120_000);
