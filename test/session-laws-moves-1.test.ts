import { test } from "vitest";
import { expectLaws, moveOrders } from "./session-laws.ts";

test("the laws hold in every order of moves between places, part 1 of 4", async () => {
  await expectLaws(moveOrders(0, 4));
}, 240_000);
