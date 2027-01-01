import { test } from "vitest";
import { expectLaws, shortOrders } from "./session-laws.ts";

test("the laws hold in every order of two steps that A begins, with each fault in each request", async () => {
  await expectLaws(shortOrders("A"));
}, 120_000);
