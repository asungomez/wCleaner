import dayjs from "dayjs";
import express, { type ErrorRequestHandler, type Request } from "express";
import { attachCaller, type ClaimsSource } from "../../shared/caller";
import { getAuthData, getJobUsers, type UserInfo } from "./authentication";
import {
  addCustomerAddress,
  addCustomerJob,
  addCustomerNote,
  addFile,
  addJobType,
  deleteAddress,
  deleteCustomerNote,
  deleteJobFromCustomer,
  deleteJobType,
  editCustomer,
  editCustomerNote,
  editJobFromCustomer,
  editJobType,
  getAddressesForJobs,
  getCleaningAddresses,
  getCustomerJobs,
  getCustomersByIds,
  getDueCleaningAddresses,
  getJob,
  getJobCustomers,
  getJobs,
  getJobType,
  getJobTypes,
  getOutcodes,
  getOverdueJobs,
  updateDueDateForAddress,
  updateJobStatus,
} from "./db";
import {
  mapCleaningAddress,
  mapCustomerJobs,
  mapJob,
  mapJobFromRequestBody,
  mapJobTemporalFilters,
  mapJobType,
  mapJobTypeFromRequestBody,
} from "./mappers";
import { setBillingRoutes } from "./routes/billing";
import { setCustomerRoutes } from "./routes/customers";
import { setInvoicesRoutes } from "./routes/invoices";
import { generateToken, parseToken } from "./token";

const MANDATORY_ENV_VARS = ["TABLE_NAME", "USER_POOL_ID"];

const checkEnvVars = () => {
  const missingEnvVars = MANDATORY_ENV_VARS.filter(
    (envVar) => process.env[envVar] === undefined
  );
  if (missingEnvVars.length > 0) {
    throw new Error(`Missing required env vars: ${missingEnvVars.join(", ")}`);
  }
};

const str = (value: unknown) => (typeof value === "string" ? value : undefined);

const hasMessage = (error: unknown, message: string) =>
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  error.message === message;

// No multipart parser is installed, so req.file is always undefined (as before).
type UploadRequest = Request & { file?: { buffer: Buffer } };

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

  setCustomerRoutes(app);
  setInvoicesRoutes(app);
  setBillingRoutes(app);

  app.get("/outcodes", async function (_req, res) {
    const { outcodes } = await getOutcodes();
    res.json({ outcodes });
  });

  app.post("/customers/:customerId/address", async function (req, res) {
    try {
      const customerId = req.params.customerId;
      const { name, address, postcode } = req.body;

      if (!name) {
        res.status(400).json({ error: "Name cannot be empty" });
        return;
      }

      if (!address) {
        res.status(400).json({ error: "Address cannot be empty" });
        return;
      }

      if (!postcode) {
        res.status(400).json({ error: "postcode cannot be empty" });
        return;
      }

      let createdCustomerAddress = null;
      try {
        const customerAddress = { name, address, postcode };

        createdCustomerAddress = await addCustomerAddress(
          customerId,
          customerAddress
        );
      } catch (e) {
        if (hasMessage(e, "CUSTOMER_NOT_FOUND")) {
          res.status(404).json({ error: "The customer does not exist" });
          return;
        }
        throw e;
      }

      res.json({
        customerAddress: {
          ...createdCustomerAddress,
          customerId,
        },
      });
    } catch (error) {
      if (hasMessage(error, "CUSTOMER_NOT_FOUND")) {
        res.status(404).json({ error: "Customer not found" });
        return;
      }

      throw error;
    }
  });

  app.delete(
    "/customers/:customerId/address/:addressId",
    async function (req, res) {
      try {
        const customerId = req.params.customerId;
        const addressId = req.params.addressId;
        await deleteAddress(customerId, addressId);
        res.json({ message: "Address deleted" });
      } catch (e) {
        if (e === "Deleting last address") {
          res.status(400).json({ error: "The last address cannot be deleted" });
          return;
        }
        if (e === "There are pending jobs") {
          res.status(400).json({ error: "This address has pending jobs" });
          return;
        }
        throw e;
      }
    }
  );

  app.get("/jobs", async function (req, res) {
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

  app.get("/jobs/overdue", async function (req, res) {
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

  app.get("/customers/:customerId/jobs/:jobId", async function (req, res) {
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
          res
            .status(401)
            .json({ message: "User not allowed to visit this job" });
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

  app.get("/customers/:customerId/jobs", async function (req, res) {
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

  app.post("/customers/:customerId/job", async function (req, res) {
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

  app.put("/customers/:customerId/jobs/:jobId", async function (req, res) {
    const groups = req.authData?.groups;
    const isAdmin = groups!.includes("Admin");
    if (!isAdmin) {
      res.status(401).json({ error: "User unauthorized" });
      return;
    }

    try {
      const { customerId, jobId } = req.params;
      const updatedJob = mapJobFromRequestBody(req.body);
      const jobUpdated = await editJobFromCustomer(
        customerId,
        jobId,
        updatedJob
      );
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

  app.put(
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

  app.delete("/customers/:customerId/job/:jobId", async function (req, res) {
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
  });

  app.post("/job-type", async function (req, res) {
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

  app.get("/job-types", async function (_req, res) {
    const { items } = await getJobTypes();
    const jobTypes = items.map(mapJobType);
    res.json({ jobTypes });
  });

  app.put("/job-type/:jobTypeId", async function (req, res) {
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

  app.delete("/job-type/:jobTypeId", async function (req, res) {
    const groups = req.authData?.groups;
    const isAdmin = groups?.includes("Admin");
    if (!isAdmin) {
      throw "User unauthorized";
    }
    const jobTypeId = req.params.jobTypeId;
    await deleteJobType(jobTypeId);
    res.json({ message: "Job Type Deleted" });
  });

  app.post("/files", async function (req, res) {
    try {
      const file = (req as UploadRequest).file;
      const path = req.body.path;

      if (!file) {
        res.status(400).json({ error: "File is required" });
        return;
      }

      if (!path) {
        res.status(400).json({ error: "Path is required" });
        return;
      }

      const uploadedPath = await addFile(file.buffer, path);

      res.json({ path: uploadedPath });
    } catch (error) {
      if (error === "INVALID_FILE_TYPE") {
        res.status(400).json({ error: "Invalid file type" });
      } else if (error === "FILE_TOO_LARGE") {
        res.status(413).json({ error: "File too large" });
      } else {
        throw error;
      }
    }
  });

  app.put("/customers/:customerId/files", async function (req, res) {
    try {
      const customerId = req.params.customerId;
      const { fileUrls } = req.body;

      if (!Array.isArray(fileUrls)) {
        res.status(400).json({ error: "FileUrls must be an array of strings" });
        return;
      }

      if (!fileUrls.every((url: unknown) => typeof url === "string")) {
        res.status(400).json({ error: "FileUrls must contain only strings" });
        return;
      }

      const updatedCustomer = await editCustomer(customerId, {
        fileUrls,
      });

      res.json({ customer: updatedCustomer });
    } catch (error) {
      if (error === "NOT_EXISTING_CUSTOMER") {
        res.status(404).json({ error: "Not existing customer" });
      } else {
        throw error;
      }
    }
  });

  app.post("/customers/:customerId/note", async function (req, res) {
    try {
      const customerId = req.params.customerId;
      const { title, content, isFavourite = false } = req.body;

      if (!title) {
        res.status(400).json({ error: "Title cannot be empty" });
        return;
      }

      if (!content) {
        res.status(400).json({ error: "Content cannot be empty" });
        return;
      }

      const author = req.authData?.userInfo?.name;
      const timestamp = Date.now();

      const note = {
        title,
        content,
        author,
        timestamp,
        isFavourite,
      };

      let createdNote = null;
      try {
        createdNote = await addCustomerNote(customerId, note);
      } catch (e) {
        if (hasMessage(e, "CUSTOMER_NOT_FOUND")) {
          res.status(404).json({ error: "The customer does not exist" });
          return;
        }
        throw e;
      }

      res.json({
        note: {
          ...createdNote,
          customerId,
        },
      });
    } catch (error) {
      if (hasMessage(error, "CUSTOMER_NOT_FOUND")) {
        res.status(404).json({ error: "Customer not found" });
        return;
      }

      throw error;
    }
  });

  app.put("/customers/:customerId/note/:noteId", async function (req, res) {
    try {
      const customerId = req.params.customerId;
      const noteId = req.params.noteId;
      const { title, content, isFavourite = false } = req.body;
      const updatedBy =
        req.authData?.userInfo?.name ??
        req.authData?.userInfo?.email ??
        req.authData?.userInfo?.userSub;

      if (!title) {
        res.status(400).json({ error: "Title cannot be empty" });
        return;
      }

      if (!content) {
        res.status(400).json({ error: "Content cannot be empty" });
        return;
      }

      const note = {
        title,
        content,
        isFavourite,
        updatedBy,
      };

      let updatedNote = null;
      try {
        updatedNote = await editCustomerNote(customerId, noteId, note);
      } catch (e) {
        if (hasMessage(e, "CUSTOMER_NOT_FOUND")) {
          res.status(404).json({ error: "The customer does not exist" });
          return;
        }
        if (hasMessage(e, "NOTE_NOT_FOUND")) {
          res.status(404).json({ error: "The note does not exist" });
          return;
        }
        throw e;
      }

      res.json({
        note: {
          ...updatedNote,
          customerId,
        },
      });
    } catch (error) {
      if (hasMessage(error, "CUSTOMER_NOT_FOUND")) {
        res.status(404).json({ error: "Customer not found" });
        return;
      }

      throw error;
    }
  });

  app.delete("/customers/:customerId/note/:noteId", async function (req, res) {
    const noteId = req.params.noteId;
    const customerId = req.params.customerId;
    await deleteCustomerNote(customerId, noteId);
    res.json({ message: "Note Deleted" });
  });

  app.get("/customers/:customerId/addresses", async function (req, res) {
    const id = req.params.customerId;
    const items = await getCleaningAddresses(id);

    const addresses = items.map(mapCleaningAddress);

    res.json({ addresses });
  });

  app.get("/addresses/due", async function (req, res) {
    try {
      const days = Number(req.query.days) || 7;

      const end = dayjs().endOf("day").add(days, "day").valueOf();

      const items = await getDueCleaningAddresses(undefined, end);

      const addresses = items.map(mapCleaningAddress);

      const customerIds = addresses.map((address) => address.customerId);

      const customers = await getCustomersByIds(customerIds);

      const customersById = new Map(
        customers.map((customer) => [
          customer.PK.S!.replace("customer_", ""),
          customer,
        ])
      );

      const enrichedAddresses = addresses.map((address) => {
        const customer = customersById.get(address.customerId);

        return {
          ...address,
          customerName: customer?.name?.S,
          customerSlug: customer?.slug?.S,
        };
      });

      res.json({
        addresses: enrichedAddresses,
      });
    } catch (error) {
      console.error("Error getting due cleaning addresses", error);

      res.status(500).json({
        message: "Error getting due cleaning addresses",
      });
    }
  });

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
