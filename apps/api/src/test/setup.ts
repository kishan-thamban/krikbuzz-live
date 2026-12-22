import { config as loadDotenv } from "dotenv";
import { assertIsolatedTestEnv } from "./isolation.js";

// Load .env without overwriting explicitly passed env vars
loadDotenv({ override: false });

// Enforce NODE_ENV=test and isolated DB/Redis targets before any test suite runs.
assertIsolatedTestEnv(process.env);
