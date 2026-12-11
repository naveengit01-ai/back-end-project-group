const http = require("http");
const mongoose = require("mongoose");
const { config, validateConfig } = require("./config");
const { connectDatabase } = require("./config/db");
const { createApp } = require("./app");
const { initSocket } = require("./realtime/socket");
const { startJobs } = require("./jobs");

async function start() {
  validateConfig();
  await connectDatabase();

  const app = createApp();
  const server = http.createServer(app);
  initSocket(server);
  startJobs();

  server.listen(config.port, () => {
    console.log(`🚀 DWJD API running on port ${config.port} (${config.env})`);
  });

  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down…`);
    server.close(() => {
      mongoose.connection.close(false).finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

start().catch((error) => {
  console.error("❌ Failed to start server:", error.message);
  process.exit(1);
});
