import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import { prisma } from "./lib/prisma.js";
import { redis } from "./lib/redis.js";

const app: Express = express();

app.use(helmet());
app.use(cors());
app.use(express.json());

app.get("/api/health", async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    await redis.ping();

    res.status(200).json({
      status: "ok",
      database: "connected",
      redis: "connected",
    });
  } catch (error) {
    console.error("Health check failed:", error);
    res.status(503).json({ status: "error" });
  }
});

export default app;