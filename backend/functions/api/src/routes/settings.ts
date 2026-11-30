import { Router } from "express";
import { getInvoiceSettings, updateInvoiceSettings } from "../db/settings";
import { mapInvoiceSettings } from "../mappers";

const DEFAULT_INVOICE_SETTINGS = {
  companyName: "LOGO",
  logoUrl: "",
  companyAddressLines: ["123 Business Street", "London, UK"],
  companyPhone: "020 7000 0000",
  companyEmail: "",
  companyWebsite: "www.website.co.uk",
  bankDetails: "Bank: Barclays | Sort Code: 00-00-00 | Acc: 12345678",
  paymentInfo: "Payment due within 14 days. Thank you for your business!",
  footerNotes: "",
};

export const settingsRouter = Router();

settingsRouter.get("/settings/invoice", async function (_req, res) {
  const item = await getInvoiceSettings();

  res.json({
    settings: item ? mapInvoiceSettings(item) : DEFAULT_INVOICE_SETTINGS,
  });
});

settingsRouter.put("/settings/invoice", async function (req, res) {
  const groups = req.authData?.groups ?? [];
  const isAdmin = groups.includes("Admin");

  if (!isAdmin) {
    res.status(403).json({ error: "UNAUTHORIZED" });
    return;
  }

  const settings = {
    ...DEFAULT_INVOICE_SETTINGS,
    ...req.body,
  };

  const updatedSettings = await updateInvoiceSettings(settings);

  res.json({ settings: updatedSettings });
});
