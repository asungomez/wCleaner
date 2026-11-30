import { PutItemCommand } from "@aws-sdk/client-dynamodb";
import { randomUUID } from "node:crypto";
import { BadRequestError } from "../errors";
import { dynamoClient, tableName } from "./client";
import { FILE_SK, filePk } from "./keys";

export const addFile = async (
  fileBuffer: Buffer | undefined,
  path: string | undefined
) => {
  if (!fileBuffer || !fileBuffer.length) {
    throw new BadRequestError("FILE_CANNOT_BE_EMPTY");
  }

  if (!path?.length) {
    throw new BadRequestError("PATH_CANNOT_BE_EMPTY");
  }

  const id = randomUUID();
  const timestamp = new Date().toISOString();

  await dynamoClient.send(
    new PutItemCommand({
      TableName: tableName(),
      Item: {
        PK: { S: filePk(id) },
        SK: { S: FILE_SK },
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
