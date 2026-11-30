import {
  BatchGetItemCommand,
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type QueryCommandInput,
  type QueryCommandOutput,
  type ScanCommandInput,
  type TransactWriteItem,
} from "@aws-sdk/client-dynamodb";
import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import { mapCleaningAddress, mapCustomer, mapInvoice } from "./mappers";
import {
  formatInvoiceNumber,
  padInvoice,
  parseInvoiceNumber,
} from "./utils/invoiceNumber";
import { calculateDueDate } from "./utils/addressDueDate";
import type {
  CleaningAddress,
  CleaningAddressChanges,
  Customer,
  CustomerAndAddressId,
  CustomerChanges,
  CustomerFilters,
  CustomerInvoicePagination,
  CustomerJobFilters,
  CustomerPagination,
  Invoice,
  InvoiceChanges,
  InvoiceFilters,
  InvoicePagination,
  InvoiceSettings,
  InvoiceSorting,
  Item,
  JobChanges,
  JobFilters,
  JobInput,
  JobItem,
  JobTypeInput,
  NewCleaningAddress,
  NewCustomer,
  NewInvoice,
  NewNote,
  NextInvoiceNumber,
  NoteChanges,
} from "./types";

const dynamoClient = new DynamoDBClient();

const tableName = (): string => {
  const name = process.env.TABLE_NAME;
  if (!name) throw new Error("TABLE_NAME is not set");
  return name;
};

const PAGE_SIZE = Number(process.env.PAGE_SIZE ?? 50);
const INVOICE_ALLOCATOR_PK = "invoice_allocator";
const INVOICE_ALLOCATOR_CONFIG_SK = "minimum_invoice_number";
const CUSTOMER_JOB_PAGE_SIZE = 10;

type Paginated = { items: Item[]; lastEvaluatedKey?: Item | null };

const generateSlug = async (
  email: string | undefined,
  name: string
): Promise<string> => {
  const nameSlug = name
    .toLowerCase()
    .replace(/[^a-z\s]/g, "")
    .split(" ")
    .join("-");
  const emailSlug = email?.split("@")[0].toLowerCase();
  const baseSlug = emailSlug?.length ? emailSlug : nameSlug;

  let slug = baseSlug;
  let counter = 2;

  while (await slugExists(slug)) {
    slug = `${baseSlug}-${counter}`;
    counter++;
  }

  return slug;
};

const slugExists = async (slug: string): Promise<boolean> => {
  const existingCustomer = await getCustomerBySlug(slug);
  return !!existingCustomer;
};

export const addCustomer = async (customer: NewCustomer) => {
  if (!customer.name?.length) {
    throw "NAME_CANNOT_BE_EMPTY";
  }

  const postcodeParts = customer.postcode.split(/\s/g);
  if (postcodeParts.filter((part) => !!part).length !== 2) {
    throw "INVALID_POSTCODE";
  }

  const outcode = postcodeParts[0];

  if (customer.email) {
    const emailExisting = await queryCustomersByEmail(customer.email);
    if (emailExisting.length > 0) {
      throw "EMAIL_ALREADY_EXISTS";
    }
  }

  const id = randomUUID();
  const slug = await generateSlug(customer.email, customer.name);

  const item: Item = {
    PK: { S: `customer_${id}` },
    SK: { S: "profile" },
    name: { S: customer.name },
    name_lowercase: { S: customer.name?.toLowerCase() },
    address: { S: customer.address },
    postcode: { S: customer.postcode },
    outcode: { S: outcode.toUpperCase() },
    mainTelephone: { S: customer.mainTelephone },
    secondTelephone: { S: customer.secondTelephone },
    slug: { S: slug },
    status: { S: "active" },
    address_lowercase: { S: customer.address.toLowerCase() },
    postcode_lowercase: { S: customer.postcode.toLowerCase() },
  };

  if (customer.email) {
    item["email"] = { S: customer.email };
    item["email_lowercase"] = { S: customer.email.toLowerCase() };
  }
  await dynamoClient.send(
    new PutItemCommand({ TableName: tableName(), Item: item })
  );
  return {
    ...customer,
    id,
    slug,
  };
};

export const addJobType = async (jobType: JobTypeInput) => {
  if (!jobType.name?.length) {
    throw "NAME_CANNOT_BE_EMPTY";
  }
  if (!jobType.color?.length) {
    throw "COLOR_CANNOT_BE_EMPTY";
  }
  const nameExisting = await queryJobTypeByName(jobType.name);
  if (nameExisting.length > 0) {
    throw "NAME_ALREADY_EXISTS";
  }
  const colorExisting = await queryJobTypeByColor(jobType.color);

  if (colorExisting.length > 0) {
    throw "COLOR_ALREADY_EXISTS";
  }

  const id = randomUUID();
  await dynamoClient.send(
    new PutItemCommand({
      TableName: tableName(),
      Item: {
        PK: { S: `job_type_${id}` },
        SK: { S: "definition" },
        name: { S: jobType.name },
        name_lowercase: { S: jobType.name.toLowerCase() },
        color: { S: jobType.color },
      },
    })
  );
  return {
    ...jobType,
    id,
  };
};

const isValidFrequency = ({ value, unit }: { value: number; unit: string }) =>
  Number.isInteger(value) && value > 0 && ["weeks", "months"].includes(unit);

export const editAddress = async (
  customerId: string,
  customerAddress: CleaningAddressChanges
): Promise<CleaningAddressChanges> => {
  const postcodeParts = customerAddress.postcode.split(/\s/g);

  if (postcodeParts.filter((part) => !!part).length !== 2) {
    throw "INVALID_POSTCODE";
  }

  if (
    customerAddress.frequency &&
    !isValidFrequency(customerAddress.frequency)
  ) {
    throw new Error("INVALID_CLEANING_FREQUENCY");
  }

  const outcode = postcodeParts[0];

  const expressionAttributeValues: Item = {
    ":name": { S: customerAddress.name },
    ":address": { S: customerAddress.address },
    ":postcode": { S: customerAddress.postcode },
    ":outcode": { S: outcode },
  };

  const expressionAttributeNames: Record<string, string> = {
    "#name": "name",
    "#address": "address",
    "#postcode": "postcode",
    "#outcode": "outcode",
    "#frequencyValue": "frequency_value",
    "#frequencyUnit": "frequency_unit",
  };

  let updateExpression =
    "SET #name = :name, #address = :address, #postcode = :postcode, #outcode = :outcode";

  if (customerAddress.frequency) {
    expressionAttributeValues[":frequencyValue"] = {
      N: customerAddress.frequency.value.toString(),
    };
    expressionAttributeValues[":frequencyUnit"] = {
      S: customerAddress.frequency.unit,
    };
    updateExpression +=
      ", #frequencyValue = :frequencyValue, #frequencyUnit = :frequencyUnit";
  } else {
    updateExpression += " REMOVE #frequencyValue, #frequencyUnit";
  }

  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `customer_${customerId}` },
        SK: { S: `address_${customerAddress.id}` },
      },
      ExpressionAttributeValues: expressionAttributeValues,
      ExpressionAttributeNames: expressionAttributeNames,
      UpdateExpression: updateExpression,
    })
  );

  return customerAddress;
};

export const deleteAddress = async (
  customerId: string,
  addressId: string
): Promise<void> => {
  const addresses = await getCleaningAddresses(customerId);
  if (addresses.length === 1) {
    throw "Deleting last address";
  }
  const futureJobs = await getFutureJobsFromAddress(addressId);
  if (futureJobs.length) {
    throw "There are pending jobs";
  }

  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `customer_${customerId}` },
        SK: { S: `address_${addressId}` },
      },
      ExpressionAttributeNames: {
        "#A": "address",
        "#S": "status",
      },
      UpdateExpression: "SET #S = :status REMOVE #A",
      ExpressionAttributeValues: {
        ":status": { S: "deleted" },
      },
    })
  );
};

export const editCustomer = async (
  id: string,
  editedCustomer: CustomerChanges
) => {
  const existing = await getCustomerById(id);
  if (!existing) {
    throw "NOT_EXISTING_CUSTOMER";
  }

  const updateExprParts: string[] = [];
  const exprAttrNames: Record<string, string> = {};
  const exprAttrValues: Item = {};

  if (editedCustomer.name !== undefined) {
    exprAttrNames["#N"] = "name";
    exprAttrNames["#NL"] = "name_lowercase";
    exprAttrValues[":name"] = { S: editedCustomer.name };
    exprAttrValues[":name_lowercase"] = {
      S: editedCustomer.name.toLowerCase(),
    };
    updateExprParts.push("#N = :name", "#NL = :name_lowercase");
  }

  if (editedCustomer.address !== undefined) {
    exprAttrNames["#A"] = "address";
    exprAttrNames["#AL"] = "address_lowercase";
    exprAttrValues[":address"] = { S: editedCustomer.address };
    exprAttrValues[":address_lowercase"] = {
      S: editedCustomer.address.toLowerCase(),
    };
    updateExprParts.push("#A = :address", "#AL = :address_lowercase");
  }

  if (editedCustomer.postcode !== undefined) {
    const postcodeParts = editedCustomer.postcode.split(/\s/g);
    if (postcodeParts.filter((part) => !!part).length !== 2) {
      throw "INVALID_POSTCODE";
    }
    const outcode = postcodeParts[0];

    exprAttrNames["#P"] = "postcode";
    exprAttrNames["#PL"] = "postcode_lowercase";
    exprAttrNames["#OC"] = "outcode";
    exprAttrValues[":postcode"] = { S: editedCustomer.postcode };
    exprAttrValues[":postcode_lowercase"] = {
      S: editedCustomer.postcode.toLowerCase(),
    };
    exprAttrValues[":outcode"] = { S: outcode.toUpperCase() };

    updateExprParts.push(
      "#P = :postcode",
      "#PL = :postcode_lowercase",
      "#OC = :outcode"
    );
  }
  if (editedCustomer.mainTelephone !== undefined) {
    exprAttrNames["#MP"] = "mainTelephone";
    exprAttrValues[":mainTelephone"] = { S: editedCustomer.mainTelephone };
    updateExprParts.push("#MP = :mainTelephone");
  }

  if (editedCustomer.secondTelephone !== undefined) {
    exprAttrNames["#SP"] = "secondTelephone";
    exprAttrValues[":secondTelephone"] = { S: editedCustomer.secondTelephone };
    updateExprParts.push("#SP = :secondTelephone");
  }

  if (editedCustomer.email) {
    exprAttrNames["#E"] = "email";
    exprAttrNames["#EL"] = "email_lowercase";
    exprAttrValues[":email"] = { S: editedCustomer.email };
    exprAttrValues[":email_lowercase"] = {
      S: editedCustomer.email.toLowerCase(),
    };
    updateExprParts.push("#E = :email", "#EL = :email_lowercase");
  }

  if (editedCustomer.slug !== undefined) {
    exprAttrNames["#SL"] = "slug";
    exprAttrValues[":slug"] = { S: editedCustomer.slug };
    updateExprParts.push("#SL = :slug");
  }

  if (editedCustomer.fileUrls !== undefined) {
    if (!Array.isArray(editedCustomer.fileUrls)) {
      throw "FILEURLS_MUST_BE_ARRAY";
    }
    exprAttrNames["#F"] = "fileUrls";
    exprAttrValues[":fileUrls"] = {
      L: editedCustomer.fileUrls.map((url) => ({ S: url })),
    };
    updateExprParts.push("#F = :fileUrls");
  }

  if (updateExprParts.length === 0) {
    throw "NO_VALID_FIELDS_TO_UPDATE";
  }

  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `customer_${id}` },
        SK: { S: "profile" },
      },
      UpdateExpression: `SET ${updateExprParts.join(", ")}`,
      ExpressionAttributeNames: exprAttrNames,
      ExpressionAttributeValues: exprAttrValues,
    })
  );
  return {
    id,
    ...editedCustomer,
  };
};

export const addCustomerAddress = async (
  customerId: string,
  customerAddress: NewCleaningAddress
) => {
  if (!customerId) {
    throw new Error("CUSTOMER_NOT_FOUND");
  }

  if (
    !customerAddress.name ||
    !customerAddress.address ||
    !customerAddress.postcode
  ) {
    throw new Error("INVALID_ADDRESS");
  }

  const addressWithSameName = await findAddressesByName(
    customerId,
    customerAddress.name
  );

  if (addressWithSameName?.length) {
    throw new Error("DUPLICATED_ADDRESS_NAME");
  }

  if (
    customerAddress.frequency &&
    !isValidFrequency(customerAddress.frequency)
  ) {
    throw new Error("INVALID_CLEANING_FREQUENCY");
  }

  const customerAddressId = randomUUID();

  const postcodeParts = customerAddress.postcode.split(/\s/g);

  if (postcodeParts.filter((part) => !!part).length !== 2) {
    throw "INVALID_POSTCODE";
  }

  const outcode = postcodeParts[0];

  const item: Item = {
    PK: { S: `customer_${customerId}` },
    SK: { S: `address_${customerAddressId}` },
    name: { S: customerAddress.name },
    address: { S: customerAddress.address },
    postcode: { S: customerAddress.postcode },
    outcode: { S: outcode },
    status: { S: "active" },
  };

  if (customerAddress.frequency) {
    item.frequency_value = { N: customerAddress.frequency.value.toString() };
    item.frequency_unit = { S: customerAddress.frequency.unit };
  }

  await dynamoClient.send(
    new PutItemCommand({ TableName: tableName(), Item: item })
  );

  return {
    id: customerAddressId,
    ...customerAddress,
  };
};

const findAddressesByName = async (
  customerId: string,
  addressName: string
): Promise<Item[] | undefined> => {
  const response = await dynamoClient.send(
    new ScanCommand({
      TableName: tableName(),
      ExpressionAttributeNames: {
        "#PK": "PK",
        "#SK": "SK",
        "#N": "name",
      },
      ExpressionAttributeValues: {
        ":pk": { S: `customer_${customerId}` },
        ":sk": { S: "address" },
        ":n": { S: addressName },
      },
      FilterExpression: "#PK = :pk AND begins_with(#SK, :sk) AND #N = :n",
    })
  );
  return response.Items;
};

export const getCustomers = async (
  filters: CustomerFilters,
  pagination: CustomerPagination
): Promise<Paginated> => {
  const {
    exclusiveStartKey,
    limit = PAGE_SIZE,
    enabled = true,
    firstPageOnly = false,
  } = pagination;

  const { searchInput, outcodeFilter } = filters;

  const filterExpressions = [
    "begins_with(#PK, :pk) AND #SK = :sk AND #ST = :status",
  ];

  const names: Record<string, string> = {
    "#PK": "PK",
    "#SK": "SK",
    "#ST": "status",
  };
  const values: Item = {
    ":pk": { S: "customer_" },
    ":sk": { S: "profile" },
    ":status": { S: "active" },
  };

  let params: ScanCommandInput = {
    TableName: tableName(),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    IndexName: "status-index",
  };

  if (enabled) {
    params.Limit = limit;

    if (exclusiveStartKey && Object.keys(exclusiveStartKey).length > 0) {
      params.ExclusiveStartKey = exclusiveStartKey;
    }
  }

  if (searchInput?.length) {
    names["#NL"] = "name_lowercase";
    names["#EL"] = "email_lowercase";
    names["#AL"] = "address_lowercase";
    names["#PL"] = "postcode_lowercase";

    values[":name"] = { S: searchInput.toLowerCase() };
    values[":email"] = { S: searchInput.toLowerCase() };
    values[":address"] = { S: searchInput.toLowerCase() };
    values[":postcode"] = { S: searchInput.toLowerCase() };

    filterExpressions.push(
      "(contains(#NL, :name) OR contains(#EL, :email) OR contains(#AL, :address) OR contains(#PL, :postcode))"
    );
  }

  if (Array.isArray(outcodeFilter) && outcodeFilter.length > 0) {
    names["#OC"] = "outcode";

    for (let i = 0; i < outcodeFilter.length; i++) {
      values[`:outcode${i}`] = { S: outcodeFilter[i] };
    }

    filterExpressions.push(
      `#OC IN (${outcodeFilter.map((_v, i) => `:outcode${i}`).join(", ")})`
    );
  }

  params.FilterExpression = filterExpressions.join(" AND ");

  if (firstPageOnly) {
    const scanBatchSize = 100;
    const items: Item[] = [];
    let lastEvaluatedKey: Item | undefined;

    do {
      const result = await dynamoClient.send(
        new ScanCommand({
          ...params,
          Limit: scanBatchSize,
          ExclusiveStartKey: lastEvaluatedKey,
        })
      );

      items.push(...(result.Items ?? []));
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey && items.length < limit);

    return { items: items.slice(0, limit) };
  }

  let result = await dynamoClient.send(new ScanCommand(params));

  const items = result.Items || [];
  let lastEvaluatedKey: Item | null = null;

  while (enabled && result.LastEvaluatedKey && items.length < limit) {
    params = {
      ...params,
      ExclusiveStartKey: result.LastEvaluatedKey,
      Limit: limit - items.length,
    };

    result = await dynamoClient.send(new ScanCommand(params));

    items.push(...(result.Items || []));
  }

  if (enabled && result.LastEvaluatedKey) {
    params = {
      ...params,
      ExclusiveStartKey: result.LastEvaluatedKey,
      Limit: 50,
    };
    const nextOne = await dynamoClient.send(new ScanCommand(params));
    if (nextOne.Items?.length) {
      lastEvaluatedKey = result.LastEvaluatedKey;
    }
  }

  if (!enabled) {
    while (result.LastEvaluatedKey) {
      params = {
        ...params,
        ExclusiveStartKey: result.LastEvaluatedKey,
      };

      result = await dynamoClient.send(new ScanCommand(params));

      items.push(...(result.Items || []));
    }
  }

  return { items, lastEvaluatedKey };
};

export const getActiveCustomersCount = async (): Promise<number> => {
  const params: ScanCommandInput = {
    TableName: tableName(),
    IndexName: "status-index",
    Select: "COUNT",
    FilterExpression: "begins_with(#PK, :pk) AND #SK = :sk AND #ST = :status",
    ExpressionAttributeNames: {
      "#PK": "PK",
      "#SK": "SK",
      "#ST": "status",
    },
    ExpressionAttributeValues: {
      ":pk": { S: "customer_" },
      ":sk": { S: "profile" },
      ":status": { S: "active" },
    },
  };

  let total = 0;
  let lastEvaluatedKey: Item | undefined;

  do {
    const result = await dynamoClient.send(
      new ScanCommand({
        ...params,
        ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
      })
    );

    total += result.Count || 0;
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  return total;
};

export const getOutcodes = async (): Promise<{ outcodes: string[] }> => {
  const params: ScanCommandInput = {
    TableName: tableName(),
    FilterExpression: "begins_with(#PK, :pk) AND #SK = :sk AND #ST = :status",
    ExpressionAttributeNames: {
      "#PK": "PK",
      "#SK": "SK",
      "#ST": "status",
    },
    ExpressionAttributeValues: {
      ":pk": { S: "customer_" },
      ":sk": { S: "profile" },
      ":status": { S: "active" },
    },
    IndexName: "status-index",
  };

  let result = await dynamoClient.send(new ScanCommand(params));
  const items = result.Items!;

  while (result.LastEvaluatedKey) {
    result = await dynamoClient.send(
      new ScanCommand({ ...params, ExclusiveStartKey: result.LastEvaluatedKey })
    );
    items.push(...result.Items!);
  }

  const outcodes: string[] = [];
  for (let index = 0; index < items.length; index++) {
    const outcode = items[index].outcode?.S;
    if (outcode && !outcodes.includes(outcode)) {
      outcodes.push(outcode);
    }
  }

  return {
    outcodes,
  };
};

export const getCleaningAddress = async (
  customerId: string,
  addressId: string | undefined
): Promise<Item | undefined> => {
  const address = await dynamoClient.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `customer_${customerId}` },
        SK: { S: `address_${addressId}` },
      },
    })
  );
  return address.Item;
};

export const getCleaningAddressById = async (
  addressId: string
): Promise<Item | null> => {
  const result = await dynamoClient.send(
    new ScanCommand({
      TableName: tableName(),
      FilterExpression: "#SK = :SK",
      ExpressionAttributeValues: {
        ":SK": { S: `address_${addressId}` },
      },
      ExpressionAttributeNames: {
        "#SK": "SK",
      },
    })
  );

  if (!result.Items?.length) {
    return null;
  }

  return result.Items[0];
};

export const getCleaningAddresses = async (
  customerId: string
): Promise<Item[]> => {
  let items: Item[] = [];
  let ExclusiveStartKey: Item | undefined;
  do {
    const result = await dynamoClient.send(
      new ScanCommand({
        TableName: tableName(),
        ExpressionAttributeNames: {
          "#PK": "PK",
          "#SK": "SK",
          "#S": "status",
        },
        FilterExpression:
          "begins_with(#SK, :sk) AND #PK = :pk AND #S = :status",
        ExpressionAttributeValues: {
          ":pk": { S: `customer_${customerId}` },
          ":sk": { S: "address_" },
          ":status": { S: "active" },
        },
        ExclusiveStartKey,
      })
    );

    ExclusiveStartKey = result.LastEvaluatedKey;
    items = [...items, ...result.Items!];
  } while (ExclusiveStartKey);
  return items;
};

export const getDueCleaningAddresses = async (
  start: number | undefined,
  end: number | undefined,
  order = "asc"
): Promise<Item[]> => {
  const values: Item = {
    ":aggregator": { N: "1" },
    ":active": { S: "active" },
  };
  let keyConditionExpression = "#DDPK = :aggregator";

  if (start && end) {
    values[":start"] = { N: start.toString() };
    values[":end"] = { N: end.toString() };
    keyConditionExpression += " AND #DD BETWEEN :start AND :end";
  } else if (start) {
    values[":start"] = { N: start.toString() };
    keyConditionExpression += " AND #DD >= :start";
  } else if (end) {
    values[":end"] = { N: end.toString() };
    keyConditionExpression += " AND #DD <= :end";
  }

  const params: QueryCommandInput = {
    TableName: tableName(),
    IndexName: "address_due_date",
    ScanIndexForward: order !== "desc",
    ExpressionAttributeNames: {
      "#DDPK": "due_date_pk",
      "#DD": "due_date",
      "#ST": "status",
    },
    ExpressionAttributeValues: values,
    FilterExpression: "#ST = :active",
    KeyConditionExpression: keyConditionExpression,
  };

  let result = await dynamoClient.send(new QueryCommand(params));

  const items = [...(result.Items || [])];

  while (result.LastEvaluatedKey) {
    result = await dynamoClient.send(
      new QueryCommand({
        ...params,
        ExclusiveStartKey: result.LastEvaluatedKey,
      })
    );

    items.push(...(result.Items || []));
  }

  return items;
};

// Start of the latest non-cancelled job at the address; pages until one is found.
export const getLastCleaningDate = async (
  customerId: string,
  addressId: string | undefined
): Promise<number | undefined> => {
  if (!customerId || !addressId) {
    return;
  }

  let ExclusiveStartKey: Item | undefined;

  do {
    const result = await dynamoClient.send(
      new QueryCommand({
        TableName: tableName(),
        IndexName: "job_start_time",
        ScanIndexForward: false,
        ExpressionAttributeNames: {
          "#JSTPK": "job_start_time_pk",
          "#PK": "PK",
          "#AI": "address_id",
          "#ST": "status",
        },
        ExpressionAttributeValues: {
          ":aggregator": { N: "1" },
          ":pk": { S: `customer_${customerId}` },
          ":address_id": { S: `${addressId}` },
          ":status": { S: "cancelled" },
        },
        FilterExpression: "#PK = :pk AND #AI = :address_id AND #ST <> :status",
        KeyConditionExpression: "#JSTPK = :aggregator",
        ExclusiveStartKey,
      })
    );

    if (result.Items?.length) {
      return +result.Items[0].start.N!;
    }

    ExclusiveStartKey = result.LastEvaluatedKey;
  } while (ExclusiveStartKey);

  return;
};

const deleteDueDateForAddress = async (
  customerId: string,
  addressId: string | undefined
): Promise<void> => {
  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `customer_${customerId}` },
        SK: { S: `address_${addressId}` },
      },
      UpdateExpression: "REMOVE #DD",
      ExpressionAttributeNames: {
        "#DD": "due_date",
      },
    })
  );
};

export const updateDueDateForAddress = async (
  customerId: string,
  addressId: string | undefined
): Promise<void> => {
  const address = await getCleaningAddress(customerId, addressId);

  if (!address) {
    return;
  }

  if (!address.frequency_unit || !address.frequency_value) {
    await deleteDueDateForAddress(customerId, addressId);
    return;
  }

  const unit = address.frequency_unit.S;
  const value = +address.frequency_value.N!;
  const lastCleaningDate = await getLastCleaningDate(customerId, addressId);
  const dueDate = calculateDueDate(lastCleaningDate, value, unit);
  if (!dueDate) {
    await deleteDueDateForAddress(customerId, addressId);
    return;
  }
  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `customer_${customerId}` },
        SK: { S: `address_${addressId}` },
      },
      UpdateExpression: "SET #DDPK = :dueDatePk, #DD = :dueDate",
      ExpressionAttributeNames: {
        "#DDPK": "due_date_pk",
        "#DD": "due_date",
      },
      ExpressionAttributeValues: {
        ":dueDatePk": { N: "1" },
        ":dueDate": { N: dueDate.toString() },
      },
    })
  );
};

export const getCustomerBySlug = async (slug: string): Promise<Item | null> => {
  const result = await dynamoClient.send(
    new QueryCommand({
      TableName: tableName(),
      IndexName: "customer_slug",
      KeyConditionExpression: "slug = :slug",
      ExpressionAttributeValues: {
        ":slug": { S: slug },
      },
    })
  );

  if (!result.Items?.length) {
    return null;
  }
  return result.Items[0];
};

export const getCustomerById = async (
  id: string
): Promise<Item | undefined> => {
  const customer = await dynamoClient.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `customer_${id}` },
        SK: { S: "profile" },
      },
    })
  );

  return customer.Item;
};

export const getCustomersByIds = async (ids: string[]): Promise<Item[]> => {
  const uniqueIds = [...new Set(ids)];

  if (!uniqueIds.length) {
    return [];
  }

  const table = tableName();
  const result = await dynamoClient.send(
    new BatchGetItemCommand({
      RequestItems: {
        [table]: {
          Keys: uniqueIds.map((id) => ({
            PK: { S: `customer_${id}` },
            SK: { S: "profile" },
          })),
        },
      },
    })
  );

  return result.Responses?.[table] || [];
};

export const queryCustomersByEmail = async (email: string): Promise<Item[]> => {
  const result = await dynamoClient.send(
    new QueryCommand({
      ExpressionAttributeValues: {
        ":email": { S: email },
      },
      KeyConditionExpression: "email = :email",
      TableName: tableName(),
      IndexName: "customer_email",
    })
  );

  return result.Items!;
};

const queryJobTypeByName = async (name: string): Promise<Item[]> => {
  const result = await dynamoClient.send(
    new QueryCommand({
      ExpressionAttributeNames: {
        "#N": "name_lowercase",
        "#PK": "PK",
        "#SK": "SK",
      },
      ExpressionAttributeValues: {
        ":name": { S: name.toLowerCase() },
        ":pk": { S: "job_type_" },
        ":sk": { S: "definition" },
      },
      KeyConditionExpression: "#N = :name",
      FilterExpression: "begins_with(#PK, :pk) AND #SK = :sk",
      TableName: tableName(),
      IndexName: "job_type_name",
    })
  );

  return result.Items!;
};

const queryJobTypeByColor = async (color: string): Promise<Item[]> => {
  const result = await dynamoClient.send(
    new QueryCommand({
      ExpressionAttributeValues: {
        ":color": { S: color },
      },
      KeyConditionExpression: "color = :color",
      TableName: tableName(),
      IndexName: "job_type_color",
    })
  );

  return result.Items!;
};

export const deleteCustomer = async (id: string): Promise<void> => {
  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `customer_${id}` },
        SK: { S: "profile" },
      },
      UpdateExpression: `
      SET #status = :status,
          #address = :address,
          #mainTelephone = :mainTelephone,
          #secondTelephone = :secondTelephone
      REMOVE #email
    `,
      ExpressionAttributeNames: {
        "#status": "status",
        "#address": "address",
        "#email": "email",
        "#mainTelephone": "mainTelephone",
        "#secondTelephone": "secondTelephone",
      },
      ExpressionAttributeValues: {
        ":status": { S: "deleted" },
        ":mainTelephone": { S: "" },
        ":secondTelephone": { S: "" },
        ":address": { S: "" },
      },
    })
  );

  const addresses = await getCleaningAddresses(id);
  for (const address of addresses) {
    const addressId = address.SK.S!.replace("address_", "");
    await deleteAddress(id, addressId);
  }
};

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
        PK: { S: `customer_${customerId}` },
        SK: { S: `job_${jobId}` },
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
        PK: { S: `customer_${customerId}` },
        SK: { S: `job_${jobId}` },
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
    ":sk": { S: "job_" },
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

const chunk = <T>(arr: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(arr.length / size) }, (_v, i) =>
    arr.slice(i * size, i * size + size)
  );

const batchGetCustomersByIds = async (
  customerIds: string[]
): Promise<Record<string, Customer>> => {
  const customerBatches = chunk(customerIds, 100);
  const customers: Record<string, Customer> = {};

  for (const customerIdsBatch of customerBatches) {
    const table = tableName();
    const result = await dynamoClient.send(
      new BatchGetItemCommand({
        RequestItems: {
          [table]: {
            Keys: customerIdsBatch.map((customerId) => ({
              PK: { S: `customer_${customerId}` },
              SK: { S: "profile" },
            })),
          },
        },
      })
    );

    const customersBatch = (result.Responses?.[table] ?? []).map((item) =>
      mapCustomer(item)
    );

    for (const customer of customersBatch) {
      customers[customer.id] = customer;
    }
  }

  return customers;
};

const batchGetAddresses = async (
  customerAndAddressId: CustomerAndAddressId[]
): Promise<Record<string, CleaningAddress>> => {
  const addressBatches = chunk(customerAndAddressId, 100);
  const addresses: Record<string, CleaningAddress> = {};

  for (const addressIdsBatch of addressBatches) {
    const table = tableName();
    const result = await dynamoClient.send(
      new BatchGetItemCommand({
        RequestItems: {
          [table]: {
            Keys: addressIdsBatch.map(({ customerId, addressId }) => ({
              PK: { S: `customer_${customerId}` },
              SK: { S: `address_${addressId}` },
            })),
          },
        },
      })
    );

    const addressesBatch = (result.Responses?.[table] ?? []).map((item) =>
      mapCleaningAddress(item)
    );

    for (const address of addressesBatch) {
      addresses[`${address.customerId}_${address.id}`] = address;
    }
  }

  return addresses;
};

const getFutureJobsFromAddress = async (addressId: string): Promise<Item[]> => {
  let items: Item[] = [];
  let ExclusiveStartKey: Item | undefined;
  const currentDate = `${+new Date()}`;

  do {
    const result = await dynamoClient.send(
      new ScanCommand({
        TableName: tableName(),
        ExpressionAttributeNames: {
          "#SK": "SK",
          "#AID": "address_id",
          "#S": "start",
        },
        ExpressionAttributeValues: {
          ":sk": { S: "job_" },
          ":address_id": { S: addressId },
          ":current_timestamp": { N: currentDate },
        },
        FilterExpression:
          "#AID = :address_id AND begins_with(#SK, :sk) AND #S > :current_timestamp",
        ExclusiveStartKey,
      })
    );

    ExclusiveStartKey = result.LastEvaluatedKey;
    items = [...items, ...(result.Items || [])];
  } while (ExclusiveStartKey);

  return items;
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
      ":jobPrefix": { S: "job_" },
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

export const getJobType = async (
  jobTypeId: string
): Promise<Item | undefined> => {
  const job = await dynamoClient.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `job_type_${jobTypeId}` },
        SK: { S: "definition" },
      },
    })
  );

  return job.Item;
};

export const getJobTypes = async (): Promise<{ items: Item[] }> => {
  const result = await dynamoClient.send(
    new ScanCommand({
      TableName: tableName(),
      ExpressionAttributeNames: {
        "#PK": "PK",
        "#SK": "SK",
      },
      ExpressionAttributeValues: {
        ":sk": { S: "definition" },
        ":pk": { S: "job_type" },
      },
      FilterExpression: "begins_with(#PK, :pk) AND #SK = :sk",
    })
  );

  return {
    items: result.Items!,
  };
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

type CustomerAndAddressRef = { customerId?: string; addressId?: string };

const toCustomerAndAddressIds = (
  entries: CustomerAndAddressRef[]
): CustomerAndAddressId[] =>
  Array.from(new Set(entries.map((e) => `${e.customerId}_${e.addressId}`))).map(
    (concatenated) => {
      const [customerId, addressId] = concatenated.split("_");
      return { customerId, addressId };
    }
  );

export const getAddressesForJobs = async <T extends CustomerAndAddressRef>(
  jobs: T[]
): Promise<Record<string, CleaningAddress>> =>
  batchGetAddresses(toCustomerAndAddressIds(jobs));

export const getAddressesForInvoices = async <T extends CustomerAndAddressRef>(
  invoices: T[]
): Promise<Record<string, CleaningAddress>> =>
  batchGetAddresses(toCustomerAndAddressIds(invoices));

export const editJobType = async (
  jobTypeId: string,
  updatedJobType: JobTypeInput
): Promise<JobTypeInput> => {
  if (!updatedJobType.name?.length) {
    throw "NAME_CANNOT_BE_EMPTY";
  }
  if (!updatedJobType.color?.length) {
    throw "COLOR_CANNOT_BE_EMPTY";
  }
  const nameExisting = await queryJobTypeByName(updatedJobType.name);
  if (nameExisting.length > 0) {
    if (nameExisting[0].PK.S !== `job_type_${jobTypeId}`) {
      throw "NAME_ALREADY_EXISTS";
    }
  }

  const colorExisting = await queryJobTypeByColor(updatedJobType.color);
  if (colorExisting.length > 0) {
    if (colorExisting[0].PK.S !== `job_type_${jobTypeId}`) {
      throw "COLOR_ALREADY_EXISTS";
    }
  }

  await dynamoClient.send(
    new UpdateItemCommand({
      ExpressionAttributeNames: {
        "#N": "name",
        "#C": "color",
      },
      ExpressionAttributeValues: {
        ":name": { S: updatedJobType.name },
        ":color": { S: updatedJobType.color },
      },
      Key: {
        PK: { S: `job_type_${jobTypeId}` },
        SK: { S: `definition` },
      },
      TableName: tableName(),
      UpdateExpression: "SET #N = :name, #C = :color",
    })
  );

  return updatedJobType;
};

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
    ":pk": { S: `customer_${customerId}` },
    ":sk": { S: "job_" },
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
        PK: { S: `customer_${customerId}` },
        SK: { S: `job_${jobId}` },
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
    PK: { S: `customer_${customerId}` },
    SK: { S: `job_${jobId}` },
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
        PK: { S: `customer_${customerId}` },
        SK: { S: `job_${jobId}` },
      },
    })
  );
};

export const deleteJobType = async (jobTypeId: string): Promise<void> => {
  await dynamoClient.send(
    new DeleteItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `job_type_${jobTypeId}` },
        SK: { S: "definition" },
      },
    })
  );

  const result = await dynamoClient.send(
    new QueryCommand({
      TableName: tableName(),
      ExpressionAttributeNames: {
        "#JTI": "job_type_id",
      },
      ExpressionAttributeValues: {
        ":job_type_id": { S: jobTypeId },
      },
      KeyConditionExpression: "#JTI = :job_type_id",
      IndexName: "job_type_id",
    })
  );

  if (Array.isArray(result?.Items)) {
    for (const jobItem of result.Items) {
      await dynamoClient.send(
        new UpdateItemCommand({
          ExpressionAttributeNames: {
            "#JTI": "job_type_id",
          },
          Key: {
            PK: { S: jobItem.PK.S! },
            SK: { S: jobItem.SK.S! },
          },
          TableName: tableName(),
          UpdateExpression: "REMOVE #JTI",
        })
      );
    }
  }
};

export const addFile = async (
  fileBuffer: Buffer | undefined,
  path: string | undefined
) => {
  if (!fileBuffer || !fileBuffer.length) {
    throw "FILE_CANNOT_BE_EMPTY";
  }

  if (!path?.length) {
    throw "PATH_CANNOT_BE_EMPTY";
  }

  const id = randomUUID();
  const timestamp = new Date().toISOString();

  await dynamoClient.send(
    new PutItemCommand({
      TableName: tableName(),
      Item: {
        PK: { S: `file_${id}` },
        SK: { S: "meta" },
        path: { S: path },
        size: { N: String(fileBuffer.length) },
        uploadedAt: { S: timestamp },
      },
    })
  );

  return {
    id,
    path,
    size: fileBuffer.length,
    uploadedAt: timestamp,
  };
};

export const addCustomerNote = async (customerId: string, note: NewNote) => {
  const customer = await getCustomerById(customerId);
  if (!customer) {
    throw new Error("CUSTOMER_NOT_FOUND");
  }

  if (!note.title || !note.content || !note.author || !note.timestamp) {
    throw new Error(
      "Invalid note: missing required fields. " + JSON.stringify({ note })
    );
  }

  const noteId = randomUUID();

  const dynamoNote: Item = {
    id: { S: noteId },
    title: { S: note.title },
    content: { S: note.content },
    author: { S: note.author },
    timestamp: { N: note.timestamp.toString() },
    isFavourite: { BOOL: note.isFavourite },
    updatedAt: { N: note.timestamp.toString() },
    updatedBy: { S: note.author },
  };

  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `customer_${customerId}` },
        SK: { S: "profile" },
      },
      UpdateExpression:
        "SET notes = list_append(if_not_exists(notes, :empty_list), :new_note)",
      ExpressionAttributeValues: {
        ":empty_list": { L: [] },
        ":new_note": { L: [{ M: dynamoNote }] },
      },
      ReturnValues: "UPDATED_NEW",
    })
  );

  return {
    id: noteId,
    ...note,
    updatedAt: note.timestamp,
    updatedBy: note.author,
  };
};

export const editCustomerNote = async (
  customerId: string,
  noteId: string,
  note: NoteChanges
) => {
  const customer = mapCustomer((await getCustomerById(customerId))!);

  if (!customer.notes?.length) {
    throw new Error("NOTE_NOT_FOUND");
  }

  const index = customer.notes.findIndex((n) => n.id === noteId);

  if (index === -1) {
    throw new Error("NOTE_NOT_FOUND");
  }

  const existingNote = customer.notes[index];

  const dynamoNote: Item = {
    id: { S: noteId },
    title: { S: note.title },
    content: { S: note.content },
    author: { S: existingNote.author },
    timestamp: { N: existingNote.timestamp!.toString() },
    isFavourite: { BOOL: note.isFavourite },
    updatedAt: { N: Date.now().toString() },
    updatedBy: { S: note.updatedBy! },
  };

  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: `customer_${customerId}` },
        SK: { S: "profile" },
      },
      UpdateExpression: `SET notes[${index}] = :new_note`,
      ExpressionAttributeValues: {
        ":new_note": { M: dynamoNote },
      },
      ReturnValues: "UPDATED_NEW",
    })
  );

  // existingNote.id === noteId, so it supplies the leading id key.
  return {
    ...existingNote,
    ...note,
    updatedAt: Date.now(),
    updatedBy: note.author,
  };
};

export const deleteCustomerNote = async (
  customerId: string,
  noteId: string
): Promise<void> => {
  const key: Item = {
    PK: { S: `customer_${customerId}` },
    SK: { S: "profile" },
  };

  const result = await dynamoClient.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: key,
      ProjectionExpression: "notes",
    })
  );

  if (!result.Item || !result.Item.notes || !result.Item.notes.L) {
    throw "NOTE_NOT_FOUND";
  }

  const notes = result.Item.notes.L;

  const indexToRemove = notes.findIndex((n) => n.M?.id?.S === noteId);

  if (indexToRemove === -1) {
    throw "NOTE_NOT_FOUND";
  }

  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: tableName(),
      Key: key,
      UpdateExpression: `REMOVE notes[${indexToRemove}]`,
    })
  );
};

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

const isInvoiceNumberInUse = async (rawNumber: number): Promise<boolean> => {
  const response = await dynamoClient.send(
    new QueryCommand({
      TableName: tableName(),
      IndexName: "invoice_number",
      KeyConditionExpression: "#JPIK = :sk AND invoice_number = :n",
      ExpressionAttributeNames: { "#JPIK": "job_invoice_pk" },
      ExpressionAttributeValues: {
        ":sk": { N: "1" },
        ":n": { N: String(rawNumber) },
      },
      Limit: 1,
    })
  );

  return (response.Items?.length ?? 0) > 0;
};

const takeSmallestFreeNumber = async (): Promise<{
  raw: number;
  freeSk: string | undefined;
} | null> => {
  const response = await dynamoClient.send(
    new QueryCommand({
      TableName: tableName(),
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": { S: INVOICE_ALLOCATOR_PK },
        ":prefix": { S: "free_" },
      },
      Limit: 1,
      ScanIndexForward: true,
    })
  );

  const item = response.Items?.[0];
  if (!item) return null;

  return {
    raw: Number(item.invoice_number?.N ?? item.number?.N),
    freeSk: item.SK.S,
  };
};

const getConfiguredFirstInvoiceNumber = async (): Promise<number | null> => {
  const result = await dynamoClient.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: INVOICE_ALLOCATOR_PK },
        SK: { S: INVOICE_ALLOCATOR_CONFIG_SK },
      },
    })
  );

  const value = result.Item?.first_invoice_number?.N;

  if (value === undefined) {
    return null;
  }

  const firstInvoiceNumber = Number(value);

  return Number.isSafeInteger(firstInvoiceNumber) ? firstInvoiceNumber : null;
};

export const getNextInvoiceNumber = async (
  firstInvoiceNumber: unknown
): Promise<NextInvoiceNumber> => {
  const smallestFree = await takeSmallestFreeNumber();

  if (smallestFree) {
    return {
      raw: smallestFree.raw,
      freeSk: smallestFree.freeSk,
      shouldSaveFirstNumber: false,
    };
  }

  const result = await dynamoClient.send(
    new QueryCommand({
      TableName: tableName(),
      IndexName: "invoice_number",
      KeyConditionExpression: "#JPIK = :one",
      ExpressionAttributeNames: {
        "#JPIK": "job_invoice_pk",
      },
      ExpressionAttributeValues: {
        ":one": { N: "1" },
      },
      Limit: 1,
      ScanIndexForward: false,
    })
  );

  if (result.Items?.length) {
    return {
      raw: Number(result.Items[0].invoice_number.N) + 1,
      shouldSaveFirstNumber: false,
    };
  }

  const configuredFirstNumber = await getConfiguredFirstInvoiceNumber();

  if (configuredFirstNumber !== null) {
    return {
      raw: configuredFirstNumber,
      shouldSaveFirstNumber: false,
    };
  }

  if (
    firstInvoiceNumber === undefined ||
    firstInvoiceNumber === null ||
    firstInvoiceNumber === ""
  ) {
    throw "FIRST_INVOICE_NUMBER_REQUIRED";
  }

  const parsedFirstInvoiceNumber = Number(firstInvoiceNumber);

  if (
    !Number.isSafeInteger(parsedFirstInvoiceNumber) ||
    parsedFirstInvoiceNumber < 1
  ) {
    throw "INVALID_FIRST_INVOICE_NUMBER";
  }

  const numberAlreadyInUse = await isInvoiceNumberInUse(
    parsedFirstInvoiceNumber
  );

  if (numberAlreadyInUse) {
    throw "INVOICE_NUMBER_IN_USE";
  }

  return {
    raw: parsedFirstInvoiceNumber,
    shouldSaveFirstNumber: true,
  };
};

export const getInvoice = async (
  customerId: string,
  jobId: string
): Promise<Invoice | null> => {
  const res = await dynamoClient.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: {
        SK: { S: `job_${jobId}` },
        PK: { S: `customer_${customerId}` },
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

export const getInvoiceSettings = async (): Promise<Item | undefined> => {
  const result = await dynamoClient.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: "settings" },
        SK: { S: "invoice" },
      },
    })
  );

  return result.Item;
};

export const updateInvoiceSettings = async (
  settings: Partial<InvoiceSettings>
): Promise<Partial<InvoiceSettings>> => {
  await dynamoClient.send(
    new PutItemCommand({
      TableName: tableName(),
      Item: {
        PK: { S: "settings" },
        SK: { S: "invoice" },
        company_name: { S: settings.companyName ?? "" },
        logo_url: { S: settings.logoUrl ?? "" },
        company_address_lines: {
          L: (settings.companyAddressLines ?? []).map((line) => ({
            S: line,
          })),
        },
        company_phone: { S: settings.companyPhone ?? "" },
        company_email: { S: settings.companyEmail ?? "" },
        company_website: { S: settings.companyWebsite ?? "" },
        bank_details: { S: settings.bankDetails ?? "" },
        payment_info: { S: settings.paymentInfo ?? "" },
        footer_notes: { S: settings.footerNotes ?? "" },
      },
    })
  );

  return settings;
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
      ":pk": { S: `customer_${customerId}` },
      ":jobPrefix": { S: "job_" },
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
          PK: { S: `customer_${customerId}` },
          SK: { S: `job_${jobId}` },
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
        PK: { S: `customer_${customerId}` },
        SK: { S: `job_${jobId}` },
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
        PK: { S: `customer_${customerId}` },
        SK: { S: `job_${jobId}` },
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
              PK: { S: `customer_${customerId}` },
              SK: { S: `job_${jobId}` },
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

const makeFreeItemKey = (rawNumber: number): Item => ({
  PK: { S: INVOICE_ALLOCATOR_PK },
  SK: { S: `free_${padInvoice(rawNumber)}` },
});

const sumJobPrices = (items: Item[]): number =>
  items.reduce((total, job) => total + Number(job.price?.N ?? 0), 0);

export const calculateTotalFromPaidJobs = async (
  filters: Omit<JobFilters, "isPaid">
): Promise<number> => {
  const { items } = await getJobs(
    { ...filters, isPaid: true },
    "asc",
    undefined,
    false
  );
  return sumJobPrices(items);
};

export const calculateTotalFromUnpaidJobs = async (
  filters: Omit<JobFilters, "isPaid">
): Promise<number> => {
  const { items } = await getJobs(
    { ...filters, isPaid: false },
    "asc",
    undefined,
    false
  );
  return sumJobPrices(items);
};
