import express, { type ErrorRequestHandler } from "express";
import { attachCaller, type ClaimsSource } from "../../shared/caller";
import { getAuthData } from "./authentication";
import { addressesRouter } from "./routes/addresses";
import { billingRouter } from "./routes/billing";
import { customersRouter } from "./routes/customers";
import { filesRouter } from "./routes/files";
import { invoicesRouter } from "./routes/invoices";
import { jobsRouter } from "./routes/jobs";
import { jobTypesRouter } from "./routes/jobTypes";
import { notesRouter } from "./routes/notes";
import { outcodesRouter } from "./routes/outcodes";
import { settingsRouter } from "./routes/settings";

const MANDATORY_ENV_VARS = ["TABLE_NAME", "USER_POOL_ID"];

const checkEnvVars = () => {
  const missingEnvVars = MANDATORY_ENV_VARS.filter(
    (envVar) => process.env[envVar] === undefined
  );
  if (missingEnvVars.length > 0) {
    throw new Error(`Missing required env vars: ${missingEnvVars.join(", ")}`);
  }
};

const errorStatus = (err: unknown) =>
  typeof err === "object" &&
  err !== null &&
  "status" in err &&
  typeof err.status === "number" &&
  err.status < 500
    ? err.status
    : 500;

export const createApp = (claims: ClaimsSource) => {
  checkEnvVars();

  const app = express();

  app.use(express.json());
  // Express 4's body-parser always set req.body; handlers destructure it.
  app.use((req, _res, next) => {
    req.body ??= {};
    next();
  });
  app.use(attachCaller(claims));
  app.use(async (req, _res, next) => {
    req.authData = await getAuthData(req);
    next();
  });

  app.use(customersRouter);
  app.use(settingsRouter);
  app.use(invoicesRouter);
  app.use(billingRouter);
  app.use(outcodesRouter);
  app.use(addressesRouter);
  app.use(jobsRouter);
  app.use(jobTypesRouter);
  app.use(filesRouter);
  app.use(notesRouter);

  const errorHandler: ErrorRequestHandler = (
    err: unknown,
    _req,
    res,
    _next
  ) => {
    console.error(err);
    res
      .status(errorStatus(err))
      .json({ error: err instanceof Error ? err.message : String(err) });
  };
  app.use(errorHandler);

  return app;
};
