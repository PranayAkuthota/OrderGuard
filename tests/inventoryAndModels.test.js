const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const inventoryController = require("../controllers/inventoryController");
const customerController = require("../controllers/customerController");
const Product = require("../models/Product");
const Order = require("../models/order");
const User = require("../models/User");
const bcrypt = require("bcryptjs");
const { parsePagination, escapeRegex } = require("../utils/queryHelpers");
const { syncProductAvailabilityStatus } = require("../utils/productStatus");
const { parseSeedArgs, seedOrPromoteSeller } = require("../scripts/seedSeller");
const { createMockRes, createQueryStub } = require("./helpers");

const VALID_PRODUCT_ID = "507f1f77bcf86cd799439011";

describe("Inventory bounds, allowlist, customer pagination & Order indexes", () => {
  afterEach((t) => {
    t.mock.restoreAll();
  });

  it("clamps pagination bounds (page >= 1, 1 <= limit <= 100) and escapes regex characters", () => {
    assert.deepEqual(parsePagination({}), { page: 1, limit: 10, skip: 0 });
    assert.deepEqual(parsePagination({ page: "0", limit: "0" }), { page: 1, limit: 1, skip: 0 });
    assert.deepEqual(parsePagination({ page: "-5", limit: "500" }), { page: 1, limit: 100, skip: 0 });
    assert.deepEqual(parsePagination({ page: "3", limit: "25" }), { page: 3, limit: 25, skip: 50 });

    assert.equal(escapeRegex("a(b)[c]*+?"), "a\\(b\\)\\[c\\]\\*\\+\\?");
  });

  it("updateInventory allowlists updatable fields and validates ObjectId/stock", async (t) => {
    const resBadId = createMockRes();
    await inventoryController.updateInventory(
      { params: { id: "bad-id" }, body: { name: "X" } },
      resBadId
    );
    assert.equal(resBadId.statusCode, 400);

    let capturedUpdate = null;
    let capturedOpts = null;
    t.mock.method(Product, "findByIdAndUpdate", async (_id, update, opts) => {
      capturedUpdate = update;
      capturedOpts = opts;
      return { _id, ...update };
    });

    const req = {
      params: { id: VALID_PRODUCT_ID },
      body: {
        name: "Updated Phone",
        price: 799,
        stock: 0,
        _id: "hijack",
        __v: 99,
        arbitraryField: "should-be-stripped"
      }
    };
    const res = createMockRes();
    await inventoryController.updateInventory(req, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(capturedUpdate, {
      name: "Updated Phone",
      price: 799,
      stock: 0,
      status: "OUT_OF_STOCK"
    });
    assert.equal(capturedOpts.runValidators, true);
  });

  it("clamps getInventory and getCustomers pagination limits", async (t) => {
    let inventoryLimit = null;
    t.mock.method(Product, "countDocuments", async () => 0);
    t.mock.method(Product, "find", () => {
      const q = createQueryStub([]);
      q.limit = (val) => {
        inventoryLimit = val;
        return q;
      };
      return q;
    });

    const resInv = createMockRes();
    await inventoryController.getInventory(
      { query: { page: "-1", limit: "500", search: "test(" } },
      resInv
    );
    assert.equal(resInv.statusCode, 200);
    assert.equal(inventoryLimit, 100);
    assert.equal(resInv.body.page, 1);

    const fakeCustomers = Array.from({ length: 150 }, (_, idx) => ({
      email: `user${idx}@example.com`,
      totalSpent: idx,
      lastOrderDate: new Date(Date.now() - idx * 1000)
    }));
    t.mock.method(Order, "aggregate", async () => fakeCustomers);

    const resCust = createMockRes();
    await customerController.getCustomers({ query: { page: "0", limit: "500" } }, resCust);
    assert.equal(resCust.statusCode, 200);
    assert.equal(resCust.body.page, 1);
    assert.equal(resCust.body.customers.length, 100);
    assert.equal(resCust.body.pages, 2);
  });

  it("defines indexes on Order schema for userId, customerEmail, status, and createdAt", () => {
    const schema = Order.schema;
    assert.equal(schema.path("userId").options.index, true);
    assert.equal(schema.path("customerEmail").options.index, true);
    assert.equal(schema.path("status").options.index, true);

    const schemaIndexes = schema.indexes().map(([fields]) => fields);
    assert.equal(
      schemaIndexes.some((idx) => idx.createdAt === -1 || idx.createdAt === 1),
      true,
      "Expected createdAt index on Order schema"
    );

    const idempotencyIndex = schema
      .indexes()
      .find(([fields]) => fields.userId === 1 && fields.idempotencyKey === 1);
    assert.ok(idempotencyIndex, "Expected compound { userId: 1, idempotencyKey: 1 } index on Order schema");
    assert.equal(idempotencyIndex[1].unique, true);
    assert.deepEqual(idempotencyIndex[1].partialFilterExpression, {
      idempotencyKey: { $type: "string" }
    });
  });

  it("synchronizes Product.status between ACTIVE and OUT_OF_STOCK while preserving DRAFT", async (t) => {
    const calls = [];
    t.mock.method(Product, "findOneAndUpdate", async (filter, update) => {
      calls.push({ filter, update });
      return {};
    });

    const activeZero = { _id: VALID_PRODUCT_ID, stock: 0, status: "ACTIVE" };
    await syncProductAvailabilityStatus(activeZero);
    assert.equal(activeZero.status, "OUT_OF_STOCK");

    const outRestocked = { _id: VALID_PRODUCT_ID, stock: 5, status: "OUT_OF_STOCK" };
    await syncProductAvailabilityStatus(outRestocked);
    assert.equal(outRestocked.status, "ACTIVE");

    const draftZero = { _id: VALID_PRODUCT_ID, stock: 0, status: "DRAFT" };
    await syncProductAvailabilityStatus(draftZero);
    assert.equal(draftZero.status, "DRAFT");
    assert.equal(calls.length, 2);
  });

  it("seedSeller validates args and creates or promotes a SELLER safely", async (t) => {
    const parsed = parseSeedArgs(["--email=Admin@Example.com", "--promote"], {});
    assert.equal(parsed.email, "admin@example.com");
    assert.equal(parsed.promote, true);

    await assert.rejects(
      () => seedOrPromoteSeller({ email: "", password: "secret" }),
      /SELLER_EMAIL or --email/
    );

    t.mock.method(User, "findOne", async () => null);
    t.mock.method(bcrypt, "hash", async () => "hashed");
    t.mock.method(User.prototype, "save", async function saveStub() {
      return this;
    });

    const created = await seedOrPromoteSeller({
      email: "seller@example.com",
      password: "password123",
      name: "Seller One"
    });
    assert.equal(created.action, "created");
    assert.equal(created.user.role, "SELLER");

    t.mock.restoreAll();
    const existingCustomer = {
      _id: VALID_PRODUCT_ID,
      email: "existing@example.com",
      role: "CUSTOMER",
      async save() {
        return this;
      }
    };
    t.mock.method(User, "findOne", async () => existingCustomer);

    const promoted = await seedOrPromoteSeller({
      email: "existing@example.com",
      promote: true
    });
    assert.equal(promoted.action, "promoted");
    assert.equal(existingCustomer.role, "SELLER");
  });
});

