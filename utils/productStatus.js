const Product = require("../models/Product");

/**
 * Synchronize Product.status between ACTIVE and OUT_OF_STOCK based on stock level.
 * Leaves DRAFT products unchanged and uses conditional filters for concurrency safety.
 */
async function syncProductAvailabilityStatus(product, { session = null } = {}) {
  if (!product || !product._id) {
    return product;
  }

  const opts = session ? { session } : undefined;

  if (product.stock <= 0 && product.status === "ACTIVE") {
    await Product.findOneAndUpdate(
      { _id: product._id, stock: { $lte: 0 }, status: "ACTIVE" },
      { $set: { status: "OUT_OF_STOCK" } },
      opts
    );
    product.status = "OUT_OF_STOCK";
  } else if (product.stock > 0 && product.status === "OUT_OF_STOCK") {
    await Product.findOneAndUpdate(
      { _id: product._id, stock: { $gt: 0 }, status: "OUT_OF_STOCK" },
      { $set: { status: "ACTIVE" } },
      opts
    );
    product.status = "ACTIVE";
  }

  return product;
}

module.exports = { syncProductAvailabilityStatus };
