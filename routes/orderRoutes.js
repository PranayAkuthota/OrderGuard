const express = require("express");
const router = express.Router();
const auth = require("../middleware/authMiddleware");
const { requireRole } = auth;

const {
  createOrder,
  updateOrderStatus,
  getOrders,
  getOrderById
} = require("../controllers/orderController");

// Create order
router.post("/", auth, createOrder);

// Update order status (seller-only)
router.post("/status", auth, requireRole("SELLER"), updateOrderStatus);

// Get orders list
router.get("/", auth, getOrders);

// Get order details
router.get("/:id", auth, getOrderById);

module.exports = router;