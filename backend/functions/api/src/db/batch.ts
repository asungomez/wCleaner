import { BatchGetItemCommand } from "@aws-sdk/client-dynamodb";
import { mapCleaningAddress, mapCustomer } from "../mappers";
import type { CleaningAddress, Customer, CustomerAndAddressId } from "../types";
import { dynamoClient, tableName } from "./client";
import { addressSk, customerPk, PROFILE_SK } from "./keys";

export const chunk = <T>(arr: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(arr.length / size) }, (_v, i) =>
    arr.slice(i * size, i * size + size)
  );

export const batchGetCustomersByIds = async (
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
              PK: { S: customerPk(customerId) },
              SK: { S: PROFILE_SK },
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

export const batchGetAddresses = async (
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
              PK: { S: customerPk(customerId) },
              SK: { S: addressSk(addressId) },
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

export type CustomerAndAddressRef = { customerId?: string; addressId?: string };

export const toCustomerAndAddressIds = (
  entries: CustomerAndAddressRef[]
): CustomerAndAddressId[] =>
  Array.from(new Set(entries.map((e) => `${e.customerId}_${e.addressId}`))).map(
    (concatenated) => {
      const [customerId, addressId] = concatenated.split("_");
      return { customerId, addressId };
    }
  );
