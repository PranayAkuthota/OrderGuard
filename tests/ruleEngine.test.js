const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { canTransition } = require("../services/ruleEngine");

describe("services/ruleEngine - canTransition", () => {
  it("allows all documented valid forward and cancellation transitions", () => {
    const validPairs = [
      ["PENDING", "CONFIRMED"],
      ["PENDING", "CANCELLED"],
      ["CONFIRMED", "PACKED"],
      ["CONFIRMED", "CANCELLED"],
      ["PACKED", "SHIPPED"],
      ["PACKED", "CANCELLED"],
      ["SHIPPED", "DELIVERED"]
    ];

    for (const [from, to] of validPairs) {
      assert.equal(canTransition(from, to), true, `Expected ${from} -> ${to} to be valid`);
    }
  });

  it("rejects terminal transitions, skipped states, backward moves, and unknown statuses", () => {
    const invalidPairs = [
      ["PENDING", "PACKED"],
      ["PENDING", "SHIPPED"],
      ["PENDING", "DELIVERED"],
      ["CONFIRMED", "SHIPPED"],
      ["CONFIRMED", "DELIVERED"],
      ["CONFIRMED", "PENDING"],
      ["PACKED", "CONFIRMED"],
      ["PACKED", "DELIVERED"],
      ["SHIPPED", "CANCELLED"],
      ["SHIPPED", "PACKED"],
      ["DELIVERED", "CANCELLED"],
      ["DELIVERED", "SHIPPED"],
      ["CANCELLED", "PENDING"],
      ["CANCELLED", "CONFIRMED"],
      ["UNKNOWN", "CONFIRMED"],
      ["PENDING", "UNKNOWN"]
    ];

    for (const [from, to] of invalidPairs) {
      assert.equal(Boolean(canTransition(from, to)), false, `Expected ${from} -> ${to} to be invalid`);
    }
  });
});

