const mongoose = require("mongoose");
const Order = require("../models/order");
const Product = require("../models/Product");
const { canTransition } = require("../services/ruleEngine");
const { parsePagination, escapeRegex, parseSort } = require("../utils/queryHelpers");
const { syncProductAvailabilityStatus } = require("../utils/productStatus");

const ALLOWED_ORDER_SORT_FIELDS = ["createdAt", "totalPrice", "status", "customerName"];
const PRE_SHIPPED_STATUSES = new Set(["PENDING", "CONFIRMED", "PACKED"]);
const MAX_TRANSACTION_RETRIES = 3;

function createAppError(message, statusCode = 400, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.isBusinessError = statusCode >= 400 && statusCode < 500;
  return Object.assign(err, extra);
}

/**
 * Validate order items and aggregate duplicate productId entries into combined quantities.
 */
function normalizeAndValidateOrderItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw createAppError("Customer metadata and order items are required ❌", 400);
  }

  const quantityByProduct = new Map();

  for (const item of items) {
    const rawId = item?.productId;
    const productId = rawId !== undefined && rawId !== null ? String(rawId).trim() : "";

    if (!mongoose.Types.ObjectId.isValid(productId)) {
      throw createAppError(`Invalid productId: ${rawId} ❌`, 400);
    }

    const qty = item?.quantity;
    if (!Number.isInteger(qty) || qty <= 0) {
      throw createAppError(`Quantity must be a positive integer for product ${productId} ❌`, 400);
    }

    quantityByProduct.set(productId, (quantityByProduct.get(productId) || 0) + qty);
  }

  return Array.from(quantityByProduct.entries()).map(([productId, quantity]) => ({
    productId,
    quantity
  }));
}

/**
 * Determine whether a MongoDB error reflects lack of replica-set transaction support
 * rather than a business/validation failure.
 */
function isUnsupportedTransactionError(err) {
  if (!err || err.isBusinessError || err.name === "ValidationError" || err.name === "CastError") {
    return false;
  }

  const msg = err.message || "";
  return (
    err.code === 20 ||
    err.codeName === "IllegalOperation" ||
    err.codeName === "CommandNotSupportedOnReplicaSetMember" ||
    msg.includes("Transaction numbers are only allowed on a replica set member") ||
    msg.includes("Sessions are not supported") ||
    msg.includes("does not support retryable writes")
  );
}

/**
 * Determine whether a MongoDB transaction failure is a transient write conflict
 * safe to abort and retry from a fresh transaction.
 */
function isTransientTransactionError(err) {
  if (
    !err ||
    err.isBusinessError ||
    err.name === "ValidationError" ||
    err.name === "CastError" ||
    isUnsupportedTransactionError(err)
  ) {
    return false;
  }

  return (
    err.code === 112 ||
    err.codeName === "WriteConflict" ||
    (typeof err.hasErrorLabel === "function" && err.hasErrorLabel("TransientTransactionError")) ||
    (Array.isArray(err.errorLabels) && err.errorLabels.includes("TransientTransactionError")) ||
    (err.errorLabelSet instanceof Set && err.errorLabelSet.has("TransientTransactionError"))
  );
}

/**
 * Shared stock reservation and order persistence logic used by both transactional
 * and standalone compensation paths.
 */
async function reserveItemsAndCreateOrder(orderInput, { session = null, onReserved = null } = {}) {
  const { customerName, customerEmail, phone, address, paymentMethod, items, userId } = orderInput;

  let totalPrice = 0;
  const orderItemsSnapshot = [];

  for (const item of items) {
    const queryOpts = { returnDocument: "after", runValidators: true };
    if (session) {
      queryOpts.session = session;
    }

    const updatedProduct = await Product.findOneAndUpdate(
      { _id: item.productId, stock: { $gte: item.quantity } },
      { $inc: { stock: -item.quantity, reservedStock: item.quantity } },
      queryOpts
    );

    if (!updatedProduct) {
      const existingQuery = Product.findById(item.productId);
      const existingProduct = session ? await existingQuery.session(session) : await existingQuery;
      if (!existingProduct) {
        throw createAppError(`Product not found: ${item.productId} ❌`, 404);
      }
      throw createAppError(
        `Insufficient stock for ${existingProduct.name}. Available: ${existingProduct.stock} ❌`,
        400
      );
    }

    if (onReserved) {
      onReserved({ productId: updatedProduct._id, quantity: item.quantity });
    }

    await syncProductAvailabilityStatus(updatedProduct, { session });

    totalPrice += updatedProduct.price * item.quantity;
    orderItemsSnapshot.push({
      productId: updatedProduct._id,
      productName: updatedProduct.name,
      sku: updatedProduct.sku,
      price: updatedProduct.price,
      quantity: item.quantity
    });
  }

  const order = new Order({
    userId,
    customerName,
    customerEmail,
    phone,
    address,
    paymentMethod,
    items: orderItemsSnapshot,
    totalPrice,
    status: "PENDING"
  });

  await order.save(session ? { session } : undefined);
  return order;
}

async function processOrderCreation(orderInput, session) {
  return reserveItemsAndCreateOrder(orderInput, { session });
}

async function processOrderCreationWithCompensation(orderInput) {
  const modifiedProducts = [];

  try {
    return await reserveItemsAndCreateOrder(orderInput, {
      onReserved: (entry) => modifiedProducts.push(entry)
    });
  } catch (err) {
    const rollbackFailures = [];

    for (const mod of modifiedProducts) {
      try {
        const rolledBack = await Product.findOneAndUpdate(
          { _id: mod.productId, reservedStock: { $gte: mod.quantity } },
          { $inc: { stock: mod.quantity, reservedStock: -mod.quantity } },
          { returnDocument: "after", runValidators: true }
        );
        if (!rolledBack) {
          rollbackFailures.push(
            `${mod.productId}: insufficient reservedStock to rollback ${mod.quantity}`
          );
        } else {
          await syncProductAvailabilityStatus(rolledBack);
        }
      } catch (rbErr) {
        rollbackFailures.push(`${mod.productId}: ${rbErr.message}`);
      }
    }

    if (rollbackFailures.length > 0) {
      throw createAppError(
        `Order creation failed (${err.message}) and stock rollback failed: ${rollbackFailures.join("; ")}`,
        500,
        { isBusinessError: false, rollbackFailures, cause: err }
      );
    }

    throw err;
  }
}

// GET ALL ORDERS (with search, pagination, status filtering)
exports.getOrders = async (req, res) => {
  try {
    if (!req.user?.id) {
      return res.status(401).send("Access denied ❌");
    }

    const { search, status, sort = "createdAt_desc" } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    const query = {};

    if (req.user.role === "CUSTOMER") {
      query.userId = req.user.id;
    } else if (req.user.role !== "SELLER") {
      return res.status(403).send("Access denied: Insufficient permissions ❌");
    }

    if (status && status !== "All") {
      query.status = status;
    }

    if (search) {
      if (mongoose.Types.ObjectId.isValid(search)) {
        query._id = search;
      } else {
        const safeRegex = escapeRegex(search);
        query.$or = [
          { customerName: { $regex: safeRegex, $options: "i" } },
          { customerEmail: { $regex: safeRegex, $options: "i" } }
        ];
      }
    }

    const sortOption = parseSort(sort, ALLOWED_ORDER_SORT_FIELDS, { createdAt: -1 });

    const total = await Order.countDocuments(query);
    const orders = await Order.find(query)
      .populate("items.productId")
      .sort(sortOption)
      .skip(skip)
      .limit(limit);

    res.json({
      orders,
      total,
      page,
      pages: Math.ceil(total / limit)
    });
  } catch (err) {
    console.error("getOrders error:", err);
    res.status(500).send("Error fetching orders ❌");
  }
};

// GET ORDER BY ID
exports.getOrderById = async (req, res) => {
  try {
    if (!req.user?.id) {
      return res.status(401).send("Access denied ❌");
    }

    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).send("Invalid Order ID ❌");
    }

    const order = await Order.findById(id).populate("items.productId");
    if (!order) {
      return res.status(404).send("Order not found ❌");
    }

    if (req.user.role === "CUSTOMER") {
      if (!order.userId || order.userId.toString() !== String(req.user.id)) {
        return res.status(403).send("Access denied: You can only view your own orders ❌");
      }
    } else if (req.user.role !== "SELLER") {
      return res.status(403).send("Access denied: Insufficient permissions ❌");
    }

    res.json(order);
  } catch (err) {
    console.error("getOrderById error:", err);
    res.status(500).send("Error fetching order details ❌");
  }
};

// CREATE ORDER
exports.createOrder = async (req, res) => {
  if (!req.user?.id) {
    return res.status(401).send("Access denied ❌");
  }

  const { customerName, customerEmail, phone, address, paymentMethod, items } = req.body;

  if (!customerName || !customerEmail || !address) {
    return res.status(400).send("Customer metadata and order items are required ❌");
  }

  let normalizedItems;
  try {
    normalizedItems = normalizeAndValidateOrderItems(items);
  } catch (validationErr) {
    return res.status(validationErr.statusCode || 400).send(validationErr.message);
  }

  const orderInput = {
    customerName,
    customerEmail,
    phone,
    address,
    paymentMethod,
    items: normalizedItems,
    userId: req.user.id
  };

  let session = null;
  try {
    session = await mongoose.startSession();

    for (let attempt = 0; attempt <= MAX_TRANSACTION_RETRIES; attempt += 1) {
      session.startTransaction();
      try {
        const result = await processOrderCreation(orderInput, session);
        await session.commitTransaction();
        return res.status(201).json(result);
      } catch (err) {
        try {
          await session.abortTransaction();
        } catch (abortErr) {
          // Ignore abort errors when standalone MongoDB does not support transactions or server already aborted
        }

        if (isUnsupportedTransactionError(err)) {
          console.warn("MongoDB replica sets are not configured. Falling back to compensatory atomic stock updates...");
          try {
            const result = await processOrderCreationWithCompensation(orderInput);
            return res.status(201).json(result);
          } catch (fallbackErr) {
            console.error("Order creation failed on fallback compensation:", fallbackErr);
            return res.status(fallbackErr.statusCode || 400).send(fallbackErr.message);
          }
        }

        if (isTransientTransactionError(err) && attempt < MAX_TRANSACTION_RETRIES) {
          const backoffMs = 15 * (attempt + 1) + Math.floor(Math.random() * 15);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }

        if (isTransientTransactionError(err)) {
          console.error("Order creation failed after transient transaction retries:", err);
          return res
            .status(409)
            .send("Order could not be completed due to concurrent inventory update; please retry ❌");
        }

        console.error("Order creation failed:", err);
        return res.status(err.statusCode || 400).send(err.message);
      }
    }
  } catch (sessionErr) {
    console.error("Order creation session error:", sessionErr);
    return res.status(sessionErr.statusCode || 500).send(sessionErr.message);
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};

/**
 * Apply and rollback-protect per-item inventory adjustments for a claimed status transition.
 */
async function applyInventoryTransition(items, { restoreStock }) {
  const applied = [];

  try {
    for (const item of items) {
      const incUpdate = restoreStock
        ? { stock: item.quantity, reservedStock: -item.quantity }
        : { reservedStock: -item.quantity };

      const updated = await Product.findOneAndUpdate(
        { _id: item.productId, reservedStock: { $gte: item.quantity } },
        { $inc: incUpdate },
        { returnDocument: "after", runValidators: true }
      );

      if (!updated) {
        throw createAppError(
          `Cannot release reservedStock for product ${item.productId}: insufficient reservedStock or missing product`,
          409
        );
      }

      if (restoreStock) {
        await syncProductAvailabilityStatus(updated);
      }

      applied.push(item);
    }
  } catch (err) {
    const rollbackErrors = [];
    for (const item of applied) {
      try {
        const revertInc = restoreStock
          ? { stock: -item.quantity, reservedStock: item.quantity }
          : { reservedStock: item.quantity };

        const filter = restoreStock
          ? { _id: item.productId, stock: { $gte: item.quantity } }
          : { _id: item.productId };

        const reverted = await Product.findOneAndUpdate(
          filter,
          { $inc: revertInc },
          { returnDocument: "after", runValidators: true }
        );
        if (!reverted) {
          rollbackErrors.push(`${item.productId}: unable to revert inventory`);
        }
      } catch (rbErr) {
        rollbackErrors.push(`${item.productId}: ${rbErr.message}`);
      }
    }

    if (rollbackErrors.length > 0) {
      throw createAppError(
        `${err.message}; inventory rollback errors: ${rollbackErrors.join("; ")}`,
        500,
        { isBusinessError: false }
      );
    }
    throw err;
  }
}

// UPDATE ORDER STATUS
exports.updateOrderStatus = async (req, res) => {
  try {
    if (!req.user?.id) {
      return res.status(401).send("Access denied ❌");
    }
    if (req.user.role !== "SELLER") {
      return res.status(403).send("Access denied: Seller role required ❌");
    }

    const { orderId, newStatus } = req.body;

    if (!orderId || !newStatus) {
      return res.status(400).send("Order ID and new status are required ❌");
    }

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).send("Invalid Order ID ❌");
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).send("Order not found ❌");
    }

    const currentStatus = order.status;

    if (!canTransition(currentStatus, newStatus)) {
      return res.status(400).send(`Invalid status transition from ${currentStatus} to ${newStatus} ❌`);
    }

    // Atomically claim the status transition before updating inventory
    const updatedOrder = await Order.findOneAndUpdate(
      { _id: orderId, status: currentStatus },
      { $set: { status: newStatus } },
      { returnDocument: "after", runValidators: true }
    );

    if (!updatedOrder) {
      return res.status(409).send("Order status was modified concurrently; please retry ❌");
    }

    const shouldRestoreStock = newStatus === "CANCELLED";
    const shouldReleaseReserve =
      (newStatus === "SHIPPED" || newStatus === "DELIVERED") &&
      PRE_SHIPPED_STATUSES.has(currentStatus);

    if (shouldRestoreStock || shouldReleaseReserve) {
      try {
        await applyInventoryTransition(order.items, { restoreStock: shouldRestoreStock });
      } catch (invErr) {
        await Order.findOneAndUpdate(
          { _id: orderId, status: newStatus },
          { $set: { status: currentStatus } },
          { returnDocument: "after", runValidators: true }
        );
        return res.status(invErr.statusCode || 500).send(invErr.message);
      }
    }

    res.json(updatedOrder);
  } catch (err) {
    console.error("updateOrderStatus error:", err);
    res.status(500).send("Error updating order status ❌");
  }
};

exports._helpers = {
  normalizeAndValidateOrderItems,
  isUnsupportedTransactionError,
  isTransientTransactionError
};
