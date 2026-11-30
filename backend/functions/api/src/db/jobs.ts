import {
  DeleteItemCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  UpdateItemCommand,
  type QueryCommandInput,
  type QueryCommandOutput,
} from "@aws-sdk/client-dynamodb";
import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import type {
  CleaningAddress,
  Customer,
  CustomerJobFilters,
  Item,
  JobChanges,
  JobFilters,
  JobInput,
  JobItem,
} from "../types";
import {
  batchGetAddresses,
  batchGetCustomersByIds,
  toCustomerAndAddressIds,
  type CustomerAndAddressRef,
} from "./batch";
import {
  CUSTOMER_JOB_PAGE_SIZE,
  dynamoClient,
  PAGE_SIZE,
  tableName,
  type Paginated,
} from "./client";
import { getCustomerById } from "./customers";
import { customerPk, JOB_SK_PREFIX, jobSk } from "./keys";

export const addCustomerJob = async (
  customerId: string,
  job: JobInput,
  assignedTo: string | undefined
) => {
  if (!(await getCustomerById(customerId))) {
    throw "CUSTOMER_NOT_FOUND";
  }

  const jobId = randomUUID();
  await dynamoClient.send(
    new PutItemCommand({
      TableName: tableName(),
      Item: {
        PK: { S: customerPk(customerId) },
        SK: { S: jobSk(jobId) },
        assigned_to: { S: assignedTo! },
        start: { N: job.start.toString() },
        end: { N: job.end.toString() },
        price: { N: job.price!.toString() },
        job_start_time_pk: { N: "1" },
        job_type_id: { S: job.jobTypeId! },
        address_id: { S: job.addressId! },
        status: { S: job.status || "pending" },
        payment_method: { S: job.paymentMethod || "none" },
      },
    })
  );

  return { ...job, id: jobId, assignedTo: { sub: assignedTo } };
};

export const getJob = async (
  customerId: string,
  jobId: string
): Promise<JobItem> => {
  const job = await dynamoClient.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: customerPk(customerId) },
        SK: { S: jobSk(jobId) },
      },
    })
  );

  if (!job.Item) {
    throw "JOB_NOT_FOUND";
  }
  const customer = await getCustomerById(customerId);

  return Object.assign({}, job.Item, { customer });
};

export const getJobs = async (
  filters: JobFilters,
  order: string | undefined,
  exclusiveStartKey: Item | undefined,
  paginate: boolean
): Promise<Paginated> => {
  const { start, end, assignedTo, isPaid } = filters;
  const DEFAULT_FILTER_EXPRESSION = "begins_with(#SK, :sk)";
  const names: Record<string, string> = {
    "#SK": "SK",
    "#JSTPK": "job_start_time_pk",
  };
  const values: Item = {
    ":sk": { S: JOB_SK_PREFIX },
    ":aggregator": { N: "1" },
  };
  const params: QueryCommandInput = {
    TableName: tableName(),
    IndexName: "job_start_time",
    ScanIndexForward: order !== "desc",
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    FilterExpression: DEFAULT_FILTER_EXPRESSION,
    KeyConditionExpression: "#JSTPK = :aggregator",
  };

  if (paginate) {
    params.ExclusiveStartKey = exclusiveStartKey;
    params.Limit = PAGE_SIZE;
  }

  const filterExpressions: string[] = [];

  if (isPaid !== undefined) {
    names["#PM"] = "payment_method";
    values[":none"] = { S: "none" };
    if (isPaid) {
      filterExpressions.push("#PM <> :none");
    } else {
      filterExpressions.push("#PM = :none");
    }
  }

  if (assignedTo) {
    names["#AT"] = "assigned_to";
    values[":assigned_to"] = { S: assignedTo };
    filterExpressions.push("#AT = :assigned_to");
  }

  if (start && end) {
    names["#S"] = "start";
    values[":start"] = { N: start.toString() };
    values[":end"] = { N: end.toString() };
    params.KeyConditionExpression = `${params.KeyConditionExpression} AND #S BETWEEN :start AND :end`;
  } else if (start) {
    names["#S"] = "start";
    values[":start"] = { N: start.toString() };
    params.KeyConditionExpression = `${params.KeyConditionExpression} AND #S >= :start`;
  } else if (end) {
    names["#S"] = "start";
    values[":end"] = { N: end.toString() };
    params.KeyConditionExpression = `${params.KeyConditionExpression} AND #S <= :end`;
  }

  if (filterExpressions.length) {
    params.FilterExpression = [...filterExpressions, DEFAULT_FILTER_EXPRESSION]
      .map((e) => `(${e})`)
      .join(" AND ");
  }

  let result = await dynamoClient.send(new QueryCommand(params));

  const items = result.Items || [];
  let lastEvaluatedKey: Item | undefined;

  if (paginate) {
    while (result.LastEvaluatedKey && items.length < PAGE_SIZE) {
      result = await dynamoClient.send(
        new QueryCommand({
          ...params,
          ExclusiveStartKey: result.LastEvaluatedKey,
          Limit: PAGE_SIZE - items.length,
        })
      );
      items.push(...(result.Items || []));
    }

    const nextItem = await dynamoClient.send(
      new QueryCommand({
        ...params,
        ExclusiveStartKey: result.LastEvaluatedKey,
        Limit: 1,
      })
    );

    if ((nextItem.Items || []).length > 0) {
      lastEvaluatedKey = result.LastEvaluatedKey;
    }
  } else {
    while (result.LastEvaluatedKey) {
      result = await dynamoClient.send(
        new QueryCommand({
          ...params,
          ExclusiveStartKey: result.LastEvaluatedKey,
        })
      );
      items.push(...(result.Items || []));
    }
  }

  return { items, lastEvaluatedKey };
};

export const getOverdueJobs = async (
  assignedTo: string | undefined
): Promise<Item[]> => {
  const todayStart = dayjs().startOf("day").valueOf();

  const params: QueryCommandInput = {
    TableName: tableName(),
    IndexName: "job_start_time",
    ScanIndexForward: false,

    KeyConditionExpression: "#JSTPK = :aggregator AND #START < :todayStart",

    FilterExpression:
      "begins_with(#SK, :jobPrefix) AND " +
      "(#STATUS = :pending OR attribute_not_exists(#STATUS))" +
      (assignedTo ? " AND #AT = :assignedTo" : ""),

    ExpressionAttributeNames: {
      "#JSTPK": "job_start_time_pk",
      "#START": "start",
      "#SK": "SK",
      "#STATUS": "status",
      ...(assignedTo ? { "#AT": "assigned_to" } : {}),
    },

    ExpressionAttributeValues: {
      ":aggregator": { N: "1" },
      ":todayStart": { N: todayStart.toString() },
      ":jobPrefix": { S: JOB_SK_PREFIX },
      ":pending": { S: "pending" },
      ...(assignedTo ? { ":assignedTo": { S: assignedTo } } : {}),
    },
  };

  const items: Item[] = [];
  let exclusiveStartKey: Item | undefined;

  do {
    const result = await dynamoClient.send(
      new QueryCommand({
        ...params,
        ExclusiveStartKey: exclusiveStartKey,
      })
    );

    items.push(...(result.Items || []));
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);

  return items;
};

export const getJobCustomers = async <T extends { customerId?: string }>(
  jobs: T[]
): Promise<Record<string, Customer>> => {
  const customerIds = Array.from(
    new Set(
      jobs.map((j) => j.customerId).filter((id): id is string => Boolean(id))
    )
  );

  return batchGetCustomersByIds(customerIds);
};

export const getAddressesForJobs = async <T extends CustomerAndAddressRef>(
  jobs: T[]
): Promise<Record<string, CleaningAddress>> =>
  batchGetAddresses(toCustomerAndAddressIds(jobs));

export const getCustomerJobs = async (
  customerId: string,
  filters: CustomerJobFilters,
  order: string | undefined,
  exclusiveStartKey: Item | undefined,
  // Routes pass the raw query string; JS arithmetic coerced it, Number() keeps that.
  limit: number | string = CUSTOMER_JOB_PAGE_SIZE
): Promise<{ items: Item[]; lastEvaluatedKey: Item | undefined }> => {
  const { start, end, assignedTo, jobTypeId, addressId, minPrice, maxPrice } =
    filters;
  const DEFAULT_FILTER_EXPRESSION = "#PK = :pk AND begins_with(#SK, :sk)";

  const names: Record<string, string> = {
    "#PK": "PK",
    "#SK": "SK",
    "#JSTPK": "job_start_time_pk",
  };
  const values: Item = {
    ":pk": { S: customerPk(customerId) },
    ":sk": { S: JOB_SK_PREFIX },
    ":aggregator": { N: "1" },
  };
  const params: QueryCommandInput = {
    TableName: tableName(),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    IndexName: "job_start_time",
    KeyConditionExpression: "#JSTPK = :aggregator",
    FilterExpression: DEFAULT_FILTER_EXPRESSION,
    ScanIndexForward: order === "asc",
  };

  const filterExpressions: string[] = [];

  if (assignedTo) {
    names["#AT"] = "assigned_to";
    values[":assigned_to"] = { S: assignedTo };
    filterExpressions.push("#AT = :assigned_to");
  }
  if (jobTypeId) {
    names["#JT"] = "job_type_id";
    values[":job_type_id"] = { S: jobTypeId };
    filterExpressions.push("#JT = :job_type_id");
  }
  if (addressId) {
    names["#AID"] = "address_id";
    values[":address_id"] = { S: addressId };
    filterExpressions.push("#AID = :address_id");
  }

  if (minPrice !== undefined && maxPrice !== undefined) {
    names["#P"] = "price";
    values[":min_price"] = { N: minPrice.toString() };
    values[":max_price"] = { N: maxPrice.toString() };
    filterExpressions.push("#P BETWEEN :min_price AND :max_price");
  } else if (minPrice !== undefined) {
    names["#P"] = "price";
    values[":min_price"] = { N: minPrice.toString() };
    filterExpressions.push("#P >= :min_price");
  } else if (maxPrice !== undefined) {
    names["#P"] = "price";
    values[":max_price"] = { N: maxPrice.toString() };
    filterExpressions.push("#P <= :max_price");
  }

  if (start && end) {
    names["#S"] = "start";
    values[":start"] = { N: start.toString() };
    values[":end"] = { N: end.toString() };
    params.KeyConditionExpression = `${params.KeyConditionExpression} AND #S BETWEEN :start AND :end`;
  } else if (start) {
    names["#S"] = "start";
    values[":start"] = { N: start.toString() };
    params.KeyConditionExpression = `${params.KeyConditionExpression} AND #S >= :start`;
  } else if (end) {
    names["#S"] = "start";
    values[":end"] = { N: end.toString() };
    params.KeyConditionExpression = `${params.KeyConditionExpression} AND #S <= :end`;
  }

  if (filterExpressions.length) {
    params.FilterExpression = [...filterExpressions, DEFAULT_FILTER_EXPRESSION]
      .map((e) => `(${e})`)
      .join(" AND ");
  }

  const pageLimit = Number(limit);
  const items: Item[] = [];
  let lastEvaluatedKey = exclusiveStartKey;

  do {
    const result = await dynamoClient.send(
      new QueryCommand({
        ...params,
        ExclusiveStartKey: lastEvaluatedKey,
        Limit: pageLimit - items.length,
      })
    );

    const normalized = (result.Items || []).map((job) => ({
      ...job,
      status: job.status ?? { S: "pending" },
      payment_method: job.payment_method ?? { S: "none" },
    }));

    items.push(...normalized);
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey && items.length < pageLimit);
  if (lastEvaluatedKey) {
    let nextKey: Item | undefined = lastEvaluatedKey;
    let hasMore = false;

    while (nextKey && !hasMore) {
      const result: QueryCommandOutput = await dynamoClient.send(
        new QueryCommand({
          ...params,
          ExclusiveStartKey: nextKey,
          Limit: 1,
        })
      );

      if (result.Items?.length) {
        hasMore = true;
      }

      nextKey = result.LastEvaluatedKey;
    }

    if (!hasMore) {
      lastEvaluatedKey = undefined;
    }
  }
  return {
    items,
    lastEvaluatedKey,
  };
};

export const editJobFromCustomer = async (
  customerId: string,
  jobId: string,
  updatedJob: JobChanges
): Promise<JobChanges> => {
  const names: Record<string, string> = {};
  const values: Item = {};
  const updates: string[] = [];

  if (updatedJob.start) {
    updates.push("#ST = :start");
    values[":start"] = { N: updatedJob.start.toString() };
    names["#ST"] = "start";
  }

  if (updatedJob.end) {
    updates.push("#ET = :end");
    values[":end"] = { N: updatedJob.end.toString() };
    names["#ET"] = "end";
  }

  if (updatedJob.price) {
    updates.push("#P = :price");
    values[":price"] = { N: updatedJob.price.toString() };
    names["#P"] = "price";
  }

  if (updatedJob.assignedTo) {
    updates.push("#A = :assigned_to");
    values[":assigned_to"] = { S: updatedJob.assignedTo };
    names["#A"] = "assigned_to";
  }

  if (updatedJob.jobTypeId) {
    updates.push("#JT = :job_type_id");
    values[":job_type_id"] = { S: updatedJob.jobTypeId };
    names["#JT"] = "job_type_id";
  }

  if (updatedJob.addressId) {
    updates.push("#AD = :address_id");
    values[":address_id"] = { S: updatedJob.addressId };
    names["#AD"] = "address_id";
  }

  if (updatedJob.status) {
    updates.push("#STT = :status");
    values[":status"] = { S: updatedJob.status };
    names["#STT"] = "status";
  }

  if (updatedJob.paymentMethod) {
    updates.push("#PM = :payment_method");
    values[":payment_method"] = { S: updatedJob.paymentMethod };
    names["#PM"] = "payment_method";
  }

  await dynamoClient.send(
    new UpdateItemCommand({
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      Key: {
        PK: { S: customerPk(customerId) },
        SK: { S: jobSk(jobId) },
      },
      TableName: tableName(),
      UpdateExpression: "SET " + updates.join(", "),
    })
  );

  return updatedJob;
};

export const updateJobStatus = async (
  customerId: string,
  jobId: string,
  status: string
): Promise<void> => {
  if (!customerId || !jobId) {
    throw "INVALID_JOB";
  }

  const key: Item = {
    PK: { S: customerPk(customerId) },
    SK: { S: jobSk(jobId) },
  };

  const job = await dynamoClient.send(
    new GetItemCommand({ TableName: tableName(), Key: key })
  );

  if (!job.Item) {
    throw "JOB_NOT_FOUND";
  }

  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: key,
      UpdateExpression: "SET #ST = :status",
      ExpressionAttributeNames: {
        "#ST": "status",
      },
      ExpressionAttributeValues: {
        ":status": { S: status },
      },
    })
  );
};

export const deleteJobFromCustomer = async (
  customerId: string,
  jobId: string
): Promise<void> => {
  await dynamoClient.send(
    new DeleteItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: customerPk(customerId) },
        SK: { S: jobSk(jobId) },
      },
    })
  );
};
