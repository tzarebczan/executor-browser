import { test } from "vitest";
import { expectLaws, shortOrders } from "./session-laws.ts";

test("the laws hold in every order of two steps that B begins, with each fault in each request", async () => {
  await expectLaws(shortOrders("B"));
}, 120_000);
