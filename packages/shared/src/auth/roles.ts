import { z } from "zod";

/** README 1.1 actors that authenticate with a JWT, plus system actors. */
export const Roles = ["CENTRE", "DISTRICT_OFFICER", "QUALITY", "STATE_OFFICE", "SYSTEM"] as const;
export const RoleSchema = z.enum(Roles);
export type Role = z.infer<typeof RoleSchema>;
