const express = require("express");
const router = express.Router();
const { getCustomers } = require("../controllers/customerController");
const auth = require("../middleware/authMiddleware");
const { requireRole } = auth;

// Customer listing (seller-only)
router.get("/", auth, requireRole("SELLER"), getCustomers);

module.exports = router;
