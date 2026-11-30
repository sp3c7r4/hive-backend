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
	/* @info - At 18 the student owns the account: a guardian can still read until the student
	 * removes the link, but never touch the credentials again. */
	CHILD_IS_ADULT:
		"This account belongs to an adult now. Ask them to reset their own password.",
} as const;
