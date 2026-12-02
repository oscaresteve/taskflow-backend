import { Router } from "express";

export const healthRouter = Router();

// A propósito no toca la base de datos: la plataforma decide con esta respuesta si el despliegue
// está vivo, y si consultara Postgres un hipo de Neon lo tumbaría sin que al proceso le pase nada.
healthRouter.get("/health", (_req, res) => {
  res.json({ status: "ok", uptime: Math.floor(process.uptime()) });
});
