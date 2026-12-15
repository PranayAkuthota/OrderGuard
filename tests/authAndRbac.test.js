const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");

const { getJwtSecret } = require("../config/jwt");
const authMiddleware = require("../middleware/authMiddleware");
const { requireRole } = authMiddleware;
const authController = require("../controllers/authController");
const User = require("../models/User");
const Product = require("../models/Product");
const Order = require("../models/order");
const inventoryRoutes = require("../routes/inventoryRoutes");
const orderRoutes = require("../routes/orderRoutes");
const customerRoutes = require("../routes/customerRoutes");
const { createMockRes, createQueryStub } = require("./helpers");

describe("Auth config, middleware, role guards & registration", () => {
  const originalJwtSecret = process.env.JWT_SECRET;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    process.env.JWT_SECRET = "unit-test-secret";
    process.env.NODE_ENV = "test";
  });

  afterEach((t) => {
    t.mock.restoreAll();
    if (originalJwtSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalJwtSecret;
    }
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it("throws a clear error when JWT_SECRET is missing outside test mode", () => {
    delete process.env.JWT_SECRET;
    process.env.NODE_ENV = "production";

    assert.throws(() => getJwtSecret(), /JWT_SECRET environment variable is required/);

    const req = { headers: { authorization: "Bearer some.token.value" } };
    const res = createMockRes();
    assert.throws(
      () => authMiddleware(req, res, () => {}),
      /JWT_SECRET environment variable is required/
    );
  });

  it("authMiddleware rejects missing/invalid tokens and attaches req.user on valid token", () => {
    const resMissing = createMockRes();
    authMiddleware({ headers: {} }, resMissing, () => {});
    assert.equal(resMissing.statusCode, 401);

    const resInvalid = createMockRes();
    authMiddleware({ headers: { authorization: "Bearer bad-token" } }, resInvalid, () => {});
    assert.equal(resInvalid.statusCode, 401);

    const token = jwt.sign({ id: "u1", role: "SELLER" }, process.env.JWT_SECRET);
    const reqValid = { headers: { authorization: `Bearer ${token}` } };
    const resValid = createMockRes();
    let nextCalled = false;
    authMiddleware(reqValid, resValid, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(reqValid.user.id, "u1");
    assert.equal(reqValid.user.role, "SELLER");
  });

  it("requireRole enforces allowed roles and returns 403 otherwise", () => {
    const guard = requireRole("SELLER");

    const resNoUser = createMockRes();
    guard({}, resNoUser, () => {});
    assert.equal(resNoUser.statusCode, 403);

    const resCustomer = createMockRes();
    guard({ user: { id: "u1", role: "CUSTOMER" } }, resCustomer, () => {});
    assert.equal(resCustomer.statusCode, 403);

    let allowed = false;
    const resSeller = createMockRes();
    guard({ user: { id: "u2", role: "SELLER" } }, resSeller, () => {
      allowed = true;
    });
    assert.equal(allowed, true);
  });

  it("register locks public registration role to CUSTOMER even if SELLER is sent", async (t) => {
    t.mock.method(User, "findOne", async () => null);
    t.mock.method(bcrypt, "hash", async () => "hashed-password");
    let savedRole = null;
    t.mock.method(User.prototype, "save", async function saveStub() {
      savedRole = this.role;
      return this;
    });

    const req = {
      body: {
        name: "Mallory",
        email: "Mallory@Example.com ",
        password: "password123",
        role: "SELLER"
      }
    };
    const res = createMockRes();

    await authController.register(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(savedRole, "CUSTOMER");
    assert.equal(res.body.user.role, "CUSTOMER");
    assert.equal(res.body.user.email, "mallory@example.com");

    const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
    assert.equal(decoded.role, "CUSTOMER");
  });

  it("protects inventory, order status, and customer routes via Express router middleware", async (t) => {
    t.mock.method(Product, "countDocuments", async () => 0);
    t.mock.method(Product, "find", () => createQueryStub([]));
    t.mock.method(Product, "findById", async () => ({ _id: "507f1f77bcf86cd799439011", name: "Demo" }));
    t.mock.method(Order, "aggregate", async () => []);

    const app = express();
    app.use(express.json());
    app.use("/inventory", inventoryRoutes);
    app.use("/order", orderRoutes);
    app.use("/customers", customerRoutes);

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const customerToken = jwt.sign({ id: "507f1f77bcf86cd799439011", role: "CUSTOMER" }, process.env.JWT_SECRET);
    const sellerToken = jwt.sign({ id: "507f1f77bcf86cd799439012", role: "SELLER" }, process.env.JWT_SECRET);

    try {
      // GET /inventory and GET /inventory/:id remain accessible without auth
      const invList = await fetch(`${baseUrl}/inventory`);
      assert.equal(invList.status, 200);

      const invGet = await fetch(`${baseUrl}/inventory/507f1f77bcf86cd799439011`);
      assert.equal(invGet.status, 200);

      // Unauthenticated mutations return 401
      const addAnon = await fetch(`${baseUrl}/inventory/add`, { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
      assert.equal(addAnon.status, 401);

      // CUSTOMER token gets 403 on seller-only endpoints
      const addCust = await fetch(`${baseUrl}/inventory/add`, {
        method: "POST",
        headers: { Authorization: `Bearer ${customerToken}`, "Content-Type": "application/json" },
        body: "{}"
      });
      assert.equal(addCust.status, 403);

      const updateCust = await fetch(`${baseUrl}/inventory/507f1f77bcf86cd799439011`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${customerToken}`, "Content-Type": "application/json" },
        body: "{}"
      });
      assert.equal(updateCust.status, 403);

      const deleteCust = await fetch(`${baseUrl}/inventory/507f1f77bcf86cd799439011`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${customerToken}` }
      });
      assert.equal(deleteCust.status, 403);

      const reduceCust = await fetch(`${baseUrl}/inventory/reduce`, {
        method: "POST",
        headers: { Authorization: `Bearer ${customerToken}`, "Content-Type": "application/json" },
        body: "{}"
      });
      assert.equal(reduceCust.status, 403);

      const statusCust = await fetch(`${baseUrl}/order/status`, {
        method: "POST",
        headers: { Authorization: `Bearer ${customerToken}`, "Content-Type": "application/json" },
        body: "{}"
      });
      assert.equal(statusCust.status, 403);

      const customersCust = await fetch(`${baseUrl}/customers`, {
        headers: { Authorization: `Bearer ${customerToken}` }
      });
      assert.equal(customersCust.status, 403);

      // SELLER passes auth + role middleware (reaches validation/controller)
      const statusSeller = await fetch(`${baseUrl}/order/status`, {
        method: "POST",
        headers: { Authorization: `Bearer ${sellerToken}`, "Content-Type": "application/json" },
        body: "{}"
      });
      assert.equal(statusSeller.status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

