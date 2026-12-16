const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Order = require("../../models/order");
const Product = require("../../models/Product");
const orderController = require("../../controllers/orderController");

const TEST_MONGO_URI =
  process.env.TEST_MONGO_URI ||
  process.env.MONGO_URI ||
  "mongodb://127.0.0.1:27017/orderguard_integration_test";

function createHttpCapture() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

describe("Live MongoDB integration verification", () => {
  const runId = Date.now().toString(36);
  const createdProductIds = [];
  const createdOrderIds = [];
  const customerUser = { id: new mongoose.Types.ObjectId().toString(), role: "CUSTOMER" };
  const sellerUser = { id: new mongoose.Types.ObjectId().toString(), role: "SELLER" };

  before(async () => {
    await mongoose.connect(TEST_MONGO_URI, { serverSelectionTimeoutMS: 5000 });
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    const mode = hello.setName ? `replica-set (${hello.setName})` : "standalone";
    console.log(`Connected to live MongoDB in ${mode} mode at ${TEST_MONGO_URI}`);
  });

  after(async () => {
    if (createdOrderIds.length > 0) {
      await Order.deleteMany({ _id: { $in: createdOrderIds } });
    }
    if (createdProductIds.length > 0) {
      await Product.deleteMany({ _id: { $in: createdProductIds } });
    }
    await mongoose.disconnect();
  });

  it("syncs Order indexes in MongoDB for userId, customerEmail, status, and createdAt", async () => {
    await Order.syncIndexes();
    const indexes = await Order.collection.indexes();
    const indexedFields = new Set(indexes.flatMap((idx) => Object.keys(idx.key)));

    assert.equal(indexedFields.has("userId"), true);
    assert.equal(indexedFields.has("customerEmail"), true);
    assert.equal(indexedFields.has("status"), true);
    assert.equal(indexedFields.has("createdAt"), true);
  });

  it("handles duplicate items, OUT_OF_STOCK sync, concurrent orders, and concurrent cancellation", async () => {
    const product = await Product.create({
      name: `Live Test Widget ${runId}`,
      sku: `LIVE-SKU-${runId}`,
      price: 25,
      stock: 5,
      reservedStock: 0,
      status: "ACTIVE"
    });
    createdProductIds.push(product._id);

    // 1. Duplicate productId entries (2 + 2 = 4) leave stock=1, reservedStock=4, status=ACTIVE
    const resOrder1 = createHttpCapture();
    await orderController.createOrder(
      {
        user: customerUser,
        body: {
          customerName: "Live Tester",
          customerEmail: `live-${runId}@example.com`,
          address: "100 Integration Way",
          items: [
            { productId: product._id.toString(), quantity: 2 },
            { productId: product._id.toString(), quantity: 2 }
          ]
        }
      },
      resOrder1
    );
    assert.equal(resOrder1.statusCode, 201);
    createdOrderIds.push(resOrder1.body._id);

    const afterOrder1 = await Product.findById(product._id);
    assert.equal(afterOrder1.stock, 1);
    assert.equal(afterOrder1.reservedStock, 4);
    assert.equal(afterOrder1.status, "ACTIVE");

    // 2. Concurrent contention for the last 1 unit: exactly 1 succeeds, 1 fails with 400
    const resRaceA = createHttpCapture();
    const resRaceB = createHttpCapture();
    const racePayload = {
      customerName: "Race Buyer",
      customerEmail: `race-${runId}@example.com`,
      address: "200 Concurrency Blvd",
      items: [{ productId: product._id.toString(), quantity: 1 }]
    };

    await Promise.all([
      orderController.createOrder({ user: customerUser, body: racePayload }, resRaceA),
      orderController.createOrder({ user: customerUser, body: racePayload }, resRaceB)
    ]);

    const raceStatuses = [resRaceA.statusCode, resRaceB.statusCode].sort();
    assert.deepEqual(raceStatuses, [201, 400]);

    const winningOrder = resRaceA.statusCode === 201 ? resRaceA.body : resRaceB.body;
    createdOrderIds.push(winningOrder._id);

    const afterRace = await Product.findById(product._id);
    assert.equal(afterRace.stock, 0);
    assert.equal(afterRace.reservedStock, 5);
    assert.equal(afterRace.status, "OUT_OF_STOCK");

    // 3. Concurrent cancellation of the winning 1-unit order: 1 succeeds (200), 1 gets conflict/invalid (409/400)
    const resCancelA = createHttpCapture();
    const resCancelB = createHttpCapture();

    await Promise.all([
      orderController.updateOrderStatus(
        { user: sellerUser, body: { orderId: winningOrder._id.toString(), newStatus: "CANCELLED" } },
        resCancelA
      ),
      orderController.updateOrderStatus(
        { user: sellerUser, body: { orderId: winningOrder._id.toString(), newStatus: "CANCELLED" } },
        resCancelB
      )
    ]);

    const cancelStatuses = [resCancelA.statusCode, resCancelB.statusCode].sort();
    assert.equal(cancelStatuses[0], 200);
    assert.ok([400, 409].includes(cancelStatuses[1]));

    const afterCancel = await Product.findById(product._id);
    assert.equal(afterCancel.stock, 1);
    assert.equal(afterCancel.reservedStock, 4);
    assert.equal(afterCancel.status, "ACTIVE");
  });

  it("completes both concurrent orders when sufficient stock exists despite replica-set write conflicts", async () => {
    const prod = await Product.create({
      name: `Concurrent Retry Widget ${runId}`,
      sku: `RETRY-SKU-${runId}`,
      price: 15,
      stock: 10,
      reservedStock: 0,
      status: "ACTIVE"
    });
    createdProductIds.push(prod._id);

    const resA = createHttpCapture();
    const resB = createHttpCapture();

    await Promise.all([
      orderController.createOrder(
        {
          user: customerUser,
          body: {
            customerName: "Concurrent A",
            customerEmail: `ca-${runId}@example.com`,
            address: "101 Retry Ave",
            items: [{ productId: prod._id.toString(), quantity: 2 }]
          }
        },
        resA
      ),
      orderController.createOrder(
        {
          user: customerUser,
          body: {
            customerName: "Concurrent B",
            customerEmail: `cb-${runId}@example.com`,
            address: "102 Retry Ave",
            items: [{ productId: prod._id.toString(), quantity: 3 }]
          }
        },
        resB
      )
    ]);

    assert.equal(resA.statusCode, 201);
    assert.equal(resB.statusCode, 201);
    createdOrderIds.push(resA.body._id, resB.body._id);

    const updated = await Product.findById(prod._id);
    assert.equal(updated.stock, 5);
    assert.equal(updated.reservedStock, 5);
    assert.equal(updated.status, "ACTIVE");
  });

  it("enforces Idempotency-Key replay (200), payload conflict (409), concurrent deduplication, and allows multiple unkeyed orders per buyer", async () => {
    const prod = await Product.create({
      name: `Idempotency Widget ${runId}`,
      sku: `IDEM-SKU-${runId}`,
      price: 30,
      stock: 10,
      reservedStock: 0,
      status: "ACTIVE"
    });
    createdProductIds.push(prod._id);

    const idemUser = { id: new mongoose.Types.ObjectId().toString(), role: "CUSTOMER" };
    const unkeyedPayload = {
      customerName: "Unkeyed Buyer",
      customerEmail: `unkeyed-${runId}@example.com`,
      address: "10 Partial Index Ave",
      items: [{ productId: prod._id.toString(), quantity: 1 }]
    };

    // Multiple orders without Idempotency-Key must succeed for the same userId (partial unique index check)
    const resUnkeyed1 = createHttpCapture();
    const resUnkeyed2 = createHttpCapture();
    await orderController.createOrder({ user: idemUser, body: unkeyedPayload }, resUnkeyed1);
    await orderController.createOrder({ user: idemUser, body: unkeyedPayload }, resUnkeyed2);
    assert.equal(resUnkeyed1.statusCode, 201);
    assert.equal(resUnkeyed2.statusCode, 201);
    createdOrderIds.push(resUnkeyed1.body._id, resUnkeyed2.body._id);

    // Concurrent identical requests with same Idempotency-Key -> one 201, one 200 replay, stock deducted once
    const idemKey = `live-idem-${runId}`;
    const keyedPayload = {
      customerName: "Idem Buyer",
      customerEmail: `idem-${runId}@example.com`,
      address: "20 Idempotent Blvd",
      items: [{ productId: prod._id.toString(), quantity: 2 }]
    };
    const resIdemA = createHttpCapture();
    const resIdemB = createHttpCapture();
    await Promise.all([
      orderController.createOrder(
        { user: idemUser, headers: { "idempotency-key": idemKey }, body: keyedPayload },
        resIdemA
      ),
      orderController.createOrder(
        { user: idemUser, headers: { "idempotency-key": idemKey }, body: keyedPayload },
        resIdemB
      )
    ]);

    const raceCodes = [resIdemA.statusCode, resIdemB.statusCode].sort();
    assert.deepEqual(raceCodes, [200, 201]);
    assert.equal(String(resIdemA.body._id), String(resIdemB.body._id));
    createdOrderIds.push(resIdemA.body._id);

    // Reusing the same Idempotency-Key with a different payload must return 409 Conflict
    const resConflict = createHttpCapture();
    await orderController.createOrder(
      {
        user: idemUser,
        headers: { "idempotency-key": idemKey },
        body: { ...keyedPayload, items: [{ productId: prod._id.toString(), quantity: 3 }] }
      },
      resConflict
    );
    assert.equal(resConflict.statusCode, 409);

    // Final stock: 10 - 1 - 1 - 2 = 6; reservedStock = 4
    const finalProd = await Product.findById(prod._id);
    assert.equal(finalProd.stock, 6);
    assert.equal(finalProd.reservedStock, 4);
  });
});
