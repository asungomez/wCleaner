import { Router, type Request } from "express";
import { editCustomer } from "../db/customers";
import { addFile } from "../db/files";
import { withMessages } from "../errors";

// No multipart parser is installed, so req.file is always undefined (as before).
type UploadRequest = Request & { file?: { buffer: Buffer } };

export const filesRouter = Router();

filesRouter.post("/files", async function (req, res) {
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

filesRouter.put("/customers/:customerId/files", async function (req, res) {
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
  }).catch(withMessages({ NOT_EXISTING_CUSTOMER: "Not existing customer" }));

  res.json({ customer: updatedCustomer });
});
