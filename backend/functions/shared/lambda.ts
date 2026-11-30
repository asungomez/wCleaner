import serverlessExpress, {
  getCurrentInvoke,
} from "@codegenie/serverless-express";
import type { Express } from "express";
import type { ClaimsSource } from "./caller";

export const lambdaClaims: ClaimsSource = () =>
  getCurrentInvoke().event?.requestContext?.authorizer?.jwt?.claims;

export const createHandler = (app: Express) => serverlessExpress({ app });
