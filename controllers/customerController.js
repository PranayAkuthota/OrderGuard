const Order = require("../models/order");
const { parsePagination, escapeRegex } = require("../utils/queryHelpers");

// Get all customers (aggregated from orders)
exports.getCustomers = async (req, res) => {
  try {
    const { search } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    // MongoDB Aggregation Pipeline
    const pipeline = [
      {
        $group: {
          _id: "$customerEmail",
          name: { $last: "$customerName" },
          email: { $last: "$customerEmail" },
          phone: { $last: "$phone" },
          ordersCount: { $sum: 1 },
          totalSpent: {
            $sum: {
              $cond: [
                { $ne: ["$status", "CANCELLED"] },
                "$totalPrice",
                0
              ]
            }
          },
          lastOrderDate: { $max: "$createdAt" }
        }
      }
    ];

    // Filter by search term
    if (search) {
      const safeRegex = escapeRegex(search);
      pipeline.push({
        $match: {
          $or: [
            { name: { $regex: safeRegex, $options: "i" } },
            { email: { $regex: safeRegex, $options: "i" } }
          ]
        }
      });
    }

    // Run aggregation
    const allCustomers = await Order.aggregate(pipeline);
    
    // Sort by last order date desc
    allCustomers.sort((a, b) => new Date(b.lastOrderDate) - new Date(a.lastOrderDate));

    // Pagination
    const total = allCustomers.length;
    const paginatedCustomers = allCustomers.slice(skip, skip + limit);

    // Format with status
    const customersWithStatus = paginatedCustomers.map(c => ({
      ...c,
      status: c.totalSpent > 0 ? "Active" : "Inactive"
    }));

    res.json({
      customers: customersWithStatus,
      total,
      page,
      pages: Math.ceil(total / limit)
    });
  } catch (err) {
    console.error("getCustomers error:", err);
    res.status(500).send("Error fetching customers ❌");
  }
};
