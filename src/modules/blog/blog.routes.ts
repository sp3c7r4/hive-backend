import { Hono } from "hono";
import { requireAdmin } from "@/middlewares/auth/guards";
import { JwtService, ZodEngine } from "@/services";
import { BlogController } from "./blog.controller";
import {
	createBlogPostSchema,
	listBlogPostsSchema,
	toggleBlogReactionSchema,
	updateBlogPostSchema,
} from "./blog.schema";

const controller = BlogController.getInstance();
const jwt = JwtService.getInstance();
const zod = ZodEngine.getInstance();

/**
 * @info - Mounted at /blog. The two read routes are public and are registered before the
 * token guard, which only applies to routes declared after it (same shape as courseRouter).
 */
export const blogRouter = new Hono({ strict: true });

blogRouter.get("/posts", controller.publicList);
/* @info - Before /posts/:slug, because both routes would answer /posts/x/reactions on a
 * router that matched the shorter pattern first. */
blogRouter.get("/posts/:slug/reactions", controller.reactions);
blogRouter.post(
	"/posts/:slug/reactions",
	zod.validate.body(toggleBlogReactionSchema),
	controller.toggleReaction,
);
blogRouter.get("/posts/:slug", controller.publicGet);

/** @info - Mounted at /admin/blog. Admin only. */
export const adminBlogRouter = new Hono({ strict: true });

adminBlogRouter.use("*", jwt.validateToken, requireAdmin);

adminBlogRouter.get(
	"/posts",
	zod.validate.query(listBlogPostsSchema),
	controller.adminList,
);
adminBlogRouter.get("/posts/:id", controller.adminGet);
adminBlogRouter.post(
	"/posts",
	zod.validate.body(createBlogPostSchema),
	controller.create,
);
adminBlogRouter.patch(
	"/posts/:id",
	zod.validate.body(updateBlogPostSchema),
	controller.update,
);
adminBlogRouter.delete("/posts/:id", controller.remove);
