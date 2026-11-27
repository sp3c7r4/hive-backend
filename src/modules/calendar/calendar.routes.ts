import { Hono } from "hono";
import { JwtService } from "@/services";
import { CalendarController } from "./calendar.controller";

export const calendarRouter = new Hono({ strict: true });

const jwt = JwtService.getInstance();
const controller = CalendarController.getInstance();

calendarRouter.use("*", jwt.validateToken);

/**
 * @info - Month view + today list for anyone signed in: an instructor gets what they
 * host, a student gets their communities' and courses' sessions. The service scopes
 * the rows; the guard only proves there is a caller.
 */
calendarRouter.get("/events", controller.listEvents);
