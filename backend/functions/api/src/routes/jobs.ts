import { Router } from "express";
import { getJobUsers, type UserInfo } from "../authentication";
import { updateDueDateForAddress } from "../db/addresses";
import {
  addCustomerJob,
  deleteJobFromCustomer,
  editJobFromCustomer,
  getAddressesForJobs,
  getCustomerJobs,
  getJob,
  getJobCustomers,
  getJobs,
  getOverdueJobs,
  updateJobStatus,
} from "../db/jobs";
import { getJobType } from "../db/jobTypes";
import { hasMessage, str } from "../http";
import {
  mapCustomerJobs,
  mapJob,
  mapJobFromRequestBody,
  mapJobTemporalFilters,
  mapJobType,
} from "../mappers";
import { generateToken, parseToken } from "../token";

export const jobsRouter = Router();

jobsRouter.get("/jobs", async function (req, res) {
  const nextToken = str(req.query.nextToken);
  const startParameter = str(req.query.start);
  const endParameter = str(req.query.end);
  const paginate = req.query.paginate !== "false";
  const { start, end } = mapJobTemporalFilters(startParameter, endParameter);
  const order = str(req.query.order);
  const exclusiveStartKey = parseToken(nextToken);
  const userSub = req.authData?.userSub;
  const groups = req.authData?.groups;
  const isAdmin = groups!.includes("Admin");
  const { items: jobsFromDB, lastEvaluatedKey } = await getJobs(
    {
      start,
      end,
      assignedTo: isAdmin ? undefined : userSub,
    },
    order,
    exclusiveStartKey,
    paginate
  );

  const responseToken = generateToken(lastEvaluatedKey);

  const jobs = jobsFromDB.map(mapJob);
  const noJobUsers: Record<string, UserInfo> = {};

  const [customers, jobUsers, addresses] = await Promise.all([
    getJobCustomers(jobs),
    isAdmin ? getJobUsers(jobsFromDB) : noJobUsers,
    getAddressesForJobs(jobs),
  ]);

  const enrichedJobs = jobs.map((job) => {
    const address = addresses[`${job.customerId}_${job.addressId}`];
    return {
      ...job,
      customer: customers[String(job.customerId)],
      address: address?.address ?? address?.name ?? "Unknown",
      postcode: address?.postcode ?? "",
      assignedTo: jobUsers[String(job.id)],
    };
  });

  res.json({ jobs: enrichedJobs, nextToken: responseToken });
});

jobsRouter.get("/jobs/overdue", async function (req, res) {
  if (!req.authData?.userSub) {
    res.status(401).json({
      error: "Unauthorized",
    });
    return;
  }
  try {
    const groups = req.authData?.groups || [];
    const userSub = req.authData?.userSub;

    const isAdmin = groups.includes("Admin");

    if (!isAdmin && !userSub) {
      res.status(401).json({
        error: "User unauthorized",
      });
      return;
    }

    const jobsFromDB = await getOverdueJobs(isAdmin ? undefined : userSub);

    const jobs = jobsFromDB.map(mapJob);

    const customers = await getJobCustomers(jobs);

    const enrichedJobs = jobs.map((job) => ({
      ...job,
      customer: customers[String(job.customerId)],
    }));

    res.json({
      jobs: enrichedJobs,
      total: enrichedJobs.length,
    });
  } catch (error) {
    console.error("Error getting overdue jobs", error);

    res.status(500).json({
      error: "Error getting overdue jobs",
    });
  }
});

jobsRouter.get("/customers/:customerId/jobs/:jobId", async function (req, res) {
  const customerId = req.params.customerId;
  const jobId = req.params.jobId;
  try {
    const jobFromDb = await getJob(customerId, jobId);
    const mappedJob = mapJob(jobFromDb);
    const groups = req.authData?.groups;
    const isAdmin = groups!.includes("Admin");
    let job;
    if (isAdmin) {
      const assignedTo = await getJobUsers([jobFromDb]);
      job = { ...mappedJob, assignedTo: assignedTo[String(mappedJob.id)] };
    } else {
      const userSub = req.authData?.userSub;
      const assignedTo = jobFromDb.assigned_to?.S;
      if (assignedTo !== userSub) {
        res.status(401).json({ message: "User not allowed to visit this job" });
        return;
      }

      const customer = mappedJob.customer!;
      const restrictedCustomer = {
        id: customer.id,
        slug: customer.slug,
        name: customer.name,
        address: customer.address,
        postcode: customer.postcode,
        fileUrls: customer.fileUrls,
        notes: customer.notes,
      };
      job = { ...mappedJob, customer: restrictedCustomer };
    }
    const jobType = await getJobType(job.jobTypeId);
    const jobTypeName = mapJobType(jobType).name;
    const addresses = await getAddressesForJobs([job]);
    const address = addresses[`${job.customerId}_${job.addressId}`];

    res.json({
      job: {
        ...job,
        jobTypeName,
        address: address?.address ?? address?.name ?? "Unknown",
        postcode: address?.postcode ?? "",
      },
    });
  } catch (e) {
    if (e === "JOB_NOT_FOUND") {
      res.status(404).json({ message: "The job doesn't exist" });
    }
  }
});

jobsRouter.get("/customers/:customerId/jobs", async function (req, res) {
  const id = req.params.customerId;
  const nextToken = str(req.query.nextToken);
  const limit = str(req.query.limit);

  const exclusiveStartKey = nextToken ? parseToken(nextToken) : undefined;
  const startParameter = str(req.query.start);
  const endParameter = str(req.query.end);
  const minPriceParameter = req.query.minPrice;
  const maxPriceParameter = req.query.maxPrice;
  const assignedToParameter = str(req.query.assignedTo);
  const jobTypeIdParameter = str(req.query.jobTypeId);
  const addressIdParameter = str(req.query.addressId);
  const { start, end } = mapJobTemporalFilters(startParameter, endParameter);
  const userSub = req.authData?.userSub;
  const groups = req.authData?.groups;
  const order = str(req.query.order);
  const isAdmin = groups!.includes("Admin");

  const minPrice =
    minPriceParameter !== undefined ? Number(minPriceParameter) : undefined;

  const maxPrice =
    maxPriceParameter !== undefined ? Number(maxPriceParameter) : undefined;
  const { items, lastEvaluatedKey } = await getCustomerJobs(
    id,
    {
      start,
      end,
      minPrice,
      maxPrice,
      assignedTo: isAdmin ? assignedToParameter : userSub,
      jobTypeId: jobTypeIdParameter,
      addressId: addressIdParameter,
    },
    order,
    exclusiveStartKey,
    limit
  );

  const responseToken = generateToken(lastEvaluatedKey);
  const jobs = items.map(mapCustomerJobs);
  let jobUsers: Record<string, UserInfo> = {};
  if (isAdmin) {
    jobUsers = await getJobUsers(items);
  }
  const addresses = await getAddressesForJobs(jobs);
  const enrichedJobs = jobs.map((job) => {
    const address = addresses[`${job.customerId}_${job.addressId}`];
    return {
      ...job,
      address: address?.address ?? address?.name ?? "Unknown",
      postcode: address?.postcode ?? "",
      assignedTo: jobUsers[job.id],
    };
  });

  try {
    res.json({
      jobs: enrichedJobs,
      nextToken: responseToken,
    });
  } catch (e) {
    if (hasMessage(e, "Customer not found")) {
      res.status(404).json({ error: "Customer not found" });
      return;
    }
    throw e;
  }
});

jobsRouter.post("/customers/:customerId/job", async function (req, res) {
  try {
    const customerId = req.params.customerId;
    const job = mapJobFromRequestBody(req.body);
    const userSub = req.authData?.userSub;
    const email = req.authData?.userInfo?.email;
    const name = req.authData?.userInfo?.name;
    const color = req.authData?.userInfo?.color;
    const groups = req.authData?.groups;
    const isAdmin = groups?.includes("Admin");

    let assignedTo = userSub;
    if (isAdmin && job?.assignedTo) {
      assignedTo = job.assignedTo;
    }
    const createdJob = await addCustomerJob(customerId, job, assignedTo);
    await updateDueDateForAddress(customerId, job.addressId);

    res.json({
      job: {
        ...createdJob,
        customerId,
        assignedTo: {
          sub: assignedTo,
          email,
          name,
          color,
        },
      },
    });
  } catch (error) {
    if (hasMessage(error, "CUSTOMER_NOT_FOUND")) {
      res.status(404).json({
        error: "Customer not registered!",
      });
    } else {
      throw error;
    }
  }
});

jobsRouter.put("/customers/:customerId/jobs/:jobId", async function (req, res) {
  const groups = req.authData?.groups;
  const isAdmin = groups!.includes("Admin");
  if (!isAdmin) {
    res.status(401).json({ error: "User unauthorized" });
    return;
  }

  try {
    const { customerId, jobId } = req.params;
    const updatedJob = mapJobFromRequestBody(req.body);
    const jobUpdated = await editJobFromCustomer(customerId, jobId, updatedJob);
    await updateDueDateForAddress(customerId, jobUpdated.addressId);

    res.json({ job: { ...jobUpdated, assignedTo: undefined, id: jobId } });
  } catch (error) {
    if (hasMessage(error, "CUSTOMER_NOT_FOUND")) {
      res.status(404).json({
        error: "Customer not registered!",
      });
    } else {
      throw error;
    }
  }
});

jobsRouter.put(
  "/customers/:customerId/jobs/:jobId/status",
  async function (req, res) {
    const { customerId, jobId } = req.params;
    const { status } = req.body;

    if (!status) {
      res.status(400).json({ error: "Missing status value" });
      return;
    }

    try {
      const groups = req.authData?.groups || [];
      const userSub = req.authData?.userSub;
      const isAdmin = groups.includes("Admin");

      const jobFromDb = await getJob(customerId, jobId);
      const assignedTo = jobFromDb?.assigned_to?.S;

      if (!jobFromDb) {
        res.status(404).json({ error: "Job not found" });
        return;
      }

      if (!isAdmin && assignedTo !== userSub) {
        res.status(403).json({ error: "User unauthorized" });
        return;
      }

      if (status === "cancelled") {
        res.status(400).json({
          error: "Status 'cancelled' cannot be updated via this endpoint",
        });
        return;
      }

      await updateJobStatus(customerId, jobId, status);
      await updateDueDateForAddress(customerId, jobFromDb.address_id.S);

      res.json({ status });
    } catch (error) {
      if (error === "JOB_NOT_FOUND") {
        res.status(404).json({ error: "Job not found" });
        return;
      }
      throw error;
    }
  }
);

jobsRouter.delete(
  "/customers/:customerId/job/:jobId",
  async function (req, res) {
    try {
      const customerId = req.params.customerId;
      const jobId = req.params.jobId;
      const jobFromDb = await getJob(customerId, jobId);
      await deleteJobFromCustomer(customerId, jobId);
      await updateDueDateForAddress(customerId, jobFromDb.address_id.S);
      res.json({ message: "Job Deleted" });
    } catch (error) {
      if (hasMessage(error, "CUSTOMER_NOT_FOUND")) {
        res.status(404).json({
          error: "Customer not registered!",
        });
      } else {
        throw error;
      }
    }
  }
);
