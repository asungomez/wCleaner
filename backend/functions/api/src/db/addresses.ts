import {
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  UpdateItemCommand,
  type QueryCommandInput,
} from "@aws-sdk/client-dynamodb";
import { randomUUID } from "node:crypto";
import type {
  CleaningAddressChanges,
  Item,
  NewCleaningAddress,
} from "../types";
import { calculateDueDate } from "../utils/addressDueDate";
import { dynamoClient, tableName } from "./client";
import {
  ADDRESS_SK_PREFIX,
  addressSk,
  customerPk,
  JOB_SK_PREFIX,
} from "./keys";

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
        PK: { S: customerPk(customerId) },
        SK: { S: addressSk(customerAddress.id) },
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
        PK: { S: customerPk(customerId) },
        SK: { S: addressSk(addressId) },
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
    PK: { S: customerPk(customerId) },
    SK: { S: addressSk(customerAddressId) },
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
        ":pk": { S: customerPk(customerId) },
        ":sk": { S: "address" },
        ":n": { S: addressName },
      },
      FilterExpression: "#PK = :pk AND begins_with(#SK, :sk) AND #N = :n",
    })
  );
  return response.Items;
};

export const getCleaningAddress = async (
  customerId: string,
  addressId: string | undefined
): Promise<Item | undefined> => {
  const address = await dynamoClient.send(
    new GetItemCommand({
      TableName: tableName(),
      Key: {
        PK: { S: customerPk(customerId) },
        SK: { S: addressSk(addressId) },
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
        ":SK": { S: addressSk(addressId) },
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
          ":pk": { S: customerPk(customerId) },
          ":sk": { S: ADDRESS_SK_PREFIX },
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
          ":pk": { S: customerPk(customerId) },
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
        PK: { S: customerPk(customerId) },
        SK: { S: addressSk(addressId) },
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
        PK: { S: customerPk(customerId) },
        SK: { S: addressSk(addressId) },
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
          ":sk": { S: JOB_SK_PREFIX },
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
