import { Router } from "express";
import {
  addJobType,
  deleteJobType,
  editJobType,
  getJobTypes,
} from "../db/jobTypes";
import { mapJobType, mapJobTypeFromRequestBody } from "../mappers";

export const jobTypesRouter = Router();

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
    if (error === "NAME_CANNOT_BE_EMPTY") {
      res.status(400).json({
        error: "Name cannot be empty",
      });
    } else if (error === "COLOR_CANNOT_BE_EMPTY") {
      res.status(400).json({
        error: "Color cannot be empty",
      });
    } else if (error === "NAME_ALREADY_EXISTS") {
      res.status(400).json({
        error: "Name cannot be duplicated",
      });
    } else if (error === "COLOR_ALREADY_EXISTS") {
      res.status(400).json({
        error: "Color cannot be duplicated",
      });
    } else {
      throw error;
    }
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
    if (error === "NAME_CANNOT_BE_EMPTY") {
      res.status(400).json({
        error: "Name cannot be empty",
      });
    } else if (error === "COLOR_CANNOT_BE_EMPTY") {
      res.status(400).json({
        error: "Color cannot be empty",
      });
    } else if (error === "NAME_ALREADY_EXISTS") {
      res.status(400).json({
        error: "Name cannot be duplicated",
      });
    } else if (error === "COLOR_ALREADY_EXISTS") {
      res.status(400).json({
        error: "Color cannot be duplicated",
      });
    } else {
      throw error;
    }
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
