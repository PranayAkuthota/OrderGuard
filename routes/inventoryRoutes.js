const express = require("express");
const router = express.Router();

const {
  getInventory,
  reduceInventory,
  addInventory,
  updateInventory,
  deleteInventory,
  getInventoryById
} = require("../controllers/inventoryController");

const auth = require("../middleware/authMiddleware");
const { requireRole } = auth;

// Get all inventory
router.get("/", getInventory);

// Reduce stock (seller-only)
router.post("/reduce", auth, requireRole("SELLER"), reduceInventory);

// Add inventory (seller-only)
router.post("/add", auth, requireRole("SELLER"), addInventory);

// Update inventory (seller-only)
router.put("/:id", auth, requireRole("SELLER"), updateInventory);

// Delete inventory (seller-only)
router.delete("/:id", auth, requireRole("SELLER"), deleteInventory);

// Get single product
router.get("/:id", getInventoryById);

module.exports = router;