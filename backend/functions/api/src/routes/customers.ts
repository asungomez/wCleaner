import type { Express } from "express";
import {
  addCustomer,
  addCustomerAddress,
  deleteCustomer,
  editAddress,
  editCustomer,
  getActiveCustomersCount,
  getCleaningAddresses,
  getCustomerById,
  getCustomerBySlug,
  getCustomers,
  updateDueDateForAddress,
} from "../db";
import { mapCleaningAddress, mapCustomer } from "../mappers";
import { generateToken, parseToken } from "../token";

const str = (value: unknown) => (typeof value === "string" ? value : undefined);

const hasMessage = (error: unknown, message: string) =>
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  error.message === message;

type AddressBody = { id?: string };

export const setCustomerRoutes = (app: Express) => {
  app.get("/customers", async function (req, res) {
    const nextToken = str(req.query.nextToken);
    const limitParameter = str(req.query.limit);
    const limit = limitParameter ? +limitParameter : 100;

    const search = str(req.query.search);
    if (req.query.mode === "search") {
      const searchInput = typeof search === "string" ? search.trim() : "";

      const { items: searchResults } = await getCustomers(
        { searchInput },
        { limit: 10, firstPageOnly: true }
      );

      res.json({ customers: searchResults.map(mapCustomer) });
      return;
    }

    const outcodeFilterParameter = str(req.query.outcodeFilter);
    const outcodeFilter = outcodeFilterParameter
      ? outcodeFilterParameter
          .split(",")
          .map((value) => value.trim().toUpperCase())
          .filter(Boolean)
      : undefined;

    const paginationEnabled = req.query.paginationDisabled !== "true";

    const exclusiveStartKey =
      nextToken && typeof nextToken === "string" && nextToken.trim().length
        ? parseToken(nextToken)
        : undefined;

    const [{ items, lastEvaluatedKey }, totalCustomers] = await Promise.all([
      getCustomers(
        { searchInput: search, outcodeFilter },
        { exclusiveStartKey, limit, enabled: paginationEnabled }
      ),
      getActiveCustomersCount(),
    ]);

    const customers = items.map(mapCustomer);

    const responseToken = generateToken(lastEvaluatedKey);
    res.json({
      customers,
      nextToken: responseToken,
      totalCustomers,
    });
  });

  app.get("/customers/:slug", async function (req, res) {
    const slug = req.params.slug;
    const customerFromDb = await getCustomerBySlug(slug);

    if (!customerFromDb || customerFromDb.status.S === "deleted") {
      res.status(404).json({ message: "This customer does not exist" });
      return;
    }

    const customer = mapCustomer(customerFromDb);
    const cleaningAddresses = await getCleaningAddresses(customer.id);

    res.json({
      customer: {
        ...customer,
        cleaningAddresses: cleaningAddresses.map(mapCleaningAddress),
      },
    });
  });

  app.get("/customer-by-id/:id", async function (req, res) {
    const id = req.params.id;
    const customerFromDb = await getCustomerById(id);

    if (!customerFromDb || customerFromDb.status.S === "deleted") {
      res.status(404).json({ message: "This customer does not exist" });
      return;
    }
    const customer = mapCustomer(customerFromDb);
    res.json({ customer });
  });

  app.post("/customers", async function (req, res) {
    try {
      const createdCustomer = await addCustomer(req.body);
      const cleaningAddresses = req.body.cleaningAddresses;
      if (cleaningAddresses?.length > 0) {
        for (const cleaningAddress of cleaningAddresses) {
          await addCustomerAddress(createdCustomer.id, cleaningAddress);
        }
      }
      res.json({ customer: createdCustomer });
    } catch (error) {
      if (error === "EMAIL_ALREADY_EXISTS") {
        res.status(409).json({
          error: "Email Already Exists",
        });
      } else if (error === "EMAIL_CANNOT_BE_EMPTY") {
        res.status(400).json({
          error: "Email cannot be empty",
        });
      } else if (error === "NAME_CANNOT_BE_EMPTY") {
        res.status(400).json({
          error: "Name cannot be empty",
        });
      } else if (error === "INVALID_ADDRESS") {
        res.status(400).json({
          error: "One of the cleaning addresses is invalid",
        });
      } else if (hasMessage(error, "INVALID_CLEANING_FREQUENCY")) {
        res.status(422).json({
          error: "Invalid cleaning frequency",
        });
      } else {
        throw error;
      }
    }
  });

  app.put("/customers/:id", async function (req, res) {
    try {
      const id = req.params.id;
      const { cleaningAddresses, ...customer } = req.body;

      const editedCustomer = await editCustomer(id, customer);
      const newAddresses = cleaningAddresses.filter(
        (address: AddressBody) => !address.id
      );
      if (newAddresses?.length > 0) {
        for (const newAddress of newAddresses) {
          await addCustomerAddress(editedCustomer.id, newAddress);
        }
      }
      const addressesToBeUpdated = cleaningAddresses.filter(
        (address: AddressBody) => address.id
      );
      if (addressesToBeUpdated?.length) {
        for (const address of addressesToBeUpdated) {
          await editAddress(editedCustomer.id, address);
          await updateDueDateForAddress(editedCustomer.id, address.id);
        }
      }
      const editedCleaningAddresses = await getCleaningAddresses(
        editedCustomer.id
      );

      res.json({
        customer: {
          ...editedCustomer,
          cleaningAddresses: editedCleaningAddresses.map(mapCleaningAddress),
        },
      });
    } catch (error) {
      if (error === "EMAIL_ALREADY_REGISTERED") {
        res.status(409).json({
          error: "Email Already Exists",
        });
      } else if (error === "NOT_EXISTING_CUSTOMER") {
        res.status(404).json({
          error: "Not existing customer",
        });
      } else if (hasMessage(error, "DUPLICATED_ADDRESS_NAME")) {
        res.status(409).json({
          error: "Address name already exists",
        });
      } else if (hasMessage(error, "INVALID_CLEANING_FREQUENCY")) {
        res.status(422).json({
          error: "Invalid cleaning frequency",
        });
      } else {
        throw error;
      }
    }
  });

  app.delete("/customers/:id", async function (req, res) {
    try {
      const id = req.params.id;
      await deleteCustomer(id);
      res.json({ message: "Customer deleted" });
    } catch (e) {
      if (e === "There are pending jobs") {
        res.status(400).json({ error: "This customer has pending jobs" });
        return;
      }
      throw e;
    }
  });
};
