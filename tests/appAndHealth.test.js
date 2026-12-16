const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const mongoose = require("mongoose");

const { createApp } = require("../app");
const errorHandler = require("../middleware/errorMiddleware");
const { createMockRes } = require("./helpers");

async function requestJson(app, method, path, { headers = {}, rawBody = null } = {}) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    return await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method,
          headers
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () => {
            let json = null;
            try {
              json = JSON.parse(data);
            } catch {
              json = null;
            }
            resolve({ statusCode: res.statusCode, text: data, json });
          });
        }
      );
      req.on("error", reject);
      if (rawBody !== null) {
        req.write(rawBody);
      }
      req.end();
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("Health endpoints & centralized error middleware", () => {
  afterEach((t) => {
    t.mock.restoreAll();
  });

  it("reports 503 degraded when DB is disconnected and 200 ok when connected on /health and /api/health", async (t) => {
    const app = createApp();
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      mongoose.connection,
      "readyState"
    );

    try {
      Object.defineProperty(mongoose.connection, "readyState", {
        configurable: true,
        get: () => 0
      });

      const resDisconnected = await requestJson(app, "GET", "/health");
      assert.equal(resDisconnected.statusCode, 503);
      assert.equal(resDisconnected.json.status, "degraded");
      assert.equal(resDisconnected.json.dbConnected, false);
      assert.equal(resDisconnected.json.dbState, "disconnected");

      Object.defineProperty(mongoose.connection, "readyState", {
        configurable: true,
        get: () => 1
      });

      const resConnected = await requestJson(app, "GET", "/api/health");
      assert.equal(resConnected.statusCode, 200);
      assert.equal(resConnected.json.status, "ok");
      assert.equal(resConnected.json.dbConnected, true);
      assert.equal(resConnected.json.dbState, "connected");
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(mongoose.connection, "readyState", originalDescriptor);
      } else {
        delete mongoose.connection.readyState;
      }
    }
  });

  it("returns structured 400 JSON when receiving malformed JSON body", async () => {
    const app = createApp();
    const res = await requestJson(app, "POST", "/order", {
      headers: { "content-type": "application/json" },
      rawBody: "{ invalid-json"
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.json.error, "Invalid JSON request body");
  });

  it("maps Mongoose ValidationError, CastError, duplicate key, and unexpected 500 errors cleanly", () => {
    const resVal = createMockRes();
    const valErr = new Error("Path `price` is required");
    valErr.name = "ValidationError";
    errorHandler(valErr, {}, resVal, () => {});
    assert.equal(resVal.statusCode, 400);
    assert.equal(resVal.body.error, "Path `price` is required");

    const resCast = createMockRes();
    const castErr = new Error("Cast to ObjectId failed");
    castErr.name = "CastError";
    castErr.path = "_id";
    errorHandler(castErr, {}, resCast, () => {});
    assert.equal(resCast.statusCode, 400);
    assert.equal(resCast.body.error, "Invalid _id");

    const resDup = createMockRes();
    const dupErr = new Error("E11000");
    dupErr.code = 11000;
    errorHandler(dupErr, {}, resDup, () => {});
    assert.equal(resDup.statusCode, 409);
    assert.equal(resDup.body.error, "Duplicate resource conflict");

    const origNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const res500 = createMockRes();
      errorHandler(new Error("Internal DB details"), {}, res500, () => {});
      assert.equal(res500.statusCode, 500);
      assert.equal(res500.body.error, "Internal server error");
    } finally {
      if (origNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = origNodeEnv;
    }
  });
});

