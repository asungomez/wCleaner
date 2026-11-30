import {
  GetItemCommand,
  QueryCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type QueryCommandInput,
  type TransactWriteItem,
} from "@aws-sdk/client-dynamodb";
import { mapInvoice } from "../mappers";
import type {
  CleaningAddress,
  Customer,
  CustomerInvoicePagination,
  Invoice,
  InvoiceChanges,
  InvoiceFilters,
  InvoicePagination,
  InvoiceSorting,
  Item,
  NewInvoice,
} from "../types";
import {
  formatInvoiceNumber,
  parseInvoiceNumber,
} from "../utils/invoiceNumber";
import {
  batchGetAddresses,
  batchGetCustomersByIds,
  toCustomerAndAddressIds,
  type CustomerAndAddressRef,
} from "./batch";
import { dynamoClient, PAGE_SIZE, tableName, type Paginated } from "./client";
import { getNextInvoiceNumber, makeFreeItemKey } from "./invoiceNumbers";
import {
  customerPk,
  INVOICE_ALLOCATOR_CONFIG_SK,
  INVOICE_ALLOCATOR_PK,
  JOB_SK_PREFIX,
  jobSk,
} from "./keys";

export const getCustomersForInvoices = async <
  T extends { customerId?: string }
>(
  invoices: T[]
): Promise<Record<string, Customer>> => {
  const customerIds = Array.from(
    new Set(
      invoices
        .map((invoice) => invoice.customerId)
        .filter((id): id is string => Boolean(id))
    )
  );

  return batchGetCustomersByIds(customerIds);
};

export const getAddressesForInvoices = async <T extends CustomerAndAddressRef>(
  invoices: T[]
): Promise<Record<string, CleaningAddress>> =>
  batchGetAddresses(toCustomerAndAddressIds(invoices));

export const getInvoice = async (
  customerId: string,
  jobId: string
): Promise<Invoice | null> => {
  const res = await dynamoClient.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: {
        SK: { S: jobSk(jobId) },
        PK: { S: customerPk(customerId) },
      },
    })
  );

  return res.Item?.invoice_number ? mapInvoice(res.Item) : null;
};

export const getInvoices = async (
  pagination: InvoicePagination = {},
  sorting: InvoiceSorting = {},
  filters: InvoiceFilters = {}
): Promise<Paginated> => {
  const {
    exclusiveStartKey,
    limit: rawLimit = PAGE_SIZE,
    enabled: rawEnabled = true,
  } = pagination;

  const limit = Number.isNaN(Number(rawLimit)) ? PAGE_SIZE : Number(rawLimit);
  const enabled = rawEnabled === true || rawEnabled === "true";

  const { sortBy = "invoiceNumber", direction = "desc" } = sorting;
  const { from, to, paid } = filters;

  const isSortingByDate = sortBy === "invoiceDate";
  const hasFrom = from !== undefined;
  const hasTo = to !== undefined;
  const hasDateFilter = hasFrom || hasTo;

  const names: Record<string, string> = { "#JIPK": "job_invoice_pk" };
  const values: Item = { ":one": { N: "1" } };
  const params: QueryCommandInput = {
    TableName: tableName(),
    IndexName: isSortingByDate ? "invoice_date" : "invoice_number",
    KeyConditionExpression: "#JIPK = :one",
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    ScanIndexForward: direction === "asc",
  };

  const filterExpressions: string[] = [];

  if (enabled) {
    params.Limit = limit;

    if (exclusiveStartKey && Object.keys(exclusiveStartKey).length > 0) {
      params.ExclusiveStartKey = exclusiveStartKey;
    }
  }

  if (hasDateFilter) {
    names["#d"] = "start";
  }

  if (hasFrom) {
    values[":from"] = { N: String(from) };
  }

  if (hasTo) {
    values[":to"] = { N: String(to) };
  }

  if (hasFrom && hasTo) {
    if (isSortingByDate) {
      params.KeyConditionExpression = `${params.KeyConditionExpression} AND #d BETWEEN :from AND :to`;
    } else {
      filterExpressions.push("#d BETWEEN :from AND :to");
    }
  } else if (hasFrom) {
    if (isSortingByDate) {
      params.KeyConditionExpression = `${params.KeyConditionExpression} AND #d >= :from`;
    } else {
      filterExpressions.push("#d >= :from");
    }
  } else if (hasTo) {
    if (isSortingByDate) {
      params.KeyConditionExpression = `${params.KeyConditionExpression} AND #d <= :to`;
    } else {
      filterExpressions.push("#d <= :to");
    }
  }

  if (paid !== undefined) {
    names["#PM"] = "payment_method";
    values[":none"] = { S: "none" };

    if (paid) {
      filterExpressions.push("#PM <> :none");
    } else {
      filterExpressions.push("#PM = :none");
    }
  }

  if (filterExpressions.length > 0) {
    params.FilterExpression =
      filterExpressions.length === 1
        ? filterExpressions[0]
        : filterExpressions
            .map((expression) => `(${expression})`)
            .join(" AND ");
  }

  let result = await dynamoClient.send(new QueryCommand(params));

  const items = result.Items || [];
  let lastEvaluatedKey: Item | null = null;

  if (enabled) {
    if (result.LastEvaluatedKey) {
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

export const getCustomerInvoices = async (
  customerId: string,
  pagination: CustomerInvoicePagination
): Promise<Paginated> => {
  const { exclusiveStartKey, limit, enabled } = pagination;

  let params: QueryCommandInput = {
    TableName: tableName(),
    KeyConditionExpression: "#PK = :pk AND begins_with(#SK, :jobPrefix)",
    FilterExpression: "attribute_exists(#IN)",
    ExpressionAttributeNames: {
      "#PK": "PK",
      "#SK": "SK",
      "#IN": "invoice_number",
    },
    ExpressionAttributeValues: {
      ":pk": { S: customerPk(customerId) },
      ":jobPrefix": { S: JOB_SK_PREFIX },
    },
  };

  if (enabled) {
    params.Limit = limit;

    if (exclusiveStartKey && Object.keys(exclusiveStartKey).length > 0) {
      params.ExclusiveStartKey = exclusiveStartKey;
    }
  }

  let result = await dynamoClient.send(new QueryCommand(params));

  const items = result.Items || [];
  let lastEvaluatedKey: Item | null = null;

  if (enabled) {
    if (result.LastEvaluatedKey) {
      const nextItem = await dynamoClient.send(
        new QueryCommand({
          ...params,
          ExclusiveStartKey: result.LastEvaluatedKey,
          Limit: 1,
        })
      );
      lastEvaluatedKey = (nextItem.Items || []).length
        ? result.LastEvaluatedKey
        : null;
    }
  }

  // `items.length < undefined` is false in JS, so no limit means no extra pages.
  while (
    result.LastEvaluatedKey &&
    limit !== undefined &&
    items.length < limit
  ) {
    params = {
      ...params,
      ExclusiveStartKey: result.LastEvaluatedKey,
      Limit: limit - items.length,
    };

    result = await dynamoClient.send(new QueryCommand(params));

    items.push(...(result.Items || []));
  }

  return { items, lastEvaluatedKey };
};

export const createInvoice = async (
  customerId: string,
  jobId: string,
  invoiceData: NewInvoice
) => {
  if (!customerId) {
    throw "CUSTOMER_NOT_FOUND";
  }

  if (!jobId) {
    throw "JOB_NOT_FOUND";
  }

  if (!invoiceData?.description) {
    throw "MISSING_INVOICE_DESCRIPTION";
  }

  if (!invoiceData?.addressId) {
    throw "MISSING_INVOICE_ADDRESS";
  }

  if (!invoiceData?.date) {
    throw "MISSING_INVOICE_DATE";
  }

  const existing = await getInvoice(customerId, jobId);

  if (existing) {
    throw "INVOICE_ALREADY_EXISTS";
  }

  const {
    raw: next,
    freeSk,
    shouldSaveFirstNumber,
  } = await getNextInvoiceNumber(invoiceData.firstInvoiceNumber);

  const transactItems: TransactWriteItem[] = [
    {
      Update: {
        TableName: tableName(),
        Key: {
          PK: { S: customerPk(customerId) },
          SK: { S: jobSk(jobId) },
        },
        UpdateExpression:
          "SET #ID = :description, #IN = :number, #JPIK = :jpik, #IA = :address_id, #IDT = :date",
        ExpressionAttributeNames: {
          "#IA": "invoice_address_id",
          "#ID": "invoice_description",
          "#IDT": "invoice_date",
          "#IN": "invoice_number",
          "#JPIK": "job_invoice_pk",
        },
        ExpressionAttributeValues: {
          ":description": { S: invoiceData.description },
          ":number": { N: String(next) },
          ":jpik": { N: "1" },
          ":address_id": { S: invoiceData.addressId },
          ":date": { N: String(invoiceData.date) },
        },
        ConditionExpression: "attribute_not_exists(#IN)",
      },
    },
  ];

  if (freeSk) {
    transactItems.push({
      Delete: {
        TableName: tableName(),
        Key: {
          PK: { S: INVOICE_ALLOCATOR_PK },
          SK: { S: freeSk },
        },
      },
    });
  }

  if (shouldSaveFirstNumber) {
    transactItems.push({
      Put: {
        TableName: tableName(),
        Item: {
          PK: { S: INVOICE_ALLOCATOR_PK },
          SK: { S: INVOICE_ALLOCATOR_CONFIG_SK },
          first_invoice_number: { N: String(next) },
          created_at: { N: String(Date.now()) },
        },
        ConditionExpression:
          "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      },
    });
  }

  await dynamoClient.send(
    new TransactWriteItemsCommand({ TransactItems: transactItems })
  );

  return {
    jobId,
    customerId,
    invoiceNumber: formatInvoiceNumber(next),
    invoiceNumberRaw: next,
    date: invoiceData.date,
    description: invoiceData.description,
    addressId: invoiceData.addressId,
  };
};

export const editInvoiceContent = async (
  customerId: string,
  jobId: string,
  invoiceData: InvoiceChanges
): Promise<Invoice | null> => {
  const existing = await getInvoice(customerId, jobId);

  if (!existing) {
    throw "INVOICE_NOT_FOUND";
  }

  const updateExpr: string[] = [];
  const names: Record<string, string> = {};
  const values: Item = {};

  if (invoiceData.description !== undefined) {
    names["#DESC"] = "invoice_description";
    values[":desc"] = { S: invoiceData.description };
    updateExpr.push("#DESC = :desc");
  }

  if (invoiceData.addressId !== undefined) {
    names["#AID"] = "invoice_address_id";
    values[":aid"] = { S: invoiceData.addressId };
    updateExpr.push("#AID = :aid");
  }

  if (invoiceData.date !== undefined) {
    names["#ID"] = "invoice_date";
    values[":date"] = { N: String(invoiceData.date) };
    updateExpr.push("#ID = :date");
  }

  if (!updateExpr.length) {
    return existing;
  }

  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: customerPk(customerId) },
        SK: { S: jobSk(jobId) },
      },
      UpdateExpression: `SET ${updateExpr.join(", ")}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    })
  );

  return await getInvoice(customerId, jobId);
};

export const updateInvoicePaid = async (
  customerId: string,
  jobId: string,
  paid: boolean
): Promise<Invoice | null> => {
  const existing = await getInvoice(customerId, jobId);

  if (!existing) {
    throw "INVOICE_NOT_FOUND";
  }

  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: customerPk(customerId) },
        SK: { S: jobSk(jobId) },
      },
      UpdateExpression: "SET #PM = :payment",
      ExpressionAttributeNames: {
        "#PM": "payment_method",
      },
      ExpressionAttributeValues: {
        ":payment": { S: paid ? "bank_transfer" : "none" },
      },
    })
  );

  return await getInvoice(customerId, jobId);
};

export const deleteInvoice = async (
  customerId: string,
  jobId: string
): Promise<void> => {
  const existing = await getInvoice(customerId, jobId);

  if (!existing) {
    throw "INVOICE_NOT_FOUND";
  }

  const raw =
    existing.invoiceNumberRaw ?? parseInvoiceNumber(existing.invoiceNumber);

  await dynamoClient.send(
    new TransactWriteItemsCommand({
      TransactItems: [
        {
          Update: {
            TableName: tableName(),
            Key: {
              PK: { S: customerPk(customerId) },
              SK: { S: jobSk(jobId) },
            },
            ExpressionAttributeNames: {
              "#IA": "invoice_address_id",
              "#ID": "invoice_description",
              "#IDT": "invoice_date",
              "#IN": "invoice_number",
              "#JPIK": "job_invoice_pk",
            },
            UpdateExpression: "REMOVE #IA, #ID, #IN, #JPIK, #IDT",
          },
        },
        {
          Put: {
            TableName: tableName(),
            Item: {
              ...makeFreeItemKey(raw),
              invoice_number: { N: String(raw) },
            },
          },
        },
      ],
    })
  );
};
