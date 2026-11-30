import { Router } from "express";
import {
  addCustomerNote,
  deleteCustomerNote,
  editCustomerNote,
} from "../db/notes";
import { withMessages } from "../errors";

export const notesRouter = Router();

notesRouter.post("/customers/:customerId/note", async function (req, res) {
  const customerId = req.params.customerId;
  const { title, content, isFavourite = false } = req.body;

  if (!title) {
    res.status(400).json({ error: "Title cannot be empty" });
    return;
  }

  if (!content) {
    res.status(400).json({ error: "Content cannot be empty" });
    return;
  }

  const author = req.authData?.userInfo?.name;
  const timestamp = Date.now();

  const note = {
    title,
    content,
    author,
    timestamp,
    isFavourite,
  };

  const createdNote = await addCustomerNote(customerId, note).catch(
    withMessages({ CUSTOMER_NOT_FOUND: "The customer does not exist" })
  );

  res.json({
    note: {
      ...createdNote,
      customerId,
    },
  });
});

notesRouter.put(
  "/customers/:customerId/note/:noteId",
  async function (req, res) {
    const customerId = req.params.customerId;
    const noteId = req.params.noteId;
    const { title, content, isFavourite = false } = req.body;
    const updatedBy =
      req.authData?.userInfo?.name ??
      req.authData?.userInfo?.email ??
      req.authData?.userInfo?.userSub;

    if (!title) {
      res.status(400).json({ error: "Title cannot be empty" });
      return;
    }

    if (!content) {
      res.status(400).json({ error: "Content cannot be empty" });
      return;
    }

    const note = {
      title,
      content,
      isFavourite,
      updatedBy,
    };

    const updatedNote = await editCustomerNote(customerId, noteId, note).catch(
      withMessages({
        CUSTOMER_NOT_FOUND: "The customer does not exist",
        NOTE_NOT_FOUND: "The note does not exist",
      })
    );

    res.json({
      note: {
        ...updatedNote,
        customerId,
      },
    });
  }
);

notesRouter.delete(
  "/customers/:customerId/note/:noteId",
  async function (req, res) {
    const noteId = req.params.noteId;
    const customerId = req.params.customerId;
    await deleteCustomerNote(customerId, noteId);
    res.json({ message: "Note Deleted" });
  }
);
