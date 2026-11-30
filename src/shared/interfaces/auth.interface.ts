import type { AuthLoginTypes, UserRole } from "@/enums";

export interface SignupData {
	firstName: string;
	lastName: string;
	email: string;
	password: string;
	role: UserRole;
}

export interface LoginData {
	/* @info - Either an email or a username. Kept optional and alongside `email` so older
	 *  clients (which only know `email`) keep working: the service reads `identifier` first. */
	identifier?: string;
	email?: string;
	password: string;
	loginType: AuthLoginTypes;
}

export interface ISignupDataWithMetadata extends SignupData {
	ipAddress: string;
	location: string;
	userAgent: string;
}

export interface ILoginDataWithMetadata extends LoginData {
	ipAddress: string;
	location: string;
	userAgent: string;
}
