import type { Item, JobFilters } from "../types";
import { getJobs } from "./jobs";

const sumJobPrices = (items: Item[]): number =>
  items.reduce((total, job) => total + Number(job.price?.N ?? 0), 0);

export const calculateTotalFromPaidJobs = async (
  filters: Omit<JobFilters, "isPaid">
): Promise<number> => {
  const { items } = await getJobs(
    { ...filters, isPaid: true },
    "asc",
    undefined,
    false
  );
  return sumJobPrices(items);
};

export const calculateTotalFromUnpaidJobs = async (
  filters: Omit<JobFilters, "isPaid">
): Promise<number> => {
  const { items } = await getJobs(
    { ...filters, isPaid: false },
    "asc",
    undefined,
    false
  );
  return sumJobPrices(items);
};
