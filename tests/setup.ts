import "dotenv/config";
import process from "node:process";

const testDatabaseUrl = process.env.DATABASE_URL_TEST;

if (!testDatabaseUrl) {
  throw new Error("DATABASE_URL_TEST is missing. Tests cannot run safely.");
}

let testUrl: URL;

try {
  testUrl = new URL(testDatabaseUrl);
} catch {
  throw new Error("DATABASE_URL_TEST is not a valid URL.");
}

if (testUrl.protocol !== "postgresql:" && testUrl.protocol !== "postgres:") {
  throw new Error("DATABASE_URL_TEST must use PostgreSQL.");
}

if (testUrl.pathname !== "/tomato_live_test") {
  throw new Error("Safety check failed: tests must use tomato_live_test.");
}

process.env.DATABASE_URL = testDatabaseUrl;
process.env.NODE_ENV = "test";

console.log("Test database safety check passed.");
