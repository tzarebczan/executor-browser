import { test } from "vitest";
import { expectLaws, longOrders } from "./session-laws.ts";

test("the laws hold in long orders with several faults", async () => {
  await expectLaws(longOrders(Number(process.env.LONG_ORDERS ?? 600)));
}, 120_000);
