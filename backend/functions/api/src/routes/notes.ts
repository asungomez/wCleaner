import { Router } from "express";
import {
  addCustomerNote,
  deleteCustomerNote,
  editCustomerNote,
} from "../db/notes";
import { hasMessage } from "../http";

export const notesRouter = Router();

notesRouter.post("/customers/:customerId/note", async function (req, res) {
  try {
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

    let createdNote = null;
    try {
      createdNote = await addCustomerNote(customerId, note);
    } catch (e) {
      if (hasMessage(e, "CUSTOMER_NOT_FOUND")) {
        res.status(404).json({ error: "The customer does not exist" });
        return;
      }
      throw e;
    }

    res.json({
      note: {
        ...createdNote,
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
});

notesRouter.put(
  "/customers/:customerId/note/:noteId",
  async function (req, res) {
    try {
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

      let updatedNote = null;
      try {
        updatedNote = await editCustomerNote(customerId, noteId, note);
      } catch (e) {
        if (hasMessage(e, "CUSTOMER_NOT_FOUND")) {
          res.status(404).json({ error: "The customer does not exist" });
          return;
        }
        if (hasMessage(e, "NOTE_NOT_FOUND")) {
          res.status(404).json({ error: "The note does not exist" });
          return;
        }
        throw e;
      }

      res.json({
        note: {
          ...updatedNote,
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

notesRouter.delete(
  "/customers/:customerId/note/:noteId",
  async function (req, res) {
    const noteId = req.params.noteId;
    const customerId = req.params.customerId;
    await deleteCustomerNote(customerId, noteId);
    res.json({ message: "Note Deleted" });
  }
);
