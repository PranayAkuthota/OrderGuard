const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
require("dotenv").config();

const errorHandler = require("./middleware/errorMiddleware");

const DB_READY_STATES = {
  0: "disconnected",
  1: "connected",
  2: "connecting",
  3: "disconnecting"
};

function healthHandler(req, res) {
  const readyState = mongoose.connection.readyState;
  const dbConnected = readyState === 1;
  res.status(dbConnected ? 200 : 503).json({
    status: dbConnected ? "ok" : "degraded",
    service: "orderguard-api",
    dbConnected,
    dbState: DB_READY_STATES[readyState] || "unknown",
    uptimeSeconds: Math.floor(process.uptime())
  });
}

function createApp() {
  const app = express();
  app.use(cors());
  app.use(express.json());

  // Routes
  app.use("/auth", require("./routes/authRoutes"));
  app.use("/inventory", require("./routes/inventoryRoutes"));
  app.use("/order", require("./routes/orderRoutes"));
  app.use("/customers", require("./routes/customerRoutes"));

  app.get("/", (req, res) => {
    res.send("OrderGuard API Running 🚀");
  });

  app.get("/health", healthHandler);
  app.get("/api/health", healthHandler);

  app.use(errorHandler);
  return app;
}

const app = createApp();

if (require.main === module) {
  const connectMongo = require("./config/mongo");
  connectMongo();

  const PORT = process.env.PORT || 5001;
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = app;
module.exports.createApp = createApp;



