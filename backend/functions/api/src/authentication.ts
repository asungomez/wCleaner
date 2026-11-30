import {
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import type { Request } from "express";

export type UserInfo = Record<string, string>;

export type AuthData = {
  userSub?: string;
  groups?: string[];
  userInfo?: UserInfo;
};

declare global {
  namespace Express {
    interface Request {
      authData?: AuthData;
    }
  }
}

const cognitoClient = new CognitoIdentityProviderClient();

export const getAuthData = async (req: Request): Promise<AuthData> => {
  if (!req.caller) {
    return {};
  }
  const { sub: userSub, groups } = req.caller;
  const userInfo = await getUserInfo(userSub);
  return {
    userSub,
    groups,
    userInfo,
  };
};

const USER_ATTRIBUTES = ["sub", "name", "email", "custom:color"];

export const getUserInfo = async (userSub: string) => {
  const command = new AdminGetUserCommand({
    UserPoolId: process.env.USER_POOL_ID,
    Username: userSub,
  });
  const response = await cognitoClient.send(command);
  return response.UserAttributes!.reduce<UserInfo>((acc, { Name, Value }) => {
    if (Name && USER_ATTRIBUTES.includes(Name)) {
      const attrName = Name.startsWith("custom:") ? Name.split(":")[1] : Name;
      acc[attrName] = Value!;
    }
    return acc;
  }, {});
};

export const getJobUsers = async (jobs: Record<string, AttributeValue>[]) => {
  const userIds: string[] = [];
  jobs.forEach((item) => {
    const userId = item.assigned_to?.S;
    if (userId && !userIds.includes(userId)) {
      userIds.push(userId);
    }
  });

  const users: UserInfo[] = [];
  for (const item of userIds) {
    try {
      const user = await getUserInfo(item);
      users.push(user);
    } catch (error) {
      if (error instanceof Error && error.name === "UserNotFoundException") {
        users.push({
          sub: item,
          name: "Deleted user",
          email: "",
          color: "#a8a8a8ff",
        });
      } else {
        throw error;
      }
    }
  }

  const usersAssignation: Record<string, UserInfo> = {};
  for (const job of jobs) {
    const sub = job.assigned_to?.S;
    const assignedTo = sub ? users.find((u) => u.sub === sub) : null;
    const jobId = job.SK?.S?.replace("job_", "");
    if (assignedTo) {
      usersAssignation[String(jobId)] = assignedTo;
    }
  }
  return usersAssignation;
};
