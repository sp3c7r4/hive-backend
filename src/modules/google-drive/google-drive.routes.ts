import { Hono } from "hono";
import { JwtService } from "@/services";
import { GoogleDriveController } from "./google-drive.controller";

export const googleDriveRouter = new Hono({ strict: true });

const jwt = JwtService.getInstance();
const controller = GoogleDriveController.getInstance();

/* @info - `connect` and `status` are the caller's own; `callback` is the browser
 * coming back from Google with a single-use state, so it cannot carry a Bearer
 * header. Per route, never `use("*")`: this router is mounted at the app root. */
googleDriveRouter.get("/connect", jwt.validateToken, controller.connect);
googleDriveRouter.get("/callback", controller.callback);
googleDriveRouter.get("/status", jwt.validateToken, controller.status);
googleDriveRouter.get("/token", jwt.validateToken, controller.pickerToken);
