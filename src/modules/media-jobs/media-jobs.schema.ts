import { z } from "zod";

export const driveSourceSchema = z.object({
	fileId: z.string().trim().min(10, "Pick a file from Google Drive"),
});

export type DriveSourceInput = z.infer<typeof driveSourceSchema>;
