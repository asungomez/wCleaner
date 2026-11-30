export const str = (value: unknown) =>
  typeof value === "string" ? value : undefined;

export const hasMessage = (error: unknown, message: string) =>
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  error.message === message;
