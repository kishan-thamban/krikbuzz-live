import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { defineConfig } from "prisma/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

if (!process.env["DATABASE_URL"]) {
  config({
    path: path.resolve(__dirname, "../../apps/api/.env"),
    override: false,
  });
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    // Prefer Neon's direct (unpooled, port 5432) URL for migrations when provided.
    url: process.env["DIRECT_URL"] || process.env["DATABASE_URL"],
  },
});
