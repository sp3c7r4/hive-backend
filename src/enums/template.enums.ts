export enum EmailTemplates {
	RESET_PASSWORD = "reset-password",
	VERIFY_OTP = "verify-otp",
	WELCOME = "welcome",
	RECEIPT = "receipt",
	CHILD_LINKED = "child-linked",
	ENROLLMENT_CONFIRMED = "enrollment-confirmed",
	CERTIFICATE_ISSUED = "certificate-issued",
	COMMUNITY_INVITE = "community-invite",
	ASSIGNMENT_GRADED = "assignment-graded",
	WITHDRAWAL_PROCESSED = "withdrawal-processed",
	BLOG_PUBLISHED = "blog-published",
	LIVE_SESSION_INVITE = "live-session-invite",
	FORM_RESPONSE = "form-response",
	FORM_EDIT_LINK = "form-edit-link",
	INSTRUCTOR_MESSAGE = "instructor-message",
}

export enum Templates {
	RECEIPT = "receipt",
	CERTIFICATE = "certificate",
}

export interface ReceiptBusiness {
	name: string;
	email?: string;
	address?: string;
	logoUrl?: string;
}

export interface ReceiptCustomer {
	name: string;
	address?: string;
}

export interface ReceiptProductInput {
	description: string;
	quantity: number;
	unitPrice: number;
}

export interface GenerateReceiptOptions {
	receiptNumber: string;
	receiptDate: string;
	business: ReceiptBusiness;
	customer: ReceiptCustomer;
	products: ReceiptProductInput[];
	note?: string;
	taxRate?: number;
	taxAmount?: number;
	currencySymbol?: string;
	connectionId?: number;
	senderId?: string;
}
