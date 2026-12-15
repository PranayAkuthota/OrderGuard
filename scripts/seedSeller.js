require("dotenv").config();
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const User = require("../models/User");

/**
 * Parse CLI flags (--email=..., --password=..., --name=..., --promote) with env var fallbacks.
 */
function parseSeedArgs(argv = process.argv.slice(2), env = process.env) {
  const options = {
    email: env.SELLER_EMAIL || "",
    password: env.SELLER_PASSWORD || "",
    name: env.SELLER_NAME || "Store Admin",
    promote: false
  };

  for (const arg of argv) {
    if (arg === "--promote") {
      options.promote = true;
    } else if (arg.startsWith("--email=")) {
      options.email = arg.slice("--email=".length);
    } else if (arg.startsWith("--password=")) {
      options.password = arg.slice("--password=".length);
    } else if (arg.startsWith("--name=")) {
      options.name = arg.slice("--name=".length);
    }
  }

  return {
    ...options,
    email: String(options.email).trim().toLowerCase(),
    name: String(options.name).trim() || "Store Admin"
  };
}

/**
 * Create a SELLER account or promote an existing account to SELLER without exposing
 * a public SELLER self-registration endpoint.
 */
async function seedOrPromoteSeller({ email, password, name = "Store Admin", promote = false }) {
  if (!email) {
    throw new Error("SELLER_EMAIL or --email=<email> is required");
  }

  const existing = await User.findOne({ email });

  if (existing) {
    if (!promote) {
      throw new Error(`User ${email} already exists (pass --promote to upgrade role to SELLER)`);
    }
    existing.role = "SELLER";
    await existing.save();
    return { action: "promoted", user: { id: existing._id, email: existing.email, role: existing.role } };
  }

  if (promote) {
    throw new Error(`No existing user found for ${email} to promote`);
  }

  if (!password || String(password).length < 6) {
    throw new Error("SELLER_PASSWORD or --password=<password> (min 6 characters) is required");
  }

  const hashedPassword = await bcrypt.hash(String(password), 10);
  const seller = new User({
    name,
    email,
    password: hashedPassword,
    role: "SELLER"
  });
  await seller.save();

  return { action: "created", user: { id: seller._id, email: seller.email, role: seller.role } };
}

async function main() {
  const options = parseSeedArgs();
  const uri = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/orderguard";

  await mongoose.connect(uri);
  try {
    const result = await seedOrPromoteSeller(options);
    console.log(`Seller ${result.action}: ${result.user.email} (${result.user.role})`);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Failed to seed/promote seller:", err.message);
    console.error(
      "Usage: npm run seed:seller -- --email=seller@example.com --password=your-secret-password [--name=\"Store Admin\"]\n" +
      "   or: npm run seed:seller -- --email=existing@example.com --promote"
    );
    process.exit(1);
  });
}

module.exports = {
  parseSeedArgs,
  seedOrPromoteSeller
};
