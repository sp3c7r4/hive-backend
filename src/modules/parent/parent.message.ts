/* @info - Everything a guardian or a child sees when the parent module refuses them. One
 * string per situation, so a message change happens in one place and the routes cannot drift
 * apart. */
export const ParentMessages = {
	NOT_A_PARENT: "Only a parent or guardian can manage a child account.",
	LINK_NOT_FOUND: "That child is not linked to you.",
	USERNAME_TAKEN: "That username is already taken.",
	CHILD_NOT_MINOR:
		"A managed account is for a child. This date of birth says 18 or over.",
	CHILD_CREATED: "Child account created.",
	PASSWORD_RESET: "Password updated.",
	UNLOCKED: "Sign-in attempts cleared.",
	PROFILE_INCOMPLETE: "Add your date of birth to continue.",
} as const;
