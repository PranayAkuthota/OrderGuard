const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const orderController = require("../controllers/orderController");
const Order = require("../models/order");
const Product = require("../models/Product");
const { createMockRes, createQueryStub } = require("./helpers");

const VALID_PRODUCT_ID_1 = "507f1f77bcf86cd799439011";
const VALID_PRODUCT_ID_2 = "507f1f77bcf86cd799439012";
const VALID_ORDER_ID = "507f1f77bcf86cd799439021";
const SELLER_USER = { id: "507f1f77bcf86cd799439099", role: "SELLER" };
const CUSTOMER_USER = { id: "507f1f77bcf86cd799439088", role: "CUSTOMER" };

function mockStandaloneSession(t) {
  const err = new Error("Transaction numbers are only allowed on a replica set member or mongos");
  err.code = 20;
  err.codeName = "IllegalOperation";

  const fakeSession = {
    startTransaction() {},
    async commitTransaction() {},
    async abortTransaction() {},
    endSession() {}
  };

  t.mock.method(mongoose, "startSession", async () => fakeSession);
  return { fakeSession, standaloneError: err };
}

describe("controllers/orderController", () => {
  afterEach((t) => {
    t.mock.restoreAll();
  });

  it("validates item productId and positive integer quantity bounds", async () => {
    const baseBody = {
      customerName: "Alice",
      customerEmail: "alice@example.com",
      address: "123 Main St"
    };

    const invalidCases = [
      [],
      [{ productId: "not-an-id", quantity: 1 }],
      [{ productId: VALID_PRODUCT_ID_1, quantity: 0 }],
      [{ productId: VALID_PRODUCT_ID_1, quantity: -2 }],
      [{ productId: VALID_PRODUCT_ID_1, quantity: 1.5 }],
      [{ productId: VALID_PRODUCT_ID_1, quantity: "2" }]
    ];

    for (const items of invalidCases) {
      const req = { user: CUSTOMER_USER, body: { ...baseBody, items } };
      const res = createMockRes();
      await orderController.createOrder(req, res);
      assert.equal(res.statusCode, 400);
    }
  });

  it("aggregates duplicate productId entries before checking and deducting stock", async (t) => {
    const fakeSession = {
      startTransaction() {},
      async commitTransaction() {},
      async abortTransaction() {},
      endSession() {}
    };
    t.mock.method(mongoose, "startSession", async () => fakeSession);

    const updateCalls = [];
    t.mock.method(Product, "findOneAndUpdate", async (filter, update, opts) => {
      updateCalls.push({ filter, update, opts });
      return {
        _id: VALID_PRODUCT_ID_1,
        name: "Phone",
        sku: "PH-1",
        price: 500,
        stock: 4,
        reservedStock: 6
      };
    });
    t.mock.method(Order.prototype, "save", async function saveStub() {
      return this;
    });

    const req = {
      user: CUSTOMER_USER,
      body: {
        customerName: "Alice",
        customerEmail: "alice@example.com",
        address: "123 Main St",
        items: [
          { productId: VALID_PRODUCT_ID_1, quantity: 2 },
          { productId: VALID_PRODUCT_ID_1, quantity: 4 }
        ]
      }
    };
    const res = createMockRes();

    await orderController.createOrder(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0].filter, {
      _id: VALID_PRODUCT_ID_1,
      stock: { $gte: 6 }
    });
    assert.deepEqual(updateCalls[0].update, {
      $inc: { stock: -6, reservedStock: 6 }
    });
    assert.equal(updateCalls[0].opts.runValidators, true);
    assert.equal(res.body.totalPrice, 3000);
    assert.equal(res.body.items.length, 1);
    assert.equal(res.body.items[0].quantity, 6);
  });

  it("does not fall back to compensation when a real business error occurs in transaction mode", async (t) => {
    const fakeSession = {
      startTransaction() {},
      async commitTransaction() {},
      async abortTransaction() {},
      endSession() {}
    };
    t.mock.method(mongoose, "startSession", async () => fakeSession);

    let findOneAndUpdateCount = 0;
    t.mock.method(Product, "findOneAndUpdate", async () => {
      findOneAndUpdateCount += 1;
      return null;
    });
    t.mock.method(Product, "findById", () =>
      createQueryStub({ _id: VALID_PRODUCT_ID_1, name: "Phone", stock: 1 })
    );

    const req = {
      user: CUSTOMER_USER,
      body: {
        customerName: "Alice",
        customerEmail: "alice@example.com",
        address: "123 Main St",
        items: [{ productId: VALID_PRODUCT_ID_1, quantity: 5 }]
      }
    };
    const res = createMockRes();

    await orderController.createOrder(req, res);

    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Insufficient stock/);
    assert.equal(findOneAndUpdateCount, 1, "Should not retry business failure on compensation path");
  });

  it("rolls back first product on standalone compensation failure and surfaces rollback errors explicitly", async (t) => {
    const { standaloneError } = mockStandaloneSession(t);

    // Case 1: Clean rollback when 2nd item lacks stock
    let callIdx = 0;
    const rollbackUpdates = [];
    t.mock.method(Product, "findOneAndUpdate", async (filter, update, opts) => {
      callIdx += 1;
      // Call 1 (in transaction): throw unsupported transaction error
      if (opts?.session) {
        throw standaloneError;
      }
      // Call 2 (compensation item 1 reserve): succeed
      if (filter._id === VALID_PRODUCT_ID_1 && update.$inc.stock === -2) {
        return { _id: VALID_PRODUCT_ID_1, name: "A", sku: "A1", price: 10 };
      }
      // Call 3 (compensation item 2 reserve): fail stock check
      if (filter._id === VALID_PRODUCT_ID_2) {
        return null;
      }
      // Call 4 (rollback item 1): succeed
      rollbackUpdates.push({ filter, update, opts });
      return { _id: VALID_PRODUCT_ID_1, stock: 10, reservedStock: 0 };
    });
    t.mock.method(Product, "findById", async () => ({ _id: VALID_PRODUCT_ID_2, name: "B", stock: 0 }));

    const req = {
      user: CUSTOMER_USER,
      body: {
        customerName: "Bob",
        customerEmail: "bob@example.com",
        address: "456 Oak",
        items: [
          { productId: VALID_PRODUCT_ID_1, quantity: 2 },
          { productId: VALID_PRODUCT_ID_2, quantity: 3 }
        ]
      }
    };
    const resClean = createMockRes();
    await orderController.createOrder(req, resClean);

    assert.equal(resClean.statusCode, 400);
    assert.equal(rollbackUpdates.length, 1);
    assert.deepEqual(rollbackUpdates[0].filter, {
      _id: VALID_PRODUCT_ID_1,
      reservedStock: { $gte: 2 }
    });
    assert.deepEqual(rollbackUpdates[0].update, {
      $inc: { stock: 2, reservedStock: -2 }
    });
    assert.equal(rollbackUpdates[0].opts.runValidators, true);

    // Case 2: Rollback itself fails -> must surface 500 error explicitly
    t.mock.restoreAll();
    mockStandaloneSession(t);
    t.mock.method(Product, "findOneAndUpdate", async (filter, update, opts) => {
      if (opts?.session) {
        throw standaloneError;
      }
      if (filter._id === VALID_PRODUCT_ID_1 && update.$inc.stock === -2) {
        return { _id: VALID_PRODUCT_ID_1, name: "A", sku: "A1", price: 10 };
      }
      if (filter._id === VALID_PRODUCT_ID_2) {
        return null;
      }
      // Rollback fails
      throw new Error("DB connection lost during rollback");
    });
    t.mock.method(Product, "findById", async () => ({ _id: VALID_PRODUCT_ID_2, name: "B", stock: 0 }));

    const resRollbackFail = createMockRes();
    await orderController.createOrder(req, resRollbackFail);
    assert.equal(resRollbackFail.statusCode, 500);
    assert.match(resRollbackFail.body, /stock rollback failed/i);
  });

  it("guards updateOrderStatus against concurrent transitions and negative reservedStock", async (t) => {
    const orderDoc = {
      _id: VALID_ORDER_ID,
      status: "PENDING",
      items: [{ productId: VALID_PRODUCT_ID_1, quantity: 3 }]
    };

    // Concurrent race: Order.findOneAndUpdate returns null -> 409, Product never updated
    t.mock.method(Order, "findById", async () => orderDoc);
    t.mock.method(Order, "findOneAndUpdate", async () => null);
    let productUpdated = false;
    t.mock.method(Product, "findOneAndUpdate", async () => {
      productUpdated = true;
      return {};
    });

    const resRace = createMockRes();
    await orderController.updateOrderStatus(
      { user: SELLER_USER, body: { orderId: VALID_ORDER_ID, newStatus: "CANCELLED" } },
      resRace
    );
    assert.equal(resRace.statusCode, 409);
    assert.equal(productUpdated, false);

    // Successful cancellation restores stock and releases reservedStock with >= qty check
    t.mock.restoreAll();
    t.mock.method(Order, "findById", async () => orderDoc);
    t.mock.method(Order, "findOneAndUpdate", async (filter, update) => {
      assert.deepEqual(filter, { _id: VALID_ORDER_ID, status: "PENDING" });
      assert.deepEqual(update, { $set: { status: "CANCELLED" } });
      return { ...orderDoc, status: "CANCELLED" };
    });

    let productCall = null;
    t.mock.method(Product, "findOneAndUpdate", async (filter, update, opts) => {
      productCall = { filter, update, opts };
      return { _id: VALID_PRODUCT_ID_1, stock: 13, reservedStock: 0 };
    });

    const resCancel = createMockRes();
    await orderController.updateOrderStatus(
      { user: SELLER_USER, body: { orderId: VALID_ORDER_ID, newStatus: "CANCELLED" } },
      resCancel
    );
    assert.equal(resCancel.statusCode, 200);
    assert.equal(resCancel.body.status, "CANCELLED");
    assert.deepEqual(productCall.filter, {
      _id: VALID_PRODUCT_ID_1,
      reservedStock: { $gte: 3 }
    });
    assert.deepEqual(productCall.update, {
      $inc: { stock: 3, reservedStock: -3 }
    });
    assert.equal(productCall.opts.runValidators, true);
  });

  it("releases reservedStock on PACKED -> SHIPPED without adding stock and reverts on insufficient reserve", async (t) => {
    const packedOrder = {
      _id: VALID_ORDER_ID,
      status: "PACKED",
      items: [{ productId: VALID_PRODUCT_ID_1, quantity: 2 }]
    };

    t.mock.method(Order, "findById", async () => packedOrder);
    t.mock.method(Order, "findOneAndUpdate", async () => ({ ...packedOrder, status: "SHIPPED" }));

    let shipUpdate = null;
    t.mock.method(Product, "findOneAndUpdate", async (filter, update, opts) => {
      shipUpdate = { filter, update, opts };
      return { _id: VALID_PRODUCT_ID_1, reservedStock: 0 };
    });

    const resShip = createMockRes();
    await orderController.updateOrderStatus(
      { user: SELLER_USER, body: { orderId: VALID_ORDER_ID, newStatus: "SHIPPED" } },
      resShip
    );
    assert.equal(resShip.statusCode, 200);
    assert.deepEqual(shipUpdate.filter, { _id: VALID_PRODUCT_ID_1, reservedStock: { $gte: 2 } });
    assert.deepEqual(shipUpdate.update, { $inc: { reservedStock: -2 } });
    assert.equal(shipUpdate.opts.runValidators, true);

    // If reservedStock release fails, order status is reverted back to PACKED
    t.mock.restoreAll();
    const orderUpdates = [];
    t.mock.method(Order, "findById", async () => packedOrder);
    t.mock.method(Order, "findOneAndUpdate", async (filter, update) => {
      orderUpdates.push({ filter, update });
      return { ...packedOrder, status: update.$set.status };
    });
    t.mock.method(Product, "findOneAndUpdate", async () => null);

    const resRevert = createMockRes();
    await orderController.updateOrderStatus(
      { user: SELLER_USER, body: { orderId: VALID_ORDER_ID, newStatus: "SHIPPED" } },
      resRevert
    );
    assert.equal(resRevert.statusCode, 409);
    assert.equal(orderUpdates.length, 2);
    assert.deepEqual(orderUpdates[1].filter, { _id: VALID_ORDER_ID, status: "SHIPPED" });
    assert.deepEqual(orderUpdates[1].update, { $set: { status: "PACKED" } });
  });

  it("restricts CUSTOMER order reads to own orders and clamps getOrders pagination", async (t) => {
    let capturedQuery = null;
    t.mock.method(Order, "countDocuments", async (query) => {
      capturedQuery = query;
      return 0;
    });
    t.mock.method(Order, "find", () => createQueryStub([]));

    const resList = createMockRes();
    await orderController.getOrders(
      { user: CUSTOMER_USER, query: { page: "-3", limit: "999" } },
      resList
    );
    assert.equal(resList.statusCode, 200);
    assert.equal(capturedQuery.userId, CUSTOMER_USER.id);
    assert.equal(resList.body.page, 1);

    t.mock.method(Order, "findById", () =>
      createQueryStub({ _id: VALID_ORDER_ID, userId: SELLER_USER.id })
    );
    const resOtherOrder = createMockRes();
    await orderController.getOrderById(
      { user: CUSTOMER_USER, params: { id: VALID_ORDER_ID } },
      resOtherOrder
    );
    assert.equal(resOtherOrder.statusCode, 403);
  });

  it("retries transient WriteConflict errors inside createOrder without double-reserving or leaking sessions", async (t) => {
    const { isTransientTransactionError } = orderController._helpers;

    assert.equal(isTransientTransactionError({ code: 112 }), true);
    assert.equal(isTransientTransactionError({ codeName: "WriteConflict" }), true);
    assert.equal(
      isTransientTransactionError({ errorLabels: ["TransientTransactionError"] }),
      true
    );
    assert.equal(
      isTransientTransactionError({ code: 112, isBusinessError: true }),
      false
    );
    assert.equal(isTransientTransactionError({ code: 20, codeName: "IllegalOperation" }), false);

    let startCount = 0;
    let commitCount = 0;
    let abortCount = 0;
    let endCount = 0;

    const fakeSession = {
      startTransaction() {
        startCount += 1;
      },
      async commitTransaction() {
        commitCount += 1;
      },
      async abortTransaction() {
        abortCount += 1;
      },
      async endSession() {
        endCount += 1;
      }
    };
    t.mock.method(mongoose, "startSession", async () => fakeSession);

    const writeConflictErr = new Error("Write conflict during plan execution");
    writeConflictErr.code = 112;
    writeConflictErr.codeName = "WriteConflict";
    writeConflictErr.errorLabelSet = new Set(["TransientTransactionError"]);

    let productAttempts = 0;
    let capturedOpts = null;
    t.mock.method(Product, "findOneAndUpdate", async (_filter, _update, opts) => {
      productAttempts += 1;
      capturedOpts = opts;
      if (productAttempts === 1) {
        throw writeConflictErr;
      }
      return {
        _id: VALID_PRODUCT_ID_1,
        name: "Phone",
        sku: "PH-1",
        price: 100,
        stock: 8,
        reservedStock: 2,
        status: "ACTIVE"
      };
    });
    t.mock.method(Order.prototype, "save", async function saveStub() {
      return this;
    });

    const req = {
      user: CUSTOMER_USER,
      body: {
        customerName: "Retry Buyer",
        customerEmail: "retry@example.com",
        address: "100 Retry Rd",
        items: [{ productId: VALID_PRODUCT_ID_1, quantity: 2 }]
      }
    };
    const res = createMockRes();

    await orderController.createOrder(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(startCount, 2);
    assert.equal(abortCount, 1);
    assert.equal(commitCount, 1);
    assert.equal(endCount, 1);
    assert.equal(productAttempts, 2);
    assert.equal(capturedOpts.returnDocument, "after");
    assert.equal(capturedOpts.new, undefined);

    // Exhausting all retries returns 409 Conflict and still ends the session
    t.mock.restoreAll();
    let exhaustedStart = 0;
    let exhaustedEnd = 0;
    t.mock.method(mongoose, "startSession", async () => ({
      startTransaction() {
        exhaustedStart += 1;
      },
      async commitTransaction() {},
      async abortTransaction() {},
      async endSession() {
        exhaustedEnd += 1;
      }
    }));
    t.mock.method(Product, "findOneAndUpdate", async () => {
      throw writeConflictErr;
    });

    const resExhausted = createMockRes();
    await orderController.createOrder(req, resExhausted);

    assert.equal(resExhausted.statusCode, 409);
    assert.match(resExhausted.body, /concurrent inventory update/i);
    assert.equal(exhaustedStart, 4);
    assert.equal(exhaustedEnd, 1);
  });
});

