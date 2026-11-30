import { Router } from "express";
import { getOutcodes } from "../db/customers";

export const outcodesRouter = Router();

outcodesRouter.get("/outcodes", async function (_req, res) {
  const { outcodes } = await getOutcodes();
  res.json({ outcodes });
});
