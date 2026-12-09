const mongoose = require("mongoose");
const { config } = require("./index");

mongoose.set("strictQuery", true);

async function connectDatabase() {
  await mongoose.connect(config.mongoUri, {
    serverSelectionTimeoutMS: 15000,
  });

  console.log("✅ MongoDB connected");

  mongoose.connection.on("disconnected", () =>
    console.warn("⚠️  MongoDB disconnected")
  );
  mongoose.connection.on("reconnected", () =>
    console.log("✅ MongoDB reconnected")
  );
}

module.exports = { connectDatabase };
