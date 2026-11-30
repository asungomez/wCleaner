import { Router } from "express";
import { getCleaningAddress } from "../db/addresses";
import {
  createInvoice,
  deleteInvoice,
  editInvoiceContent,
  getAddressesForInvoices,
  getCustomerInvoices,
  getCustomersForInvoices,
  getInvoice,
  getInvoices,
  updateInvoicePaid,
} from "../db/invoices";
import { str } from "../http";
import { mapCleaningAddress, mapInvoice } from "../mappers";
import { generateToken, parseToken } from "../token";

export const invoicesRouter = Router();

invoicesRouter.get("/invoices", async function (req, res) {
  const nextToken = str(req.query.nextToken);
  const paginate = req.query.paginate !== "false";

  const sortBy = str(req.query.sortBy) ?? "invoiceNumber";
  const direction = str(req.query.sortDirection) ?? "desc";

  const from = req.query.from ? Number(req.query.from) : undefined;
  const to = req.query.to ? Number(req.query.to) : undefined;

  const paid =
    req.query.paid === undefined ? undefined : req.query.paid === "true";

  const exclusiveStartKey =
    nextToken && typeof nextToken === "string" && nextToken.trim().length
      ? parseToken(nextToken)
      : undefined;

  const { items, lastEvaluatedKey } = await getInvoices(
    {
      exclusiveStartKey,
      enabled: paginate,
    },
    {
      sortBy,
      direction,
    },
    {
      from,
      to,
      paid,
    }
  );

  let invoices = items.map(mapInvoice);

  const [addresses, customers] = await Promise.all([
    getAddressesForInvoices(invoices),
    getCustomersForInvoices(invoices),
  ]);

  invoices = invoices.map((invoice) => ({
    ...invoice,
    address: addresses[`${invoice.customerId}_${invoice.addressId}`],
    customer: customers[invoice.customerId],
  }));

  const responseToken = generateToken(lastEvaluatedKey);

  res.json({ invoices, nextToken: responseToken });
});

invoicesRouter.get(
  "/customers/:customerId/invoices",
  async function (req, res) {
    const nextToken = str(req.query.nextToken);
    const limitParameter = str(req.query.limit);
    const limit = limitParameter ? +limitParameter : 50;

    const { customerId } = req.params;

    const groups = req.authData?.groups || [];
    const isAdmin = groups.includes("Admin");

    if (!isAdmin) {
      res.status(403).json({ error: "User unauthorized" });
      return;
    }

    const paginationEnabled = req.query.paginationDisabled !== "true";

    const exclusiveStartKey =
      nextToken && typeof nextToken === "string" && nextToken.trim().length
        ? parseToken(nextToken)
        : undefined;

    const { items, lastEvaluatedKey } = await getCustomerInvoices(customerId, {
      exclusiveStartKey,
      limit,
      enabled: paginationEnabled,
    });

    const invoices = items.map(mapInvoice);
    const responseToken = generateToken(lastEvaluatedKey);

    res.json({ invoices, nextToken: responseToken });
  }
);

invoicesRouter.post(
  "/customers/:customerId/jobs/:jobId/invoice",
  async (req, res) => {
    const { customerId, jobId } = req.params;

    const { date, description, addressId, firstInvoiceNumber } = req.body;

    try {
      const groups = req.authData?.groups || [];
      const isAdmin = groups.includes("Admin");

      if (!isAdmin) {
        res.status(403).json({ error: "User unauthorized" });
        return;
      }

      if (!date) {
        res.status(400).json({ error: "MISSING_INVOICE_DATE" });
        return;
      }

      if (!description) {
        res.status(400).json({ error: "MISSING_INVOICE_DESCRIPTION" });
        return;
      }

      if (!addressId) {
        res.status(400).json({ error: "MISSING_INVOICE_ADDRESS" });
        return;
      }

      const invoice = await createInvoice(customerId, jobId, {
        date,
        description,
        addressId,
        firstInvoiceNumber,
      });

      res.json({ invoice });
    } catch (err) {
      if (err === "FIRST_INVOICE_NUMBER_REQUIRED") {
        res.status(400).json({
          error: "FIRST_INVOICE_NUMBER_REQUIRED",
        });
        return;
      }

      if (err === "INVALID_FIRST_INVOICE_NUMBER") {
        res.status(400).json({
          error: "INVALID_FIRST_INVOICE_NUMBER",
        });
        return;
      }

      if (err === "INVOICE_ALREADY_EXISTS") {
        res.status(400).json({
          error: "INVOICE_ALREADY_EXISTS",
        });
        return;
      }

      if (err === "INVOICE_NUMBER_IN_USE") {
        res.status(400).json({
          error: "INVOICE_NUMBER_IN_USE",
        });
        return;
      }

      if (err === "INVOICE_NUMBER_OUT_OF_RANGE") {
        res.status(400).json({
          error: "INVOICE_NUMBER_OUT_OF_RANGE",
        });
        return;
      }

      if (err === "INVALID_INVOICE_NUMBER") {
        res.status(400).json({
          error: "INVALID_INVOICE_NUMBER",
        });
        return;
      }

      if (err === "CUSTOMER_NOT_FOUND") {
        res.status(404).json({
          error: "CUSTOMER_NOT_FOUND",
        });
        return;
      }

      if (err === "JOB_NOT_FOUND") {
        res.status(404).json({
          error: "JOB_NOT_FOUND",
        });
        return;
      }

      throw err;
    }
  }
);

invoicesRouter.put(
  "/customers/:customerId/jobs/:jobId/invoice",
  async (req, res) => {
    const { customerId, jobId } = req.params;
    const { date, description, addressId } = req.body;

    try {
      const groups = req.authData?.groups || [];
      const isAdmin = groups.includes("Admin");

      if (!isAdmin) {
        res.status(403).json({ error: "User unauthorized" });
        return;
      }

      const invoice = await editInvoiceContent(customerId, jobId, {
        date,
        description,
        addressId,
      });

      res.json({ invoice });
    } catch (err) {
      if (err === "INVOICE_NOT_FOUND") {
        res.status(404).json({ error: "INVOICE_NOT_FOUND" });
        return;
      }

      throw err;
    }
  }
);

invoicesRouter.delete(
  "/customers/:customerId/jobs/:jobId/invoice",
  async (req, res) => {
    const { customerId, jobId } = req.params;

    try {
      const groups = req.authData?.groups || [];
      const isAdmin = groups.includes("Admin");

      if (!isAdmin) {
        res.status(403).json({ error: "User unauthorized" });
        return;
      }

      await deleteInvoice(customerId, jobId);
      res.json({ message: "INVOICE_DELETED" });
    } catch (err) {
      if (err === "INVOICE_NOT_FOUND") {
        res.status(404).json({ error: "INVOICE_NOT_FOUND" });
        return;
      }

      throw err;
    }
  }
);

invoicesRouter.get(
  "/customers/:customerId/jobs/:jobId/invoice",
  async (req, res) => {
    const { jobId, customerId } = req.params;

    const invoice = await getInvoice(customerId, jobId);

    if (!invoice) {
      res.status(404).json({ error: "INVOICE_NOT_FOUND" });
      return;
    }

    const addressFromDB = invoice.addressId
      ? await getCleaningAddress(customerId, invoice.addressId)
      : undefined;

    res.json({
      invoice: {
        ...invoice,
        address: addressFromDB ? mapCleaningAddress(addressFromDB) : undefined,
      },
    });
  }
);

invoicesRouter.put(
  "/customers/:customerId/jobs/:jobId/invoice/paid",
  async (req, res) => {
    const { jobId, customerId } = req.params;
    const { paid } = req.body;

    try {
      const groups = req.authData?.groups || [];
      const isAdmin = groups.includes("Admin");

      if (!isAdmin) {
        res.status(403).json({ error: "User unauthorized" });
        return;
      }

      if (typeof paid !== "boolean") {
        res.status(400).json({ error: "INVALID_PAID_VALUE" });
        return;
      }

      const invoice = await updateInvoicePaid(customerId, jobId, paid);

      res.json({ invoice });
    } catch (err) {
      if (err === "INVOICE_NOT_FOUND") {
        res.status(404).json({ error: "INVOICE_NOT_FOUND" });
        return;
      }

      throw err;
    }
  }
);
