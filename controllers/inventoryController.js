const mongoose = require("mongoose");
const Product = require("../models/Product");
const { parsePagination, escapeRegex, parseSort } = require("../utils/queryHelpers");
const { syncProductAvailabilityStatus } = require("../utils/productStatus");

const ALLOWED_INVENTORY_SORT_FIELDS = ["createdAt", "name", "sku", "price", "stock", "category"];
const ALLOWED_UPDATE_FIELDS = [
  "name",
  "sku",
  "description",
  "category",
  "price",
  "stock",
  "reservedStock",
  "reorderThreshold",
  "imageUrl",
  "status"
];

// Get all inventory with pagination, filtering, search, and sorting
exports.getInventory = async (req, res) => {
  try {
    const { search, category, status, sort } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    const query = {};

    if (search) {
      const safeRegex = escapeRegex(search);
      query.$or = [
        { name: { $regex: safeRegex, $options: "i" } },
        { sku: { $regex: safeRegex, $options: "i" } }
      ];
    }

    if (category && category !== "All") {
      query.category = category;
    }

    if (status && status !== "All") {
      query.status = status;
    }

    const sortOption = parseSort(sort, ALLOWED_INVENTORY_SORT_FIELDS, { createdAt: -1 });

    const total = await Product.countDocuments(query);
    const products = await Product.find(query)
      .sort(sortOption)
      .skip(skip)
      .limit(limit);

    res.json({
      products,
      total,
      page,
      pages: Math.ceil(total / limit)
    });
  } catch (err) {
    console.error("getInventory error:", err);
    res.status(500).send("Error fetching inventory ❌");
  }
};

// Reduce stock (protected/atomic update)
exports.reduceInventory = async (req, res) => {
  try {
    const { product_id, quantity } = req.body;

    if (!product_id || !mongoose.Types.ObjectId.isValid(product_id)) {
      return res.status(400).send("Valid product ID is required ❌");
    }

    if (!Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).send("Quantity must be a positive integer ❌");
    }

    const product = await Product.findOneAndUpdate(
      { _id: product_id, stock: { $gte: quantity } },
      { $inc: { stock: -quantity } },
      { returnDocument: "after", runValidators: true }
    );

    if (!product) {
      return res.status(400).send("Not enough stock available ❌");
    }

    await syncProductAvailabilityStatus(product);

    res.send("Stock updated successfully ✅");
  } catch (err) {
    console.error("reduceInventory error:", err);
    res.status(500).send("Error reducing inventory ❌");
  }
};

// Add inventory (Create Product)
exports.addInventory = async (req, res) => {
  try {
    const { name, sku, description, category, price, stock, imageUrl, status, reorderThreshold } = req.body;

    if (!name || !sku || price === undefined || stock === undefined) {
      return res.status(400).send("Name, SKU, Price, and Stock are required fields ❌");
    }

    const existing = await Product.findOne({ sku });
    if (existing) {
      return res.status(400).send("Product with this SKU already exists ❌");
    }

    const product = new Product({
      name,
      sku,
      description,
      category,
      price,
      stock,
      imageUrl,
      status: status || (stock > 0 ? "ACTIVE" : "OUT_OF_STOCK"),
      reorderThreshold: reorderThreshold !== undefined ? reorderThreshold : 10
    });

    await product.save();
    res.status(201).json(product);
  } catch (err) {
    console.error("addInventory error:", err);
    res.status(500).send("Error adding product ❌");
  }
};

// Update inventory
exports.updateInventory = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).send("Invalid Product ID ❌");
    }

    const updateData = {};
    for (const field of ALLOWED_UPDATE_FIELDS) {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    }

    if (updateData.stock !== undefined) {
      const parsedStock = Number.parseInt(updateData.stock, 10);
      if (!Number.isFinite(parsedStock) || parsedStock < 0) {
        return res.status(400).send("Stock must be a non-negative integer ❌");
      }
      updateData.stock = parsedStock;
      if (parsedStock <= 0 && updateData.status !== "DRAFT") {
        updateData.status = "OUT_OF_STOCK";
      } else if (parsedStock > 0 && updateData.status === "OUT_OF_STOCK") {
        updateData.status = "ACTIVE";
      }
    }

    const product = await Product.findByIdAndUpdate(id, updateData, {
      returnDocument: "after",
      runValidators: true
    });

    if (!product) {
      return res.status(404).send("Product not found ❌");
    }

    if (updateData.stock !== undefined && updateData.status === undefined) {
      await syncProductAvailabilityStatus(product);
    }

    res.json(product);
  } catch (err) {
    console.error("updateInventory error:", err);
    res.status(500).send("Error updating product ❌");
  }
};

// Delete inventory
exports.deleteInventory = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).send("Invalid Product ID ❌");
    }

    const product = await Product.findByIdAndDelete(id);

    if (!product) {
      return res.status(404).send("Product not found ❌");
    }

    res.send("Product deleted successfully ✅");
  } catch (err) {
    console.error("deleteInventory error:", err);
    res.status(500).send("Error deleting product ❌");
  }
};

// Get single product
exports.getInventoryById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).send("Invalid Product ID ❌");
    }

    const product = await Product.findById(id);

    if (!product) {
      return res.status(404).send("Product not found ❌");
    }

    res.json(product);
  } catch (err) {
    console.error("getInventoryById error:", err);
    res.status(500).send("Error fetching product ❌");
  }
};
