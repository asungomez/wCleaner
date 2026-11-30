import dayjs from "dayjs";
import { Router } from "express";
import {
  addCustomerAddress,
  deleteAddress,
  getCleaningAddresses,
  getDueCleaningAddresses,
} from "../db/addresses";
import { getCustomersByIds } from "../db/customers";
import { hasMessage } from "../http";
import { mapCleaningAddress } from "../mappers";

export const addressesRouter = Router();

addressesRouter.post(
  "/customers/:customerId/address",
  async function (req, res) {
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
  }
);

addressesRouter.delete(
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

addressesRouter.get(
  "/customers/:customerId/addresses",
  async function (req, res) {
    const id = req.params.customerId;
    const items = await getCleaningAddresses(id);

    const addresses = items.map(mapCleaningAddress);

    res.json({ addresses });
  }
);

addressesRouter.get("/addresses/due", async function (req, res) {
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
