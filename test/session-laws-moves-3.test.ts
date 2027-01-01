import { test } from "vitest";
import { expectLaws, moveOrders } from "./session-laws.ts";

test("the laws hold in every order of moves between places, part 3 of 4", async () => {
  await expectLaws(moveOrders(2, 4));
}, 240_000);
