// Runs every minute and brings the stored event history up to date, so a visitor's request
// rarely has anything left to fetch, even after days without one.
import { stored, update } from "../lib/history.mts";

export default async () => {
  await update(await stored(), 20000);
  return new Response("ok");
};

export const config = { schedule: "* * * * *" };
