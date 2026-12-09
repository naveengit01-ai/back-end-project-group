/**
 * DWJD API entry point.
 *
 * The application now lives in ./src (config, middleware, routes,
 * services, jobs, realtime). This file stays so existing deploy
 * commands ("node Mongod.js" / "npm start") keep working.
 */
require("./src/server");
