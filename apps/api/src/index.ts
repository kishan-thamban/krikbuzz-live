import app from "./app.js";

const PORT = Number(process.env.PORT) || 4000;

const server = app.listen(PORT, () => {
  console.log(`Krikbuzz Live API running at http://localhost:${PORT}`);
});

export { app, server };