import { Router, type Response } from "express";
import {
  addJobType,
  deleteJobType,
  editJobType,
  getJobTypes,
} from "../db/jobTypes";
import { mapJobType, mapJobTypeFromRequestBody } from "../mappers";

export const jobTypesRouter = Router();

const VALIDATION_ERRORS = new Map<unknown, string>([
  ["NAME_CANNOT_BE_EMPTY", "Name cannot be empty"],
  ["COLOR_CANNOT_BE_EMPTY", "Color cannot be empty"],
  ["NAME_ALREADY_EXISTS", "Name cannot be duplicated"],
  ["COLOR_ALREADY_EXISTS", "Color cannot be duplicated"],
]);

// 400 for the db validation errors; anything else is rethrown.
const sendJobTypeValidationError = (res: Response, error: unknown) => {
  const message = VALIDATION_ERRORS.get(error);
  if (!message) throw error;
  res.status(400).json({ error: message });
};

jobTypesRouter.post("/job-type", async function (req, res) {
  const groups = req.authData?.groups;
  const isAdmin = groups?.includes("Admin");
  if (!isAdmin) {
    res.status(403).json({ error: "You must be Admin" });
    return;
  }
  const jobType = req.body;
  try {
    const createJobType = await addJobType(jobType);
    res.json({ jobType: createJobType });
  } catch (error) {
    sendJobTypeValidationError(res, error);
  }
});

jobTypesRouter.get("/job-types", async function (_req, res) {
  const { items } = await getJobTypes();
  const jobTypes = items.map(mapJobType);
  res.json({ jobTypes });
});

jobTypesRouter.put("/job-type/:jobTypeId", async function (req, res) {
  const groups = req.authData?.groups;

  const isAdmin = groups?.includes("Admin");
  try {
    const jobTypeId = req.params.jobTypeId;
    const updatedJobType = req.body;
    if (!isAdmin) {
      throw "User unauthorized";
    }
    const jobTypeUpdated = await editJobType(
      jobTypeId,
      mapJobTypeFromRequestBody(updatedJobType)
    );

    res.json({ jobType: jobTypeUpdated });
  } catch (error) {
    sendJobTypeValidationError(res, error);
  }
});

jobTypesRouter.delete("/job-type/:jobTypeId", async function (req, res) {
  const groups = req.authData?.groups;
  const isAdmin = groups?.includes("Admin");
  if (!isAdmin) {
    throw "User unauthorized";
  }
  const jobTypeId = req.params.jobTypeId;
  await deleteJobType(jobTypeId);
  res.json({ message: "Job Type Deleted" });
});
